import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { chatReducer, INITIAL_STATE, type ChatSessionState } from '@core/reducer';
import { SessionEventController } from '@features/chat/session-events';
import { shouldRenderAsMarkdown } from '@core/markdown';

const origin = { cwd: '/repo', sessionId: 'origin', sessionFile: '/repo/origin.jsonl' };
const other = { cwd: '/other', sessionId: 'other', sessionFile: '/other/other.jsonl' };

function setup(t: TestContext, isWeb: boolean) {
  const window = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { __TAURI_INTERNALS__: { __isWebIpc: isWeb } },
  });
  t.after(() => {
    if (window) Object.defineProperty(globalThis, 'window', window);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  const ready = ({ sessionId, sessionFile }: typeof origin) => chatReducer(INITIAL_STATE, {
    type: 'SESSION_READY', payload: { sessionId, sessionFile, messages: [] },
  });
  const states = new Map([['origin-project', ready(origin)], ['other-project', ready(other)]]);
  const controller = new SessionEventController({
    getCurrentConfig: () => ({ nodePath: 'node', piEntrypoint: 'pi.js', workingDirectory: other.cwd }),
    getCurrentSessionId: () => other.sessionId,
    resolveTargetProjectId: cwd => cwd === origin.cwd ? 'origin-project' : cwd === other.cwd ? 'other-project' : undefined,
    getProjectSessionId: projectId => states.get(projectId)?.sessionId ?? null,
    dispatch: action => {
      const projectId = action.targetProjectId ?? 'other-project';
      states.set(projectId, chatReducer(states.get(projectId)!, action));
    },
    notifyAppEventFn: () => {},
  });
  return {
    controller,
    originState: () => states.get('origin-project')!,
    otherState: () => states.get('other-project')!,
    submitInOrigin: (message: string) => states.set('origin-project', chatReducer(states.get('origin-project')!, {
      type: 'PROMPT_SUBMIT', payload: { id: 'example', message },
    })),
  };
}

// Repository notification contract (tests/core/protocol.test.ts), not a claim about
// the installed Pi build or any additional fields it might send.
function notification(message: string, owner = origin) {
  return { type: 'extension_ui_request', method: 'notify', id: 'notify-example', message, ...owner };
}

function handled() {
  return { type: 'web_runtime_activity', ...origin, activity: 'idle', handledPromptId: 'example' };
}

function transcript(state: ChatSessionState) {
  return state.messages.map(message => message.content);
}

test('S1.1 handled ACK and textless notifications stay silent', (t) => {
  const { controller, originState, otherState, submitInOrigin } = setup(t, true);
  submitInOrigin('/example');
  controller.handleEvent(handled());
  controller.handleEvent(notification(''));
  assert.deepEqual(transcript(originState()), ['/example']);
  assert.equal(originState().pendingPromptId, null);
  assert.equal(originState().agentActivity, 'idle');
  assert.deepEqual(transcript(otherState()), []);
});

test('S1.1 notification text is shown only in its originating conversation', (t) => {
  const { controller, originState, otherState, submitInOrigin } = setup(t, true);
  submitInOrigin('/example');
  controller.handleEvent(handled());
  for (const wrongOwner of [
    { ...origin, sessionId: 'sibling' },
    { ...origin, sessionFile: '/repo/sibling.jsonl' },
    { ...origin, cwd: other.cwd },
    { ...origin, cwd: '/unregistered' },
  ]) controller.handleEvent(notification('Do not show this text', wrongOwner));
  assert.deepEqual(transcript(originState()), ['/example']);
  assert.deepEqual(transcript(otherState()), []);

  const message = '**Example** <literal>\n  indented';
  controller.handleEvent(notification(message));
  assert.deepEqual(transcript(otherState()), []);
  assert.equal(originState().pendingPromptId, null);
  assert.equal(originState().agentActivity, 'idle');
  assert.deepEqual(transcript(originState()), ['/example', message]);
  const { messages } = originState();
  const notice = messages[messages.length - 1]!;
  assert.equal(shouldRenderAsMarkdown(notice.role), false);
  assert.equal(notice.blocks, undefined);
  controller.handleEvent(snapshot(origin));
  assert.deepEqual(transcript(originState()), [], 'an attachment does not replay transient notices');
});

test('web command output hides only the exact informational skill registry refresh', (t) => {
  const { controller, originState, otherState, submitInOrigin } = setup(t, true);
  submitInOrigin('/example');
  controller.handleEvent(handled());
  const routine = 'Skill registry refreshed (26 skills)';
  for (const message of [routine, 'Skill registry refreshed (0 skills)', 'Skill registry refreshed (123 skills)']) {
    controller.handleEvent({ ...notification(message), notifyType: 'info' });
  }
  assert.deepEqual(transcript(originState()), ['/example']);
  assert.equal(originState().pendingPromptId, null);
  assert.equal(originState().agentActivity, 'idle');

  const retained = [
    { message: routine, notifyType: 'warning' },
    { message: routine, notifyType: 'error' },
    { message: routine, notifyType: 'unexpected' },
    { message: 'Extension loaded', notifyType: 'info' },
    { message: 'Skill registry refreshed (２６ skills)', notifyType: 'info' },
    { message: ` ${routine}`, notifyType: 'info' },
    { message: `${routine}\n`, notifyType: 'info' },
    { message: `${routine}: check configuration`, notifyType: 'info' },
  ];
  for (const { message, notifyType } of retained) {
    controller.handleEvent({ ...notification(message), notifyType });
  }
  controller.handleEvent(notification(routine));
  assert.deepEqual(transcript(originState()), ['/example', ...retained.map(({ message }) => message), routine]);
  assert.deepEqual(transcript(otherState()), []);
});

test('S1.1 native notifications remain unchanged', (t) => {
  const { controller, originState, otherState } = setup(t, false);
  controller.handleEvent(notification('Native notification'));
  assert.deepEqual(transcript(originState()), []);
  assert.deepEqual(transcript(otherState()), []);
});

function projectedMode(state: ChatSessionState) {
  return state.gentleMode ?? null;
}

function snapshot(owner: typeof origin, gentleMode?: 'yolo' | 'super-yolo') {
  return { type: 'runtime_snapshot', ...owner, activity: 'idle', messages: [],
    ...(gentleMode === undefined ? {} : { gentleMode }),
  };
}

test('S2.1 matched web reattachment reflects authoritative mode and clears it when unknown', (t) => {
  const { controller, originState, otherState, submitInOrigin } = setup(t, true);
  const observe = () => [projectedMode(originState()), projectedMode(otherState())];
  const modes = [observe()];

  // These are local inputs only; no command is sent to Pi.
  submitInOrigin('/gentle:mode super-yolo');
  controller.handleEvent(handled());
  modes.push(observe());
  controller.handleEvent(snapshot(origin, 'yolo'));
  modes.push(observe());
  controller.handleEvent(snapshot({ ...origin, sessionId: 'sibling' }, 'super-yolo'));
  modes.push(observe());
  controller.handleEvent(snapshot({ ...origin, sessionFile: '/repo/sibling.jsonl' }, 'super-yolo'));
  modes.push(observe());
  controller.handleEvent(snapshot({ ...origin, cwd: '/unregistered' }, 'super-yolo'));
  modes.push(observe());
  controller.handleEvent(snapshot(origin, 'super-yolo'));
  modes.push(observe());
  controller.handleEvent(snapshot(origin));
  modes.push(observe());

  assert.deepEqual(modes, [
    [null, null], [null, null], ['yolo', null], ['yolo', null],
    ['yolo', null], ['yolo', null], ['super-yolo', null], [null, null],
  ]);
  assert.equal(originState().sessionFile, origin.sessionFile);
  assert.equal(otherState().sessionFile, other.sessionFile);
});

test('S2.1 live status changes and runtime loss affect only the matching owner', (t) => {
  const { controller, originState, otherState } = setup(t, true);
  const setMode = (gentleMode: string | null, owner = origin) => controller.handleEvent({
    type: 'web_gentle_mode', ...owner, gentleMode,
  });
  const lost = { state: 'disconnected' as const, label: 'Disconnected', detail: 'Session has been replaced', ...origin };
  const observe = () => [projectedMode(originState()), projectedMode(otherState())];
  setMode('YOLO', other);
  setMode('YOLO');
  setMode('SUPER YOLO', { ...origin, sessionId: 'sibling' });
  setMode('SUPER YOLO', { ...origin, sessionFile: '/repo/sibling.jsonl' });
  setMode('SUPER YOLO', { ...origin, cwd: other.cwd });
  setMode('SUPER YOLO', { ...origin, cwd: '/unregistered' });
  controller.handleStatusChange({ ...lost, sessionFile: '/repo/sibling.jsonl' });
  const beforeClear = observe();
  setMode(null);
  const afterClear = observe();
  setMode('SUPER YOLO');
  const beforeDisconnect = observe();
  controller.handleStatusChange(lost);
  const afterDisconnect = observe();
  assert.deepEqual([beforeClear, afterClear, beforeDisconnect, afterDisconnect], [
    ['YOLO', 'YOLO'], [null, 'YOLO'], ['SUPER YOLO', 'YOLO'], [null, 'YOLO'],
  ]);
  assert.equal(originState().connectionStatus, 'disconnected');
  assert.equal(originState().sessionId, origin.sessionId);
  assert.equal(otherState().connectionStatus, 'connected');
  assert.equal(otherState().sessionId, other.sessionId);
});

test('S1–S2 the web viewer displays literal notices and only the active known mode', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client';
        import { App } from './src/app/App';
        createRoot(document.getElementById('root')).render(<App />);
      `,
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', tsconfig: 'tsconfig.app.json',
    loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const url = 'http://web-command-output.test/';
    await page.route('**/*', route => route.request().url() === url
      ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }) : route.abort());
    await page.addInitScript({ content: `(() => {
      const owner = ${JSON.stringify(origin)};
      const callbacks = new Map();
      const listeners = new Map();
      let next = 0;
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = {
        __isWebIpc: true,
        transformCallback(callback) { callbacks.set(++next, callback); return next; },
        unregisterCallback(id) { callbacks.delete(id); },
        async invoke(cmd, args) {
          if (cmd === 'plugin:event|listen') { listeners.set(args.event, args.handler); return args.handler; }
          if (cmd === 'connect') return { ...owner, connected: true, canonicalCwd: owner.cwd, activity: 'idle', messages: [] };
          if (cmd === 'get_custom_providers') return { providers: {} };
          if (cmd === 'get_mcp_servers') return { servers: [] };
          if (cmd === 'get_sdd_profiles') return { profiles: [] };
          if (cmd === 'list_github_clone_jobs') return [];
          return null;
        },
      };
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
      window.emitCommandFixture = payload => callbacks.get(listeners.get('pi://event'))({ payload, event: 'pi://event' });
      localStorage.setItem('pi_viewer_projects', JSON.stringify({ projects: [{ id: 'origin-project', path: owner.cwd }], activeProjectId: 'origin-project' }));
      localStorage.setItem('pi_viewer_connect_config', JSON.stringify({ nodePath: '/node', piEntrypoint: '/pi.js', workingDirectory: owner.cwd }));
    })()` });
    await page.goto(url);
    await page.addStyleTag({ content: readFileSync('src/shared/styles/tokens.css', 'utf8') });
    await page.addStyleTag({ content: readFileSync('src/features/chat/chat.css', 'utf8') });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.locator('.prompt-textarea').filter({ visible: true }).waitFor();
    await page.waitForFunction(() => !document.querySelector<HTMLTextAreaElement>('.prompt-textarea')?.disabled);
    const emit = (payload: object) => page.evaluate(value => {
      (window as unknown as { emitCommandFixture: (value: object) => void }).emitCommandFixture(value);
    }, payload);
    const mode = page.getByRole('status', { name: 'Gentle', exact: true });
    const message = '**Example** <literal>\n  indented';
    await emit(notification(message));
    const toolbar = page.locator('.prompt-controls-bar');
    const tooltip = mode.locator('[role="tooltip"]');
    const prompt = page.locator('.prompt-textarea');
    for (const [gentleMode, label] of [
      ['Permissions: SUPER-YOLO', 'SUPER-YOLO'], ['Permissions: NORMAL', null],
      ['Permissions: YOLO', 'YOLO'], ['Plan', null],
      ['SUPER YOLO', 'SUPER YOLO'], ['Default', null],
      [' yolo ', 'yolo'], ['YOLO unavailable', null], ['super-yolo', 'super-yolo'],
    ] as const) {
      await emit({ type: 'web_gentle_mode', ...origin, gentleMode });
      if (label === null) {
        await toolbar.locator('.prompt-gentle-mode').waitFor({ state: 'detached' });
        continue;
      }
      await mode.waitFor();
      assert.equal(await toolbar.locator(':scope > .prompt-gentle-mode:last-child').count(), 1);
      assert.equal(await mode.innerText(), '🔥');
      assert.equal(await mode.evaluate(el => getComputedStyle(el).borderTopWidth), '0px');
      assert.equal(await mode.getAttribute('aria-describedby'), await tooltip.getAttribute('id'));
      assert.equal(await tooltip.isVisible(), false);
      await mode.hover();
      assert.equal(await mode.getByRole('tooltip').innerText(), label);
      await prompt.hover();
      assert.equal(await tooltip.isVisible(), false);
      await mode.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      assert.equal(await mode.evaluate(el => el === document.activeElement), true);
      assert.equal(await mode.getByRole('tooltip').innerText(), label);
      await prompt.focus();
      assert.equal(await tooltip.isVisible(), false);
    }

    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 720 });
      await toolbar.getByRole('button', { name: 'More', exact: true })
        .waitFor({ state: width <= 768 ? 'visible' : 'detached' });
      const context = toolbar.locator('.stats-btn');
      assert.doesNotMatch(await context.textContent() ?? '', /%/);
      assert.equal(await context.locator('.context-mini-bar').count(), 0);
      assert.match(await context.evaluate(el => getComputedStyle(el, '::before').backgroundImage), /conic-gradient\(.*0%/);
      await context.click();
      const details = page.getByRole('dialog', { name: 'Session Token Statistics' });
      await details.waitFor();
      assert.equal(await details.locator('.stats-title').innerText(), 'Context Window Usage');
      assert.equal(await details.locator('.stats-badge').innerText(), '0.00%');
      assert.equal(await details.locator('.stats-meter-large').isVisible(), true);
      await page.keyboard.press('Escape');
      await details.waitFor({ state: 'detached' });
    }
    await mode.waitFor();
    assert.equal(await mode.innerText(), 'Gentle');
    await mode.focus();
    assert.equal(await tooltip.innerText(), 'super-yolo');

    const notice = page.locator('.message-system .message-literal');
    assert.equal(await notice.textContent(), message);
    assert.equal(await notice.locator('strong, literal').count(), 0);
    await emit(snapshot(origin));
    await mode.waitFor({ state: 'detached' });
    assert.equal(await notice.count(), 0);
  } finally {
    await browser.close();
  }
});
