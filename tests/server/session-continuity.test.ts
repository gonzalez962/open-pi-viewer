import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { initWebIpcClient } from '@infra/web-ipc-client';
import type { SwitchSessionResult } from '@core/types/sessions';
import { abortPi, loadSessionMessagesPi, sendExtensionUiResponsePi, sendPromptPi, setModelPi, setThinkingLevelPi, type WebTurnTarget } from '@infra/bridge';
import { handleIpcCommand, setSessionsRootDirForTest, setSubprocessSpawnerForTest, resetPiRpcForTest, getOrCreatePiRpc, addSseClient, removeSseClient, resolveSessionsDir, setPiAgentDirForTest } from '@server/web-ipc-bridge';
import { setStorageFilePathForTest } from '@server/storage';

class FakePi extends EventEmitter {
  exitCode: number | null = null;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  commands: any[] = [];
  messages: any[] = [];
  busy = false;
  autoReplyToPrompts = true;
  replyToSetting?: (command: { type: string; modelId?: string; level?: string }) =>
    { success: true; data: object } | { success: false; error: string };
  constructor(public file: string, public cwd: string) {
    super();
    this.stdin.on('data', (chunk) => {
      const command = JSON.parse(chunk.toString());
      this.commands.push(command);
      if (command.type === 'extension_ui_response' || (command.type === 'prompt' && !this.autoReplyToPrompts)) return;
      if (this.replyToSetting && (command.type === 'set_model' || command.type === 'set_thinking_level')) {
        const reply = this.replyToSetting(command);
        queueMicrotask(() => this.event({ type: 'response', id: command.id, ...reply }));
        return;
      }
      const data = command.type === 'get_state'
        ? { sessionId: path.basename(file), sessionFile: file, isStreaming: this.busy, model: null }
        : command.type === 'get_messages' ? { messages: this.messages } : {};
      queueMicrotask(() => this.event({ type: 'response', id: command.id, success: true, data }));
    });
  }
  event(event: any) { this.stdout.write(JSON.stringify(event) + '\n'); }
  kill() { this.exitCode = 0; this.emit('exit', 0, null); return true; }
}

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'continuity-test-'));
  const children: FakePi[] = [];
  setSessionsRootDirForTest(root);
  setPiAgentDirForTest(path.join(root, 'agent'));
  setStorageFilePathForTest(path.join(root, 'viewer.json'));
  setSubprocessSpawnerForTest((_cmd, args, options) => {
    const file = args[args.indexOf('--session') + 1];
    const child = new FakePi(file, options.cwd);
    children.push(child);
    return child as unknown as ChildProcess;
  });
  t.after(() => {
    resetPiRpcForTest();
    setSubprocessSpawnerForTest(null);
    setSessionsRootDirForTest(null);
    setPiAgentDirForTest(null);
    setStorageFilePathForTest(null);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = (name: string, cwd?: string) => {
    const dir = cwd ? resolveSessionsDir(cwd) : root;
    if (cwd) fs.mkdirSync(dir, { recursive: true });
    const value = path.join(dir, `${name}.jsonl`);
    fs.writeFileSync(value, JSON.stringify({ type: 'session', version: 3, id: name, cwd: cwd ?? root }) + '\n');
    return value;
  };
  const connect = (sessionFile: string) => handleIpcCommand('connect', { payload: { workingDirectory: root, sessionFile } });
  return { root, children, file, connect };
}

function webInvoke(t: TestContext) {
  const originals = { window: globalThis.window, fetch: globalThis.fetch };
  const win = new EventTarget() as EventTarget & {
    __TAURI_INTERNALS__: { invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> };
  };
  Object.assign(globalThis, { window: win, fetch: async (_url: string, options: RequestInit) => {
    const { cmd, args } = JSON.parse(String(options.body));
    try {
      return Response.json({ result: await handleIpcCommand(cmd, args) });
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) });
    }
  } });
  t.after(() => Object.assign(globalThis, originals));
  initWebIpcClient();
  return win.__TAURI_INTERNALS__.invoke;
}

async function twoProjects(t: TestContext) {
  const f = fixture(t);
  const invoke = webInvoke(t);
  const aCwd = path.join(f.root, 'a');
  const bCwd = path.join(f.root, 'b');
  const aFile = f.file('chat-a', aCwd);
  const bFile = f.file('chat-b', bCwd);
  await getOrCreatePiRpc(aCwd, aFile);
  await getOrCreatePiRpc(bCwd, bFile);
  const [childA, childB] = f.children;
  const open = (cwd: string, sessionFile: string) => invoke<{ runtimeId: string }>('connect', {
    payload: { workingDirectory: cwd, sessionFile },
  });
  const a: WebTurnTarget = { cwd: aCwd, sessionFile: aFile, runtimeId: (await open(aCwd, aFile)).runtimeId };
  const b: WebTurnTarget = { cwd: bCwd, sessionFile: bFile, runtimeId: (await open(bCwd, bFile)).runtimeId };
  assert.ok(a.runtimeId && b.runtimeId && a.runtimeId !== b.runtimeId, 'both runtimes must be connected');
  return { ...f, invoke, a, b, childA, childB };
}

function archivedConversation(makeFile: ReturnType<typeof fixture>['file'], cwd: string) {
  const sessionFile = makeFile('archive-a', cwd);
  const messages = [
    { role: 'user', id: 'old', content: 'Earlier in A', timestamp: 1 },
    { role: 'user', id: 'recent', content: 'Most recent in A', timestamp: 2 },
  ];
  fs.appendFileSync(sessionFile, messages.map(message => JSON.stringify({ type: 'message', message })).join('\n') + '\n');
  return { sessionFile, messages };
}

test('S2.1 selecting an A session uses its conversation and project without changing foreground B', async (t) => {
  const { file, a, b, childB, invoke } = await twoProjects(t);
  const { sessionFile, messages } = archivedConversation(file, a.cwd);
  const beforeB = childB.commands.length;
  const selected = await invoke<SwitchSessionResult & { canonicalCwd: string }>('switch_session', {
    payload: { workingDirectory: a.cwd, sessionPath: sessionFile, limit: 1 },
  });
  assert.deepEqual({
    selection: [selected.error, selected.cancelled, selected.canonicalCwd === a.cwd,
      selected.sessionId, selected.sessionFile === sessionFile, selected.messageCount, selected.messages, selected.hasMore],
    foreground: await invoke('get_bridge_state'),
    commandsB: childB.commands.slice(beforeB),
    runningB: childB.exitCode === null,
  }, {
    selection: [null, false, true, 'archive-a', true, 2, messages.slice(-1), true],
    foreground: { connected: true, cwd: b.cwd, sessionId: 'chat-b' }, commandsB: [], runningB: true,
  });
});

test('S2.1 loading an A archive is read-only and cannot change the next foreground B prompt', async (t) => {
  const { file, a, b, children, childA, childB, invoke } = await twoProjects(t);
  const { sessionFile, messages } = archivedConversation(file, a.cwd);
  const contents = fs.readFileSync(sessionFile, 'utf8');
  const beforeCommands = [childA.commands.length, childB.commands.length];
  const history = await loadSessionMessagesPi(sessionFile, { loadAll: true }, invoke);
  const foreground = await invoke('get_bridge_state');
  const prompt = await Promise.allSettled([sendPromptPi('b-after-history', 'Keep going in B', invoke)]);
  assert.deepEqual({
    history: [history.error, history.sessionId, history.sessionFile === sessionFile, history.messageCount, history.messages, history.hasMore],
    fileUnchanged: fs.readFileSync(sessionFile, 'utf8') === contents,
    foreground,
    prompt: prompt.map(result => result.status === 'fulfilled' ? result.value : result.status),
    processes: children.map(child => child === childA ? 'A' : child === childB ? 'B' : 'unexpected startup'),
    commands: [childA, childB].map((child, i) => child.commands.slice(beforeCommands[i]).map(({ type, id }) => ({ type, id }))),
  }, {
    history: [null, 'archive-a', true, 2, messages, false], fileUnchanged: true,
    foreground: { connected: true, cwd: b.cwd, sessionId: 'chat-b' },
    prompt: [{ id: 'b-after-history' }], processes: ['A', 'B'],
    commands: [[], [{ type: 'prompt', id: 'b-after-history' }]],
  });
});

test('S2.2 model and effort changes acknowledge only A and propagate Pi rejections', async (t) => {
  const { a, b, children, childA, childB, invoke } = await twoProjects(t);
  const provider = 'fixture';
  const model = { provider, id: 'reasoning', name: 'reasoning' };
  const rejected = 'Pi fixture rejected the requested setting';
  const before = children.map(child => child.commands.length);
  for (const child of children) {
    child.replyToSetting = (command) => {
      if (command.modelId === 'unavailable' || command.level === 'max') return { success: false, error: rejected };
      return { success: true, data: command.type === 'set_model' ? model : {} };
    };
  }
  const selected = await invoke<typeof model>('set_model', { ...a, provider, modelId: model.id });
  const effort = await invoke('set_thinking_level', { ...a, level: 'low' });
  const rejections = await Promise.allSettled([
    invoke('set_model', { ...a, provider, modelId: 'unavailable' }),
    invoke('set_thinking_level', { ...a, level: 'max' }),
  ]);
  assert.deepEqual({
    model: [selected.provider, selected.id], effort,
    outcomes: rejections.map(result => result.status === 'rejected'
      ? { status: result.status, reason: String(result.reason).includes(rejected) } : { status: result.status }),
    commands: [childA, childB].map((child, i) => child.commands.slice(before[i]).map(({ id: _id, ...command }) => command)),
    processes: children.map(child => child.exitCode), foreground: await invoke('get_bridge_state'),
  }, {
    model: [model.provider, model.id], effort: null,
    outcomes: [{ status: 'rejected', reason: true }, { status: 'rejected', reason: true }],
    commands: [[
      { type: 'set_model', provider, modelId: model.id }, { type: 'set_thinking_level', level: 'low' },
      { type: 'set_model', provider, modelId: 'unavailable' }, { type: 'set_thinking_level', level: 'max' },
    ], []],
    processes: [null, null], foreground: { connected: true, cwd: b.cwd, sessionId: 'chat-b' },
  });
});

test('S4.2 sidebar rename notifies the selected A runtime, not foreground B', async (t) => {
  const { a, b, children, childA, childB, invoke } = await twoProjects(t);
  const before = children.map(child => child.commands.length);
  const bytesB = fs.readFileSync(b.sessionFile, 'utf8');
  const name = 'Renamed in sidebar A';
  const result = await invoke('rename_session', { payload: {
    sessionPath: a.sessionFile, cwd: a.cwd, runtimeId: a.runtimeId, name,
  } });
  const listed = await invoke<{ id: string; customTitle?: string }[]>('list_sessions', { payload: { workingDirectory: a.cwd } });
  assert.deepEqual({
    result, title: listed.find(row => row.id === 'chat-a')?.customTitle,
    commands: [childA, childB].map((child, i) => child.commands.slice(before[i]).map(({ id: _id, ...command }) => command)),
    exitCodes: children.map(child => child.exitCode),
    bytesB: fs.readFileSync(b.sessionFile, 'utf8'), foreground: await invoke('get_bridge_state'),
  }, {
    result: { success: true }, title: name,
    commands: [[{ type: 'set_session_name', name }], []], exitCodes: [null, null],
    bytesB, foreground: { connected: true, cwd: b.cwd, sessionId: 'chat-b' },
  });
});

test('S4.2 sidebar delete retires the selected live A session without stopping foreground B', async (t) => {
  const { a, b, children, childA, childB, invoke } = await twoProjects(t);
  fs.appendFileSync(a.sessionFile, JSON.stringify({ type: 'message', message: { role: 'user', content: 'Existing conversation' } }) + '\n');
  const before = children.map(child => child.commands.length);
  const bytesB = fs.readFileSync(b.sessionFile, 'utf8');
  const result = await invoke('delete_session', { payload: {
    sessionPath: a.sessionFile, cwd: a.cwd, runtimeId: a.runtimeId,
  } });
  const list = await invoke('list_sessions', { payload: { workingDirectory: a.cwd } });
  const probe = await invoke<{ unavailable?: boolean }>('connect', {
    payload: { workingDirectory: a.cwd, sessionFile: a.sessionFile, liveOnly: true },
  });
  assert.deepEqual({
    result, list, fileRemoved: !fs.existsSync(a.sessionFile), availableA: probe.unavailable !== true,
    originalProcessExited: childA.exitCode !== null, processes: children.length,
    commandsB: childB.commands.slice(before[1]), runningB: childB.exitCode === null,
    bytesB: fs.readFileSync(b.sessionFile, 'utf8'), foreground: await invoke('get_bridge_state'),
  }, {
    result: { success: true, wasActive: true }, list: [], fileRemoved: true, availableA: false,
    originalProcessExited: true, processes: 2, commandsB: [], runningB: true,
    bytesB, foreground: { connected: true, cwd: b.cwd, sessionId: 'chat-b' },
  });
});

test('S4.2 sidebar mutations reject crossed project and stale runtime without effects', async (t) => {
  const { a, b, children, invoke } = await twoProjects(t);
  const targets = [a, b];
  const readFiles = () => targets.map(({ sessionFile }) => fs.existsSync(sessionFile) ? fs.readFileSync(sessionFile, 'utf8') : null);
  const files = readFiles();
  const before = children.map(child => child.commands.length);
  const attempts = [];
  // Run rename attempts before deletion so one faulty delete cannot mask the other regression.
  for (const cmd of ['rename_session', 'delete_session']) {
    for (const target of [{ ...a, cwd: b.cwd }, { ...b, runtimeId: 'retired-runtime-b' }]) {
      try {
        attempts.push(await invoke(cmd, { payload: {
          sessionPath: target.sessionFile, cwd: target.cwd, runtimeId: target.runtimeId,
          ...(cmd === 'rename_session' ? { name: 'Must not be recorded' } : {}),
        } }));
      } catch (error) {
        attempts.push(error instanceof Error ? error.message : String(error));
      }
    }
  }
  assert.deepEqual({
    attempts, files: readFiles(),
    commands: children.map((child, i) => child.commands.length - before[i]),
    exitCodes: children.map(child => child.exitCode), foreground: await invoke('get_bridge_state'),
  }, {
    attempts: [
      'Session does not belong to project', 'Pi RPC session has been replaced or is not active',
      'Session does not belong to project', 'Pi RPC session has been replaced or is not active',
    ], files, commands: [0, 0], exitCodes: [null, null],
    foreground: { connected: true, cwd: b.cwd, sessionId: 'chat-b' },
  });
});

test('legacy web runtime settings still reach the single selected session', async (t) => {
  const f = fixture(t);
  const invoke = webInvoke(t);
  const sessionFile = f.file('single-settings', f.root);
  await getOrCreatePiRpc(f.root, sessionFile);
  await invoke('connect', { payload: { workingDirectory: f.root, sessionFile } });
  const [child] = f.children;
  const before = child.commands.length;
  const model = { provider: 'fixture', id: 'legacy', name: 'legacy' };
  child.replyToSetting = ({ type }) => ({ success: true, data: type === 'set_model' ? model : {} });
  assert.deepEqual(await setModelPi(model.provider, model.id, invoke), model);
  await setThinkingLevelPi('medium', invoke);
  assert.deepEqual(child.commands.slice(before).map(({ id: _id, ...command }) => command), [
    { type: 'set_model', provider: model.provider, modelId: model.id },
    { type: 'set_thinking_level', level: 'medium' },
  ]);
});

test('S2.2 answering a same-ID dialog requires the current A runtime and leaves B waiting', async (t) => {
  const { a, b, children, childA, childB, invoke } = await twoProjects(t);
  const id = 'approve';
  for (const child of children) child.event({ type: 'extension_ui_request', id, method: 'confirm' });
  const snapshot = async (target: WebTurnTarget) => {
    const { activity, pendingExtensionPrompts } = await invoke<{ activity: string; pendingExtensionPrompts: { id: string }[] }>('connect', {
      payload: { workingDirectory: target.cwd, sessionFile: target.sessionFile, liveOnly: true },
    });
    return { activity, pending: pendingExtensionPrompts.map(request => request.id) };
  };
  const waiting = { activity: 'waiting', pending: [id] };
  assert.deepEqual([await snapshot(a), await snapshot(b)], [waiting, waiting]);
  const before = children.map(child => child.commands.length);
  const crossed = { ...a, id, confirmed: true, runtimeId: b.runtimeId };
  const [wrongRuntime] = await Promise.allSettled([sendExtensionUiResponsePi(crossed, invoke)]);
  const afterRejection = [await snapshot(a), await snapshot(b)];
  const [valid] = await Promise.allSettled([sendExtensionUiResponsePi({ ...a, id, confirmed: true }, invoke)]);
  const responses = [childA, childB].map((child, i) => child.commands.slice(before[i]).filter(command => command.type === 'extension_ui_response'));
  assert.deepEqual({
    wrongRuntime: wrongRuntime.status === 'rejected' ? (wrongRuntime.reason as Error).message : wrongRuntime.status,
    afterRejection,
    valid: valid.status === 'fulfilled' ? valid.value : valid.status,
    responses,
    snapshots: [await snapshot(a), await snapshot(b)],
    processes: children.map(child => child.exitCode),
  }, {
    wrongRuntime: 'Pi RPC session has been replaced or is not active', afterRejection: [waiting, waiting],
    valid: { id, success: true }, responses: [[{ type: 'extension_ui_response', id, confirmed: true }], []],
    snapshots: [{ activity: 'idle', pending: [] }, waiting], processes: [null, null],
  });
});

test('S1.1 web sends, steers, queues and aborts A without touching foreground B', async (t) => {
  const f = fixture(t);
  const invoke = webInvoke(t);
  const aCwd = path.join(f.root, 'a');
  const bCwd = path.join(f.root, 'b');
  const a = { cwd: aCwd, sessionFile: f.file('a', aCwd) };
  const b = { cwd: bCwd, sessionFile: f.file('b', bCwd) };
  await getOrCreatePiRpc(a.cwd, a.sessionFile);
  await getOrCreatePiRpc(b.cwd, b.sessionFile);
  const [childA, childB] = f.children;
  childB.event({ type: 'agent_start' });
  await invoke('connect', { payload: { workingDirectory: a.cwd, sessionFile: a.sessionFile } });
  await invoke('connect', { payload: { workingDirectory: b.cwd, sessionFile: b.sessionFile } });
  const foreground = await invoke('get_bridge_state');
  assert.deepEqual(foreground, { connected: true, cwd: b.cwd, sessionId: 'b' });
  const beforeA = childA.commands.length;
  const beforeB = childB.commands.length;
  const send = { id: 'a-send', message: 'Start a turn in A' };
  const steer = { id: 'a-steer', message: 'Redirect A’s turn', streamingBehavior: 'steer' };
  const queue = { id: 'a-queue', message: 'Run after A’s turn', streamingBehavior: 'followUp' };
  const replies = [await invoke('send_prompt', { payload: { ...a, ...send } })];
  childA.event({ type: 'agent_start' });
  for (const prompt of [steer, queue]) replies.push(await invoke('send_prompt', { payload: { ...a, ...prompt } }));
  replies.push(await invoke('abort', { payload: a }));

  const commands = {
    a: childA.commands.slice(beforeA).map(command => command.type === 'abort' ? { type: command.type } : command),
    b: childB.commands.slice(beforeB),
  };
  const liveB = await invoke<{ activity: string }>('connect', { payload: { workingDirectory: b.cwd, sessionFile: b.sessionFile, liveOnly: true } });
  assert.deepEqual({ replies, commands, processes: f.children.map(child => child.exitCode), activityB: liveB.activity,
    foreground: await invoke('get_bridge_state') }, {
    replies: [{ id: send.id }, { id: steer.id }, { id: queue.id }, null],
    commands: { a: [
      { type: 'prompt', ...send, streamingBehavior: 'steer' },
      { type: 'prompt', ...steer },
      { type: 'prompt', ...queue },
      { type: 'abort' },
    ], b: [] },
    processes: [null, null], activityB: 'busy', foreground,
  }, 'A must receive the turn controls and B must remain untouched');
});

test('S1.2 web rejects crossed and stale live targets without dispatch or process startup', async (t) => {
  const f = fixture(t);
  const invoke = webInvoke(t);
  const aCwd = path.join(f.root, 'a');
  const bCwd = path.join(f.root, 'b');
  const a = { cwd: aCwd, sessionFile: f.file('a', aCwd) };
  const b = { cwd: bCwd, sessionFile: f.file('b', bCwd) };
  await getOrCreatePiRpc(a.cwd, a.sessionFile);
  await getOrCreatePiRpc(b.cwd, b.sessionFile);
  const [childA, childB] = f.children;
  childB.event({ type: 'agent_start' });
  await invoke('connect', { payload: { workingDirectory: a.cwd, sessionFile: a.sessionFile } });
  await invoke('connect', { payload: { workingDirectory: b.cwd, sessionFile: b.sessionFile } });
  assert.equal(await invoke('stop_session', { payload: a }), null);
  assert.equal(childA.exitCode, 0);
  const foreground = await invoke('get_bridge_state');
  assert.deepEqual(foreground, { connected: true, cwd: b.cwd, sessionId: 'b' });
  const filesBefore = [a, b].map(target => fs.readFileSync(target.sessionFile, 'utf8'));
  const commandsBefore = f.children.map(child => child.commands.length);
  const events: unknown[] = [];
  const stream = { write: (chunk: string) => events.push(JSON.parse(chunk.slice(6).trim())) } as any;
  addSseClient(stream);
  t.after(() => removeSseClient(stream));
  const crossed = { cwd: a.cwd, sessionFile: b.sessionFile };
  const operations = [
    { target: 'crossed', cmd: 'send_prompt', payload: { ...crossed, id: 'crossed-prompt', message: 'Do not send to B' } },
    { target: 'crossed', cmd: 'abort', payload: crossed },
    { target: 'stale', cmd: 'abort', payload: a },
    { target: 'stale', cmd: 'stop_session', payload: a },
    { target: 'stale', cmd: 'send_prompt', payload: { ...a, id: 'stale-follow-up', message: 'Do not restart A', streamingBehavior: 'followUp' } },
    { target: 'crossed', cmd: 'stop_session', payload: crossed },
    { target: 'stale (server)', cmd: 'send_prompt', payload: { ...a, id: 'stale-steer', message: 'Do not start a new turn', streamingBehavior: 'steer' } },
  ];
  const outcomes = [];
  for (const { target, cmd, payload } of operations) {
    try {
      // Also exercise the public server boundary without the shim rewriting the stale target.
      const result = target === 'stale (server)' ? await handleIpcCommand(cmd, { payload }) : await invoke(cmd, { payload });
      outcomes.push({ target, cmd, result });
    } catch (error) {
      outcomes.push({ target, cmd, rejected: error instanceof Error && error.message.trim().length > 0 });
    }
  }
  const commands = f.children.map((child, index) => child.commands.slice(commandsBefore[index] ?? 0).map(command => command.type));
  assert.deepEqual({ outcomes, commands, processes: f.children.map(child => child.exitCode), events,
    files: [a, b].map(target => fs.readFileSync(target.sessionFile, 'utf8')), foreground: await invoke('get_bridge_state') }, {
    outcomes: operations.map(({ target, cmd }) => ({ target, cmd, rejected: true })),
    commands: [[], []], processes: [0, null], events: [], files: filesBefore, foreground,
  }, 'Invalid operations must reject without dispatch, activity changes, or restarting A');
});

test('S1 single-pane compatibility: legacy web prompt and abort use the connected session', async (t) => {
  const f = fixture(t);
  const invoke = webInvoke(t);
  const sessionFile = f.file('single-pane', f.root);
  await getOrCreatePiRpc(f.root, sessionFile);
  const [child] = f.children;
  await invoke('connect', { payload: { workingDirectory: f.root, sessionFile } });
  const before = child.commands.length;
  assert.deepEqual(await sendPromptPi('single-send', 'Hello', invoke), { id: 'single-send' });
  await abortPi(invoke);
  assert.deepEqual(child.commands.slice(before).map(command => command.type === 'abort' ? { type: command.type } : command), [
    { type: 'prompt', id: 'single-send', message: 'Hello', streamingBehavior: 'steer' },
    { type: 'abort' },
  ]);
  assert.deepEqual(f.children.map(process => process.exitCode), [null]);
});

test('S1.1 legacy abort still reaches only foreground B2 when its switch reply is lost', async (t) => {
  const { b, file, children, invoke } = await twoProjects(t);
  const b2File = file('chat-b2', b.cwd);
  await getOrCreatePiRpc(b.cwd, b2File);
  assert.deepEqual(await invoke('get_bridge_state'), { connected: true, cwd: b.cwd, sessionId: 'chat-b' });

  const deliver = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const response = await deliver(url, options);
    if (JSON.parse(String(options?.body)).cmd === 'switch_session') {
      const { result } = await response.json();
      assert.equal(result?.error, null);
      assert.equal(result?.sessionFile, b2File);
      throw new TypeError('Failed to fetch');
    }
    return response;
  };
  await assert.rejects(
    invoke('switch_session', { payload: { workingDirectory: b.cwd, sessionPath: b2File } }),
    { name: 'TypeError', message: 'Failed to fetch' },
  );
  assert.deepEqual(await invoke('get_bridge_state'), { connected: true, cwd: b.cwd, sessionId: 'chat-b2' });

  const beforeAbort = children.map(child => child.commands.length);
  assert.equal(await invoke('abort'), null);
  assert.deepEqual(children.map((child, index) => ({
    file: child.file, running: child.exitCode === null,
    commands: child.commands.slice(beforeAbort[index]).map(command => command.type),
  })), [
    { file: children[0].file, running: true, commands: [] },
    { file: b.sessionFile, running: true, commands: [] },
    { file: b2File, running: true, commands: ['abort'] },
  ]);
});

test('S1.1 explicit A abort stays pinned after a foreground B switch loses its reply', async (t) => {
  const { a, b, file, children, invoke } = await twoProjects(t);
  const b2File = file('chat-b2', b.cwd);
  await getOrCreatePiRpc(b.cwd, b2File);
  const deliver = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const response = await deliver(url, options);
    if (JSON.parse(String(options?.body)).cmd === 'switch_session') throw new TypeError('Failed to fetch');
    return response;
  };
  await assert.rejects(invoke('switch_session', { payload: { workingDirectory: b.cwd, sessionPath: b2File } }), TypeError);
  assert.deepEqual(await invoke('get_bridge_state'), { connected: true, cwd: b.cwd, sessionId: 'chat-b2' });

  const beforeAbort = children.map(child => child.commands.length);
  assert.equal(await invoke('abort', { payload: a }), null);
  assert.deepEqual(children.map((child, index) => child.commands.slice(beforeAbort[index]).map(command => command.type)), [
    ['abort'], [], [],
  ]);
});

test('S1.1 single-pane send waits for a cold connection without duplicate startup', async (t) => {
  const f = fixture(t);
  const invoke = webInvoke(t);
  const sessionFile = f.file('cold', f.root);
  await invoke('connect', { payload: { workingDirectory: f.root, sessionFile } });
  assert.deepEqual(await sendPromptPi('cold-send', 'First prompt', invoke), { id: 'cold-send' });
  assert.deepEqual(f.children.map(child => ({ cwd: child.cwd, file: child.file, commands: child.commands.map(cmd => cmd.type) })), [
    { cwd: f.root, file: sessionFile, commands: ['get_state', 'prompt'] },
  ]);
});

test('S1.2 partial targets cannot inherit the foreground session', async (t) => {
  const f = fixture(t);
  const invoke = webInvoke(t);
  const file = f.file('active', f.root);
  await getOrCreatePiRpc(f.root, file);
  await invoke('connect', { payload: { workingDirectory: f.root, sessionFile: file } });
  const [child] = f.children;
  const before = child.commands.length;
  const prompt = await Promise.allSettled([invoke('send_prompt', { payload: { id: 'partial', message: 'Do not dispatch', cwd: f.root } })]);
  const abort = await Promise.allSettled([invoke('abort', { payload: { cwd: f.root } })]);
  assert.deepEqual({ outcomes: [...prompt, ...abort].map(outcome => outcome.status), commands: child.commands.slice(before),
    processes: f.children.map(process => process.exitCode) }, {
    outcomes: ['rejected', 'rejected'], commands: [], processes: [null],
  });
});

test('S1.2 an old runtime identity cannot command a replacement at the same session file', async (t) => {
  const f = fixture(t);
  const invoke = webInvoke(t);
  const file = f.file('replaced', f.root);
  await getOrCreatePiRpc(f.root, file);
  const connect = () => invoke<{ runtimeId?: string }>('connect', { payload: { workingDirectory: f.root, sessionFile: file } });
  const old = await connect();
  await invoke('stop_session', { payload: { cwd: f.root, sessionFile: file } });
  await getOrCreatePiRpc(f.root, file);
  const replacement = await connect();
  const [first, second] = f.children;
  const before = second.commands.length;
  const stale = { cwd: f.root, sessionFile: file, runtimeId: old.runtimeId };
  const outcomes = await Promise.allSettled([
    invoke('send_prompt', { payload: { ...stale, id: 'old-send', message: 'Do not dispatch' } }),
    abortPi(invoke, stale),
    invoke('stop_session', { payload: stale }),
  ]);
  assert.deepEqual({ distinctIdentity: Boolean(old.runtimeId && replacement.runtimeId && old.runtimeId !== replacement.runtimeId),
    outcomes: outcomes.map(outcome => outcome.status), commands: second.commands.slice(before),
    processes: f.children.map(child => child.exitCode) }, {
    distinctIdentity: true, outcomes: ['rejected', 'rejected', 'rejected'], commands: [], processes: [0, null],
  });
  assert.deepEqual(await sendPromptPi('current-send', 'Current runtime', invoke, undefined, undefined,
    { ...stale, runtimeId: replacement.runtimeId }), { id: 'current-send' });
  assert.equal(first.commands.some(command => command.id === 'current-send'), false);
  assert.equal(second.commands[second.commands.length - 1]?.id, 'current-send');
});

test('S1–S2 projects owned Pi notify and Gentle setStatus without replaying notices', async (t) => {
  const f = fixture(t);
  const a = f.file('command-output');
  const b = f.file('other-output');
  await getOrCreatePiRpc(f.root, a);
  await getOrCreatePiRpc(f.root, b);
  const child = f.children[0];
  const owner = { cwd: f.root, sessionFile: a, sessionId: path.basename(a) };
  const events: any[] = [];
  const stream = { write: (chunk: string) => { events.push(JSON.parse(chunk.slice(6).trim()).payload); } } as any;
  addSseClient(stream);
  t.after(() => removeSseClient(stream));

  const notify = { type: 'extension_ui_request', id: 'notice', method: 'notify', message: '**Example** <literal>\n  indented', notifyType: 'info' };
  const status = { type: 'extension_ui_request', method: 'setStatus', statusKey: 'gentle:mode' };
  const live = (sessionFile: string) => handleIpcCommand('connect', { payload: { workingDirectory: f.root, sessionFile, liveOnly: true } });
  const before = child.commands.length;
  child.event({ ...notify, cwd: '/unrelated' });
  child.event({ ...status, statusText: 'SUPER YOLO', cwd: '/unrelated' });
  child.event({ ...status, statusKey: 'other-extension', statusText: 'unrelated status' });
  assert.deepEqual(child.commands.slice(before), [], 'fire-and-forget frames never elicit a Pi command');
  const known = await live(a);
  const unrelated = await live(b);
  child.event(status); // Pi omits statusText when clearing the key.
  const cleared = await live(a);

  assert.deepEqual(events.filter(event => event.method === 'notify'), [{ ...notify, ...owner }]);
  assert.deepEqual(events.filter(event => event.type === 'web_gentle_mode'), [
    { type: 'web_gentle_mode', ...owner, gentleMode: 'SUPER YOLO' },
    { type: 'web_gentle_mode', ...owner, gentleMode: null },
  ]);
  assert.deepEqual([known.gentleMode, unrelated.gentleMode, cleared.gentleMode], ['SUPER YOLO', null, null]);
  assert.deepEqual(known.messages, []);
  assert.deepEqual(known.pendingExtensionPrompts, []);
  assert.deepEqual(known.activity, 'idle');
});

test('S1.1 web prompt stays in selected project during background reattachment', async (t) => {
  const f = fixture(t);
  const aCwd = path.join(f.root, 'project-a');
  const bCwd = path.join(f.root, 'project-b');
  fs.mkdirSync(aCwd);
  fs.mkdirSync(bCwd);
  const a = f.file('project-a');
  const b = f.file('project-b');
  await getOrCreatePiRpc(aCwd, a);
  await getOrCreatePiRpc(bCwd, b);
  const originals = { window: globalThis.window, EventSource: globalThis.EventSource, fetch: globalThis.fetch };
  const sources: any[] = [];
  const listeners = new Map<string, EventListener>();
  const win: any = {
    addEventListener(name: string, callback: EventListener) { listeners.set(name, callback); },
    dispatchEvent(event: Event) { listeners.get(event.type)?.(event); return true; },
  };
  class FakeSource {
    onopen?: () => void;
    constructor(_url: string) { sources.push(this); }
    close() {}
  }
  let releaseB!: () => void;
  const bGate = new Promise<void>((resolve) => { releaseB = resolve; });
  let restoredA!: () => void;
  const aRestored = new Promise<void>((resolve) => { restoredA = resolve; });
  Object.assign(globalThis, { window: win, EventSource: FakeSource, fetch: async (_url: string, options: any) => {
    const { cmd, args } = JSON.parse(options.body);
    if (args?.__reattach && args.payload.workingDirectory === bCwd) await bGate;
    const result = await handleIpcCommand(cmd, args);
    if (args?.__reattach && args.payload.workingDirectory === aCwd) restoredA();
    return { ok: true, json: async () => ({ result }) };
  } });
  try {
    initWebIpcClient();
    win.dispatchEvent(new Event('pi:web-auth-ready'));
    const ipc = win.__TAURI_INTERNALS__;
    await ipc.invoke('connect', { payload: { workingDirectory: aCwd, sessionFile: a } });
    await ipc.invoke('connect', { payload: { workingDirectory: bCwd, sessionFile: b } });
    sources[0].onopen();
    await aRestored;
    await sendPromptPi('s1-1', 'project B prompt', undefined, ipc.invoke);
    const promptsA = f.children[0].commands.filter((command) => command.type === 'prompt');
    const promptsB = f.children[1].commands.filter((command) => command.type === 'prompt');
    assert.deepEqual(promptsA, []);
    assert.equal(promptsB.length, 1);
    assert.equal(promptsB[0].message, 'project B prompt');
    assert.equal(f.children[1].cwd, bCwd);
    assert.equal(promptsB[0].streamingBehavior, 'steer', 'omitted behavior defaults to steering on the selected project');
  } finally {
    releaseB();
    Object.assign(globalThis, originals);
  }
});

test('web prompt preserves explicit streaming behavior without sending an abort', async (t) => {
  const f = fixture(t);
  const file = f.file('active');
  await getOrCreatePiRpc(f.root, file);
  const child = f.children[0];
  child.busy = true;
  child.event({ type: 'agent_start' });
  const before = child.commands.length;
  const prompts = ['steer', 'followUp'].map(streamingBehavior => ({
    id: `request-${streamingBehavior}`, message: `prompt ${streamingBehavior}`, streamingBehavior,
  }));
  for (const prompt of prompts) {
    const payload = { ...prompt, cwd: f.root, sessionFile: file };
    assert.deepEqual(await handleIpcCommand('send_prompt', { payload }), { id: prompt.id });
  }
  assert.deepEqual(child.commands.slice(before), prompts.map(prompt => ({ type: 'prompt', ...prompt })));
  assert.equal((await f.connect(file)).activity, 'busy');
});

test('S1.2 mismatched project and session reject without commands or activity changes', async (t) => {
  const f = fixture(t);
  const aCwd = path.join(f.root, 'project-a');
  const bCwd = path.join(f.root, 'project-b');
  fs.mkdirSync(aCwd);
  fs.mkdirSync(bCwd);
  const a = f.file('project-a');
  const b = f.file('project-b');
  await getOrCreatePiRpc(aCwd, a);
  await getOrCreatePiRpc(bCwd, b);
  const events: any[] = [];
  const stream = { write: (chunk: string) => { events.push(JSON.parse(chunk.slice(6).trim())); } } as any;
  addSseClient(stream);
  t.after(() => removeSseClient(stream));
  const before = f.children.map((child) => child.commands.slice());
  let error: unknown;
  try {
    await handleIpcCommand('send_prompt', { payload: { id: 's1-2', message: 'wrong project', cwd: bCwd, sessionFile: a } });
  } catch (err) { error = err; }
  assert.deepEqual(f.children.map((child) => child.commands), before, 'rejected prompt must not send commands');
  assert.deepEqual(events, [], 'rejected prompt must not change session activity');
  assert.ok(error instanceof Error, 'mismatched identity must be rejected');
});

test('web child exit reports project-scoped disconnected/error state to subscribers', async (t) => {
  const f = fixture(t);
  const events: any[] = [];
  const stream = { write: (chunk: string) => { events.push(JSON.parse(chunk.slice(6).trim())); } } as any;
  addSseClient(stream);
  t.after(() => removeSseClient(stream));
  for (const code of [0, 1]) {
    const file = f.file(`exit-${code}`);
    await getOrCreatePiRpc(f.root, file);
    const child = f.children[f.children.length - 1];
    child.event({ type: 'message_start', message: { role: 'assistant', content: '' } });
    child.exitCode = code;
    child.emit('exit', code, null);
    const status = events.filter((e) => e.event === 'pi://status-change').pop()?.payload;
    assert.equal(status?.state, code === 0 ? 'disconnected' : 'error');
    assert.equal(status?.cwd, f.root);
    assert.equal(status?.sessionId, path.basename(file));
  }
});

test('browser disconnect and SSE removal preserve the same working process and live messages', async (t) => {
  const f = fixture(t);
  const file = f.file('active');
  await getOrCreatePiRpc(f.root, file);
  const child = f.children[0];
  child.busy = true;
  child.messages = [{ role: 'user', content: 'work' }, { role: 'assistant', content: 'live progress' }];
  child.event({ type: 'agent_start' });
  child.event({ type: 'message_start', message: child.messages[1] });
  const stream = { write() {} } as any;
  addSseClient(stream);
  removeSseClient(stream);
  assert.equal(await handleIpcCommand('disconnect'), null);
  assert.equal(child.exitCode, null);
  const result = await f.connect(file);
  assert.equal(f.children.length, 1);
  assert.equal(result.activity, 'busy');
  assert.deepEqual(result.messages, child.messages);
  child.busy = false;
  child.event({ type: 'agent_end' });
  assert.equal((await f.connect(file)).activity, 'idle');
});

test('pending prompts survive reconnect and cannot be answered by another session or twice', async (t) => {
  const f = fixture(t);
  const a = f.file('a');
  const b = f.file('b');
  await getOrCreatePiRpc(f.root, a);
  await getOrCreatePiRpc(f.root, b);
  f.children[0].event({ type: 'extension_ui_request', id: 'approve', method: 'confirm', title: 'Continue?' });
  const snapshot = await f.connect(a);
  assert.equal(snapshot.activity, 'waiting');
  assert.equal(snapshot.pendingExtensionPrompts[0].id, 'approve');
  assert.equal(snapshot.pendingExtensionPrompts[0].sessionFile, a);
  const before = f.children[1].commands.length;
  await assert.rejects(handleIpcCommand('send_extension_ui_response', { payload: { id: 'approve', sessionFile: b, confirmed: true } }), /pending|request/i);
  assert.equal(f.children[1].commands.length, before);
  await handleIpcCommand('send_extension_ui_response', { payload: { id: 'approve', sessionFile: a, confirmed: true } });
  assert.equal(f.children[0].commands[f.children[0].commands.length - 1].type, 'extension_ui_response');
  await assert.rejects(handleIpcCommand('send_extension_ui_response', { payload: { id: 'approve', sessionFile: a, confirmed: true } }), /pending|request/i);
  const answered = await f.connect(a);
  assert.deepEqual(answered.pendingExtensionPrompts, []);
  assert.equal(answered.activity, 'idle');
});

test('web command replies S1.2: a same-ID select stays answerable while only the response acknowledges the prompt', async (t) => {
  const f = fixture(t);
  const file = f.file('origin');
  const other = f.file('other');
  await getOrCreatePiRpc(f.root, file);
  await getOrCreatePiRpc(f.root, other);
  const [child, otherChild] = f.children;
  child.autoReplyToPrompts = false;
  const events: any[] = [];
  const stream = { write: (chunk: string) => { events.push(JSON.parse(chunk.slice(6).trim())); } } as any;
  addSseClient(stream);
  t.after(() => removeSseClient(stream));

  const id = 'shared-id';
  let acknowledged = false;
  const promptSent = new Promise<void>(resolve => child.stdin.once('data', () => resolve()));
  const prompt = handleIpcCommand('send_prompt', { payload: { id, message: 'Show a choice', cwd: f.root, sessionFile: file } })
    .then(result => { acknowledged = true; return result; });
  await promptSent;

  const label = 'Second option — unchanged';
  const request = { type: 'extension_ui_request', id, method: 'select', options: ['First option', label] };
  const ownedRequest = { ...request, cwd: f.root, sessionFile: file, sessionId: path.basename(file) };
  child.event(request);
  const otherReplyBaseline = otherChild.commands.filter(command => command.type === 'extension_ui_response');
  const snapshot = await f.connect(file);
  await f.connect(other);
  const visibleRequest = events.find(event => event.event === 'pi://event' && event.payload.id === id)?.payload;
  const answer = await handleIpcCommand('send_extension_ui_response', {
    payload: { id, method: 'select', value: label, cwd: f.root, sessionFile: file },
  }).catch((error: Error) => error.message);
  const acknowledgedBeforeResponse = acknowledged;
  child.event({ type: 'response', id, command: 'prompt', success: true });
  assert.deepEqual(await prompt, { id });

  assert.deepEqual({
    acknowledgedBeforeResponse,
    visibleRequest,
    activity: snapshot.activity,
    pendingExtensionPrompts: snapshot.pendingExtensionPrompts,
    answer,
    originReplies: child.commands.filter(command => command.type === 'extension_ui_response'),
    otherReplies: otherChild.commands.filter(command => command.type === 'extension_ui_response'),
  }, {
    acknowledgedBeforeResponse: false,
    visibleRequest: ownedRequest,
    activity: 'waiting',
    pendingExtensionPrompts: [ownedRequest],
    answer: { id, success: true },
    originReplies: [{ type: 'extension_ui_response', id, value: label }],
    otherReplies: otherReplyBaseline,
  });
  assert.deepEqual((await f.connect(file)).pendingExtensionPrompts, []);
});

test('web slash menu releases live and reattached composer state only on a handled prompt ACK', async (t) => {
  const f = fixture(t);
  const file = f.file('command-menu');
  const sessionId = path.basename(file);
  await getOrCreatePiRpc(f.root, file);
  const child = f.children[0];
  child.autoReplyToPrompts = false;
  const events: any[] = [];
  const stream = { write: (chunk: string) => events.push(JSON.parse(chunk.slice(6).trim()).payload) } as any;
  addSseClient(stream);
  t.after(() => removeSseClient(stream));

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const id = 'menu-command';
  const sent = new Promise<void>(resolve => child.stdin.once('data', () => resolve()));
  const result = handleIpcCommand('send_prompt', { payload: { id, message: '/menu', cwd: f.root, sessionFile: file } })
    .catch((error: Error) => ({ error: error.message }));
  await sent;
  child.event({ type: 'extension_ui_request', id: 'menu-choice', method: 'select', options: ['Open'] });
  assert.equal((await f.connect(file)).activity, 'waiting');
  // Explicitly outlast the normal RPC timeout while the menu is still open.
  t.mock.timers.tick(16_000);
  assert.deepEqual(await handleIpcCommand('send_extension_ui_response', {
    payload: { id: 'menu-choice', sessionFile: file, cwd: f.root, value: 'Open' },
  }), { id: 'menu-choice', success: true });
  assert.equal((await f.connect(file)).activity, 'busy', 'writing the dialog answer does not finish the command');
  const activityBeforeReply = events.filter(event => event.type === 'web_runtime_activity');
  assert.equal(activityBeforeReply[activityBeforeReply.length - 1]?.activity, 'busy');
  child.event({ type: 'response', command: 'get_state', id, success: true, data: { disposition: 'handled' } });
  assert.equal((await f.connect(file)).activity, 'busy', 'an unrelated response must not acknowledge this command');
  child.event({ type: 'response', command: 'prompt', id, success: true, data: { disposition: 'handled' } });
  const reply = await result;
  const snapshot = await f.connect(file);
  assert.equal(snapshot.activity, 'idle');
  assert.deepEqual(snapshot.pendingExtensionPrompts, []);
  assert.deepEqual(reply, { id, handled: true });
  const statusEvents = events.filter(event => event.type === 'session_status_changed');
  const activityEvents = events.filter(event => event.type === 'web_runtime_activity');
  assert.equal(statusEvents[statusEvents.length - 1]?.status, 'completed');
  assert.deepEqual(activityEvents[activityEvents.length - 1], {
    type: 'web_runtime_activity', cwd: f.root, sessionFile: file, sessionId, activity: 'idle', handledPromptId: id,
  });
  assert.equal(events.some(event => event.type === 'agent_settled'), false);
  assert.deepEqual(child.commands.filter(command => command.type === 'extension_ui_response'), [
    { type: 'extension_ui_response', id: 'menu-choice', value: 'Open' },
  ]);
  assert.equal(f.children.length, 1);
  assert.equal(child.exitCode, null);
});

test('web timed dialog expires locally and does not suspend the next prompt deadline', async (t) => {
  const f = fixture(t);
  const file = f.file('timed-menu');
  await getOrCreatePiRpc(f.root, file);
  const child = f.children[0];
  child.autoReplyToPrompts = false;
  const events: any[] = [];
  const stream = { write: (chunk: string) => events.push(JSON.parse(chunk.slice(6).trim()).payload) } as any;
  addSseClient(stream);
  t.after(() => removeSseClient(stream));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const submit = async (id: string, message: string) => {
    const sent = new Promise<void>(resolve => child.stdin.once('data', () => resolve()));
    const result = handleIpcCommand('send_prompt', { payload: { id, message, sessionFile: file } })
      .catch((error: Error) => ({ error: error.message }));
    await sent;
    return { result };
  };
  const { result } = await submit('menu', '/menu');
  child.event({ type: 'extension_ui_request', id: 'timed-choice', method: 'select', options: ['Open'], timeout: 100 });
  t.mock.timers.tick(99);
  const waiting = await f.connect(file);
  assert.equal(waiting.activity, 'waiting');
  assert.equal(waiting.pendingExtensionPrompts[0].timeout, 1);
  t.mock.timers.tick(1);
  assert.deepEqual(events.filter(event => event.type === 'web_extension_ui_expired'), [{
    type: 'web_extension_ui_expired', id: 'timed-choice', cwd: f.root, sessionFile: file, sessionId: path.basename(file),
  }]);
  child.event({ type: 'response', command: 'prompt', id: 'menu', success: true, data: { disposition: 'handled' } });
  assert.deepEqual(await result, { id: 'menu', handled: true });
  const snapshot = await f.connect(file);
  assert.deepEqual({ activity: snapshot.activity, pending: snapshot.pendingExtensionPrompts }, { activity: 'idle', pending: [] });
  await assert.rejects(handleIpcCommand('send_extension_ui_response', { payload: { id: 'timed-choice', sessionFile: file, value: 'Open' } }), /No pending extension UI request/);
  assert.deepEqual(child.commands.filter(command => command.type === 'extension_ui_response'), []);
  const next = await submit('next', 'next prompt');
  t.mock.timers.tick(15_000);
  assert.deepEqual(await next.result, { error: 'Timeout waiting for response to prompt (15000ms)' });
});

test('web prompt ACK and complete agent turn in one stdout chunk leave the project completed', async (t) => {
  const f = fixture(t);
  const file = f.file('quick-turn');
  await getOrCreatePiRpc(f.root, file);
  const child = f.children[0];
  child.autoReplyToPrompts = false;
  const statuses: string[] = [];
  const stream = { write: (chunk: string) => {
    const event = JSON.parse(chunk.slice(6).trim()).payload;
    if (event.type === 'session_status_changed') statuses.push(event.status);
  } } as any;
  addSseClient(stream);
  t.after(() => removeSseClient(stream));
  const id = 'quick';
  const sent = new Promise<void>(resolve => child.stdin.once('data', () => resolve()));
  const result = handleIpcCommand('send_prompt', { payload: { id, message: 'Hello', sessionFile: file } });
  await sent;
  child.stdout.write([
    { type: 'response', command: 'prompt', id, success: true, data: { disposition: 'started' } },
    { type: 'agent_start' }, { type: 'agent_end' },
  ].map(frame => JSON.stringify(frame) + '\n').join(''));
  assert.deepEqual(await result, { id });
  assert.equal((await f.connect(file)).activity, 'idle');
  assert.equal(statuses[statuses.length - 1], 'completed');
});

test('web handled ACK leaves later dialog requests and real agent activity intact', async (t) => {
  const f = fixture(t);
  const file = f.file('concurrent-command');
  await getOrCreatePiRpc(f.root, file);
  const child = f.children[0];
  child.autoReplyToPrompts = false;
  const id = 'command';
  const sent = new Promise<void>(resolve => child.stdin.once('data', () => resolve()));
  const result = handleIpcCommand('send_prompt', { payload: { id, message: '/menu', sessionFile: file } });
  await sent;
  child.event({ type: 'agent_start' });
  child.event({ type: 'extension_ui_request', id: 'other', method: 'confirm' });
  child.event({ type: 'response', command: 'prompt', id, success: true, data: { disposition: 'handled' } });
  assert.deepEqual(await result, { id, handled: true });
  const waiting = await f.connect(file);
  assert.equal(waiting.activity, 'waiting');
  assert.deepEqual(waiting.pendingExtensionPrompts.map((request: { id: string }) => request.id), ['other']);
  await handleIpcCommand('send_extension_ui_response', { payload: { id: 'other', sessionFile: file, confirmed: true } });
  assert.equal((await f.connect(file)).activity, 'busy');
  child.event({ type: 'agent_end' });
  assert.equal((await f.connect(file)).activity, 'idle');
});

test('web dialog answer resumes a genuine run until agent events settle it', async (t) => {
  const f = fixture(t);
  const file = f.file('real-turn');
  await getOrCreatePiRpc(f.root, file);
  const child = f.children[0];
  const statuses: string[] = [];
  const stream = { write: (chunk: string) => {
    const event = JSON.parse(chunk.slice(6).trim()).payload;
    if (event.type === 'session_status_changed') statuses.push(event.status);
  } } as any;
  addSseClient(stream);
  t.after(() => removeSseClient(stream));
  child.event({ type: 'agent_start' });
  child.event({ type: 'extension_ui_request', id: 'agent-question', method: 'confirm' });
  assert.equal((await f.connect(file)).activity, 'waiting');
  await handleIpcCommand('send_extension_ui_response', { payload: { id: 'agent-question', sessionFile: file, confirmed: true } });
  assert.equal((await f.connect(file)).activity, 'busy');
  child.event({ type: 'agent_end' });
  assert.equal((await f.connect(file)).activity, 'idle');
  assert.deepEqual(statuses, ['working', 'waiting', 'working', 'completed']);
});

test('explicit session answers do not depend on the globally active project', async (t) => {
  const f = fixture(t);
  const a = f.file('background');
  await getOrCreatePiRpc(f.root, a);
  f.children[0].event({ type: 'extension_ui_request', id: 'background-request', method: 'confirm' });
  await handleIpcCommand('connect', { payload: { workingDirectory: path.join(f.root, 'other-project') } });
  await handleIpcCommand('send_extension_ui_response', { payload: { sessionFile: a, id: 'background-request', confirmed: true } });
  assert.equal(f.children[0].commands[f.children[0].commands.length - 1].id, 'background-request');
});

test('pool pressure preserves waiting sessions and concurrent attachment creates one process', async (t) => {
  const f = fixture(t);
  const a = f.file('waiting');
  await Promise.all([getOrCreatePiRpc(f.root, a), getOrCreatePiRpc(f.root, a)]);
  assert.equal(f.children.length, 1);
  f.children[0].event({ type: 'extension_ui_request', id: 'input', method: 'input' });
  for (let i = 0; i < 4; i++) await getOrCreatePiRpc(f.root, f.file(`idle-${i}`));
  assert.equal(f.children[0].exitCode, null);
  assert.equal((await f.connect(a)).activity, 'waiting');
});

test('S2.3 reattachment retains jobs and pool pressure preserves their process', async (t) => {
  const f = fixture(t);
  const file = f.file('background-job');
  await getOrCreatePiRpc(f.root, file);
  const child = f.children[0];
  child.event({ type: 'tool_execution_end', toolCallId: 'start', toolName: 'bash_background', result: { details: { gentleJobs: { id: 'job-1' } } } });
  child.event({ type: 'agent_end' });
  const snapshot = await f.connect(file);
  assert.equal(snapshot.activity, 'idle', 'a job must not report agent streaming');
  assert.deepEqual(snapshot.activeJobs, ['job-1']);
  for (let i = 0; i < 4; i++) await getOrCreatePiRpc(f.root, f.file(`job-pressure-${i}`));
  assert.equal(child.exitCode, null, 'an active background job protects its process from pruning');
  child.event({ type: 'message_end', message: { role: 'custom', customType: 'gentle-jobs.notice', details: { gentleJobs: { id: 'job-1' } }, content: '' } });
  assert.deepEqual((await f.connect(file)).activeJobs, []);
});

test('abort leaves process alive, explicit stop targets one session and stale responses never spawn', async (t) => {
  const f = fixture(t);
  const a = f.file('a');
  const b = f.file('b');
  await getOrCreatePiRpc(f.root, a);
  await getOrCreatePiRpc(f.root, b);
  await handleIpcCommand('abort', { payload: { sessionFile: a } });
  assert.equal(f.children[0].commands[f.children[0].commands.length - 1].type, 'abort');
  assert.equal(f.children[0].exitCode, null);
  f.children[0].event({ type: 'extension_ui_request', id: 'stale', method: 'input' });
  await handleIpcCommand('stop_session', { payload: { sessionFile: a } });
  assert.equal(f.children[0].exitCode, 0);
  assert.equal(f.children[1].exitCode, null);
  await assert.rejects(handleIpcCommand('send_extension_ui_response', { payload: { id: 'stale', sessionFile: a, value: 'x' } }), /active|pending/i);
  assert.equal(f.children.length, 2);
});
