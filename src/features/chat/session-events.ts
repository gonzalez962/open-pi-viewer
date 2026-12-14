import {
  getSessionPersistenceStatusPi,
  sendExtensionUiResponsePi,
  type BridgeEventListeners,
  type BridgeStatusPayload,
} from '@infra/bridge';
import { isWebShim } from '@infra/web-oauth-access';
import {
  notifyAppEvent,
  type NotifyAppEventParams,
} from '@infra/notifications';
import { AgentOutcomeTracker } from '@core/agent-outcome';
import { CompletionNotifications } from '@core/completion-notifications';
import { parseJobChange } from '@core/job-activity';
import { parseTodo, todoFromHistory } from '@core/todo';
import { parseSubagentCompletion, parseSubagentReport, parseSubagentSnapshot } from '@core/agent-activity';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationEventType,
} from '@core/notifications';
import { loadUiPreferences, type UiPreferences } from '@infra/preferences';
import { DEFAULT_LOCALE, translate } from '@shared/i18n';
import {
  defaultDialogAdapter,
  extractChatTextDelta,
  extractThinkingDelta,
  extractToolOutput,
  isSupportedDialogExtensionUiRequest,
  type ExtensionUiDialogAdapter,
} from '@core/protocol';
import type { ChatAction, ConversationScope, ProjectChatAction } from '@core/reducer';
import { convertRpcMessageToChatMessage, hydrateChatMessages, loadSessionRecord, normalizeWorkingDirectory, updateSessionHasMessages } from '@core/session';
import { isSameProjectPath } from '@core/project-registry';
import { TurnDurationTracker, turnOwner } from './turn-duration';
import { parseQuestionStepInfo } from '@features/chat/hooks/useExtensionUiDialog';
import type {
  AssistantMessageDelta,
  AuthoritativeMessage,
  ExtensionUiRequest,
  ExtensionUiResponsePayload,
  RpcEventBase,
  SendExtensionUiResponseResult,
} from '@core/types/events';
import type { ConnectConfig } from '@core/types/connection';
import type { SessionPersistenceStatus } from '@core/types/sessions';
import type { SessionStats } from '@core/types/models';
import type { ChatSessionState } from '@core/types/chat-state';

export interface ProjectAttentionEvent {
  projectId: string;
  sessionId?: string;
  type: NotificationEventType;
}

export interface SessionEventControllerOptions {
  getCurrentConfig: () => ConnectConfig;
  getCurrentSessionId: () => string | null;
  /** Resolve the selected conversation of the event's project, not the active dock item. */
  getProjectSessionId?: (projectId: string) => string | null;
  getProjectConversation?: (projectId: string) => Pick<ChatSessionState, 'sessionId' | 'sessionFile' | 'runtimeId' | 'conversationEpoch'> | undefined;
  dispatch: (action: ProjectChatAction) => void;
  resolveTargetProjectId?: (cwd?: string) => string | undefined;
  checkPersistenceFn?: () => Promise<SessionPersistenceStatus>;
  refreshSessionStatsFn?: (owner: { workingDirectory: string; sessionId?: string; sessionFile?: string }) => Promise<SessionStats | null>;
  updateSessionMarkerFn?: (
    cwd: string,
    hasMessages: boolean
  ) => { success: boolean; error?: string };
  onStorageWarning?: (warning: string) => void;
  dialogAdapter?: ExtensionUiDialogAdapter;
  sendExtensionUiResponseFn?: (
    payload: ExtensionUiResponsePayload
  ) => Promise<SendExtensionUiResponseResult>;
  getPreferences?: () => UiPreferences;
  notifyAppEventFn?: (params: NotifyAppEventParams) => void;
  resolveNotificationOriginName?: (cwd: string) => string | Promise<string>;
  /** Return true when in-view delivery replaces system delivery for this turn. */
  onAttention?: (event: ProjectAttentionEvent) => boolean | void;
}

type QuestionToolName = 'ask_user_choice' | 'ask_user_question';

const freeTextControls: Record<QuestionToolName, string> = {
  ask_user_choice: 'Type your answer',
  ask_user_question: 'Type something.',
};

interface QuestionTool {
  cwd: string;
  sessionId: string;
  toolCallId: string;
  toolName: QuestionToolName;
  args: unknown;
}

function dialogRequestKey(cwd: string | undefined, owner: string | null | undefined, id: string, runtimeId?: string): string {
  return JSON.stringify([normalizeWorkingDirectory(cwd ?? ''), owner, runtimeId, id]);
}

interface PendingDialogRequest {
  id: string;
  cwd?: string;
  method?: string;
  sessionFile?: string;
  runtimeId?: string;
}

type WebDialogOwner = Parameters<NonNullable<ExtensionUiDialogAdapter['retireWebDialogs']>>[0];

function webDialogOwner(event: { cwd?: unknown; sessionFile?: unknown; sessionId?: unknown; runtimeId?: unknown }): WebDialogOwner | undefined {
  if (typeof event.cwd !== 'string' || !event.cwd.trim() || typeof event.sessionFile !== 'string' || !event.sessionFile.trim() ||
      typeof event.runtimeId !== 'string' || !event.runtimeId.trim()) return;
  return { cwd: event.cwd, sessionFile: event.sessionFile, runtimeId: event.runtimeId,
    sessionId: typeof event.sessionId === 'string' ? event.sessionId : undefined };
}

function isQuestionTool(name: unknown): name is QuestionToolName {
  return name === 'ask_user_question' || name === 'ask_user_choice';
}

export interface PendingPromptSnapshot {
  cwd?: string;
  sessionId?: string;
  sessionFile?: string;
  runtimeId?: string;
  messages?: unknown[];
  pendingExtensionPrompts?: ExtensionUiRequest[];
}

function snapshotQuestionTools(event: PendingPromptSnapshot): QuestionTool[] {
  if (typeof event.cwd !== 'string' || !event.cwd.trim() || typeof event.sessionId !== 'string' || !event.sessionId.trim() || !Array.isArray(event.messages)) return [];
  const cwd = normalizeWorkingDirectory(event.cwd);
  const sessionId = event.sessionId;
  const calls: QuestionTool[] = [];
  const finished = new Set<string>();
  for (const message of event.messages as Array<Record<string, unknown> | null>) {
    if (message?.role === 'toolResult' && typeof message.toolCallId === 'string') {
      finished.add(message.toolCallId);
    } else if (message?.role === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content as Array<Record<string, unknown> | null>) {
        if (block?.type !== 'toolCall' && block?.type !== 'tool_call') continue;
        const toolName = typeof block.name === 'string' ? block.name : block.toolName;
        if (typeof block.id === 'string' && block.id && isQuestionTool(toolName)) {
          calls.push({ cwd, sessionId, toolCallId: block.id, toolName, args: block.arguments !== undefined ? block.arguments : block.args });
        }
      }
    }
  }
  return calls.filter(call => !finished.has(call.toolCallId));
}

/**
 * SessionEventController coordinates Pi RPC streaming events with authoritative
 * session persistence verification:
 *
 * 1. Decouples event handling from React closures so working directory (Settings A->B)
 *    and active session identity are always read dynamically via getters.
 * 2. On assistant completion (message_end for assistant role and agent_settled),
 *    triggers an authoritative native check rather than assuming outward events imply disk flush.
 * 3. Enforces correlation identity: ignores deferred/stale native responses if the session
 *    or working directory changed while the check was in flight.
 * 4. Verifies actual file existence on disk via native Pi state before marking durable identity.
 * 5. Never lowers an existing true marker; surfaces storage warnings honestly.
 */
export class SessionEventController {
  private readonly options: SessionEventControllerOptions;
  private readonly dialogAdapter: ExtensionUiDialogAdapter;
  private readonly sendExtensionUiResponseFn: (
    payload: ExtensionUiResponsePayload
  ) => Promise<SendExtensionUiResponseResult>;
  private readonly notifyAppEventFn: (params: NotifyAppEventParams) => void;
  private readonly pendingDialogRequests = new Map<string, PendingDialogRequest>();
  private readonly expiredWebDialogs = new Set<string>();
  private readonly questionTools: QuestionTool[] = [];
  private readonly outcomeTracker = new AgentOutcomeTracker();
  private readonly turnDurations = new TurnDurationTracker();
  private readonly completions = new CompletionNotifications();
  private readonly attentionTurns = new Map<string, Map<string, boolean>>();

  constructor(options: SessionEventControllerOptions) {
    this.options = options;
    this.dialogAdapter = options.dialogAdapter ?? defaultDialogAdapter;
    this.sendExtensionUiResponseFn =
      options.sendExtensionUiResponseFn ??
      ((payload) => sendExtensionUiResponsePi(payload));
    this.notifyAppEventFn = options.notifyAppEventFn ?? notifyAppEvent;
  }

  private resolveTargetProjectId(cwd?: string): string | undefined {
    return this.options.resolveTargetProjectId
      ? this.options.resolveTargetProjectId(cwd)
      : undefined;
  }

  private retireWebDialogs(owner: WebDialogOwner, pendingIds?: ReadonlySet<string>) {
    for (const [key, req] of this.pendingDialogRequests) {
      if (req.runtimeId === owner.runtimeId && req.cwd && isSameProjectPath(req.cwd, owner.cwd) &&
          req.sessionFile && isSameProjectPath(req.sessionFile, owner.sessionFile) && !pendingIds?.has(req.id)) {
        this.pendingDialogRequests.delete(key);
      }
    }
    this.dialogAdapter.retireWebDialogs?.(owner, pendingIds);
  }

  private rememberWebHistory(cwd: string, sessionId: string, sessionFile: string) {
    const { record } = loadSessionRecord(cwd);
    if (!record || record.hasMessages || record.sessionId !== sessionId || !isSameProjectPath(record.sessionFile, sessionFile)) return;
    const result = (this.options.updateSessionMarkerFn ?? updateSessionHasMessages)(cwd, true);
    if (!result.success && result.error) this.options.onStorageWarning?.(result.error);
  }

  private observeQuestionTool(event: RpcEventBase): void {
    if (event.type !== 'tool_execution_start' && event.type !== 'tool_execution_end') return;
    if (typeof event.cwd !== 'string' || !event.cwd.trim() || typeof event.sessionId !== 'string' || !event.sessionId.trim() || typeof event.toolCallId !== 'string' || !event.toolCallId) return;
    const cwd = normalizeWorkingDirectory(event.cwd);
    const index = this.questionTools.findIndex(tool => tool.cwd === cwd && tool.sessionId === event.sessionId && tool.toolCallId === event.toolCallId);
    if (index !== -1) this.questionTools.splice(index, 1);
    if (event.type === 'tool_execution_start' && isQuestionTool(event.toolName)) {
      this.questionTools.push({ cwd, sessionId: event.sessionId, toolCallId: event.toolCallId, toolName: event.toolName, args: event.args });
    }
  }

  private descriptionsFor(request: ExtensionUiRequest, questionTools: readonly QuestionTool[]): Array<string | undefined> | undefined {
    if (!request.cwd || typeof request.sessionId !== 'string' || !request.sessionId || request.method !== 'select' || !request.options?.length || !request.title) return undefined;
    const cwd = normalizeWorkingDirectory(request.cwd);
    const step = parseQuestionStepInfo(request.title);
    const rawOptions = [...request.options];
    if (rawOptions[rawOptions.length - 1] === '← Back' || rawOptions[rawOptions.length - 1] === 'Back') rawOptions.pop();
    const multi = rawOptions[rawOptions.length - 1] === 'Done' && rawOptions.slice(0, -1).every(option => /^\[[ xX]\] /.test(option));
    if (multi) rawOptions.pop();
    const labels = multi ? rawOptions.map(option => option.slice(4)) : rawOptions;
    const exactMatches: Array<Array<string | undefined>> = [];
    const matchesWithFreeText: Array<Array<string | undefined>> = [];
    for (const tool of questionTools) {
      if (tool.cwd !== cwd || tool.sessionId !== request.sessionId || !tool.args || typeof tool.args !== 'object') continue;
      const args = tool.args as Record<string, unknown>;
      const questions = Array.isArray(args.questions) ? args.questions : [args];
      questions.forEach((value, index) => {
        if (!value || typeof value !== 'object') return;
        const question = value as Record<string, unknown>;
        if (step.isMultiStep && (index + 1 !== step.currentStep || questions.length !== step.totalSteps)) return;
        if (typeof question.question !== 'string' || !Array.isArray(question.options)) return;
        const titles = [question.question];
        if (typeof question.header === 'string' && question.header) titles.push(`${question.header}: ${question.question}`);
        if (step.isMultiStep) {
          titles.push(`${step.currentStep}/${step.totalSteps}: ${question.question}`);
          if (typeof question.header === 'string' && question.header) titles.push(`${step.currentStep}/${step.totalSteps}: ${question.header}: ${question.question}`);
        }
        if (!titles.includes(request.title!)) return;
        const options = question.options;
        const exact = options.length === labels.length;
        const hasFreeText = !multi && labels.length === options.length + 1 && labels[options.length] === freeTextControls[tool.toolName];
        if ((!exact && !hasFreeText) || options.some((option, i) => !option || typeof option !== 'object' || (option as Record<string, unknown>).label !== labels[i])) return;
        const descriptions = options.map(option => typeof option.description === 'string' ? option.description : undefined);
        if (exact) exactMatches.push(descriptions);
        else matchesWithFreeText.push([...descriptions, undefined]);
      });
    }
    // A configured marker label wins over interpreting that row as a control.
    const matches = exactMatches.length ? exactMatches : matchesWithFreeText;
    return matches.length === 1 ? matches[0] : undefined;
  }

  private emitAttention(projectId: string | undefined, sessionId: string | undefined, sessionKey: string, type: NotificationEventType | null, identity: string): boolean {
    if (!projectId || !this.options.onAttention) return false;
    let seen = this.attentionTurns.get(sessionKey);
    if (!seen) {
      if (this.attentionTurns.size >= 256) this.attentionTurns.delete(this.attentionTurns.keys().next().value!);
      seen = new Map();
      this.attentionTurns.set(sessionKey, seen);
    }
    const previous = seen.get(identity);
    if (previous !== undefined) return previous;
    if (seen.size >= 256) seen.delete(seen.keys().next().value!);
    seen.set(identity, false);
    const handled = type !== null && this.options.onAttention({ projectId, sessionId, type }) === true;
    seen.set(identity, handled);
    return handled;
  }

  /**
   * Handle incoming Pi RPC events.
   */
  public handleEvent(event: RpcEventBase): void {
    const eventType = event.type;
    const web = isWebShim();
    const targetProjectId = this.resolveTargetProjectId(event.cwd);
    const selected = targetProjectId ? this.options.getProjectConversation?.(targetProjectId) : undefined;
    const eventSessionId = typeof event.sessionId === 'string' ? event.sessionId : undefined;
    const eventSessionFile = typeof event.sessionFile === 'string' ? event.sessionFile : undefined;
    const owner = web ? webDialogOwner({ ...event, sessionFile: eventSessionFile, sessionId: eventSessionId }) : undefined;
    const currentSessionId = targetProjectId && this.options.getProjectSessionId
      ? this.options.getProjectSessionId(targetProjectId) : this.options.getCurrentSessionId();
    const isCurrentSession = !eventSessionId || !currentSessionId || eventSessionId === currentSessionId;
    const scoped = web && eventType !== 'session_status_changed';
    if (web && this.options.resolveTargetProjectId && (!targetProjectId || !event.cwd?.trim())) return;
    if (scoped && (!event.cwd?.trim() || !eventSessionId?.trim() || !eventSessionFile?.trim() ||
        (this.options.resolveTargetProjectId && !targetProjectId))) return;
    if (eventType === 'web_runtime_ready') {
      if (owner && targetProjectId && eventSessionId) this.options.dispatch({ type: 'WEB_RUNTIME_READY', targetProjectId,
        conversation: { sessionId: eventSessionId, sessionFile: owner.sessionFile, runtimeId: owner.runtimeId, bindRuntime: true } });
      return;
    }
    if (selected && scoped && isCurrentSession && selected.sessionId &&
        (!selected.sessionFile || !eventSessionFile || !isSameProjectPath(selected.sessionFile, eventSessionFile) ||
          (selected.runtimeId && selected.runtimeId !== owner?.runtimeId))) return;
    const conversation: ConversationScope | undefined = scoped && targetProjectId && eventSessionId && eventSessionFile
      ? { sessionId: eventSessionId, sessionFile: eventSessionFile, runtimeId: owner?.runtimeId, bindRuntime: true } : undefined;
    const dispatch = (action: ProjectChatAction) => this.options.dispatch(
      conversation ? { ...action, conversation } : action);
    this.observeQuestionTool(event);
    const notificationCwd = typeof event.cwd === 'string' && event.cwd.trim()
      ? event.cwd.trim()
      : this.options.getCurrentConfig().workingDirectory;
    const notifyWithOrigin = (params: NotifyAppEventParams) => {
      const folderName = notificationCwd?.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
      const deliver = (name?: string) => this.notifyAppEventFn({
        ...params,
        title: name?.trim() ? `${params.title} — ${name.trim()}` : params.title,
      });
      if (!notificationCwd || !this.options.resolveNotificationOriginName) {
        deliver(folderName);
        return;
      }
      // Event dispatch stays synchronous; capture the origin before a project switch.
      try {
        void Promise.resolve(this.options.resolveNotificationOriginName(notificationCwd))
          .then(name => deliver(name || folderName), () => deliver(folderName));
      } catch { deliver(folderName); }
    };
    const outcome = this.outcomeTracker.observe({ ...event, cwd: notificationCwd });
    const notificationEvent = this.completions.observe({ ...event, cwd: notificationCwd }, outcome);
    const attentionSessionId = typeof event.sessionId === 'string' ? event.sessionId : undefined;
    const attentionKey = JSON.stringify([targetProjectId ?? '', attentionSessionId ?? event.sessionFile ?? '']);
    if (eventType === 'agent_start') this.attentionTurns.delete(attentionKey);
    if (notificationEvent) {
      const handledInView = this.emitAttention(targetProjectId, attentionSessionId, attentionKey, outcome ?? 'task_complete', 'settled');
      const selected = targetProjectId && this.options.getProjectSessionId
        ? this.options.getProjectSessionId(targetProjectId) : this.options.getCurrentSessionId();
      if (!handledInView && (!attentionSessionId || !selected || attentionSessionId === selected || eventType !== 'agent_settled')) {
        const prefs = this.options.getPreferences ? this.options.getPreferences() : loadUiPreferences().preferences;
        const type = outcome ?? 'task_complete';
        notifyWithOrigin({ eventType: type, sessionId: attentionSessionId ?? selected ?? undefined, projectId: targetProjectId, title: translate(prefs?.language ?? DEFAULT_LOCALE, `notifications.${type}_title`), body: translate(prefs?.language ?? DEFAULT_LOCALE, `notifications.${type}_body`), preferences: prefs?.notifications ?? DEFAULT_NOTIFICATION_PREFERENCES });
      }
    }
    if (eventType === 'extension_ui_request' && isSupportedDialogExtensionUiRequest(event as unknown as ExtensionUiRequest)) {
      const id = typeof event.id === 'string' ? event.id.trim() : '';
      if (id) this.emitAttention(targetProjectId, attentionSessionId, attentionKey, 'waiting_input', `prompt:${id}`);
    }
    const jobChange = parseJobChange(event);
    const jobSessionId = typeof event.sessionId === 'string' ? event.sessionId : this.options.getCurrentSessionId();
    if (jobChange && jobSessionId) {
      this.options.dispatch({ type: 'JOB_CHANGE', payload: { sessionId: jobSessionId, change: jobChange }, targetProjectId });
    }
    if (eventType === 'web_gentle_mode' || (web && eventType === 'extension_ui_request' && event.method === 'notify')) {
      if (!web || !targetProjectId || typeof event.cwd !== 'string' || !event.cwd.trim() ||
          typeof event.sessionId !== 'string' || !event.sessionId.trim() ||
          typeof event.sessionFile !== 'string' || !event.sessionFile.trim()) return;
      const owner = { sessionId: event.sessionId, sessionFile: event.sessionFile };
      if (eventType === 'web_gentle_mode') {
        if (event.gentleMode === null || (typeof event.gentleMode === 'string' && event.gentleMode.trim())) {
          dispatch({ type: 'WEB_GENTLE_MODE', targetProjectId, payload: { ...owner, gentleMode: event.gentleMode } });
        }
      } else if (typeof event.message === 'string' && event.message.trim()) {
        // Suppress the exact routine info notice, not warnings or unclassified output.
        if (event.notifyType === 'info' && /^Skill registry refreshed \([0-9]+ skills\)$/.test(event.message)) return;
        dispatch({ type: 'WEB_COMMAND_NOTICE', targetProjectId, payload: { ...owner, content: event.message } });
      }
      return;
    }
    if (eventType === 'runtime_snapshot') {
      if (web && (!targetProjectId || typeof event.cwd !== 'string' || !event.cwd.trim() ||
          typeof event.sessionId !== 'string' || !event.sessionId.trim() ||
          typeof event.sessionFile !== 'string' || !event.sessionFile.trim())) return;
      this.turnDurations.reset(turnOwner(event.cwd, event.sessionId, event.sessionFile));
      const selected = targetProjectId && this.options.getProjectSessionId
        ? this.options.getProjectSessionId(targetProjectId) : this.options.getCurrentSessionId();
      if (typeof event.sessionId === 'string' && Array.isArray(event.activeJobs)) {
        this.options.dispatch({ type: 'JOB_SNAPSHOT', payload: { sessionId: event.sessionId, jobs: event.activeJobs as string[] }, targetProjectId });
      }
      if (!selected || !event.sessionId || selected === event.sessionId) {
        const streaming = web && event.streamingMessage && typeof event.streamingMessage === 'object'
          ? convertRpcMessageToChatMessage(event.streamingMessage as Record<string, unknown>, -1) : null;
        dispatch({
          type: 'SESSION_READY', targetProjectId,
          payload: {
            sessionId: event.sessionId as string,
            sessionFile: event.sessionFile as string,
            messages: hydrateChatMessages(event.messages as unknown[] ?? []),
            todo: parseTodo(event.todo) ?? todoFromHistory(event.messages as unknown[] ?? []),
            activity: event.activity as 'idle' | 'busy' | 'waiting',
            activeJobs: Array.isArray(event.activeJobs) ? event.activeJobs as string[] : undefined,
            ...(web ? {
              liveSnapshot: true,
              runtimeId: owner?.runtimeId,
              ...(streaming ? { streamingMessage: { ...streaming, isStreaming: true } } : {}),
              gentleMode: typeof event.gentleMode === 'string' && event.gentleMode.trim() ? event.gentleMode : null,
            } : {}),
            hasMore: typeof event.hasMore === 'boolean' ? event.hasMore : undefined,
          },
        });
      }
      this.restorePendingExtensionPrompts(event as RpcEventBase & PendingPromptSnapshot);
      return;
    }

    // A sibling session can finish while another is selected. Only an explicit
    // bridge owner can assign a report; never substitute the selected session.
    if (eventSessionId?.trim() && eventSessionFile?.trim() && (!this.options.resolveTargetProjectId || targetProjectId)) {
      const report = eventType === 'tool_execution_end' && typeof event.toolCallId === 'string' && event.toolCallId
        ? parseSubagentReport(event.toolName, event.result, event.isError)
        : eventType === 'message_end'
          ? parseSubagentCompletion(event.message)
          : undefined;
      if (report) (isCurrentSession ? dispatch : this.options.dispatch)({ type: 'REPORT_SUBAGENT_TASK', payload: { sessionId: eventSessionId, sessionFile: eventSessionFile, report }, targetProjectId });
    }

    if (eventType === 'session_status_changed') {
      const payload = event as any;
      if (payload.status) {
        dispatch({
          type: 'UPDATE_SESSION_STATUS',
          payload: {
            sessionPath: payload.sessionPath,
            sessionId: payload.sessionId,
            status: payload.status,
          },
          targetProjectId,
        });
      }
      return;
    }

    if (eventType === 'web_extension_ui_expired') {
      if (typeof event.id === 'string' && typeof event.cwd === 'string' && eventSessionFile) {
        const key = dialogRequestKey(event.cwd, eventSessionFile, event.id.trim(), owner?.runtimeId);
        this.pendingDialogRequests.delete(key);
        this.rememberExpiredWebDialog(key);
        if (owner) this.dialogAdapter.retireWebDialogs?.(owner,
          new Set([...this.pendingDialogRequests.values()].filter(req => req.runtimeId === owner.runtimeId).map(req => req.id)));
      }
      return;
    }

    if (eventType === 'web_runtime_activity') {
      const { activity, handledPromptId } = event;
      if (eventSessionId?.trim() && eventSessionId === currentSessionId && eventSessionFile?.trim() &&
          typeof event.cwd === 'string' && event.cwd.trim() &&
          (this.options.resolveTargetProjectId ? targetProjectId :
            normalizeWorkingDirectory(event.cwd) === normalizeWorkingDirectory(this.options.getCurrentConfig().workingDirectory)) &&
          (activity === 'idle' || activity === 'busy' || activity === 'waiting')) {
        dispatch({
          type: 'WEB_RUNTIME_ACTIVITY', targetProjectId,
          payload: { sessionId: eventSessionId, sessionFile: eventSessionFile, activity,
            handledPromptId: typeof handledPromptId === 'string' ? handledPromptId : undefined },
        });
      }
      return;
    }

    if (!isCurrentSession) {
      const dispatch = this.options.dispatch;
      if (eventType === 'message_start' || eventType === 'message_update') {
        dispatch({
          type: 'UPDATE_SESSION_STATUS',
          payload: {
            sessionPath: (event as any).sessionFile,
            sessionId: (event as any).sessionId,
            status: 'working',
          },
          targetProjectId,
        });
      } else if (eventType === 'agent_end' || eventType === 'agent_settled') {
        dispatch({
          type: 'UPDATE_SESSION_STATUS',
          payload: {
            sessionPath: (event as any).sessionFile,
            sessionId: (event as any).sessionId,
            status: 'completed',
          },
          targetProjectId,
        });
      } else if (eventType === 'extension_ui_request') {
        const req = event as unknown as ExtensionUiRequest;
        if (req && req.method !== 'setWidget' && isSupportedDialogExtensionUiRequest(req)) {
          dispatch({
            type: 'UPDATE_SESSION_STATUS',
            payload: {
              sessionPath: (event as any).sessionFile,
              sessionId: (event as any).sessionId,
              status: 'waiting',
            },
            targetProjectId,
          });
          void this.handleExtensionUiRequest(req);
        }
      }
      return;
    }

    const durationOwner = turnOwner(event.cwd, eventSessionId, eventSessionFile);
    const duration = durationOwner && (!this.options.resolveTargetProjectId || targetProjectId)
      ? this.turnDurations.observe(event, durationOwner) : undefined;

    if (eventType === 'message_start') {
      const msg = event.message as AuthoritativeMessage;
      if (msg) {
        dispatch({
          type: 'EVENT_MESSAGE_START',
          payload: { message: msg, ...(owner ? { web: true, requestId: typeof event.requestId === 'string' ? event.requestId : undefined } : {}) },
          targetProjectId,
        });
      }
    } else if (eventType === 'message_update') {
      const deltaObj = event.assistantMessageEvent as AssistantMessageDelta;
      const textDelta = extractChatTextDelta(deltaObj);
      if (textDelta) {
        dispatch({
          type: 'EVENT_MESSAGE_UPDATE',
          payload: {
            delta: textDelta,
            contentIndex: deltaObj?.contentIndex,
          },
          targetProjectId,
        });
      }
      const thinkingDelta = extractThinkingDelta(deltaObj);
      if (thinkingDelta) {
        dispatch({
          type: 'EVENT_THINKING_UPDATE',
          payload: { delta: thinkingDelta },
          targetProjectId,
        });
      }
    } else if (eventType === 'tool_execution_start') {
      const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : '';
      const toolName = typeof event.toolName === 'string' ? event.toolName : '';
      if (toolCallId) {
        dispatch({
          type: 'EVENT_TOOL_EXECUTION_START',
          payload: {
            toolCallId,
            toolName,
            args: (event.args as Record<string, unknown> | string) ?? undefined,
          },
          targetProjectId,
        });
      }
    } else if (eventType === 'tool_execution_update') {
      const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : '';
      if (toolCallId) {
        const output = extractToolOutput(event.partialResult);
        dispatch({
          type: 'EVENT_TOOL_EXECUTION_UPDATE',
          payload: { toolCallId, output },
          targetProjectId,
        });
      }
    } else if (eventType === 'tool_execution_end') {
      const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : '';
      if (toolCallId) {
        const result = event.result as { details?: { gentleTodo?: unknown; error?: unknown } } | undefined;
        const todo = event.toolName === 'todo' && !event.isError && !result?.details?.error ? parseTodo(result?.details?.gentleTodo) : null;
        if (todo) dispatch({ type: 'UPDATE_TODO', payload: { todo }, targetProjectId });
        const output = extractToolOutput(event.result);
        dispatch({
          type: 'EVENT_TOOL_EXECUTION_END',
          payload: {
            toolCallId,
            output,
            isError: Boolean(event.isError),
          },
          targetProjectId,
        });
      }
    } else if (eventType === 'message_end') {
      const msg = event.message as AuthoritativeMessage;
      if (msg) {
        dispatch({
          type: 'EVENT_MESSAGE_END',
          payload: { message: msg },
          targetProjectId,
        });

        // Trigger native persistence check and stats refresh only when an assistant message completed
        if (msg.role === 'assistant') {
          if (owner && eventSessionId) this.rememberWebHistory(owner.cwd, eventSessionId, owner.sessionFile);
          else if (!web || !this.options.getProjectConversation) void this.verifyAndPersistCurrentSession();
          void this.refreshSessionStats(event.cwd, currentSessionId, eventSessionFile, owner?.runtimeId);
        }
      }
    } else if (eventType === 'agent_end') {
      dispatch({
        type: 'EVENT_AGENT_END',
        payload: { willRetry: Boolean(event.willRetry) },
        targetProjectId,
      });
    } else if (eventType === 'agent_settled') {
      dispatch(duration && durationOwner && eventSessionId && eventSessionFile
        ? { type: 'EVENT_AGENT_SETTLED', payload: { duration: { ...duration, owner: durationOwner, sessionId: eventSessionId, sessionFile: eventSessionFile } }, targetProjectId }
        : { type: 'EVENT_AGENT_SETTLED', targetProjectId });
      // When agent settled, run verification to ensure any completed turns are persisted and stats updated
      if (!web || !this.options.getProjectConversation) void this.verifyAndPersistCurrentSession();
      void this.refreshSessionStats(event.cwd, currentSessionId, eventSessionFile, owner?.runtimeId);

    } else if (eventType === 'extension_ui_request') {
      const req = event as unknown as ExtensionUiRequest;
      if (req && req.method === 'setWidget') {
        if (
          req.widgetKey === 'gentle-agents' &&
          Array.isArray(req.widgetLines) &&
          req.widgetLines.length > 0
        ) {
          const firstLine = req.widgetLines[0];
          if (typeof firstLine === 'string' && firstLine.length <= 262144) {
            try {
              const parsed = JSON.parse(firstLine);
              const activeTasks = parseSubagentSnapshot(parsed);
              if (activeTasks !== null) {
                dispatch({
                  type: 'UPDATE_SUBAGENT_ACTIVITY',
                  payload: { tasks: activeTasks, sessionFile: eventSessionFile },
                  targetProjectId,
                });
              }
            } catch {
              // Malformed JSON fails safely: do not dispatch, do not corrupt state
            }
          }
        }
        return;
      }

      if (req && isSupportedDialogExtensionUiRequest(req)) {
        void this.handleExtensionUiRequest(req);

        const prefs = this.options.getPreferences
          ? this.options.getPreferences()
          : loadUiPreferences().preferences;
        const notificationPrefs =
          prefs?.notifications ?? DEFAULT_NOTIFICATION_PREFERENCES;
        const locale = prefs?.language ?? DEFAULT_LOCALE;

        notifyWithOrigin({
          eventType: 'waiting_input',
          sessionId: currentSessionId ?? undefined,
          projectId: targetProjectId ?? undefined,
          title: translate(locale, 'notifications.waiting_input_title'),
          body: translate(locale, 'notifications.waiting_input_body'),
          preferences: notificationPrefs,
        });
      }
    }
  }

  /**
   * Handle incoming Pi bridge status changes.
   */
  public handleStatusChange(status: BridgeStatusPayload): void {
    const targetProjectId = this.resolveTargetProjectId(status.cwd ?? undefined);
    const web = isWebShim();
    const scoped = web && Boolean(status.sessionFile);
    if (web && (!status.cwd || !targetProjectId)) return;
    const owner = web ? webDialogOwner(status) : undefined;
    const selected = targetProjectId ? this.options.getProjectConversation?.(targetProjectId) : undefined;
    if (owner && (status.state === 'disconnected' || status.state === 'error')) this.retireWebDialogs(owner);
    if (owner && selected?.sessionId === status.sessionId && selected?.runtimeId && selected.runtimeId !== owner.runtimeId) return;
    const dispatch = (action: ProjectChatAction) => this.options.dispatch(owner && status.sessionId
      ? { ...action, conversation: { sessionId: status.sessionId, sessionFile: owner.sessionFile, runtimeId: owner.runtimeId } } : action);
    if (status.state !== 'connected') this.turnDurations.reset(turnOwner(status.cwd, status.sessionId, status.sessionFile));
    if (status.state === 'disconnected' || status.state === 'error') {
      const cwd = status.cwd ? normalizeWorkingDirectory(status.cwd) : undefined;
      for (let i = this.questionTools.length - 1; i >= 0; i--) {
        const tool = this.questionTools[i];
        if ((!cwd || tool.cwd === cwd) && (!status.sessionId || tool.sessionId === status.sessionId)) this.questionTools.splice(i, 1);
      }
      this.completions.clear({ type: 'disconnect', cwd: status.cwd ?? this.options.getCurrentConfig().workingDirectory, sessionId: status.sessionId, sessionFile: status.sessionFile });
    }
    if (status.state === 'error' && (!owner || !selected || selected.sessionId === status.sessionId)) {
      const key = JSON.stringify([targetProjectId ?? '', status.sessionId ?? '']);
      this.emitAttention(targetProjectId, status.sessionId ?? undefined, key, 'error', `status:${status.detail ?? ''}`);
    }
    if (!status.sessionId && status.sessionFile && (status.state === 'disconnected' || status.state === 'error')) {
      this.options.dispatch({ type: 'SESSION_FILE_EXIT', payload: { sessionFile: status.sessionFile, error: status.state === 'error' ? status.detail : undefined, detail: status.detail }, targetProjectId });
      return;
    }
    const expectedSessionId = targetProjectId && this.options.getProjectSessionId
      ? this.options.getProjectSessionId(targetProjectId)
      : this.options.getCurrentSessionId();
    if (status.sessionId && expectedSessionId && status.sessionId !== expectedSessionId) {
      if (status.state === 'disconnected' || status.state === 'error') {
        this.options.dispatch({ type: 'CLEAR_SESSION_JOBS', payload: { sessionId: status.sessionId }, targetProjectId });
      }
      return;
    }
    if (status.state === 'connected') {
      dispatch({
        type: 'CONNECT_SUCCESS',
        payload: { model: status.model, detail: status.detail },
        targetProjectId,
      });
    } else if (status.state === 'connecting') {
      dispatch({
        type: 'CONNECT_START',
        payload: { detail: status.detail },
        targetProjectId,
      });
    } else if (status.state === 'disconnected') {
      if (!owner) this.cancelPendingDialogRequests(status.cwd ?? undefined);
      dispatch({
        type: 'DISCONNECT',
        payload: { detail: status.detail, sessionId: status.sessionId ?? undefined, ...(scoped && status.sessionFile ? { sessionFile: status.sessionFile } : {}) },
        targetProjectId,
      });
    } else if (status.state === 'error') {
      if (!owner) this.cancelPendingDialogRequests(status.cwd ?? undefined);
      dispatch({
        type: 'PROCESS_EXIT',
        payload: { error: status.detail, sessionId: status.sessionId ?? undefined, ...(scoped && status.sessionFile ? { sessionFile: status.sessionFile } : {}) },
        targetProjectId,
      });
    }
  }

  /**
   * Handle incoming bridge error.
   */
  public handleError(error: string): void {
    this.turnDurations.reset();
    this.questionTools.length = 0;
    this.cancelPendingDialogRequests();
    const targetProjectId = this.resolveTargetProjectId(undefined);
    this.options.dispatch({
      type: 'CONNECT_FAIL',
      payload: { error },
      targetProjectId,
    });
  }

  /**
   * Cancel any pending dialog requests on disconnect or fatal bridge error.
   * If cwd is provided, only pending dialogs matching that working directory are cancelled.
   * If cwd is omitted, all pending dialogs are cancelled.
   */
  public cancelPendingDialogRequests(cwd?: string, detachOnly = false): void {
    const targetNorm = cwd ? normalizeWorkingDirectory(cwd) : undefined;
    const activeCwd = this.options.getCurrentConfig().workingDirectory;
    const activeNorm = activeCwd ? normalizeWorkingDirectory(activeCwd) : undefined;
    const isTargetActive = Boolean(targetNorm && activeNorm && targetNorm === activeNorm);
    const toCancel: PendingDialogRequest[] = [];

    for (const [key, req] of this.pendingDialogRequests.entries()) {
      if (!targetNorm) {
        toCancel.push(req);
        this.pendingDialogRequests.delete(key);
      } else {
        const reqNorm = req.cwd ? normalizeWorkingDirectory(req.cwd) : undefined;
        const shouldCancel = reqNorm ? reqNorm === targetNorm : isTargetActive;
        if (shouldCancel) {
          toCancel.push(req);
          this.pendingDialogRequests.delete(key);
        }
      }
    }

    for (const req of detachOnly ? [] : toCancel) {
      void this.sendExtensionUiResponseFn({
        id: req.id,
        cancelled: true,
        ...(req.sessionFile ? { sessionFile: req.sessionFile } : {}),
        ...(req.cwd ? { cwd: req.cwd } : {}),
        ...(req.runtimeId ? { runtimeId: req.runtimeId } : {}),
      }).catch(() => {});
    }

    if (typeof this.dialogAdapter.cancelPending === 'function') {
      try {
        this.dialogAdapter.cancelPending(cwd, activeCwd);
      } catch {
        // Safe adapter execution
      }
    }
  }

  /** Restore pending dialogs using only the raw history from their snapshot, not the live cache. */
  public restorePendingExtensionPrompts(snapshot: PendingPromptSnapshot): void {
    const { cwd, sessionId, sessionFile, runtimeId, pendingExtensionPrompts } = snapshot;
    const owner = isWebShim() ? webDialogOwner(snapshot) : undefined;
    if (owner && pendingExtensionPrompts) this.retireWebDialogs(owner, new Set(pendingExtensionPrompts.map(request => request.id.trim())));
    if (!pendingExtensionPrompts?.length) return;
    const questionTools = snapshotQuestionTools(snapshot);
    for (const request of pendingExtensionPrompts) {
      const ownedRequest = {
        ...request, cwd: request.cwd ?? cwd,
        sessionId: request.sessionId ?? sessionId, sessionFile: request.sessionFile ?? sessionFile,
        ...(runtimeId ? { runtimeId } : {}),
      };
      if (owner && (ownedRequest.sessionId !== sessionId || !ownedRequest.cwd || !isSameProjectPath(ownedRequest.cwd, owner.cwd) ||
          typeof ownedRequest.sessionFile !== 'string' || !isSameProjectPath(ownedRequest.sessionFile, owner.sessionFile))) continue;
      const sameFile = typeof sessionFile === 'string' && !!sessionFile.trim() && ownedRequest.sessionFile === sessionFile;
      void this.showExtensionUiRequest(ownedRequest, sameFile ? questionTools : []);
    }
  }

  private rememberExpiredWebDialog(key: string) {
    this.expiredWebDialogs.add(key);
    if (this.expiredWebDialogs.size > 256) this.expiredWebDialogs.delete(this.expiredWebDialogs.values().next().value!);
  }

  /**
   * Handle an interactive extension UI dialog request (select, input, confirm).
   * Prompts the user through the dialog adapter and sends the response back to Pi RPC.
   * Adapter failures can trigger best-effort cancellation; failed web submissions are never replayed.
   */
  public handleExtensionUiRequest(request: ExtensionUiRequest): Promise<void> {
    return this.showExtensionUiRequest(request, this.questionTools);
  }

  private async showExtensionUiRequest(request: ExtensionUiRequest, questionTools: readonly QuestionTool[]): Promise<void> {
    const id = typeof request.id === 'string' ? request.id.trim() : '';
    if (!id) {
      return;
    }
    const reqCwd =
      typeof request.cwd === 'string' && request.cwd.trim()
        ? request.cwd.trim()
        : undefined;
    const activeCwd = this.options.getCurrentConfig().workingDirectory;
    const originCwd = reqCwd ?? (activeCwd?.trim() || undefined);
    const targetProjectId = reqCwd ? this.resolveTargetProjectId(reqCwd) : undefined;
    const currentSession = targetProjectId && this.options.getProjectSessionId
      ? this.options.getProjectSessionId(targetProjectId)
      : (!reqCwd || (activeCwd && normalizeWorkingDirectory(reqCwd) === normalizeWorkingDirectory(activeCwd)) ? this.options.getCurrentSessionId() : null);
    const requestSessionId = typeof request.sessionId === 'string' ? request.sessionId : undefined;
    const originSessionId = requestSessionId ?? (!request.sessionFile ? currentSession ?? undefined : undefined);
    const descriptions = this.descriptionsFor(request, questionTools);
    const { optionDescriptions: _untrustedDescriptions, ...trustedRequest } = request;
    const dialogRequest = { ...trustedRequest, cwd: originCwd, sessionId: originSessionId, ...(descriptions ? { optionDescriptions: descriptions } : {}) };
    const web = isWebShim();
    const requestFile = typeof request.sessionFile === 'string' ? request.sessionFile : undefined;
    const owner = web ? requestFile ?? requestSessionId : requestSessionId ?? requestFile;
    const runtimeId = web ? request.runtimeId : undefined;
    if (web && this.options.getProjectConversation && (!requestFile || !reqCwd || !targetProjectId)) return;
    const requestEpoch = targetProjectId ? this.options.getProjectConversation?.(targetProjectId)?.conversationEpoch : undefined;
    const key = dialogRequestKey(reqCwd, owner, id, runtimeId);
    const deadline = web && typeof request.timeout === 'number' && Number.isFinite(request.timeout) && request.timeout > 0
      ? Date.now() + request.timeout : undefined;
    const expired = () => {
      if (deadline === undefined || Date.now() < deadline) return false;
      this.pendingDialogRequests.delete(key);
      this.rememberExpiredWebDialog(key);
      return true;
    };

    if (this.expiredWebDialogs.has(key) || this.pendingDialogRequests.has(key)) {
      return;
    }
    const pending = { id, cwd: reqCwd, method: request.method, sessionFile: requestFile, runtimeId };
    this.pendingDialogRequests.set(key, pending);

    try {
      let responsePayload: ExtensionUiResponsePayload;

      if (request.method === 'select') {
        const choice = await this.dialogAdapter.select(dialogRequest);
        if (choice === null || choice === undefined) {
          responsePayload = {
            id,
            method: 'select',
            cancelled: true,
            ...(reqCwd ? { cwd: reqCwd } : {}),
          };
        } else {
          responsePayload = {
            id,
            method: 'select',
            value: choice,
            ...(reqCwd ? { cwd: reqCwd } : {}),
          };
        }
      } else if (request.method === 'input') {
        const val = await this.dialogAdapter.input(dialogRequest);
        if (val === null || val === undefined) {
          responsePayload = {
            id,
            method: 'input',
            cancelled: true,
            ...(reqCwd ? { cwd: reqCwd } : {}),
          };
        } else {
          responsePayload = {
            id,
            method: 'input',
            value: val,
            ...(reqCwd ? { cwd: reqCwd } : {}),
          };
        }
      } else if (request.method === 'confirm') {
        const conf = await this.dialogAdapter.confirm(dialogRequest);
        if (conf === null || conf === undefined) {
          responsePayload = {
            id,
            method: 'confirm',
            cancelled: true,
            ...(reqCwd ? { cwd: reqCwd } : {}),
          };
        } else {
          responsePayload = {
            id,
            method: 'confirm',
            confirmed: conf,
            ...(reqCwd ? { cwd: reqCwd } : {}),
          };
        }
      } else {
        responsePayload = {
          id,
          method: request.method,
          cancelled: true,
          ...(reqCwd ? { cwd: reqCwd } : {}),
        };
      }

      // Check if session was disconnected while dialog was awaiting user input
      if (this.pendingDialogRequests.get(key) !== pending || expired()) {
        return;
      }
      this.pendingDialogRequests.delete(key);
      const payload = { ...responsePayload, ...(requestFile !== undefined ? { sessionFile: requestFile } : {}),
        ...(runtimeId ? { runtimeId } : {}) };
      if (web) {
        try {
          // Never let an unowned web reply fall back to whichever session is active.
          if (requestFile?.trim() && (await this.sendExtensionUiResponseFn(payload)).success) return;
        } catch {
          // Report the rejection below without sending a replacement reply.
        }
        const content = 'Could not send the extension dialog reply to the originating Pi session.';
        if (targetProjectId && originSessionId && requestFile) {
          this.options.dispatch({ type: 'WEB_COMMAND_NOTICE', targetProjectId,
            conversation: { sessionId: originSessionId, sessionFile: requestFile, runtimeId, epoch: requestEpoch },
            payload: { sessionId: originSessionId, sessionFile: requestFile, content } });
        } else if (!this.options.resolveTargetProjectId && !runtimeId) {
          this.options.dispatch({ type: 'ADD_SYSTEM_MESSAGE', payload: { content } });
        }
      } else {
        await this.sendExtensionUiResponseFn(payload);
      }
    } catch {
      // Only a request still awaiting dialog interaction can be cancelled here.
      if (this.pendingDialogRequests.get(key) === pending && !expired()) {
        this.pendingDialogRequests.delete(key);
        try {
          await this.sendExtensionUiResponseFn({
            id,
            method: request.method,
            cancelled: true,
            ...(typeof request.sessionFile === 'string' ? { sessionFile: request.sessionFile } : {}),
            ...(reqCwd ? { cwd: reqCwd } : {}),
            ...(runtimeId ? { runtimeId } : {}),
          });
        } catch {
          // Best-effort cancellation attempted
        }
      }
    }
  }

  /**
   * Create BridgeEventListeners interface bound dynamically to this controller.
   */
  public asBridgeListeners(): BridgeEventListeners {
    return {
      onEvent: (event: RpcEventBase) => this.handleEvent(event),
      onStatusChange: (status: BridgeStatusPayload) =>
        this.handleStatusChange(status),
      onError: (error: string) => this.handleError(error),
    };
  }

  /** Refresh session token and context statistics for the originating conversation. */
  public async refreshSessionStats(cwd?: string, sessionId?: string | null, sessionFile?: string, runtimeId?: string): Promise<void> {
    if (!this.options.refreshSessionStatsFn) return;
    const workingDirectory = cwd || this.options.getCurrentConfig().workingDirectory;
    const targetProjectId = this.resolveTargetProjectId(workingDirectory);
    const expectedSessionId = sessionId ?? (targetProjectId && this.options.getProjectSessionId
      ? this.options.getProjectSessionId(targetProjectId) : this.options.getCurrentSessionId());
    const epoch = targetProjectId ? this.options.getProjectConversation?.(targetProjectId)?.conversationEpoch : undefined;
    try {
      const stats = await this.options.refreshSessionStatsFn({ workingDirectory, sessionId: expectedSessionId ?? undefined, sessionFile });
      const currentSessionId = targetProjectId && this.options.getProjectSessionId
        ? this.options.getProjectSessionId(targetProjectId) : this.options.getCurrentSessionId();
      if (stats && currentSessionId === expectedSessionId && (!stats.sessionId || stats.sessionId === expectedSessionId) &&
          (targetProjectId || normalizeWorkingDirectory(this.options.getCurrentConfig().workingDirectory) === normalizeWorkingDirectory(workingDirectory))) {
        this.options.dispatch({
          type: 'SET_SESSION_STATS', targetProjectId,
          ...(runtimeId && targetProjectId ? { conversation: { sessionId: expectedSessionId, sessionFile, runtimeId, epoch } } : {}),
          payload: { stats },
        });
      }
    } catch {
      // Non-critical background metric fetch failure
    }
  }

  /**
   * Authoritatively verify active session persistence via native check and update durable marker:
   * 1. Captures expected session ID and working directory at dispatch time.
   * 2. Queues get_state to Pi RPC through native backend, establishing execution ordering after message_end.
   * 3. Native command confirms the actual existence of the session file on disk.
   * 4. Correlates returned identity against expected identity: if cwd, session ID, or generation changed,
   *    or if the result belongs to a stale/different session, the async result is ignored.
   * 5. If file_exists is confirmed, marks durable storage with hasMessages: true (never lowering a true marker).
   * 6. Surfacing any storage warnings to the user honestly.
   */
  public async verifyAndPersistCurrentSession(): Promise<boolean> {
    const expectedConfig = this.options.getCurrentConfig();
    const expectedCwd = expectedConfig.workingDirectory;
    const expectedSessionId = this.options.getCurrentSessionId();

    // If there is no active session ID yet, we cannot verify persistence
    if (!expectedSessionId) {
      return false;
    }

    const checkFn =
      this.options.checkPersistenceFn ?? getSessionPersistenceStatusPi;
    const updateMarker =
      this.options.updateSessionMarkerFn ?? updateSessionHasMessages;

    try {
      const status = await checkFn();

      // 1. Session ID correlation: Has session ID changed (e.g. New conversation reset)?
      const currentSessionId = this.options.getCurrentSessionId();
      if (
        currentSessionId !== expectedSessionId ||
        status.sessionId !== expectedSessionId
      ) {
        return false; // Discard deferred/stale response for superseded session
      }

      // 2. Working directory correlation: Has Settings cwd changed (e.g. A -> B)?
      const currentConfig = this.options.getCurrentConfig();
      const currentNorm = normalizeWorkingDirectory(currentConfig.workingDirectory);
      const expectedNorm = normalizeWorkingDirectory(expectedCwd);
      const statusNorm = normalizeWorkingDirectory(status.canonicalCwd);

      if (currentNorm !== expectedNorm) {
        return false; // Discard stale result from previous working directory
      }

      // Native canonical cwd must match current directory
      if (
        statusNorm !== currentNorm &&
        statusNorm.toLowerCase() !== currentNorm.toLowerCase()
      ) {
        return false;
      }

      // 3. File existence verification: Did native confirm file actually exists on disk?
      if (!status.fileExists) {
        return false;
      }

      // 4. Update durable storage marker for expectedCwd (never lowers existing true marker)
      const saveRes = updateMarker(expectedCwd, true);
      if (!saveRes.success && saveRes.error) {
        this.options.onStorageWarning?.(saveRes.error);
      }

      return true;
    } catch {
      // Native check failed or bridge error: do not speculate or set marker
      return false;
    }
  }
}

/**
 * Whether a dispatched chat action should also trigger a workspace/file-tree refresh.
 * Extracted from App.tsx's former inline `handleEventDispatch`, which fused this decision
 * with the dispatch call itself (odd/tasks/architecture-restructure.md, T5d: the
 * session-events hook takes an `onWorkspaceChanged` callback instead of importing the
 * workspace feature directly). A completed tool execution or the agent settling after a
 * turn are the two events that can plausibly have altered files on disk.
 */
export function shouldRefreshWorkspaceOnEvent(
  action: ChatAction & { targetProjectId?: string }
): boolean {
  return action.type === 'EVENT_TOOL_EXECUTION_END' || action.type === 'EVENT_AGENT_SETTLED';
}
