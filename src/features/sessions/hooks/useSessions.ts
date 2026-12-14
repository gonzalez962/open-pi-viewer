import { useCallback, useEffect, useRef } from 'react';
import {
  deleteSessionPi,
  getSessionStatsPi,
  listSessionsPi,
  loadSessionMessagesPi,
  newSessionPi,
  renameSessionPi,
  switchSessionPi,
} from '@infra/bridge';
import { parseTodo, todoFromHistory } from '@core/todo';
import { isWebShim } from '@infra/web-oauth-access';
import { isSameProjectPath } from '@features/projects/projects';
import { convertRpcMessageToChatMessage, hydrateChatMessages, normalizeWorkingDirectory, recordSessionSwitched, saveSessionRecord } from '@core/session';
import type { ChatAction } from '@core/reducer';
import type { ConnectConfig, ConnectionState, ConnectResult } from '@core/types/connection';
import type { SessionSummary } from '@core/types/sessions';
import type { TranslationKey } from '@shared/i18n';
import {
  canStartNewConversation,
  decideDeleteOutcome,
  decideNewConversationOutcome,
  decideSelectSession,
  fetchSwitchedSessionStats,
  shouldReloadSessionsOnIdle,
} from '@features/sessions/session-actions';

export interface UseSessionsOptions {
  activeProjectId?: string | null;
  connectionStatus: ConnectionState;
  config: ConnectConfig;
  isBusy: boolean;
  isConnected: boolean;
  isConnecting: boolean;
  isResetting: boolean;
  isSwitchingSession: boolean;
  sessionId: string | null;
  sessionFile: string | null;
  runtimeId?: string;
  /** Split panes own their session handlers; the shell still renders only one sidebar. */
  enabled?: boolean;
  /** Settings-panel state (settings cluster); read and written here as a cross-feature need. */
  showSettings: boolean;
  setShowSettings: (value: boolean) => void;
  dispatch: (action: ChatAction & { targetProjectId?: string }) => void;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
  /** Workspace cluster callback; this hook never imports the workspace feature. */
  requestFileTreeRefresh: () => void;
  restoreExtensionPrompts?: (requests: import('@core/types/events').ExtensionUiRequest[]) => void;
  /** Chat cluster callbacks (T5a's useChatScroll primitives); injected, not imported. */
  pinAndHide: () => void;
  scrollToBottomNextFrame: () => void;
  /** Connection cluster primitive, used only by handleNewConversation's offline branch. */
  startConnection: (
    config: ConnectConfig,
    options?: { force?: boolean; freshSession?: boolean }
  ) => Promise<void>;
}

export interface UseSessionsResult {
  loadSessions: (cwd?: string) => Promise<void>;
  handleSelectSession: (session: SessionSummary) => Promise<void>;
  handleDeleteSession: (session: SessionSummary) => Promise<void>;
  handleRenameSession: (sessionPath: string, name: string) => Promise<void>;
  handleNewConversation: () => Promise<void>;
  handleLoadOlderMessages: () => Promise<void>;
}

/**
 * Owns the sessions-list cluster: loading the list, the two effects that trigger a
 * reload (on connect, and on the busy -> idle transition), and the three session
 * handlers. Real decision logic (the active-session early return, the busy/switching
 * guards, and what happens when a delete or a reset targets the active session) lives in
 * the pure, tested functions in session-actions.ts; this hook is thin glue between those,
 * the bridge calls, and cross-feature callbacks injected by App.tsx.
 */
export function useSessions({
  activeProjectId,
  config,
  isBusy,
  isConnected,
  isConnecting,
  isResetting,
  isSwitchingSession,
  sessionId,
  sessionFile,
  runtimeId,
  enabled = true,
  showSettings,
  setShowSettings,
  dispatch,
  t,
  requestFileTreeRefresh,
  restoreExtensionPrompts,
  pinAndHide,
  startConnection,
}: UseSessionsOptions): UseSessionsResult {
  const activeProjectIdRef = useRef(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const configWorkingDirRef = useRef(config.workingDirectory);
  configWorkingDirRef.current = config.workingDirectory;
  const selections = useRef(new Map<string, number>());
  const requests = useRef(new Map<string, symbol>());
  const sessionOwners = useRef(new Map<string, { file: string | null }>());
  const ownerKey = activeProjectId ?? config.workingDirectory;
  const rememberSession = (file: string | null) => {
    if (sessionOwners.current.get(ownerKey)?.file !== file) sessionOwners.current.set(ownerKey, { file });
  };
  rememberSession(sessionFile);

  const beginWebSelection = (web: boolean, supersedes = true) => {
    if (!web) return () => true;
    const currentGeneration = () => selections.current.get(ownerKey) ?? 0;
    const generation = currentGeneration() + (supersedes ? 1 : 0);
    if (supersedes) selections.current.set(ownerKey, generation);
    return () => currentGeneration() === generation;
  };

  const loadSessions = useCallback(
    async (cwd?: string, projectId?: string | null) => {
      const targetCwd = cwd || configWorkingDirRef.current;
      const targetPid = projectId === undefined ? activeProjectIdRef.current ?? undefined : projectId ?? undefined;
      const key = targetPid ?? targetCwd;
      const request = Symbol();
      requests.current.set(key, request);
      try {
        dispatch({ type: 'LOAD_SESSIONS_START', targetProjectId: targetPid });
        const list = await listSessionsPi(targetCwd);
        if (isWebShim() && requests.current.get(key) !== request) return;
        dispatch({
          type: 'LOAD_SESSIONS_SUCCESS',
          targetProjectId: targetPid,
          payload: { sessions: list },
        });
      } catch (err: unknown) {
        if (isWebShim() && requests.current.get(key) !== request) return;
        const msg = err instanceof Error ? err.message : String(err);
        dispatch({
          type: 'LOAD_SESSIONS_ERROR',
          targetProjectId: targetPid,
          payload: { error: msg },
        });
      }
    },
    [dispatch]
  );

  useEffect(() => {
    if (enabled && isConnected) void loadSessions();
  }, [enabled, isConnected, activeProjectId, config.workingDirectory, loadSessions]);

  // Refresh sessions when an assistant response completes (e.g. first turn in a new
  // session or updated message count).
  const prevBusyRef = useRef(isBusy);
  useEffect(() => {
    if (enabled && shouldReloadSessionsOnIdle(prevBusyRef.current, isBusy, isConnected)) {
      void loadSessions();
    }
    prevBusyRef.current = isBusy;
  }, [enabled, isBusy, isConnected, loadSessions]);

  const handleSelectSession = async (session: SessionSummary) => {
    const web = isWebShim();
    if (web && isResetting) return;
    const decision = decideSelectSession(
      // Web's selected session is the pane's, not the bridge's global list marker.
      web ? { ...session, isActive: false } : session,
      { isSwitchingSession, sessionId, sessionFile },
      isBusy,
      showSettings
    );

    if (decision.action === 'blocked') {
      return;
    }

    if (decision.action === 'already-current') {
      dispatch({
        type: 'UPDATE_SESSION_STATUS',
        ...(web ? { targetProjectId: activeProjectId ?? undefined } : {}),
        payload: { sessionId: session.id, sessionPath: session.path, status: undefined },
      });
      if (decision.closeSettings) {
        setShowSettings(false);
      }
      return;
    }

    setShowSettings(false);
    const targetProjectId = (web ? activeProjectId : activeProjectIdRef.current) ?? undefined;
    const targetCwd = config.workingDirectory;
    const isCurrent = beginWebSelection(web);

    try {
      dispatch({ type: 'SWITCH_SESSION_START', targetProjectId, payload: { sessionPath: session.path } });
      const result = await switchSessionPi(session.path, web ? { workingDirectory: targetCwd } : undefined);
      if (!isCurrent()) return;

      if (result.cancelled) {
        dispatch({ type: 'SWITCH_SESSION_CANCELLED', targetProjectId });
        return;
      }

      if (result.error || !result.sessionId || !result.sessionFile) {
        dispatch({
          type: 'SWITCH_SESSION_ERROR',
          targetProjectId,
          payload: { error: result.error || 'Unknown error switching session' },
        });
        return;
      }

      if (web) {
        if (result.sessionId !== session.id || !isSameProjectPath(result.sessionFile, session.path)) {
          throw new Error('Selected session does not match the request');
        }
        rememberSession(result.sessionFile);
      }
      const hydrated = hydrateChatMessages(result.messages || []);
      const streaming = web && result.streamingMessage && typeof result.streamingMessage === 'object'
        ? convertRpcMessageToChatMessage(result.streamingMessage as Record<string, unknown>, -1) : null;
      dispatch({
        type: 'SWITCH_SESSION_SUCCESS',
        targetProjectId,
        payload: {
          sessionId: result.sessionId,
          sessionFile: result.sessionFile,
          ...(web && result.runtimeId ? { runtimeId: result.runtimeId } : {}),
          messages: hydrated,
          todo: parseTodo((result as typeof result & { todo?: unknown }).todo) ?? todoFromHistory(result.messages || []),
          hasMore: result.hasMore,
        },
      });

      const webResult = result as typeof result & Pick<ConnectResult, 'gentleMode' | 'canonicalCwd'>;
      const gentleMode = isWebShim() && targetProjectId && webResult.canonicalCwd &&
        isSameProjectPath(webResult.canonicalCwd, targetCwd) &&
        normalizeWorkingDirectory(result.sessionFile) === normalizeWorkingDirectory(session.path) && result.sessionId === session.id
        ? webResult.gentleMode : undefined;
      if (result.activity !== undefined || result.activeJobs !== undefined || gentleMode !== undefined) {
        dispatch({
          type: 'SESSION_READY', targetProjectId,
          payload: {
            sessionId: result.sessionId, sessionFile: result.sessionFile, messages: hydrated,
            ...(web && result.runtimeId ? { runtimeId: result.runtimeId } : {}),
            ...(streaming ? { streamingMessage: { ...streaming, isStreaming: true } } : {}),
            ...(gentleMode !== undefined ? { gentleMode } : {}),
            activity: result.activity, activeJobs: result.activeJobs, hasMore: result.hasMore,
            todo: parseTodo((result as typeof result & { todo?: unknown }).todo) ?? todoFromHistory(result.messages || []),
          },
        });
      }
      restoreExtensionPrompts?.((result.pendingExtensionPrompts ?? []).map(request => ({
        ...request,
        cwd: request.cwd ?? targetCwd,
        sessionId: request.sessionId ?? result.sessionId,
        sessionFile: request.sessionFile ?? result.sessionFile,
        ...(web && result.runtimeId ? { runtimeId: result.runtimeId } : {}),
      })));

      // Synchronize persistence record
      recordSessionSwitched(
        targetCwd,
        result.sessionId,
        result.sessionFile,
        hydrated.length > 0
      );

      // Refresh session list
      if (web) void loadSessions(targetCwd, targetProjectId ?? null);
      else void loadSessions();
      if (!web || (activeProjectIdRef.current === targetProjectId && configWorkingDirRef.current === targetCwd)) {
        requestFileTreeRefresh();
      }

      // SWITCH_SESSION_SUCCESS clears sessionStats; re-fetch them for the switched session.
      const stats = await fetchSwitchedSessionStats(() => getSessionStatsPi({ workingDirectory: targetCwd, sessionId: result.sessionId, sessionFile: result.sessionFile }), result.sessionId);
      if (stats && isCurrent()) {
        dispatch({ type: 'SET_SESSION_STATS', targetProjectId, payload: { stats, expectedSessionId: result.sessionId } });
      }
    } catch (err: unknown) {
      if (!isCurrent()) return;
      const msg = err instanceof Error ? err.message : String(err);
      dispatch({
        type: 'SWITCH_SESSION_ERROR',
        targetProjectId,
        payload: { error: msg },
      });
    }
  };

  const mutationOwner = (path: string) => isWebShim() ? {
    cwd: config.workingDirectory,
    ...(sessionFile && isSameProjectPath(path, sessionFile) && runtimeId ? { runtimeId } : {}),
  } : undefined;
  const mutationScope = isWebShim() ? { targetProjectId: activeProjectId ?? undefined } : {};

  const handleDeleteSession = async (session: SessionSummary) => {
    if (isBusy || isSwitchingSession) return;
    const web = isWebShim();
    const wasSelected = web && Boolean(sessionFile && isSameProjectPath(session.path, sessionFile));
    // An archive delete can refresh the list without superseding a pending selection.
    const isCurrent = beginWebSelection(web, wasSelected);
    const originCwd = config.workingDirectory;

    try {
      const res = await deleteSessionPi(session.path, undefined, mutationOwner(session.path));
      if (!isCurrent()) return;
      const outcome = decideDeleteOutcome(res);

      if (outcome.kind === 'failed') {
        dispatch({
          type: 'LOAD_SESSIONS_ERROR', ...mutationScope,
          payload: { error: t('sidebar.delete_failed') },
        });
        return;
      }

      if (outcome.kind === 'active-replaced') {
        if (outcome.shouldSaveRecord && outcome.sessionId && outcome.sessionFile) {
          saveSessionRecord({
            sessionId: outcome.sessionId,
            sessionFile: outcome.sessionFile,
            cwd: config.workingDirectory,
            hasMessages: false,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        }
        dispatch({
          type: 'NEW_CONVERSATION_SUCCESS', ...mutationScope,
          payload: {
            sessionId: outcome.sessionId,
            sessionFile: outcome.sessionFile,
          },
        });
      }

      if (wasSelected && outcome.kind !== 'active-replaced' && sessionOwners.current.get(ownerKey)?.file === sessionFile) {
        await handleNewConversation();
      } else if (web) void loadSessions(originCwd, activeProjectId ?? null);
      else void loadSessions();
      requestFileTreeRefresh();
    } catch (err: unknown) {
      if (!isCurrent()) return;
      const msg = err instanceof Error ? err.message : String(err);
      dispatch({
        type: 'LOAD_SESSIONS_ERROR', ...mutationScope,
        payload: { error: `${t('sidebar.delete_failed')}: ${msg}` },
      });
    }
  };

  const handleRenameSession = async (sessionPath: string, name: string) => {
    if (isBusy || isSwitchingSession) return;

    try {
      const renamed = await renameSessionPi(sessionPath, name, undefined, mutationOwner(sessionPath));
      if (isWebShim() && 'success' in renamed && renamed.success === false) throw new Error(t('sidebar.rename_failed'));
      if (isWebShim()) void loadSessions(config.workingDirectory, activeProjectId ?? null);
      else void loadSessions();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      dispatch({
        type: 'LOAD_SESSIONS_ERROR', ...mutationScope,
        payload: { error: `${t('sidebar.rename_failed')}: ${msg}` },
      });
    }
  };

  // Reset conversation context atomically in Pi RPC and UI.
  const handleNewConversation = async () => {
    if (!canStartNewConversation(isBusy, isConnecting, isResetting) || (isWebShim() && isSwitchingSession)) return;
    if (showSettings) setShowSettings(false);
    pinAndHide();

    if (isConnected) {
      const web = isWebShim();
      const originProjectId = (web ? activeProjectId : activeProjectIdRef.current) ?? undefined;
      const originCwd = web ? config.workingDirectory : configWorkingDirRef.current;
      const isCurrent = beginWebSelection(web);
      dispatch({ type: 'NEW_CONVERSATION_START', targetProjectId: originProjectId });
      try {
        const res = await newSessionPi(originCwd);
        if (!isCurrent()) return;
        const outcome = decideNewConversationOutcome(res);

        if (outcome.kind === 'cancelled') {
          dispatch({ type: 'NEW_CONVERSATION_CANCELLED', targetProjectId: originProjectId });
        } else if (outcome.kind === 'partial-reset') {
          // Fail closed: Pi session was reset but state reconciliation failed
          dispatch({
            type: 'NEW_CONVERSATION_FAIL',
            targetProjectId: originProjectId,
            payload: { error: outcome.error },
          });
        } else {
          if (outcome.shouldSaveRecord && outcome.sessionId && outcome.sessionFile) {
            if (web) rememberSession(outcome.sessionFile);
            saveSessionRecord({
              sessionId: outcome.sessionId,
              sessionFile: outcome.sessionFile,
              cwd: originCwd,
              hasMessages: false,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            });
          }
          dispatch({
            type: 'NEW_CONVERSATION_SUCCESS',
            targetProjectId: originProjectId,
            payload: { sessionId: outcome.sessionId, sessionFile: outcome.sessionFile },
          });
          void loadSessions(originCwd, originProjectId ?? null);
          if (activeProjectIdRef.current === originProjectId && configWorkingDirRef.current === originCwd) {
            requestFileTreeRefresh();
          }
        }
      } catch (err: unknown) {
        if (!isCurrent()) return;
        const msg = err instanceof Error ? err.message : String(err);
        // Fail closed: initial RPC failed or timed out; mutation status is uncertain
        dispatch({
          type: 'NEW_CONVERSATION_FAIL',
          targetProjectId: originProjectId,
          payload: { error: msg },
        });
      }
    } else {
      // Offline / missing file recovery: explicitly start fresh without overwriting reference before success
      dispatch({ type: 'NEW_CONVERSATION_START' });
      dispatch({ type: 'CLEAR_ERROR' });
      void startConnection(config, {
        freshSession: true,
        force: true,
      });
    }
  };

  // Load all earlier messages when the session was windowed
  const handleLoadOlderMessages = async () => {
    if (!sessionFile) return;
    const web = isWebShim();
    if (web && (isSwitchingSession || isResetting)) return;
    const target = web ? { targetProjectId: activeProjectId ?? undefined } : {};
    const owner = sessionOwners.current.get(ownerKey);
    if (web && owner?.file !== sessionFile) return;
    const isCurrent = () => !web || sessionOwners.current.get(ownerKey) === owner;
    dispatch({ type: 'LOAD_OLDER_MESSAGES_START', ...target });
    try {
      const result = await loadSessionMessagesPi(sessionFile, { loadAll: true, workingDirectory: config.workingDirectory });
      if (!isCurrent()) return;
      if (result.error) {
        dispatch({
          type: 'LOAD_OLDER_MESSAGES_ERROR',
          ...target,
          payload: { error: result.error },
        });
        return;
      }
      if (web && (result.sessionId !== sessionId || !result.sessionFile || !isSameProjectPath(result.sessionFile, sessionFile))) {
        throw new Error('History does not match the requested session');
      }
      const hydrated = hydrateChatMessages(result.messages || []);
      dispatch({
        type: 'LOAD_OLDER_MESSAGES_SUCCESS',
        ...target,
        payload: {
          messages: hydrated,
          hasMore: false,
        },
      });
    } catch (err: unknown) {
      if (!isCurrent()) return;
      const msg = err instanceof Error ? err.message : String(err);
      dispatch({
        type: 'LOAD_OLDER_MESSAGES_ERROR',
        ...target,
        payload: { error: msg },
      });
    }
  };

  return {
    loadSessions,
    handleSelectSession,
    handleDeleteSession,
    handleRenameSession,
    handleNewConversation,
    handleLoadOlderMessages,
  };
}
