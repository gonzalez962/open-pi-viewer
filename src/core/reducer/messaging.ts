import {
  extractImagesFromMessage,
  extractTextFromContent,
  parseMessageBlocks,
} from '../protocol';
import { isMessageEmpty } from '../prompt-controls-utils';
import { normalizeWorkingDirectory, readMessageInstant, readReportedAssistantModels } from '../session';
import type { AuthoritativeMessage } from '../types/events';
import type { ChatMessage, ImageContent, ToolCallBlock } from '../types/messages';
import type { ChatSessionState } from '../types/chat-state';
import type { ChatAction } from './index';

export type MessagingAction =
  | {
      type: 'PROMPT_SUBMIT';
      payload: { id: string; message: string; images?: ImageContent[] };
    }
  | { type: 'PROMPT_ACCEPTED'; payload: { id: string } }
  | { type: 'WEB_RUNTIME_ACTIVITY'; payload: { sessionId: string; sessionFile: string; activity: 'idle' | 'busy' | 'waiting'; handledPromptId?: string } }
  | { type: 'PROMPT_REJECTED'; payload: { id: string; error: string; recoverable?: boolean } }
  | { type: 'WEB_PROMPT_UNKNOWN'; payload: { id: string } }
  | {
      type: 'PROMPT_QUEUED';
      payload: { id: string; message: string; images?: ImageContent[] };
    }
  | { type: 'QUEUED_PROMPT_REJECTED'; payload: { id: string; error: string } }
  | {
      type: 'EVENT_MESSAGE_START';
      payload: { message: AuthoritativeMessage; web?: boolean; requestId?: string };
    }
  | {
      type: 'EVENT_MESSAGE_UPDATE';
      payload: { delta?: string; contentIndex?: number };
    }
  | {
      type: 'EVENT_THINKING_UPDATE';
      payload: { delta: string };
    }
  | {
      type: 'EVENT_MESSAGE_END';
      payload: { message: AuthoritativeMessage };
    }
  | { type: 'EVENT_AGENT_END'; payload?: { willRetry?: boolean } }
  | { type: 'EVENT_AGENT_SETTLED'; payload?: { duration?: { owner: string; sessionId: string; sessionFile: string; timestamp: number; text: string; elapsedMs: number } } }
  | { type: 'ABORT_CLICKED' }
  | { type: 'ABORT_COMPLETED'; payload?: { promptId?: string | null } }
  | { type: 'CLEAR_MESSAGES' }
  | { type: 'ADD_SYSTEM_MESSAGE'; payload: { content: string } }
  | { type: 'WEB_COMMAND_NOTICE'; payload: { sessionId: string; sessionFile: string; content: string } };

/**
 * Insert `newMessage` before any trailing run of queued user messages, so a newly started
 * assistant message never renders after a steering prompt that Pi hasn't echoed yet.
 */
export function insertBeforeTrailingQueued(
  messages: ChatMessage[],
  newMessage: ChatMessage
): ChatMessage[] {
  let idx = messages.length;
  while (idx > 0 && messages[idx - 1].role === 'user' && messages[idx - 1].isQueued) {
    idx--;
  }
  return [...messages.slice(0, idx), newMessage, ...messages.slice(idx)];
}

/**
 * Messaging slice: prompt submission, streaming assistant deltas, message reconciliation, abort.
 */
export function messagingReducer(
  state: ChatSessionState,
  action: ChatAction
): ChatSessionState | undefined {
  switch (action.type) {
    case 'PROMPT_SUBMIT': {
      const sentAtMs = Date.now();
      const userMessage: ChatMessage = {
        id: action.payload.id,
        role: 'user',
        content: action.payload.message,
        timestamp: new Date(sentAtMs).toLocaleTimeString(),
        sentAtMs,
        images:
          action.payload.images && action.payload.images.length > 0
            ? action.payload.images
            : undefined,
      };

      return {
        ...state,
        messages: [...state.messages, userMessage],
        agentActivity: 'busy',
        pendingPromptId: action.payload.id,
        statusLabel: 'Running',
        statusDetail: 'Prompt sent, waiting for agent response...',
        lastError: null,
      };
    }

    case 'PROMPT_ACCEPTED': {
      // Must be connected, have an active pending prompt, and require explicit matching ID
      if (
        state.connectionStatus !== 'connected' ||
        !state.pendingPromptId ||
        !action.payload?.id ||
        state.pendingPromptId !== action.payload.id
      ) {
        return state;
      }

      return {
        ...state,
        statusDetail: 'Prompt accepted by Pi; streaming response...',
      };
    }

    case 'WEB_RUNTIME_ACTIVITY': {
      const { sessionId, sessionFile, activity, handledPromptId } = action.payload;
      if (state.connectionStatus !== 'connected' || state.sessionId !== sessionId ||
          !state.sessionFile || normalizeWorkingDirectory(state.sessionFile) !== normalizeWorkingDirectory(sessionFile) ||
          (state.pendingPromptId && state.pendingPromptId !== handledPromptId)) return state;

      const busy = activity !== 'idle';
      return {
        ...state,
        agentActivity: busy ? 'busy' : 'idle',
        pendingPromptId: null,
        ...(busy ? {} : {
          statusLabel: 'Connected',
          statusDetail: handledPromptId ? 'Input handled by Pi' : 'Ready for next prompt',
        }),
      };
    }

    case 'WEB_PROMPT_UNKNOWN': {
      const { id } = action.payload;
      if (state.pendingPromptId !== id && !state.messages.some(message => message.id === id && message.isQueued)) return state;
      const detail = 'Prompt delivery is unknown. Reconnect to verify before retrying.';
      return { ...state, lastError: detail, statusDetail: detail };
    }

    case 'PROMPT_REJECTED': {
      // Must have an active pending prompt and require explicit matching ID
      if (
        !state.pendingPromptId ||
        !action.payload?.id ||
        state.pendingPromptId !== action.payload.id
      ) {
        return state;
      }

      const isConnected = state.connectionStatus === 'connected';

      return {
        ...state,
        agentActivity: 'idle',
        pendingPromptId: null,
        lastError: action.payload.error,
        ...(action.payload.recoverable ? { messages: state.messages.filter(message => message.id !== action.payload.id) } : {}),
        statusLabel: isConnected ? 'Connected' : state.statusLabel,
        statusDetail: isConnected
          ? `Prompt rejected: ${action.payload.error}`
          : state.statusDetail,
      };
    }

    case 'PROMPT_QUEUED': {
      // Keep a steering prompt visible while waiting for Pi's user message echo. Unlike
      // PROMPT_SUBMIT, this must not change pendingPromptId, agentActivity, or
      // activeAssistantMessageId: those still belong to the running prompt.
      const queuedMessage: ChatMessage = {
        id: action.payload.id,
        role: 'user',
        content: action.payload.message,
        timestamp: new Date().toLocaleTimeString(),
        isQueued: true,
        images:
          action.payload.images && action.payload.images.length > 0
            ? action.payload.images
            : undefined,
      };

      return {
        ...state,
        messages: [...state.messages, queuedMessage],
      };
    }

    case 'QUEUED_PROMPT_REJECTED': {
      // The backend rejected a steering prompt (e.g. duplicate ID, bridge down). Drop the
      // queued message and surface the error, but leave the in-flight prompt's
      // pendingPromptId/agentActivity untouched — it is still running.
      const stillQueued = state.messages.some(
        (m) => m.id === action.payload.id && m.isQueued
      );
      if (!stillQueued) {
        return state;
      }

      return {
        ...state,
        messages: state.messages.filter((m) => m.id !== action.payload.id),
        lastError: action.payload.error,
      };
    }

    case 'EVENT_MESSAGE_START': {
      if (state.connectionStatus !== 'connected') {
        return state;
      }

      const msg = action.payload.message;
      const sentAtMs = readMessageInstant(msg.timestamp);
      const messageInstant = sentAtMs === undefined ? {} : { sentAtMs };

      if (msg.role === 'user') {
        // Pi echoes a steering prompt with a user-role message_start. Clear the earliest
        // queued message whose text or image identity matches the echo. No positional
        // fallback: the running prompt's echo must not clear an unrelated queued message.
        // Unmatched leftovers are cleared on EVENT_AGENT_SETTLED.
        const content = extractTextFromContent(msg.content);
        const msgImages = extractImagesFromMessage(msg);

        const { web, requestId } = action.payload;
        const targetIndex = state.messages.findIndex((m) => {
          if (m.role !== 'user') return false;
          if (web) return requestId === m.id && (m.isQueued || state.pendingPromptId === m.id);
          if (!m.isQueued) return false;

          const imagesMatch =
            msgImages.length > 0 &&
            Boolean(m.images?.some((img) => msgImages.some((mi) => mi.data === img.data)));

          if (content && m.content.length > 0 && content.startsWith(m.content)) {
            // If both carry images, they must not contradict each other
            if (msgImages.length > 0 && m.images && m.images.length > 0) {
              return imagesMatch;
            }
            return true;
          }

          // Image-only correlation when echo has no matching text
          return Boolean(!content && imagesMatch);
        });

        if (targetIndex < 0) {
          return state;
        }

        const updatedMessages = state.messages.map((m, i) =>
          i === targetIndex
            ? {
                ...m,
                isQueued: false,
                ...messageInstant,
                images:
                  m.images && m.images.length > 0
                    ? m.images
                    : msgImages.length > 0
                      ? msgImages
                      : undefined,
              }
            : m
        );

        return { ...state, messages: updatedMessages };
      }

      if (msg.role !== 'assistant') {
        return state;
      }

      const assistantMsgId =
        msg.id || `asst-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const initialText = extractTextFromContent(msg.content);
      const initialBlocks = parseMessageBlocks(msg.content);
      const reportedModels = readReportedAssistantModels(msg);

      const assistantMessage: ChatMessage = {
        id: assistantMsgId,
        role: 'assistant',
        content: initialText,
        timestamp: new Date().toLocaleTimeString(),
        isStreaming: true,
        ...messageInstant,
        ...(reportedModels ? { reportedModels } : {}),
        blocks: initialBlocks.length > 0 ? initialBlocks : undefined,
      };

      return {
        ...state,
        messages: insertBeforeTrailingQueued(state.messages, assistantMessage),
        activeAssistantMessageId: assistantMsgId,
        agentActivity: 'busy',
      };
    }

    case 'EVENT_MESSAGE_UPDATE': {
      const delta = action.payload.delta;
      if (
        !delta ||
        !state.activeAssistantMessageId ||
        state.connectionStatus !== 'connected' ||
        state.agentActivity !== 'busy'
      ) {
        return state;
      }

      const updatedMessages = state.messages.map((m) => {
        if (m.id === state.activeAssistantMessageId) {
          const existingBlocks = m.blocks ? [...m.blocks] : [];
          // If a thinking block was streaming, text arrival marks it complete
          const normalizedBlocks = existingBlocks.map((b) =>
            b.type === 'thinking' && b.isStreaming ? { ...b, isStreaming: false } : b
          );
          const lastBlock = normalizedBlocks[normalizedBlocks.length - 1];
          if (lastBlock && lastBlock.type === 'text') {
            normalizedBlocks[normalizedBlocks.length - 1] = {
              ...lastBlock,
              text: lastBlock.text + delta,
            };
          } else {
            normalizedBlocks.push({
              type: 'text',
              text: delta,
            });
          }

          return {
            ...m,
            content: m.content + delta,
            isStreaming: true,
            blocks: normalizedBlocks,
          };
        }
        return m;
      });

      return {
        ...state,
        messages: updatedMessages,
      };
    }

    case 'EVENT_THINKING_UPDATE': {
      const delta = action.payload.delta;
      if (
        !delta ||
        !state.activeAssistantMessageId ||
        state.connectionStatus !== 'connected' ||
        state.agentActivity !== 'busy'
      ) {
        return state;
      }

      const updatedMessages = state.messages.map((m) => {
        if (m.id === state.activeAssistantMessageId) {
          const blocks = m.blocks ? [...m.blocks] : [];
          const lastBlock = blocks[blocks.length - 1];
          if (lastBlock && lastBlock.type === 'thinking') {
            blocks[blocks.length - 1] = {
              ...lastBlock,
              thinking: lastBlock.thinking + delta,
              isStreaming: true,
            };
          } else {
            blocks.push({
              type: 'thinking',
              thinking: delta,
              isStreaming: true,
            });
          }

          return {
            ...m,
            isStreaming: true,
            blocks,
          };
        }
        return m;
      });

      return {
        ...state,
        messages: updatedMessages,
      };
    }

    case 'EVENT_MESSAGE_END': {
      if (state.connectionStatus !== 'connected') {
        return state;
      }

      const msg = action.payload.message;
      // Strictly ignore non-assistant message_end events (e.g. user echo or tool messages)
      if (msg.role !== 'assistant') {
        return state;
      }

      const text = extractTextFromContent(msg.content);
      const errorText = typeof msg.errorMessage === 'string' ? msg.errorMessage.trim() : '';
      const authoritativeText = errorText ? [text, errorText].filter(Boolean).join('\n\n') : text;
      const parsedBlocks = parseMessageBlocks(msg.content);
      const sentAtMs = readMessageInstant(msg.timestamp);
      const messageInstant = sentAtMs === undefined ? {} : { sentAtMs };
      const reportedModels = readReportedAssistantModels(msg);
      const responseTimestamp = typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp) ? msg.timestamp : undefined;
      if (errorText) parsedBlocks.push({ type: 'text', text: errorText });

      // Reconcile authoritative text and blocks without duplicate tokens
      let found = false;
      const updatedMessages = state.messages.map((m) => {
        if (
          m.id === state.activeAssistantMessageId ||
          (msg.id && m.id === msg.id)
        ) {
          found = true;

          // Build index of existing tool execution outputs and statuses
          const existingToolMap = new Map<string, ToolCallBlock>();
          if (m.blocks) {
            for (const b of m.blocks) {
              if (b.type === 'tool_call') {
                existingToolMap.set(b.id, b);
              }
            }
          }

          let reconciledBlocks: typeof parsedBlocks;
          if (parsedBlocks.length > 0) {
            reconciledBlocks = parsedBlocks.map((block) => {
              if (block.type === 'tool_call') {
                const existing = existingToolMap.get(block.id);
                if (existing) {
                  return {
                    ...block,
                    status: existing.status,
                    output: existing.output || block.output,
                    isError: existing.isError ?? block.isError,
                  };
                }
              }
              if (block.type === 'thinking') {
                return {
                  ...block,
                  isStreaming: false,
                };
              }
              return block;
            });
          } else if (m.blocks && m.blocks.length > 0) {
            // Keep existing blocks if parsedBlocks is empty (e.g. string content)
            reconciledBlocks = m.blocks.map((b) =>
              b.type === 'thinking' ? { ...b, isStreaming: false } : b
            );
          } else {
            reconciledBlocks = [];
          }

          return {
            ...m,
            content: authoritativeText, // authoritative replacement
            isStreaming: false,
            ...messageInstant,
            ...(reportedModels ? { reportedModels } : {}),
            ...(responseTimestamp !== undefined ? { responseTimestamp } : {}),
            blocks: reconciledBlocks.length > 0 ? reconciledBlocks : undefined,
          };
        }
        return m;
      });

      // If no matching message was tracked yet, only add if there was an active assistant
      // message in flight, preventing unsolicited late messages after abort/disconnect.
      if (!found && state.activeAssistantMessageId && (authoritativeText.length > 0 || parsedBlocks.length > 0)) {
        updatedMessages.push({
          id:
            msg.id ||
            `asst-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          role: 'assistant',
          content: authoritativeText,
          timestamp: new Date().toLocaleTimeString(),
          isStreaming: false,
          ...messageInstant,
          ...(reportedModels ? { reportedModels } : {}),
          ...(responseTimestamp !== undefined ? { responseTimestamp } : {}),
          blocks: parsedBlocks.length > 0 ? parsedBlocks : undefined,
        });
      }

      return {
        ...state,
        messages: updatedMessages,
        activeAssistantMessageId: null,
      };
    }

    case 'EVENT_AGENT_END': {
      // Diagnostic/turn event. Does NOT set agentActivity = 'idle'!
      // Pi may still perform automatic retries, branch summarization, or follow-ups.
      return {
        ...state,
        statusDetail: action.payload?.willRetry
          ? 'Agent turn completed (retry pending)...'
          : 'Agent turn completed, settling...',
      };
    }

    case 'EVENT_AGENT_SETTLED': {
      // Settled uses agent_settled, NOT agent_end per docs/rpc.md and requirements!
      // This is the authoritative moment when the full session-level run settles.
      // Pi has finished processing its queues by settlement; no row should remain queued.
      const hasQueued = state.messages.some((m) => m.isQueued);
      const duration = action.payload?.duration;
      const matches = duration && !hasQueued && state.connectionStatus === 'connected'
        && state.sessionId === duration.sessionId && state.sessionFile === duration.sessionFile
        ? state.messages.filter(m => m.role === 'assistant' && m.responseTimestamp === duration.timestamp && m.content === duration.text)
        : [];
      const measured = matches.length === 1 && !matches[0].isCancelled && !matches[0].isStreaming ? matches[0] : undefined;
      return {
        ...state,
        messages: hasQueued || measured
          ? state.messages.map(m => m === measured && duration ? { ...m, turnDurationMs: duration.elapsedMs, turnDurationOwner: duration.owner }
            : m.isQueued ? { ...m, isQueued: false } : m)
          : state.messages,
        agentActivity: 'idle',
        pendingPromptId: null,
        statusLabel: 'Connected',
        statusDetail: 'Agent settled — ready for next prompt',
      };
    }

    case 'ABORT_CLICKED': {
      return {
        ...state,
        statusDetail: 'Aborting current agent operation...',
      };
    }

    case 'ABORT_COMPLETED': {
      // If abort is correlated to a specific prompt and a different prompt is already pending, ignore
      if (
        action.payload?.promptId &&
        state.pendingPromptId &&
        state.pendingPromptId !== action.payload.promptId
      ) {
        return state;
      }

      const isConnected = state.connectionStatus === 'connected';

      const updatedMessages = state.messages
        .map((m) => {
          const isActiveAssistant =
            m.id === state.activeAssistantMessageId ||
            (m.role === 'assistant' && m.isStreaming);

          if (isActiveAssistant) {
            const updatedBlocks = m.blocks?.map((b) =>
              b.type === 'thinking' && b.isStreaming
                ? { ...b, isStreaming: false }
                : b
            );
            return {
              ...m,
              isStreaming: false,
              isCancelled: true,
              blocks: updatedBlocks,
            };
          }

          const hasStreamingThinking = m.blocks?.some(
            (b) => b.type === 'thinking' && b.isStreaming
          );
          if (m.isStreaming || hasStreamingThinking) {
            const updatedBlocks = m.blocks?.map((b) =>
              b.type === 'thinking' && b.isStreaming
                ? { ...b, isStreaming: false }
                : b
            );
            return { ...m, isStreaming: false, blocks: updatedBlocks };
          }

          // Pi clears its queues on abort, so a still-queued prompt never ran. Mark it
          // cancelled rather than leaving a stale "Queued" indicator.
          if (m.role === 'user' && m.isQueued) {
            return { ...m, isQueued: false, isCancelled: true };
          }

          return m;
        })
        .filter((m) => !isMessageEmpty(m));

      return {
        ...state,
        agentActivity: 'idle',
        pendingPromptId: null,
        activeAssistantMessageId: null,
        pendingApprovals: [],
        messages: updatedMessages,
        statusLabel: isConnected ? 'Connected' : state.statusLabel,
        statusDetail: isConnected
          ? 'Agent operation aborted'
          : state.statusDetail,
      };
    }

    case 'CLEAR_MESSAGES': {
      // Client-side "/clear" command (Issue #9): wipes the active project's transcript
      // only. Connection/session identity, agent activity, and streaming state are left
      // untouched — this mirrors what the button-driven "new conversation" flow does NOT
      // do (that one also resets the session on the backend); /clear is a pure UI reset.
      if (state.messages.length === 0) {
        return state;
      }
      return {
        ...state,
        messages: [],
        activeAssistantMessageId: null,
      };
    }

    case 'WEB_COMMAND_NOTICE': {
      const { sessionId, sessionFile, content } = action.payload;
      if (state.connectionStatus !== 'connected' || state.sessionId !== sessionId ||
          !state.sessionFile || normalizeWorkingDirectory(state.sessionFile) !== normalizeWorkingDirectory(sessionFile)) return state;
      return {
        ...state,
        messages: [...state.messages, {
          id: `notice-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          role: 'system',
          content,
          timestamp: new Date().toLocaleTimeString(),
        }],
      };
    }

    case 'ADD_SYSTEM_MESSAGE': {
      // Client-side notices (Issue #9's "/help" guide, "/reload" confirmation, etc.) are
      // appended as an 'assistant' message rather than 'system': shouldRenderAsMarkdown
      // (src/core/markdown.ts) renders Markdown exclusively for the 'assistant' role by
      // design, and these notices are authored as structured Markdown, so reusing the
      // 'assistant' role is what makes them render instead of appearing as literal text.
      const systemMessage: ChatMessage = {
        id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        role: 'assistant',
        content: action.payload.content,
        timestamp: new Date().toLocaleTimeString(),
      };

      return {
        ...state,
        messages: [...state.messages, systemMessage],
      };
    }

    default:
      return undefined;
  }
}
