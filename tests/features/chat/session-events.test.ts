import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ExtensionUiPromptBar } from '@features/chat/components/ExtensionUiPromptBar';

import {
  SessionEventController,
  shouldRefreshWorkspaceOnEvent,
} from '@features/chat/session-events';
import { executeAutoStart } from '@features/chat/hooks/useSessionEvents';
import { ScopedExtensionUiDialogs } from '@features/chat/hooks/useExtensionUiDialog';
import {
  chatReducer, createInitialMultiProjectState, getActiveProjectState, INITIAL_STATE,
  multiProjectChatReducer, type ChatAction, type MultiProjectAction,
} from '@core/reducer';
import type { ConnectConfig } from '@core/types/connection';
import type { DiscoveredEnvironment } from '@infra/bridge';
import type {
  ExtensionUiRequest,
  ExtensionUiResponsePayload,
  RpcEventBase,
  SendExtensionUiResponseResult,
} from '@core/types/events';
import type { BridgeStatusPayload } from '@infra/bridge';
import type { ExtensionUiDialogAdapter } from '@core/protocol';

/**
 * NOTE on scope: SessionEventController itself already has substantial real-contract
 * coverage in tests/core/protocol.test.ts (session cwd switch identity, deferred/stale
 * response discarding, first/subsequent persistence checks, storage warnings, event
 * dispatch to the reducer, session stats refresh). This file adds only
 * `shouldRefreshWorkspaceOnEvent`, a decision extracted from App.tsx's former inline
 * `handleEventDispatch` (odd/tasks/architecture-restructure.md, T5d) that has no prior
 * coverage anywhere.
 */

function useWebTransport(t: test.TestContext) {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: { __isWebIpc: true } } });
  t.after(() => {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
}

const left = { cwd: '/a', sessionId: 'chat-a', sessionFile: '/a/chat.jsonl', runtimeId: 'runtime-a' };
const right = { cwd: '/b', sessionId: 'chat-b', sessionFile: '/b/chat.jsonl', runtimeId: 'runtime-b' };

function openConcurrentChats(options: Partial<ConstructorParameters<typeof SessionEventController>[0]> = {}) {
  let state = createInitialMultiProjectState('A');
  const dispatch = (action: MultiProjectAction) => { state = multiProjectChatReducer(state, action); };
  const focus = (projectId: string) => dispatch({ type: 'SET_ACTIVE_PROJECT', payload: { projectId } });
  const ready = (projectId: string, identity: typeof left) => {
    const payload = { ...identity, messages: [] };
    dispatch({ type: 'SESSION_READY', targetProjectId: projectId, payload });
  };
  ready('A', left);
  ready('B', right);
  const notifications: unknown[] = [];
  const controller = new SessionEventController({
    getCurrentConfig: () => ({ nodePath: 'node', piEntrypoint: 'pi.js', workingDirectory: state.activeProjectId === 'A' ? left.cwd : right.cwd }),
    getCurrentSessionId: () => getActiveProjectState(state).sessionId,
    getProjectSessionId: project => state.projects[project]?.sessionId ?? null,
    resolveTargetProjectId: cwd => cwd === left.cwd ? 'A' : cwd === right.cwd ? 'B' : cwd ? undefined : state.activeProjectId ?? undefined,
    dispatch,
    notifyAppEventFn: event => { notifications.push(event); },
    ...options,
  });
  const view = () => {
    const selected = getActiveProjectState(state);
    return {
      status: selected.connectionStatus, activity: selected.agentActivity,
      messages: selected.messages.map(({ content }) => content),
    };
  };
  return { controller, focus, ready, view, notifications };
}

test('web split S3.1: only the matching session and runtime can update a streaming transcript after focus or runtime changes', (t) => {
  useWebTransport(t);
  const { controller, focus, ready, view, notifications } = openConcurrentChats();
  const start = (owner: typeof left, text: string) => controller.handleEvent({
    type: 'message_start', ...owner, message: { id: text, role: 'assistant', content: text },
  });
  const delta = (owner: Partial<typeof left>, text: string) => controller.handleEvent({
    type: 'message_update', ...owner, assistantMessageEvent: { type: 'text_delta', delta: text },
  });
  const streaming = (text: string) => ({ status: 'connected', activity: 'busy', messages: [text] });

  start(left, 'A:');
  focus('B');
  start(right, 'B:');
  delta(left, ' first');
  delta(right, ' first');
  delta({}, ' owner missing');
  delta({ ...right, cwd: '/unregistered' }, ' unknown project');
  delta({ ...right, sessionFile: '/b/sibling.jsonl' }, ' crossed file');
  const bBeforeReplacement = view();
  focus('A');
  const aBeforeReplacement = view();

  // The same durable session has a different live Pi process now.
  const replacement = { ...left, runtimeId: 'replacement-a' };
  ready('A', replacement);
  start(replacement, 'A2:');
  delta(replacement, ' current');
  delta(left, ' from retired process');
  controller.handleStatusChange({ ...left, state: 'disconnected', label: 'Disconnected', detail: 'Retired process exited' });
  const aAfterReplacement = view();
  focus('B');
  delta(right, ' still running');
  assert.deepEqual({ bBeforeReplacement, aBeforeReplacement, aAfterReplacement, bAfterReplacement: view(), notifications }, {
    bBeforeReplacement: streaming('B: first'), aBeforeReplacement: streaming('A: first'),
    aAfterReplacement: streaming('A2: current'), bAfterReplacement: streaming('B: first still running'), notifications: [],
  });
});

test('web split S3.1 preserve: an owned background request still emits project attention without stealing focus', async (t) => {
  useWebTransport(t);
  const attention: Array<{ projectId?: string; sessionId?: string; type: string }> = [];
  const router = new ScopedExtensionUiDialogs();
  const { controller, focus, view } = openConcurrentChats({
    dialogAdapter: router.asAdapter(),
    sendExtensionUiResponseFn: async ({ id }) => ({ id, success: true }),
    onAttention: ({ projectId, sessionId, type }) => { attention.push({ projectId, sessionId, type }); },
  });
  focus('B');
  controller.handleEvent({ type: 'extension_ui_request', ...left, id: 'background', method: 'confirm' });
  const observed = { attention, other: view(), onLeft: router.forOwner(left).getActiveDialog()?.request.id,
    onRight: router.forOwner(right).getActiveDialog() };
  router.cancelPending();
  assert.deepEqual(observed, {
    attention: [{ projectId: 'A', sessionId: left.sessionId, type: 'waiting_input' }],
    other: { status: 'connected', activity: 'idle', messages: [] }, onLeft: 'background', onRight: null,
  });
});

test('web split S3.1: live and restored approvals use their originating runtime, even when one reply fails', async (t) => {
  useWebTransport(t);
  const router = new ScopedExtensionUiDialogs();
  t.after(() => { router.cancelPending(); });
  const responses: Array<ExtensionUiResponsePayload & { runtimeId?: string }> = [];
  const { controller, focus, view } = openConcurrentChats({
    dialogAdapter: router.asAdapter(),
    sendExtensionUiResponseFn: async payload => {
      responses.push(payload);
      if (payload.cwd === left.cwd) throw new Error('No pending extension UI request for this session and ID');
      return { id: payload.id, success: true };
    },
  });
  const live = controller.handleExtensionUiRequest({
    type: 'extension_ui_request', ...left, id: 'approval', method: 'select', options: ['A'],
  });
  focus('B');
  controller.handleEvent({
    type: 'runtime_snapshot', ...right, activity: 'waiting', messages: [],
    pendingExtensionPrompts: [{ type: 'extension_ui_request', id: 'approval', method: 'confirm' }],
  });
  const resolve = (identity: typeof left, value: string | boolean) => {
    const queue = router.forOwner(identity);
    const dialog = queue.getActiveDialog();
    return {
      runtimeId: dialog?.request.runtimeId,
      resolved: dialog ? queue.resolveByItemKey(dialog.itemKey, value) : false,
      stillPending: queue.getActiveDialog() !== null,
    };
  };
  const a = resolve(left, 'A');
  await live;
  const bBeforeReply = view();
  focus('A');
  const aAfterReply = view();
  const b = resolve(right, false);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual({ a, b, aAfterReply, bBeforeReply, responses }, {
    a: { runtimeId: left.runtimeId, resolved: true, stillPending: false },
    b: { runtimeId: right.runtimeId, resolved: true, stillPending: false },
    aAfterReply: { status: 'connected', activity: 'idle', messages: ['Could not send the extension dialog reply to the originating Pi session.'] },
    bBeforeReply: { status: 'connected', activity: 'busy', messages: [] },
    responses: [
      { id: 'approval', method: 'select', value: 'A', cwd: left.cwd, sessionFile: left.sessionFile, runtimeId: left.runtimeId },
      { id: 'approval', method: 'confirm', confirmed: false, cwd: right.cwd, sessionFile: right.sessionFile, runtimeId: right.runtimeId },
    ],
  });
});

test('web split S3.1: adapter failure cancels only the requesting runtime and leaves the other approval pending', async (t) => {
  useWebTransport(t);
  const router = new ScopedExtensionUiDialogs();
  t.after(() => { router.cancelPending(); });
  const adapter = router.asAdapter();
  const responses: Array<ExtensionUiResponsePayload & { runtimeId?: string }> = [];
  const { controller, focus } = openConcurrentChats({
    dialogAdapter: {
      ...adapter,
      select: () => Promise.reject(new Error('Approval view unavailable')),
    },
    sendExtensionUiResponseFn: async payload => { responses.push(payload); return { id: payload.id, success: true }; },
  });
  const a = controller.handleExtensionUiRequest({ type: 'extension_ui_request', ...left, id: 'same-id', method: 'select', options: ['A'] });
  focus('B');
  const b = controller.handleExtensionUiRequest({ type: 'extension_ui_request', ...right, id: 'same-id', method: 'input' });
  await a;
  const queue = router.forOwner(right);
  const dialog = queue.getActiveDialog();
  if (dialog) queue.cancelByItemKey(dialog.itemKey);
  else router.cancelPending();
  await b;
  assert.deepEqual({ pendingBeforeDismiss: dialog?.request.id, pendingAfterDismiss: queue.getActiveDialog(), responses }, {
    pendingBeforeDismiss: 'same-id', pendingAfterDismiss: null,
    responses: [
      { id: 'same-id', method: 'select', cancelled: true, cwd: left.cwd, sessionFile: left.sessionFile, runtimeId: left.runtimeId },
      { id: 'same-id', method: 'input', cancelled: true, cwd: right.cwd, sessionFile: right.sessionFile, runtimeId: right.runtimeId },
    ],
  });
});

test('web handled command updates only the owner’s live composer without an agent completion', () => {
  let state = chatReducer(INITIAL_STATE, { type: 'SESSION_READY', payload: {
    sessionId: 'origin', sessionFile: '/repo/origin.jsonl', messages: [],
  } });
  state = chatReducer(state, { type: 'PROMPT_SUBMIT', payload: { id: 'menu', message: '/menu' } });
  const actions: ChatAction[] = [];
  const notifications: unknown[] = [];
  const controller = new SessionEventController({
    getCurrentConfig: () => ({ nodePath: 'node', piEntrypoint: 'pi.js', workingDirectory: '/repo' }),
    getCurrentSessionId: () => 'origin',
    resolveTargetProjectId: cwd => cwd === '/repo' ? 'owner' : undefined,
    getProjectSessionId: () => 'origin',
    dispatch: action => { actions.push(action); state = chatReducer(state, action); },
    notifyAppEventFn: notification => notifications.push(notification),
  });
  const event = { type: 'web_runtime_activity', cwd: '/repo', sessionId: 'origin',
    sessionFile: '/repo/origin.jsonl', activity: 'idle', handledPromptId: 'menu' };
  controller.handleEvent({ ...event, sessionId: 'sibling', sessionFile: '/repo/sibling.jsonl' });
  controller.handleEvent({ ...event, cwd: '/unregistered' });
  controller.handleEvent({ ...event, sessionFile: '/repo/sibling.jsonl' });
  controller.handleEvent({ ...event, handledPromptId: 'stale' });
  assert.equal(state.pendingPromptId, 'menu');
  assert.equal(state.agentActivity, 'busy');
  controller.handleEvent(event);
  assert.equal(state.agentActivity, 'idle');
  assert.equal(state.pendingPromptId, null);
  assert.equal(state.statusLabel, 'Connected');
  assert.deepEqual(state.messages.map(message => message.content), ['/menu']);
  assert.equal(actions.some(shouldRefreshWorkspaceOnEvent), false);
  assert.deepEqual(notifications, []);
});

test('web reattached composer leaves waiting when its standalone dialog is no longer pending', () => {
  let state = chatReducer(INITIAL_STATE, { type: 'SESSION_READY', payload: {
    sessionId: 'origin', sessionFile: '/repo/origin.jsonl', activity: 'waiting', messages: [],
  } });
  const controller = new SessionEventController({
    getCurrentConfig: () => ({ nodePath: 'node', piEntrypoint: 'pi.js', workingDirectory: '/repo' }),
    getCurrentSessionId: () => 'origin',
    dispatch: action => { state = chatReducer(state, action); },
  });
  const activity = { type: 'web_runtime_activity', cwd: '/repo', sessionId: 'origin',
    sessionFile: '/repo/origin.jsonl', activity: 'idle' };
  assert.equal(state.agentActivity, 'busy');
  controller.handleEvent(activity);
  assert.equal(state.agentActivity, 'idle');
  state = chatReducer(state, { type: 'PROMPT_SUBMIT', payload: { id: 'next', message: 'Still working' } });
  controller.handleEvent(activity);
  assert.equal(state.agentActivity, 'busy');
  assert.equal(state.pendingPromptId, 'next');
});

test('S1.1: legacy request captures its project and session before switching and responds to its origin', async () => {
  let cwd = '/a';
  let session = 'one';
  const router = new ScopedExtensionUiDialogs();
  const responses: ExtensionUiResponsePayload[] = [];
  const controller = new SessionEventController({
    getCurrentConfig: () => ({ nodePath: 'node', piEntrypoint: 'pi.js', workingDirectory: cwd }),
    getCurrentSessionId: () => session,
    dispatch: () => {}, dialogAdapter: router.asAdapter(),
    sendExtensionUiResponseFn: async payload => { responses.push(payload); return { id: payload.id, success: true }; },
  });
  const pending = controller.handleExtensionUiRequest({ type: 'extension_ui_request', id: 'legacy', method: 'select', options: ['A'] });
  cwd = '/b'; session = 'two';
  const a = router.forOwner({ cwd: '/a', sessionId: 'one' });
  const dialog = a.getActiveDialog();
  if (dialog) a.resolveByItemKey(dialog.itemKey, 'A');
  else router.cancelPending();
  await pending;
  assert.ok(dialog);
  assert.deepStrictEqual(responses, [{ id: 'legacy', method: 'select', value: 'A' }]);
  assert.strictEqual(router.forOwner({ cwd: '/b', sessionId: 'two' }).getActiveDialog(), null);
});

test('S1.2: snapshot restoration retains session identity and response owner', async () => {
  const router = new ScopedExtensionUiDialogs();
  const responses: ExtensionUiResponsePayload[] = [];
  const controller = new SessionEventController({
    getCurrentConfig: () => ({ nodePath: 'node', piEntrypoint: 'pi.js', workingDirectory: '/repo' }),
    getCurrentSessionId: () => 'other', dispatch: () => {}, dialogAdapter: router.asAdapter(),
    sendExtensionUiResponseFn: async payload => { responses.push(payload); return { id: payload.id, success: true }; },
  });
  controller.handleEvent({ type: 'runtime_snapshot', cwd: '/repo', sessionId: 'restored', sessionFile: '/repo/s.jsonl', pendingExtensionPrompts: [{ type: 'extension_ui_request', id: 'restored', method: 'input' }] });
  const queue = router.forOwner({ cwd: '/repo', sessionId: 'restored' });
  const dialog = queue.getActiveDialog();
  assert.ok(dialog);
  queue.resolveByItemKey(dialog.itemKey, 'value');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepStrictEqual(responses, [{ id: 'restored', method: 'input', value: 'value', cwd: '/repo', sessionFile: '/repo/s.jsonl' }]);
});

test('web timed dialog ignores stale restore and sends nothing when the local queue expires', async (t) => {
  useWebTransport(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const origin = { cwd: '/repo', sessionId: 'one', sessionFile: '/repo/one.jsonl' };
  const router = new ScopedExtensionUiDialogs();
  const responses: ExtensionUiResponsePayload[] = [];
  const controller = new SessionEventController({
    getCurrentConfig: () => ({ nodePath: 'node', piEntrypoint: 'pi.js', workingDirectory: origin.cwd }),
    getCurrentSessionId: () => origin.sessionId,
    dispatch: () => {}, dialogAdapter: router.asAdapter(),
    sendExtensionUiResponseFn: async payload => { responses.push(payload); return { id: payload.id, success: true }; },
  });
  const request: ExtensionUiRequest = { type: 'extension_ui_request', ...origin, id: 'timed', method: 'select', options: ['Open'], timeout: 100 };
  const queue = router.forOwner(origin);
  const pending = controller.handleExtensionUiRequest(request);
  assert.ok(queue.getActiveDialog());
  t.mock.timers.tick(100);
  await pending;
  assert.equal(queue.getActiveDialog(), null);
  controller.handleEvent({ type: 'web_extension_ui_expired', ...origin, id: request.id });
  void controller.handleExtensionUiRequest(request);
  assert.equal(queue.getActiveDialog(), null);
  assert.deepEqual(responses, []);
});

for (const transport of ['web', 'native'] as const) {
  test(
    transport === 'web'
      ? 'web command replies S1.1: rejected select is visible without replay after switching sessions'
      : 'web command replies preserve native select rejection behavior',
    async (t) => {
      const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { __TAURI_INTERNALS__: { __isWebIpc: transport === 'web' } },
      });
      t.after(() => {
        if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
        else Reflect.deleteProperty(globalThis, 'window');
      });

      const origin = { cwd: '/origin', sessionId: 'one', sessionFile: '/origin/one.jsonl' };
      let active = origin;
      const activeState = { ...INITIAL_STATE, connectionStatus: 'connected' as const, pendingPromptId: 'other-prompt' };
      let state: typeof INITIAL_STATE = activeState;
      const responses: ExtensionUiResponsePayload[] = [];
      const router = new ScopedExtensionUiDialogs();
      const controller = new SessionEventController({
        getCurrentConfig: () => ({ nodePath: 'node', piEntrypoint: 'pi.js', workingDirectory: active.cwd }),
        getCurrentSessionId: () => active.sessionId,
        dispatch: action => { state = chatReducer(state, action); },
        dialogAdapter: router.asAdapter(),
        sendExtensionUiResponseFn: async payload => {
          responses.push(payload);
          throw new Error('No pending extension UI request for this session and ID');
        },
      });
      const label = 'Second option — unchanged';
      const pending = controller.handleExtensionUiRequest({
        type: 'extension_ui_request', ...origin, id: 'choice', method: 'select', options: ['First option', label],
      });
      active = { cwd: '/other', sessionId: 'two', sessionFile: '/other/two.jsonl' };
      const queue = router.forOwner(origin);
      const dialog = queue.getActiveDialog();
      assert.ok(dialog);
      queue.resolveByItemKey(dialog.itemKey, label);
      await pending;

      assert.deepEqual(responses, [{
        id: 'choice', method: 'select', value: label, cwd: origin.cwd, sessionFile: origin.sessionFile,
      }], 'only the original chosen reply may be attempted');
      assert.equal(queue.getActiveDialog(), null, 'the resolved dialog must not reopen automatically');
      assert.deepEqual(state.messages.map(message => message.content), transport === 'web'
        ? ['Could not send the extension dialog reply to the originating Pi session.']
        : [], 'only web surfaces a chat notice for rejected submissions');
      assert.deepEqual({ ...state, messages: activeState.messages }, activeState, 'the notice must not reset the active session');
    },
  );
}

const restoredQuestion = {
  question: 'Which delivery method should we use?',
  options: [
    { label: 'Morning delivery', description: 'Arrives before noon.' },
    { label: 'Evening delivery', description: 'Arrives after six.' },
  ],
};

async function restoreSnapshotQuestion(
  toolName: 'ask_user_choice' | 'ask_user_question',
  finished = false,
  trailingControl?: string,
  scenario?: 'different-file' | 'missing-file' | 'ambiguous',
) {
  const owner = { cwd: '/repo', sessionId: 'restored', sessionFile: '/repo/restored.jsonl' };
  const requestOwner = scenario === 'different-file' ? { ...owner, sessionFile: '/repo/other.jsonl' } : owner;
  const router = new ScopedExtensionUiDialogs();
  const responses: ExtensionUiResponsePayload[] = [];
  const controller = new SessionEventController({
    getCurrentConfig: () => ({ nodePath: 'node', piEntrypoint: 'pi.js', workingDirectory: owner.cwd }),
    getCurrentSessionId: () => null,
    dispatch: () => {},
    dialogAdapter: router.asAdapter(),
    sendExtensionUiResponseFn: async payload => {
      responses.push(payload);
      return { id: payload.id, success: true };
    },
  });
  const labels = restoredQuestion.options.map(option => option.label);
  if (trailingControl !== undefined) labels.push(trailingControl);
  const toolCallId = 'snapshot-call';
  const args = toolName === 'ask_user_question' ? { questions: [restoredQuestion] } : restoredQuestion;
  controller.handleEvent({
    type: 'runtime_snapshot', ...owner, activity: 'waiting',
    sessionFile: scenario === 'missing-file' ? undefined : owner.sessionFile,
    messages: [
      { role: 'assistant', content: [{ type: 'toolCall', id: toolCallId, name: toolName, arguments: args }] },
      ...(scenario === 'ambiguous' ? [{ role: 'assistant', content: [{ type: 'toolCall', id: 'another-call', name: toolName, arguments: args }] }] : []),
      ...(finished ? [{ role: 'toolResult', toolCallId, toolName, content: [{ type: 'text', text: 'Finished' }], isError: false }] : []),
    ],
    pendingExtensionPrompts: [{
      type: 'extension_ui_request', id: 'snapshot-prompt', method: 'select',
      title: restoredQuestion.question, options: labels,
      sessionFile: scenario === 'different-file' || scenario === 'missing-file' ? requestOwner.sessionFile : undefined,
      optionDescriptions: ['Untrusted first description', 'Untrusted second description'],
    }],
  });

  const queue = router.forOwner(requestOwner);
  const dialog = queue.getActiveDialog();
  assert.ok(dialog, 'the snapshot should restore a dialog for its session');
  const markup = renderToStaticMarkup(React.createElement(ExtensionUiPromptBar, {
    dialog, onSelect: () => {}, onMultiSelectSubmit: () => {}, onInput: () => {}, onConfirm: () => {}, onCancel: () => {},
  }));
  assert.deepStrictEqual(responses, []);
  assert.strictEqual(queue.resolveByItemKey(dialog.itemKey, dialog.request.options![1]), true);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepStrictEqual(responses, [{
    id: 'snapshot-prompt', method: 'select', value: labels[1], cwd: requestOwner.cwd, sessionFile: requestOwner.sessionFile,
  }]);
  assert.strictEqual(queue.getActiveDialog(), null);
  assert.doesNotMatch(markup, /Untrusted (first|second) description/);

  const renderedChoices = [...markup.matchAll(/<span class="extension-prompt-choice-label">([^<]*)<\/span><\/button>(?:<span[^>]*class="extension-prompt-choice-description">([^<]*)<\/span>)?/g)];
  assert.deepStrictEqual(renderedChoices.map(choice => choice[1]), labels);
  return renderedChoices.map(choice => choice[2]);
}

for (const [spec, toolName, marker] of [
  ['S1.1', 'ask_user_choice', 'Type your answer'],
  ['S1.2', 'ask_user_question', 'Type something.'],
] as const) {
  test(`${spec}: snapshot question descriptions render below labels for ${toolName}`, async () => {
    assert.deepStrictEqual(
      await restoreSnapshotQuestion(toolName),
      restoredQuestion.options.map(option => option.description),
      'the two restored options should show their corresponding tool-call descriptions',
    );
  });

  test(`${spec}: snapshot ${toolName} retains descriptions before its trailing marker`, async () => {
    assert.deepStrictEqual(await restoreSnapshotQuestion(toolName, false, marker), [
      ...restoredQuestion.options.map(option => option.description), undefined,
    ]);
  });
}

test('S3.1: snapshot question descriptions exclude a call that already has a result', async () => {
  assert.deepStrictEqual(await restoreSnapshotQuestion('ask_user_question', true), [undefined, undefined]);
});

for (const scenario of ['different-file', 'missing-file', 'ambiguous'] as const) {
  test(`snapshot question descriptions fail closed for ${scenario} history`, async () => {
    assert.deepStrictEqual(await restoreSnapshotQuestion('ask_user_question', false, undefined, scenario), [undefined, undefined]);
  });
}

const questionnaire = { questions: [{
  header: 'Tipo de Prueba',
  options: [
    {
      preview: "En las plantillas de laboratorio actuales existen dos campos de texto libre:\n1. **Categoría** (ej. Hematología, Bioquímica, Inmunología).\n2. **Tipo de Muestra** (`sampleType`, ej. Sangre venosa, Orina, Suero).\n\nCon esta opción:\n- 'Categoría' pasa a ser un catálogo en Settings y selector en plantillas.\n- 'Tipo de Prueba' pasa a ser el catálogo administrable que alimenta y valida el tipo de muestra/prueba (`sampleType`).",
      description: 'Reemplaza el texto libre actual de muestra (sangre, orina, etc.) por este catálogo seleccionable.',
      label: 'Mapear al campo existente de Tipo de Muestra (sampleType)',
    },
    {
      label: "Crear nuevo campo 'Tipo de Prueba' (testType) independiente",
      description: "Crea un catálogo 'Tipo de Prueba' y añade un nuevo campo en plantillas además de la muestra.",
      preview: "Con esta opción:\n- Se crea el catálogo 'Categoría' (ej. Hematología, Bioquímica).\n- Se crea el catálogo 'Tipo de Prueba' (ej. Perfil, Análisis Clínico, Cultivo, Prueba Rápida).\n- Se mantiene aparte el tipo de muestra si fuera necesario, añadiendo `test_type` a las plantillas y base de datos.",
    },
  ],
  question: "Actualmente en el módulo de laboratorio los exámenes tienen 'Categoría' y 'Tipo de Muestra' como texto libre. ¿Cómo deseas que se relacione 'Tipo de prueba'?",
}] };

test('S3.1: observed background tool descriptions render with options and preserve wire response', async () => {
  const router = new ScopedExtensionUiDialogs();
  const responses: ExtensionUiResponsePayload[] = [];
  const controller = new SessionEventController({
    getCurrentConfig: () => ({ nodePath: 'node', piEntrypoint: 'pi.js', workingDirectory: '/repo' }),
    getCurrentSessionId: () => 'active', dispatch: () => {}, dialogAdapter: router.asAdapter(),
    sendExtensionUiResponseFn: async payload => { responses.push(payload); return { id: payload.id, success: true }; },
  });
  const owner = { cwd: '/repo', sessionId: 'background', sessionFile: '/repo/background.jsonl' };
  controller.handleEvent({ type: 'tool_execution_start', ...owner, toolCallId: 'tool-a', toolName: 'ask_user_question', args: questionnaire });
  const labels = questionnaire.questions[0].options.map(option => option.label);
  controller.handleEvent({ type: 'extension_ui_request', ...owner, id: 'q', method: 'select', title: questionnaire.questions[0].question, options: labels });
  const queue = router.forOwner(owner);
  const dialog = queue.getActiveDialog();
  assert.ok(dialog);
  const markup = renderToStaticMarkup(React.createElement(ExtensionUiPromptBar, {
    dialog, onSelect: () => {}, onMultiSelectSubmit: () => {}, onInput: () => {}, onConfirm: () => {}, onCancel: () => {},
  }));
  queue.resolveByItemKey(dialog.itemKey, labels[0]);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepStrictEqual(responses, [{ id: 'q', method: 'select', value: labels[0], cwd: '/repo', sessionFile: '/repo/background.jsonl' }]);
  for (const option of questionnaire.questions[0].options) {
    const escaped = option.description.replace(/'/g, '&#x27;');
    assert.ok(markup.includes(escaped), `missing description: ${option.description}`);
  }
});

test('S3.2: unrelated sessions, finished tools, ambiguous calls and missing metadata preserve labels only', async () => {
  for (const mode of ['unrelated-session', 'finished', 'ambiguous', 'missing'] as const) {
    const router = new ScopedExtensionUiDialogs();
    const responses: ExtensionUiResponsePayload[] = [];
    const controller = new SessionEventController({
      getCurrentConfig: () => ({ nodePath: 'node', piEntrypoint: 'pi.js', workingDirectory: '/repo' }),
      getCurrentSessionId: () => 'active', dispatch: () => {}, dialogAdapter: router.asAdapter(),
      sendExtensionUiResponseFn: async payload => { responses.push(payload); return { id: payload.id, success: true }; },
    });
    const owner = { cwd: '/repo', sessionId: 'active' };
    const source = { ...owner, sessionId: mode === 'unrelated-session' ? 'other' : 'active' };
    if (mode !== 'missing') controller.handleEvent({ type: 'tool_execution_start', ...source, toolCallId: 'one', toolName: 'ask_user_question', args: questionnaire });
    if (mode === 'ambiguous') controller.handleEvent({ type: 'tool_execution_start', ...source, toolCallId: 'two', toolName: 'ask_user_question', args: questionnaire });
    if (mode === 'finished') controller.handleEvent({ type: 'tool_execution_end', ...source, toolCallId: 'one', toolName: 'ask_user_question' });
    const labels = questionnaire.questions[0].options.map(option => option.label);
    const request: ExtensionUiRequest = { type: 'extension_ui_request', ...owner, id: `q-${mode}`, method: 'select', title: questionnaire.questions[0].question, options: labels };
    const pending = controller.handleExtensionUiRequest(request);
    const queue = router.forOwner(owner);
    const dialog = queue.getActiveDialog();
    assert.ok(dialog);
    const markup = renderToStaticMarkup(React.createElement(ExtensionUiPromptBar, {
      dialog, onSelect: () => {}, onMultiSelectSubmit: () => {}, onInput: () => {}, onConfirm: () => {}, onCancel: () => {},
    }));
    queue.resolveByItemKey(dialog.itemKey, labels[1]);
    await pending;
    assert.deepStrictEqual(responses, [{ id: `q-${mode}`, method: 'select', value: labels[1], cwd: '/repo' }]);
    assert.ok(markup.includes('Mapear al campo existente'));
    assert.ok(!markup.includes('Reemplaza el texto libre actual'));
    assert.ok(!markup.includes('Crea un catálogo'));
  }
});

test('S3.2: untrusted descriptions, mismatches, missing owner and disconnect fail closed', async () => {
  for (const mode of ['question', 'inbound', 'labels', 'owner', 'disconnect'] as const) {
    const router = new ScopedExtensionUiDialogs();
    const responses: ExtensionUiResponsePayload[] = [];
    const controller = new SessionEventController({
      getCurrentConfig: () => ({ nodePath: 'node', piEntrypoint: 'pi.js', workingDirectory: '/repo' }),
      getCurrentSessionId: () => 's', dispatch: () => {}, dialogAdapter: router.asAdapter(),
      sendExtensionUiResponseFn: async payload => { responses.push(payload); return { id: payload.id, success: true }; },
    });
    const owner = { cwd: '/repo', sessionId: 's' };
    if (mode !== 'inbound') controller.handleEvent({ type: 'tool_execution_start', ...owner, toolCallId: 't', toolName: 'ask_user_question', args: questionnaire });
    if (mode === 'disconnect') controller.handleStatusChange({ state: 'disconnected', label: '', detail: '', cwd: '/repo', sessionId: 's' });
    const labels = questionnaire.questions[0].options.map(option => option.label);
    if (mode === 'labels') labels[0] = 'Different option';
    const request: ExtensionUiRequest = { type: 'extension_ui_request', id: mode, method: 'select', cwd: '/repo', ...(mode === 'owner' ? {} : { sessionId: 's' }), title: questionnaire.questions[0].question + (mode === 'question' ? '\nOptions:\nExtra' : ''), options: labels, ...(mode === 'inbound' ? { optionDescriptions: ['INJECTED', 'INJECTED'] } : {}) };
    const pending = controller.handleExtensionUiRequest(request);
    const queue = router.forOwner(owner);
    const dialog = queue.getActiveDialog()!;
    const markup = renderToStaticMarkup(React.createElement(ExtensionUiPromptBar, { dialog, onSelect: () => {}, onMultiSelectSubmit: () => {}, onInput: () => {}, onConfirm: () => {}, onCancel: () => {} }));
    queue.resolveByItemKey(dialog.itemKey, labels[0]);
    await pending;
    assert.deepStrictEqual(responses, [{ id: mode, method: 'select', value: labels[0], cwd: '/repo' }]);
    assert.ok(!markup.includes('INJECTED'), mode);
    assert.ok(!markup.includes('Reemplaza el texto libre actual'), mode);
  }
});

test('S3.1: explicit step and checkbox labels recover descriptions without altering toggle tokens', async () => {
  const router = new ScopedExtensionUiDialogs();
  const responses: ExtensionUiResponsePayload[] = [];
  const controller = new SessionEventController({
    getCurrentConfig: () => ({ nodePath: 'node', piEntrypoint: 'pi.js', workingDirectory: '/repo' }),
    getCurrentSessionId: () => 's', dispatch: () => {}, dialogAdapter: router.asAdapter(),
    sendExtensionUiResponseFn: async payload => { responses.push(payload); return { id: payload.id, success: true }; },
  });
  const owner = { cwd: '/repo', sessionId: 's' };
  const questions = [{ question: 'First', options: [{ label: 'X', description: 'Wrong step description' }] }, { question: 'Second', options: [{ label: 'X', description: 'Correct step description' }, { label: 'Y', description: 'Other description' }] }];
  controller.handleEvent({ type: 'tool_execution_start', ...owner, toolCallId: 'choice', toolName: 'ask_user_choice', args: { questions } });
  const request: ExtensionUiRequest = { type: 'extension_ui_request', ...owner, id: 'q', method: 'select', title: '2/2: Second', options: ['[ ] X', '[x] Y', 'Done', '← Back'] };
  const pending = controller.handleExtensionUiRequest(request);
  const queue = router.forOwner(owner);
  const dialog = queue.getActiveDialog()!;
  const markup = renderToStaticMarkup(React.createElement(ExtensionUiPromptBar, { dialog, onSelect: () => {}, onMultiSelectSubmit: () => {}, onInput: () => {}, onConfirm: () => {}, onCancel: () => {} }));
  queue.resolveByItemKey(dialog.itemKey, '[ ] X');
  await pending;
  assert.deepStrictEqual(responses, [{ id: 'q', method: 'select', value: '[ ] X', cwd: '/repo' }]);
  assert.ok(markup.includes('Correct step description'));
  assert.ok(markup.includes('Other description'));
  assert.ok(!markup.includes('Wrong step description'));
});

async function renderLiveQuestion(
  toolName: 'ask_user_choice' | 'ask_user_question',
  configuredOptions: ReadonlyArray<{ label: string; description: string }>,
  requestLabels: string[],
  answer: string,
) {
  const owner = { cwd: '/repo', sessionId: 'live', sessionFile: '/repo/live.jsonl' };
  const router = new ScopedExtensionUiDialogs();
  const responses: ExtensionUiResponsePayload[] = [];
  const controller = new SessionEventController({
    getCurrentConfig: () => ({ nodePath: 'node', piEntrypoint: 'pi.js', workingDirectory: owner.cwd }),
    getCurrentSessionId: () => owner.sessionId, dispatch: () => {}, dialogAdapter: router.asAdapter(),
    sendExtensionUiResponseFn: async payload => { responses.push(payload); return { id: payload.id, success: true }; },
  });
  const question = { question: restoredQuestion.question, options: configuredOptions };
  const header = 'Delivery';
  const isQuestionnaire = toolName === 'ask_user_question';
  const title = isQuestionnaire ? `${header}: ${question.question}` : question.question;
  const args = isQuestionnaire ? { questions: [{ header, ...question }] } : question;
  controller.handleEvent({ type: 'tool_execution_start', ...owner, toolCallId: 'live-call', toolName, args });

  const id = 'live-prompt';
  const pending = controller.handleExtensionUiRequest({
    type: 'extension_ui_request', ...owner, id, method: 'select', title, options: requestLabels,
  });
  const queue = router.forOwner(owner);
  const dialog = queue.getActiveDialog();
  assert.ok(dialog);
  const markup = renderToStaticMarkup(React.createElement(ExtensionUiPromptBar, {
    dialog, onSelect: () => {}, onMultiSelectSubmit: () => {}, onInput: () => {}, onConfirm: () => {}, onCancel: () => {},
  }));
  assert.deepStrictEqual(responses, []);
  assert.strictEqual(queue.resolveByItemKey(dialog.itemKey, answer), true);
  await pending;
  assert.deepStrictEqual(responses, [{ id, method: 'select', value: answer, cwd: owner.cwd, sessionFile: owner.sessionFile }]);
  assert.strictEqual(queue.getActiveDialog(), null);

  const renderedChoices = [...markup.matchAll(/<button[^>]*role="option"[^>]*>.*?<span class="extension-prompt-choice-label">([^<]*)<\/span><\/button>(?:<span[^>]*class="extension-prompt-choice-description">([^<]*)<\/span>)?/g)];
  assert.deepStrictEqual(renderedChoices.map(choice => choice[1]), requestLabels);
  return renderedChoices.map(choice => choice[2]);
}

for (const [spec, toolName, marker, unexpectedMarker] of [
  ['S1.1', 'ask_user_choice', 'Type your answer', 'Type something.'],
  ['S1.2', 'ask_user_question', 'Type something.', 'Type your answer'],
] as const) {
  const options = restoredQuestion.options;
  const labels = options.map(option => option.label);
  const descriptions = options.map(option => option.description);

  test(`live custom response ${spec}: ${toolName} renders descriptions before its trailing marker`, async () => {
    const renderedDescriptions = await renderLiveQuestion(toolName, options, [...labels, marker], labels[1]);
    assert.strictEqual(renderedDescriptions[labels.length], undefined, 'the free-text row has no description');
    assert.deepStrictEqual(renderedDescriptions.slice(0, labels.length), descriptions, 'descriptions stay with the configured choices');
  });

  test(`live custom response S2.1: ${toolName} preserves the description of a literal marker option`, async () => {
    const markerOption = { label: marker, description: 'Use the configured response.' };
    const renderedDescriptions = await renderLiveQuestion(toolName, [...options, markerOption], [...labels, marker], marker);
    assert.deepStrictEqual(renderedDescriptions, [...descriptions, markerOption.description]);
  });

  test(`live custom response S2.2: ${toolName} does not borrow descriptions for another tool's marker`, async () => {
    const renderedDescriptions = await renderLiveQuestion(toolName, options, [...labels, unexpectedMarker], unexpectedMarker);
    assert.deepStrictEqual(renderedDescriptions, [undefined, undefined, undefined]);
  });
}

test('shouldRefreshWorkspaceOnEvent: true for a completed tool execution', () => {
  const action = { type: 'EVENT_TOOL_EXECUTION_END' } as unknown as ChatAction;
  assert.strictEqual(shouldRefreshWorkspaceOnEvent(action), true);
});

test('shouldRefreshWorkspaceOnEvent: true when the agent settles', () => {
  const action = { type: 'EVENT_AGENT_SETTLED' } as unknown as ChatAction;
  assert.strictEqual(shouldRefreshWorkspaceOnEvent(action), true);
});

test('shouldRefreshWorkspaceOnEvent: false for unrelated actions, e.g. a thinking update', () => {
  const action = { type: 'EVENT_THINKING_UPDATE' } as unknown as ChatAction;
  assert.strictEqual(shouldRefreshWorkspaceOnEvent(action), false);
});

test('SessionEventController: passes targetProjectId from resolveTargetProjectId on events and status changes', () => {
  const dispatched: Array<ChatAction & { targetProjectId?: string }> = [];

  const controller = new SessionEventController({
    getCurrentConfig: () => ({
      nodePath: 'node',
      piEntrypoint: '/path/to/pi.js',
      piPath: 'pi',
      model: 'default',
      thinkingLevel: 'low',
      workingDirectory: '/path/project-1',
    }),
    getCurrentSessionId: () => 'session-1',
    dispatch: (action) => dispatched.push(action),
    resolveTargetProjectId: (cwd?: string) => {
      if (cwd === '/path/project-1') return 'proj-1';
      if (cwd === '/path/project-2') return 'proj-2';
      return undefined;
    },
    // Mock persistence check to avoid network or native invocations
    checkPersistenceFn: async () => ({
      sessionId: 'session-1',
      sessionFile: '/path/project-1/sess.jsonl',
      canonicalCwd: '/path/project-1',
      generation: 1,
      messageCount: 1,
      fileExists: true,
      hasMessages: true,
    }),
    refreshSessionStatsFn: async () => null,
  });

  // 1. RPC Event with cwd (agent_settled)
  controller.handleEvent({
    type: 'agent_settled',
    cwd: '/path/project-2',
  } as unknown as RpcEventBase);
  assert.strictEqual(dispatched.length, 1);
  assert.strictEqual(dispatched[0].type, 'EVENT_AGENT_SETTLED');
  assert.strictEqual(dispatched[0].targetProjectId, 'proj-2');

  // 2. RPC Event with cwd (tool_execution_start)
  controller.handleEvent({
    type: 'tool_execution_start',
    toolCallId: 'call-1',
    toolName: 'bash',
    cwd: '/path/project-1',
  } as unknown as RpcEventBase);
  assert.strictEqual(dispatched.length, 2);
  assert.strictEqual(dispatched[1].type, 'EVENT_TOOL_EXECUTION_START');
  assert.strictEqual(dispatched[1].targetProjectId, 'proj-1');

  // 3. Status change with cwd
  controller.handleStatusChange({
    state: 'connected',
    cwd: '/path/project-2',
    model: { id: 'model-a' },
  } as unknown as BridgeStatusPayload);
  assert.strictEqual(dispatched.length, 3);
  assert.strictEqual(dispatched[2].type, 'CONNECT_SUCCESS');
  assert.strictEqual(dispatched[2].targetProjectId, 'proj-2');

  // 4. Bridge error (no cwd)
  controller.handleError('Fatal connection error');
  assert.strictEqual(dispatched.length, 4);
  assert.strictEqual(dispatched[3].type, 'CONNECT_FAIL');
  assert.strictEqual(dispatched[3].targetProjectId, undefined);
});

test('SessionEventController: defaults targetProjectId to undefined when resolveTargetProjectId is not supplied', () => {
  const dispatched: Array<ChatAction & { targetProjectId?: string }> = [];

  const controller = new SessionEventController({
    getCurrentConfig: () => ({
      nodePath: 'node',
      piEntrypoint: '/path/to/pi.js',
      piPath: 'pi',
      model: 'default',
      thinkingLevel: 'low',
      workingDirectory: '/path/project-1',
    }),
    getCurrentSessionId: () => 'session-1',
    dispatch: (action) => dispatched.push(action),
  });

  controller.handleEvent({
    type: 'agent_settled',
    cwd: '/path/project-1',
  } as unknown as RpcEventBase);

  assert.strictEqual(dispatched.length, 1);
  assert.strictEqual(dispatched[0].type, 'EVENT_AGENT_SETTLED');
  assert.strictEqual(dispatched[0].targetProjectId, undefined);
});

test('SessionEventController: handles select, input, and confirm dialog requests with adapter', async () => {
  const responses: ExtensionUiResponsePayload[] = [];
  const mockSend = async (payload: ExtensionUiResponsePayload): Promise<SendExtensionUiResponseResult> => {
    responses.push(payload);
    return { id: payload.id, success: true };
  };

  const mockAdapter: ExtensionUiDialogAdapter = {
    select: async (req) => {
      if (req.id === 'sel-ok') return 'option-b';
      return null;
    },
    input: async (req) => {
      if (req.id === 'inp-ok') return 'user entered value';
      return null;
    },
    confirm: async (req) => {
      if (req.id === 'conf-true') return true;
      if (req.id === 'conf-false') return false;
      return null;
    },
  };

  const controller = new SessionEventController({
    getCurrentConfig: () => ({
      nodePath: 'node',
      piEntrypoint: '/path/to/pi.js',
      piPath: 'pi',
      model: 'default',
      thinkingLevel: 'low',
      workingDirectory: '/path/project-1',
    }),
    getCurrentSessionId: () => 'session-1',
    dispatch: () => {},
    dialogAdapter: mockAdapter,
    sendExtensionUiResponseFn: mockSend,
  });

  // 1. Select success
  await controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'sel-ok',
    method: 'select',
    options: ['option-a', 'option-b'],
  });
  assert.strictEqual(responses.length, 1);
  assert.deepStrictEqual(responses[0], {
    id: 'sel-ok',
    method: 'select',
    value: 'option-b',
  });

  // 2. Select cancelled
  await controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'sel-cancel',
    method: 'select',
    options: ['option-a', 'option-b'],
  });
  assert.strictEqual(responses.length, 2);
  assert.deepStrictEqual(responses[1], {
    id: 'sel-cancel',
    method: 'select',
    cancelled: true,
  });

  // 3. Input success
  await controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'inp-ok',
    method: 'input',
    title: 'Enter text',
  });
  assert.strictEqual(responses.length, 3);
  assert.deepStrictEqual(responses[2], {
    id: 'inp-ok',
    method: 'input',
    value: 'user entered value',
  });

  // 4. Input cancelled
  await controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'inp-cancel',
    method: 'input',
    title: 'Enter text',
  });
  assert.strictEqual(responses.length, 4);
  assert.deepStrictEqual(responses[3], {
    id: 'inp-cancel',
    method: 'input',
    cancelled: true,
  });

  // 5. Confirm true
  await controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'conf-true',
    method: 'confirm',
    title: 'Confirm deletion',
  });
  assert.strictEqual(responses.length, 5);
  assert.deepStrictEqual(responses[4], {
    id: 'conf-true',
    method: 'confirm',
    confirmed: true,
  });

  // 6. Confirm false
  await controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'conf-false',
    method: 'confirm',
    title: 'Confirm deletion',
  });
  assert.strictEqual(responses.length, 6);
  assert.deepStrictEqual(responses[5], {
    id: 'conf-false',
    method: 'confirm',
    confirmed: false,
  });

  // 7. Confirm cancelled (null)
  await controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'conf-cancel',
    method: 'confirm',
    title: 'Confirm deletion',
  });
  assert.strictEqual(responses.length, 7);
  assert.deepStrictEqual(responses[6], {
    id: 'conf-cancel',
    method: 'confirm',
    cancelled: true,
  });
});

test('SessionEventController: catches async adapter failures and safely attempts cancellation', async () => {
  const responses: ExtensionUiResponsePayload[] = [];
  const mockSend = async (payload: ExtensionUiResponsePayload): Promise<SendExtensionUiResponseResult> => {
    responses.push(payload);
    return { id: payload.id, success: true };
  };

  const throwingAdapter: ExtensionUiDialogAdapter = {
    select: async () => {
      throw new Error('Unexpected dialog prompt failure');
    },
    input: async () => {
      throw new Error('Unexpected input failure');
    },
    confirm: async () => {
      throw new Error('Unexpected confirm failure');
    },
  };

  const controller = new SessionEventController({
    getCurrentConfig: () => ({
      nodePath: 'node',
      piEntrypoint: '/path/to/pi.js',
      piPath: 'pi',
      model: 'default',
      thinkingLevel: 'low',
      workingDirectory: '/path/project-1',
    }),
    getCurrentSessionId: () => 'session-1',
    dispatch: () => {},
    dialogAdapter: throwingAdapter,
    sendExtensionUiResponseFn: mockSend,
  });

  await controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'req-err-1',
    method: 'select',
    options: ['A', 'B'],
  });

  assert.strictEqual(responses.length, 1);
  assert.deepStrictEqual(responses[0], {
    id: 'req-err-1',
    method: 'select',
    cancelled: true,
  });
});

test('SessionEventController: ignores duplicate in-flight dialog request IDs', async () => {
  const responses: ExtensionUiResponsePayload[] = [];
  let resolveFirst: (val: string) => void = () => {};

  const slowAdapter: ExtensionUiDialogAdapter = {
    select: async (req) => {
      if (req.id === 'slow-req') {
        return new Promise<string>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return 'other';
    },
    input: async () => null,
    confirm: async () => null,
  };

  const controller = new SessionEventController({
    getCurrentConfig: () => ({
      nodePath: 'node',
      piEntrypoint: '/path/to/pi.js',
      piPath: 'pi',
      model: 'default',
      thinkingLevel: 'low',
      workingDirectory: '/path/project-1',
    }),
    getCurrentSessionId: () => 'session-1',
    dispatch: () => {},
    dialogAdapter: slowAdapter,
    sendExtensionUiResponseFn: async (payload) => {
      responses.push(payload);
      return { id: payload.id, success: true };
    },
  });

  const req: ExtensionUiRequest = {
    type: 'extension_ui_request',
    id: 'slow-req',
    method: 'select',
    options: ['A', 'B'],
  };

  // Dispatch first request (stays pending)
  const p1 = controller.handleExtensionUiRequest(req);
  // Dispatch second request with same ID while first is pending
  const p2 = controller.handleExtensionUiRequest(req);

  // Resolve first
  resolveFirst('A');
  await Promise.all([p1, p2]);

  // Exactly one response sent
  assert.strictEqual(responses.length, 1);
  assert.strictEqual(responses[0].id, 'slow-req');
  assert.strictEqual(responses[0].value, 'A');
});

test('SessionEventController: cancels pending dialog requests on disconnect or error', async () => {
  const responses: ExtensionUiResponsePayload[] = [];

  const hangingAdapter: ExtensionUiDialogAdapter = {
    select: () => new Promise(() => {}), // never resolves
    input: async () => null,
    confirm: async () => null,
  };

  const controller = new SessionEventController({
    getCurrentConfig: () => ({
      nodePath: 'node',
      piEntrypoint: '/path/to/pi.js',
      piPath: 'pi',
      model: 'default',
      thinkingLevel: 'low',
      workingDirectory: '/path/project-1',
    }),
    getCurrentSessionId: () => 'session-1',
    dispatch: () => {},
    dialogAdapter: hangingAdapter,
    sendExtensionUiResponseFn: async (payload) => {
      responses.push(payload);
      return { id: payload.id, success: true };
    },
  });

  // Start hanging dialog
  void controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'hanging-req',
    method: 'select',
    options: ['X', 'Y'],
  });

  // Disconnect arrives
  controller.handleStatusChange({
    state: 'disconnected',
    label: 'Disconnected',
    detail: 'Session closed',
  });

  // Cancellation was sent
  assert.strictEqual(responses.length, 1);
  assert.strictEqual(responses[0].id, 'hanging-req');
  assert.strictEqual(responses[0].cancelled, true);
});

test('SessionEventController: retains request cwd on success, cancellation, and adapter error', async () => {
  const responses: ExtensionUiResponsePayload[] = [];
  const mockSend = async (payload: ExtensionUiResponsePayload): Promise<SendExtensionUiResponseResult> => {
    responses.push(payload);
    return { id: payload.id, success: true };
  };

  const adapter: ExtensionUiDialogAdapter = {
    select: async (req) => {
      if (req.id === 'sel-ok') return 'choice-a';
      return null;
    },
    input: async (req) => {
      if (req.id === 'inp-err') throw new Error('Input timeout/failure');
      return null;
    },
    confirm: async () => null,
  };

  const controller = new SessionEventController({
    getCurrentConfig: () => ({
      nodePath: 'node',
      piEntrypoint: '/path/to/pi.js',
      piPath: 'pi',
      model: 'default',
      thinkingLevel: 'low',
      workingDirectory: '/path/project-1',
    }),
    getCurrentSessionId: () => 'session-1',
    dispatch: () => {},
    dialogAdapter: adapter,
    sendExtensionUiResponseFn: mockSend,
  });

  // 1. Success with cwd
  await controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'sel-ok',
    method: 'select',
    options: ['choice-a'],
    cwd: '/path/project-alpha',
  });
  assert.strictEqual(responses.length, 1);
  assert.deepStrictEqual(responses[0], {
    id: 'sel-ok',
    method: 'select',
    value: 'choice-a',
    cwd: '/path/project-alpha',
  });

  // 2. Cancellation with cwd (user returned null)
  await controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'sel-cancel',
    method: 'select',
    options: ['choice-a'],
    cwd: '/path/project-alpha',
  });
  assert.strictEqual(responses.length, 2);
  assert.deepStrictEqual(responses[1], {
    id: 'sel-cancel',
    method: 'select',
    cancelled: true,
    cwd: '/path/project-alpha',
  });

  // 3. Adapter error/timeout with cwd
  await controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'inp-err',
    method: 'input',
    cwd: '/path/project-beta',
  });
  assert.strictEqual(responses.length, 3);
  assert.deepStrictEqual(responses[2], {
    id: 'inp-err',
    method: 'input',
    cancelled: true,
    cwd: '/path/project-beta',
  });
});

test('SessionEventController: retains originating cwd across project switch', async () => {
  const responses: ExtensionUiResponsePayload[] = [];
  let currentActiveDir = '/path/project-a';
  let resolveDialog: (val: string) => void = () => {};

  const deferredAdapter: ExtensionUiDialogAdapter = {
    select: async () => {
      return new Promise<string>((resolve) => {
        resolveDialog = resolve;
      });
    },
    input: async () => null,
    confirm: async () => null,
  };

  const controller = new SessionEventController({
    getCurrentConfig: () => ({
      nodePath: 'node',
      piEntrypoint: '/path/to/pi.js',
      piPath: 'pi',
      model: 'default',
      thinkingLevel: 'low',
      workingDirectory: currentActiveDir,
    }),
    getCurrentSessionId: () => 'session-1',
    dispatch: () => {},
    dialogAdapter: deferredAdapter,
    sendExtensionUiResponseFn: async (payload) => {
      responses.push(payload);
      return { id: payload.id, success: true };
    },
  });

  // 1. Dialog request arrives for Project A while Project A is active
  const dialogPromise = controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'dlg-project-a',
    method: 'select',
    options: ['Option 1'],
    cwd: '/path/project-a',
  });

  // 2. User switches active project to Project B!
  currentActiveDir = '/path/project-b';

  // 3. User now answers the Project A dialog while Project B is active
  resolveDialog('Option 1');
  await dialogPromise;

  // 4. Response must carry Project A's cwd, NOT the new active Project B
  assert.strictEqual(responses.length, 1);
  assert.deepStrictEqual(responses[0], {
    id: 'dlg-project-a',
    method: 'select',
    value: 'Option 1',
    cwd: '/path/project-a',
  });
});

test('SessionEventController: selective cancellation on session close/disconnect by cwd', async () => {
  const responses: ExtensionUiResponsePayload[] = [];

  const hangingAdapter: ExtensionUiDialogAdapter = {
    select: () => new Promise(() => {}), // never resolves
    input: async () => null,
    confirm: async () => null,
  };

  const controller = new SessionEventController({
    getCurrentConfig: () => ({
      nodePath: 'node',
      piEntrypoint: '/path/to/pi.js',
      piPath: 'pi',
      model: 'default',
      thinkingLevel: 'low',
      workingDirectory: '/path/project-a',
    }),
    getCurrentSessionId: () => 'session-1',
    dispatch: () => {},
    dialogAdapter: hangingAdapter,
    sendExtensionUiResponseFn: async (payload) => {
      responses.push(payload);
      return { id: payload.id, success: true };
    },
  });

  // Start dialog for Project A
  void controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'dlg-a',
    method: 'select',
    options: ['A1'],
    cwd: '/path/project-a',
  });

  // Start dialog for Project B
  void controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'dlg-b',
    method: 'select',
    options: ['B1'],
    cwd: '/path/project-b',
  });

  // Disconnect arrives for Project A only
  controller.handleStatusChange({
    state: 'disconnected',
    label: 'Disconnected',
    detail: 'Project A closed',
    cwd: '/path/project-a',
  });

  // Only Project A's dialog is cancelled
  assert.strictEqual(responses.length, 1);
  assert.deepStrictEqual(responses[0], {
    id: 'dlg-a',
    cancelled: true,
    cwd: '/path/project-a',
  });

  // Disconnect arrives for Project B
  controller.handleStatusChange({
    state: 'disconnected',
    label: 'Disconnected',
    detail: 'Project B closed',
    cwd: '/path/project-b',
  });

  // Project B's dialog is now cancelled
  assert.strictEqual(responses.length, 2);
  assert.deepStrictEqual(responses[1], {
    id: 'dlg-b',
    cancelled: true,
    cwd: '/path/project-b',
  });
});

test('SessionEventController: avoids ID collision across different cwds', async () => {
  const responses: ExtensionUiResponsePayload[] = [];

  const adapter: ExtensionUiDialogAdapter = {
    select: async (req) => {
      if (req.cwd === '/path/project-a') return 'from-a';
      if (req.cwd === '/path/project-b') return 'from-b';
      return null;
    },
    input: async () => null,
    confirm: async () => null,
  };

  const controller = new SessionEventController({
    getCurrentConfig: () => ({
      nodePath: 'node',
      piEntrypoint: '/path/to/pi.js',
      piPath: 'pi',
      model: 'default',
      thinkingLevel: 'low',
      workingDirectory: '/path/project-a',
    }),
    getCurrentSessionId: () => 'session-1',
    dispatch: () => {},
    dialogAdapter: adapter,
    sendExtensionUiResponseFn: async (payload) => {
      responses.push(payload);
      return { id: payload.id, success: true };
    },
  });

  // Both projects emit request with same ID: "shared-dialog-id"
  const p1 = controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'shared-dialog-id',
    method: 'select',
    options: ['opt'],
    cwd: '/path/project-a',
  });

  const p2 = controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'shared-dialog-id',
    method: 'select',
    options: ['opt'],
    cwd: '/path/project-b',
  });

  await Promise.all([p1, p2]);

  // Both responses were processed and sent with their respective cwds
  assert.strictEqual(responses.length, 2);
  const respA = responses.find((r) => r.cwd === '/path/project-a');
  const respB = responses.find((r) => r.cwd === '/path/project-b');
  assert.ok(respA);
  assert.ok(respB);
  assert.strictEqual(respA.id, 'shared-dialog-id');
  assert.strictEqual(respA.value, 'from-a');
  assert.strictEqual(respB.id, 'shared-dialog-id');
  assert.strictEqual(respB.value, 'from-b');
});

test('SessionEventController: notifies dialogAdapter.cancelPending on cwd-scoped disconnect and avoids duplicate cancellations', async () => {
  const responses: ExtensionUiResponsePayload[] = [];
  const adapterCancelCalls: Array<string | undefined> = [];

  let resolveA: ((val: string | null) => void) | null = null;
  let resolveB: ((val: string | null) => void) | null = null;

  const adapter: ExtensionUiDialogAdapter = {
    select: (req) => {
      return new Promise<string | null>((res) => {
        if (req.cwd === '/path/project-a') resolveA = res;
        if (req.cwd === '/path/project-b') resolveB = res;
      });
    },
    input: () => Promise.resolve(null),
    confirm: () => Promise.resolve(null),
    cancelPending: (cwd?: string) => {
      adapterCancelCalls.push(cwd);
      if ((cwd === '/path/project-a' || cwd === undefined) && typeof resolveA === 'function') {
        (resolveA as (val: string | null) => void)(null);
      }
      if ((cwd === '/path/project-b' || cwd === undefined) && typeof resolveB === 'function') {
        (resolveB as (val: string | null) => void)(null);
      }
    },
  };

  const controller = new SessionEventController({
    getCurrentConfig: () => ({
      nodePath: 'node',
      piEntrypoint: '/path/to/pi.js',
      piPath: 'pi',
      model: 'default',
      thinkingLevel: 'low',
      workingDirectory: '/path/project-a',
    }),
    getCurrentSessionId: () => 'session-1',
    dispatch: () => {},
    dialogAdapter: adapter,
    sendExtensionUiResponseFn: async (payload) => {
      responses.push(payload);
      return { id: payload.id, success: true };
    },
  });

  const pA = controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'dlg-a',
    method: 'select',
    options: ['A'],
    cwd: '/path/project-a',
  });

  const pB = controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'dlg-b',
    method: 'select',
    options: ['B'],
    cwd: '/path/project-b',
  });

  // Project A disconnects
  controller.handleStatusChange({
    state: 'disconnected',
    label: 'Disconnected',
    detail: 'Closed project A',
    cwd: '/path/project-a',
  });

  // Await A's promise completion
  await pA;

  // Verify adapter was notified with project A cwd
  assert.strictEqual(adapterCancelCalls.length, 1);
  assert.strictEqual(adapterCancelCalls[0], '/path/project-a');

  // Verify exactly 1 cancellation response was sent for Project A
  assert.strictEqual(responses.length, 1);
  assert.deepStrictEqual(responses[0], {
    id: 'dlg-a',
    cancelled: true,
    cwd: '/path/project-a',
  });

  // Project B is still pending and can now be resolved by user
  if (typeof resolveB === 'function') {
    (resolveB as (val: string | null) => void)('selected-b');
  }
  await pB;

  // Project B response sent without being cancelled
  assert.strictEqual(responses.length, 2);
  assert.deepStrictEqual(responses[1], {
    id: 'dlg-b',
    method: 'select',
    value: 'selected-b',
    cwd: '/path/project-b',
  });
});

test('SessionEventController: notifies dialogAdapter.cancelPending on global error', async () => {
  const responses: ExtensionUiResponsePayload[] = [];
  const adapterCancelCalls: Array<string | undefined> = [];

  let resolve1: ((val: string | null) => void) | null = null;

  const adapter: ExtensionUiDialogAdapter = {
    select: () => {
      return new Promise<string | null>((res) => {
        resolve1 = res;
      });
    },
    input: () => Promise.resolve(null),
    confirm: () => Promise.resolve(null),
    cancelPending: (cwd?: string) => {
      adapterCancelCalls.push(cwd);
      if (typeof resolve1 === 'function') {
        (resolve1 as (val: string | null) => void)(null);
      }
    },
  };

  const controller = new SessionEventController({
    getCurrentConfig: () => ({
      nodePath: 'node',
      piEntrypoint: '/path/to/pi.js',
      piPath: 'pi',
      model: 'default',
      thinkingLevel: 'low',
      workingDirectory: '/path/project',
    }),
    getCurrentSessionId: () => 'session-1',
    dispatch: () => {},
    dialogAdapter: adapter,
    sendExtensionUiResponseFn: async (payload) => {
      responses.push(payload);
      return { id: payload.id, success: true };
    },
  });

  const p1 = controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'dlg-global',
    method: 'select',
    options: ['G'],
    cwd: '/path/project',
  });

  controller.handleError('Fatal process death');
  await p1;

  assert.strictEqual(adapterCancelCalls.length, 1);
  assert.strictEqual(adapterCancelCalls[0], undefined);
  assert.strictEqual(responses.length, 1);
  assert.strictEqual(responses[0].id, 'dlg-global');
  assert.strictEqual(responses[0].cancelled, true);
});

test('SessionEventController: scoped disconnect cancels legacy missing-cwd pending requests safely for active session only', async () => {
  const responses: ExtensionUiResponsePayload[] = [];
  const adapterCancelCalls: Array<{ cwd?: string; activeCwd?: string }> = [];

  let resolveActiveLegacy: ((val: string | null) => void) | null = null;
  let resolveExplicitB: ((val: string | null) => void) | null = null;

  const adapter: ExtensionUiDialogAdapter = {
    select: (req) => {
      return new Promise<string | null>((res) => {
        if (req.id === 'dlg-legacy') {
          assert.strictEqual(req.cwd, '/path/project-a');
          assert.strictEqual(req.sessionId, 'session-1');
          resolveActiveLegacy = res;
        }
        if (req.cwd === '/path/project-b') resolveExplicitB = res;
      });
    },
    input: () => Promise.resolve(null),
    confirm: () => Promise.resolve(null),
    cancelPending: (cwd, activeCwd) => {
      adapterCancelCalls.push({ cwd, activeCwd });
      if (cwd === '/path/project-b') {
        if (typeof resolveExplicitB === 'function') {
          (resolveExplicitB as (val: string | null) => void)(null);
        }
      }
      if (cwd === '/path/project-a') {
        if (typeof resolveActiveLegacy === 'function') {
          (resolveActiveLegacy as (val: string | null) => void)(null);
        }
      }
    },
  };

  const controller = new SessionEventController({
    getCurrentConfig: () => ({
      nodePath: 'node',
      piEntrypoint: '/path/to/pi.js',
      piPath: 'pi',
      model: 'default',
      thinkingLevel: 'low',
      workingDirectory: '/path/project-a', // Active session is Project A
    }),
    getCurrentSessionId: () => 'session-1',
    dispatch: () => {},
    dialogAdapter: adapter,
    sendExtensionUiResponseFn: async (payload) => {
      responses.push(payload);
      return { id: payload.id, success: true };
    },
  });

  // 1. Enqueue legacy request with missing cwd
  const pLegacy = controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'dlg-legacy',
    method: 'select',
    options: ['L'],
  });

  // 2. Enqueue request for Project B
  const pB = controller.handleExtensionUiRequest({
    type: 'extension_ui_request',
    id: 'dlg-b',
    method: 'select',
    options: ['B'],
    cwd: '/path/project-b',
  });

  // Disconnect arrives for Project B (active session is Project A)
  controller.handleStatusChange({
    state: 'disconnected',
    label: 'Disconnected',
    detail: 'Closed project B',
    cwd: '/path/project-b',
  });

  await pB;

  // Only Project B request was cancelled
  assert.strictEqual(responses.length, 1);
  assert.strictEqual(responses[0].id, 'dlg-b');

  // Legacy request is STILL pending for active session Project A
  // Now disconnect arrives for active session Project A
  controller.handleStatusChange({
    state: 'disconnected',
    label: 'Disconnected',
    detail: 'Closed project A',
    cwd: '/path/project-a',
  });

  await pLegacy;

  // Legacy request was safely cancelled when active session disconnected
  assert.strictEqual(responses.length, 2);
  assert.strictEqual(responses[1].id, 'dlg-legacy');
  assert.strictEqual(responses[1].cancelled, true);
});

// ---------------------------------------------------------------------------
// executeAutoStart tests (P2 portable connection startup lifecycle)
// ---------------------------------------------------------------------------

test('executeAutoStart: with already-valid config connects directly without discovery', async () => {
  let discoveryCalled = false;
  let connectedConfig: ConnectConfig | null = null;
  const dispatched: any[] = [];

  const validConfig: ConnectConfig = {
    nodePath: 'node',
    piEntrypoint: 'C:\\pi\\cli.js',
    workingDirectory: 'C:\\projects\\app',
    fileTreeRefreshInterval: 15,
  };

  const result = await executeAutoStart({
    config: validConfig,
    isCancelled: () => false,
    discoverEnvironmentFn: async () => {
      discoveryCalled = true;
      throw new Error('should not be called');
    },
    startConnection: async (cfg) => {
      connectedConfig = cfg;
    },
    dispatch: (action) => dispatched.push(action),
  });

  assert.strictEqual(result.started, true);
  assert.strictEqual(discoveryCalled, false, 'discovery must not run when saved config has valid paths');
  assert.deepStrictEqual(connectedConfig, validConfig);
  assert.strictEqual(dispatched.length, 0);
});

test('executeAutoStart: with unconfigured config awaits discovery and connects when ready', async () => {
  let connectedConfig: ConnectConfig | null = null;
  const dispatched: any[] = [];

  const unconfigured: ConnectConfig = {
    nodePath: 'node',
    piEntrypoint: '',
    workingDirectory: '',
    fileTreeRefreshInterval: 15,
  };

  const mockDiscovered: DiscoveredEnvironment = {
    status: 'ready',
    entrypoint: {
      status: 'discovered',
      path: 'C:\\pi\\dist\\cli.js',
      candidates: ['C:\\pi\\dist\\cli.js'],
      message: null,
    },
    initialDirectory: {
      status: 'discovered',
      path: 'C:\\projects\\verified-repo',
      message: null,
    },
    nodePath: 'node',
    issues: [],
  };

  const result = await executeAutoStart({
    config: unconfigured,
    isCancelled: () => false,
    discoverEnvironmentFn: async () => mockDiscovered,
    startConnection: async (cfg) => {
      connectedConfig = cfg;
    },
    dispatch: (action) => dispatched.push(action),
  });

  assert.strictEqual(result.started, true);
  const finalConfig = connectedConfig as ConnectConfig | null;
  assert.ok(finalConfig);
  assert.strictEqual(finalConfig.piEntrypoint, 'C:\\pi\\dist\\cli.js');
  assert.strictEqual(finalConfig.workingDirectory, 'C:\\projects\\verified-repo');
  assert.strictEqual(dispatched.length, 0);
});

test('executeAutoStart: does not auto-connect when Pi CLI entrypoint is missing and dispatches CONNECT_FAIL', async () => {
  let startCalled = false;
  const dispatched: any[] = [];

  const unconfigured: ConnectConfig = {
    nodePath: 'node',
    piEntrypoint: '',
    workingDirectory: '',
  };

  const mockDiscovered: DiscoveredEnvironment = {
    status: 'missing',
    entrypoint: {
      status: 'missing',
      path: null,
      candidates: [],
      message: 'Pi CLI JavaScript entrypoint was not found on system PATH',
    },
    initialDirectory: {
      status: 'discovered',
      path: 'C:\\projects\\demo',
      message: null,
    },
    nodePath: 'node',
    issues: ['Pi CLI JavaScript entrypoint was not found on system PATH'],
  };

  const result = await executeAutoStart({
    config: unconfigured,
    isCancelled: () => false,
    discoverEnvironmentFn: async () => mockDiscovered,
    startConnection: async () => {
      startCalled = true;
    },
    dispatch: (action) => dispatched.push(action),
    targetProjectId: 'proj-1',
  });

  assert.strictEqual(result.started, false);
  assert.strictEqual(startCalled, false, 'must not connect when entrypoint is missing');
  assert.strictEqual(dispatched.length, 1);
  assert.strictEqual(dispatched[0].type, 'CONNECT_FAIL');
  assert.strictEqual(dispatched[0].targetProjectId, 'proj-1');
  assert.match(dispatched[0].payload.error, /Pi CLI JavaScript entrypoint was not found/);
});

test('executeAutoStart: does not auto-connect when Pi CLI entrypoint is ambiguous', async () => {
  let startCalled = false;
  const dispatched: any[] = [];

  const unconfigured: ConnectConfig = {
    nodePath: 'node',
    piEntrypoint: '',
    workingDirectory: '',
  };

  const mockDiscovered: DiscoveredEnvironment = {
    status: 'ambiguous',
    entrypoint: {
      status: 'ambiguous',
      path: null,
      candidates: ['C:\\pi1\\cli.js', 'C:\\pi2\\cli.js'],
      message: 'Multiple Pi CLI installations found on system PATH; please select one in Settings.',
    },
    initialDirectory: {
      status: 'discovered',
      path: 'C:\\projects\\demo',
      message: null,
    },
    nodePath: 'node',
    issues: [],
  };

  const result = await executeAutoStart({
    config: unconfigured,
    isCancelled: () => false,
    discoverEnvironmentFn: async () => mockDiscovered,
    startConnection: async () => {
      startCalled = true;
    },
    dispatch: (action) => dispatched.push(action),
  });

  assert.strictEqual(result.started, false);
  assert.strictEqual(startCalled, false, 'must not connect when entrypoint is ambiguous');
  assert.strictEqual(dispatched.length, 1);
  assert.strictEqual(dispatched[0].type, 'CONNECT_FAIL');
  assert.match(dispatched[0].payload.error, /Multiple Pi CLI installations found/);
});

test('executeAutoStart: does not auto-connect when working directory is not verified', async () => {
  let startCalled = false;
  const dispatched: any[] = [];

  const unconfigured: ConnectConfig = {
    nodePath: 'node',
    piEntrypoint: '',
    workingDirectory: '',
  };

  const mockDiscovered: DiscoveredEnvironment = {
    status: 'missing',
    entrypoint: {
      status: 'discovered',
      path: 'C:\\pi\\cli.js',
      candidates: ['C:\\pi\\cli.js'],
      message: null,
    },
    initialDirectory: {
      status: 'missing',
      path: null,
      message: 'No verified project directory detected; please select a project folder',
    },
    nodePath: 'node',
    issues: ['No verified project directory detected; please select a project folder'],
  };

  const result = await executeAutoStart({
    config: unconfigured,
    isCancelled: () => false,
    discoverEnvironmentFn: async () => mockDiscovered,
    startConnection: async () => {
      startCalled = true;
    },
    dispatch: (action) => dispatched.push(action),
  });

  assert.strictEqual(result.started, false);
  assert.strictEqual(startCalled, false, 'must not auto-connect to guessed location');
  assert.strictEqual(dispatched.length, 1);
  assert.strictEqual(dispatched[0].type, 'CONNECT_FAIL');
  assert.match(dispatched[0].payload.error, /No verified project directory detected/);
});

test('executeAutoStart: StrictMode cleanup drops in-flight discovery resolution safely', async () => {
  let startCalled = false;
  const dispatched: any[] = [];
  let isCancelled = false;

  const unconfigured: ConnectConfig = {
    nodePath: 'node',
    piEntrypoint: '',
    workingDirectory: '',
  };

  let resolveDiscovery!: (val: DiscoveredEnvironment) => void;
  const discoveryPromise = new Promise<DiscoveredEnvironment>((resolve) => {
    resolveDiscovery = resolve;
  });

  const runPromise = executeAutoStart({
    config: unconfigured,
    isCancelled: () => isCancelled,
    discoverEnvironmentFn: () => discoveryPromise,
    startConnection: async () => {
      startCalled = true;
    },
    dispatch: (action) => dispatched.push(action),
  });

  // StrictMode unmount runs synchronously while discovery is awaiting
  isCancelled = true;

  // Now discovery finishes
  resolveDiscovery({
    status: 'ready',
    entrypoint: {
      status: 'discovered',
      path: 'C:\\pi\\cli.js',
      candidates: [],
      message: null,
    },
    initialDirectory: {
      status: 'discovered',
      path: 'C:\\projects\\app',
      message: null,
    },
    nodePath: 'node',
    issues: [],
  });

  const result = await runPromise;
  assert.strictEqual(result.started, false);
  assert.strictEqual(result.cancelled, true);
  assert.strictEqual(startCalled, false, 'startConnection must not be called after cancellation');
  assert.strictEqual(dispatched.length, 0, 'dispatch must not be called after cancellation');
});

test('executeAutoStart: notifies onMissingConfiguration with partial discovery results when cwd is missing', async () => {
  let missingCallbackParams: any = null;

  const unconfigured: ConnectConfig = {
    nodePath: 'node',
    piEntrypoint: '',
    workingDirectory: '',
  };

  const mockDiscovered: DiscoveredEnvironment = {
    status: 'missing',
    entrypoint: {
      status: 'discovered',
      path: '/usr/local/bin/pi-cli.js',
      candidates: ['/usr/local/bin/pi-cli.js'],
      message: null,
    },
    initialDirectory: {
      status: 'missing',
      path: null,
      message: 'No verified project directory detected; please select a project folder',
    },
    nodePath: '/usr/bin/node',
    issues: ['No verified project directory detected; please select a project folder'],
  };

  const result = await executeAutoStart({
    config: unconfigured,
    isCancelled: () => false,
    discoverEnvironmentFn: async () => mockDiscovered,
    startConnection: async () => {},
    dispatch: () => {},
    onMissingConfiguration: (params) => {
      missingCallbackParams = params;
    },
  });

  assert.strictEqual(result.started, false);
  assert.ok(missingCallbackParams);
  assert.strictEqual(missingCallbackParams.partialConfig.nodePath, '/usr/bin/node');
  assert.strictEqual(missingCallbackParams.partialConfig.piEntrypoint, '/usr/local/bin/pi-cli.js');
  assert.strictEqual(missingCallbackParams.partialConfig.workingDirectory, undefined);
  assert.match(missingCallbackParams.diagnostic, /No verified project directory detected/);
});

test('prefill logic: fills partial discovery values without overwriting existing user edits', () => {
  const userEditedDraft: ConnectConfig = {
    nodePath: 'my-custom-node',
    piEntrypoint: '', // empty: should be prefilled
    workingDirectory: 'C:\\custom\\project', // already filled by user: must NOT be overwritten
    fileTreeRefreshInterval: 15,
  };

  const partialConfig: Partial<ConnectConfig> = {
    nodePath: 'discovered-node',
    piEntrypoint: 'C:\\discovered\\cli.js',
    workingDirectory: 'C:\\discovered\\cwd',
  };

  // Logic matching App.tsx's onMissingConfiguration handler
  const updatedDraft: ConnectConfig = {
    ...userEditedDraft,
    nodePath: userEditedDraft.nodePath.trim() ? userEditedDraft.nodePath : (partialConfig.nodePath || userEditedDraft.nodePath),
    piEntrypoint: userEditedDraft.piEntrypoint.trim() ? userEditedDraft.piEntrypoint : (partialConfig.piEntrypoint || userEditedDraft.piEntrypoint),
    workingDirectory: userEditedDraft.workingDirectory.trim() ? userEditedDraft.workingDirectory : (partialConfig.workingDirectory || userEditedDraft.workingDirectory),
  };

  assert.strictEqual(updatedDraft.nodePath, 'my-custom-node', 'user-edited nodePath must be preserved');
  assert.strictEqual(updatedDraft.workingDirectory, 'C:\\custom\\project', 'user-edited workingDirectory must be preserved');
  assert.strictEqual(updatedDraft.piEntrypoint, 'C:\\discovered\\cli.js', 'empty piEntrypoint must be prefilled from partial discovery');
});

test('executeAutoStart: rejects invalid partial initial config (e.g. relative path) using readiness checker', async () => {
  let discoveryCalled = false;
  let startCalled = false;

  const invalidPartialConfig: ConnectConfig = {
    nodePath: 'node',
    piEntrypoint: 'relative/cli.js', // non-empty, but invalid relative path!
    workingDirectory: 'C:\\valid\\dir',
  };

  const result = await executeAutoStart({
    config: invalidPartialConfig,
    isCancelled: () => false,
    discoverEnvironmentFn: async () => {
      discoveryCalled = true;
      return {
        status: 'missing',
        entrypoint: { status: 'missing', path: null, candidates: [] },
        initialDirectory: { status: 'missing', path: null },
        nodePath: null,
        issues: ['Entrypoint missing'],
      };
    },
    startConnection: async () => {
      startCalled = true;
    },
    dispatch: () => {},
  });

  assert.strictEqual(result.started, false);
  assert.strictEqual(startCalled, false, 'must not auto-connect with invalid partial config');
  assert.strictEqual(discoveryCalled, true, 'must attempt discovery when initial config fails isConfigReady');
});

test('executeAutoStart: validates returned readyConfig before connecting and drops invalid discovered paths', async () => {
  let startCalled = false;
  const dispatched: any[] = [];

  const unconfigured: ConnectConfig = {
    nodePath: 'node',
    piEntrypoint: '',
    workingDirectory: '',
  };

  // Discovered reports ready status, but with invalid non-JS extension!
  const invalidDiscovered: DiscoveredEnvironment = {
    status: 'ready',
    entrypoint: {
      status: 'discovered',
      path: 'C:\\pi\\cli.py', // Invalid extension!
      candidates: [],
    },
    initialDirectory: {
      status: 'discovered',
      path: 'C:\\valid\\repo',
    },
    nodePath: 'node',
    issues: [],
  };

  const result = await executeAutoStart({
    config: unconfigured,
    isCancelled: () => false,
    discoverEnvironmentFn: async () => invalidDiscovered,
    startConnection: async () => {
      startCalled = true;
    },
    dispatch: (action) => dispatched.push(action),
  });

  assert.strictEqual(result.started, false);
  assert.strictEqual(startCalled, false, 'must not connect if returned readyConfig fails readiness validation');
  assert.strictEqual(dispatched.length, 1);
  assert.strictEqual(dispatched[0].type, 'CONNECT_FAIL');
});

test('executeAutoStart: drops discovered config when manual config change occurs while discovery is in flight (race condition prevention)', async () => {
  let startCalled = false;
  const dispatched: any[] = [];

  const initialConfig: ConnectConfig = {
    nodePath: 'node',
    piEntrypoint: '',
    workingDirectory: '',
  };

  let currentConfig = initialConfig;

  let resolveDiscovery!: (val: DiscoveredEnvironment) => void;
  const discoveryPromise = new Promise<DiscoveredEnvironment>((resolve) => {
    resolveDiscovery = resolve;
  });

  const runPromise = executeAutoStart({
    config: initialConfig,
    // Emulates isDiscoveryCancelled guard in useSessionEvents: cancelled if user changes config
    isCancelled: () => currentConfig !== initialConfig,
    discoverEnvironmentFn: () => discoveryPromise,
    startConnection: async () => {
      startCalled = true;
    },
    dispatch: (action) => dispatched.push(action),
  });

  // User manually applies settings while discovery is in flight!
  currentConfig = {
    nodePath: 'node',
    piEntrypoint: 'C:\\user\\applied\\cli.js',
    workingDirectory: 'C:\\user\\project',
  };

  // Now discovery completes later with older/different discovered config
  resolveDiscovery({
    status: 'ready',
    entrypoint: {
      status: 'discovered',
      path: 'C:\\older\\discovered\\cli.js',
      candidates: [],
    },
    initialDirectory: {
      status: 'discovered',
      path: 'C:\\older\\discovered\\repo',
    },
    nodePath: 'node',
    issues: [],
  });

  const result = await runPromise;
  assert.strictEqual(result.started, false);
  assert.strictEqual(result.cancelled, true);
  assert.strictEqual(startCalled, false, 'older discovered config must not be started after manual config change');
  assert.strictEqual(dispatched.length, 0);
});

test('executeAutoStart: leaves targetProjectId undefined when workingDirectory is unconfigured or does not match any registered project', async () => {
  const dispatched: any[] = [];

  const unconfigured: ConnectConfig = {
    nodePath: 'node',
    piEntrypoint: '',
    workingDirectory: '',
  };

  await executeAutoStart({
    config: unconfigured,
    isCancelled: () => false,
    discoverEnvironmentFn: async () => ({
      status: 'missing',
      entrypoint: { status: 'missing', path: null, candidates: [] },
      initialDirectory: { status: 'missing', path: null },
      nodePath: null,
      issues: ['No environment detected'],
    }),
    startConnection: async () => {},
    dispatch: (action) => dispatched.push(action),
    targetProjectId: undefined, // Matched cwd was empty, so targetProjectId must be undefined
  });

  assert.strictEqual(dispatched.length, 1);
  assert.strictEqual(dispatched[0].type, 'CONNECT_FAIL');
  assert.strictEqual(dispatched[0].targetProjectId, undefined, 'targetProjectId must be undefined to avoid project identity mismatch');
});

test('SessionEventController: dispatches UPDATE_SESSION_STATUS for background sessions on message_start, extension_ui_request, and agent_settled', () => {
  const dispatched: Array<ChatAction & { targetProjectId?: string }> = [];

  const controller = new SessionEventController({
    getCurrentConfig: () => ({
      nodePath: 'node',
      piEntrypoint: 'cli.js',
      workingDirectory: '/repo',
    }),
    getCurrentSessionId: () => 'active-session-1',
    dispatch: (action) => dispatched.push(action),
  });

  // Event from background session 'bg-session-2'
  controller.handleEvent({
    type: 'message_start',
    sessionId: 'bg-session-2',
    sessionFile: '/repo/bg2.jsonl',
    message: { id: 'm-1', role: 'assistant', content: '' },
  } as any);

  assert.strictEqual(dispatched.length, 1);
  assert.strictEqual(dispatched[0].type, 'UPDATE_SESSION_STATUS');
  assert.strictEqual((dispatched[0] as any).payload.sessionId, 'bg-session-2');
  assert.strictEqual((dispatched[0] as any).payload.status, 'working');

  // Extension UI request from background session
  controller.handleEvent({
    type: 'extension_ui_request',
    sessionId: 'bg-session-2',
    sessionFile: '/repo/bg2.jsonl',
    id: 'req-1',
    method: 'select',
  } as any);

  assert.strictEqual(dispatched.length, 2);
  assert.strictEqual(dispatched[1].type, 'UPDATE_SESSION_STATUS');
  assert.strictEqual((dispatched[1] as any).payload.status, 'waiting');

  // Agent settled from background session
  controller.handleEvent({
    type: 'agent_settled',
    sessionId: 'bg-session-2',
    sessionFile: '/repo/bg2.jsonl',
  } as any);

  assert.strictEqual(dispatched.length, 3);
  assert.strictEqual(dispatched[2].type, 'UPDATE_SESSION_STATUS');
  assert.strictEqual((dispatched[2] as any).payload.status, 'completed');
});
