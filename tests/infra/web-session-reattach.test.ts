import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { initWebIpcClient } from '@infra/web-ipc-client';

test('EventSource reconnect requests an identity-pinned snapshot and delivers missed prompts', async () => {
  const originals = { window: globalThis.window, EventSource: globalThis.EventSource, fetch: globalThis.fetch };
  const sources: any[] = [];
  const calls: any[] = [];
  let misroute = false;
  class FakeSource {
    onopen?: () => void;
    onmessage?: (e: any) => void;
    constructor(_url: string) { sources.push(this); }
    close() {}
  }
  const listeners = new Map<string, Set<EventListener>>();
  const win: any = {
    addEventListener(name: string, callback: EventListener) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(callback);
    },
    dispatchEvent(event: Event) {
      listeners.get(event.type)?.forEach((cb) => cb(event));
      return true;
    },
  };
  Object.assign(globalThis, { window: win, EventSource: FakeSource, fetch: async (_url: string, options: any) => {
    const call = JSON.parse(options.body);
    calls.push(call);
    const sessionFile = call.args.payload.sessionFile ?? '/work/a.jsonl';
    const awaitingApproval = call.args.__reattach && sessionFile === '/work/b.jsonl';
    return { ok: true, json: async () => ({ result: {
      canonicalCwd: '/work',
      sessionFile: misroute && awaitingApproval ? '/work/a.jsonl' : sessionFile,
      sessionId: misroute && !awaitingApproval ? 'replaced' : sessionFile,
      gentleMode: awaitingApproval ? null : 'YOLO',
      activity: awaitingApproval ? 'waiting' : 'idle', messages: [],
      pendingExtensionPrompts: awaitingApproval ? [{ id: 'approval' }] : [],
    } }) };
  } });
  try {
    initWebIpcClient();
    win.dispatchEvent(new Event('pi:web-auth-ready'));
    const events: any[] = [];
    const statuses: any[] = [];
    const ipc = win.__TAURI_INTERNALS__;
    const callback = ipc.transformCallback((event: any) => events.push(event.payload));
    await ipc.invoke('plugin:event|listen', { event: 'pi://event', handler: callback });
    const statusCallback = ipc.transformCallback((event: any) => statuses.push(event.payload));
    await ipc.invoke('plugin:event|listen', { event: 'pi://status-change', handler: statusCallback });
    await ipc.invoke('connect', { payload: { workingDirectory: '/work' } });
    await ipc.invoke('connect', { payload: { workingDirectory: '/work', sessionFile: '/work/b.jsonl' } });
    const beforeReconnect = calls.length;
    sources[0].onopen();
    // Let the immediately resolved mock RPCs publish their snapshots.
    await setImmediate();
    assert.deepEqual(
      calls.slice(beforeReconnect).sort((a, b) => a.args.payload.sessionFile.localeCompare(b.args.payload.sessionFile)),
      ['/work/a.jsonl', '/work/b.jsonl'].map(sessionFile => ({
        cmd: 'connect', args: { payload: { workingDirectory: '/work', sessionFile, liveOnly: true }, __reattach: true },
      })),
    );
    assert.deepEqual(
      events.map(({ type, cwd, sessionId, sessionFile, gentleMode, activity, pendingExtensionPrompts }) =>
        ({ type, cwd, sessionId, sessionFile, gentleMode, activity, pendingExtensionPrompts }))
        .sort((a, b) => a.sessionFile.localeCompare(b.sessionFile)),
      [
        { type: 'runtime_snapshot', cwd: '/work', sessionId: '/work/a.jsonl', sessionFile: '/work/a.jsonl', gentleMode: 'YOLO', activity: 'idle', pendingExtensionPrompts: [] },
        { type: 'runtime_snapshot', cwd: '/work', sessionId: '/work/b.jsonl', sessionFile: '/work/b.jsonl', gentleMode: null, activity: 'waiting', pendingExtensionPrompts: [{ id: 'approval' }] },
      ],
    );
    const beforeMisroute = events.length;
    misroute = true;
    sources[0].onopen();
    await setImmediate();
    assert.deepEqual(events.slice(beforeMisroute), [], 'a reply for a different file or session ID cannot restore a mode');
    assert.deepEqual(statuses, [{
      state: 'disconnected', cwd: '/work', sessionFile: '/work/a.jsonl', sessionId: '/work/a.jsonl',
      label: 'Disconnected', detail: 'Session has been replaced',
    }], 'invalidate only the old owner of the same file, never the replacement or the wrong-file attachment');

    const beforeRetry = calls.length;
    misroute = false;
    sources[0].onopen();
    await setImmediate();
    assert.deepEqual(calls.slice(beforeRetry).map(call => call.args.payload.sessionFile), ['/work/b.jsonl']);
    assert.equal(events[events.length - 1]?.sessionFile, '/work/b.jsonl');
    assert.equal(statuses.length, 1);
  } finally { Object.assign(globalThis, originals); }
});

test('foreground session changes remain pinned for ordinary prompts and reattachment', async () => {
  const originals = { window: globalThis.window, EventSource: globalThis.EventSource, fetch: globalThis.fetch };
  const calls: any[] = [];
  const listeners = new Map<string, EventListener>();
  const sources: any[] = [];
  const win: any = {
    addEventListener(name: string, listener: EventListener) { listeners.set(name, listener); },
    dispatchEvent(event: Event) { listeners.get(event.type)?.(event); return true; },
  };
  class FakeSource {
    onopen?: () => void;
    constructor(_url: string) { sources.push(this); }
    close() {}
  }
  Object.assign(globalThis, { window: win, EventSource: FakeSource, fetch: async (_url: string, options: any) => {
    const call = JSON.parse(options.body);
    calls.push(call);
    const sessionFile = call.cmd === 'switch_session' ? '/work/b.jsonl' : call.cmd === 'new_session' ? '/work/c.jsonl' : call.args?.payload?.sessionFile || '/work/a.jsonl';
    return { ok: true, json: async () => ({ result: { canonicalCwd: '/work', sessionFile, id: 'prompt' } }) };
  } });
  try {
    initWebIpcClient();
    win.dispatchEvent(new Event('pi:web-auth-ready'));
    const ipc = win.__TAURI_INTERNALS__;
    const snapshots: any[] = [];
    const handler = ipc.transformCallback((event: any) => snapshots.push(event.payload));
    await ipc.invoke('plugin:event|listen', { event: 'pi://event', handler });
    await ipc.invoke('connect', { payload: { workingDirectory: '/work' } });
    await ipc.invoke('switch_session', { payload: { sessionPath: '/work/b.jsonl' } });
    await ipc.invoke('send_prompt', { payload: { id: 'prompt', message: 'hello' } });
    assert.deepEqual(calls[2].args.payload, { id: 'prompt', message: 'hello', cwd: '/work', sessionFile: '/work/b.jsonl' });
    await ipc.invoke('new_session');
    await ipc.invoke('send_prompt', { payload: { id: 'prompt', message: 'hello again' } });
    assert.equal(calls[4].args.payload.sessionFile, '/work/c.jsonl');
    const beforeReconnect = calls.length;
    sources[0].onopen();
    await setImmediate();
    const sessions = ['/work/a.jsonl', '/work/b.jsonl', '/work/c.jsonl'];
    assert.deepEqual(
      calls.slice(beforeReconnect).sort((a, b) => a.args.payload.sessionFile.localeCompare(b.args.payload.sessionFile)),
      sessions.map(sessionFile => ({
        cmd: 'connect', args: { payload: { workingDirectory: '/work', sessionFile, liveOnly: true }, __reattach: true },
      })),
    );
    assert.deepEqual(
      snapshots.map(({ type, cwd, sessionFile }) => ({ type, cwd, sessionFile }))
        .sort((a, b) => a.sessionFile.localeCompare(b.sessionFile)),
      sessions.map(sessionFile => ({ type: 'runtime_snapshot', cwd: '/work', sessionFile })),
    );
    await ipc.invoke('send_prompt', { payload: { id: 'after-reconnect', message: 'still here' } });
    assert.deepEqual(calls[calls.length - 1], {
      cmd: 'send_prompt', args: { payload: { id: 'after-reconnect', message: 'still here', cwd: '/work', sessionFile: '/work/c.jsonl' } },
    });
  } finally { Object.assign(globalThis, originals); }
});

test('web split S3.1: reattach reconciles the snapshot with newer events for its own live runtime', async (t) => {
  const originals = { window: globalThis.window, EventSource: globalThis.EventSource, fetch: globalThis.fetch };
  t.after(() => { Object.assign(globalThis, originals); });
  const sources: FakeSource[] = [];
  class FakeSource {
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() { sources.push(this); }
    close() {}
    emit(payload: object, runtime: { cwd: string; sessionFile: string; runtimeId: string; sequence: number }) {
      this.onmessage?.({ data: JSON.stringify({ event: 'pi://event', payload, runtime }) });
    }
  }
  const win: EventTarget & { __TAURI_INTERNALS__?: any } = new EventTarget();
  const a = { cwd: '/a', sessionFile: '/a/chat.jsonl', sessionId: 'a', runtimeId: 'runtime-a' };
  const b = { cwd: '/b', sessionFile: '/b/chat.jsonl', sessionId: 'b', runtimeId: 'runtime-b' };
  const attempts: Array<{ cmd: string; args: { payload: { workingDirectory: string; sessionFile: string; liveOnly?: boolean }; __reattach?: boolean } }> = [];
  const pending = new Map<string, () => void>();
  Object.assign(globalThis, { window: win, EventSource: FakeSource, fetch: async (_url: string, options: RequestInit) => {
    const attempt = JSON.parse(String(options.body)) as typeof attempts[number];
    attempts.push(attempt);
    const owner = attempt.args.payload.sessionFile === a.sessionFile ? a : b;
    if (attempt.args.__reattach) await new Promise<void>(resolve => pending.set(owner.sessionId, resolve));
    return Response.json({ result: {
      canonicalCwd: owner.cwd, sessionId: owner.sessionId, sessionFile: owner.sessionFile, runtimeId: owner.runtimeId,
      activity: 'busy', messages: [{ role: 'assistant', content: 'prefix ' + owner.sessionId }], sequence: 2,
    } });
  } });
  initWebIpcClient();
  win.dispatchEvent(new Event('pi:web-auth-ready'));
  const ipc = win.__TAURI_INTERNALS__;
  const visible: Array<[string, string, string]> = [];
  const listener = ipc.transformCallback(({ payload }: any) => {
    if (payload.type === 'runtime_snapshot') visible.push([payload.sessionId, payload.runtimeId, payload.messages[0]?.content]);
    if (payload.type === 'message_update') visible.push([payload.sessionId, payload.runtimeId, payload.assistantMessageEvent.delta]);
  });
  await ipc.invoke('plugin:event|listen', { event: 'pi://event', handler: listener });
  for (const owner of [a, b]) await ipc.invoke('connect', { payload: { workingDirectory: owner.cwd, sessionFile: owner.sessionFile } });
  const source = sources[0];
  source.onopen?.();
  const delta = ({ cwd, sessionFile, sessionId, runtimeId }: typeof a, sequence: number, text: string) => source.emit({
    cwd, sessionFile, sessionId, type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text },
  }, { cwd, sessionFile, runtimeId, sequence });
  pending.get('b')!();
  await setImmediate();
  delta(a, 2, 'prefix a');
  delta(a, 3, 'new A');
  delta(b, 3, 'new B');
  pending.get('a')!();
  await setImmediate();
  delta(a, 4, 'later A');

  assert.deepEqual({ visible, reattach: attempts.slice(2).map(({ cmd, args }) => ({
    cmd, cwd: args.payload.workingDirectory, sessionFile: args.payload.sessionFile,
    liveOnly: args.payload.liveOnly, reattach: args.__reattach,
  })) }, {
    visible: [
      ['b', b.runtimeId, 'prefix b'], ['b', b.runtimeId, 'new B'],
      ['a', a.runtimeId, 'prefix a'], ['a', a.runtimeId, 'new A'], ['a', a.runtimeId, 'later A'],
    ],
    reattach: [a, b].map(owner => ({ cmd: 'connect', cwd: owner.cwd, sessionFile: owner.sessionFile, liveOnly: true, reattach: true })),
  });
});

for (const command of ['connect', 'switch_session'] as const) test(`web split S3.1: ${command} delivers only events newer than its snapshot`, { timeout: 2000 }, async (t) => {
  const originals = { window: globalThis.window, EventSource: globalThis.EventSource, fetch: globalThis.fetch };
  t.after(() => { Object.assign(globalThis, originals); });
  let source: FakeSource;
  class FakeSource {
    onmessage?: (event: { data: string }) => void;
    constructor() { source = this; }
    close() {}
  }
  const owner = { cwd: '/a', sessionId: 'a', sessionFile: '/a/chat.jsonl', runtimeId: 'runtime-a' };
  const partial = { role: 'assistant', id: 'assistant-a', content: 'prefix' };
  const win: EventTarget & { __TAURI_INTERNALS__?: any } = new EventTarget();
  const received: string[] = [];
  let completed!: () => void;
  const replayed = new Promise<void>(resolve => { completed = resolve; });
  Object.assign(globalThis, { window: win, EventSource: FakeSource, fetch: async () => {
    for (const [sequence, delta] of [[2, 'prefix'], [3, ' next']] as const) source.onmessage?.({ data: JSON.stringify({
      event: 'pi://event', payload: {
        cwd: owner.cwd, sessionId: owner.sessionId, sessionFile: owner.sessionFile,
        type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta },
      }, runtime: { runtimeId: owner.runtimeId, sequence },
    }) });
    return Response.json({ result: {
      canonicalCwd: owner.cwd, sessionFile: owner.sessionFile, sessionId: owner.sessionId, runtimeId: owner.runtimeId,
      sequence: 2, streamingMessage: partial,
    } });
  } });
  initWebIpcClient();
  win.dispatchEvent(new Event('pi:web-auth-ready'));
  const ipc = win.__TAURI_INTERNALS__;
  const handler = ipc.transformCallback(({ payload }: { payload: { assistantMessageEvent: { delta: string } } }) => {
    received.push(payload.assistantMessageEvent.delta);
    if (payload.assistantMessageEvent.delta === ' next') completed();
  });
  await ipc.invoke('plugin:event|listen', { event: 'pi://event', handler });
  const session = command === 'connect' ? { sessionFile: owner.sessionFile } : { sessionPath: owner.sessionFile };
  const result = await ipc.invoke(command, { payload: { workingDirectory: owner.cwd, ...session } });
  received.push(result.streamingMessage.content);
  await replayed;
  assert.deepEqual(received, ['prefix', ' next']);
});

test('S3.1 a late connect reply for the same file cannot suppress the newer runtime event', async (t) => {
  const originals = { window: globalThis.window, EventSource: globalThis.EventSource, fetch: globalThis.fetch };
  t.after(() => Object.assign(globalThis, originals));
  let source!: FakeSource;
  class FakeSource {
    onmessage?: (event: { data: string }) => void;
    constructor() { source = this; }
    close() {}
  }
  const win: EventTarget & { __TAURI_INTERNALS__?: any } = new EventTarget();
  const cwd = '/a';
  const sessionFile = '/a/live.jsonl';
  const sessionId = 'a-live';
  const args = { payload: { workingDirectory: cwd, sessionFile } };
  const live = { canonicalCwd: cwd, sessionFile, sessionId, runtimeId: 'new-runtime', sequence: 2 };
  let releaseOld!: () => void;
  const olderResponse = new Promise<void>(resolve => { releaseOld = resolve; });
  let requests = 0;
  Object.assign(globalThis, { window: win, EventSource: FakeSource, fetch: async (_url: string, options: RequestInit) => {
    assert.deepEqual(JSON.parse(String(options.body)), { cmd: 'connect', args });
    if (++requests === 1) {
      await olderResponse;
      return Response.json({ result: { ...live, runtimeId: 'old-runtime', sequence: 8 } });
    }
    return Response.json({ result: live });
  } });
  initWebIpcClient();
  win.dispatchEvent(new Event('pi:web-auth-ready'));
  const ipc = win.__TAURI_INTERNALS__;
  const received: unknown[] = [];
  const handler = ipc.transformCallback(({ payload }: { payload: unknown }) => received.push(payload));
  await ipc.invoke('plugin:event|listen', { event: 'pi://event', handler });

  const olderConnect = ipc.invoke('connect', args);
  assert.deepEqual(await ipc.invoke('connect', args), live);
  releaseOld();
  await olderConnect;
  assert.equal(requests, 2);

  const message = { role: 'assistant', id: 'new-message', content: [] };
  const payload = { type: 'message_start', sessionId, message };
  const runtime = { cwd, sessionFile, runtimeId: live.runtimeId, sequence: live.sequence + 1 };
  source.onmessage?.({ data: JSON.stringify({ event: 'pi://event', payload, runtime }) });
  assert.deepEqual(received, [{ ...payload, ...runtime, requestId: undefined }]);
});

test('S3.1 a late connect to a different file remains attached without taking foreground', async (t) => {
  const originals = { window: globalThis.window, EventSource: globalThis.EventSource, fetch: globalThis.fetch };
  t.after(() => Object.assign(globalThis, originals));
  let source!: FakeSource;
  class FakeSource {
    onopen?: () => void;
    constructor() { source = this; }
    close() {}
  }
  const win: EventTarget & { __TAURI_INTERNALS__?: any } = new EventTarget();
  const cwd = '/work';
  const first = '/work/first.jsonl';
  const second = '/work/second.jsonl';
  let releaseFirst!: () => void;
  const pending = new Promise<void>(resolve => { releaseFirst = resolve; });
  const reattached: string[] = [];
  Object.assign(globalThis, { window: win, EventSource: FakeSource, fetch: async (_url: string, options: RequestInit) => {
    const { cmd, args } = JSON.parse(String(options.body));
    if (cmd === 'send_prompt') return Response.json({ result: args.payload });
    assert.equal(cmd, 'connect');
    const { sessionFile } = args.payload;
    if (args.__reattach) reattached.push(sessionFile);
    else if (sessionFile === first) await pending;
    return Response.json({ result: { canonicalCwd: cwd, sessionFile, sessionId: sessionFile } });
  } });
  initWebIpcClient();
  win.dispatchEvent(new Event('pi:web-auth-ready'));
  const { invoke } = win.__TAURI_INTERNALS__;
  const open = (sessionFile: string) => invoke('connect', { payload: { workingDirectory: cwd, sessionFile } });
  const older = open(first);
  await open(second);
  releaseFirst();
  await older;
  source.onopen?.();
  await setImmediate();
  const prompt = { id: 'still-second', message: 'Hello' };
  assert.deepEqual(await invoke('send_prompt', { payload: prompt }), { ...prompt, cwd, sessionFile: second });
  assert.deepEqual(reattached.sort(), [first, second]);
});

test('S2.1 a late A selection and creation cannot redirect B or reattach A under B', async (t) => {
  const originals = { window: globalThis.window, EventSource: globalThis.EventSource, fetch: globalThis.fetch };
  const calls: { cmd: string; args?: { payload?: Record<string, unknown>; __reattach?: boolean } }[] = [];
  const sources: FakeSource[] = [];
  class FakeSource {
    onopen?: () => void;
    constructor() { sources.push(this); }
    close() {}
  }
  const win = new EventTarget() as EventTarget & {
    __TAURI_INTERNALS__: { invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> };
  };
  function deferred() {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    return { pending, release };
  }
  const switching = deferred();
  const creating = deferred();
  const a = { cwd: '/a', sessionFile: '/a/chat.jsonl' };
  const selectedA = { cwd: a.cwd, sessionFile: '/a/selected.jsonl' };
  const createdA = { cwd: a.cwd, sessionFile: '/a/created.jsonl' };
  const b = { cwd: '/b', sessionFile: '/b/chat.jsonl' };
  const binding = ({ cwd, sessionFile }: typeof a) => ({ canonicalCwd: cwd, sessionFile, sessionId: sessionFile });
  Object.assign(globalThis, { window: win, EventSource: FakeSource, fetch: async (_url: string, options: RequestInit) => {
    const call = JSON.parse(String(options.body));
    calls.push(call);
    const payload = call.args?.payload;
    let result: unknown;
    switch (call.cmd) {
      case 'connect':
        result = binding({ cwd: payload.workingDirectory, sessionFile: payload.sessionFile });
        break;
      case 'switch_session':
        await switching.pending;
        result = { ...binding(selectedA), cancelled: false };
        break;
      case 'new_session':
        await creating.pending;
        result = { ...binding(createdA), cancelled: false };
        break;
      case 'send_prompt':
        result = { id: payload.id };
        break;
      default:
        throw new Error(`Unexpected IPC: ${call.cmd}`);
    }
    return Response.json({ result });
  } });
  t.after(() => Object.assign(globalThis, originals));
  initWebIpcClient();
  win.dispatchEvent(new Event('pi:web-auth-ready'));
  const { invoke } = win.__TAURI_INTERNALS__;
  const open = (project: typeof a) => invoke('connect', { payload: { workingDirectory: project.cwd, sessionFile: project.sessionFile } });
  await open(a);
  const selection = invoke('switch_session', { payload: { workingDirectory: a.cwd, sessionPath: selectedA.sessionFile } });
  await open(b);
  const creation = invoke('new_session', { payload: { workingDirectory: a.cwd } });
  creating.release();
  const creationResult = await creation;
  switching.release();
  const selectionResult = await selection;
  const prompt = await invoke('send_prompt', { payload: { id: 'next-b', message: 'Still B' } });
  sources[0].onopen?.();
  await setImmediate();
  const reattached = calls.filter(call => call.args?.__reattach).map(call => call.args?.payload);
  assert.deepEqual({
    selection: selectionResult, creation: creationResult, prompt,
    promptTarget: calls.find(call => call.cmd === 'send_prompt')?.args?.payload,
    bReattached: reattached.some(payload =>
      payload?.workingDirectory === b.cwd && payload?.sessionFile === b.sessionFile && payload?.liveOnly === true),
    crossedAttachments: reattached.filter(payload =>
      typeof payload?.sessionFile === 'string' && !payload.sessionFile.startsWith(`${payload.workingDirectory}/`)),
  }, {
    selection: { ...binding(selectedA), cancelled: false }, creation: { ...binding(createdA), cancelled: false }, prompt: { id: 'next-b' },
    promptTarget: { ...b, id: 'next-b', message: 'Still B' }, bReattached: true, crossedAttachments: [],
  });
});

test('an explicit prompt target wins over a foreground moved by another project connect', async () => {
  const originals = { window: globalThis.window, EventSource: globalThis.EventSource, fetch: globalThis.fetch };
  const calls: any[] = [];
  const listeners = new Map<string, EventListener>();
  const win: any = {
    addEventListener(name: string, listener: EventListener) { listeners.set(name, listener); },
    dispatchEvent(event: Event) { listeners.get(event.type)?.(event); return true; },
  };
  class FakeSource { onopen?: () => void; constructor(_url: string) {} close() {} }
  Object.assign(globalThis, { window: win, EventSource: FakeSource, fetch: async (_url: string, options: any) => {
    const call = JSON.parse(options.body);
    calls.push(call);
    const cwd = call.args?.payload?.workingDirectory;
    return { ok: true, json: async () => ({ result: { canonicalCwd: cwd, sessionFile: `${cwd}/s.jsonl`, sessionId: `id-${cwd}`, id: 'prompt' } }) };
  } });
  try {
    initWebIpcClient();
    win.dispatchEvent(new Event('pi:web-auth-ready'));
    const ipc = win.__TAURI_INTERNALS__;
    await ipc.invoke('connect', { payload: { workingDirectory: 'C:\\a' } });
    await ipc.invoke('connect', { payload: { workingDirectory: 'C:\\b' } });
    await ipc.invoke('send_prompt', { payload: { id: 'p', message: 'hi', cwd: 'C:/a', sessionFile: 'C:\\a/s.jsonl' } });
    assert.deepEqual(calls[2], {
      cmd: 'send_prompt', args: { payload: { id: 'p', message: 'hi', cwd: 'C:\\a', sessionFile: 'C:\\a/s.jsonl' } },
    });
    await ipc.invoke('abort', { payload: { sessionFile: 'C:\\a/s.jsonl' } });
    assert.deepEqual(calls[3], { cmd: 'abort', args: { payload: { sessionFile: 'C:\\a/s.jsonl' } } });
  } finally { Object.assign(globalThis, originals); }
});

test('returning to the tab reopens the event stream and refreshes attached sessions', async () => {
  const originals = { window: globalThis.window, document: (globalThis as any).document, EventSource: globalThis.EventSource, fetch: globalThis.fetch };
  const sources: any[] = [];
  const calls: any[] = [];
  const winListeners = new Map<string, Set<EventListener>>();
  const docListeners = new Map<string, Set<EventListener>>();
  const on = (map: Map<string, Set<EventListener>>) => (name: string, cb: EventListener) => {
    if (!map.has(name)) map.set(name, new Set());
    map.get(name)!.add(cb);
  };
  const fire = (map: Map<string, Set<EventListener>>, event: Event) => map.get(event.type)?.forEach(cb => cb(event));
  const win: any = { addEventListener: on(winListeners), dispatchEvent(event: Event) { fire(winListeners, event); return true; } };
  const doc: any = { visibilityState: 'visible', addEventListener: on(docListeners) };
  class FakeSource {
    onopen?: () => void;
    closed = false;
    constructor(_url: string) { sources.push(this); }
    close() { this.closed = true; }
  }
  Object.assign(globalThis, { window: win, document: doc, EventSource: FakeSource, fetch: async (_url: string, options: any) => {
    const call = JSON.parse(options.body);
    calls.push(call);
    return { ok: true, json: async () => ({ result: { canonicalCwd: '/work', sessionFile: '/work/a.jsonl', sessionId: 'a', activity: 'idle', messages: [] } }) };
  } });
  try {
    initWebIpcClient();
    const ipc = win.__TAURI_INTERNALS__;
    // Before authorization there is no stream, and becoming visible must not open one.
    doc.visibilityState = 'visible';
    fire(docListeners, new Event('visibilitychange'));
    assert.equal(sources.length, 0);

    win.dispatchEvent(new Event('pi:web-auth-ready'));
    await ipc.invoke('connect', { payload: { workingDirectory: '/work' } });
    const snapshots: any[] = [];
    await ipc.invoke('plugin:event|listen', { event: 'pi://event', handler: ipc.transformCallback((e: any) => snapshots.push(e.payload)) });

    doc.visibilityState = 'hidden';
    fire(docListeners, new Event('visibilitychange'));
    assert.equal(sources.length, 1, 'hiding the tab keeps the current stream');

    doc.visibilityState = 'visible';
    fire(docListeners, new Event('visibilitychange'));
    assert.equal(sources.length, 2, 'returning to the tab opens a fresh stream');
    assert.equal(sources[0].closed, true);

    const before = calls.length;
    sources[1].onopen();
    await setImmediate();
    assert.deepEqual(calls.slice(before), [
      { cmd: 'connect', args: { payload: { workingDirectory: '/work', sessionFile: '/work/a.jsonl', liveOnly: true }, __reattach: true } },
    ]);
    assert.deepEqual(snapshots.map(({ type, sessionFile, activity }) => ({ type, sessionFile, activity })), [
      { type: 'runtime_snapshot', sessionFile: '/work/a.jsonl', activity: 'idle' },
    ]);

    win.dispatchEvent(new Event('online'));
    assert.equal(sources.length, 3, 'coming back online also reopens the stream');

    win.dispatchEvent(new Event('pi:web-auth-required'));
    fire(docListeners, new Event('visibilitychange'));
    assert.equal(sources.length, 3, 'a stream closed for re-authentication stays closed');
  } finally { Object.assign(globalThis, originals); }
});
