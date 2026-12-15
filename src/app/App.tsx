import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  getCustomProvidersPi,
  disconnectPi,
  getSddProfilesPi,
  saveMcpServerPi,
  deleteMcpServerPi,
} from '@infra/bridge';
import { ProjectDock } from '@features/projects/ProjectDock';
import { GitHubCloneJobs } from '@features/projects/components/GitHubCloneJobs';
import { DockerViewAdapter } from './components/DockerViewAdapter';
import { ToolsMenu } from './components/ToolsMenu';
import { ConfirmationModal } from './components/ConfirmationModal';
import { WorktreesModal } from '@features/projects/WorktreesModal';
import { useProjectWorktrees } from '@features/projects/hooks/useProjectWorktrees';
import { worktreeCache } from '@features/projects/worktree-cache';
import type { ThinkingLevel } from '@core/types/models';
import { mapProvidersToArray, resolveModelDefaultThinkingLevel } from '@features/providers/providers';
import { isConfigReady, validateConnectConfig } from '@features/settings/config';
import { canRetryConnection, shouldShowHeaderStatus, StartupManager } from '@features/settings/connection';
import { ChatTranscript, WebChatPane } from './WebChatPane';
import { ComposerControls, ComposerProfileModal } from './ChatComposer';
import { openWebChatLayout, projectIdInSlot, resolveWebChatLayout, WEB_CHAT_SLOTS } from './web-chat-layout';
import {
  formatLocalizedDiagnostic,
  formatLocalizedStatus,
  type TranslationKey,
} from '@shared/i18n';
import { preserveScrollOnPrepend } from '@shared/scroll';
import {
  computeWorkAnimationStyles,
  type AppearancePreferences,
} from '@infra/preferences';
import { PromptMicButton } from '@features/chat/components/PromptMicButton';
import { PendingAttachments } from '@features/chat/components/PendingAttachments';
import { restoreTurnDurations, saveTurnDurations, turnOwner } from '@features/chat/turn-duration';
import { TodoPanel } from '@features/chat/TodoPanel';
import { SubagentActivityModal } from '@features/chat/SubagentActivityModal';
import { SubagentActivityEntry, createSubagentActivityController } from '@features/chat/subagent-activity-modal';
import { parseTodo, todoFromHistory } from '@core/todo';
import {
  calculateContextMetrics,
  buildInsertCodeDraft,
} from '@core/prompt-controls-utils';
import {
  multiProjectChatReducer,
  createInitialMultiProjectState,
  getActiveProjectState,
  INITIAL_STATE,
} from '@core/reducer';
import { getSubagentDetails } from '@core/agent-activity';
import { convertRpcMessageToChatMessage, hydrateChatMessages } from '@core/session';
import { SessionSidebar } from '@features/sessions/SessionSidebar';
import { FileTree } from '@features/workspace/FileTree';
import {
  applyProfileRuntime,
  PROFILE_ACTIVATED_EVENT,
  PROFILE_CLEARED_EVENT,
  type ProfileSummary,
  type ProfileActivationEventDetail,
} from '@core/types/profiles';
import { useProfiles } from '@features/profiles/hooks/useProfiles';
import { applyComposerProfile, useProfileRuntime } from '@features/profiles/hooks/useProfileRuntime';
import {
  loadSessionProfileSnapshot,
  updateSessionProfileSnapshotManualSelection,
} from '@features/profiles/lib/sessionProfileSnapshot';
import {
  TerminalOverlay,
  TerminateConfirmationModal,
  useTerminal,
} from '@features/terminal';

const KanbanModal = React.lazy(() =>
  import('@features/kanban/KanbanModal').then((m) => ({ default: m.KanbanModal }))
);
const GitHubIssuesModal = React.lazy(() =>
  import('@features/github-issues/GitHubIssuesModal').then((m) => ({ default: m.GitHubIssuesModal }))
);
const SettingsView = React.lazy(() =>
  import('@features/settings/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const FileViewerModal = React.lazy(() =>
  import('@features/workspace/FileViewerModal').then((m) => ({ default: m.FileViewerModal }))
);
const FolderPickerModal = React.lazy(() =>
  import('@features/projects/components/FolderPickerModal').then((m) => ({
    default: m.FolderPickerModal,
  }))
);
const DefaultDirectorySetupModal = React.lazy(() =>
  import('@features/projects/components/DefaultDirectorySetupModal').then((m) => ({
    default: m.DefaultDirectorySetupModal,
  }))
);
const GitHubCloneModal = React.lazy(() =>
  import('@features/projects/components/GitHubCloneModal').then((m) => ({
    default: m.GitHubCloneModal,
  }))
);
const GitHubCreateModal = React.lazy(() =>
  import('@features/projects/components/GitHubCreateModal').then((m) => ({
    default: m.GitHubCreateModal,
  }))
);
const ProfilesView = React.lazy(() =>
  import('@features/profiles/ProfilesView').then((m) => ({ default: m.ProfilesView }))
);
const ProvidersView = React.lazy(() =>
  import('@features/providers/ProvidersView').then((m) => ({ default: m.ProvidersView }))
);
const McpView = React.lazy(() =>
  import('@features/mcp/McpView').then((m) => ({ default: m.McpView }))
);
const ExtensionsView = React.lazy(() =>
  import('@features/extensions/ExtensionsView').then((m) => ({ default: m.ExtensionsView }))
);
import { STATUS_CONFIG, type AppStatusState } from '@core/icon-status';
import {
  triggerTauriWindowAttention,
  updateFavicon,
  updateWindowTitle,
} from '@infra/icon-status';
import type { ConnectConfig, ConnectResult } from '@core/types/connection';
import { buildCommandCatalog, filterVisibleCommands } from '@core/commands';
import { useWorkspaceView } from '@features/workspace/hooks/useWorkspaceView';
import { normalizeWorkspaceKey } from '@features/workspace/workspace-cache';
import { useChatScroll } from '@features/chat/hooks/useChatScroll';
import { useSessionEvents } from '@features/chat/hooks/useSessionEvents';
import {
  useExtensionUiDialog,
  type AnsweredQuestionRecord,
} from '@features/chat/hooks/useExtensionUiDialog';
import { ExtensionUiPromptBar } from '@features/chat/components/ExtensionUiPromptBar';
import { usePreferences } from '@features/settings/hooks/usePreferences';
import { useWebPush } from '@features/settings/hooks/useWebPush';
import { useWebPushPrompt } from '@features/settings/hooks/useWebPushPrompt';
import { WebPushInvitation } from '@features/settings/components/WebPushInvitation';
import '@features/settings/components/web-push-invitation.css';
import { isWebShim } from '@infra/web-oauth-access';
import { DEFAULT_NOTIFICATION_PREFERENCES } from '@core/notifications';
import { useConnection, type UseConnectionOptions } from '@features/settings/hooks/useConnection';
import { computeWallpaperStyles } from '@features/settings/wallpaper';
import { useProjects, type WebChatSplitLayout } from '@features/projects/hooks/useProjects';
import {
  findProjectByCwd,
  isSameProjectPath,
  getProjectActivity,
  getProjectDisplayName,
  type ProjectItem,
  type ProjectStatusInfo,
  loadProjectsRegistry,
  wasProjectPathRemoved,
} from '@features/projects/projects';
import { useSessions } from '@features/sessions/hooks/useSessions';
import { usePromptDrafts, usePromptState, type PromptConversation, type PromptReloadOutcome, type PromptReloadRequest } from '@features/chat/hooks/usePromptState';
import { useConversationExport } from '@features/chat/hooks/useConversationExport';
import { ExportToast } from '@features/chat/components/ExportToast';
import { resolveExportTitle } from '@features/chat/conversation-export';
import { useCommandPalette } from '@features/chat/hooks/useCommandPalette';
import { useAutoSpeech } from '@features/chat/hooks/useAutoSpeech';
import { CommandPalettePopover } from '@features/chat/components/CommandPalettePopover';
import { deriveAgentWorkingStatus, getSelectedSessionJobCount, KNOWN_ODD_PHASES } from '@features/chat/agent-working-status';
import { useModels } from '@features/providers/hooks/useModels';
import { useMcpServers } from '@features/mcp/hooks/useMcpServers';
import { usePiResources } from '@features/extensions/hooks/usePiResources';
import {
  determineZenFocusTarget,
  hasActiveModalOrOverlay,
  resolveZenKeyboardAction,
  ZEN_MODE_CONTAINER_CLASS,
} from './zen-mode';
import { MobileNavigation } from './MobileNavigation';
import { ProjectAttentionToast } from './ProjectAttentionToast';
import { useProjectAttentionTimeout } from './useProjectAttentionTimeout';
import { deliverAttentionInView, enqueueAttention, isAttentionEligible, pruneAttention } from './project-attention';
import { playNotificationSound } from '@infra/notifications';
import type { ProjectAttentionEvent } from '@features/chat/session-events';
import { useWebLogoutControl } from './WebLogoutContext';
import {
  DRAWER_ID,
  MOBILE_BREAKPOINT,
  checkIsMobileViewport,
  resolveMobileBrandTitle,
} from './mobile-navigation';

function isProjectVisibleForRanking(path: string): boolean {
  return worktreeCache.classify(path).kind !== 'missing';
}

export const App: React.FC = () => {
  const [multiProjectState, multiDispatch] = useReducer(
    multiProjectChatReducer,
    loadProjectsRegistry(undefined, undefined).registry.activeProjectId,
    createInitialMultiProjectState
  );
  const state = getActiveProjectState(multiProjectState);
  const dispatch = multiDispatch;
  const [splitLayout, setSplitLayout] = useState<WebChatSplitLayout | null>(null);
  const [paneCloseProjectId, setPaneCloseProjectId] = useState<string | null>(null);
  const [webSidebarOpen, setWebSidebarOpen] = useState(true);
  const draftsState = usePromptDrafts();
  const paneStartups = useRef(new Map<string, StartupManager>());
  const paneStartupOptions = useRef<UseConnectionOptions | null>(null);
  const promptReconnects = useRef(new Map<string, {
    isOriginCurrent: () => boolean;
    conversation?: PromptConversation;
  }>());
  useEffect(() => {
    const startups = paneStartups.current;
    return () => {
      startups.forEach(manager => manager.cancel());
      startups.clear();
    };
  }, []);

  // Moved up from its original position (still right after useChatScroll in behavior
  // terms - these are plain derived consts, not hooks, so relocating them earlier has no
  // effect on hook or effect registration order) so `isBusy` is available for useProjects
  // below without forcing useProjects to depend on the reducer directly.
  const isConnected = state.connectionStatus === 'connected';
  const isConnecting = state.connectionStatus === 'connecting';
  const isBusy = state.agentActivity === 'busy';
  const webLogoutControl = useWebLogoutControl();
  const composerReady = isConnected && state.isHydrated && !state.isResetting &&
    (!isWebShim() || Boolean(state.sessionFile && !state.isSwitchingSession));
  const isReadyToSend = composerReady && !isBusy;
  const canQueue = composerReady && isBusy;
  // Offline with nothing in flight: sending a prompt reconnects first (same flow as Retry).
  const canReconnectOnSend = canRetryConnection(state.connectionStatus) && !state.isResetting &&
    (!isWebShim() || !state.isSwitchingSession);
  const { isHighContext } = calculateContextMetrics(state.sessionStats, state.modelInfo, state.availableModels);

  // Separate Settings draft state for connection configuration. settingsDraft's initial
  // value depends on `config`, which now comes from useConnection below, so its
  // declaration moves there too; the other settings-panel state is independent and stays.
  const [todoExpanded, setTodoExpanded] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showDocker, setShowDocker] = useState(false);
  const [showKanban, setShowKanban] = useState(false);
  const [showGitHubIssues, setShowGitHubIssues] = useState(false);
  const [isZenMode, setIsZenMode] = useState(false);
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);
  const mobileMenuToggleRef = useRef<HTMLButtonElement>(null);
  const zenToggleRef = useRef<HTMLButtonElement>(null);
  const floatingExitRef = useRef<HTMLButtonElement>(null);
  const prevZenModeRef = useRef<boolean | undefined>(undefined);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [settingsStorageNotice, setSettingsStorageNotice] = useState<string | null>(null);

  const {
    chatViewportRef,
    showScrollBottom,
    handleViewportScroll,
    handleScrollToBottom,
    pinAndHide,
    scrollToBottomNextFrame,
    pinAndJumpToBottom,
    captureViewport,
  } = useChatScroll({
    messages: state.messages,
    projectId: multiProjectState.activeProjectId,
    sessionId: state.sessionId,
    conversationEpoch: isWebShim() ? state.conversationEpoch : undefined,
    isHydrated: state.isHydrated && !state.isSwitchingSession,
    showSettings,
  });

  // Connection cluster: persisted ConnectConfig, the connection-load storage warning, and
  // the StartupManager instance (attempt lifecycle, coalescing, retry). The onConnect*
  // callbacks are captured once by useConnection at first construction, exactly matching
  // this component's previous mount-frozen closures over `dispatch`/`pinAndJumpToBottom`.
  const {
    config,
    storageWarning,
    setStorageWarning,
    startConnection,
    cancelConnection,
    retryConnection,
    applyConfig,
    applyWorkingDirectory,
  } = useConnection(paneStartupOptions.current = {
    onConnectStart: (cfg: ConnectConfig) => {
      const matched = cfg.workingDirectory
        ? findProjectByCwd(projectsRegistryRef.current.projects, cfg.workingDirectory)
        : undefined;
      const targetProjectId = matched?.id;
      if (isWebShim() && !targetProjectId && cfg.workingDirectory && wasProjectPathRemoved(projectsRegistryRef.current, cfg.workingDirectory)) return;

      if (targetProjectId) {
        const targetState = multiProjectStateRef.current.projects[targetProjectId];
        if (targetState?.connectionStatus === 'connected' && targetState?.isHydrated === true) {
          return;
        }
      }

      dispatch({
        type: 'CONNECT_START',
        targetProjectId,
      });
    },
    onConnectSuccess: (res: ConnectResult) => {
      const matched = res.canonicalCwd
        ? findProjectByCwd(projectsRegistryRef.current.projects, res.canonicalCwd)
        : undefined;
      let targetProjectId = matched?.id;

      if (!targetProjectId && res.canonicalCwd) {
        const shouldActivate = !projectsRegistryRef.current.activeProjectId;
        const discovered = addProjectForPath(res.canonicalCwd, { activate: shouldActivate, source: 'discovery' });
        // A removed cwd has no sidebar session to hydrate; do not route it to another project.
        if (!discovered) return;
        const recheck = findProjectByCwd(
          projectsRegistryRef.current.projects,
          res.canonicalCwd
        );
        targetProjectId = recheck?.id ?? projectsRegistryRef.current.activeProjectId ?? undefined;
      } else if (!targetProjectId) {
        targetProjectId = projectsRegistryRef.current.activeProjectId ?? undefined;
      }

      const promptReconnect = targetProjectId ? promptReconnects.current.get(targetProjectId) : undefined;
      if (promptReconnect && !promptReconnect.isOriginCurrent()) return;
      if (targetProjectId && !promptReconnect) {
        const targetState = multiProjectStateRef.current.projects[targetProjectId];
        if (
          res.activity === undefined &&
          targetState?.isHydrated === true &&
          (targetState.messages.length > 0 || targetState.agentActivity === 'busy')
        ) {
          if (targetState.connectionStatus !== 'connected') {
            dispatch({
              type: 'CONNECT_SUCCESS',
              targetProjectId,
              payload: { model: res.model },
            });
          } else if (res.model && res.model.id && targetState.modelInfo?.id !== res.model.id) {
            dispatch({
              type: 'MODEL_CHANGE_SUCCESS',
              targetProjectId,
              payload: {
                model: res.model,
                thinkingLevel: (res.model.defaultThinkingLevel as ThinkingLevel) ?? null,
                availableThinkingLevels: targetState.availableThinkingLevels,
              },
            });
          }
          return;
        }
      }

      const hydrated = hydrateChatMessages(res.messages ?? []);
      const streaming = isWebShim() && res.streamingMessage && typeof res.streamingMessage === 'object'
        ? convertRpcMessageToChatMessage(res.streamingMessage as Record<string, unknown>, -1) : null;
      const hydrate = () => dispatch({
        type: 'SESSION_READY',
        targetProjectId,
        payload: {
          sessionId: res.sessionId,
          sessionFile: res.sessionFile,
          ...(isWebShim() ? { runtimeId: res.runtimeId } : {}),
          ...(streaming ? { streamingMessage: { ...streaming, isStreaming: true } } : {}),
          messages: hydrated,
          todo: parseTodo((res as ConnectResult & { todo?: unknown }).todo) ?? todoFromHistory(res.messages ?? []),
          model: res.model,
          hasMore: res.hasMore,
          activity: res.activity,
          activeJobs: res.activeJobs,
          ...(isWebShim() ? { gentleMode: matched && res.sessionId && res.sessionFile ? res.gentleMode ?? null : null } : {}),
          detail:
            hydrated.length > 0
              ? `Resumed session (${hydrated.length} messages)`
              : 'Connected to fresh session',
        },
      });
      if (promptReconnect && targetProjectId) {
        // The awaiting submit must see the reducer's new session and epoch before it sends.
        flushSync(hydrate);
        const current = multiProjectStateRef.current.projects[targetProjectId];
        if (current?.isHydrated && !current.isResetting && !current.isSwitchingSession &&
          res.canonicalCwd && res.sessionFile && current.sessionFile === res.sessionFile &&
          current.sessionId === res.sessionId && current.agentActivity !== 'busy') {
          promptReconnect.conversation = {
            projectId: targetProjectId, sessionId: current.sessionId, epoch: current.conversationEpoch,
            target: { cwd: res.canonicalCwd, sessionFile: res.sessionFile, runtimeId: current.runtimeId },
          };
        }
      } else hydrate();
      restorePendingExtensionPrompts({
        cwd: res.canonicalCwd,
        sessionId: res.sessionId,
        sessionFile: res.sessionFile,
        runtimeId: res.runtimeId,
        messages: res.messages,
        pendingExtensionPrompts: res.pendingExtensionPrompts,
      });
    },
    onConnectError: (err: string, cfg?: ConnectConfig) => {
      const matched = cfg?.workingDirectory
        ? findProjectByCwd(projectsRegistryRef.current.projects, cfg.workingDirectory)
        : undefined;
      const targetProjectId = matched?.id;
      if (isWebShim() && !targetProjectId && cfg?.workingDirectory && wasProjectPathRemoved(projectsRegistryRef.current, cfg.workingDirectory)) return;
      const promptReconnect = targetProjectId ? promptReconnects.current.get(targetProjectId) : undefined;
      if (promptReconnect && !promptReconnect.isOriginCurrent()) return;
      dispatch({
        type: 'CONNECT_FAIL',
        targetProjectId,
        payload: { error: err },
      });
    },
    onConfigApplied: (updatedConfig, outcome) => {
      setSettingsDraft(updatedConfig);
      setSettingsError(null);
      setShowSettings(false);
      setSettingsStorageNotice(outcome.settingsStorageNotice);
    },
  });

  // settingsDraft's initial value depends on `config`, now sourced from useConnection above.
  const [settingsDraft, setSettingsDraft] = useState<ConnectConfig>(config);

  // UI preferences (Language & Theme), separate from connection settings.
  // Owns preferences state, the document-language and theme-sync effects,
  // the PreferencesController wiring, and the `t` translate helper.
  const {
    preferences,
    preferencesWarning,
    dismissPreferencesWarning,
    handleThemeChange,
    handleLanguageChange,
    setNotifications,
    setCustomCommands,
    setHiddenCommandIds,
    setDefaultProjectsDirectory,
    setSpeechPreferences,
    appearanceController,
    t,
  } = usePreferences();

  const selectedSessionJobCount = getSelectedSessionJobCount(state);
  const workingStatus = deriveAgentWorkingStatus(state, preferences.language);
  const isIndicatorActive = workingStatus.isWorking || isBusy;

  // Subscribes to effective appearance via central controller for live background & working animation
  const [effectiveAppearance, setEffectiveAppearance] = useState<AppearancePreferences>(() =>
    appearanceController.getEffectiveAppearance()
  );
  useEffect(() => {
    return appearanceController.subscribe((controllerState) => {
      setEffectiveAppearance(controllerState.effectiveAppearance);
    });
  }, [appearanceController]);

  const runtimeWorkStyles = useMemo(
    () => computeWorkAnimationStyles(effectiveAppearance.workAnimation),
    [effectiveAppearance.workAnimation]
  );

  const activeBackground = effectiveAppearance.customBackground;
  const activeWallpaperStyles = useMemo(
    () => computeWallpaperStyles(activeBackground?.image),
    [activeBackground?.image]
  );

  // Slash command catalog (Issue #9 T7): built-ins first (they keep precedence), then the
  // user's custom commands registered in Settings. Shared by the palette and the dispatcher.
  const customCommands = preferences.customCommands;
  const commandCatalog = useMemo(
    () => buildCommandCatalog(customCommands ?? []),
    [customCommands]
  );
  // Commands the user hid in Settings (Issue #9 T8) are left out of the palette and "/help"
  // only; dispatch keeps the full catalog so typing a hidden command still works.
  const hiddenCommandIds = preferences.hiddenCommandIds;
  const visibleCommandCatalog = useMemo(
    () => filterVisibleCommands(commandCatalog, hiddenCommandIds ?? []),
    [commandCatalog, hiddenCommandIds]
  );

  // Projects cluster: registry state and handlers. Real decision logic (already-active/
  // isBusy no-op guard, and whether removing the active project should switch the working
  // directory) lives in the pure decideSelectProject/decideRemoveProject; this hook is
  // thin glue delegating the actual working-directory switch to the connection cluster's
  // applyWorkingDirectory (the inversion this slice exists to make).
  const handleActivateProject = useCallback(
    (projectId: string) => {
      dispatch({ type: 'SET_ACTIVE_PROJECT', payload: { projectId } });
    },
    [dispatch]
  );

  // Per-project attempts use the same resume/persistence logic as the legacy shell.
  // Focusing an already visible slot never invokes an attempt.
  const getPaneStartup = useCallback((projectId: string) => {
    let manager = paneStartups.current.get(projectId);
    if (!manager) {
      manager = new StartupManager();
      paneStartups.current.set(projectId, manager);
    }
    const callbacks = paneStartupOptions.current;
    if (callbacks) manager.updateOptions({ onStart: callbacks.onConnectStart, onSuccess: callbacks.onConnectSuccess, onError: callbacks.onConnectError });
    return manager;
  }, []);
  const ensurePaneProject = useCallback((project: ProjectItem) => {
    const state = multiProjectStateRef.current.projects[project.id];
    if (state?.connectionStatus === 'connecting' || state?.connectionStatus === 'connected' && state.isHydrated) return;
    if (isConfigReady(config)) void getPaneStartup(project.id).start({ ...config, workingDirectory: project.path });
  }, [config, getPaneStartup]);

  const {
    projectsRegistry,
    projectOrder,
    handleReorderProjects,
    handleSelectProject,
    handleAddProject,
    handleRenameProject,
    handleRemoveProject,
    addProjectForPath,
  } = useProjects({
    workingDirectory: config.workingDirectory,
    getPrimaryPath: worktreeCache.getPrimaryPath,
    isProjectVisible: isProjectVisibleForRanking,
    isBusy,
    applyWorkingDirectory,
    onActivateProject: handleActivateProject,
    webChatSplit: splitLayout ? { layout: splitLayout, onChange: setSplitLayout, onAssign: ensurePaneProject } : undefined,
  });

  const layout = resolveWebChatLayout(splitLayout, projectsRegistry.activeProjectId, projectsRegistry.projects);
  const paneCloseProject = layout && WEB_CHAT_SLOTS.some(slot => projectIdInSlot(layout, slot) === paneCloseProjectId)
    ? projectsRegistry.projects.find(project => project.id === paneCloseProjectId)
    : undefined;
  const chatCwd = isWebShim() ? projectsRegistry.projects.find(project => project.id === projectsRegistry.activeProjectId)?.path ?? config.workingDirectory : config.workingDirectory;
  const contextConfig = useMemo(() => chatCwd === config.workingDirectory ? config : { ...config, workingDirectory: chatCwd }, [config, chatCwd]);
  const { viewingFile, openFile, closeFile, fileTreeRefreshTrigger, requestFileTreeRefresh, gitChangesCount, handleGitStatusChange } = useWorkspaceView({
    workingDirectory: chatCwd, refreshInterval: config.fileTreeRefreshInterval,
  });
  const fileOwnerCwd = useRef(chatCwd);
  useEffect(() => {
    if (fileOwnerCwd.current !== chatCwd) {
      closeFile();
      fileOwnerCwd.current = chatCwd;
    }
  }, [chatCwd, closeFile]);
  useEffect(() => {
    if (splitLayout && !layout) setSplitLayout(null);
    if (paneCloseProjectId && !paneCloseProject) setPaneCloseProjectId(null);
  }, [splitLayout, layout, paneCloseProjectId, paneCloseProject]);

  const webPush = useWebPush({
    preferences: preferences.notifications ?? DEFAULT_NOTIFICATION_PREFERENCES,
    language: preferences.language,
    projects: projectsRegistry.projects,
  });

  const webPushPrompt = useWebPushPrompt({
    webPush,
    notificationsEnabled: (preferences.notifications ?? DEFAULT_NOTIFICATION_PREFERENCES).enabled,
    isWeb: isWebShim(),
  });
  const handleSystemNotificationsToggle = async (enabled: boolean) => {
    const result = await (enabled ? webPush.enable() : webPush.disable());
    if (!result.ok && result.status !== 'unsupported' && result.status !== 'unavailable') {
      throw new Error(result.error || t('settings.web_push_error'));
    }
  };

  const handleEnrollBrowser = async () => {
    const result = await webPush.enable();
    if (!result.ok || result.status !== 'subscribed') {
      throw new Error(result.error || t(`settings.web_push_${result.status}`));
    }
  };

  const projectsRegistryRef = useRef(projectsRegistry);
  projectsRegistryRef.current = projectsRegistry;
  const multiProjectStateRef = useRef(multiProjectState);
  multiProjectStateRef.current = multiProjectState;
  const isConversationCurrent = useCallback((projectId: string, sessionId: string | null, epoch: number, runtimeId?: string) => {
    const current = multiProjectStateRef.current.projects[projectId];
    return Boolean(current && current.sessionId === sessionId && (current.conversationEpoch ?? 0) === epoch &&
      (!runtimeId || current.runtimeId === runtimeId));
  }, []);
  const [attentionQueue, setAttentionQueue] = useState<ProjectAttentionEvent[]>([]);
  const [isMobile, setIsMobile] = useState(checkIsMobileViewport);
  const [mobilePromptOptionsOpen, setMobilePromptOptionsOpen] = useState(false);
  const [isPromptRecording, setIsPromptRecording] = useState(false);
  const mobilePromptOptionsExpanded = mobilePromptOptionsOpen || isPromptRecording;
  const secondaryPromptControlsHidden = isMobile && !mobilePromptOptionsExpanded;
  const dismissAttention = useCallback(() => setAttentionQueue(queue => queue.slice(1)), []);
  useProjectAttentionTimeout(attentionQueue[0] ?? null, dismissAttention);

  useEffect(() => {
    const onResize = () => {
      const mobile = checkIsMobileViewport();
      setIsMobile(mobile);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    setAttentionQueue(queue => pruneAttention(queue, {
      projects: projectsRegistry.projects,
      activeProjectId: projectsRegistry.activeProjectId,
      isMobile,
    }));
  }, [projectsRegistry.projects, projectsRegistry.activeProjectId, isMobile]);

  const handleSelectProjectAndSync = useCallback(
    (project: ProjectItem) => {
      setIsMobileNavOpen(false);
      setShowDocker(false);
      handleSelectProject(project);
    },
    [handleSelectProject]
  );

  const handleRemoveProjectAndSync = useCallback(
    (projectId: string) => {
      dispatch({ type: 'REMOVE_PROJECT_STATE', payload: { projectId } });
      handleRemoveProject(projectId);
    },
    [dispatch, handleRemoveProject]
  );

  const [isFolderPickerOpen, setIsFolderPickerOpen] = useState(false);
  const [isGitHubCloneOpen, setIsGitHubCloneOpen] = useState(false);
  const [cloneJobsRefresh, setCloneJobsRefresh] = useState(0);
  const acceptedCloneJobs = useRef(new Set<string>());
  const [isGitHubCreateOpen, setIsGitHubCreateOpen] = useState(false);
  const [isDefaultDirSetupOpen, setIsDefaultDirSetupOpen] = useState(false);
  const [pendingActionAfterDefaultDir, setPendingActionAfterDefaultDir] = useState<'add_project' | 'github_clone' | 'github_create' | null>(null);
  const returnToCloneOnCancelRef = useRef(false);
  const cachedCloneRepoStateRef = useRef<any>(null);
  const addProjectTriggerRef = useRef<HTMLElement | null>(null);
  const gitHubCloneTriggerRef = useRef<HTMLElement | null>(null);
  const gitHubCreateTriggerRef = useRef<HTMLElement | null>(null);

  const handleOpenAddProject = useCallback(() => {
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      addProjectTriggerRef.current = document.activeElement;
    }
    // Close mobile drawer first if open to avoid conflicting modal traps and keep 1 active aria-modal
    if (isMobileNavOpen) {
      setIsMobileNavOpen(false);
    }
    if (!preferences.defaultProjectsDirectory) {
      setPendingActionAfterDefaultDir('add_project');
      setIsDefaultDirSetupOpen(true);
      return;
    }
    setIsFolderPickerOpen(true);
  }, [isMobileNavOpen, preferences.defaultProjectsDirectory]);

  const handleCloseFolderPicker = useCallback(() => {
    setIsFolderPickerOpen(false);
    if (returnToCloneOnCancelRef.current) {
      returnToCloneOnCancelRef.current = false;
      setIsGitHubCloneOpen(true);
      return;
    }
    const trigger = addProjectTriggerRef.current;
    if (trigger && typeof trigger.focus === 'function' && typeof document !== 'undefined' && document.contains(trigger)) {
      if (!trigger.closest?.('[inert], [aria-hidden="true"], .is-closed')) {
        trigger.focus();
      } else if (mobileMenuToggleRef.current && typeof mobileMenuToggleRef.current.focus === 'function') {
        mobileMenuToggleRef.current.focus();
      }
    }
    addProjectTriggerRef.current = null;
  }, []);

  const handleOpenGitHubClone = useCallback(() => {
    cachedCloneRepoStateRef.current = null;
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      gitHubCloneTriggerRef.current = document.activeElement;
    }
    if (isMobileNavOpen) {
      setIsMobileNavOpen(false);
    }
    if (!preferences.defaultProjectsDirectory) {
      setPendingActionAfterDefaultDir('github_clone');
      setIsDefaultDirSetupOpen(true);
      return;
    }
    setIsGitHubCloneOpen(true);
  }, [isMobileNavOpen, preferences.defaultProjectsDirectory]);

  const handleOpenGitHubCreate = useCallback(() => {
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      gitHubCreateTriggerRef.current = document.activeElement;
    }
    if (isMobileNavOpen) {
      setIsMobileNavOpen(false);
    }
    if (!preferences.defaultProjectsDirectory) {
      setPendingActionAfterDefaultDir('github_create');
      setIsDefaultDirSetupOpen(true);
      return;
    }
    setIsGitHubCreateOpen(true);
  }, [isMobileNavOpen, preferences.defaultProjectsDirectory]);

  const handleConfirmDefaultDirectory = useCallback(
    (directory: string) => {
      setDefaultProjectsDirectory(directory);
      setIsDefaultDirSetupOpen(false);
      const pending = pendingActionAfterDefaultDir;
      setPendingActionAfterDefaultDir(null);
      if (pending === 'add_project') {
        setIsFolderPickerOpen(true);
      } else if (pending === 'github_clone') {
        setIsGitHubCloneOpen(true);
      } else if (pending === 'github_create') {
        setIsGitHubCreateOpen(true);
      }
    },
    [pendingActionAfterDefaultDir, setDefaultProjectsDirectory]
  );

  const handleCloseDefaultDirSetup = useCallback(() => {
    setIsDefaultDirSetupOpen(false);
    setPendingActionAfterDefaultDir(null);
    returnToCloneOnCancelRef.current = false;
  }, []);

  const handleCloseGitHubClone = useCallback(() => {
    returnToCloneOnCancelRef.current = false;
    cachedCloneRepoStateRef.current = null;
    setIsGitHubCloneOpen(false);
    const trigger = gitHubCloneTriggerRef.current;
    if (trigger && typeof trigger.focus === 'function' && typeof document !== 'undefined' && document.contains(trigger)) {
      if (!trigger.closest?.('[inert], [aria-hidden="true"], .is-closed')) {
        trigger.focus();
      } else if (mobileMenuToggleRef.current && typeof mobileMenuToggleRef.current.focus === 'function') {
        mobileMenuToggleRef.current.focus();
      }
    }
    gitHubCloneTriggerRef.current = null;
  }, []);

  const handleCloseGitHubCreate = useCallback(() => {
    setIsGitHubCreateOpen(false);
    if (returnToCloneOnCancelRef.current) {
      returnToCloneOnCancelRef.current = false;
      setIsGitHubCloneOpen(true);
      return;
    }
    const trigger = gitHubCreateTriggerRef.current;
    if (trigger && typeof trigger.focus === 'function' && typeof document !== 'undefined' && document.contains(trigger)) {
      if (!trigger.closest?.('[inert], [aria-hidden="true"], .is-closed')) {
        trigger.focus();
      } else if (mobileMenuToggleRef.current && typeof mobileMenuToggleRef.current.focus === 'function') {
        mobileMenuToggleRef.current.focus();
      }
    }
    gitHubCreateTriggerRef.current = null;
  }, []);

  const handleAddProjectRef = useRef(handleAddProject);
  handleAddProjectRef.current = handleAddProject;

  const handleCloneSuccess = useCallback(
    (clonedPath: string) => {
      cachedCloneRepoStateRef.current = null;
      handleAddProjectRef.current(clonedPath);
      handleCloseGitHubClone();
    },
    [handleCloseGitHubClone]
  );

  const handleCloneJobAccepted = useCallback((id: string) => {
    acceptedCloneJobs.current.add(id);
    setCloneJobsRefresh(version => version + 1);
    handleCloseGitHubClone();
  }, [handleCloseGitHubClone]);

  const handleCloneJobSucceeded = useCallback((path: string) => {
    if (projectsRegistryRef.current.projects.some(project => isSameProjectPath(project.path, path))) return;
    void handleAddProjectRef.current(path);
  }, []);

  const handleCreateSuccess = useCallback(
    (result: { path?: string }) => {
      returnToCloneOnCancelRef.current = false;
      if (result.path) {
        handleAddProjectRef.current(result.path);
      }
      handleCloseGitHubCreate();
    },
    [handleCloseGitHubCreate]
  );

  const handleConfirmAddProject = useCallback(
    (folderPath: string, customName?: string) => {
      returnToCloneOnCancelRef.current = false;
      handleAddProject(folderPath, customName);
      handleCloseFolderPicker();
    },
    [handleAddProject, handleCloseFolderPicker]
  );

  const activeDialogCwd = projectsRegistry.projects.find(project => project.id === projectsRegistry.activeProjectId)?.path;
  const durationOwner = turnOwner(activeDialogCwd ?? config.workingDirectory, state.sessionId, state.sessionFile);
  const messagesWithDurations = useMemo(() => restoreTurnDurations(durationOwner, state.messages), [durationOwner, state.messages]);
  useEffect(() => { saveTurnDurations(durationOwner, state.messages); }, [durationOwner, state.messages]);
  const {
    router: extensionDialogs,
    activeDialog,
    pendingCount: dialogPendingCount,
    pendingForProject,
    dialogAdapter,
    canGoBack,
    flowAnswers,
    handleSelect: handleDialogSelect,
    handleMultiSelectSubmit: handleDialogMultiSelectSubmit,
    handleInput: handleDialogInput,
    handleConfirm: handleDialogConfirm,
    handleCancel: handleDialogCancel,
    handleBack,
  } = useExtensionUiDialog({ cwd: activeDialogCwd, sessionId: state.sessionId, sessionFile: state.sessionFile, runtimeId: state.runtimeId });

  const projectStatusMap: Record<string, ProjectStatusInfo & { hasPendingQuestion?: boolean }> = (() => {
    const map: Record<string, ProjectStatusInfo> = {};
    for (const project of projectsRegistry.projects) {
      const projState = multiProjectState.projects[project.id];
      if (projState) {
        map[project.id] = getProjectActivity(projState);
      } else {
        map[project.id] = {
          connectionState: 'disconnected',
          agentActivity: 'idle',
          isBusy: false,
        };
      }
    }
    return Object.fromEntries(Object.entries(map).map(([id, status]) => [id, {
      ...status, hasPendingQuestion: pendingForProject(projectsRegistry.projects.find(project => project.id === id)?.path) > 0,
    }]));
  })();

  const [subagentOpen, setSubagentOpen] = useState(false);
  const [selectedSubagent, setSelectedSubagent] = useState('');
  const subagentDetails = useMemo(() => state.connectionStatus === 'connected' ? getSubagentDetails(state) : [], [state.connectionStatus, state.subagents, state.messages, state.sessionId, state.sessionFile, state.subagentReportsBySession]);
  const subagentContext = useRef({ tasks: subagentDetails, otherDialog: false });
  const subagentController = useRef<ReturnType<typeof createSubagentActivityController> | null>(null);
  if (!subagentController.current) {
    subagentController.current = createSubagentActivityController({
      getTasks: () => subagentContext.current.tasks,
      getOtherDialogOpen: () => subagentContext.current.otherDialog || (typeof document !== 'undefined' && Array.from(document.querySelectorAll('[role="dialog"], .modal-overlay, .terminal-overlay, .prompt-popover, .command-palette-popover')).some(element =>
        !element.closest('.subagent-overlay') &&
        // The closed mobile drawer stays mounted with role="dialog".
        !element.matches(`#${DRAWER_ID}[aria-hidden="true"][inert]`)
      )),
      getActiveElement: () => typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null,
      setOpen: setSubagentOpen,
      selectTask: setSelectedSubagent,
    });
  }
  useEffect(() => {
    const controller = subagentController.current!;
    // Claim Escape before the prompt's document listener; leave Alt+A in bubble.
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') controller.onKeyDown(event);
    };
    const onShortcut = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') controller.onKeyDown(event);
    };
    window.addEventListener('keydown', onEscape, true);
    window.addEventListener('keydown', onShortcut);
    return () => {
      window.removeEventListener('keydown', onEscape, true);
      window.removeEventListener('keydown', onShortcut);
    };
  }, []);
  useEffect(() => {
    subagentController.current?.close(false);
    setSelectedSubagent('');
  }, [state.sessionId, state.sessionFile, projectsRegistry.activeProjectId, state.connectionStatus]);
  useEffect(() => {
    if (!subagentDetails.length) subagentController.current?.close(false);
  }, [subagentDetails]);

  const handleDialogBack = useCallback(
    (
      itemKey: string,
      targetStep?: number,
      currentDraft?: Partial<AnsweredQuestionRecord>
    ) => {
      handleBack(itemKey, targetStep, currentDraft);
    },
    [handleBack]
  );

  // Session-events cluster: SessionEventController wiring (fresh-value mirror refs,
  // dispatch wrapping for the workspace refresh) and the mount effect that registers
  // bridge listeners and starts the automatic connection. Fused in the original code
  // (sessionEventControllerRef.asBridgeListeners() alongside startConnection/
  // cancelConnection) and kept fused here rather than split across a callback, since
  // requestFileTreeRefresh (workspace), setStorageWarning (connection) and
  // startConnection/cancelConnection (connection) all cross feature lines and arrive as
  // injected callbacks - the hook itself imports none of those features.
  const { restoreExtensionPrompts, restorePendingExtensionPrompts } = useSessionEvents({
    config,
    sessionId: state.sessionId,
    projectSessionIds: Object.fromEntries(Object.entries(multiProjectState.projects).map(([id, project]) => [id, project.sessionId])),
    projectConversations: multiProjectState.projects,
    projects: projectsRegistry.projects,
    activeProjectId: projectsRegistry.activeProjectId,
    onAttention: event => {
      const registry = projectsRegistryRef.current;
      const context = { projects: registry.projects, activeProjectId: registry.activeProjectId, isMobile: checkIsMobileViewport() };
      const isVisible = document.visibilityState === 'visible';
      if (!isAttentionEligible(event, context, isVisible)) return false;
      setAttentionQueue(queue => enqueueAttention(queue, event, context));
      return deliverAttentionInView(event, isVisible,
        preferences.notifications ?? DEFAULT_NOTIFICATION_PREFERENCES, () => playNotificationSound('complete'));
    },
    dispatch,
    onWorkspaceChanged: requestFileTreeRefresh,
    onStorageWarning: setStorageWarning,
    startConnection,
    cancelConnection,
    dialogAdapter,
    isConfigReadyFn: isConfigReady,
    onMissingConfiguration: ({ diagnostic, partialConfig }) => {
      setShowSettings(true);
      setSettingsError(diagnostic);
      setSettingsDraft((prev) => ({
        ...prev,
        nodePath: prev.nodePath?.trim() ? prev.nodePath : (partialConfig.nodePath || prev.nodePath),
        piEntrypoint: prev.piEntrypoint?.trim() ? prev.piEntrypoint : (partialConfig.piEntrypoint || prev.piEntrypoint),
        workingDirectory: prev.workingDirectory?.trim() ? prev.workingDirectory : (partialConfig.workingDirectory || prev.workingDirectory),
      }));
    },
  });

  // Explicit retry without replaying prompts. Reports whether a new attempt was started
  // (or one was already running) and, when started, the attempt's real outcome - used by
  // the "/reload" slash command (Issue #9 T6) to tell the user whether it worked.
  const requestRetry = (forPrompt = false): PromptReloadRequest => {
    const projectId = projectsRegistry.activeProjectId;
    if (isConnecting || state.isResetting || (projectId && promptReconnects.current.has(projectId))) return { status: 'busy' };
    const begin = () => {
      dispatch({ type: 'CLEAR_ERROR', ...(isWebShim() && projectId ? { targetProjectId: projectId } : {}) });
      return layout && projectId ? getPaneStartup(projectId).retry(contextConfig) : retryConnection(contextConfig);
    };
    if (!forPrompt || !isWebShim()) return { status: 'started', result: begin() };
    if (!projectId || state.isSwitchingSession) return { status: 'busy' };
    const pending = {
      isOriginCurrent: () => {
        const current = multiProjectStateRef.current.projects[projectId];
        return !current?.isResetting && !current?.isSwitchingSession &&
          isConversationCurrent(projectId, state.sessionId, state.conversationEpoch ?? 0, state.runtimeId);
      },
      conversation: undefined as PromptConversation | undefined,
    };
    promptReconnects.current.set(projectId, pending);
    return { status: 'started', result: begin().then((outcome): PromptReloadOutcome => {
      if (outcome.status !== 'success') return outcome;
      return pending.conversation ? { ...outcome, conversation: pending.conversation } : { status: 'cancelled' };
    }).finally(() => { promptReconnects.current.delete(projectId); }) };
  };

  const handleRetry = () => {
    requestRetry();
  };

  // Sessions-list cluster: loadSessions, the load-on-connect and busy->idle reload
  // effects, and the three session handlers. Real decision logic (the active-session
  // early return, the busy/switching guards, and what happens when a delete or a reset
  // targets the active session) lives in the pure, tested functions in
  // features/sessions/session-actions.ts.
  const {
    handleSelectSession,
    handleDeleteSession,
    handleRenameSession,
    handleNewConversation,
    handleLoadOlderMessages: triggerLoadOlderMessages,
  } = useSessions({
      activeProjectId: projectsRegistry.activeProjectId,
      connectionStatus: state.connectionStatus,
      config: contextConfig,
      isBusy,
      isConnected,
      isConnecting,
      isResetting: state.isResetting,
      isSwitchingSession: state.isSwitchingSession,
      sessionId: state.sessionId,
      sessionFile: state.sessionFile,
      runtimeId: state.runtimeId,
      showSettings,
      setShowSettings,
      dispatch,
      t,
      requestFileTreeRefresh,
      restoreExtensionPrompts,
      pinAndHide,
      scrollToBottomNextFrame,
      startConnection: layout && projectsRegistry.activeProjectId ? async (target, options) => {
        await getPaneStartup(projectsRegistry.activeProjectId!).start(target, options);
      } : startConnection,
    });

  const handleLoadOlderMessages = useCallback(async () => {
    const getViewport = captureViewport();
    const prevScrollHeight = getViewport()?.scrollHeight ?? 0;
    await triggerLoadOlderMessages();
    if (prevScrollHeight > 0) requestAnimationFrame(() => {
      const viewport = getViewport();
      if (viewport) preserveScrollOnPrepend(viewport, prevScrollHeight);
    });
  }, [captureViewport, triggerLoadOlderMessages]);

  // Active session title for export (customTitle wins, falls back to firstMessage)
  const activeSession = useMemo(
    () => state.sessions.find((s) => s.id === state.sessionId),
    [state.sessions, state.sessionId]
  );
  const activeSessionTitle = resolveExportTitle(activeSession);

  const handleToggleZenModeRef = useRef<() => void>(() => {});

  const {
    handleExport,
    toast: exportToast,
    dismissToast: dismissExportToast,
  } = useConversationExport({
    messages: state.messages,
    sessionTitle: activeSessionTitle,
    language: preferences.language,
    dispatch,
  });

  // Prompt cluster: draft text, send/abort, and the Enter-to-send binding. Declared here
  // (rather than near useChatScroll, where it originally lived) because the Issue #9 slash
  // command dispatcher it now owns needs onReload (handleRetry) and onNewConversation
  // (useSessions.handleNewConversation), both declared just above. `pinAndJumpToBottom` is
  // T5a's scroll primitive, injected here rather than imported by the hook itself.
  const promptCanReconnect = !layout && canReconnectOnSend && isConfigReady(contextConfig) &&
    (!isWebShim() || Boolean(projectsRegistry.activeProjectId));
  const {
    prompt,
    setPrompt,
    appendTranscription,
    attachedFiles,
    addAttachedFiles,
    removeAttachedFile,
    handleSend,
    handleAbort,
    handleKeyDown,
  } = usePromptState({
    draftsState,
    globalShortcuts: !layout,
    projectId: projectsRegistry.activeProjectId,
    sessionId: state.sessionId,
    turnTarget: isWebShim() && state.sessionFile && (activeDialogCwd || config.workingDirectory)
      ? { cwd: activeDialogCwd || config.workingDirectory, sessionFile: state.sessionFile, runtimeId: state.runtimeId } : undefined,
    conversationEpoch: state.conversationEpoch,
    isConversationCurrent,
    isReadyToSend,
    isBusy,
    canQueue,
    canReconnect: promptCanReconnect,
    pendingPromptId: state.pendingPromptId,
    dispatch,
    pinAndJumpToBottom,
    messages: state.messages,
    language: preferences.language,
    onNewConversation: handleNewConversation,
    onReload: requestRetry,
    onExport: handleExport,
    onZenToggle: () => handleToggleZenModeRef.current(),
    commands: commandCatalog,
    helpCommands: visibleCommandCatalog,
  });

  // Pure wrapper handing MarkdownContent's per-code-card "Insert into prompt" button a way
  // to append a fenced snippet to the prompt draft (Issue #7); the actual wrap/append logic
  // is core-pure (`buildInsertCodeDraft`).
  const insertCodeIntoPrompt = useCallback(
    (code: string, language?: string) => {
      setPrompt((prev) => buildInsertCodeDraft(prev, code, language));
    },
    [setPrompt]
  );

  // Slash command palette (Issue #9): open/filter/navigation state derived from the live
  // prompt draft. Purely a typing aid at this point — selecting a command autocompletes
  // the draft to "/<name> "; whether that command then runs client-side or is forwarded to
  // Pi as-is is decided by the dispatcher wired into handleSend.
  const commandPalette = useCommandPalette({
    prompt: layout ? '' : prompt,
    setPrompt,
    commands: visibleCommandCatalog,
  });

  // Automatic text-to-speech for assistant responses upon completion.
  // Bound strictly to the React view lifecycle: if the web view is closed/unloaded,
  // no TTS synthesis is dispatched, saving Wyoming voice processing.
  useAutoSpeech({
    messages: state.messages,
    agentActivity: layout ? 'idle' : state.agentActivity,
    sessionId: layout ? null : state.sessionId,
    preferences: preferences.speech,
  });

  // Keep favicon and desktop attention on the coarse application status.
  const appStatus: AppStatusState = useMemo(() => {
    if (activeDialog) {
      return 'waiting';
    }
    if (isBusy) {
      return 'busy';
    }
    if (isConnected) {
      return 'idle';
    }
    if (state.connectionStatus === 'error') {
      return 'error';
    }
    return 'disconnected';
  }, [activeDialog, isBusy, isConnected, state.connectionStatus]);

  const prevStatusRef = useRef<AppStatusState>(appStatus);

  useEffect(() => {
    updateFavicon(appStatus);

    if (
      prevStatusRef.current !== appStatus &&
      (appStatus === 'waiting' || appStatus === 'idle')
    ) {
      void triggerTauriWindowAttention(appStatus);
    }
    prevStatusRef.current = appStatus;
  }, [appStatus]);

  let titleStatus = appStatus;
  let titleLabel = t(STATUS_CONFIG[appStatus].labelKey as TranslationKey);
  if ((appStatus === 'idle' || appStatus === 'busy') && workingStatus.isWorking) {
    // Use display names, not the composer's full text (which can include task steps).
    const subagent = workingStatus.parts?.find(part => part.taskId !== undefined)?.text;
    const tool = workingStatus.runningTools[0];
    if (workingStatus.activityKind === 'waiting') {
      titleStatus = 'waiting';
      titleLabel = subagent ? t('agent_working_status.waiting_subagent', { agent: subagent }) : t('status.waiting');
    } else {
      titleStatus = 'busy';
      const phase = workingStatus.phase;
      const activity = workingStatus.activityKind;
      const label = phase && KNOWN_ODD_PHASES.has(phase)
        ? t(`agent_working_status.phase_${phase}` as TranslationKey)
        : activity === 'thinking' || activity === 'generating'
          ? t(`agent_working_status.${activity}`)
          : (tool || subagent || appStatus === 'idle')
            ? t('agent_working_status.fallback')
            : t('status.busy');
      const names = [tool, subagent].filter(Boolean).join('/');
      titleLabel = names ? `${label} - ${names}` : label;
    }
  }
  useEffect(() => {
    updateWindowTitle(titleStatus, titleLabel);
  }, [titleStatus, titleLabel]);

  const resolveSessionSnapshot = useCallback((targetCwd: string, targetSessionId: string) => {
    return loadSessionProfileSnapshot(targetCwd, targetSessionId).snapshot;
  }, []);

  // Models cluster: thinking-level overrides map, model/thinking-level selection,
  // manual refresh, and the connect-time effect that fetches available models, thinking
  // levels, session stats, custom providers and the thinking-level overrides map.
  const {
    modelThinkingLevels,
    handleSelectModel,
    handleSelectThinkingLevel,
    handleRefreshModels,
    isSessionInitialized,
  } = useModels({
    connectionStatus: layout ? 'disconnected' : state.connectionStatus,
    sessionId: state.sessionId,
    projectId: projectsRegistry.activeProjectId ?? undefined,
    cwd: chatCwd,
    sessionFile: state.sessionFile,
    runtimeId: state.runtimeId,
    modelInfo: state.modelInfo,
    availableModels: state.availableModels,
    dispatch,
    resolveSessionSnapshot,
  });

  // The OAuth helper updates auth.json outside Pi RPC. Its model-list command reads
  // a snapshot, so refreshing it requires replacing this project's idle process.
  const providerRefreshInFlight = useRef(false);
  const providerRefreshPending = useRef(false);
  const handleProviderModelsChanged = useCallback(async () => {
    if (state.connectionStatus !== 'connected') return;
    if (isBusy || providerRefreshInFlight.current) {
      // A login can finish during a response. Refresh once the session is idle.
      providerRefreshPending.current = true;
      return;
    }
    providerRefreshPending.current = false;
    providerRefreshInFlight.current = true;
    try {
      await disconnectPi(config.workingDirectory);
      await startConnection(config, { force: true });
      // Reconnecting the same hydrated session may not trigger useModels' effect.
      await handleRefreshModels();
    } finally {
      providerRefreshInFlight.current = false;
    }
  }, [state.connectionStatus, isBusy, config, startConnection, handleRefreshModels]);

  useEffect(() => {
    if (!isBusy && state.connectionStatus === 'connected' && providerRefreshPending.current) {
      void handleProviderModelsChanged();
    }
  }, [isBusy, state.connectionStatus, handleProviderModelsChanged]);

  // Global MCP servers managed exclusively in Settings (~/.pi/agent/mcp.json)
  const globalMcp = useMcpServers();

  // Global Pi resources managed exclusively in Settings (~/.pi/agent/settings.json)
  const globalPiResources = usePiResources();

  // Profiles hook for project-scoped profile selector & global settings
  const [profileModalProjectId, setProfileModalProjectId] = useState<string | null>(null);
  const closePaneProfileModal = useCallback((projectId: string) => {
    setProfileModalProjectId(current => current === projectId ? null : current);
  }, []);
  const profilesHook = useProfiles({
    cwd: chatCwd,
    availableModels: state.availableModels,
    enabled: !layout || showSettings,
  });

  const { sessionId: profileSessionId, conversationEpoch: profileEpoch, runtimeId: profileRuntimeId } = state;
  const profileProjectId = projectsRegistry.activeProjectId;
  const currentProfileTarget = {
    layout, projectId: profileProjectId, cwd: chatCwd,
    ready: isWebShim() ? isReadyToSend : isConnected && !isBusy,
  };
  const profileTarget = useRef(currentProfileTarget);
  profileTarget.current = currentProfileTarget;
  const isSingleProfileCurrent = useCallback(() => !isWebShim() || Boolean(!profileTarget.current.layout && profileProjectId &&
    profileTarget.current.projectId === profileProjectId && profileTarget.current.cwd === chatCwd &&
    isConversationCurrent(profileProjectId, profileSessionId, profileEpoch ?? 0, profileRuntimeId)),
  [chatCwd, profileProjectId, profileSessionId, profileEpoch, profileRuntimeId, isConversationCurrent]);
  // A selection keeps its original conversation identity but may resolve after the composer becomes busy.
  const isSingleProfileReady = useCallback(() => profileTarget.current.ready && isSingleProfileCurrent(), [isSingleProfileCurrent]);
  const profileRuntime = useProfileRuntime({
    cwd: chatCwd,
    sessionId: state.sessionId,
    isConnected: isConnected && !layout,
    isBusy,
    isSessionInitialized,
    isProfilesLoaded: profilesHook.isProfilesLoaded,
    loadedCwd: profilesHook.loadedCwd,
    effectiveProfile: profilesHook.effectiveProfile,
    isConversationCurrent: isSingleProfileReady,
    availableModels: state.availableModels,
    onSelectModel: handleSelectModel,
    onSelectThinkingLevel: handleSelectThinkingLevel,
  });

  const effectiveModelInfo = useMemo(() => {
    if (state.modelInfo) return state.modelInfo;
    if (chatCwd && state.sessionId) {
      const snap = loadSessionProfileSnapshot(chatCwd, state.sessionId).snapshot;
      if (snap?.modelId) {
        return {
          id: snap.modelId,
          provider: snap.provider || '',
          name: snap.modelId,
        };
      }
    }
    return null;
  }, [state.modelInfo, chatCwd, state.sessionId]);

  const applyManualSetting = async (apply: () => Promise<void>, patch: Parameters<typeof updateSessionProfileSnapshotManualSelection>[2]) => {
    const web = isWebShim();
    const { sessionId, conversationEpoch, runtimeId } = state;
    const projectId = projectsRegistry.activeProjectId;
    const persist = () => {
      profileRuntime.recordManualSelection();
      if (chatCwd && sessionId) updateSessionProfileSnapshotManualSelection(chatCwd, sessionId, patch);
    };
    if (!web) persist();
    try {
      await apply();
      if (web && projectId && isConversationCurrent(projectId, sessionId, conversationEpoch ?? 0, runtimeId)) persist();
    } catch (err) {
      console.warn('Manual runtime setting rejected:', err);
    }
  };
  const handleManualSelectModel = (provider: string, modelId: string) =>
    applyManualSetting(() => handleSelectModel(provider, modelId), { provider, modelId });
  const handleManualSelectThinkingLevel = (level: ThinkingLevel) =>
    applyManualSetting(() => handleSelectThinkingLevel(level), { reasoningEffort: level });

  const handleSelectProfile = useCallback(
    async (profile: ProfileSummary | null) => {
      if (isWebShim()) {
        await profilesHook.selectComposerProfile(profile, profileRuntime.applyProfile);
      } else if (!profile) {
        await profilesHook.handleClearProjectActive();
      } else {
        await profilesHook.handleActivateProfile(profile, 'project');
      }
    },
    [profilesHook, profileRuntime.applyProfile]
  );

  // Profile runtime synchronization: listen for profile activations / clears across
  // PromptControls and Settings ProfilesView and live-apply default_model and
  // default_effort to the connected session without restart.
  useEffect(() => {
    if (typeof window === 'undefined' || layout) return;

    const onProfileActivated = async (e: Event) => {
      const customEvent = e as CustomEvent<ProfileActivationEventDetail>;
      const activatedProfile = customEvent.detail?.profile;
      if (!activatedProfile) return;

      if (isSingleProfileReady()) {
        try {
          await applyComposerProfile(activatedProfile, {
            cwd: chatCwd,
            sessionId: profileSessionId,
            isCurrent: isSingleProfileReady,
            resetManualSelection: profileRuntime.resetManualSelection,
            availableModels: state.availableModels,
            onSelectModel: handleSelectModel,
            onSelectThinkingLevel: handleSelectThinkingLevel,
            persistBeforeApply: !isWebShim(),
          });
        } catch (err) {
          console.warn('Profile activation failed to apply runtime model:', err);
        }
      }

      void profilesHook.refreshProfiles();
    };

    const onProfileCleared = async () => {
      const data = await getSddProfilesPi(chatCwd).catch(() => null);
      if (!isSingleProfileCurrent()) return;
      await profilesHook.refreshProfiles();

      if (data && isSingleProfileReady()) {
        const globalName = data.globalActiveProfile;
        if (globalName) {
          const globalProf =
            data.profiles.find((p) => p.name === globalName && p.scope === 'global') ||
            data.profiles.find((p) => p.name === globalName);
          if (globalProf) {
            try {
              await applyProfileRuntime(globalProf, {
                isConnected: true,
                availableModels: state.availableModels,
                onSelectModel: async (provider, modelId) => {
                  if (isSingleProfileReady()) await handleSelectModel(provider, modelId);
                },
                onSelectThinkingLevel: async level => {
                  if (isSingleProfileReady()) await handleSelectThinkingLevel(level);
                },
              });
            } catch (err) {
              console.warn('Fallback profile activation failed to apply runtime model:', err);
            }
          }
        }
      }
    };

    window.addEventListener(PROFILE_ACTIVATED_EVENT, onProfileActivated);
    window.addEventListener(PROFILE_CLEARED_EVENT, onProfileCleared);

    return () => {
      window.removeEventListener(PROFILE_ACTIVATED_EVENT, onProfileActivated);
      window.removeEventListener(PROFILE_CLEARED_EVENT, onProfileCleared);
    };
  }, [
    layout,
    chatCwd,
    profileSessionId,
    isSingleProfileCurrent,
    isSingleProfileReady,
    state.availableModels,
    handleSelectModel,
    handleSelectThinkingLevel,
    profileRuntime.resetManualSelection,
    profilesHook.refreshProfiles,
  ]);

  const handleOpenSettings = () => {
    setSettingsDraft(config);
    setSettingsError(null);
    setSettingsStorageNotice(null);
    setShowSettings(true);
  };

  const handleToggleSettings = () => {
    setIsMobileNavOpen(false);
    if (showDocker) { setShowDocker(false); handleOpenSettings(); return; }
    if (showSettings) {
      handleCancelSettings();
    } else {
      handleOpenSettings();
    }
  };

  const handleCancelSettings = () => {
    setSettingsDraft(config);
    setSettingsError(null);
    setSettingsStorageNotice(null);
    setShowSettings(false);
  };

  const handleToggleMobileNav = useCallback(() => {
    setIsMobileNavOpen((prev) => !prev);
  }, []);

  const handleCloseMobileNav = useCallback(() => {
    setIsMobileNavOpen(false);
  }, []);

  // Viewport tracking: automatically dismiss open mobile navigation on resize to desktop (>768px)
  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    const handleResize = () => {
      if (!checkIsMobileViewport() && isMobileNavOpen) {
        setIsMobileNavOpen(false);
      }
    };

    if (typeof window.matchMedia === 'function') {
      const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT}px)`);
      const handleMql = (e: MediaQueryListEvent) => {
        if (!e.matches && isMobileNavOpen) {
          setIsMobileNavOpen(false);
        }
      };
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', handleMql);
        return () => mql.removeEventListener('change', handleMql);
      }
    }

    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [isMobileNavOpen]);

  subagentContext.current = {
    tasks: subagentDetails,
    otherDialog: Boolean(paneCloseProject || activeDialog || showSettings || showKanban || showGitHubIssues || viewingFile || profilesHook.isModalOpen || profileModalProjectId || isFolderPickerOpen || isGitHubCloneOpen || isGitHubCreateOpen || isDefaultDirSetupOpen || commandPalette.isOpen || isMobileNavOpen),
  };

  const handleToggleZenMode = useCallback(() => {
    const hasOpenModal = Boolean(
      viewingFile ||
      profilesHook.isModalOpen ||
      isFolderPickerOpen ||
      isGitHubCloneOpen ||
      isGitHubCreateOpen ||
      commandPalette.isOpen ||
      activeDialog ||
      hasActiveModalOrOverlay(typeof document !== 'undefined' ? document : null)
    );
    if (hasOpenModal) {
      return;
    }
    if (showSettings) {
      setShowSettings(false);
    }
    setIsZenMode((prev) => !prev);
  }, [
    showSettings,
    viewingFile,
    profilesHook.isModalOpen,
    commandPalette.isOpen,
    activeDialog,
  ]);
  handleToggleZenModeRef.current = handleToggleZenMode;

  const handleExitZenMode = useCallback(() => {
    setIsZenMode(false);
  }, []);

  useEffect(() => {
    if (prevZenModeRef.current === undefined) {
      prevZenModeRef.current = isZenMode;
      return;
    }

    const prev = prevZenModeRef.current;
    prevZenModeRef.current = isZenMode;

    if (prev === isZenMode) {
      return;
    }

    const hasOpenModal = Boolean(
      viewingFile ||
      profilesHook.isModalOpen ||
      isFolderPickerOpen ||
      isGitHubCloneOpen ||
      showSettings ||
      commandPalette.isOpen ||
      activeDialog ||
      hasActiveModalOrOverlay(typeof document !== 'undefined' ? document : null)
    );

    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const isInputOrTextarea =
      activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement;

    const target = determineZenFocusTarget({
      isZenMode,
      prevZenMode: prev,
      hasOpenModal,
      activeElementIsInputOrTextarea: isInputOrTextarea,
    });

    if (target === 'floating-exit') {
      floatingExitRef.current?.focus();
    } else if (target === 'header-toggle') {
      zenToggleRef.current?.focus();
    }
  }, [
    isZenMode,
    viewingFile,
    profilesHook.isModalOpen,
    showSettings,
    commandPalette.isOpen,
    activeDialog,
  ]);

  useEffect(() => {
    const handleWindowKeyDown = (e: KeyboardEvent) => {
      const hasOpenModal = Boolean(
        viewingFile ||
        profilesHook.isModalOpen ||
        isFolderPickerOpen ||
        isGitHubCloneOpen ||
        showSettings ||
        commandPalette.isOpen ||
        isMobileNavOpen ||
        activeDialog ||
        hasActiveModalOrOverlay(typeof document !== 'undefined' ? document : null)
      );

      const action = resolveZenKeyboardAction(e, {
        isZenMode,
        hasOpenModal,
      });

      if (action === 'toggle') {
        e.preventDefault();
        handleToggleZenMode();
      } else if (action === 'exit') {
        e.preventDefault();
        handleExitZenMode();
      }
    };

    window.addEventListener('keydown', handleWindowKeyDown);
    return () => {
      window.removeEventListener('keydown', handleWindowKeyDown);
    };
  }, [
    isZenMode,
    viewingFile,
    profilesHook.isModalOpen,
    showSettings,
    commandPalette.isOpen,
    isMobileNavOpen,
    activeDialog,
    handleToggleZenMode,
    handleExitZenMode,
  ]);


  const handleSaveAndApplySettings = (e: React.FormEvent) => {
    e.preventDefault();

    // Prevent applying settings during active generation
    if (isBusy) {
      setSettingsError('Cannot apply configuration while response generation is active');
      return;
    }

    // Validate fields before persisting
    const validation = validateConnectConfig(settingsDraft);
    if (!validation.valid || !validation.config) {
      setSettingsError(validation.error || 'Invalid configuration');
      return;
    }

    const validConfig = validation.config;

    if (validConfig.workingDirectory !== config.workingDirectory) {
      setSplitLayout(null);
      addProjectForPath(validConfig.workingDirectory, { promote: true });
    }

    // Display storage failures honestly without crashing; apply configuration and
    // restart connection (saveConnectConfig + notice/warning decision + setConfig +
    // forced StartupManager.start now live in useConnection's applyConfig).
    const outcome = applyConfig(validConfig);
    setSettingsStorageNotice(outcome.settingsStorageNotice);
    setSettingsError(null);
    setShowSettings(false);
  };


  const activeProject = projectsRegistry.projects.find(
    (p) => p.id === projectsRegistry.activeProjectId
  );
  useEffect(() => {
    if (!activeProject) setShowGitHubIssues(false);
  }, [activeProject]);
  const [worktreesOpen, setWorktreesOpen] = useState(false);
  const { isSecondary, classify, getPrimaryPath } = useProjectWorktrees(projectsRegistry.projects, isWebShim(), 0);
  const activeClassification = activeProject ? classify(activeProject.path) : { kind: 'unknown' as const };
  const fallbackPath = activeClassification.kind === 'missing' ? activeClassification.primaryPath : undefined;
  useEffect(() => {
    if (!fallbackPath || isBusy) return;
    const primary = projectsRegistry.projects.find(project => isSameProjectPath(project.path, fallbackPath));
    if (primary) handleSelectProject(primary, { promote: false });
  }, [fallbackPath, isBusy, projectsRegistry.projects, handleSelectProject]);
  const closeWorktrees = useCallback(() => {
    setWorktreesOpen(false);
  }, []);
  const openWorktree = useCallback((path: string) => {
    handleAddProject(path);
    closeWorktrees();
  }, [handleAddProject, closeWorktrees]);
  const activeProjectName = activeProject ? getProjectDisplayName(activeProject) : undefined;
  const eligibleSplitProjects = projectsRegistry.projects.filter(project => classify(project.path).kind !== 'missing');
  const canOpenSplit = Boolean(activeProject && openWebChatLayout(activeProject, eligibleSplitProjects));
  const focusPane = (project: ProjectItem) => {
    if (projectsRegistry.activeProjectId !== project.id) handleSelectProject(project, { promote: false });
  };
  const openSplit = () => {
    if (layout || !activeProject) return;
    const next = openWebChatLayout(activeProject, eligibleSplitProjects);
    if (!next) return;
    setSplitLayout(next);
    const secondary = eligibleSplitProjects.find(project => project.id === next.rightProjectId);
    if (secondary) ensurePaneProject(secondary);
  };
  const confirmPaneClose = () => {
    setPaneCloseProjectId(null);
    if (!layout || !paneCloseProject) return;
    const survivorId = layout.leftProjectId === paneCloseProject.id ? layout.rightProjectId : layout.leftProjectId;
    const survivor = projectsRegistry.projects.find(project => project.id === survivorId);
    if (!survivor) return;
    // Select while both slots still exist: focusing an existing pane never reconnects Pi.
    focusPane(survivor);
    setSplitLayout(null);
  };
  const sidebarOpen = isWebShim() ? webSidebarOpen : state.isSidebarOpen;
  const toggleSidebar = () => {
    if (isWebShim()) setWebSidebarOpen(open => !open);
    else dispatch({ type: 'TOGGLE_SIDEBAR' });
  };
  const kanbanCwd = activeProject?.path ?? config.workingDirectory;

  const terminal = useTerminal({
    activeProjectCwd: activeProject?.path ?? config.workingDirectory ?? null,
    activeProjectName: activeProjectName || 'Project',
  });

  // Localized presentation mappings preserving reducer contracts
  const localizedStatusLabel = formatLocalizedStatus(
    state.connectionStatus,
    state.agentActivity,
    preferences.language
  );

  return (
    <div className={`app-container ${isZenMode ? ZEN_MODE_CONTAINER_CLASS : ''}`}>
      <ProjectAttentionToast
        event={attentionQueue[0] ?? null}
        projects={projectsRegistry.projects}
        activeProjectId={projectsRegistry.activeProjectId}
        isMobile={isMobile}
        locale={preferences.language}
        onDismiss={dismissAttention}
      />
      {activeWallpaperStyles && (
        <div
          className="app-custom-background-layer"
          style={activeWallpaperStyles as React.CSSProperties}
          aria-hidden="true"
        />
      )}
      <header className="app-header" role="banner">
        <div className="header-brand">
          <button
            ref={mobileMenuToggleRef}
            type="button"
            className="btn-mobile-menu-toggle"
            onClick={handleToggleMobileNav}
            title={t('sidebar.toggle')}
            aria-label={t('sidebar.toggle')}
            aria-expanded={isMobileNavOpen}
            aria-controls={DRAWER_ID}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <line x1="3" y1="6" x2="21" y2="6" />
              <line x1="3" y1="12" x2="21" y2="12" />
              <line x1="3" y1="18" x2="21" y2="18" />
            </svg>
          </button>
          <button
            type="button"
            className="btn-sidebar-toggle"
            onClick={toggleSidebar}
            title={t('sidebar.toggle')}
            aria-label={t('sidebar.toggle')}
            aria-expanded={sidebarOpen}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
              <line x1="9" y1="3" x2="9" y2="21" />
            </svg>
          </button>
          <div className="brand-mark" aria-hidden="true">
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="2" y="3" width="20" height="14" rx="2" ry="2" />
              <line x1="8" y1="21" x2="16" y2="21" />
              <line x1="12" y1="17" x2="12" y2="21" />
            </svg>
          </div>
          <div className="brand-text">
            <h1 className="brand-title">
              <span className="brand-title-desktop">{t('app.title')}</span>
              <span
                className="brand-title-mobile"
                title={resolveMobileBrandTitle(activeProjectName, t('app.title'))}
              >
                {resolveMobileBrandTitle(activeProjectName, t('app.title'))}
              </span>
            </h1>
            <span className="brand-version">{t('app.version')}</span>
          </div>
        </div>

        <div className="header-controls">
          {shouldShowHeaderStatus(state.connectionStatus) && (
            <div className="header-status" role="status" aria-live="polite">
              <span
                className={`status-indicator status-${state.connectionStatus}`}
                aria-hidden="true"
              />
              <span className="status-label">{localizedStatusLabel}</span>
            </div>
          )}

          {canRetryConnection(state.connectionStatus) && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={handleRetry}
              disabled={isConnecting || state.isResetting}
              title={t('header.retry_title')}
            >
              {t('action.retry')}
            </button>
          )}

          {isWebShim() && (
            <GitHubCloneJobs
              locale={preferences.language}
              refreshVersion={cloneJobsRefresh}
              acceptedJobs={acceptedCloneJobs.current}
              onSucceeded={handleCloneJobSucceeded}
            />
          )}
          <button
            type="button"
            className="btn-kanban-toggle kanban-toggle"
            disabled={!kanbanCwd}
            onClick={() => setShowKanban(true)}
            title={t('kanban.title')}
            aria-label={t('kanban.title')}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <path d="M9 3v18M15 3v18" />
            </svg>
            <span className="kanban-toggle-text">{t('kanban.title')}</span>
          </button>

          <button
            type="button"
            className={`btn-terminal-toggle ${terminal.isOpen ? 'is-active' : ''}`}
            onClick={terminal.isOpen ? terminal.minimizeTerminal : terminal.openTerminal}
            title={terminal.isOpen ? t('terminal.minimize') : t('terminal.open')}
            aria-label={t('terminal.title')}
            aria-pressed={terminal.isOpen}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <polyline points="4 17 10 11 4 5" />
              <line x1="12" y1="19" x2="20" y2="19" />
            </svg>
            <span className="terminal-toggle-text">{t('terminal.title')}</span>
          </button>

          <ToolsMenu
            buttonRef={zenToggleRef}
            web={isWebShim()}
            locale={preferences.language}
            isZenMode={isZenMode}
            dockerActive={showDocker}
            onToggleZen={handleToggleZenMode}
            onSelectDocker={() => { setShowDocker(true); setShowSettings(false); setIsMobileNavOpen(false); }}
            onSelectGitHubIssues={activeProject ? () => { setIsMobileNavOpen(false); setShowGitHubIssues(true); } : undefined}
            onSelectSplitChat={!layout && !showSettings && !showDocker && canOpenSplit ? openSplit : undefined}
          />
        </div>
      </header>

      {/* Workspace Layout: Navigation Drawer + Main Content */}
      <div className={`app-workspace${layout ? ' has-web-chat-split' : ''}`}>
        <MobileNavigation
          isOpen={isMobileNavOpen}
          onClose={handleCloseMobileNav}
          activeProjectName={activeProjectName}
          locale={preferences.language}
          triggerRef={mobileMenuToggleRef}
          restoreFocusOnClose={!isFolderPickerOpen && !isGitHubCloneOpen && !isGitHubCreateOpen}
        >
          <ProjectDock
            mobileDrawerOpen={isMobileNavOpen}
            projects={isWebShim() ? projectsRegistry.projects.filter(project => classify(project.path).kind !== 'missing') : projectsRegistry.projects}
            isSecondaryWorktree={isWebShim() ? isSecondary : undefined}
            getPrimaryPath={isWebShim() ? getPrimaryPath : undefined}
            activeProjectId={projectsRegistry.activeProjectId}
            connectionState={state.connectionStatus}
            agentActivity={state.agentActivity}
            isBusy={isBusy}
            locale={preferences.language}
            onSelectProject={handleSelectProjectAndSync}
            onAddProject={handleAddProject}
            onRenameProject={handleRenameProject}
            onRemoveProject={handleRemoveProjectAndSync}
            projectStatusMap={projectStatusMap}
            projectOrder={projectOrder}
            onReorderProjects={isWebShim() ? handleReorderProjects : undefined}
            isSettingsOpen={showSettings}
            onOpenSettings={handleToggleSettings}
            onOpenAddProject={handleOpenAddProject}
            onOpenGitHubClone={handleOpenGitHubClone}
            footerControl={webLogoutControl}
          />

          {(sidebarOpen || isMobileNavOpen) && (
            <SessionSidebar
              projectIdentity={JSON.stringify([projectsRegistry.activeProjectId, normalizeWorkspaceKey(chatCwd || '')])}
              projectName={activeProjectName}
              isSecondaryWorktree={Boolean(activeProject && isSecondary(activeProject.path))}
              onOpenWorktrees={() => setWorktreesOpen(true)}
              sessions={state.sessions}
              isLoading={state.isSessionsLoading}
              isSwitching={state.isSwitchingSession}
              error={state.sessionsError}
              activeSessionId={state.sessionId}
              activeSessionFile={state.sessionFile}
              contextualSelection={Boolean(layout)}
              onSelectSession={(session) => {
                setShowDocker(false);
                handleCloseMobileNav();
                handleSelectSession(session);
              }}
              onNewSession={() => {
                setShowDocker(false);
                handleCloseMobileNav();
                handleNewConversation();
              }}
              onDeleteSession={handleDeleteSession}
              onRenameSession={handleRenameSession}
              onClose={() => {
                if (isMobileNavOpen) {
                  handleCloseMobileNav();
                } else {
                  toggleSidebar();
                }
              }}
              locale={preferences.language}
              filesChangesCount={gitChangesCount}
              filesPanel={
                <FileTree
                  key={chatCwd ? normalizeWorkspaceKey(chatCwd) : 'empty'}
                  workingDirectory={chatCwd}
                  locale={preferences.language}
                  onOpenFile={openFile}
                  refreshInterval={config.fileTreeRefreshInterval}
                  refreshTrigger={fileTreeRefreshTrigger}
                  onGitStatusChange={handleGitStatusChange}
                  isAgentWorking={isBusy}
                />
              }
            />
          )}
        </MobileNavigation>

        <main className="workspace-main" role="main">
          {isZenMode && (
            <button
              ref={floatingExitRef}
              type="button"
              className="btn-zen-floating-exit"
              onClick={handleExitZenMode}
              title={t('zen.exit_title')}
              aria-label={t('zen.exit_title')}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3" />
              </svg>
              <span>{t('zen.exit_button')}</span>
            </button>
          )}
          {showDocker && isWebShim() ? <DockerViewAdapter locale={preferences.language} /> : showSettings ? (
            <React.Suspense fallback={<div className="settings-loading-pane">{t('settings.loading')}</div>}>
              <SettingsView
                config={config}
                settingsDraft={settingsDraft}
                setSettingsDraft={setSettingsDraft}
                preferences={preferences}
                onThemeChange={handleThemeChange}
                onLanguageChange={handleLanguageChange}
                onNotificationsChange={setNotifications}
                onSystemNotificationsToggle={handleSystemNotificationsToggle}
                onEnrollBrowser={handleEnrollBrowser}
                webPushStatus={webPush.isSupported ? webPush.status : undefined}
                onCustomCommandsChange={setCustomCommands}
                onHiddenCommandIdsChange={setHiddenCommandIds}
                onDefaultProjectsDirectoryChange={setDefaultProjectsDirectory}
                onSpeechPreferencesChange={setSpeechPreferences}
                appearanceController={appearanceController}
                settingsError={settingsError}
                settingsStorageNotice={settingsStorageNotice}
                isBusy={isBusy}
                onSaveAndApply={handleSaveAndApplySettings}
                onClose={handleCancelSettings}
                t={t}
                activeProfileName={profilesHook.effectiveActiveProfile}
                activeProfileScope={profilesHook.effectiveScope}
                loadCustomProviders={async () =>
                  mapProvidersToArray((await getCustomProvidersPi()).providers || {})
                }
                renderProfiles={(onBackToSettings) => (
                  <React.Suspense fallback={null}>
                    <ProfilesView
                      cwd={config.workingDirectory}
                      availableModels={state.availableModels}
                      isBusy={isBusy}
                      onClose={onBackToSettings}
                    />
                  </React.Suspense>
                )}
                renderProviders={() => (
                  <React.Suspense fallback={null}>
                    <ProvidersView
                      onRefreshModels={handleProviderModelsChanged}
                      t={t}
                      language={preferences.language}
                      isBusy={isBusy}
                    />
                  </React.Suspense>
                )}
                renderMcp={() => (
                  <React.Suspense fallback={null}>
                    <McpView
                      servers={globalMcp.servers}
                      onToggleServer={(server, enabled) => globalMcp.handleToggleServer(server, enabled, 'global')}
                      onToggleAlwaysActive={globalMcp.handleToggleAlwaysActive}
                      onRefresh={globalMcp.refreshServers}
                      onSaveServer={async (payload) => {
                        const res = await saveMcpServerPi({
                          ...payload,
                          scope: 'global',
                          cwd: undefined,
                        });
                        if (res.success) {
                          await globalMcp.refreshServers();
                          return true;
                        }
                        return false;
                      }}
                      onDeleteServer={async (server) => {
                        const res = await deleteMcpServerPi({
                          name: server.name,
                          scope: 'global',
                          cwd: undefined,
                        });
                        if (res.success) {
                          await globalMcp.refreshServers();
                          return true;
                        }
                        return false;
                      }}
                      t={t}
                      language={preferences.language}
                      isBusy={isBusy}
                    />
                  </React.Suspense>
                )}
                renderExtensions={() => (
                  <React.Suspense fallback={null}>
                    <ExtensionsView
                      resources={globalPiResources.resources}
                      onToggleResource={(resource, enabled) => globalPiResources.handleToggleResource(resource, enabled, 'global')}
                      onToggleAlwaysActive={globalPiResources.handleToggleAlwaysActive}
                      onRefresh={globalPiResources.refreshResources}
                      onSaveResource={(payload, original) => globalPiResources.handleSaveResource({ ...payload, scope: 'global', cwd: undefined }, original)}
                      onDeleteResource={globalPiResources.handleDeleteResource}
                      t={t}
                      language={preferences.language}
                      isBusy={isBusy}
                    />
                  </React.Suspense>
                )}
              />
            </React.Suspense>
          ) : (
            <>
              {/* Connection Storage Diagnostic Banner */}
        {storageWarning && (
          <aside className="storage-warning-banner" role="status">
            <span>{formatLocalizedDiagnostic(storageWarning, preferences.language)}</span>
            <button
              type="button"
              className="btn-dismiss"
              onClick={() => setStorageWarning(null)}
              aria-label={t('action.dismiss_warning')}
            >
              ×
            </button>
          </aside>
        )}

        {/* UI Preferences Diagnostic Banner (Globally exposed on startup and runtime) */}
        {preferencesWarning && (
          <aside className="storage-warning-banner" role="status">
            <span>{formatLocalizedDiagnostic(preferencesWarning, preferences.language)}</span>
            <button
              type="button"
              className="btn-dismiss"
              onClick={dismissPreferencesWarning}
              aria-label={t('action.dismiss_warning')}
            >
              ×
            </button>
          </aside>
        )}

        {/* Error Diagnostics Banner */}
        {!layout && state.lastError && (
          <aside className="error-banner" role="alert">
            <div className="error-banner-content">
              <strong>{t('error.prefix')}</strong> {state.lastError}
            </div>
            <div className="error-banner-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={handleRetry}
                disabled={isConnecting || state.isResetting}
              >
                {t('action.retry')}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleNewConversation}
                disabled={isConnecting || isBusy || state.isResetting}
              >
                {t('action.new_conversation')}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleOpenSettings}
              >
                {t('action.settings')}
              </button>
              <button
                type="button"
                className="btn-dismiss"
                onClick={() => dispatch({ type: 'CLEAR_ERROR' })}
                aria-label={t('action.dismiss_error')}
              >
                ×
              </button>
            </div>
          </aside>
        )}

        {layout && isMobile && (
          <div className="web-chat-switcher" role="group" aria-label={t('chat.panes')}>
            {WEB_CHAT_SLOTS.map(slot => {
              const project = projectsRegistry.projects.find(item => item.id === projectIdInSlot(layout, slot));
              if (!project) return null;
              return <button key={slot} type="button" className="btn btn-secondary btn-sm"
                aria-pressed={layout.focusedPane === slot} onClick={() => focusPane(project)}>{getProjectDisplayName(project)}</button>;
            })}
          </div>
        )}
        {layout ? (
          <div className="web-chat-layout">
            {WEB_CHAT_SLOTS.map(slot => {
              const project = projectsRegistry.projects.find(item => item.id === projectIdInSlot(layout, slot));
              if (!project) return null;
              const paneState = multiProjectState.projects[project.id] ?? INITIAL_STATE;
              const paneConfig = { ...config, workingDirectory: project.path };
              const focused = layout.focusedPane === slot;
              return <WebChatPane key={project.id} project={project} config={paneConfig} state={paneState}
                focused={focused} hidden={isMobile && !focused} dispatch={dispatch}
                draftsState={draftsState} isConversationCurrent={isConversationCurrent} dialogs={extensionDialogs}
                language={preferences.language} speech={preferences.speech}
                profileModalProjectId={profileModalProjectId} onProfileModalOpen={setProfileModalProjectId} onProfileModalClose={closePaneProfileModal}
                workStyles={runtimeWorkStyles} commands={commandCatalog} helpCommands={visibleCommandCatalog}
                restoreExtensionPrompts={restoreExtensionPrompts} requestFileTreeRefresh={requestFileTreeRefresh}
                startConnection={async (target, options) => { await getPaneStartup(project.id).start(target, options); }}
                requestRetry={() => paneState.connectionStatus === 'connecting' || paneState.isResetting ? { status: 'busy' }
                  : { status: 'started', result: getPaneStartup(project.id).retry(paneConfig) }}
                onFocus={() => focusPane(project)} onRequestClose={() => setPaneCloseProjectId(project.id)}
                onOpenSettings={handleOpenSettings} onToggleZen={handleToggleZenMode}
                onOpenSubagent={(id, trigger) => subagentController.current?.onClick(id, trigger)} t={t} />;
            })}
          </div>
        ) : (
        <div className="chat-file-drop-zone" data-file-drop-zone>
          <ChatTranscript state={state} cwd={chatCwd} language={preferences.language} speech={preferences.speech}
            scroll={{ chatViewportRef, showScrollBottom, handleViewportScroll, handleScrollToBottom }} messagesWithDurations={messagesWithDurations}
            handleRetry={handleRetry} handleOpenSettings={handleOpenSettings} handleLoadOlderMessages={handleLoadOlderMessages}
            insertCodeIntoPrompt={insertCodeIntoPrompt} t={t} />
        <footer className="app-footer" role="contentinfo">
          {activeDialog ? (
            <ExtensionUiPromptBar
              key="active-extension-ui-prompt"
              dialog={activeDialog}
              pendingCount={dialogPendingCount}
              canGoBack={canGoBack}
              flowAnswers={flowAnswers}
              onBack={handleDialogBack}
              onSelect={handleDialogSelect}
              onMultiSelectSubmit={handleDialogMultiSelectSubmit}
              onInput={handleDialogInput}
              onConfirm={handleDialogConfirm}
              onCancel={handleDialogCancel}
            />
          ) : (
            <form className="prompt-form" onSubmit={handleSend}>
          <div className="prompt-field-group">
            <div className="prompt-header-row">
              <div className="prompt-label-wrapper">
                {isIndicatorActive && (
                  <span
                    className={runtimeWorkStyles.className}
                    style={runtimeWorkStyles.style as React.CSSProperties}
                  >
                    <span className="loader" aria-hidden="true">
                      {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => (
                        <span
                          key={`wdot-1-${i}`}
                          className="dot"
                          style={{ '--i': i } as React.CSSProperties}
                        />
                      ))}
                    </span>
                    <span className="working-text">
                      {workingStatus.parts?.map(part => part.taskId === undefined ? part.text : (
                        <SubagentActivityEntry key={part.taskId} tasks={subagentDetails} taskId={part.taskId} onClick={subagentController.current!.onClick} />
                      )) ?? t('agent_working_status.fallback')}
                      {selectedSessionJobCount > 0 && <span aria-hidden="true">{` · ${t(selectedSessionJobCount === 1 ? 'jobs.count_one' : 'jobs.count_many', { count: selectedSessionJobCount })}`}</span>}
                    </span>
                    <span className="loader" aria-hidden="true">
                      {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => (
                        <span
                          key={`wdot-2-${i}`}
                          className="dot"
                          style={{ '--i': i } as React.CSSProperties}
                        />
                      ))}
                    </span>
                  </span>
                )}
                {selectedSessionJobCount > 0 && (
                  <span className={isIndicatorActive ? 'prompt-job-count-accessible' : 'working-text'}>{t(selectedSessionJobCount === 1 ? 'jobs.count_one' : 'jobs.count_many', { count: selectedSessionJobCount })}</span>
                )}
              </div>
              {!isReadyToSend && (
                <span id="prompt-status-hint" className="prompt-hint">
                  {isBusy
                    ? t('prompt.hint_busy')
                    : state.isResetting
                      ? t('prompt.hint_resetting')
                      : !state.isHydrated && isConnected
                        ? t('prompt.hint_hydrating')
                        : isConnecting
                          ? t('prompt.hint_connecting')
                          : promptCanReconnect
                            ? t('prompt.hint_reconnect_on_send')
                            : t('prompt.hint_disabled')}
                </span>
              )}
            </div>

            <PendingAttachments key={JSON.stringify([projectsRegistry.activeProjectId, state.sessionId])} draftKey={JSON.stringify([projectsRegistry.activeProjectId, state.sessionId])} id="prompt-pending-attachments" hidden={secondaryPromptControlsHidden} files={attachedFiles} onRemove={removeAttachedFile} t={t} />

            <TodoPanel todo={state.todo} expanded={todoExpanded} onToggle={() => setTodoExpanded(value => !value)} t={t} />
            <div className="prompt-input-wrapper" style={{ position: 'relative', width: '100%' }}>
              <textarea
                id="prompt-input"
                name="prompt"
                aria-label={t('prompt.label')}
                className={`prompt-textarea ${isHighContext ? 'context-pulse-red' : ''}`}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (commandPalette.handleKeyDown(e)) return;
                  handleKeyDown(e);
                }}
                role="combobox"
                aria-expanded={commandPalette.isOpen}
                aria-controls={commandPalette.isOpen ? 'command-palette-listbox' : undefined}
                aria-autocomplete="list"
                placeholder={
                  isConnecting
                    ? t('prompt.placeholder_connecting')
                    : state.isResetting
                      ? t('prompt.placeholder_resetting')
                      : !state.isHydrated && isConnected
                        ? t('prompt.placeholder_hydrating')
                        : promptCanReconnect
                          ? t('prompt.placeholder_reconnect_on_send')
                          : state.connectionStatus === 'error'
                            ? t('prompt.placeholder_error')
                            : !isConnected
                              ? t('prompt.placeholder_offline')
                              : isBusy
                                ? t('prompt.placeholder_busy')
                                : t('prompt.hint_ready')
                }
                disabled={!isReadyToSend && !canQueue && !promptCanReconnect}
                aria-disabled={!isReadyToSend && !canQueue && !promptCanReconnect}
                aria-describedby={isReadyToSend ? undefined : "prompt-status-hint"}
                rows={3}
              />

              {preferences.speech?.sttEnabled && (
                <PromptMicButton
                  key={JSON.stringify([projectsRegistry.activeProjectId, chatCwd, state.sessionId, state.sessionFile, state.runtimeId, state.conversationEpoch])}
                  preferences={preferences.speech}
                  t={t}
                  onRecordingChange={setIsPromptRecording}
                  onTranscription={appendTranscription}
                  disabled={isBusy || (isWebShim() && !composerReady)}
                />
              )}
            </div>

            {commandPalette.isOpen && (
              <CommandPalettePopover
                commands={commandPalette.filteredCommands}
                selectedIndex={commandPalette.selectedIndex}
                onSelect={commandPalette.select}
                onHoverIndex={commandPalette.setSelectedIndex}
                language={preferences.language}
                t={t}
              />
            )}

            <ComposerControls
              key={chatCwd}
              cwd={chatCwd}
              profileState={profilesHook}
              mobileOptions={isMobile ? {
                open: mobilePromptOptionsExpanded,
                lockedOpen: isPromptRecording,
                onToggle: () => setMobilePromptOptionsOpen(open => !open),
                relatedIds: attachedFiles.length > 0 ? ['prompt-pending-attachments'] : [],
              } : undefined}
              gentleMode={isWebShim() && isConnected ? state.gentleMode : null}
              modelInfo={effectiveModelInfo}
              availableModels={state.availableModels}
              isChangingModel={state.isChangingModel}
              thinkingLevel={state.thinkingLevel}
              defaultThinkingLevel={resolveModelDefaultThinkingLevel(effectiveModelInfo, modelThinkingLevels, state.availableThinkingLevels)}
              availableThinkingLevels={state.availableThinkingLevels}
              sessionStats={state.sessionStats}
              isHighContext={isHighContext}
              isConnected={isConnected}
              isBusy={isBusy}
              canSend={(isReadyToSend || canQueue || promptCanReconnect) && (prompt.trim().length > 0 || attachedFiles.length > 0)}
              attachedFiles={attachedFiles}
              onAttachFiles={addAttachedFiles}
              onAbort={handleAbort}
              onSelectModel={handleManualSelectModel}
              onSelectThinkingLevel={handleManualSelectThinkingLevel}
              onSelectProfile={handleSelectProfile}
              t={t}
            />
          </div>
        </form>
          )}
      </footer>
        </div>
        )}
            </>
          )}
        </main>
      </div>

      {subagentOpen && subagentDetails.length > 0 && !subagentContext.current.otherDialog && (
        <SubagentActivityModal tasks={subagentDetails} selectedId={selectedSubagent} onSelect={setSelectedSubagent} onClose={() => subagentController.current?.close()} t={t} />
      )}

      {showGitHubIssues && isWebShim() && activeProject && (
        <React.Suspense fallback={null}>
          <GitHubIssuesModal projectId={activeProject.id} locale={preferences.language}
            onClose={() => setShowGitHubIssues(false)} />
        </React.Suspense>
      )}

      {showKanban && kanbanCwd && (
        <React.Suspense fallback={null}>
          <KanbanModal key={kanbanCwd} workingDirectory={kanbanCwd}
            locale={preferences.language} onClose={() => setShowKanban(false)} />
        </React.Suspense>
      )}

      <React.Suspense fallback={null}>
        <FileViewerModal
          file={viewingFile}
          workingDirectory={fileOwnerCwd.current}
          onClose={closeFile}
          locale={preferences.language}
        />
      </React.Suspense>

      {!layout && <ComposerProfileModal cwd={chatCwd} profiles={profilesHook} />}

      {isFolderPickerOpen && (
        <React.Suspense fallback={null}>
          <FolderPickerModal
            isOpen={isFolderPickerOpen}
            initialPath={
              preferences.defaultProjectsDirectory ||
              projectsRegistry.projects.find((p) => p.id === projectsRegistry.activeProjectId)?.path ||
              config.workingDirectory
            }
            onClose={handleCloseFolderPicker}
            onSelectFolder={handleConfirmAddProject}
            locale={preferences.language}
          />
        </React.Suspense>
      )}

      {isGitHubCloneOpen && (
        <React.Suspense fallback={null}>
          <GitHubCloneModal
            isOpen={isGitHubCloneOpen}
            initialDestinationPath={
              preferences.defaultProjectsDirectory ||
              projectsRegistry.projects.find((p) => p.id === projectsRegistry.activeProjectId)?.path ||
              config.workingDirectory
            }
            initialRepoState={cachedCloneRepoStateRef.current ?? undefined}
            onRepoStateChange={(state) => {
              cachedCloneRepoStateRef.current = state;
            }}
            onClose={handleCloseGitHubClone}
            onCloneSuccess={handleCloneSuccess}
            onJobAccepted={handleCloneJobAccepted}
            onOpenLocalFolder={() => {
              returnToCloneOnCancelRef.current = true;
              setIsGitHubCloneOpen(false);
              handleOpenAddProject();
            }}
            onOpenCreateRepo={() => {
              returnToCloneOnCancelRef.current = true;
              setIsGitHubCloneOpen(false);
              handleOpenGitHubCreate();
            }}
            locale={preferences.language}
          />
        </React.Suspense>
      )}

      {isGitHubCreateOpen && (
        <React.Suspense fallback={null}>
          <GitHubCreateModal
            isOpen={isGitHubCreateOpen}
            initialDestinationPath={
              preferences.defaultProjectsDirectory ||
              projectsRegistry.projects.find((p) => p.id === projectsRegistry.activeProjectId)?.path ||
              config.workingDirectory
            }
            onClose={handleCloseGitHubCreate}
            onCreateSuccess={handleCreateSuccess}
            locale={preferences.language}
          />
        </React.Suspense>
      )}

      {isDefaultDirSetupOpen && (
        <React.Suspense fallback={null}>
          <DefaultDirectorySetupModal
            isOpen={isDefaultDirSetupOpen}
            initialPath={
              preferences.defaultProjectsDirectory ||
              projectsRegistry.projects.find((p) => p.id === projectsRegistry.activeProjectId)?.path ||
              config.workingDirectory
            }
            onClose={handleCloseDefaultDirSetup}
            onConfirm={handleConfirmDefaultDirectory}
            locale={preferences.language}
          />
        </React.Suspense>
      )}

      <ExportToast
        toast={exportToast}
        onDismiss={dismissExportToast}
        closeAriaLabel={t('command_palette.toast_close')}
      />

      <WebPushInvitation
        isOpen={webPushPrompt.isOpen}
        isPending={webPushPrompt.isPending}
        error={webPushPrompt.error}
        onAccept={webPushPrompt.accept}
        onDecline={webPushPrompt.decline}
        t={t}
      />

      {isWebShim() && worktreesOpen && activeProject && <WorktreesModal projectPath={activeProject.path} locale={preferences.language} onClose={closeWorktrees} onOpen={openWorktree} />}
      <TerminalOverlay
        isOpen={terminal.isOpen}
        projectName={activeProjectName || 'Project'}
        projectCwd={activeProject?.path ?? config.workingDirectory ?? ''}
        session={terminal.currentSession}
        tabs={terminal.tabs}
        onCreateTab={terminal.createTab}
        onSelectTab={terminal.selectTab}
        locale={preferences.language}
        status={terminal.status}
        errorMessage={terminal.errorMessage}
        exitCode={terminal.exitCode}
        isMobile={checkIsMobileViewport()}
        onMinimize={terminal.minimizeTerminal}
        onTerminate={() => terminal.requestTerminate()}
        onCloseTab={terminal.requestTerminate}
        onRetry={terminal.retryConnection}
        onInput={terminal.handleInput}
        onResize={terminal.handleResize}
        terminalInstanceRef={terminal.terminalInstanceRef}
      />

      {paneCloseProject && (
        <ConfirmationModal
          isOpen
          title={t('chat.close_pane_title', { project: getProjectDisplayName(paneCloseProject) })}
          message={t('chat.close_pane_message')}
          confirmLabel={t('action.close')}
          cancelLabel={t('action.cancel')}
          onConfirm={confirmPaneClose}
          onCancel={() => setPaneCloseProjectId(null)}
        />
      )}
      <TerminateConfirmationModal
        isOpen={terminal.isTerminateConfirmOpen}
        projectName={activeProjectName || 'Project'}
        locale={preferences.language}
        onConfirm={terminal.confirmTerminate}
        onCancel={terminal.cancelTerminate}
      />
    </div>
  );
};
