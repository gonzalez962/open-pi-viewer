export interface ProjectItem {
  id: string;
  path: string;
  customName?: string;
  createdAt: string;
  lastOpenedAt: string;
}

interface ProjectRemoval {
  id: string;
  path: string;
}

export interface ProjectsRegistry {
  projects: ProjectItem[];
  activeProjectId: string | null;
  removals?: ProjectRemoval[];
}

/**
 * Identify whether a normalized path is a Windows-style path (drive letter or UNC).
 * Windows filesystem paths are case-insensitive, whereas POSIX paths are case-sensitive.
 */
export function isWindowsPath(pathStr: string): boolean {
  if (!pathStr) return false;
  return /^[a-zA-Z]:(\/|$)/.test(pathStr) || /^(\/\/|\\\\)/.test(pathStr);
}

/**
 * Lexical normalization of working directory paths cross-platform:
 * - Trims whitespace
 * - Replaces backslashes with forward slashes
 * - Removes redundant trailing slashes (preserves root like "/" or "C:/")
 * - Normalizes Windows drive letter to uppercase (e.g. c:/ -> C:/)
 *
 * Note: This is client-side lexical normalization. Authoritative canonicalization
 * (symlink resolution, verbatim prefix stripping, actual filesystem casing)
 * is performed on the backend via dunce::canonicalize.
 */
export function normalizeWorkingDirectory(dir: string): string {
  if (!dir) return '';
  let normalized = dir.trim().replace(/\\/g, '/');

  // Strip trailing slashes while preserving root slashes (e.g. "/" or "C:/")
  while (
    normalized.length > 1 &&
    normalized.endsWith('/') &&
    !/^[a-zA-Z]:\/$/.test(normalized)
  ) {
    normalized = normalized.slice(0, -1);
  }

  // Normalize Windows drive letter casing (e.g. c:/ -> C:/)
  if (/^[a-zA-Z]:(\/|$)/.test(normalized)) {
    normalized = normalized[0].toUpperCase() + normalized.slice(1);
  }

  return normalized;
}

/**
 * Uses normalizeWorkingDirectory to ensure consistent path representations.
 */
export function normalizeProjectPath(path: string): string {
  return normalizeWorkingDirectory(path);
}

function mapNetworkPathToPosix(p: string): string {
  if (/^[zZ]:[\\\/]?/i.test(p)) {
    const sub = p.slice(2).replace(/^[\\\/]+/, '').replace(/\\/g, '/');
    return sub ? `/home/hermes/Desarrollos/${sub}` : '/home/hermes/Desarrollos';
  }
  return p;
}

/**
 * Compares normalized paths case-insensitively on Windows and case-sensitively on POSIX,
 * with cross-platform network drive awareness (e.g. Z:\ maps to /home/hermes/Desarrollos).
 */
export function isSameProjectPath(pathA: string, pathB: string): boolean {
  const normA = normalizeProjectPath(pathA);
  const normB = normalizeProjectPath(pathB);
  if (!normA && !normB) return true;
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  if (isWindowsPath(normA) && isWindowsPath(normB)) {
    return normA.toLowerCase() === normB.toLowerCase();
  }
  // Check if one is a network drive (e.g. Z:\...) mapping to Samba share on POSIX
  const isNetA = /^[zZ]:[\\\/]?/i.test(normA);
  const isNetB = /^[zZ]:[\\\/]?/i.test(normB);
  if (isNetA || isNetB) {
    const posixA = mapNetworkPathToPosix(normA);
    const posixB = mapNetworkPathToPosix(normB);
    if (posixA.toLowerCase() === posixB.toLowerCase()) {
      return true;
    }
  }
  return false;
}

/**
 * Validates registry structure with honest fallbacks for invalid items.
 */
export function validateProjectsRegistry(input: unknown): {
  valid: boolean;
  registry: ProjectsRegistry;
  warning?: string;
} {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return {
      valid: false,
      registry: { projects: [], activeProjectId: null },
      warning: 'Projects registry payload must be a non-null object',
    };
  }

  const raw = input as Record<string, unknown>;
  const warnings: string[] = [];

  let rawProjects: unknown[] = [];
  if (!Array.isArray(raw.projects)) {
    warnings.push('Projects registry projects property must be an array');
  } else {
    rawProjects = raw.projects;
  }

  const validProjects: ProjectItem[] = [];
  for (let i = 0; i < rawProjects.length; i++) {
    const item = rawProjects[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      warnings.push(`Project item at index ${i} is not a valid object`);
      continue;
    }

    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id.trim()) {
      warnings.push(`Project item at index ${i} has invalid or missing id`);
      continue;
    }

    if (typeof rec.path !== 'string' || !rec.path.trim()) {
      warnings.push(`Project item at index ${i} has invalid or missing path`);
      continue;
    }

    const normalizedPath = normalizeProjectPath(rec.path);
    if (!normalizedPath) {
      warnings.push(`Project item at index ${i} has empty normalized path`);
      continue;
    }

    const id = rec.id.trim();
    let createdAt =
      typeof rec.createdAt === 'string' && rec.createdAt.trim()
        ? rec.createdAt.trim()
        : '';
    let lastOpenedAt =
      typeof rec.lastOpenedAt === 'string' && rec.lastOpenedAt.trim()
        ? rec.lastOpenedAt.trim()
        : '';

    if (!createdAt) {
      createdAt = new Date().toISOString();
      warnings.push(`Project item '${id}' missing createdAt; defaulted to current timestamp`);
    }
    if (!lastOpenedAt) {
      lastOpenedAt = createdAt;
      warnings.push(`Project item '${id}' missing lastOpenedAt; defaulted to createdAt`);
    }

    let customName: string | undefined = undefined;
    if (typeof rec.customName === 'string') {
      const trimmed = rec.customName.trim();
      if (trimmed.length > 0) {
        customName = trimmed;
      }
    }

    validProjects.push({
      id,
      path: normalizedPath,
      ...(customName ? { customName } : {}),
      createdAt,
      lastOpenedAt,
    });
  }

  const removals: ProjectRemoval[] = [];
  if (raw.removals !== undefined) {
    if (!Array.isArray(raw.removals)) {
      warnings.push('Projects registry removals property must be an array');
    } else {
      for (const item of raw.removals) {
        const id = typeof item?.id === 'string' ? item.id.trim() : '';
        const path = typeof item?.path === 'string' ? normalizeProjectPath(item.path) : '';
        if (!id || !path) {
          warnings.push('Invalid project removal; expected a project id and path');
        } else {
          const previous = removals.find((removal) => removal.id === id);
          if (!previous) removals.push({ id, path });
          else if (!isSameRemovalPath(previous.path, path)) warnings.push('Conflicting paths for the same project removal ID');
        }
      }
    }
  }

  let activeProjectId: string | null = null;
  if (typeof raw.activeProjectId === 'string') {
    const matchingProject = validProjects.find((p) => p.id === raw.activeProjectId);
    if (matchingProject) {
      activeProjectId = raw.activeProjectId;
    } else {
      activeProjectId = validProjects.length > 0 ? validProjects[0].id : null;
      warnings.push(
        `Active project ID '${raw.activeProjectId}' not found in registry; defaulted to ${activeProjectId ? `'${activeProjectId}'` : 'null'}`
      );
    }
  } else if (raw.activeProjectId === null) {
    activeProjectId = null;
  } else if (raw.activeProjectId === undefined) {
    activeProjectId = validProjects.length > 0 ? validProjects[0].id : null;
  } else {
    warnings.push('Invalid activeProjectId type; expected string, null, or undefined');
    activeProjectId = validProjects.length > 0 ? validProjects[0].id : null;
  }

  const valid = warnings.length === 0;
  return {
    valid,
    registry: {
      projects: validProjects,
      activeProjectId,
      ...(removals.length ? { removals } : {}),
    },
    ...(warnings.length > 0 ? { warning: warnings.join('; ') } : {}),
  };
}

// Compare aliases lexically only for web removal; leave ordinary path matching unchanged.
export function isSameRemovalPath(a: string, b: string): boolean {
  const collapse = (path: string) => {
    const normalized = normalizeProjectPath(path);
    const root = normalized.match(/^(?:[a-z]:\/|\/\/[^/]+\/[^/]+(?:\/|$)|\/(?!\/))/i)?.[0];
    if (!root) return normalized;
    const parts: string[] = [];
    for (const part of normalized.slice(root.length).split('/')) {
      if (part === '..') parts.pop();
      else if (part && part !== '.') parts.push(part);
    }
    return root + parts.join('/');
  };
  return isSameProjectPath(collapse(a), collapse(b));
}

export function wasProjectPathRemoved(registry: ProjectsRegistry, path: string): boolean {
  return registry.removals?.some((removal) => isSameRemovalPath(removal.path, path)) ?? false;
}

/** Incoming entries keep precedence except where the removal history proves them stale. */
export function reconcileProjectsRegistry(
  local: ProjectsRegistry,
  incoming: ProjectsRegistry,
  preserveLocal: (project: ProjectItem) => boolean = () => false,
): ProjectsRegistry {
  const allRemovals = new Map([...(incoming.removals ?? []), ...(local.removals ?? [])]
    .map((removal) => [removal.id, removal] as const));
  const removals = [...allRemovals.values()];
  const localRemovalIds = new Set(local.removals?.map(({ id }) => id));
  const incomingRemovalIds = new Set(incoming.removals?.map(({ id }) => id));
  const knowsRemovals = (project: ProjectItem, known: Set<string>) =>
    !allRemovals.has(project.id) && removals.every(({ path, id }) =>
      !isSameRemovalPath(path, project.path) || known.has(id)
    );

  const projects = incoming.projects.filter((project) => knowsRemovals(project, incomingRemovalIds));
  for (const project of local.projects) {
    // Explicit re-add carries the removal history and a fresh ID. Keep it when an older
    // snapshot (even an empty one) has no replacement for that path.
    const readded = wasProjectPathRemoved(local, project.path);
    if ((readded || preserveLocal(project)) && knowsRemovals(project, localRemovalIds) &&
        !projects.some((entry) => isSameRemovalPath(entry.path, project.path))) {
      projects.push(project);
    }
  }

  const present = (id: string | null) => id !== null && projects.some((project) => project.id === id);
  const activeProjectId = present(local.activeProjectId) ? local.activeProjectId
    : present(incoming.activeProjectId) ? incoming.activeProjectId
      : incoming.activeProjectId !== null ? (projects[0]?.id ?? null) : null;

  return { projects, activeProjectId, ...(removals.length ? { removals } : {}) };
}
