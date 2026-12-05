import fs from 'node:fs';
import { replaceStagedFileSync } from './atomic-file';
import path from 'node:path';
import { broadcastSse } from './bridge/sse';
import { isSameRemovalPath, reconcileProjectsRegistry, validateProjectsRegistry } from '../src/features/projects/projects';

export interface OpenPiViewerStorageData {
  version: number;
  connectConfig?: Record<string, unknown> | null;
  uiPreferences?: Record<string, unknown> | null;
  projects?: Record<string, unknown> | null;
  sessions?: Record<string, unknown> | null;
  profileSnapshots?: Record<string, unknown> | null;
  githubPat?: string | null;
  voiceCredentials?: Array<{ provider: string; endpoint: string; apiKey: string }> | null;
  [key: string]: unknown;
}

const DEFAULT_STORAGE_DATA: OpenPiViewerStorageData = {
  version: 1,
  connectConfig: null,
  uiPreferences: null,
  projects: null,
  sessions: null,
  profileSnapshots: null,
  githubPat: null,
};

let customStorageFilePath: string | null = null;

export function setStorageFilePathForTest(filePath: string | null): void {
  customStorageFilePath = filePath;
}

export function resolveStorageFilePath(): string {
  if (customStorageFilePath) {
    return customStorageFilePath;
  }
  if (process.env.PI_VIEWER_CONFIG_PATH && process.env.PI_VIEWER_CONFIG_PATH.trim()) {
    return path.resolve(process.env.PI_VIEWER_CONFIG_PATH.trim());
  }
  return path.resolve(process.cwd(), 'open-pi-viewer.json');
}

function sanitizeVoiceKeys(data: OpenPiViewerStorageData): OpenPiViewerStorageData {
  const prefs = data.uiPreferences;
  if (!prefs || typeof prefs !== 'object' || !prefs.speech || typeof prefs.speech !== 'object' || Array.isArray(prefs.speech)) return data;
  const { openAiApiKey, compatibleSttApiKey, ...speech } = prefs.speech as Record<string, unknown>;
  if (openAiApiKey === undefined && compatibleSttApiKey === undefined) return data;
  return { ...data, uiPreferences: { ...prefs, speech } };
}

export function sanitizeStorageForClient(data: OpenPiViewerStorageData): OpenPiViewerStorageData {
  const sanitized = sanitizeVoiceKeys(data);
  const { voiceCredentials, githubPat, ...clientData } = sanitized;
  return { ...clientData, githubPatConfigured: typeof githubPat === 'string' && !!githubPat.trim() } as OpenPiViewerStorageData;
}

/**
 * Loads the storage data from open-pi-viewer.json.
 * If file does not exist, returns safe defaults.
 */
export function loadViewerStorage(): OpenPiViewerStorageData {
  return readViewerStorage(true);
}

function readViewerStorage(persistCleanup: boolean): OpenPiViewerStorageData {
  const filePath = resolveStorageFilePath();
  if (!fs.existsSync(filePath)) {
    return { ...DEFAULT_STORAGE_DATA };
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_STORAGE_DATA };
    }
    const original = { ...DEFAULT_STORAGE_DATA, ...parsed, version: typeof parsed.version === 'number' ? parsed.version : 1 };
    const cleaned = sanitizeVoiceKeys(original);
    if (persistCleanup && cleaned !== original) fs.writeFileSync(filePath, JSON.stringify(cleaned, null, 2), 'utf8');
    return cleaned;
  } catch (error) {
    throw new Error('Unable to load or clean viewer storage');
  }
}

function reconcileProjectWrite(current: unknown, incoming: unknown): unknown {
  const hasHistory = (value: unknown) => value !== null && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'removals');
  // Leave legacy writes (including null resets) and unrelated keys unchanged.
  if (!hasHistory(current) && !hasHistory(incoming)) return incoming;

  const persisted = validateProjectsRegistry(current ?? { projects: [], activeProjectId: null });
  const proposed = validateProjectsRegistry(incoming === null ? { projects: [], activeProjectId: null } : incoming);
  if (!persisted.valid || !proposed.valid) throw new Error('Invalid projects registry with removal history');

  const seen = new Map<string, string>();
  for (const registry of [persisted.registry, proposed.registry]) {
    const ids = new Set<string>();
    const paths: string[] = [];
    for (const { id, path } of registry.projects) {
      if (ids.has(id)) throw new Error('Duplicate project ID in projects registry');
      if (paths.some((previous) => isSameRemovalPath(previous, path))) throw new Error('Duplicate project path in projects registry');
      paths.push(path);
      ids.add(id);
      const previous = seen.get(id);
      if (previous && !isSameRemovalPath(previous, path)) throw new Error('Conflicting project paths for the same ID');
      seen.set(id, path);
    }
    for (const { id, path } of registry.removals ?? []) {
      const previous = seen.get(id);
      if (previous && !isSameRemovalPath(previous, path)) throw new Error('Conflicting project paths for the same ID');
      if (ids.has(id)) throw new Error('Project is both registered and removed');
      seen.set(id, path);
    }
  }

  // A stale client cannot delete an entry merely by omitting it. In this mode
  // only an explicit removal marker invalidates the persisted entry.
  const merged = reconcileProjectsRegistry(
    { ...persisted.registry, activeProjectId: null }, proposed.registry, () => true,
  );
  for (const project of persisted.registry.projects) {
    if (merged.projects.some((other) => other.id !== project.id && isSameRemovalPath(other.path, project.path)) &&
        !merged.removals?.some(({ id }) => id === project.id)) {
      throw new Error('Conflicting registrations for the same project path');
    }
  }
  return merged;
}

/**
 * Saves viewer storage data atomically using a temporary file and rename.
 */
export function saveViewerStorage(data: Partial<OpenPiViewerStorageData>): OpenPiViewerStorageData {
  const savesProjects = Object.prototype.hasOwnProperty.call(data, 'projects');
  // Defer cleanup to the atomic write so a rejected project patch leaves the file untouched.
  const current = savesProjects ? readViewerStorage(false) : loadViewerStorage();
  const projectPatch = savesProjects
    ? { projects: reconcileProjectWrite(current.projects, data.projects) as OpenPiViewerStorageData['projects'] }
    : {};
  const updated: OpenPiViewerStorageData = sanitizeVoiceKeys({
    ...current,
    ...data,
    ...projectPatch,
    // Preserve existing voiceCredentials unless explicitly overridden by internal storage calls
    voiceCredentials: data.voiceCredentials !== undefined ? data.voiceCredentials : current.voiceCredentials,
    version: 1,
  });

  const filePath = resolveStorageFilePath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const tmpPath = `${filePath}.tmp.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmpPath, JSON.stringify(updated, null, 2), 'utf8');
  replaceStagedFileSync(tmpPath, filePath);

  // Broadcast sanitized update via SSE so open clients can stay synchronized without seeing credentials
  try {
    broadcastSse('viewer://storage_updated', sanitizeStorageForClient(updated));
  } catch {
    // SSE broadcast is best-effort
  }

  return updated;
}

export function patchSpeechPreferences(patch: unknown): OpenPiViewerStorageData {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Invalid speech preferences patch');
  const { openAiApiKey, compatibleSttApiKey, ...safePatch } = patch as Record<string, unknown>;
  const current = loadViewerStorage();
  const prefs = current.uiPreferences && typeof current.uiPreferences === 'object' ? current.uiPreferences : {};
  const speech = prefs.speech && typeof prefs.speech === 'object' && !Array.isArray(prefs.speech) ? prefs.speech : {};
  return saveViewerStorage({ uiPreferences: { ...prefs, speech: { ...speech, ...safePatch } } });
}

/**
 * Updates a specific key in the viewer storage (e.g. 'uiPreferences', 'projects').
 */
export function updateViewerStorageKey(
  key: keyof OpenPiViewerStorageData,
  value: unknown
): OpenPiViewerStorageData {
  return saveViewerStorage({ [key]: value });
}
