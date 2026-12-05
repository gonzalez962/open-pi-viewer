import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  loadViewerStorage,
  saveViewerStorage,
  updateViewerStorageKey,
  setStorageFilePathForTest,
} from '@server/storage';

test('server/storage: returns default empty storage when file does not exist', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-viewer-storage-test-'));
  const testFile = path.join(tmpDir, 'test-open-pi-viewer.json');
  setStorageFilePathForTest(testFile);

  try {
    const data = loadViewerStorage();
    assert.strictEqual(data.version, 1);
    assert.strictEqual(data.uiPreferences, null);
    assert.strictEqual(data.connectConfig, null);
    assert.strictEqual(data.projects, null);
  } finally {
    setStorageFilePathForTest(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('server/storage: atomically saves and updates viewer storage', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-viewer-storage-test-'));
  const testFile = path.join(tmpDir, 'nested', 'test-open-pi-viewer.json');
  setStorageFilePathForTest(testFile);

  try {
    saveViewerStorage({
      uiPreferences: { theme: 'dark', language: 'es' },
      projects: { activeProjectId: 'p1', projects: [] },
    });

    assert.ok(fs.existsSync(testFile), 'Storage file was created');
    const loaded = loadViewerStorage();
    assert.deepEqual(loaded.uiPreferences, { theme: 'dark', language: 'es' });
    assert.deepEqual(loaded.projects, { activeProjectId: 'p1', projects: [] });

    // Test updating a single key
    updateViewerStorageKey('connectConfig', { nodePath: 'node', workingDirectory: '/test' });
    const updated = loadViewerStorage();
    assert.deepEqual(updated.uiPreferences, { theme: 'dark', language: 'es' });
    assert.deepEqual(updated.connectConfig, { nodePath: 'node', workingDirectory: '/test' });
  } finally {
    setStorageFilePathForTest(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function withLegacyVoiceStorage(check: (file: string, original: Buffer) => void): void {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-viewer-storage-test-'));
  const file = path.join(tmpDir, 'test-open-pi-viewer.json');
  const original = Buffer.from(JSON.stringify({
    version: 1,
    uiPreferences: {
      theme: 'dark',
      speech: {
        sttEnabled: true,
        openAiApiKey: 'synthetic-openai-placeholder',
        compatibleSttApiKey: 'synthetic-compatible-placeholder',
      },
    },
    projects: {
      activeProjectId: null,
      projects: [],
      removals: [{ id: 'removed', path: '/test/removed' }],
    },
  }) + '\n');
  setStorageFilePathForTest(file);

  try {
    fs.writeFileSync(file, original);
    check(file, original);
  } finally {
    setStorageFilePathForTest(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const cleanPreferences = { theme: 'dark', speech: { sttEnabled: true } };

test('server/storage: rejected project save leaves the storage file byte-for-byte unchanged', () => {
  withLegacyVoiceStorage((file, original) => {
    assert.throws(() => saveViewerStorage({ projects: { projects: null } }), {
      name: 'Error',
      message: 'Invalid projects registry with removal history',
    });
    assert.ok(fs.readFileSync(file).equals(original), 'Rejected save changed the storage file bytes');
  });
});

test('server/storage: accepted project save persists sanitized preferences and the registry', () => {
  withLegacyVoiceStorage((file) => {
    const registry = {
      activeProjectId: 'new',
      projects: [{
        id: 'new',
        path: '/test/new',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastOpenedAt: '2026-01-01T00:00:00.000Z',
      }],
      removals: [{ id: 'removed', path: '/test/removed' }],
    };
    const saved = saveViewerStorage({ projects: registry });
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(saved.uiPreferences, cleanPreferences);
    assert.deepEqual(saved.projects, registry);
    assert.deepEqual(persisted.uiPreferences, cleanPreferences);
    assert.deepEqual(persisted.projects, registry);
  });
});

test('server/storage: normal read returns and persists sanitized preferences', () => {
  withLegacyVoiceStorage((file) => {
    const loaded = loadViewerStorage();
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(loaded.uiPreferences, cleanPreferences);
    assert.deepEqual(persisted.uiPreferences, cleanPreferences);
  });
});

test('server/storage: non-project update persists sanitized preferences and keeps the registry', () => {
  withLegacyVoiceStorage((file, original) => {
    const { projects } = JSON.parse(original.toString('utf8'));
    const connectConfig = { nodePath: 'node', workingDirectory: '/test' };
    const updated = updateViewerStorageKey('connectConfig', connectConfig);
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const data of [updated, persisted]) {
      assert.deepEqual(data.connectConfig, connectConfig);
      assert.deepEqual(data.uiPreferences, cleanPreferences);
      assert.deepEqual(data.projects, projects);
    }
  });
});
