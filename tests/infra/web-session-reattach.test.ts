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
