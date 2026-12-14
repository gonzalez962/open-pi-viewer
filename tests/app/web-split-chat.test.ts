import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test, type TestContext } from 'node:test';
import react from '@vitejs/plugin-react';
import { chromium, type Browser, type Page, type Request } from 'playwright';
import { createServer } from 'vite';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const stamp = '2024-01-01T00:00:00.000Z';
const projects = ['A', 'B'].map(letter => ({
  id: letter, path: `/split-fixture/${letter}`, customName: `Workspace ${letter}`,
  createdAt: stamp, lastOpenedAt: stamp,
}));
const [a, b] = projects;
const c = { id: 'C', path: '/split-fixture/C', customName: 'Workspace C', createdAt: stamp, lastOpenedAt: stamp };
const config = { nodePath: '/fixture/node', piEntrypoint: '/fixture/pi.js', workingDirectory: a.path, fileTreeRefreshInterval: 0 };
const preferences = { language: 'en', notifications: { enabled: false }, speech: { ttsEnabled: false } };
const options = { timeout: 5_000 };
const cleanup: Array<() => Promise<void>> = [];
let browser: Browser;
let origin: string;

// Same loopback Vite/Playwright setup as tests/browser/optional-activity.mjs.
// Load index.html and the real main.tsx without the repository's server plugin.
before(async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'viewer-split-browser-'));
  cleanup.push(() => rm(scratch, { recursive: true, force: true, maxRetries: 3 }));
  const server = await createServer({
    root, configFile: false, envDir: scratch, cacheDir: path.join(scratch, 'vite-cache'),
    plugins: [react()],
    resolve: { alias: Object.fromEntries(['app', 'core', 'features', 'infra', 'shared'].map(name => [`@${name}`, path.join(root, 'src', name)])) },
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
  });
  cleanup.push(() => server.close());
  await server.listen();
  const address = server.httpServer?.address();
  assert.ok(address && typeof address === 'object');
  origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ headless: true });
  cleanup.push(() => browser.close());
});
after(async () => {
  const errors: unknown[] = [];
  for (const dispose of cleanup.reverse()) {
    try { await dispose(); } catch (error) { errors.push(error); }
  }
  assert.deepEqual(errors, []);
});

type Project = typeof a;
function assistant(id: string, text: string) {
  return { id, role: 'assistant', content: [{ type: 'text', text }], timestamp: Date.parse(stamp) };
}
function session(project: Project, name = 'initial') {
  const sessionId = `${project.id}-${name}`;
  return { cwd: project.path, sessionId, sessionFile: `${project.path}/${sessionId}.jsonl`, runtimeId: `runtime-${sessionId}` };
}
function history(project: Project, name = 'initial') {
  return `${project.customName} · ${name} transcript`;
}
function title(project: Project, name = 'initial') {
  return `${project.customName} · ${name} session`;
}
function summary(project: Project, name: string, active: string) {
  const { sessionId: id, sessionFile } = session(project, name);
  return { id, path: sessionFile, firstMessage: title(project, name), createdAt: stamp,
    messageCount: name === 'new' ? 0 : 1, customTitle: title(project, name), isActive: name === active };
}
function snapshot(project: Project, name: string) {
  return { ...session(project, name), canonicalCwd: project.path, connected: true, cancelled: false,
    model: null, activity: 'idle', sequence: 0, messageCount: 1,
    messages: [assistant(`history-${project.id}-${name}`, history(project, name))] };
}

type Call = { cmd: string; args: { payload?: Record<string, unknown> } };
function gate() {
  let resolve!: () => void;
  const wait = new Promise<void>(done => { resolve = done; });
  return { wait, resolve };
}

async function fixture(t: TestContext, native = false, savedProjects = projects) {
  const registry = { projects: savedProjects, activeProjectId: a.id };
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(options.timeout);
  const diagnostics: string[] = [];
  const calls: Call[] = [];
  const active = new Map(savedProjects.map(project => [project.id, 'initial']));
  const turns = new Map<string, number>();
  const sequences = new Map<string, number>();
  const completed = new Map<string, ReturnType<typeof assistant>[]>();
  const delayedB = gate();
  let holdB = false;
  let storage = { version: 1, projects: registry, connectConfig: config, uiPreferences: preferences };
  t.after(async () => {
    delayedB.resolve();
    await context.close();
    assert.deepEqual(diagnostics, [], 'No browser errors, unexpected IPC, or external requests');
  });
  page.on('pageerror', error => diagnostics.push(error.message));

  async function invoke({ cmd, args }: Call) {
    calls.push({ cmd, args });
    const payload = args.payload ?? {};
    const project = savedProjects.find(item => item.path === payload.workingDirectory || item.path === payload.cwd);
    function owner() {
      assert.ok(project, `${cmd} must identify a fixture project: ${JSON.stringify(payload)}`);
      return project;
    }
    switch (cmd) {
      case 'get_viewer_storage': return storage;
      case 'save_viewer_storage': storage = { ...storage, ...payload }; return storage;
      case 'update_viewer_storage_key': storage = { ...storage, [String(payload.key)]: payload.value }; return storage;
      case 'connect': {
        const p = owner();
        const state = snapshot(p, active.get(p.id)!);
        const messages = [...state.messages, ...(completed.get(state.runtimeId) ?? [])];
        return { ...state, sequence: sequences.get(state.runtimeId) ?? 0, messageCount: messages.length, messages };
      }
      case 'list_sessions': {
        const p = owner();
        const selected = active.get(p.id)!;
        const rows = ['initial', 'archive', ...(selected === 'new' ? ['new'] : [])]
          .map(name => summary(p, name, selected));
        if (p === b && holdB) await delayedB.wait;
        return rows;
      }
      case 'switch_session': {
        const p = owner();
        assert.equal(payload.sessionPath, session(p, 'archive').sessionFile);
        assert.notEqual(payload.readOnly, true);
        active.set(p.id, 'archive');
        return snapshot(p, 'archive');
      }
      case 'new_session': {
        const p = owner();
        active.set(p.id, 'new');
        return { cancelled: false, ...session(p, 'new') };
      }
      case 'send_prompt': {
        const p = native ? a : owner();
        if (!native) {
          const target = session(p, active.get(p.id)!);
          assert.equal(payload.sessionFile, target.sessionFile);
          assert.equal(payload.runtimeId, target.runtimeId);
        }
        turns.set(p.id, (turns.get(p.id) ?? 0) + 1);
        return { id: payload.id, accepted: true };
      }
      case 'list_workspace_dir': {
        const name = `only-${owner().id}.txt`;
        return [{ name, relativePath: name, isDir: false }];
      }
      case 'get_workspace_git_status': return { isRepo: false, modifiedFiles: [], addedFiles: [], untrackedFiles: [] };
      case 'list_project_worktrees': case 'list_github_clone_jobs': case 'get_enabled_models':
      case 'get_available_models': case 'get_available_thinking_levels': case 'get_builtin_oauth_providers': return [];
      case 'get_custom_providers': return { providers: {} };
      case 'get_model_thinking_levels': return {};
      case 'get_mcp_servers': return { servers: [] };
      case 'get_pi_resources': return { resources: [] };
      case 'get_sdd_profiles': return { profiles: [] };
      case 'get_engram_project': case 'get_engram_cloud_status': case 'get_session_stats': return null;
      // Recorded even if a regression sends a cancellation, so the assertions can detect it.
      case 'abort': case 'disconnect': return null;
      default: throw new Error(`Unexpected bridge command: ${cmd}`);
    }
  }
  async function reply(call: Call) {
    try { return { result: await invoke(call) }; }
    catch (error) {
      diagnostics.push(String(error));
      return { error: String(error) };
    }
  }

  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      diagnostics.push(`External request: ${url.origin}`);
      return route.abort();
    }
    if (url.pathname === '/api/ipc' && !native) return route.fulfill({ json: await reply(route.request().postDataJSON()) });
    if (url.pathname === '/api/auth/status' && !native) return route.fulfill({ json: { required: false, authenticated: true } });
    if (url.pathname === '/api/download/availability') return route.fulfill({ json: { available: false } });
    if (url.pathname === '/api/engram-daemon/sync/status') return route.fulfill({ json: {} });
    if (url.pathname.startsWith('/api/')) {
      diagnostics.push(`Unexpected API request: ${url.pathname}`);
      return route.abort();
    }
    return route.continue();
  });
  if (native) await page.exposeFunction('fixtureInvoke', (cmd: string, args: Call['args']) => reply({ cmd, args }));
  await context.addInitScript(({ registry, config, preferences, native }) => {
    localStorage.setItem('pi_viewer_projects', JSON.stringify(registry));
    localStorage.setItem('pi_viewer_connect_config', JSON.stringify(config));
    localStorage.setItem('pi_viewer_ui_preferences', JSON.stringify(preferences));
    localStorage.setItem('pi_viewer_no_auth_warning_acknowledged_v1', '1');

    if (native) {
      // Same callback protocol as the native browser harness, not a mock App or hook.
      const callbacks = new Map<number, (payload: unknown) => void>();
      let next = 0;
      Object.assign(window, {
        isTauri: true,
        __TAURI_INTERNALS__: {
          transformCallback(fn: (payload: unknown) => void) { callbacks.set(++next, fn); return next; },
          unregisterCallback(id: number) { callbacks.delete(id); },
          async invoke(cmd: string, args: { handler?: number } = {}) {
            if (cmd === 'plugin:event|listen') return args.handler;
            if (cmd === 'plugin:event|unlisten') return null;
            const { result, error } = await (window as any).fixtureInvoke(cmd, args);
            if (error) throw new Error(error);
            return result;
          },
        },
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      });
    }
  }, { registry, config, preferences, native });
  // Only the wire endpoint is synthetic. Run this script in the browser realm
  // so tsx's Node-side class name helper is not required there.
  if (!native) await context.addInitScript(`(() => {
    const streams = new Set();
    window.EventSource = class {
      constructor(url) {
        if (url !== '/api/events') throw new Error('Unexpected EventSource URL: ' + url);
        streams.add(this);
        queueMicrotask(() => { if (streams.has(this)) this.onopen?.(); });
      }
      close() { streams.delete(this); }
    };
    window.fixtureFrame = frame => {
      if (streams.size !== 1) throw new Error('Expected one live event stream, got ' + streams.size);
      for (const stream of streams) stream.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) }));
    };
  })()`);
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await main(page).getByText(history(a), { exact: true }).waitFor({ ...options, timeout: 15_000 });
  await sidebar(page).getByText(title(a), { exact: true }).waitFor();
  assert.deepEqual(diagnostics, []);

  async function emit(project: Project, payload: Record<string, unknown>) {
    const { cwd, sessionId, sessionFile, runtimeId } = session(project, active.get(project.id));
    const sequence = (sequences.get(runtimeId) ?? 0) + 1;
    sequences.set(runtimeId, sequence);
    if (payload.type === 'message_end') {
      const message = payload.message as ReturnType<typeof assistant>;
      completed.set(runtimeId, [...(completed.get(runtimeId) ?? []), message]);
    }
    await page.evaluate(frame => (window as any).fixtureFrame(frame), {
      event: 'pi://event', payload: { ...payload, sessionId }, runtime: { cwd, sessionFile, runtimeId, sequence },
    });
  }
  const sent = () => calls.filter(call => call.cmd === 'send_prompt').map(({ args }) => args.payload!);
  const cancelled = () => calls.filter(call => call.cmd === 'abort' || call.cmd === 'disconnect');
  return {
    page, calls, sent, cancelled, turns, emit,
    holdBList: () => { holdB = true; },
    releaseBList: () => { holdB = false; delayedB.resolve(); },
  };
}

const main = (page: Page) => page.locator('main.workspace-main');
const sidebar = (page: Page) => page.locator('.session-sidebar');
const dock = (page: Page, project: Project) => page.locator('.project-dock-container').getByRole('button', { name: project.customName, exact: true });
const pane = (page: Page, project: Project) => main(page).getByRole('region', { name: project.customName, exact: true });
const tools = (page: Page) => page.getByRole('button', { name: 'Tools', exact: true });
const toolsMenu = (page: Page) => page.getByRole('menu', { name: 'Tools', exact: true });
const splitItem = (page: Page) => toolsMenu(page).getByRole('menuitem', { name: 'Split chat', exact: true });
const standaloneSplit = (page: Page) => page.getByRole('button', { name: /^(?:Split chat|Close split chat)$/ });
const layoutRow = (page: Page) => page.locator('.web-chat-layout-bar:visible');
const closePane = (page: Page, project: Project) => pane(page, project).getByRole('button', { name: /^Close\b/i });
const closeDialog = (page: Page) => page.getByRole('alertdialog').or(page.getByRole('dialog'));
const prompt = (scope: ReturnType<typeof main>) => scope.locator('textarea[name="prompt"]');
const sessionRow = (page: Page, project: Project, name?: string) => sidebar(page).locator('.sidebar-item')
  .filter({ has: page.getByText(title(project, name), { exact: true }) });

async function openSplit(page: Page) {
  await tools(page).click();
  await toolsMenu(page).waitFor();
  assert.equal(await splitItem(page).count(), 1, 'Eligible web chat must expose Split chat in Tools');
  await splitItem(page).click();
}

async function requestPaneClose(page: Page, project: Project, keyboard = false) {
  const close = closePane(page, project);
  assert.equal(await close.count(), 1, `${project.customName} must have one accessible close button`);
  assert.match((await close.innerText()).trim(), /^[×✕✖Xx]?$/, 'Close is an icon, not a text button');
  assert.equal(await pane(page, project).locator(':scope > header').getByRole('button', { name: /^Close\b/i }).count(), 1,
    'Close uses the existing pane header, not a dedicated toolbar');
  if (keyboard) await close.press('Enter');
  else await close.click();
  const dialog = closeDialog(page);
  await dialog.waitFor();
  assert.equal(await prompt(main(page)).count(), 2, 'Requesting closure must not close either pane before confirmation');
  return dialog;
}

async function confirmPaneClose(page: Page, project: Project) {
  const dialog = await requestPaneClose(page, project);
  await dialog.getByRole('button', { name: /^(?:Close|Confirm)\b/i }).click();
  await dialog.waitFor({ state: 'hidden' });
}

async function assertSharedNavigation(page: Page, project: Project, other: Project) {
  await sessionRow(page, project).waitFor();
  assert.equal(await sidebar(page).count(), 1);
  assert.equal((await sidebar(page).locator('.sidebar-title').textContent())?.trim(), project.customName);
  assert.equal(await sessionRow(page, other).count(), 0);
  assert.equal(await dock(page, project).getAttribute('aria-current'), 'true');
  assert.notEqual(await dock(page, other).getAttribute('aria-current'), 'true');
}

const draft = (project: Project) => `Keep draft for ${project.customName}`;
async function preparePaneClose(page: Page) {
  await openSplit(page);
  for (const project of projects) {
    await pane(page, project).getByText(history(project), { exact: true }).waitFor();
    await prompt(pane(page, project)).fill(draft(project));
  }
  await prompt(pane(page, a)).click();
  await assertSharedNavigation(page, a, b);
}

const ipcCommand = (request: Request, command: string) =>
  request.url().endsWith('/api/ipc') && request.postDataJSON()?.cmd === command;

async function submit(page: Page, action: () => Promise<void>) {
  const [response] = await Promise.all([
    page.waitForResponse(response => ipcCommand(response.request(), 'send_prompt')),
    action(),
  ]);
  const { result } = await response.json();
  assert.deepEqual(result, { accepted: true, id: response.request().postDataJSON().args.payload.id });
}

test('S1.1: Tools opens two web panes and dismisses the menu without a standalone toggle or layout row', { timeout: 45_000 }, async t => {
  const { page } = await fixture(t);
  assert.equal(await prompt(main(page)).count(), 1);
  await tools(page).click();
  await toolsMenu(page).waitFor();
  assert.equal(await tools(page).getAttribute('aria-expanded'), 'true');
  assert.deepEqual({
    menuSplitActions: await splitItem(page).count(),
    standaloneSplitButtons: await standaloneSplit(page).count(),
    desktopLayoutRows: await layoutRow(page).count(),
  }, { menuSplitActions: 1, standaloneSplitButtons: 0, desktopLayoutRows: 0 });
  await splitItem(page).click();
  await toolsMenu(page).waitFor({ state: 'hidden' });
  assert.equal(await tools(page).getAttribute('aria-expanded'), 'false');
  for (const project of projects) {
    await pane(page, project).getByText(history(project), { exact: true }).waitFor();
  }
  assert.equal(await prompt(main(page)).count(), 2);
  assert.equal(await standaloneSplit(page).count(), 0);
  assert.equal(await layoutRow(page).count(), 0);
});

test('S1 preserve: Tools cannot split a web chat with no eligible alternative project', { timeout: 45_000 }, async t => {
  const { page } = await fixture(t, false, [a]);
  await tools(page).click();
  await toolsMenu(page).waitFor();
  assert.equal(await splitItem(page).count() === 0 || await splitItem(page).isDisabled(), true);
  assert.equal(await prompt(main(page)).count(), 1);
});

for (const dismiss of ['Cancel', 'Escape'] as const) {
  test(`S2.1: ${dismiss} after either pane X preserves both drafts, active project and Pi`, { timeout: 45_000 }, async t => {
    const { page, cancelled } = await fixture(t);
    await preparePaneClose(page);
    for (const project of projects) {
      const keyboard = dismiss === 'Escape';
      const zenExit = page.getByRole('button', { name: /^Exit Zen Focus Mode/ });
      if (keyboard) {
        await page.keyboard.press('Alt+z');
        await zenExit.waitFor();
      }
      const dialog = await requestPaneClose(page, project, keyboard);
      const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
      assert.deepEqual(cancelled(), []);
      assert.equal(await cancel.evaluate(button => button.matches(':focus')), true);
      if (keyboard) {
        await page.keyboard.press('Shift+Tab');
        const confirm = dialog.getByRole('button', { name: /^(?:Close|Confirm)\b/i });
        assert.equal(await confirm.evaluate(button => button.matches(':focus')), true);
        await page.keyboard.press('Alt+z');
        await page.keyboard.press('Escape');
      } else {
        await cancel.click();
      }
      await dialog.waitFor({ state: 'hidden' });
      const expectedFocus = keyboard ? closePane(page, project) : prompt(pane(page, a));
      assert.equal(await expectedFocus.evaluate(element => element.matches(':focus')), true);
      if (keyboard) {
        assert.equal(await zenExit.isVisible(), true, 'Modal keys must not exit Zen');
        await page.keyboard.press('Alt+z');
        await zenExit.waitFor({ state: 'hidden' });
      }
      assert.equal(await prompt(main(page)).count(), 2);
      for (const visible of projects) {
        assert.equal(await pane(page, visible).getByText(history(visible), { exact: true }).isVisible(), true);
        assert.equal(await prompt(pane(page, visible)).inputValue(), draft(visible));
      }
      await assertSharedNavigation(page, a, b);
      assert.deepEqual(cancelled(), []);
    }
  });
}

for (const closing of ['inactive', 'focused'] as const) {
  test(`S2.2: confirming the ${closing} pane X keeps the survivor's draft, sidebar and Pi`, { timeout: 45_000 }, async t => {
    const { page, cancelled } = await fixture(t);
    await preparePaneClose(page);
    const [target, survivor] = closing === 'focused' ? [a, b] : [b, a];
    await confirmPaneClose(page, target);
    await main(page).getByText(history(survivor), { exact: true }).waitFor();
    assert.equal(await prompt(main(page)).count(), 1);
    assert.equal(await pane(page, target).count(), 0);
    assert.equal(await pane(page, survivor).count(), 0, 'The survivor returns to the single-view composer');
    assert.equal(await main(page).getByText(history(target), { exact: true }).count(), 0);
    assert.equal(await prompt(main(page)).inputValue(), draft(survivor));
    await assertSharedNavigation(page, survivor, target);
    assert.deepEqual(cancelled(), []);
  });
}

test('S5.1: each pane sends to its own live transcript; closing a pane leaves hidden work running', { timeout: 45_000 }, async t => {
  const { page, sent, cancelled, turns, emit } = await fixture(t);
  await openSplit(page);
  await dock(page, b).click();
  const left = pane(page, a);
  const right = pane(page, b);
  await left.getByText(history(a), { exact: true }).waitFor();
  await right.getByText(history(b), { exact: true }).waitFor();
  assert.equal(await main(page).count(), 1);
  assert.equal(await page.locator('.project-dock-container').count(), 1);
  assert.equal(await prompt(main(page)).count(), 2);
  assert.equal(await left.getByText(history(b), { exact: true }).count(), 0);
  assert.equal(await right.getByText(history(a), { exact: true }).count(), 0);

  await prompt(left).fill('Send from A');
  await prompt(right).fill('Send from B');
  await submit(page, () => prompt(left).press('Enter'));
  assert.equal(await prompt(left).inputValue(), '');
  assert.equal(await prompt(right).inputValue(), 'Send from B');
  await emit(a, { type: 'message_start', message: assistant('reply-A', '') });
  await emit(a, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'A is still streaming' } });
  await left.getByText('A is still streaming', { exact: true }).waitFor();
  await left.getByRole('button', { name: 'Stop', exact: true }).waitFor();
  assert.equal(await right.getByText('A is still streaming', { exact: true }).count(), 0);
  await submit(page, () => right.getByRole('button', { name: 'Send', exact: true }).click());
  assert.equal(await prompt(right).inputValue(), '');
  assert.equal(await left.getByText('Send from B', { exact: true }).count(), 0);
  assert.equal(await right.getByText('Send from A', { exact: true }).count(), 0);
  assert.deepEqual(sent().map(({ id, ...payload }) => {
    assert.ok(typeof id === 'string' && id.length > 0);
    return payload;
  }), projects.map(project => {
    const { cwd, sessionFile, runtimeId } = session(project);
    return { cwd, sessionFile, runtimeId, message: `Send from ${project.id}` };
  }));
  await emit(b, { type: 'message_start', message: assistant('reply-B', '') });
  await emit(b, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'B reply' } });
  await right.getByText('B reply', { exact: true }).waitFor();
  assert.equal(await left.getByText('B reply', { exact: true }).count(), 0);
  assert.equal(await left.getByRole('button', { name: 'Stop', exact: true }).isVisible(), true);
  await emit(b, { type: 'message_end', message: assistant('reply-B', 'B reply') });
  await emit(b, { type: 'agent_settled' });
  await right.getByRole('button', { name: 'Stop', exact: true }).waitFor({ state: 'hidden' });

  await prompt(right).click();
  await confirmPaneClose(page, a);
  await main(page).getByText('B reply', { exact: true }).waitFor();
  assert.equal(await prompt(main(page)).count(), 1);
  assert.equal(await main(page).getByText('A is still streaming', { exact: true }).count(), 0);
  assert.deepEqual(cancelled(), []);
  await emit(a, { type: 'message_end', message: assistant('reply-A', 'A completed while hidden') });
  await emit(a, { type: 'agent_settled' });
  const notification = page.getByRole('status').filter({ hasText: 'Task completed' });
  await notification.getByRole('button', { name: 'Close notification', exact: true }).click();
  await openSplit(page);
  await dock(page, a).click();
  await pane(page, a).getByText('A completed while hidden', { exact: true }).waitFor();
  assert.equal(await pane(page, b).getByText('A completed while hidden', { exact: true }).count(), 0);
  assert.deepEqual([...turns], [['A', 1], ['B', 1]]);
  assert.deepEqual(cancelled(), []);
});

test('S4.2: one sidebar follows pane focus, ignores a delayed other-project list, and targets session actions', { timeout: 45_000 }, async t => {
  const { page, calls, holdBList, releaseBList } = await fixture(t);
  const left = pane(page, a);
  const right = pane(page, b);
  holdBList();
  const listB = (request: Request) => ipcCommand(request, 'list_sessions') &&
    request.postDataJSON().args.payload.workingDirectory === b.path;
  const [bRequest] = await Promise.all([
    page.waitForRequest(listB),
    (async () => { await openSplit(page); await dock(page, b).click(); })(),
  ]);
  await right.getByText(history(b), { exact: true }).waitFor();
  const connected = () => calls.filter(call => call.cmd === 'connect');
  const connectionsBeforeFocus = connected();
  await prompt(left).click();
  await sessionRow(page, a).waitFor();
  assert.equal(await sidebar(page).count(), 1);
  assert.equal(await sidebar(page).locator('.sidebar-title').innerText(), a.customName);
  assert.equal(await dock(page, a).getAttribute('aria-current'), 'true');
  const response = bRequest.response();
  releaseBList();
  const lateResponse = await response;
  assert.equal(lateResponse?.ok(), true);
  assert.deepEqual(await lateResponse?.json(), { result: ['initial', 'archive'].map(name => summary(b, name, 'initial')) });
  assert.equal(await sessionRow(page, a).isVisible(), true);
  assert.equal(await sessionRow(page, b).count(), 0);

  // Focus another pane and back after the late response. Both projections must
  // show just their own list, and the same shared Files tab must follow focus.
  const showFiles = () => sidebar(page).getByRole('tab', { name: /^Files\b/ }).click();
  await showFiles();
  await sidebar(page).getByText('only-A.txt', { exact: true }).waitFor();
  assert.equal(await sidebar(page).getByText('only-B.txt', { exact: true }).count(), 0);
  await prompt(right).click();
  await sidebar(page).getByText('only-B.txt', { exact: true }).waitFor();
  assert.equal(await sidebar(page).getByText('only-A.txt', { exact: true }).count(), 0);
  assert.equal(await dock(page, b).getAttribute('aria-current'), 'true');
  await sidebar(page).getByRole('tab', { name: /^Sessions\b/ }).click();
  await sessionRow(page, b).waitFor();
  assert.equal(await sessionRow(page, a).count(), 0);
  assert.deepEqual(connected(), connectionsBeforeFocus, 'Focusing panes must not reconnect either project');

  await sessionRow(page, b, 'archive').click();
  await right.getByText(history(b, 'archive'), { exact: true }).waitFor();
  assert.equal(await left.getByText(history(a), { exact: true }).isVisible(), true);
  assert.equal(await left.getByText(history(b, 'archive'), { exact: true }).count(), 0);
  await prompt(left).click();
  await sessionRow(page, a).waitFor();
  assert.equal(await sessionRow(page, b).count(), 0);
  assert.equal(await sidebar(page).count(), 1);
  await sidebar(page).getByRole('button', { name: 'New Session', exact: true }).click();
  await sessionRow(page, a, 'new').waitFor();
  assert.equal(await sessionRow(page, a, 'new').getAttribute('aria-current'), 'true');
  assert.equal(await left.getByText(history(a), { exact: true }).count(), 0);
  assert.equal(await right.getByText(history(b, 'archive'), { exact: true }).isVisible(), true);
  assert.deepEqual(calls.filter(call => ['switch_session', 'new_session'].includes(call.cmd)), [
    { cmd: 'switch_session', args: { payload: { workingDirectory: b.path, sessionPath: session(b, 'archive').sessionFile } } },
    { cmd: 'new_session', args: { payload: { workingDirectory: a.path } } },
  ]);
});

test('S2.2 / S4.1 / S5.1: narrow keyboard switching preserves drafts and a third project replaces the focused slot', { timeout: 45_000 }, async t => {
  const { page, calls, emit, cancelled } = await fixture(t, false, [a, b, c]);
  await openSplit(page);
  await pane(page, b).getByText(history(b), { exact: true }).waitFor();
  await prompt(pane(page, a)).fill('Draft for A');
  // The keyboard switcher must remain available on narrow screens; it need not occupy a desktop row.
  await page.setViewportSize({ width: 390, height: 800 });
  await pane(page, b).waitFor({ state: 'hidden' });
  const switcher = page.getByRole('group', { name: 'Chat panes', exact: true });
  await switcher.getByRole('button', { name: b.customName, exact: true }).press('Enter');
  await pane(page, b).getByText(history(b), { exact: true }).waitFor();
  await pane(page, a).waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  assert.equal(await dock(page, b).getAttribute('aria-current'), 'true');
  await prompt(pane(page, b)).fill('B begins work');
  await submit(page, () => prompt(pane(page, b)).press('Enter'));
  await dock(page, c).click();
  await pane(page, c).getByText(history(c), { exact: true }).waitFor();
  assert.equal(await pane(page, b).count(), 0);
  assert.equal(await prompt(pane(page, a)).inputValue(), 'Draft for A');
  assert.equal(await sidebar(page).count(), 1);
  await emit(b, { type: 'message_start', message: assistant('hidden-B', '') });
  await emit(b, { type: 'message_end', message: assistant('hidden-B', 'B finished while replaced') });
  await emit(b, { type: 'agent_settled' });
  assert.deepEqual(cancelled(), []);

  await prompt(pane(page, c)).fill('Draft for C');
  await page.setViewportSize({ width: 390, height: 800 });
  await pane(page, a).waitFor({ state: 'hidden' });
  assert.equal(await main(page).locator('textarea[name="prompt"]:visible').count(), 1);
  await switcher.getByRole('button', { name: a.customName, exact: true }).press('Enter');
  await pane(page, a).waitFor();
  assert.equal(await prompt(pane(page, a)).inputValue(), 'Draft for A');
  await pane(page, c).waitFor({ state: 'hidden' });
  await switcher.getByRole('button', { name: c.customName, exact: true }).press('Enter');
  assert.equal(await prompt(pane(page, c)).inputValue(), 'Draft for C');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await dock(page, b).click();
  await pane(page, b).getByText('B finished while replaced', { exact: true }).waitFor();
  assert.deepEqual(calls.filter(call => call.cmd === 'connect').map(call => call.args.payload?.workingDirectory), [a.path, b.path, c.path]);
});

// Mount the production approval bar with the same owner-scoped queues as the
// shell. This reproduces the keyboard conflict before split is exposed by App.
async function approvalBars(t: TestContext, inPane: boolean) {
  const { outputFiles: [{ text: script }] } = await build({
    stdin: { resolveDir: root, loader: 'tsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { ExtensionUiPromptBar } from './src/features/chat/components/ExtensionUiPromptBar';
      import { ScopedExtensionUiDialogs } from './src/features/chat/hooks/useExtensionUiDialog';
      const router = new ScopedExtensionUiDialogs();
      const adapter = router.asAdapter();
      const projects = ${inPane ? "['A', 'B']" : "['A']"};
      const answers = {};
      function Fixture() {
        const [, refresh] = React.useReducer(revision => revision + 1, 0);
        React.useEffect(() => router.subscribe(refresh), []);
        return <main>
          {projects.map(id => {
            const owner = { cwd: '/fixture/' + id, sessionId: id, sessionFile: '/fixture/' + id + '.jsonl', runtimeId: id };
            const queue = router.forOwner(owner);
            const dialog = queue.getActiveDialog();
            return <section key={id} aria-label={'Approval pane ' + id}>
              <button type="button" onClick={() => {
                void adapter.confirm({ ...owner, id: 'shared-approval-id', type: 'extension_ui_request', method: 'confirm', title: 'Approve ' + id })
                  .then(answer => { answers[id] = answer; refresh(); });
              }}>{'Open ' + id}</button>
              {dialog && <ExtensionUiPromptBar dialog={dialog} ${inPane ? 'keyboardScope="pane"' : ''}
                onSelect={(key, choice) => queue.resolveByItemKey(key, choice)}
                onMultiSelectSubmit={(key, choices) => queue.submitMultiSelect(key, choices)}
                onInput={(key, value) => queue.resolveByItemKey(key, value)}
                onConfirm={(key, value) => queue.resolveByItemKey(key, value)}
                onCancel={key => queue.cancelByItemKey(key)} />}
            </section>;
          })}
          <form onSubmit={event => { event.preventDefault(); answers.prompt = event.currentTarget.elements.namedItem('prompt').value; refresh(); }}>
            <input name="prompt" aria-label="Other composer" />
          </form>
          <output aria-label="Fixture results">{JSON.stringify(answers)}</output>
        </main>;
      }
      createRoot(document.getElementById('root')).render(<Fixture />);
    ` },
    tsconfig: path.join(root, 'tsconfig.app.json'), write: false, bundle: true,
  });

  const page = await browser.newPage();
  page.setDefaultTimeout(options.timeout);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: script });
  const results = page.getByLabel('Fixture results');
  await results.waitFor();
  assert.equal(await results.textContent(), '{}');
  return {
    page, results,
    approval: (id: string) => page.getByRole('region', { name: `Extension prompt: Approve ${id}`, exact: true }),
    open: (id: string) => page.getByRole('button', { name: `Open ${id}`, exact: true }).click(),
  };
}

test('S5.1 approval keys do not intercept Enter in another composer', { timeout: 30_000 }, async t => {
  const { page, approval, open, results } = await approvalBars(t, true);
  const other = page.getByRole('textbox', { name: 'Other composer' });
  const submit = async (value: string) => { await other.fill(value); await other.press('Enter'); };
  await submit('Initial submission');
  assert.deepEqual(JSON.parse((await results.textContent())!), { prompt: 'Initial submission' });
  await open('A');
  await approval('A').waitFor();
  await submit('Submit while A waits');
  assert.deepEqual({ result: JSON.parse((await results.textContent())!), pendingA: await approval('A').isVisible() }, {
    result: { prompt: 'Submit while A waits' }, pendingA: true,
  });
});

test('S5.1 approval keys answer only their focused approval even with matching request IDs', { timeout: 30_000 }, async t => {
  const { approval, open, results } = await approvalBars(t, true);
  for (const id of ['A', 'B']) {
    await open(id);
    await approval(id).waitFor();
  }
  // B was opened second. Its Escape must not be claimed by the older A bar.
  await approval('B').press('Escape');
  assert.deepEqual({
    result: JSON.parse((await results.textContent())!),
    pending: [await approval('A').isVisible(), await approval('B').isVisible()],
  }, { result: { B: null }, pending: [true, false] });
  await approval('A').press('y');
  await approval('A').waitFor({ state: 'hidden' });
  assert.deepEqual(JSON.parse((await results.textContent())!), { A: true, B: null });
});

test('S5 preserve: the single-view approval bar still handles its existing keyboard confirmation', { timeout: 30_000 }, async t => {
  const { page, approval, open, results } = await approvalBars(t, false);
  await open('A');
  await approval('A').waitFor();
  await page.getByRole('textbox', { name: 'Other composer' }).press('y');
  await approval('A').waitFor({ state: 'hidden' });
  assert.deepEqual(JSON.parse((await results.textContent())!), { A: true });
});

for (const native of [false, true]) {
  test(`S5 preserve: ${native ? 'native' : 'standalone web'} single view still submits from its one composer`, { timeout: 45_000 }, async t => {
    const { page, sent, cancelled, emit } = await fixture(t, native);
    assert.equal(await main(page).count(), 1);
    assert.equal(await sidebar(page).count(), 1);
    assert.equal(await prompt(main(page)).count(), 1);
    assert.equal(await page.getByRole('button', { name: 'Close split chat', exact: true }).count(), 0);
    if (native) {
      assert.equal(await standaloneSplit(page).count(), 0);
      assert.equal(await layoutRow(page).count(), 0);
      await tools(page).click();
      await toolsMenu(page).waitFor();
      assert.equal(await splitItem(page).count(), 0);
      await page.keyboard.press('Escape');
      await toolsMenu(page).waitFor({ state: 'hidden' });
    }
    await prompt(main(page)).fill('Single-view prompt');
    await main(page).getByRole('button', { name: 'Send', exact: true }).click();
    await main(page).getByText('Single-view prompt', { exact: true }).waitFor();
    const stop = main(page).getByRole('button', { name: 'Stop', exact: true });
    await stop.waitFor();
    assert.equal(await prompt(main(page)).inputValue(), '');
    assert.equal(sent().length, 1);
    const { id, ...payload } = sent()[0];
    assert.ok(typeof id === 'string' && id.length > 0);
    const { cwd, sessionFile, runtimeId } = session(a);
    assert.deepEqual(payload, native ? { message: 'Single-view prompt' } : { message: 'Single-view prompt', cwd, sessionFile, runtimeId });
    if (!native) {
      await emit(a, { type: 'message_start', message: assistant('single-reply', '') });
      await emit(a, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Single-view streaming reply' } });
      await main(page).getByText('Single-view streaming reply', { exact: true }).waitFor();
      await emit(a, { type: 'message_end', message: assistant('single-reply', 'Single-view completed reply') });
      await emit(a, { type: 'agent_settled' });
      await main(page).getByText('Single-view completed reply', { exact: true }).waitFor();
      await stop.waitFor({ state: 'hidden' });
    }
    assert.deepEqual(cancelled(), []);
  });
}
