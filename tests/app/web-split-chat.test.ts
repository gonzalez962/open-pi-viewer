import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test, type TestContext } from 'node:test';
import react from '@vitejs/plugin-react';
import { chromium, type Browser, type Locator, type Page, type Request } from 'playwright';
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
  // Chromium's in-memory test device, never the host microphone or a recorded file.
  browser = await chromium.launch({ headless: true, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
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

const baseModel = { id: 'base', name: 'Fixture base', provider: 'fixture', reasoning: true, input_modalities: ['text', 'image'], contextWindow: 200_000 };
const profileModel = { ...baseModel, id: 'profile', name: 'Fixture profile' };
const profileName = (p: Project) => `Profile ${p.id}`;
const mcpName = (p: Project) => `fixture-mcp-${p.id}`;
const extensionName = (p: Project) => `fixture-extension-${p.id}`;
const extensionSource = (p: Project) => `${p.path}/fixture-extension.ts`;
const engramName = (p: Project) => `fixture-engram-${p.id}`;
const usedTokens = (p: Project) => p === a ? '14.2k' : '28.4k';

type Call = { cmd: string; args: { payload?: Record<string, unknown>; [key: string]: unknown } };
function gate() {
  let resolve!: () => void;
  const wait = new Promise<void>(done => { resolve = done; });
  return { wait, resolve };
}

async function fixture(t: TestContext, native = false, savedProjects = projects, features: { projectControls?: boolean; speech?: boolean } = {}) {
  const registry = { projects: savedProjects, activeProjectId: a.id };
  const fixturePreferences = { ...preferences, speech: { ...preferences.speech, sttEnabled: features.speech === true } };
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
  let heldConnect: { project: Project; name: string; reply: ReturnType<typeof gate> } | undefined;
  let holdB = false;
  let pendingProfile: ReturnType<typeof gate> | undefined;
  let pendingSpeech: ReturnType<typeof gate> | undefined;
  let recordings = 0;
  const selectedProfiles = new Set<string>();
  const catalogProfiles: Array<{ name: string; scope: 'global'; agent_count: number; is_active: boolean }> = [];
  const disabledResources = new Map<string, Set<string>>();
  const enrolledProjects = new Set<string>();
  let storage = { version: 1, projects: registry, connectConfig: config, uiPreferences: fixturePreferences };
  t.after(async () => {
    delayedB.resolve();
    heldConnect?.reply.resolve();
    pendingProfile?.resolve();
    pendingSpeech?.resolve();
    await context.close();
    assert.deepEqual(diagnostics, [], 'No browser errors, unexpected IPC, or external requests');
  });
  page.on('pageerror', error => diagnostics.push(error.message));

  async function invoke({ cmd, args }: Call) {
    calls.push({ cmd, args });
    const payload = args.payload ?? {};
    const cwd = payload.workingDirectory ?? payload.cwd ?? args.cwd;
    const project = savedProjects.find(item => item.path === cwd);
    function owner() {
      assert.ok(project, `${cmd} must identify a fixture project: ${JSON.stringify(payload)}`);
      return project;
    }
    function assertTurnTarget(p: Project) {
      const target = session(p, active.get(p.id)!);
      assert.equal(args.sessionFile, target.sessionFile);
      assert.equal(args.runtimeId, target.runtimeId);
    }
    switch (cmd) {
      case 'get_viewer_storage': return storage;
      case 'save_viewer_storage': storage = { ...storage, ...payload }; return storage;
      case 'update_viewer_storage_key': storage = { ...storage, [String(payload.key)]: payload.value }; return storage;
      case 'connect': {
        const p = owner();
        const held = heldConnect;
        if (held?.project === p) {
          await held.reply.wait;
          active.set(p.id, held.name);
          heldConnect = undefined;
        }
        const state = snapshot(p, active.get(p.id)!);
        const messages = [...state.messages, ...(completed.get(state.runtimeId) ?? [])];
        return { ...state, model: features.projectControls ? baseModel : state.model,
          gentleMode: features.projectControls && p === a ? 'yolo' : null,
          sequence: sequences.get(state.runtimeId) ?? 0, messageCount: messages.length, messages };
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
      case 'get_builtin_oauth_providers': return [];
      case 'get_available_models': return features.projectControls ? [baseModel, profileModel] : [];
      case 'get_available_thinking_levels': return features.projectControls ? ['off', 'low', 'medium', 'high'] : [];
      case 'set_thinking_level':
        assert.ok(features.projectControls);
        if (!native) assertTurnTarget(owner());
        return null;
      case 'set_model':
        assert.ok(features.projectControls);
        if (!native) assertTurnTarget(owner());
        assert.equal(args.provider, profileModel.provider);
        assert.equal(args.modelId, profileModel.id);
        return profileModel;
      case 'get_custom_providers': return { providers: {} };
      case 'get_model_thinking_levels': return {};
      case 'get_mcp_servers': {
        if (!features.projectControls || !project) return { servers: [] };
        const name = mcpName(project);
        const disabled = disabledResources.get(project.id)?.has(name) ?? false;
        return { servers: [{ name, disabled, enabled: !disabled, scope: 'project', serverType: 'stdio', args: [], envKeys: [] }] };
      }
      case 'get_pi_resources': {
        if (!features.projectControls || !project) return { resources: [] };
        const source = extensionSource(project);
        return { resources: [{ id: extensionName(project), name: extensionName(project), kind: 'extension', source,
          scope: 'project', enabled: !disabledResources.get(project.id)?.has(source) }] };
      }
      case 'set_resource_activation': {
        assert.ok(features.projectControls);
        const p = owner();
        assert.ok(payload.kind === 'mcp' || payload.kind === 'extension');
        const identity = payload.kind === 'mcp' ? mcpName(p) : extensionSource(p);
        assert.equal(payload.identity, identity);
        assert.equal(typeof payload.enabled, 'boolean');
        const disabled = disabledResources.get(p.id) ?? new Set<string>();
        if (payload.enabled) disabled.delete(identity);
        else disabled.add(identity);
        disabledResources.set(p.id, disabled);
        return { success: true };
      }
      case 'get_sdd_profiles': {
        if (!features.projectControls || !project) return { profiles: [] };
        const selected = selectedProfiles.has(project.id);
        const name = profileName(project);
        return { profiles: [{ name, scope: 'project', agent_count: 0, is_active: selected,
          default_model: `${profileModel.provider}/${profileModel.id}` }, ...catalogProfiles],
          projectActiveProfile: selected ? name : null, effectiveActiveProfile: selected ? name : null,
          effectiveScope: selected ? 'project' : null };
      }
      case 'set_active_sdd_profile': {
        assert.ok(features.projectControls);
        const p = owner();
        assert.equal(args.scope, 'project');
        assert.ok(args.name === null || args.name === profileName(p));
        if (args.name === null) selectedProfiles.delete(p.id);
        else {
          await pendingProfile?.wait;
          selectedProfiles.add(p.id);
        }
        return { success: true, message: 'Fixture profile selection updated' };
      }
      case 'save_sdd_profile': {
        assert.ok(features.projectControls);
        owner();
        assert.equal(args.scope, 'global');
        const profile = args.profile as { name: string; model_profiles: object };
        assert.equal(typeof profile.name, 'string');
        assert.deepEqual(profile.model_profiles, {});
        catalogProfiles.push({ name: profile.name, scope: 'global', agent_count: 0, is_active: false });
        return { success: true, profile, message: 'Fixture profile saved' };
      }
      case 'get_engram_project': return features.projectControls && project ? engramName(project) : null;
      case 'get_engram_cloud_status': {
        if (!features.projectControls || !project) return null;
        assert.equal(args.project, engramName(project));
        return { configured: true, enrolled: enrolledProjects.has(project.id), daemonRunning: false };
      }
      case 'enroll_engram_project': {
        assert.ok(features.projectControls);
        const p = owner();
        assert.equal(args.project, engramName(p));
        enrolledProjects.add(p.id);
        return true;
      }
      case 'get_session_stats': {
        if (!features.projectControls) return null;
        const p = native ? a : owner();
        const total = p === a ? 14_200 : 28_400;
        return { sessionId: session(p, active.get(p.id)).sessionId, tokens: { total }, contextUsage: { tokens: total, contextWindow: 200_000 } };
      }
      case 'transcribe_speech_stt': {
        assert.ok(features.speech);
        assert.ok(typeof payload.audioBase64 === 'string' && Buffer.from(payload.audioBase64, 'base64').length > 0);
        const text = `Fixture transcription ${++recordings}`;
        await pendingSpeech?.wait;
        return { text };
      }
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
  }, { registry, config, preferences: fixturePreferences, native });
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
  // The first navigation also waits for Vite's cold module transforms; keep the UI action timeout at 5s.
  await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 15_000 });
  await main(page).getByText(history(a), { exact: true }).waitFor({ ...options, timeout: 15_000 });
  await sidebar(page).getByText(title(a), { exact: true }).waitFor();
  assert.deepEqual(diagnostics, []);

  async function emit(project: Project, payload: Record<string, unknown>, event = 'pi://event') {
    const { cwd, sessionId, sessionFile, runtimeId } = session(project, active.get(project.id));
    const sequence = (sequences.get(runtimeId) ?? 0) + 1;
    sequences.set(runtimeId, sequence);
    if (payload.type === 'message_end') {
      const message = payload.message as ReturnType<typeof assistant>;
      completed.set(runtimeId, [...(completed.get(runtimeId) ?? []), message]);
    }
    await page.evaluate(frame => (window as any).fixtureFrame(frame), {
      event, payload: { ...payload, sessionId }, runtime: { cwd, sessionFile, runtimeId, sequence },
    });
  }
  const sent = () => calls.filter(call => call.cmd === 'send_prompt').map(({ args }) => args.payload!);
  const cancelled = () => calls.filter(call => call.cmd === 'abort' || call.cmd === 'disconnect');
  return {
    page, calls, sent, cancelled, turns, emit,
    holdConnect: (project: Project, name: string) => {
      const reply = gate();
      heldConnect = { project, name, reply };
      return reply.resolve;
    },
    holdBList: () => { holdB = true; },
    releaseBList: () => { holdB = false; delayedB.resolve(); },
    holdProfile: () => { pendingProfile = gate(); },
    releaseProfile: () => pendingProfile?.resolve(),
    holdSpeech: () => { pendingSpeech = gate(); },
    releaseSpeech: () => pendingSpeech?.resolve(),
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

test('Merge S1.1: a deferred single-web reconnect never sends the draft to another session', { timeout: 45_000 }, async t => {
  const { page, sent, emit, holdConnect } = await fixture(t, false, projects, { projectControls: true });
  const scope = main(page);
  const composer = prompt(scope);
  const message = draft(a);
  const attachment = 'reconnect-draft.txt';
  const attached = scope.getByText(attachment, { exact: true });
  const offline = () => scope.getByText('Offline: sending a prompt reconnects first', { exact: true }).waitFor();
  await composer.fill(message);
  await scope.locator('input[type=file]').setInputFiles({ name: attachment, mimeType: 'text/plain', buffer: Buffer.from('fixture') });
  await attached.waitFor();
  await emit(a, { state: 'disconnected' }, 'pi://status-change');
  await offline();

  const recoverArchive = holdConnect(a, 'archive');
  const [reconnect] = await Promise.all([
    page.waitForRequest(req => ipcCommand(req, 'connect')),
    composer.press('Enter'),
  ]);
  assert.equal(await composer.inputValue(), message);
  assert.equal(await attached.isVisible(), true);
  assert.deepEqual(sent(), []);
  recoverArchive();
  assert.equal((await reconnect.response())?.ok(), true);
  await scope.getByText(history(a, 'archive'), { exact: true }).waitFor();
  const archive = {
    optimisticMessages: await scope.getByText(message, { exact: true }).count(),
    draft: await composer.inputValue(), attachment: await attached.count(),
  };

  // The ordinary Retry button can still hydrate a different saved session.
  await emit(a, { state: 'disconnected' }, 'pi://status-change');
  await offline();
  const recoverOriginal = holdConnect(a, 'initial');
  const [retry] = await Promise.all([
    page.waitForRequest(req => ipcCommand(req, 'connect')),
    page.getByRole('button', { name: 'Retry', exact: true }).click(),
  ]);
  recoverOriginal();
  assert.equal((await retry.response())?.ok(), true);
  await scope.getByText(history(a), { exact: true }).waitFor();
  assert.deepEqual({ sent: sent().map(item => item.message), archive,
    original: { draft: await composer.inputValue(), attachment: await attached.count() },
  }, { sent: [], archive: { optimisticMessages: 0, draft: '', attachment: 0 },
    original: { draft: message, attachment: 1 },
  });
});

const toolbar = (scope: Locator) => scope.getByRole('toolbar', { name: 'Prompt controls and session context', exact: true });
const button = (scope: Locator, name: string | RegExp) => scope.getByRole('button', { name, exact: typeof name === 'string' });
const profileButton = (scope: Locator, active = 'Global model') => button(toolbar(scope), active);
const mcpButton = (scope: Locator, active = 1) => button(toolbar(scope), `MCP ${active}/1`);
const piButton = (scope: Locator) => button(toolbar(scope), 'Extensions & packages');
const engramButton = (scope: Locator, p: Project) => button(toolbar(scope), `Engram: ${engramName(p)}`);
const contextButton = (scope: Locator, p: Project) => button(toolbar(scope), new RegExp(`^${usedTokens(p)}\\s*/\\s*200k$`, 'i'));
const mic = (scope: Locator) => scope.getByRole('button').and(scope.locator('.prompt-mic-btn'));

async function expandPaneOptions(page: Page) {
  for (const p of projects) await button(toolbar(pane(page, p)), 'More').click();
}

async function splitReady(page: Page) {
  await openSplit(page);
  for (const p of projects) {
    await pane(page, p).getByText(history(p), { exact: true }).waitFor();
    await toolbar(pane(page, p)).waitFor();
  }
}

async function projectControlInventory(scope: Locator, p: Project) {
  const controls = {
    profile: profileButton(scope), MCP: mcpButton(scope), resources: piButton(scope), Engram: engramButton(scope, p),
  };
  const found = await Promise.all(Object.entries(controls).map(async ([name, locator]) => {
    try { await locator.first().waitFor(); } catch (error) {
      if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error;
    }
    return [name, await locator.count()];
  }));
  assert.deepEqual(Object.fromEntries(found), { profile: 1, MCP: 1, resources: 1, Engram: 1 }, `${p.customName}: accessible project toolbar options`);
}

async function openPopup(page: Page, trigger: Locator, popup: Locator, keyboard = false) {
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  if (keyboard) {
    await trigger.focus();
    assert.equal(await trigger.evaluate(element => document.activeElement === element), true);
    await page.keyboard.press('Enter');
  } else await trigger.click();
  await popup.waitFor();
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
}

async function profileActions(page: Page, scope: Locator, p: Project, focusOther?: () => Promise<void>, releaseProfile?: () => void) {
  const profiles = page.getByRole('listbox', { name: 'Profiles', exact: true });
  await openPopup(page, profileButton(scope), profiles);
  const create = button(profiles, '+ Create profile');
  await create.click();
  const modal = page.getByRole('dialog', { name: 'Crear Nuevo Perfil de Modelos', exact: true });
  await modal.waitFor();
  await button(modal, 'Cerrar modal').click();
  await modal.waitFor({ state: 'hidden' });
  await openPopup(page, profileButton(scope), profiles);
  const [request] = await Promise.all([
    page.waitForRequest(req => ipcCommand(req, 'set_active_sdd_profile')),
    profiles.getByRole('option', { name: profileName(p), exact: true }).click(),
  ]);
  assert.deepEqual(request.postDataJSON().args, { cwd: p.path, scope: 'project', name: profileName(p) });
  await focusOther?.();
  releaseProfile?.();
  assert.equal((await request.response())?.ok(), true);
  await profileButton(scope, profileName(p)).waitFor();
  await button(toolbar(scope), profileModel.name).waitFor();
  await openPopup(page, profileButton(scope, profileName(p)), profiles);
  assert.equal(await profiles.getByRole('option', { name: profileName(p), exact: true }).getAttribute('aria-selected'), 'true');
  const [cleared] = await Promise.all([
    page.waitForResponse(response => ipcCommand(response.request(), 'set_active_sdd_profile')),
    profiles.getByRole('option', { name: 'Default global model', exact: true }).click(),
  ]);
  assert.deepEqual(cleared.request().postDataJSON().args, { cwd: p.path, scope: 'project', name: null });
  await profileButton(scope).waitFor();
}

test('S3.1: creating a profile in the second pane submits once with its originating project and refreshes the shared catalog', { timeout: 45_000 }, async t => {
  const { page, calls } = await fixture(t, false, projects, { projectControls: true });
  await splitReady(page);
  await expandPaneOptions(page);
  const profiles = page.getByRole('listbox', { name: 'Profiles', exact: true });
  await openPopup(page, profileButton(pane(page, b)), profiles);
  await button(profiles, '+ Create profile').click();
  const modal = page.getByRole('dialog', { name: 'Crear Nuevo Perfil de Modelos', exact: true });
  await modal.getByRole('textbox', { name: /Nombre del perfil/ }).fill('Created in Workspace B');
  const [saved] = await Promise.all([
    page.waitForResponse(response => ipcCommand(response.request(), 'save_sdd_profile')),
    button(modal, 'Crear Perfil').click(),
  ]);
  assert.equal(saved.ok(), true);
  const { cwd, scope, profile } = saved.request().postDataJSON().args;
  assert.equal(cwd, b.path);
  assert.equal(scope, 'global');
  assert.equal(profile.name, 'Created in Workspace B');
  await modal.waitFor({ state: 'hidden' });
  for (const p of [b, a]) {
    await openPopup(page, profileButton(pane(page, p)), profiles);
    await profiles.getByRole('option', { name: profile.name, exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await profiles.waitFor({ state: 'hidden' });
  }
  assert.equal(calls.filter(call => call.cmd === 'save_sdd_profile').length, 1);
  assert.deepEqual(calls.filter(call => call.cmd === 'set_active_sdd_profile' || call.cmd === 'set_model'), []);
});

async function resourceActions(page: Page, scope: Locator, p: Project) {
  for (const [kind, identity, label, trigger, popupName, disable, enable] of [
    ['mcp', mcpName(p), mcpName(p), mcpButton(scope), /^MCP Servers /, 'Disable server', 'Enable server'],
    ['extension', extensionSource(p), extensionName(p), piButton(scope), /^Extensions \(/, 'Disable for project', 'Enable for project'],
  ] as const) {
    const popup = page.getByRole('dialog', { name: popupName });
    await openPopup(page, trigger, popup);
    assert.equal(await popup.getByText(label, { exact: true }).count(), 1);
    const toggle = popup.getByRole('checkbox', { name: disable, exact: true });
    assert.equal(await toggle.isChecked(), true);
    const [response] = await Promise.all([
      page.waitForResponse(response => ipcCommand(response.request(), 'set_resource_activation')),
      toggle.press('Space'),
    ]);
    assert.deepEqual(response.request().postDataJSON().args.payload, { kind, identity, enabled: false, cwd: p.path });
    assert.deepEqual(await response.json(), { result: { success: true } });
    const off = popup.getByRole('checkbox', { name: enable, exact: true });
    await off.waitFor({ state: 'attached' });
    assert.equal(await off.isChecked(), false);
    await page.keyboard.press('Escape');
    await popup.waitFor({ state: 'hidden' });
  }
}

async function engramActions(page: Page, scope: Locator, p: Project) {
  const popup = page.getByRole('dialog', { name: 'Engram Cloud Sync', exact: true });
  const [status] = await Promise.all([
    page.waitForResponse(response => ipcCommand(response.request(), 'get_engram_cloud_status')),
    openPopup(page, engramButton(scope, p), popup),
  ]);
  assert.deepEqual(status.request().postDataJSON().args, { cwd: p.path, project: engramName(p) });
  assert.equal(await popup.getByText(engramName(p), { exact: true }).isVisible(), true);
  await popup.getByText('Configurado', { exact: true }).waitFor();
  const [refreshed] = await Promise.all([
    page.waitForResponse(response => ipcCommand(response.request(), 'get_engram_cloud_status')),
    button(popup, 'Actualizar estado de sincronización').click(),
  ]);
  assert.deepEqual(refreshed.request().postDataJSON().args, { cwd: p.path, project: engramName(p) });
  await button(popup, 'No inscrito (+ Inscribir)').click();
  const [enrolled] = await Promise.all([
    page.waitForResponse(response => ipcCommand(response.request(), 'enroll_engram_project')),
    button(popup, 'Confirmar e Inscribir').click(),
  ]);
  assert.deepEqual(enrolled.request().postDataJSON().args, { cwd: p.path, project: engramName(p) });
  await popup.getByText('Inscrito', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await popup.waitFor({ state: 'hidden' });
}

test('S3.1 preserve: the one web composer shows and operates its project controls', { timeout: 45_000 }, async t => {
  const { page } = await fixture(t, false, projects, { projectControls: true });
  const scope = main(page);
  await projectControlInventory(scope, a);
  await profileActions(page, scope, a);
  await resourceActions(page, scope, a);
  await engramActions(page, scope, a);
});

test('S3.1 review: a delayed single web profile selection cannot change model or thinking while a turn is busy', { timeout: 45_000 }, async t => {
  const { page, calls, holdProfile, releaseProfile, sent, cancelled, emit } = await fixture(t, false, projects, { projectControls: true });
  const scope = main(page);
  const message = 'Single web prompt while profile selection is pending';
  assert.equal(await prompt(scope).count(), 1);
  await button(toolbar(scope), baseModel.name).waitFor();
  const profiles = page.getByRole('listbox', { name: 'Profiles', exact: true });
  await openPopup(page, profileButton(scope), profiles);
  holdProfile();
  const [activation] = await Promise.all([
    page.waitForRequest(req => ipcCommand(req, 'set_active_sdd_profile')),
    profiles.getByRole('option', { name: profileName(a), exact: true }).click(),
  ]);
  assert.deepEqual(activation.postDataJSON().args, { cwd: a.path, scope: 'project', name: profileName(a) });

  const beforeTurn = calls.length;
  await prompt(scope).fill(message);
  await submit(page, () => prompt(scope).press('Enter'));
  const stop = button(toolbar(scope), 'Stop');
  await stop.waitFor();
  assert.equal(await prompt(scope).inputValue(), '');
  const { cwd, sessionFile, runtimeId } = session(a);
  assert.deepEqual(sent().map(({ id, ...payload }) => payload), [{ message, cwd, sessionFile, runtimeId }]);

  releaseProfile();
  assert.deepEqual(await (await activation.response())?.json(), { result: { success: true, message: 'Fixture profile selection updated' } });
  // The selected profile is rendered after the activation and its runtime callback finish.
  await profileButton(scope, profileName(a)).waitFor();
  assert.equal(await stop.isVisible(), true, 'The same turn is still busy when profile activation finishes');
  const busySettings = calls.slice(beforeTurn).filter(call => call.cmd === 'set_model' || call.cmd === 'set_thinking_level');

  const reply = 'Single web turn completed after profile selection';
  await emit(a, { type: 'message_start', message: assistant('review-single-reply', '') });
  await emit(a, { type: 'message_end', message: assistant('review-single-reply', reply) });
  await emit(a, { type: 'agent_settled' });
  await scope.getByText(reply, { exact: true }).waitFor();
  await stop.waitFor({ state: 'hidden' });
  await assertSharedNavigation(page, a, b);
  assert.deepEqual(cancelled(), []);
  assert.deepEqual(busySettings, [], 'No set_model or set_thinking_level may reach Pi during the turn');
});

test('S3.1: both split toolbars retain project controls and actions keep their original project and runtime', { timeout: 60_000 }, async t => {
  const { page, calls, holdProfile, releaseProfile, cancelled, sent } = await fixture(t, false, projects, { projectControls: true });
  await splitReady(page);
  await expandPaneOptions(page);
  // Diagnose both missing toolbars even if the first pane fails its inventory.
  const inventories = await Promise.allSettled(projects.map(p => projectControlInventory(pane(page, p), p)));
  assert.deepEqual(inventories.flatMap(result => result.status === 'rejected' ? [String(result.reason)] : []), []);
  for (const [p, other] of [[a, b], [b, a]]) {
    const scope = pane(page, p);
    await prompt(scope).fill(draft(p));
    const otherDraft = await prompt(pane(page, other)).inputValue();
    const modelChanges = calls.filter(call => call.cmd === 'set_model').length;
    holdProfile();
    await profileActions(page, scope, p, async () => {
      await prompt(pane(page, other)).click();
      await assertSharedNavigation(page, other, p);
      assert.equal(await profileButton(pane(page, other)).isVisible(), true);
      assert.equal(calls.filter(call => call.cmd === 'set_model').length, modelChanges, 'Runtime must not change before profile activation succeeds');
    }, releaseProfile);
    await resourceActions(page, scope, p);
    await engramActions(page, scope, p);
    assert.equal(await prompt(scope).inputValue(), draft(p));
    assert.equal(await prompt(pane(page, other)).inputValue(), otherDraft);
  }
  assert.deepEqual(calls.filter(call => call.cmd === 'set_model').map(call => call.args), projects.map(p => {
    const { cwd, sessionFile, runtimeId } = session(p);
    return { cwd, sessionFile, runtimeId, provider: profileModel.provider, modelId: profileModel.id };
  }));
  assert.deepEqual(calls.filter(call => call.cmd === 'set_resource_activation').map(call => call.args.payload), projects.flatMap(p => [
    { cwd: p.path, kind: 'mcp', identity: mcpName(p), enabled: false },
    { cwd: p.path, kind: 'extension', identity: extensionSource(p), enabled: false },
  ]));
  assert.deepEqual(sent(), []);
  assert.deepEqual(cancelled(), []);
});

const stopRecordingLabel = /Detener grabación de voz|Stop recording/i;
const stopRecording = (scope: Locator) => mic(scope).and(scope.getByTitle(stopRecordingLabel).or(button(scope, stopRecordingLabel)));

async function record(page: Page, owner: Locator, sequence: number, changeFocus: () => Promise<void>, release: () => void) {
  const control = mic(owner);
  assert.equal(await control.count(), 1);
  await control.click();
  const stop = stopRecording(owner);
  await stop.waitFor();
  await changeFocus();
  assert.equal(await stop.isVisible(), true, 'Recording stays with the originating composer after focus moves');
  const [request] = await Promise.all([
    page.waitForRequest(req => ipcCommand(req, 'transcribe_speech_stt')),
    stop.click(),
  ]);
  await stop.waitFor({ state: 'hidden' });
  await owner.getByRole('status').filter({ hasText: 'Transcribing recording…' }).waitFor();
  await changeFocus();
  release();
  const response = await request.response();
  assert.deepEqual(await response?.json(), { result: { text: `Fixture transcription ${sequence}` } });
  await page.waitForFunction(({ fieldId, text }) => (document.getElementById(fieldId) as HTMLTextAreaElement | null)?.value.endsWith(text),
    { fieldId: await prompt(owner).getAttribute('id') ?? '', text: `Fixture transcription ${sequence}` });
  assert.equal(await control.isEnabled(), true);
}

test('S3.2 preserve: the single web composer records and appends a transcription', { timeout: 45_000 }, async t => {
  const { page, holdSpeech, releaseSpeech, sent } = await fixture(t, false, projects, { speech: true });
  const scope = main(page);
  await prompt(scope).fill(draft(a));
  holdSpeech();
  await record(page, scope, 1, () => prompt(scope).click(), releaseSpeech);
  assert.equal(await prompt(scope).inputValue(), `${draft(a)} Fixture transcription 1`);
  assert.deepEqual(sent(), []);
});

test('S3.2: both microphones are reachable and late speech results update only the originating draft', { timeout: 60_000 }, async t => {
  const { page, calls, holdSpeech, releaseSpeech, sent } = await fixture(t, false, projects, { speech: true });
  await splitReady(page);
  assert.deepEqual(await Promise.all(projects.map(p => mic(pane(page, p)).count())), [1, 1], 'Accessible microphone button in each split composer');
  for (const p of projects) await prompt(pane(page, p)).fill(draft(p));
  for (const [index, p] of projects.entries()) {
    const other = p === a ? b : a;
    holdSpeech();
    await record(page, pane(page, p), index + 1, async () => {
      await prompt(pane(page, other)).click();
      await assertSharedNavigation(page, other, p);
      assert.equal(await stopRecording(pane(page, other)).count(), 0);
      assert.equal(await prompt(pane(page, p)).inputValue(), draft(p), 'No transcript before the reply');
    }, releaseSpeech);
    assert.equal(await prompt(pane(page, p)).inputValue(), `${draft(p)} Fixture transcription ${index + 1}`);
    assert.equal(await prompt(pane(page, other)).inputValue(), other === b ? draft(b) : `${draft(a)} Fixture transcription 1`);
    await assertSharedNavigation(page, other, p);
  }
  assert.equal(calls.filter(call => call.cmd === 'transcribe_speech_stt').length, 2);
  assert.deepEqual(sent(), []);
});

test('S3.2: a transcription still pending when its session is switched never enters either draft', { timeout: 45_000 }, async t => {
  const { page, calls, holdSpeech, releaseSpeech, sent } = await fixture(t, false, projects, { speech: true });
  await splitReady(page);
  const left = pane(page, a);
  const right = pane(page, b);
  await prompt(right).fill(draft(b));
  await prompt(left).fill(draft(a));
  holdSpeech();
  await mic(left).click();
  const stop = stopRecording(left);
  await stop.waitFor();
  const [request] = await Promise.all([
    page.waitForRequest(req => ipcCommand(req, 'transcribe_speech_stt')),
    stop.click(),
  ]);
  await left.getByRole('status').filter({ hasText: 'Transcribing recording…' }).waitFor();
  await sessionRow(page, a, 'archive').click();
  await left.getByText(history(a, 'archive'), { exact: true }).waitFor();
  await prompt(left).fill('Archive draft');
  releaseSpeech();
  assert.deepEqual(await (await request.response())?.json(), { result: { text: 'Fixture transcription 1' } });
  assert.equal(await prompt(left).inputValue(), 'Archive draft');
  assert.equal(await prompt(right).inputValue(), draft(b));
  assert.equal(await mic(left).isEnabled(), true);
  assert.equal(calls.filter(call => call.cmd === 'transcribe_speech_stt').length, 1);
  assert.deepEqual(sent(), []);
});

async function horizontallyReachable(locator: Locator) {
  await locator.waitFor();
  await locator.scrollIntoViewIfNeeded();
  const overflow = await locator.evaluate(element => {
    const box = element.getBoundingClientRect();
    const parentClips = [];
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (getComputedStyle(ancestor).overflowX === 'visible') continue;
      const bounds = ancestor.getBoundingClientRect();
      if (box.left < bounds.left - 1 || box.right > bounds.right + 1) parentClips.push(ancestor.className);
    }
    return { viewport: box.left < -1 || box.right > innerWidth + 1, parentClips };
  });
  assert.deepEqual(overflow, { viewport: false, parentClips: [] }, `${await locator.getAttribute('aria-label') ?? await locator.textContent()} must not be clipped horizontally`);
}

async function accessibleComposer(page: Page, scope: Locator, p: Project) {
  const optionsButton = button(toolbar(scope), 'More');
  if (await optionsButton.count()) {
    assert.equal(await optionsButton.getAttribute('aria-expanded'), 'false');
    const controlled = (await optionsButton.getAttribute('aria-controls'))?.split(' ') ?? [];
    assert.ok(controlled.length > 0);
    for (const id of controlled) assert.equal(await page.locator(`[id=${JSON.stringify(id)}]`).count(), 1);
    assert.equal(await button(toolbar(scope), 'Attach').count(), 0);
    await horizontallyReachable(button(toolbar(scope), baseModel.name));
    await horizontallyReachable(contextButton(scope, p));
    const positionInToolbar = () => optionsButton.evaluate(el => {
      const button = el.getBoundingClientRect();
      const toolbar = el.closest('.prompt-controls-bar')!.getBoundingClientRect();
      return [toolbar.right - button.right, button.top - toolbar.top];
    });
    const collapsedPosition = await positionInToolbar();
    await optionsButton.focus();
    await page.keyboard.press('Enter');
    assert.equal(await optionsButton.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(await positionInToolbar(), collapsedPosition);
    const attach = button(toolbar(scope), 'Attach');
    await attach.waitFor();
    assert.ok((await attach.boundingBox())!.y > (await optionsButton.boundingBox())!.y);
  }
  const entries = [
    [button(toolbar(scope), 'Attach'), page.getByRole('menu').filter({ hasText: 'Select file type' }), 'menu'],
    [button(toolbar(scope), baseModel.name), page.getByRole('listbox', { name: 'Available models', exact: true }), 'listbox'],
    [button(toolbar(scope), /^(?:Off|Low|Medium|High)$/), page.getByRole('listbox', { name: 'Thinking levels', exact: true }), 'listbox'],
    [contextButton(scope, p), page.getByRole('dialog', { name: 'Session Token Statistics', exact: true }), 'dialog'],
    [profileButton(scope), page.getByRole('listbox', { name: 'Profiles', exact: true }), 'listbox'],
    [mcpButton(scope), page.getByRole('dialog', { name: 'MCP Servers (1 active of 1)', exact: true }), 'dialog'],
    [piButton(scope), page.getByRole('dialog', { name: 'Extensions (1/1)', exact: true }), 'dialog'],
    [engramButton(scope, p), page.getByRole('dialog', { name: 'Engram Cloud Sync', exact: true }), 'dialog'],
  ] as const;
  for (const [trigger, popup, role] of entries) {
    assert.equal(await trigger.count(), 1, `${p.customName}: expected one ${trigger} in the toolbar`);
    await horizontallyReachable(trigger);
    if (trigger === entries[3][0]) {
      const progress = p === a ? '7.1%' : '14.2%';
      const border = await trigger.evaluate(el => getComputedStyle(el, '::before').backgroundImage);
      assert.ok(border.startsWith('conic-gradient(') && border.includes(progress), border);
    }
    assert.equal(await trigger.getAttribute('aria-haspopup'), role);
    await openPopup(page, trigger, popup, true);
    try {
      await horizontallyReachable(popup);
      if (trigger === entries[1][0]) {
        const bolt = popup.getByRole('option').first().getByText('⚡', { exact: true });
        assert.equal(await bolt.isVisible(), (page.viewportSize()?.width ?? 0) > 768);
      }
      if (trigger === entries[3][0]) {
        await popup.getByText(`${usedTokens(p)} / 200k tokens`, { exact: true }).waitFor();
      }
      if (trigger === entries[7][0]) {
        const brain = trigger.getByText('🧠', { exact: true });
        await brain.waitFor();
        const glow = await brain.evaluate(el => getComputedStyle(el).filter);
        assert.match(glow, /drop-shadow\(rgb\(59, 130, 246\) 0px 0px 4px\)/);
      }
    } finally {
      await page.keyboard.press('Escape');
      await popup.waitFor({ state: 'hidden' });
      assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    }
  }
}

for (const native of [false, true]) {
  test(`S3.3 preserve: ${native ? 'Tauri' : 'web'} single-view composer keeps its narrow keyboard controls and feedback`, { timeout: 60_000 }, async t => {
    const { page } = await fixture(t, native, projects, { speech: true, projectControls: true });
    await page.setViewportSize({ width: 390, height: 800 });
    const scope = main(page);
    assert.equal(await prompt(scope).count(), 1);
    assert.equal(await mic(scope).count(), 1);
    await accessibleComposer(page, scope, a);
    assert.equal(await toolbar(scope).getByRole('status', { name: 'Gentle', exact: true }).count(), native ? 0 : 1);
  });
}

for (const width of [1000, 390]) {
  test(`S3.3: both split composers expose keyboard controls without clipping at ${width}px`, { timeout: 60_000 }, async t => {
    const { page } = await fixture(t, false, projects, { projectControls: true });
    await splitReady(page);
    await page.setViewportSize({ width, height: 800 });
    if (width > 768) {
      for (const p of projects) {
        const box = await pane(page, p).boundingBox();
        assert.ok(box && box.width < 480, 'Exercise two narrow panes in the desktop layout');
      }
    }
    const outcomes = [];
    for (const p of projects) {
      if (width <= 768) {
        const switcher = page.getByRole('group', { name: 'Chat panes', exact: true });
        await button(switcher, p.customName).press('Enter');
      }
      const scope = pane(page, p);
      await toolbar(scope).waitFor();
      assert.equal(await toolbar(scope).getByRole('status', { name: 'Gentle', exact: true }).count(), p === a ? 1 : 0);
      // Run both panes on RED so one clipped or missing control cannot hide the other pane's failure.
      try { await accessibleComposer(page, scope, p); }
      catch (error) { outcomes.push(`${p.customName}: ${error}`); }
    }
    assert.deepEqual(outcomes, []);
  });
}

test('S3.3: pressing Escape twice while both panes are busy cancels only the focused runtime', { timeout: 45_000 }, async t => {
  const { page, sent, cancelled } = await fixture(t);
  await splitReady(page);
  await expandPaneOptions(page);
  for (const p of projects) {
    const scope = pane(page, p);
    await prompt(scope).fill(draft(p));
    await submit(page, () => prompt(scope).press('Enter'));
    await button(toolbar(scope), 'Stop').waitFor();
    assert.equal(await prompt(scope).getAttribute('placeholder'), 'Pi is generating response...');
  }
  await prompt(pane(page, a)).focus();
  await page.keyboard.press('Escape');
  await button(toolbar(pane(page, a)), 'Confirm?').waitFor();
  assert.equal(await button(toolbar(pane(page, b)), 'Stop').isVisible(), true);
  assert.deepEqual(cancelled(), []);
  const [response] = await Promise.all([
    page.waitForResponse(response => ipcCommand(response.request(), 'abort')),
    page.keyboard.press('Escape'),
  ]);
  assert.deepEqual(await response.json(), { result: null });
  const { cwd, sessionFile, runtimeId } = session(a);
  assert.deepEqual(cancelled(), [{ cmd: 'abort', args: { payload: { cwd, sessionFile, runtimeId } } }]);
  assert.equal(await button(toolbar(pane(page, b)), 'Stop').isVisible(), true);
  assert.equal(sent().length, 2);
});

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

test('Wide split panes toggle mobile prompt options independently', async t => {
  const { page } = await fixture(t, false, projects, { projectControls: true });
  await page.setViewportSize({ width: 1920, height: 1000 });
  await splitReady(page);
  const bars = projects.map(project => toolbar(pane(page, project)));
  for (const bar of bars) await bar.waitFor();
  const toggles = bars.map(bar => button(bar, 'More'));
  const expanded = () => Promise.all(toggles.map(toggle => toggle.getAttribute('aria-expanded')));
  const attachments = () => Promise.all(bars.map(bar => button(bar, 'Attach').count()));
  assert.deepEqual(await Promise.all(toggles.map(toggle => toggle.count())), [1, 1]);
  assert.deepEqual(await expanded(), ['false', 'false']);
  assert.deepEqual(await attachments(), [0, 0]);
  await toggles[0].click();
  assert.deepEqual(await attachments(), [1, 0]);
  await toggles[1].click();
  assert.deepEqual(await expanded(), ['true', 'true']);
  await toggles[0].click();
  assert.deepEqual(await attachments(), [0, 1]);
});

test('Split pane titles show descenders without increasing header height', async t => {
  const { page } = await fixture(t);
  await preparePaneClose(page);
  const header = pane(page, a).locator(':scope > header');
  const title = header.locator('h2');
  await title.evaluate(el => { el.textContent = 'Proyecto g j p q y'; });
  const box = await title.boundingBox();
  assert.ok(box);
  const clip = { ...box, y: box.y - 3, height: box.height + 6 };
  const rendered = await page.screenshot({ clip, animations: 'disabled' });
  // Compare only the title, excluding the animated focus border and close button.
  await title.evaluate(el => { el.style.overflow = 'visible'; });
  const unclipped = await page.screenshot({ clip, animations: 'disabled' });
  assert.ok(rendered.equals(unclipped), 'The title clips pixels below the baseline');
});

test('Split headers hide idle status and keep the close button out of the title layout', async t => {
  const { page } = await fixture(t);
  await preparePaneClose(page);
  for (const project of projects) {
    const header = pane(page, project).locator(':scope > header');
    const layout = await header.evaluate(element => {
      const style = getComputedStyle(element);
      const title = element.querySelector('h2')!.getBoundingClientRect();
      const close = element.querySelector('button')!;
      return {
        singleLine: style.lineHeight === style.fontSize,
        status: element.querySelector('[role="status"]')?.textContent ?? '',
        position: getComputedStyle(close).position,
        titleClear: title.right <= close.getBoundingClientRect().left,
      };
    });
    assert.deepEqual(layout, { singleLine: true, status: '', position: 'absolute', titleClear: true });
  }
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

test('S2.1 review: the first Escape dismisses pane A close confirmation over an open profile list', { timeout: 45_000 }, async t => {
  const { page, sent, cancelled } = await fixture(t, false, projects, { projectControls: true });
  await preparePaneClose(page);
  const left = pane(page, a);
  await button(toolbar(left), 'More').click();
  const profiles = page.getByRole('listbox', { name: 'Profiles', exact: true });
  await openPopup(page, profileButton(left), profiles, true);
  await profiles.getByRole('option', { name: profileName(a), exact: true }).waitFor();

  // Move from the toolbar back to the pane header without firing outside mousedown.
  const close = closePane(page, a);
  const closeIsFocused = () => close.evaluate(element => element === document.activeElement);
  for (let step = 0; step < 20 && !(await closeIsFocused()); step++) {
    await page.keyboard.press('Shift+Tab');
  }
  assert.equal(await closeIsFocused(), true, 'Keyboard navigation reaches pane A X');
  assert.equal(await profiles.isVisible(), true, 'The profile list is still open when X is focused');
  await assertSharedNavigation(page, a, b);
  await page.keyboard.press('Enter');

  const dialog = page.getByRole('alertdialog', { name: 'Close the pane for Workspace A?', exact: true });
  await dialog.waitFor();
  assert.equal(await button(dialog, 'Cancel').evaluate(element => element === document.activeElement), true);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });

  assert.equal(await closeIsFocused(), true, 'Escape restores focus to pane A X');
  assert.equal(await prompt(main(page)).count(), 2);
  for (const p of projects) {
    assert.equal(await pane(page, p).getByText(history(p), { exact: true }).isVisible(), true);
    assert.equal(await prompt(pane(page, p)).inputValue(), draft(p));
  }
  await assertSharedNavigation(page, a, b);
  assert.deepEqual(sent(), []);
  assert.deepEqual(cancelled(), []);
});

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

  await expandPaneOptions(page);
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
