import { useCallback, useEffect, useRef, useState } from 'react';
import { pickDirectoryPi } from '@infra/bridge';
import { isWebShim } from '@infra/web-oauth-access';
import { appendProjectOrder, loadProjectOrder, mergeVisibleProjectOrder, saveProjectOrder } from '@features/projects/project-order';
import { getProjectDockGroups, includeHiddenWorktreeRanks } from '@features/projects/project-dock-reorder';
import {
  addProject,
  isSameProjectPath,
  isSameRemovalPath,
  decideRemoveProject,
  decideSelectProject,
  loadProjectsRegistry,
  reconcileProjectsRegistry,
  saveProjectsRegistry,
  updateProjectName,
  validateProjectsRegistry,
  wasProjectPathRemoved,
  type ProjectItem,
  type ProjectsRegistry,
} from '@features/projects/projects';

export interface WebChatSplitLayout {
  leftProjectId: string;
  rightProjectId: string;
  focusedPane: 'left' | 'right';
}

export interface UseProjectsOptions {
  /** config.workingDirectory, read to seed the initial registry and as pickDirectoryPi's default path. */
  workingDirectory: string;
  getPrimaryPath?: (path: string) => string | undefined;
  isProjectVisible?: (path: string) => boolean;
  isBusy: boolean;
  /** Inversion point: the connection cluster owns StartupManager; this hook only calls it. */
  applyWorkingDirectory: (workingDirectory: string) => void;
  /** Optional callback to activate project chat state in multi-project state when a project becomes active. */
  onActivateProject?: (projectId: string) => void;
  /** The web shell owns pane assignments; visible-project selection changes focus without reconnecting. */
  webChatSplit?: {
    layout: WebChatSplitLayout;
    onChange: (layout: WebChatSplitLayout) => void;
    onAssign?: (project: ProjectItem) => void;
  };
}

interface AddProjectForPathOptions {
  activate?: boolean;
  promote?: boolean;
  source?: 'discovery';
}

export interface UseProjectsResult {
  projectsRegistry: ProjectsRegistry;
  projectOrder: string[];
  handleReorderProjects: (visibleOrder: string[]) => void;
  handleSelectProject: (project: ProjectItem, options?: { promote?: boolean }) => void;
  handleAddProject: (pickedPath?: string, customName?: string) => Promise<void>;
  handleRenameProject: (projectId: string, newName: string) => void;
  handleRemoveProject: (projectId: string) => void;
  /**
   * Adds (or re-activates) a project for the given path without switching the
   * connection's working directory. Exposed for the settings panel's save path
   * (handleSaveAndApplySettings in App.tsx, a settings-cluster handler out of this
   * slice's scope) which used to write `projectsRegistry` directly when the user typed a
   * new working directory into the form; now that the registry setter is encapsulated
   * here, this mirrors that exact inline block (addProject + save + setProjectsRegistry,
   * no applyWorkingDirectory call - the settings panel drives its own connection apply).
   * Connection discovery passes `source: 'discovery'` to respect prior removals,
   * and `activate: false` when another project is already active.
   */
  addProjectForPath: (path: string, options?: AddProjectForPathOptions) => ProjectItem | undefined;
}

/**
 * Owns project selection and persistence, reusing `decideSelectProject` and
 * `decideRemoveProject` for registry changes. The optional web split layout
 * determines whether selection focuses an existing pane or assigns a project to it.
 */
export function useProjects({
  workingDirectory,
  getPrimaryPath,
  isProjectVisible,
  isBusy,
  applyWorkingDirectory,
  onActivateProject,
  webChatSplit,
}: UseProjectsOptions): UseProjectsResult {
  const [projectsRegistry, setProjectsRegistry] = useState<ProjectsRegistry>(
    () => loadProjectsRegistry(undefined, workingDirectory).registry
  );

  const projectsRegistryRef = useRef(projectsRegistry);
  projectsRegistryRef.current = projectsRegistry;
  const splitRef = useRef(webChatSplit);
  splitRef.current = webChatSplit;

  const [projectOrder, setProjectOrder] = useState<string[]>(() => isWebShim() ? loadProjectOrder() : []);
  const projectOrderRef = useRef(projectOrder);
  const updateProjectOrder = useCallback((next: string[]) => {
    if (next === projectOrderRef.current) return;
    projectOrderRef.current = next;
    setProjectOrder(next);
    saveProjectOrder(next);
  }, []);
  const handleReorderProjects = useCallback((visibleOrder: string[]) => {
    if (!isWebShim()) return;
    const order = projectOrderRef.current;
    const groupOrder = includeHiddenWorktreeRanks(visibleOrder, order, projectsRegistryRef.current.projects, getPrimaryPath);
    updateProjectOrder(mergeVisibleProjectOrder(order, groupOrder));
  }, [getPrimaryPath, updateProjectOrder]);
  const rankProject = useCallback((project: ProjectItem, previousProjects: ProjectItem[]) => {
    if (!isWebShim()) return;
    const order = projectOrderRef.current;
    const ranked = new Set(order);
    if (ranked.has(project.id)) return;
    const primary = getPrimaryPath?.(project.path);
    if (primary && previousProjects.some(member => {
      if (!ranked.has(member.id)) return false;
      const memberPrimary = getPrimaryPath?.(member.path);
      return isSameProjectPath(member.path, primary) || Boolean(memberPrimary && isSameProjectPath(memberPrimary, primary));
    })) return;

    // Unranked groups already shown in the dock must not fall behind this visit.
    const visible = isProjectVisible ? previousProjects.filter(member => isProjectVisible(member.path)) : previousProjects;
    const anchors = getProjectDockGroups(visible, order, getPrimaryPath)
      .filter(group => !group.some(member => member.id === project.id || ranked.has(member.id)))
      .map(([root]) => root.id);
    updateProjectOrder(appendProjectOrder([...order, ...anchors], project.id));
  }, [getPrimaryPath, isProjectVisible, updateProjectOrder]);

  // Synchronize in-memory registry when storage updates from external or server sync
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleSync = (event: Event) => {
      const detail = (event as CustomEvent)?.detail;
      const prevActive = projectsRegistryRef.current.activeProjectId;
      const incomingRegistry =
        detail && detail.projects
          ? validateProjectsRegistry(detail.projects).registry
          : loadProjectsRegistry(undefined, workingDirectory).registry;

      const web = isWebShim();
      if (!web) delete incomingRegistry.removals;
      const nextRegistry = web
        ? reconcileProjectsRegistry(projectsRegistryRef.current, incomingRegistry)
        : {
            ...incomingRegistry,
            activeProjectId: incomingRegistry.projects.some((project) => project.id === prevActive)
              ? prevActive : incomingRegistry.activeProjectId,
          };
      const effectiveActive = nextRegistry.activeProjectId;

      projectsRegistryRef.current = nextRegistry;
      setProjectsRegistry(nextRegistry);

      if (effectiveActive && effectiveActive !== prevActive) {
        onActivateProject?.(effectiveActive);
      }
    };

    window.addEventListener('viewer:storage_synced', handleSync);
    window.addEventListener('storage', handleSync);

    return () => {
      window.removeEventListener('viewer:storage_synced', handleSync);
      window.removeEventListener('storage', handleSync);
    };
  }, [workingDirectory, onActivateProject]);

  const assignSplitSlot = (projectId: string) => {
    const split = isWebShim() ? splitRef.current : undefined;
    if (!split) return;
    const { layout } = split;
    const visiblePane = layout.leftProjectId === projectId ? 'left' : layout.rightProjectId === projectId ? 'right' : undefined;
    if (visiblePane !== layout.focusedPane) {
      const next: WebChatSplitLayout = visiblePane ? { ...layout, focusedPane: visiblePane }
        : layout.focusedPane === 'left' ? { ...layout, leftProjectId: projectId } : { ...layout, rightProjectId: projectId };
      // Keep later selections in the same render batch based on the new assignment.
      splitRef.current = { ...split, layout: next };
      split.onChange(next);
    }
    return { split, visiblePane };
  };

  const handleSelectProject = useCallback(
    (project: ProjectItem, options?: { promote?: boolean }) => {
      const currentRegistry = projectsRegistryRef.current;
      const split = isWebShim() ? splitRef.current : undefined;
      const registered = currentRegistry.projects.find(p => p.id === project.id);
      if (split && !registered) return;
      const target = split && registered ? registered : project;
      if (options?.promote !== false && registered) rankProject(target, currentRegistry.projects);

      const decision = decideSelectProject(currentRegistry, target, isBusy);
      if (decision.action === 'apply') {
        saveProjectsRegistry(decision.registry);
        projectsRegistryRef.current = decision.registry;
        setProjectsRegistry(decision.registry);
        onActivateProject?.(decision.registry.activeProjectId!);
      }

      const assignment = assignSplitSlot(target.id);
      if (!assignment?.visiblePane && decision.action === 'apply') {
        if (split?.onAssign) split.onAssign(target);
        else applyWorkingDirectory(decision.path!);
      }
    },
    [isBusy, applyWorkingDirectory, onActivateProject, rankProject]
  );

  const handleAddProject = useCallback(
    async (pickedPath?: string, customName?: string) => {
      let targetPath = pickedPath;
      if (!targetPath) {
        const picked = await pickDirectoryPi(workingDirectory);
        if (picked) {
          targetPath = picked;
        }
      }

      if (!targetPath) {
        return;
      }

      const currentRegistry = projectsRegistryRef.current;
      const { registry: nextRegistry, project: addedProj } = addProject(
        currentRegistry,
        targetPath,
        customName
      );
      saveProjectsRegistry(nextRegistry);
      projectsRegistryRef.current = nextRegistry;
      setProjectsRegistry(nextRegistry);

      rankProject(addedProj, currentRegistry.projects);
      onActivateProject?.(addedProj.id);
      const assignment = assignSplitSlot(addedProj.id);
      if (assignment?.split.onAssign) {
        if (!assignment.visiblePane) assignment.split.onAssign(addedProj);
      } else applyWorkingDirectory(addedProj.path);
    },
    [workingDirectory, applyWorkingDirectory, onActivateProject, rankProject]
  );

  const handleRenameProject = useCallback(
    (projectId: string, newName: string) => {
      const currentRegistry = projectsRegistryRef.current;
      const next = updateProjectName(currentRegistry, projectId, newName);
      saveProjectsRegistry(next);
      projectsRegistryRef.current = next;
      setProjectsRegistry(next);
    },
    []
  );

  const handleRemoveProject = useCallback(
    (projectId: string) => {
      const currentRegistry = projectsRegistryRef.current;
      const decision = decideRemoveProject(currentRegistry, projectId, isWebShim());
      saveProjectsRegistry(decision.registry);
      projectsRegistryRef.current = decision.registry;
      setProjectsRegistry(decision.registry);

      if (decision.applyPath && decision.registry.activeProjectId) {
        onActivateProject?.(decision.registry.activeProjectId);
        const split = isWebShim() ? splitRef.current : undefined;
        const replacement = decision.registry.projects.find(project => project.id === decision.registry.activeProjectId);
        if (split?.onAssign && replacement) {
          if (![split.layout.leftProjectId, split.layout.rightProjectId].includes(replacement.id)) split.onAssign(replacement);
        } else applyWorkingDirectory(decision.applyPath);
      }
    },
    [applyWorkingDirectory, onActivateProject]
  );

  const addProjectForPath = useCallback(
    (path: string, options?: AddProjectForPathOptions) => {
      const currentRegistry = projectsRegistryRef.current;
      if (isWebShim() && options?.source === 'discovery' && wasProjectPathRemoved(currentRegistry, path)) {
        return currentRegistry.projects.find((project) => isSameRemovalPath(project.path, path));
      }
      const { registry: nextRegistry, project: addedProj } = addProject(
        currentRegistry,
        path,
        undefined,
        options
      );
      saveProjectsRegistry(nextRegistry);
      projectsRegistryRef.current = nextRegistry;
      setProjectsRegistry(nextRegistry);
      if (options?.activate !== false && options?.promote) rankProject(addedProj, currentRegistry.projects);
      return addedProj;
    },
    [rankProject]
  );

  return {
    projectsRegistry,
    projectOrder,
    handleReorderProjects,
    handleSelectProject,
    handleAddProject,
    handleRenameProject,
    handleRemoveProject,
    addProjectForPath,
  };
}
