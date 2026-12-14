import { isSameProjectPath, normalizeProjectPath, validateProjectsRegistry } from '@core/project-registry';
import type { ProjectItem, ProjectsRegistry } from '@core/project-registry';
import { isWebShim } from '@infra/web-oauth-access';

export {
  isSameProjectPath,
  isSameRemovalPath,
  normalizeProjectPath,
  reconcileProjectsRegistry,
  validateProjectsRegistry,
  wasProjectPathRemoved,
} from '@core/project-registry';
export type { ProjectItem, ProjectsRegistry } from '@core/project-registry';

export const PROJECTS_STORAGE_KEY = 'pi_viewer_projects';

export interface ProjectsLoadResult {
  registry: ProjectsRegistry;
  warning?: string;
}

export interface ProjectsSaveResult {
  success: boolean;
  error?: string;
}

function generateProjectId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `proj-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * Extracts directory name from Windows (C:\foo\bar, C:/foo/bar) and POSIX (/home/user/project) paths,
 * handling trailing slashes cleanly.
 */
export function deriveProjectBasename(path: string): string {
  if (!path) return '';
  const trimmed = path.trim().replace(/\\/g, '/');
  if (!trimmed) return '';

  if (trimmed === '/') return '/';

  const stripped = trimmed.replace(/\/+$/, '');
  if (!stripped) return '';

  if (/^[a-zA-Z]:$/.test(stripped)) {
    return stripped;
  }

  const parts = stripped.split('/');
  return parts[parts.length - 1] || '';
}

/**
 * Returns project customName if present, otherwise directory basename or 'Project' fallback.
 */
export function getProjectDisplayName(project: ProjectItem): string {
  return project.customName?.trim() || deriveProjectBasename(project.path) || 'Project';
}

/**
 * Extracts 1-2 uppercase characters for square tile avatar (e.g. "pi-viewer" -> "PV", "my project" -> "MP", "App" -> "AP" or "A").
 */
export function getProjectMonogram(name: string): string {
  if (!name) return '';
  const trimmed = name.trim();
  if (!trimmed) return '';

  const words = trimmed.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.length >= 2) {
    return (words[0].charAt(0) + words[1].charAt(0)).toUpperCase();
  }
  if (words.length === 1) {
    return words[0].slice(0, 2).toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}

export function findProjectByCwd(
  projects: ProjectItem[],
  cwd?: string | null
): ProjectItem | undefined {
  if (!cwd) return undefined;
  return projects.find((p) => isSameProjectPath(p.path, cwd));
}

function createInitialRegistry(fallbackCwd?: string): ProjectsRegistry {
  if (!fallbackCwd) {
    return { projects: [], activeProjectId: null };
  }
  const norm = normalizeProjectPath(fallbackCwd);
  if (!norm) {
    return { projects: [], activeProjectId: null };
  }
  const now = new Date().toISOString();
  const initialProject: ProjectItem = {
    id: generateProjectId(),
    path: norm,
    createdAt: now,
    lastOpenedAt: now,
  };
  return {
    projects: [initialProject],
    activeProjectId: initialProject.id,
  };
}

/**
 * Reads from localStorage, catching throws honestly.
 * Seeds from fallbackCwd when no usable registry was saved, not when a saved registry is intentionally empty.
 */
export function loadProjectsRegistry(
  storage?: Storage | null,
  fallbackCwd?: string,
): ProjectsLoadResult {
  let store: Storage | null = null;
  try {
    store =
      storage !== undefined
        ? storage
        : typeof window !== 'undefined'
          ? window.localStorage
          : null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      registry: createInitialRegistry(fallbackCwd),
      warning: `Storage access failed: ${msg}`,
    };
  }

  if (!store) {
    return {
      registry: createInitialRegistry(fallbackCwd),
    };
  }

  let raw: string | null = null;
  try {
    raw = store.getItem(PROJECTS_STORAGE_KEY);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      registry: createInitialRegistry(fallbackCwd),
      warning: `Failed to read projects registry from storage: ${msg}`,
    };
  }

  if (raw === null || raw === undefined) {
    return {
      registry: createInitialRegistry(fallbackCwd),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      registry: createInitialRegistry(fallbackCwd),
      warning: `Corrupted projects registry in storage (${msg}); reset to defaults`,
    };
  }

  const validation = validateProjectsRegistry(parsed);
  const preserveRemovals = typeof window === 'undefined' || isWebShim();
  if (!preserveRemovals) delete validation.registry.removals;
  if (!validation.registry.projects.length && fallbackCwd &&
      (!preserveRemovals || (!validation.valid && !validation.registry.removals?.length))) {
    return {
      registry: createInitialRegistry(fallbackCwd),
      ...(validation.warning ? { warning: validation.warning } : {}),
    };
  }

  return {
    registry: validation.registry,
    ...(validation.warning ? { warning: validation.warning } : {}),
  };
}

let pendingProjectsWrite: Promise<unknown> = Promise.resolve();
let pendingProjectsWriteCount = 0;

/** Keep whole-registry writes (including startup migration) in call order within this viewer. */
export function queueProjectsWrite<T>(write: () => Promise<T>): Promise<T> {
  if (!isWebShim()) return write();
  pendingProjectsWriteCount++;
  const result = pendingProjectsWrite.then(write);
  const settled = result.catch(() => {});
  // Registered before any waiter, so the count drops before waiters resume.
  void settled.then(() => { pendingProjectsWriteCount--; });
  pendingProjectsWrite = settled;
  return result;
}

/**
 * True while a registry write from this viewer has not reached the server. A storage
 * broadcast received meanwhile can carry a project list older than local state.
 */
export function hasPendingProjectsWrites(): boolean {
  return pendingProjectsWriteCount > 0;
}

/**
 * Validates and saves to localStorage, catching any errors honestly.
 */
export function saveProjectsRegistry(
  registry: ProjectsRegistry,
  storage?: Storage | null
): ProjectsSaveResult {
  const validation = validateProjectsRegistry(registry);
  if (!validation.valid) {
    return {
      success: false,
      error: validation.warning || 'Invalid projects registry',
    };
  }

  let store: Storage | null = null;
  try {
    store =
      storage !== undefined
        ? storage
        : typeof window !== 'undefined'
          ? window.localStorage
          : null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      error: `Storage access failed: ${msg}`,
    };
  }

  if (!store) {
    return {
      success: false,
      error: 'Storage unavailable; cannot persist projects registry',
    };
  }

  try {
    store.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(validation.registry));
    // Fire-and-forget sync to server viewer storage
    if (typeof window !== 'undefined') {
      const owner = window;
      void queueProjectsWrite(async () => {
        const { updateViewerStorageKeyPi } = await import('@infra/viewer-storage');
        if (globalThis.window === owner) await updateViewerStorageKeyPi('projects', validation.registry);
      }).catch(() => {});
    }
    return { success: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      error: `Failed to persist projects registry to storage: ${msg}`,
    };
  }
}

export interface AddProjectOptions {
  activate?: boolean;
}

/**
 * If project with same path exists, activates it (when options.activate !== false) and returns isNew: false.
 * Otherwise, appends new ProjectItem, sets active (when options.activate !== false), and returns isNew: true.
 * When options.activate is false, existing activeProjectId is preserved without hijacking.
 */
export function addProject(
  registry: ProjectsRegistry,
  path: string,
  customName?: string,
  options?: AddProjectOptions
): { registry: ProjectsRegistry; project: ProjectItem; isNew: boolean } {
  const normalizedPath = normalizeProjectPath(path);
  const existingIndex = registry.projects.findIndex((p) =>
    isSameProjectPath(p.path, normalizedPath)
  );

  const now = new Date().toISOString();
  const trimmedName = customName?.trim() || undefined;
  const shouldActivate = options?.activate ?? true;

  if (existingIndex >= 0) {
    const existing = registry.projects[existingIndex];
    const updatedProject: ProjectItem = {
      ...existing,
      ...(shouldActivate ? { lastOpenedAt: now } : {}),
      ...(trimmedName ? { customName: trimmedName } : {}),
    };
    const updatedProjects = [...registry.projects];
    updatedProjects[existingIndex] = updatedProject;
    return {
      registry: {
        ...registry,
        projects: updatedProjects,
        activeProjectId: shouldActivate
          ? updatedProject.id
          : (registry.activeProjectId ?? updatedProject.id),
      },
      project: updatedProject,
      isNew: false,
    };
  }

  const newProject: ProjectItem = {
    id: generateProjectId(),
    path: normalizedPath,
    ...(trimmedName ? { customName: trimmedName } : {}),
    createdAt: now,
    lastOpenedAt: now,
  };

  return {
    registry: {
      ...registry,
      projects: [...registry.projects, newProject],
      activeProjectId: shouldActivate
        ? newProject.id
        : (registry.activeProjectId ?? newProject.id),
    },
    project: newProject,
    isNew: true,
  };
}

/**
 * Removes project. If active project was removed, activates the first remaining project or null.
 */
export function removeProject(
  registry: ProjectsRegistry,
  id: string,
  recordRemoval = true,
): { registry: ProjectsRegistry; removedProject?: ProjectItem } {
  const removedProject = registry.projects.find((p) => p.id === id);
  const remainingProjects = registry.projects.filter((p) => p.id !== id);

  let activeProjectId = registry.activeProjectId;
  if (activeProjectId === id) {
    activeProjectId = remainingProjects.length > 0 ? remainingProjects[0].id : null;
  } else if (
    activeProjectId !== null &&
    !remainingProjects.some((p) => p.id === activeProjectId)
  ) {
    activeProjectId = remainingProjects.length > 0 ? remainingProjects[0].id : null;
  }

  return {
    registry: {
      ...registry,
      projects: remainingProjects,
      activeProjectId,
      ...(recordRemoval && removedProject && !registry.removals?.some((removal) => removal.id === id)
        ? { removals: [...(registry.removals ?? []), { id, path: removedProject.path }] }
        : {}),
    },
    removedProject,
  };
}

/**
 * Updates customName. Trims; if empty, sets customName: undefined.
 */
export function updateProjectName(
  registry: ProjectsRegistry,
  id: string,
  customName: string
): ProjectsRegistry {
  const trimmed = customName.trim();
  const updatedProjects = registry.projects.map((p) => {
    if (p.id === id) {
      if (trimmed.length > 0) {
        return { ...p, customName: trimmed };
      }
      const copy = { ...p };
      delete copy.customName;
      return copy;
    }
    return p;
  });

  return {
    ...registry,
    projects: updatedProjects,
  };
}

/**
 * Sets activeProjectId and updates lastOpenedAt.
 */
export function setActiveProject(
  registry: ProjectsRegistry,
  id: string
): ProjectsRegistry {
  const targetExists = registry.projects.some((p) => p.id === id);
  if (!targetExists) {
    return registry;
  }

  const now = new Date().toISOString();
  const updatedProjects = registry.projects.map((p) =>
    p.id === id ? { ...p, lastOpenedAt: now } : p
  );

  return {
    ...registry,
    projects: updatedProjects,
    activeProjectId: id,
  };
}

export interface ProjectStatusInfo {
  connectionState: import('@core/types/connection').ConnectionState;
  agentActivity: import('@core/types/messages').AgentActivity;
  isBusy?: boolean;
  jobCount?: number;
}

export function getProjectActivity(state: import('@core/types/chat-state').ChatSessionState): ProjectStatusInfo {
  return {
    connectionState: state.connectionStatus,
    agentActivity: state.agentActivity,
    jobCount: Object.values(state.jobsBySession ?? {}).reduce((total, jobs) => total + jobs.length, 0),
    isBusy: (state.connectionStatus === 'connected' && (
      state.agentActivity === 'busy'
      || state.subagents.some(task => task.status === 'running' || task.status === 'queued' || task.status === 'waiting')
    )) || Object.values(state.jobsBySession ?? {}).some(jobs => jobs.length > 0),
  };
}

export interface SelectProjectDecision {
  action: 'noop' | 'apply';
  registry: ProjectsRegistry;
  path?: string;
}

/**
 * Decides the outcome of selecting a project in the dock: selecting the already-active
 * project is a no-op. Otherwise the project becomes active and its path should be applied.
 */
export function decideSelectProject(
  registry: ProjectsRegistry,
  project: ProjectItem,
  _isBusy?: boolean
): SelectProjectDecision {
  if (project.id === registry.activeProjectId) {
    return { action: 'noop', registry };
  }
  // Concurrent multi-project sessions allow switching even while an agent is busy in background
  const next = setActiveProject(registry, project.id);
  return { action: 'apply', registry: next, path: project.path };
}

export interface RemoveProjectDecision {
  registry: ProjectsRegistry;
  removedProject?: ProjectItem;
  applyPath?: string;
}

/**
 * Decides the registry after removing a project and whether the newly-active project
 * (when the removed one was active and another project remains) should be applied as
 * the new working directory, mirroring App.tsx's former inline `handleRemoveProject`.
 */
export function decideRemoveProject(
  registry: ProjectsRegistry,
  projectId: string,
  recordRemoval = true,
): RemoveProjectDecision {
  const { registry: next, removedProject } = removeProject(registry, projectId, recordRemoval);
  const wasActive = removedProject?.id === registry.activeProjectId;

  if (!wasActive || !next.activeProjectId) {
    return { registry: next, removedProject };
  }

  const nextActive = next.projects.find((p) => p.id === next.activeProjectId);
  return {
    registry: next,
    removedProject,
    ...(nextActive ? { applyPath: nextActive.path } : {}),
  };
}

/**
 * Merges a local projects registry with a remote projects registry, avoiding duplicates by project path.
 * If a project exists in both, preserves the customName and the most recent lastOpenedAt timestamp.
 */
export function mergeProjectsRegistries(
  local: ProjectsRegistry,
  remote: ProjectsRegistry
): ProjectsRegistry {
  const mergedProjects: ProjectItem[] = [...remote.projects];

  for (const localProj of local.projects) {
    const existingIndex = mergedProjects.findIndex((rp) =>
      isSameProjectPath(rp.path, localProj.path)
    );

    if (existingIndex === -1) {
      mergedProjects.push(localProj);
    } else {
      const existing = mergedProjects[existingIndex];
      const customName = existing.customName || localProj.customName;
      const lastOpenedAt =
        (existing.lastOpenedAt || '') > (localProj.lastOpenedAt || '')
          ? existing.lastOpenedAt
          : localProj.lastOpenedAt;
      mergedProjects[existingIndex] = {
        ...existing,
        customName,
        lastOpenedAt,
      };
    }
  }

  let activeProjectId: string | null = null;
  if (local.activeProjectId) {
    const localActive = local.projects.find((p) => p.id === local.activeProjectId);
    if (localActive) {
      const matched = mergedProjects.find((p) => isSameProjectPath(p.path, localActive.path));
      activeProjectId = matched ? matched.id : null;
    }
  }

  if (!activeProjectId && remote.activeProjectId && mergedProjects.some((p) => p.id === remote.activeProjectId)) {
    activeProjectId = remote.activeProjectId;
  }

  if (!activeProjectId && mergedProjects.length > 0) {
    activeProjectId = mergedProjects[0].id;
  }

  return {
    projects: mergedProjects,
    activeProjectId,
  };
}

