import {
  getViewerStoragePi,
  saveViewerStoragePi,
  updateViewerStorageKeyPi,
  listenViewerStorageUpdatesPi,
  type ViewerStoragePayload,
  githubCredentialPi,
} from '@infra/viewer-storage';
import { UI_PREFERENCES_STORAGE_KEY, loadUiPreferences, validateUiPreferences } from '@infra/preferences';
import { CONFIG_STORAGE_KEY, loadConnectConfig } from '@features/settings/config';
import {
  PROJECTS_STORAGE_KEY,
  loadProjectsRegistry,
  queueProjectsWrite,
  hasPendingProjectsWrites,
  reconcileProjectsRegistry,
  validateProjectsRegistry,
  type ProjectsRegistry,
} from '@features/projects/projects';
import { PI_VIEWER_SESSIONS_STORAGE_KEY, loadAllSessionRecords } from '@core/session';
import {
  PI_VIEWER_SESSION_PROFILE_SNAPSHOTS_STORAGE_KEY,
  loadAllSessionProfileSnapshots,
} from '@features/profiles/lib/sessionProfileSnapshot';
import { GITHUB_PAT_STORAGE_KEY, getSavedGitHubPat } from '@features/projects/github-clone';
import type { ConnectConfig } from '@core/types/connection';
import { isWebShim } from '@infra/web-oauth-access';
import { migrateLegacyProviderCredentials, MOCK_MCP_SERVERS_STORAGE_KEY } from '@infra/bridge';
import { invoke } from '@tauri-apps/api/core';

export interface StorageSyncCallbacks {
  onUiPreferencesUpdated?: (prefs: Record<string, unknown>) => void;
  onConnectConfigUpdated?: (config: Record<string, unknown>) => void;
  onProjectsUpdated?: (projects: Record<string, unknown>) => void;
}

function applyIncomingProjects(projects: Record<string, unknown>, callbacks: StorageSyncCallbacks, addedDuringImport?: Set<string>, keepLocalProjects = false): Record<string, unknown> {
  const storage = window.localStorage;
  const local = loadProjectsRegistry(storage).registry;
  const incoming = validateProjectsRegistry(projects).registry;
  const web = isWebShim();
  if (!web) delete incoming.removals;
  const reconciled: ProjectsRegistry = web
    ? reconcileProjectsRegistry(local, incoming, (project) => keepLocalProjects || (addedDuringImport?.has(project.id) ?? false))
    : {
        ...incoming,
        activeProjectId: incoming.projects.some((project) => project.id === local.activeProjectId)
          ? local.activeProjectId : incoming.activeProjectId,
      };
  storage.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(reconciled));
  const payload = reconciled as unknown as Record<string, unknown>;
  callbacks.onProjectsUpdated?.(payload);
  return payload;
}

/**
 * Initializes bidirectional synchronization between browser localStorage and the server's open-pi-viewer.json.
 * 1. Reads current storage from server.
 * 2. If server has missing sections but client has localStorage data, migrates client data to server.
 * 3. If server has data, updates local storage so existing sync readers remain up-to-date.
 */
export async function initStorageSynchronization(callbacks: StorageSyncCallbacks = {}): Promise<void> {
  if (typeof window === 'undefined') return;

  try {
    const serverStorage = await getViewerStoragePi();
    if (!serverStorage) return;

    const migrationPatch: Partial<ViewerStoragePayload> = {};
    const localLoad = loadUiPreferences(window.localStorage);
    if (localLoad.warning) window.dispatchEvent(new CustomEvent('viewer:preferences_warning', { detail: localLoad.warning }));
    if (serverStorage.uiPreferences) serverStorage.uiPreferences = validateUiPreferences(serverStorage.uiPreferences).preferences as unknown as Record<string, unknown>;

    // 1. UI Preferences
    if (serverStorage.uiPreferences) {
      window.localStorage.setItem(
        UI_PREFERENCES_STORAGE_KEY,
        JSON.stringify(serverStorage.uiPreferences)
      );
      callbacks.onUiPreferencesUpdated?.(serverStorage.uiPreferences);
    } else {
      const localPrefs = loadUiPreferences(window.localStorage).preferences;
      if (localPrefs) {
        migrationPatch.uiPreferences = localPrefs as unknown as Record<string, unknown>;
      }
    }

    // 2. Connect Config
    if (serverStorage.connectConfig) {
      window.localStorage.setItem(
        CONFIG_STORAGE_KEY,
        JSON.stringify(serverStorage.connectConfig)
      );
      callbacks.onConnectConfigUpdated?.(serverStorage.connectConfig);
    } else {
      const localConfig = loadConnectConfig(window.localStorage).config;
      if (localConfig) {
        migrationPatch.connectConfig = localConfig as unknown as Record<string, unknown>;
      }
    }

    // 3. Native startup still applies the server registry immediately, as before.
    const web = isWebShim();
    const remoteProjects = validateProjectsRegistry(serverStorage.projects).registry;
    const localProjects = loadProjectsRegistry(window.localStorage).registry;
    const hasRemoteProjects = Boolean(remoteProjects.projects.length || (web && remoteProjects.removals?.length));
    if (!web && remoteProjects.projects.length && serverStorage.projects) {
      serverStorage.projects = applyIncomingProjects(serverStorage.projects, callbacks);
    } else if (!hasRemoteProjects && (localProjects.projects.length || (web && localProjects.removals?.length))) {
      migrationPatch.projects = localProjects as unknown as Record<string, unknown>;
      serverStorage.projects = migrationPatch.projects;
    }

    // 4. Sessions
    if (serverStorage.sessions) {
      window.localStorage.setItem(
        PI_VIEWER_SESSIONS_STORAGE_KEY,
        JSON.stringify(serverStorage.sessions)
      );
    } else {
      const localSessions = loadAllSessionRecords(window.localStorage).records;
      if (localSessions && Object.keys(localSessions).length > 0) {
        migrationPatch.sessions = localSessions as unknown as Record<string, unknown>;
      }
    }

    // 5. Profile Snapshots
    if (serverStorage.profileSnapshots) {
      window.localStorage.setItem(
        PI_VIEWER_SESSION_PROFILE_SNAPSHOTS_STORAGE_KEY,
        JSON.stringify(serverStorage.profileSnapshots)
      );
    } else {
      const localSnapshots = loadAllSessionProfileSnapshots(window.localStorage).snapshots;
      if (localSnapshots && Object.keys(localSnapshots).length > 0) {
        migrationPatch.profileSnapshots = localSnapshots as unknown as Record<string, unknown>;
      }
    }

    // 6. GitHub PAT: web migration removes the legacy copy only after backend acknowledgement.
    const addedDuringImport = new Set<string>();
    if (web) {
      const beforeImport = new Set(loadProjectsRegistry(window.localStorage).registry.projects.map(({ id }) => id));
      await migrateLegacyProviderCredentials(window.localStorage);
      const legacyMcp = window.localStorage.getItem(MOCK_MCP_SERVERS_STORAGE_KEY);
      if (legacyMcp !== null) {
        try {
          const parsed = JSON.parse(legacyMcp);
          const servers = Array.isArray(parsed) ? parsed : parsed?.servers;
          if (Array.isArray(servers)) {
            const result = await invoke<{ imported: boolean }>('import_mcp_servers', { servers });
            if (result?.imported === true && window.localStorage.getItem(MOCK_MCP_SERVERS_STORAGE_KEY) === legacyMcp) window.localStorage.removeItem(MOCK_MCP_SERVERS_STORAGE_KEY);
          }
        } catch { /* Keep the source for retry. */ }
      }
      const localPat = window.localStorage.getItem(GITHUB_PAT_STORAGE_KEY)?.trim();
      if (localPat) {
        try {
          const status = await githubCredentialPi('import_github_credential', localPat);
          if (status?.configured === true && window.localStorage.getItem(GITHUB_PAT_STORAGE_KEY)?.trim() === localPat) {
            window.localStorage.removeItem(GITHUB_PAT_STORAGE_KEY);
          }
        } catch { /* Keep the legacy source for retry. */ }
      }
      delete serverStorage.githubPat;
      for (const { id } of loadProjectsRegistry(window.localStorage).registry.projects) {
        if (!beforeImport.has(id)) addedDuringImport.add(id);
      }
    } else if (serverStorage.githubPat !== undefined && serverStorage.githubPat !== null) {
      if (serverStorage.githubPat) {
        window.localStorage.setItem(GITHUB_PAT_STORAGE_KEY, serverStorage.githubPat);
      } else {
        window.localStorage.removeItem(GITHUB_PAT_STORAGE_KEY);
      }
    } else {
      const localPat = getSavedGitHubPat(window.localStorage);
      if (localPat) {
        migrationPatch.githubPat = localPat;
      }
    }

    // If client had local data to migrate to server, upload it atomically
    if (Object.keys(migrationPatch).length > 0) {
      const saved = await (web && migrationPatch.projects
        ? queueProjectsWrite(() => saveViewerStoragePi({
            ...migrationPatch,
            // A queued user edit may already have superseded the migration snapshot.
            projects: loadProjectsRegistry(window.localStorage).registry as unknown as Record<string, unknown>,
          }))
        : saveViewerStoragePi(migrationPatch));
      if (saved) {
        Object.assign(serverStorage, saved);
      }
    }

    // Reconcile against current local state after all awaits: the user may have
    // removed or re-added a project while startup IPC was in flight.
    if (web && serverStorage.projects) {
      const incoming = validateProjectsRegistry(serverStorage.projects).registry;
      if (incoming.projects.length || incoming.removals?.length || hasRemoteProjects || migrationPatch.projects) {
        serverStorage.projects = applyIncomingProjects(serverStorage.projects, callbacks, addedDuringImport);
      }
    }

    // Broadcast synchronization completion to in-memory state hooks
    window.dispatchEvent(
      new CustomEvent('viewer:storage_synced', { detail: serverStorage })
    );

    // Listen for custom session record save events from core/session
    window.addEventListener('viewer:session_record_saved', (event) => {
      const records = (event as CustomEvent).detail;
      if (records) {
        void updateViewerStorageKeyPi('sessions', records);
      }
    });

    // In Tauri desktop, subscribe to native storage update events emitted by Rust
    void listenViewerStorageUpdatesPi((updated) => {
      handleRemoteStorageUpdate(updated, callbacks);
    });

    // In Web browser, subscribe to SSE forwarded events
    window.addEventListener('viewer://storage_updated', (event) => {
      const detail = (event as CustomEvent)?.detail;
      if (detail) {
        handleRemoteStorageUpdate(detail, callbacks);
      }
    });
  } catch (error) {
    console.warn('[StorageSync] Initialization error:', error);
    window.dispatchEvent(new CustomEvent('viewer:preferences_warning', { detail: 'No se pudieron sincronizar o limpiar las preferencias de voz.' }));
  }
}

/**
 * Handle incoming real-time viewer storage updates received via SSE or broadcast.
 */
export function handleRemoteStorageUpdate(
  updated: ViewerStoragePayload,
  callbacks: StorageSyncCallbacks = {}
): void {
  if (typeof window === 'undefined' || !updated) return;

  if (updated.uiPreferences) {
    const preferences = validateUiPreferences(updated.uiPreferences).preferences as unknown as Record<string, unknown>;
    updated = { ...updated, uiPreferences: preferences };
    window.localStorage.setItem(
      UI_PREFERENCES_STORAGE_KEY,
      JSON.stringify(preferences)
    );
    callbacks.onUiPreferencesUpdated?.(preferences);
  }

  if (updated.connectConfig) {
    const local = loadConnectConfig(window.localStorage).config;
    // Preserve locally active workingDirectory if configured
    const mergedConfig: ConnectConfig = {
      ...(updated.connectConfig as unknown as ConnectConfig),
      workingDirectory: local.workingDirectory || (updated.connectConfig.workingDirectory as string) || '',
    };
    window.localStorage.setItem(
      CONFIG_STORAGE_KEY,
      JSON.stringify(mergedConfig)
    );
    callbacks.onConnectConfigUpdated?.(mergedConfig as unknown as Record<string, unknown>);
  }

  if (updated.projects) {
    // The server broadcasts its whole storage whenever any key is saved, so while a local
    // registry write is in flight this project list can predate it. Keep local projects
    // the server has not seen yet (recorded removals still win); otherwise a just-added
    // project disappears and the active project moves back without reconnecting.
    updated.projects = applyIncomingProjects(updated.projects, callbacks, undefined, isWebShim() && hasPendingProjectsWrites());
  }

  if (updated.sessions) {
    window.localStorage.setItem(
      PI_VIEWER_SESSIONS_STORAGE_KEY,
      JSON.stringify(updated.sessions)
    );
  }

  if (updated.profileSnapshots) {
    window.localStorage.setItem(
      PI_VIEWER_SESSION_PROFILE_SNAPSHOTS_STORAGE_KEY,
      JSON.stringify(updated.profileSnapshots)
    );
  }

  if (isWebShim()) {
    const { githubPat, ...safe } = updated;
    updated = safe as ViewerStoragePayload;
  } else if (updated.githubPat !== undefined) {
    if (updated.githubPat) {
      window.localStorage.setItem(GITHUB_PAT_STORAGE_KEY, updated.githubPat);
    } else {
      window.localStorage.removeItem(GITHUB_PAT_STORAGE_KEY);
    }
  }

  window.dispatchEvent(
    new CustomEvent('viewer:storage_synced', { detail: updated })
  );
}
