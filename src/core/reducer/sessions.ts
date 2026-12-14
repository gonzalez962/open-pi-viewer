import type { TodoSnapshot } from '../types/todo';
import type { ChatMessage } from '../types/messages';
import type { ChatSessionState } from '../types/chat-state';
import type { SessionSummary, SessionRuntimeStatus } from '../types/sessions';
import type { ChatAction } from './index';

export type SessionsAction =
  | { type: 'NEW_CONVERSATION_START' }
  | {
      type: 'NEW_CONVERSATION_SUCCESS' | 'NEW_SESSION_SUCCESS';
      payload?: { sessionId?: string | null; sessionFile?: string | null };
    }
  | { type: 'NEW_CONVERSATION_CANCELLED' }
  | { type: 'NEW_CONVERSATION_FAIL'; payload: { error: string } }
  | { type: 'LOAD_SESSIONS_START' }
  | {
      type: 'LOAD_SESSIONS_SUCCESS';
      payload: { sessions: SessionSummary[] };
    }
  | { type: 'LOAD_SESSIONS_ERROR'; payload: { error: string } }
  | { type: 'SWITCH_SESSION_START'; payload: { sessionPath: string } }
  | {
      type: 'SWITCH_SESSION_SUCCESS';
      payload: {
        sessionId: string;
        sessionFile: string;
        runtimeId?: string;
        messages: ChatMessage[];
        hasMore?: boolean;
        todo?: TodoSnapshot | null;
      };
    }
  | { type: 'SWITCH_SESSION_CANCELLED' }
  | { type: 'SWITCH_SESSION_ERROR'; payload: { error: string } }
  | { type: 'LOAD_OLDER_MESSAGES_START' }
  | {
      type: 'LOAD_OLDER_MESSAGES_SUCCESS';
      payload: {
        messages: ChatMessage[];
        hasMore?: boolean;
      };
    }
  | { type: 'LOAD_OLDER_MESSAGES_ERROR'; payload: { error: string } }
  | {
      type: 'UPDATE_SESSION_STATUS';
      payload: {
        sessionPath?: string;
        sessionId?: string;
        status: SessionRuntimeStatus | undefined;
      };
    }
  | { type: 'TOGGLE_SIDEBAR'; payload?: { isOpen?: boolean } };

/**
 * Session lifecycle slice: new conversation, session list loading, session switching, sidebar toggle.
 */
export function sessionsReducer(
  state: ChatSessionState,
  action: ChatAction
): ChatSessionState | undefined {
  switch (action.type) {
    case 'NEW_CONVERSATION_START': {
      return {
        ...state,
        isResetting: true,
        statusDetail: 'Resetting conversation context...',
        lastError: null,
      };
    }

    case 'NEW_SESSION_SUCCESS':
    case 'NEW_CONVERSATION_SUCCESS': {
      const nextSessionId = action.payload?.sessionId ?? null;
      const nextSessionFile = action.payload?.sessionFile ?? null;
      return {
        ...state,
        isResetting: false,
        isHydrated: true,
        sessionId: nextSessionId,
        sessionFile: nextSessionFile,
        ...(state.runtimeId ? { runtimeId: undefined } : {}),
        messages: [],
        todo: null,
        hasMoreMessages: false,
        isLoadingOlderMessages: false,
        pendingApprovals: [],
        activeAssistantMessageId: null,
        pendingPromptId: null,
        lastError: null,
        sessionStats: null,
        modelStats: {},
        statusLabel: 'Connected',
        statusDetail: 'New conversation ready',
        sessions: state.sessions.map((s) => {
          const isActive = Boolean(
            nextSessionId && (s.id === nextSessionId || s.path === nextSessionFile)
          );
          return { ...s, isActive, status: isActive ? undefined : s.status };
        }),
      };
    }

    case 'NEW_CONVERSATION_CANCELLED': {
      // Confirmed cancellation before reset: preserve existing messages and context
      return {
        ...state,
        isResetting: false,
        statusDetail: 'New conversation was cancelled by agent extension',
      };
    }

    case 'NEW_CONVERSATION_FAIL': {
      // Fail closed: if reset failed or timed out, session state is uncertain or partially reset.
      // Invalidate hydration/readiness to block prompt submission until explicit reconnect/reconciliation.
      return {
        ...state,
        isResetting: false,
        isHydrated: false,
        connectionStatus: 'error',
        statusLabel: 'Reset Failed',
        statusDetail: `Session reset error (${action.payload.error}); reconnect to reconcile state`,
        lastError: action.payload.error,
      };
    }

    case 'LOAD_SESSIONS_START': {
      return {
        ...state,
        isSessionsLoading: true,
        sessionsError: null,
      };
    }

    case 'LOAD_SESSIONS_SUCCESS': {
      return {
        ...state,
        isSessionsLoading: false,
        sessions: action.payload.sessions.map((session) => {
          const previous = state.sessions.find((s) =>
            (session.id && s.id === session.id) || (session.path && s.path === session.path)
          );
          const isActive = session.isActive ||
            Boolean(state.sessionId && session.id === state.sessionId) ||
            Boolean(state.sessionFile && session.path === state.sessionFile);
          return { ...session, status: isActive ? undefined : previous ? previous.status : session.status };
        }),
        sessionsError: null,
      };
    }

    case 'LOAD_SESSIONS_ERROR': {
      return {
        ...state,
        isSessionsLoading: false,
        sessionsError: action.payload.error,
      };
    }

    case 'SWITCH_SESSION_START': {
      return {
        ...state,
        isSwitchingSession: true,
        statusDetail: 'Switching session...',
        lastError: null,
      };
    }

    case 'SWITCH_SESSION_SUCCESS': {
      const nextSessionId = action.payload.sessionId;
      const nextSessionFile = action.payload.sessionFile;
      return {
        ...state,
        isSwitchingSession: false,
        isHydrated: true,
        sessionId: nextSessionId,
        sessionFile: nextSessionFile,
        ...(action.payload.runtimeId || state.runtimeId ? { runtimeId: action.payload.runtimeId } : {}),
        messages: action.payload.messages,
        todo: action.payload.todo ?? null,
        hasMoreMessages: action.payload.hasMore ?? false,
        isLoadingOlderMessages: false,
        pendingApprovals: [],
        activeAssistantMessageId: null,
        pendingPromptId: null,
        lastError: null,
        sessionStats: null,
        modelStats: {},
        statusLabel: 'Connected',
        statusDetail: 'Session ready',
        sessions: state.sessions.map((s) => {
          const isActive = s.id === nextSessionId || s.path === nextSessionFile;
          return { ...s, isActive, status: isActive ? undefined : s.status };
        }),
      };
    }

    case 'SWITCH_SESSION_CANCELLED': {
      return {
        ...state,
        isSwitchingSession: false,
        statusDetail: 'Session switch was cancelled by agent extension',
      };
    }

    case 'SWITCH_SESSION_ERROR': {
      return {
        ...state,
        isSwitchingSession: false,
        lastError: action.payload.error,
        statusDetail: `Session switch error: ${action.payload.error}`,
      };
    }

    case 'LOAD_OLDER_MESSAGES_START': {
      return {
        ...state,
        isLoadingOlderMessages: true,
      };
    }

    case 'LOAD_OLDER_MESSAGES_SUCCESS': {
      const existingIds = new Set(state.messages.map((m) => m.id));
      const older = action.payload.messages.filter((m) => !existingIds.has(m.id));
      return {
        ...state,
        isLoadingOlderMessages: false,
        messages: [...older, ...state.messages],
        hasMoreMessages: action.payload.hasMore ?? false,
      };
    }

    case 'LOAD_OLDER_MESSAGES_ERROR': {
      return {
        ...state,
        isLoadingOlderMessages: false,
        statusDetail: `Error loading older messages: ${action.payload.error}`,
      };
    }

    case 'UPDATE_SESSION_STATUS': {
      const { sessionPath, sessionId, status } = action.payload;
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if ((sessionPath && s.path === sessionPath) || (sessionId && s.id === sessionId)) {
            // Runtime badges represent unseen activity, not persistent session state.
            const isActive = s.isActive ||
              Boolean(state.sessionId && s.id === state.sessionId) ||
              Boolean(state.sessionFile && s.path === state.sessionFile);
            return { ...s, status: isActive ? undefined : status };
          }
          return s;
        }),
      };
    }

    case 'TOGGLE_SIDEBAR': {
      const nextOpen =
        action.payload?.isOpen !== undefined
          ? action.payload.isOpen
          : !state.isSidebarOpen;
      return {
        ...state,
        isSidebarOpen: nextOpen,
      };
    }

    default:
      return undefined;
  }
}
