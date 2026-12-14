import type { TodoSnapshot } from './todo';
import type { SubagentReport, SubagentTask } from './agent-activity';
import type { ConnectionState } from './connection';
import type { AgentActivity, ChatTranscript } from './messages';
import type { ModelInfo, SessionStats, ThinkingLevel } from './models';
import type { SessionSummary } from './sessions';

export interface ChatSessionState {
  connectionStatus: ConnectionState;
  agentActivity: AgentActivity;
  statusLabel: string;
  statusDetail: string;
  modelInfo: ModelInfo | null;
  availableModels: ModelInfo[];
  isModelsLoading: boolean;
  thinkingLevel: ThinkingLevel | null;
  availableThinkingLevels: ThinkingLevel[];
  isChangingModel: boolean;
  sessionStats: SessionStats | null;
  modelStats: Record<string, SessionStats>;
  messages: ChatTranscript;
  hasMoreMessages?: boolean;
  isLoadingOlderMessages?: boolean;
  activeAssistantMessageId: string | null;
  pendingPromptId: string | null;
  lastError: string | null;
  sessionId: string | null;
  sessionFile: string | null;
  runtimeId?: string;
  /** Selection epoch, unaffected by focus or live hydration of the same owner. */
  conversationEpoch?: number;
  gentleMode?: string | null;
  isHydrated: boolean;
  isResetting: boolean;
  sessions: SessionSummary[];
  isSessionsLoading: boolean;
  sessionsError: string | null;
  isSwitchingSession: boolean;
  isSidebarOpen: boolean;
  pendingApprovals?: unknown[];
  subagents: SubagentTask[];
  subagentReportsBySession?: ReadonlyMap<string, ReadonlyMap<string, SubagentReport>>;
  jobsBySession?: Record<string, string[]>;
  todo?: TodoSnapshot | null;
}
