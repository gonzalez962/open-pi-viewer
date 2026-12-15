import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import React from 'react';
import { createInitialMultiProjectState, INITIAL_STATE, multiProjectChatReducer } from '@core/reducer';
import { useSessions, type UseSessionsOptions } from '@features/sessions/hooks/useSessions';
import { loadSessionMessagesPi, newSessionPi, sendExtensionUiResponsePi, setModelPi, setThinkingLevelPi, switchSessionPi } from '@infra/bridge';

test('S1.2 switch restoration captures originating cwd and result session identity', async () => {
  const internal = (React as any).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher;
  const previousDispatcher = internal.current;
  const previousWindow = globalThis.window;
  const previousIsTauri = (globalThis as any).isTauri;
  let finish!: (value: any) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  const restored: any[] = [];
  const win: any = { isTauri: true, __IS_WEB_IPC__: true, __TAURI_INTERNALS__: { invoke: async (cmd: string) => {
    if (cmd === 'switch_session') return pending;
    if (cmd === 'list_sessions') return [];
    return null;
  } } };
  Object.assign(globalThis, { window: win, isTauri: true });
  internal.current = { useRef(value: any) { return { current: value }; }, useCallback(fn: any) { return fn; }, useEffect() {} };
  const options: any = {
    activeProjectId: 'A', config: { workingDirectory: '/a' }, connectionStatus: 'connected',
    isBusy: false, isConnected: true, isConnecting: false, isResetting: false, isSwitchingSession: false,
    sessionId: 'old', sessionFile: '/a/old', showSettings: false,
    dispatch() {}, t: (key: string) => key, setShowSettings() {}, requestFileTreeRefresh() {},
    restoreExtensionPrompts: (requests: any[]) => restored.push(...requests),
    pinAndHide() {}, scrollToBottomNextFrame() {}, startConnection: async () => {},
  };
  try {
    const hook = useSessions(options);
    const switching = hook.handleSelectSession({ id: 'new', path: '/a/new', firstMessage: '', messageCount: 0, isActive: false });
    options.config = { workingDirectory: '/b' };
    finish({ cancelled: false, sessionId: 'new', sessionFile: '/a/new', activity: 'waiting', pendingExtensionPrompts: [{ type: 'extension_ui_request', id: 'q', method: 'input' }] });
    await switching;
    assert.deepEqual(restored, [{ type: 'extension_ui_request', id: 'q', method: 'input', cwd: '/a', sessionId: 'new', sessionFile: '/a/new' }]);
  } finally { internal.current = previousDispatcher; Object.assign(globalThis, { window: previousWindow, isTauri: previousIsTauri }); }
});

test('S2.1 delayed creation dispatches only to originating project and leaves B conversation alone', async () => {
  const internal = (React as any).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher;
  const previousDispatcher = internal.current;
  const previousWindow = globalThis.window;
  const previousIsTauri = (globalThis as any).isTauri;
  const refs: any[] = [];
  let index = 0;
  const actions: any[] = [];
  const calls: any[] = [];
  let resolveNew!: (value: any) => void;
  const pending = new Promise((resolve) => { resolveNew = resolve; });
  const win: any = { isTauri: true, __IS_WEB_IPC__: true, __TAURI_INTERNALS__: { invoke: async (cmd: string, args: any) => {
    calls.push({ cmd, args });
    if (cmd === 'new_session') return pending;
    if (cmd === 'list_sessions') return [];
    return null;
  } } };
  Object.assign(globalThis, { window: win, isTauri: true });
  internal.current = {
    useRef(value: any) { const i = index++; return refs[i] ?? (refs[i] = { current: value }); },
    useCallback(fn: any) { return fn; },
    useEffect() {},
  };
  const options: any = {
    activeProjectId: 'A', config: { workingDirectory: '/a' }, connectionStatus: 'connected',
    isBusy: false, isConnected: true, isConnecting: false, isResetting: false, isSwitchingSession: false,
    sessionId: 'old-a', sessionFile: '/a/old', showSettings: false,
    dispatch: (action: any) => actions.push(action), t: (key: string) => key,
    setShowSettings() {}, requestFileTreeRefresh() {}, pinAndHide() {}, scrollToBottomNextFrame() {}, startConnection: async () => {},
  };
  try {
    index = 0;
    const a = useSessions(options);
    const creation = a.handleNewConversation();
    index = 0;
    useSessions({ ...options, activeProjectId: 'B', config: { workingDirectory: '/b' }, sessionId: 'old-b', sessionFile: '/b/old' });
    resolveNew({ cancelled: false, sessionId: 'new-a', sessionFile: '/a/new' });
    await creation;
    await Promise.resolve();
    const newActions = actions.filter((action) => action.type.startsWith('NEW_CONVERSATION_'));
    assert.deepEqual(newActions.map((action) => [action.type, action.targetProjectId]), [['NEW_CONVERSATION_START', 'A'], ['NEW_CONVERSATION_SUCCESS', 'A']]);
    assert.equal(newActions[1].payload.sessionId, 'new-a');
    assert.deepEqual(calls.find((call) => call.cmd === 'new_session')?.args, { payload: { workingDirectory: '/a' } });
    const lists = actions.filter((action) => action.type.startsWith('LOAD_SESSIONS_'));
    assert.ok(lists.every((action) => action.targetProjectId === 'A'));
  } finally { internal.current = previousDispatcher; Object.assign(globalThis, { window: previousWindow, isTauri: previousIsTauri }); }
});

test('S2.1 older history completes in A after focus changes to B', async (t) => {
  const internal = (React as any).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher;
  const previousDispatcher = internal.current;
  const previousWindow = globalThis.window;
  const previousIsTauri = (globalThis as any).isTauri;
  const refs: { current: unknown }[] = [];
  let index = 0;
  let state = createInitialMultiProjectState('A', { ...INITIAL_STATE, sessionId: 'a', sessionFile: '/a/live.jsonl', hasMoreMessages: true });
  const setupB = { ...INITIAL_STATE, sessionId: 'b', sessionFile: '/b/live.jsonl', hasMoreMessages: true };
  state = multiProjectChatReducer(state, { type: 'INIT_PROJECT_STATE', payload: { projectId: 'B', state: setupB } });
  let finish!: (reply: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  let requestedFile: unknown;
  const win = { isTauri: true, __IS_WEB_IPC__: true, __TAURI_INTERNALS__: { invoke: async (cmd: string, args: any) => {
    if (cmd !== 'switch_session' && cmd !== 'get_messages') throw new Error(`Unexpected IPC: ${cmd}`);
    requestedFile = args?.payload?.sessionFile ?? args?.payload?.sessionPath;
    return pending;
  } } };
  Object.assign(globalThis, { window: win, isTauri: true });
  internal.current = {
    useRef(initial: unknown) { const i = index++; return refs[i] ?? (refs[i] = { current: initial }); },
    useCallback(fn: unknown) { return fn; }, useEffect() {},
  };
  t.after(() => {
    internal.current = previousDispatcher;
    Object.assign(globalThis, { window: previousWindow, isTauri: previousIsTauri });
  });
  const options: UseSessionsOptions = {
    activeProjectId: 'A', config: { workingDirectory: '/a', nodePath: '', piEntrypoint: '' }, connectionStatus: 'connected',
    isBusy: false, isConnected: true, isConnecting: false, isResetting: false, isSwitchingSession: false,
    sessionId: 'a', sessionFile: '/a/live.jsonl', showSettings: false,
    dispatch: action => { state = multiProjectChatReducer(state, action); }, t: key => key,
    setShowSettings() {}, requestFileTreeRefresh() {}, pinAndHide() {}, scrollToBottomNextFrame() {}, startConnection: async () => {},
  };
  const loading = useSessions(options).handleLoadOlderMessages();
  state = multiProjectChatReducer(state, { type: 'SET_ACTIVE_PROJECT', payload: { projectId: 'B' } });
  index = 0;
  useSessions({ ...options, activeProjectId: 'B', config: { ...options.config, workingDirectory: '/b' }, sessionId: 'b', sessionFile: '/b/live.jsonl' });
  finish({ cancelled: false, sessionId: 'a', sessionFile: '/a/live.jsonl', hasMore: false,
    messages: [{ role: 'user', id: 'a-earlier', timestamp: 1, content: 'Earlier in A' }] });
  await loading;
  assert.deepEqual({
    requestedFile, focus: state.activeProjectId,
    a: { sessionId: state.projects.A.sessionId, messages: state.projects.A.messages.map(message => message.content), hasMore: state.projects.A.hasMoreMessages },
    bUnchanged: state.projects.B === setupB,
  }, {
    requestedFile: '/a/live.jsonl', focus: 'B',
    a: { sessionId: 'a', messages: ['Earlier in A'], hasMore: false }, bUnchanged: true,
  });
});

test('S2.1/S4.2 deleting an A archive does not supersede a pending new A conversation', async (t) => {
  const internal = (React as any).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher;
  const previousDispatcher = internal.current;
  const previousWindow = globalThis.window;
  const previousIsTauri = (globalThis as any).isTauri;
  const refs: { current: unknown }[] = [];
  let index = 0;
  const live = { id: 'a-live', path: '/a/live.jsonl', firstMessage: '', messageCount: 0, isActive: true };
  const archive = { id: 'a-archive', path: '/a/archive.jsonl', firstMessage: 'Archived A', messageCount: 1, isActive: false };
  const fresh = { ...live, id: 'a-fresh', path: '/a/fresh.jsonl' };
  const b = { ...INITIAL_STATE, sessionId: 'b-live', sessionFile: '/b/live.jsonl' };
  let listed = [live, archive];
  let state = createInitialMultiProjectState('B', b);
  state = multiProjectChatReducer(state, { type: 'INIT_PROJECT_STATE', payload: { projectId: 'A', state: {
    ...INITIAL_STATE, connectionStatus: 'connected', sessionId: live.id, sessionFile: live.path, sessions: listed,
  } } });
  let finish!: (result: { cancelled: boolean; sessionId: string; sessionFile: string }) => void;
  const pending = new Promise<Parameters<typeof finish>[0]>(resolve => { finish = resolve; });
  const mutations: unknown[] = [];
  const win = { isTauri: true, __IS_WEB_IPC__: true, __TAURI_INTERNALS__: { invoke: async (cmd: string, args: unknown) => {
    if (cmd === 'list_sessions') {
      assert.deepEqual(args, { payload: { workingDirectory: '/a' } });
      return listed;
    }
    mutations.push([cmd, args]);
    if (cmd === 'new_session') return pending;
    if (cmd === 'delete_session') {
      listed = [live];
      return { success: true, wasActive: false };
    }
    throw new Error(`Unexpected IPC: ${cmd}`);
  } } };
  Object.assign(globalThis, { window: win, isTauri: true });
  internal.current = {
    useRef(initial: unknown) { const i = index++; return refs[i] ?? (refs[i] = { current: initial }); },
    useCallback(fn: unknown) { return fn; }, useEffect() {},
  };
  t.after(() => {
    internal.current = previousDispatcher;
    Object.assign(globalThis, { window: previousWindow, isTauri: previousIsTauri });
  });

  const renderA = () => {
    index = 0;
    const a = state.projects.A;
    const options: UseSessionsOptions = {
      activeProjectId: 'A', config: { workingDirectory: '/a', nodePath: '', piEntrypoint: '' }, connectionStatus: a.connectionStatus,
      isBusy: false, isConnected: true, isConnecting: false, isResetting: a.isResetting, isSwitchingSession: a.isSwitchingSession,
      sessionId: a.sessionId, sessionFile: a.sessionFile, showSettings: false,
      dispatch: action => { state = multiProjectChatReducer(state, action); }, t: key => key,
      setShowSettings() {}, requestFileTreeRefresh() {}, pinAndHide() {}, scrollToBottomNextFrame() {}, startConnection: async () => {},
    };
    return useSessions(options);
  };
  const viewA = () => {
    const { sessionId, sessionFile, isResetting, sessions } = state.projects.A;
    return { sessionId, sessionFile, isResetting, sidebar: sessions.map(({ id, isActive }) => [id, isActive]) };
  };

  const creating = renderA().handleNewConversation();
  assert.equal(state.projects.A.isResetting, true);
  await renderA().handleDeleteSession(archive);
  // Mutation handlers launch the sidebar refresh without awaiting it.
  await setImmediate();
  assert.deepEqual(viewA(), { sessionId: live.id, sessionFile: live.path, isResetting: true, sidebar: [[live.id, true]] });

  listed = [fresh, { ...live, isActive: false }];
  finish({ cancelled: false, sessionId: fresh.id, sessionFile: fresh.path });
  await creating;
  await setImmediate();
  assert.deepEqual(mutations, [
    ['new_session', { payload: { workingDirectory: '/a' } }],
    ['delete_session', { payload: { sessionPath: archive.path, cwd: '/a' } }],
  ]);
  assert.deepEqual({ a: viewA(), focus: state.activeProjectId, bUnchanged: state.projects.B === b }, {
    a: { sessionId: fresh.id, sessionFile: fresh.path, isResetting: false, sidebar: [[fresh.id, true], [live.id, false]] },
    focus: 'B', bUnchanged: true,
  });
});

test('native session and runtime calls keep their original payloads', async (t) => {
  const previousWindow = globalThis.window;
  const calls: unknown[] = [];
  Object.assign(globalThis, { window: { __TAURI_INTERNALS__: {} } });
  t.after(() => Object.assign(globalThis, { window: previousWindow }));
  const invoke = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push([cmd, args]);
    return (cmd === 'send_extension_ui_response' ? { id: 'prompt', success: true } : null) as T;
  };
  await newSessionPi('/native', invoke);
  await switchSessionPi('/native/chat.jsonl', { loadAll: true }, invoke);
  await loadSessionMessagesPi('/native/chat.jsonl', { loadAll: true }, invoke);
  await setModelPi('fixture', 'native-model', invoke);
  await setThinkingLevelPi('low', invoke);
  await sendExtensionUiResponsePi({ id: 'prompt', confirmed: true }, invoke);
  assert.deepEqual(calls, [
    ['new_session', undefined],
    ['switch_session', { payload: { sessionPath: '/native/chat.jsonl', loadAll: true } }],
    ['switch_session', { payload: { sessionPath: '/native/chat.jsonl', loadAll: true } }],
    ['set_model', { provider: 'fixture', modelId: 'native-model' }],
    ['set_thinking_level', { level: 'low' }],
    ['send_extension_ui_response', { payload: { id: 'prompt', confirmed: true } }],
  ]);
});
