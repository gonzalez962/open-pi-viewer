import assert from 'node:assert/strict';
import fs from 'node:fs';
import test, { type TestContext } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { initStorageSynchronization } from '@app/storage-sync';
import { MOCK_MCP_SERVERS_STORAGE_KEY } from '@infra/bridge';
import { addProject, loadProjectsRegistry, PROJECTS_STORAGE_KEY, removeProject, saveProjectsRegistry } from '@features/projects/projects';
import { useProjects, type UseProjectsResult } from '@features/projects/hooks/useProjects';
import { loadViewerStorage, saveViewerStorage, setStorageFilePathForTest, updateViewerStorageKey } from '@server/storage';

function browser(t: TestContext, web: boolean, invoke: (cmd: string) => Promise<unknown> = async () => ({})) {
  const data = new Map<string, string>();
  const localStorage: Storage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
    key: (index) => [...data.keys()][index] ?? null,
    clear: () => data.clear(),
    get length() { return data.size; },
  };
  const original = globalThis.window;
  const events = new EventTarget();
  globalThis.window = {
    localStorage, __IS_WEB_IPC__: web, __TAURI_INTERNALS__: { invoke },
    addEventListener: events.addEventListener.bind(events), dispatchEvent: events.dispatchEvent.bind(events),
  } as unknown as Window & typeof globalThis;
  t.after(() => { globalThis.window = original; });
  return { localStorage, events };
}

function bootstrap(t: TestContext, web: boolean) {
  const project = addProject({ projects: [], activeProjectId: null }, '/sidebar/parent/repo');
  const { localStorage } = browser(t, web);
  localStorage.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(project.registry));
  let hook!: UseProjectsResult;
  function Harness() {
    hook = useProjects({ workingDirectory: project.project.path, isBusy: false, applyWorkingDirectory() {} });
    return null;
  }
  renderToStaticMarkup(React.createElement(Harness));
  hook.handleRemoveProject(project.project.id);
  return { hook, localStorage, project: project.project };
}

test('sidebar correction: canonical cwd dot segments cannot bypass web removal', (t) => {
  const { hook, localStorage, project } = bootstrap(t, true);
  const before = localStorage.getItem(PROJECTS_STORAGE_KEY);
  const canonicalCwd = '/sidebar/./parent/other/../repo';
  assert.equal(hook.addProjectForPath(canonicalCwd, { source: 'discovery' }), undefined);
  assert.equal(localStorage.getItem(PROJECTS_STORAGE_KEY), before);
  assert.deepEqual(loadProjectsRegistry(localStorage, project.path).registry.projects, []);
});

test('sidebar correction: stale second-client writes cannot erase persisted removal history', (t) => {
  const initial = addProject({ projects: [], activeProjectId: null }, '/sidebar/removed');
  const keep = addProject(initial.registry, '/sidebar/keep');
  const removed = removeProject(keep.registry, initial.project.id).registry;
  const newest = addProject(removed, initial.project.path);
  const data = new Map<string, string>();
  const file = '/mock-sidebar-storage/viewer.json';
  setStorageFilePathForTest(file);
  t.after(() => setStorageFilePathForTest(null));
  t.mock.method(fs, 'existsSync', (candidate: string) => candidate === '/mock-sidebar-storage' || data.has(candidate));
  t.mock.method(fs, 'readFileSync', (candidate: string) => { assert.ok(data.has(candidate)); return data.get(candidate); });
  t.mock.method(fs, 'writeFileSync', (candidate: string, value: string) => data.set(candidate, value));
  t.mock.method(fs, 'renameSync', (from: string, to: string) => { assert.equal(to, file); data.set(to, data.get(from)!); });

  const settings = { uiPreferences: { theme: 'light' } };
  saveViewerStorage({ ...settings, projects: { ...removed } });
  updateViewerStorageKey('projects', { ...keep.registry });
  assert.deepEqual(loadViewerStorage().projects, removed);
  const bytes = data.get(file);
  assert.throws(() => saveViewerStorage({ projects: { ...removed, removals: false } }), /Invalid projects registry/);
  assert.throws(() => updateViewerStorageKey('projects', {
    ...removed, removals: [...removed.removals!, { id: initial.project.id, path: '/sidebar/other' }],
  }), /Invalid projects registry/);
  assert.throws(() => updateViewerStorageKey('projects', {
    ...keep.registry, projects: [{ ...initial.project, path: '/sidebar/other' }, keep.project],
  }), /Conflicting project paths/);
  assert.equal(data.get(file), bytes);
  saveViewerStorage({ projects: { ...newest.registry } });
  const staleUnrelated = addProject(initial.registry, '/sidebar/another');
  saveViewerStorage({ projects: { ...staleUnrelated.registry } });
  const stored = loadViewerStorage();
  assert.deepEqual(stored.uiPreferences, settings.uiPreferences);
  assert.deepEqual((stored.projects?.projects as {id: string}[]).map(({ id }) => id).sort(), [keep.project.id, newest.project.id, staleUnrelated.project.id].sort());
  assert.deepEqual(stored.projects?.removals, removed.removals);
});

test('sidebar correction: desktop removal, boot and discovery retain previous behavior', (t) => {
  const { hook, localStorage, project } = bootstrap(t, false);
  const saved = loadProjectsRegistry(localStorage).registry;
  assert.deepEqual(JSON.parse(localStorage.getItem(PROJECTS_STORAGE_KEY)!), { projects: [], activeProjectId: null });
  const boot = loadProjectsRegistry(localStorage, project.path).registry;
  const discovered = hook.addProjectForPath(project.path, { source: 'discovery' });
  assert.deepEqual(saved, { projects: [], activeProjectId: null });
  assert.equal(boot.projects[0]?.path, project.path);
  assert.equal(discovered?.path, project.path);
  assert.equal(loadProjectsRegistry(localStorage).registry.activeProjectId, discovered?.id);
});

test('sidebar correction: an add during the credential import survives startup hydration', async (t) => {
  const original = addProject({ projects: [], activeProjectId: null }, '/sidebar/remote');
  const projects = { ...original.registry };
  let beginImport!: () => void;
  let finishImport!: () => void;
  const started = new Promise<void>((resolve) => { beginImport = resolve; });
  const pending = new Promise<void>((resolve) => { finishImport = resolve; });
  const { localStorage, events } = browser(t, true, async (cmd) => {
    if (cmd === 'get_viewer_storage' || cmd === 'save_viewer_storage') return { version: 1, projects };
    if (cmd === 'import_mcp_servers') { beginImport(); await pending; return { imported: true }; }
    if (cmd === 'update_viewer_storage_key') return { version: 1 };
    throw new Error(`Unexpected command ${cmd}`);
  });
  localStorage.setItem(MOCK_MCP_SERVERS_STORAGE_KEY, JSON.stringify({ servers: [{ name: 'example', command: 'node' }] }));
  const updates: unknown[] = [];
  const broadcasts: unknown[] = [];
  events.addEventListener('viewer:storage_synced', (event) => broadcasts.push((event as CustomEvent).detail.projects));
  const sync = initStorageSynchronization({ onProjectsUpdated: (state) => updates.push(state) });
  try {
    await Promise.race([started, sync.then(() => assert.fail('Expected pending import'))]);
    const local = addProject(loadProjectsRegistry(localStorage).registry, '/sidebar/manual');
    assert.deepEqual(saveProjectsRegistry(local.registry, localStorage), { success: true });
    finishImport();
    await sync;
    const saved = loadProjectsRegistry(localStorage).registry;
    assert.deepEqual(saved.projects, [original.project, local.project]);
    assert.equal(saved.activeProjectId, local.project.id);
    assert.deepEqual(updates, [saved]);
    assert.deepEqual(broadcasts, [saved]);
  } finally { finishImport(); }
});
