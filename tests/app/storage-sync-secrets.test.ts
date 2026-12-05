import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRemoteStorageUpdate, initStorageSynchronization } from '@app/storage-sync';
import { addProject, loadProjectsRegistry, PROJECTS_STORAGE_KEY, removeProject, saveProjectsRegistry } from '@features/projects/projects';
import { GITHUB_PAT_STORAGE_KEY, saveGitHubPat, createGitHubCloneController } from '@features/projects/github-clone';
import { createGitHubCreateController } from '@features/projects/github-create';
import { MOCK_CUSTOM_PROVIDERS_STORAGE_KEY, MOCK_MCP_SERVERS_STORAGE_KEY, saveMcpServerPi } from '@infra/bridge';
import { handleIpcCommand, setPiAgentDirForTest } from '@server/web-ipc-bridge';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function browser(initial: Record<string, string>, invoke: (cmd: string, args?: any) => Promise<any>) {
  const data = new Map(Object.entries(initial));
  const localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, String(value)); },
    removeItem: (key: string) => { data.delete(key); },
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() { return data.size; },
    clear: () => data.clear(),
  };
  const previous = (globalThis as any).window;
  const events = new EventTarget();
  (globalThis as any).window = { localStorage, __IS_WEB_IPC__: true, __TAURI_INTERNALS__: { invoke }, addEventListener: events.addEventListener.bind(events), dispatchEvent: events.dispatchEvent.bind(events) };
  return { localStorage, events, restore: () => { (globalThis as any).window = previous; } };
}

for (const source of ['startup', 'live'] as const) {
  test(`sidebar removal S1.3: ${source} hydration keeps removal and explicit re-add ahead of the same stale snapshot`, async () => {
    const kept = addProject({ projects: [], activeProjectId: null }, '/sidebar/keep');
    const removed = addProject(kept.registry, 'Z:\\sidebar\\removed');
    const canonicalCwd = '/home/hermes/Desarrollos/sidebar/removed';
    const stale = { version: 1, projects: {
      projects: [kept.project, { ...removed.project, path: canonicalCwd }],
      activeProjectId: removed.project.id,
    } };
    const local = removeProject(removed.registry, removed.project.id).registry;
    const b = browser({ [PROJECTS_STORAGE_KEY]: JSON.stringify(local) }, async (cmd, args) => {
      if (cmd === 'get_viewer_storage') return structuredClone(stale);
      if (cmd === 'save_viewer_storage') return { ...structuredClone(stale), ...args.payload };
      if (cmd === 'update_viewer_storage_key' && args.key === 'projects') return { version: 1, projects: args.value };
      throw new Error(`Unexpected command ${cmd}`);
    });
    try {
      const broadcasts: unknown[] = [];
      b.events.addEventListener('viewer:storage_synced', (event) => broadcasts.push((event as CustomEvent).detail.projects));
      const hydrate = async () => {
        const updates: unknown[] = [];
        const callbacks = { onProjectsUpdated: (projects: Record<string, unknown>) => updates.push(projects) };
        if (source === 'startup') await initStorageSynchronization(callbacks);
        else handleRemoteStorageUpdate(structuredClone(stale), callbacks);
        return { registry: loadProjectsRegistry(b.localStorage).registry, updates, broadcasts: broadcasts.splice(0) };
      };

      const afterRemoval = await hydrate();
      const readded = addProject(local, canonicalCwd, 'Added again');
      assert.deepEqual(saveProjectsRegistry(readded.registry, b.localStorage), { success: true });
      const afterReadd = await hydrate();

      assert.deepEqual([afterRemoval.registry.projects, afterReadd.registry.projects], [[kept.project], [kept.project, readded.project]]);
      assert.deepEqual([afterRemoval.registry.activeProjectId, afterReadd.registry.activeProjectId], [kept.project.id, readded.project.id]);
      for (const state of [afterRemoval, afterReadd]) {
        assert.deepEqual(state.updates, [state.registry]);
        assert.deepEqual(state.broadcasts, [state.registry]);
      }
    } finally { b.restore(); }
  });
}

test('sidebar removal: a fresh browser uses the server removal history instead of seeding the cwd', async () => {
  const project = addProject({ projects: [], activeProjectId: null }, '/sidebar/server-removal');
  const removed = removeProject(project.registry, project.project.id).registry;
  const b = browser({}, async (cmd, args) => {
    if (cmd === 'get_viewer_storage') return { version: 1, projects: removed };
    if (cmd === 'save_viewer_storage') return { version: 1, projects: removed, ...args.payload };
    throw new Error(`Unexpected command ${cmd}`);
  });
  try {
    await initStorageSynchronization();
    const boot = loadProjectsRegistry(b.localStorage, project.project.path);
    assert.equal(boot.warning, undefined);
    assert.deepEqual(boot.registry, removed);
  } finally { b.restore(); }
});

test('sidebar removal: startup migration response cannot undo a newer removal and re-add', async () => {
  const original = addProject({ projects: [], activeProjectId: null }, '/sidebar/race');
  const stale = { version: 1, projects: { projects: [original.project], activeProjectId: original.project.id } };
  const unrelated = addProject({ projects: [], activeProjectId: null }, '/sidebar/remote');
  let migrationStarted!: () => void;
  let finishMigration!: () => void;
  const started = new Promise<void>((resolve) => { migrationStarted = resolve; });
  const waiting = new Promise<void>((resolve) => { finishMigration = resolve; });
  const b = browser({ [PROJECTS_STORAGE_KEY]: JSON.stringify(original.registry) }, async (cmd, args) => {
    if (cmd === 'get_viewer_storage') return structuredClone(stale);
    if (cmd === 'save_viewer_storage') {
      assert.equal(args.payload.projects, undefined, 'startup must not publish this stale registry');
      migrationStarted();
      await waiting;
      return { ...structuredClone(stale), ...args.payload, projects: {
        projects: [original.project, unrelated.project], activeProjectId: original.project.id,
      } };
    }
    if (cmd === 'update_viewer_storage_key' && args.key === 'projects') return { version: 1, projects: args.value };
    throw new Error(`Unexpected command ${cmd}`);
  });
  try {
    const updates: unknown[] = [];
    const broadcasts: unknown[] = [];
    b.events.addEventListener('viewer:storage_synced', (event) => broadcasts.push((event as CustomEvent).detail.projects));
    const sync = initStorageSynchronization({ onProjectsUpdated: (projects) => updates.push(projects) });
    await Promise.race([started, sync.then(() => assert.fail('Startup did not invoke migration'))]);
    const local = addProject(loadProjectsRegistry(b.localStorage).registry, '/sidebar/local-only', undefined, { activate: false });
    const removed = removeProject(local.registry, original.project.id).registry;
    const readded = addProject(removed, original.project.path);
    assert.deepEqual(saveProjectsRegistry(readded.registry, b.localStorage), { success: true });
    finishMigration();
    await sync;

    const registry = loadProjectsRegistry(b.localStorage).registry;
    assert.deepEqual(registry.projects, [unrelated.project, readded.project]);
    assert.equal(registry.activeProjectId, readded.project.id);
    assert.deepEqual(updates, [registry]);
    assert.deepEqual(broadcasts, [registry]);
  } finally { finishMigration(); b.restore(); }
});

test('sidebar removal: project writes reach the server in removal and re-add order', { timeout: 2000 }, async () => {
  const initial = addProject({ projects: [], activeProjectId: null }, '/sidebar/publish-order');
  const removed = removeProject(initial.registry, initial.project.id).registry;
  const readded = addProject(removed, initial.project.path);
  let startRemoval!: () => void;
  let completeRemoval!: () => void;
  let completeTest!: () => void;
  const removalStarted = new Promise<void>((resolve) => { startRemoval = resolve; });
  const removalPending = new Promise<void>((resolve) => { completeRemoval = resolve; });
  const bothWritten = new Promise<void>((resolve) => { completeTest = resolve; });
  const started: string[][] = [];
  let remote: Record<string, unknown> | undefined;
  const b = browser({}, async (cmd, args) => {
    assert.equal(cmd, 'update_viewer_storage_key');
    assert.equal(args.key, 'projects');
    const ids = args.value.projects.map((project: { id: string }) => project.id);
    started.push(ids);
    if (!ids.length) {
      startRemoval();
      await removalPending;
    }
    remote = args.value;
    if (ids.length) completeTest();
    return { version: 1, projects: remote };
  });
  try {
    assert.deepEqual(saveProjectsRegistry(removed, b.localStorage), { success: true });
    assert.deepEqual(saveProjectsRegistry(readded.registry, b.localStorage), { success: true });
    assert.deepEqual(loadProjectsRegistry(b.localStorage).registry, readded.registry);
    await removalStarted;
    // Let any independent IPC start while the first is still pending.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeAcknowledgement = [...started];
    completeRemoval();
    await bothWritten;
    assert.deepEqual(beforeAcknowledgement, [[]]);
    assert.deepEqual(started, [[], [readded.project.id]]);
    assert.deepEqual(remote, readded.registry);
  } finally { completeRemoval(); b.restore(); }
});

test('preview rejects MCP secret saves without writing local storage', async () => {
  const b = browser({}, async () => { throw new Error('unexpected IPC'); });
  delete (globalThis as any).window.__IS_WEB_IPC__;
  delete (globalThis as any).window.__TAURI_INTERNALS__;
  try {
    for (const server of [{ env: { KEY: 'secret-env' } }, { headers: { H: 'secret-header' } }, { url: 'https://secret.test' }, { args: ['secret-arg'] }]) {
      const before = b.localStorage.getItem(MOCK_MCP_SERVERS_STORAGE_KEY);
      let success = false;
      try { success = (await saveMcpServerPi({ name: 'test', server })).success; } catch { /* rejection is acceptable */ }
      assert.equal(success, false);
      assert.equal(b.localStorage.getItem(MOCK_MCP_SERVERS_STORAGE_KEY), before);
    }
  } finally { b.restore(); }
});

for (const mode of ['import', 'failure', 'uncertain'] as const) {
  test(`MCP migration ${mode} cleans only after acknowledgement`, async () => {
    const legacy = JSON.stringify({ servers: [{ name: 'test', command: 'node', env: { TOKEN: 'secret' } }] });
    const b = browser({ [MOCK_MCP_SERVERS_STORAGE_KEY]: legacy }, async (cmd) => {
      if (cmd === 'get_viewer_storage') return { version: 1 };
      if (cmd === 'import_mcp_servers') {
        assert.equal(b.localStorage.getItem(MOCK_MCP_SERVERS_STORAGE_KEY), legacy);
        if (mode === 'failure') throw new Error('offline');
        return { imported: mode === 'import' };
      }
      throw new Error('unexpected');
    });
    try {
      await initStorageSynchronization();
      assert.equal(b.localStorage.getItem(MOCK_MCP_SERVERS_STORAGE_KEY), mode === 'import' ? null : legacy);
    } finally { b.restore(); }
  });
}

for (const mode of ['import', 'conflict', 'failure', 'uncertain'] as const) {
  test(`T2 S2.3: browser provider migration ${mode} retains source until acknowledged`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-sync-'));
    setPiAgentDirForTest(dir);
    const legacy = JSON.stringify({ providers: { p: { baseUrl: 'https://example.test', api: 'openai', apiKey: 'legacy-key', headers: { A: 'legacy-header', B: 'new-header' } } } });
    if (mode === 'conflict') fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ providers: { p: { baseUrl: 'https://example.test', api: 'openai', apiKey: 'server-key', headers: { A: 'server-header' } } } }));
    let imports = 0;
    const b = browser({ [MOCK_CUSTOM_PROVIDERS_STORAGE_KEY]: legacy }, async (cmd, args) => {
      if (cmd === 'get_viewer_storage') return { version: 1 };
      if (cmd === 'import_provider_credentials') {
        imports++;
        assert.equal(b.localStorage.getItem(MOCK_CUSTOM_PROVIDERS_STORAGE_KEY), legacy);
        if (mode === 'failure') throw new Error('offline');
        if (mode === 'uncertain') return { imported: false };
        return handleIpcCommand(cmd, args);
      }
      throw new Error(`Unexpected command ${cmd}`);
    });
    try {
      await initStorageSynchronization();
      assert.equal(imports, 1);
      assert.equal(b.localStorage.getItem(MOCK_CUSTOM_PROVIDERS_STORAGE_KEY), mode === 'failure' || mode === 'uncertain' ? legacy : null);
      if (mode === 'import' || mode === 'conflict') {
        const saved = JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8')).providers.p;
        assert.equal(saved.apiKey, mode === 'conflict' ? 'server-key' : 'legacy-key');
        assert.deepEqual(saved.headers, { A: mode === 'conflict' ? 'server-header' : 'legacy-header', B: 'new-header' });
        await initStorageSynchronization();
        assert.equal(imports, 1);
        assert.equal(b.localStorage.getItem(MOCK_CUSTOM_PROVIDERS_STORAGE_KEY), null);
      } else assert.equal(fs.existsSync(path.join(dir, 'models.json')), false);
    } finally { b.restore(); setPiAgentDirForTest(null); fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const existing of [false, true]) {
  test(`T1 S2.${existing ? '2' : '1'}: import-if-missing acknowledges ${existing ? 'conflict' : 'persistence'} before cleanup`, async () => {
    let backend: string | null = existing ? 'fake_backend_pat' : null;
    let imports = 0;
    const b = browser({ [GITHUB_PAT_STORAGE_KEY]: 'fake_legacy_pat' }, async (cmd, args) => {
      if (cmd === 'get_viewer_storage') return { version: 1, githubPatConfigured: Boolean(backend) };
      if (cmd === 'import_github_credential') {
        assert.deepEqual(args, { payload: { token: 'fake_legacy_pat' } });
        assert.equal(b.localStorage.getItem(GITHUB_PAT_STORAGE_KEY), 'fake_legacy_pat');
        imports++;
        backend ??= args.payload.token;
        return { configured: true };
      }
      if (cmd === 'get_github_credential_status') return { configured: Boolean(backend) };
      throw new Error(`Unexpected command ${cmd}`);
    });
    try {
      await initStorageSynchronization();
      assert.equal(imports, 1);
      assert.equal(backend, existing ? 'fake_backend_pat' : 'fake_legacy_pat');
      assert.equal(b.localStorage.getItem(GITHUB_PAT_STORAGE_KEY), null);
      handleRemoteStorageUpdate({ version: 1, githubPat: 'fake_legacy_pat' });
      assert.equal(b.localStorage.getItem(GITHUB_PAT_STORAGE_KEY), null);
      await initStorageSynchronization();
      assert.equal(b.localStorage.getItem(GITHUB_PAT_STORAGE_KEY), null);
      assert.equal(imports, 1);
    } finally { b.restore(); }
  });
}

for (const mode of ['failure', 'uncertain'] as const) {
  test(`T1 S2.2: ${mode} migration acknowledgement preserves local source`, async () => {
    let imports = 0;
    const b = browser({ [GITHUB_PAT_STORAGE_KEY]: 'fake_legacy_pat' }, async (cmd, args) => {
      if (cmd === 'get_viewer_storage') return { version: 1, githubPatConfigured: false };
      if (cmd === 'import_github_credential') {
        assert.deepEqual(args, { payload: { token: 'fake_legacy_pat' } });
        imports++;
        if (mode === 'failure') throw new Error('unavailable');
        return { configured: false };
      }
      if (cmd === 'get_github_credential_status') return { configured: false };
      throw new Error(`Unexpected command ${cmd}`);
    });
    try {
      try { await initStorageSynchronization(); } catch { /* failure must retain source */ }
      assert.equal(b.localStorage.getItem(GITHUB_PAT_STORAGE_KEY), 'fake_legacy_pat');
      assert.equal(imports, 1);
    } finally { b.restore(); }
  });
}

test('T1 S1.3: web controllers load status, clear transient input, and preserve status on failed deletion', async () => {
  const b = browser({}, async (cmd) => {
    if (cmd === 'get_github_credential_status') return { configured: true };
    if (cmd === 'clear_github_credential') throw new Error('unavailable');
    throw new Error('unexpected');
  });
  try {
    const clone = createGitHubCloneController({ initialDestinationPath: '/fake', getAuthStatus: async () => ({ installed: false, authenticated: false }), cloneRepository: async () => ({ path: '/fake/repo' }) });
    const create = createGitHubCreateController({ initialDestinationPath: '/fake', getAuthStatus: async () => ({ installed: false, authenticated: false }), createRepository: async () => ({ repository: {} as any }) });
    await clone.loadAuthStatus(); await create.loadAuthStatus();
    assert.equal(clone.getState().hasSavedToken, true);
    assert.equal(create.getState().hasSavedToken, true);
    clone.clearToken(); create.clearToken();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(clone.getState().hasSavedToken, true);
    assert.equal(create.getState().hasSavedToken, true);
    clone.setToken('fake_transient'); clone.setRepository('owner/repo'); await clone.submit();
    create.setToken('fake_transient'); create.setName('repo'); await create.submit();
    assert.equal(clone.getState().token, ''); assert.equal(create.getState().token, '');
    assert.equal(b.localStorage.getItem(GITHUB_PAT_STORAGE_KEY), null);
  } finally { b.restore(); }
});

test('T1 S1.3: fresh frontend credential save never persists browser copy even in preview', async () => {
  const b = browser({}, async () => { throw new Error('unavailable'); });
  try {
    try { await saveGitHubPat('fake_fresh_pat', b.localStorage); } catch { /* unavailable backend */ }
    assert.equal(b.localStorage.getItem(GITHUB_PAT_STORAGE_KEY), null);
  } finally { b.restore(); }
});
