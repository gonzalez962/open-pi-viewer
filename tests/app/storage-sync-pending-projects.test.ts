import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { handleRemoteStorageUpdate } from '@app/storage-sync';
import { addProject, loadProjectsRegistry, PROJECTS_STORAGE_KEY, saveProjectsRegistry } from '@features/projects/projects';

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
  return { localStorage, restore: () => { (globalThis as any).window = previous; } };
}

test('a storage broadcast older than a pending project add cannot drop the project or move the active project back', async () => {
  const withA = addProject({ projects: [], activeProjectId: null }, '/work/a');
  const withB = addProject(withA.registry, '/work/b');
  let server = { version: 1, projects: withA.registry };
  let finishWrite!: () => void;
  const b = browser({ [PROJECTS_STORAGE_KEY]: JSON.stringify(withA.registry) }, async (cmd, args) => {
    if (cmd === 'update_viewer_storage_key' && args.key === 'projects') {
      await new Promise<void>(resolve => { finishWrite = resolve; });
      server = { ...server, projects: args.value };
      return structuredClone(server);
    }
    throw new Error(`Unexpected command ${cmd}`);
  });
  try {
    const updates: unknown[] = [];
    const callbacks = { onProjectsUpdated: (projects: Record<string, unknown>) => updates.push(projects) };
    assert.deepEqual(saveProjectsRegistry(withB.registry, b.localStorage), { success: true });
    await setImmediate();

    // Another key (for example session records) is saved while the add is still in flight:
    // the server broadcasts its whole storage, whose project list predates the add.
    handleRemoteStorageUpdate({ version: 1, projects: structuredClone(withA.registry), sessions: {} } as any, callbacks);
    let registry = loadProjectsRegistry(b.localStorage).registry;
    assert.deepEqual(registry.projects.map(project => project.path), ['/work/a', '/work/b']);
    assert.equal(registry.activeProjectId, withB.project.id);
    assert.deepEqual(updates, [registry]);

    // The add lands; the server's broadcast of it agrees with local state.
    finishWrite();
    await new Promise(resolve => setTimeout(resolve, 20));
    handleRemoteStorageUpdate(structuredClone(server) as any, callbacks);
    registry = loadProjectsRegistry(b.localStorage).registry;
    assert.deepEqual(registry.projects.map(project => project.path), ['/work/a', '/work/b']);
    assert.equal(registry.activeProjectId, withB.project.id);

    // With no write pending, a list without the project means it is gone and applies as before.
    handleRemoteStorageUpdate({ version: 1, projects: structuredClone(withA.registry) } as any, callbacks);
    assert.deepEqual(loadProjectsRegistry(b.localStorage).registry.projects.map(project => project.path), ['/work/a']);
  } finally { b.restore(); }
});
