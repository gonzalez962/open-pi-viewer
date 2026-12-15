import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  abortPi,
  sendPromptPi,
  type PromptSessionTarget,
  type WebTurnTarget,
} from '@infra/bridge';
import { isWebShim } from '@infra/web-oauth-access';
import { generatePromptRequestId } from '@core/protocol';
import { buildCopyAllCodeText, getLastAssistantCodeBlocks } from '@core/markdown';
import { buildInsertCodeDraft } from '@core/prompt-controls-utils';
import {
  COMMANDS,
  decideCommandDispatch,
  describeReloadOutcome,
  type CommandSpec,
  type ReloadNotice,
  type ReloadOutcome,
  type ReloadRequest,
} from '@core/commands';
import type { ChatAction, ProjectChatAction } from '@core/reducer';
import type { ChatMessage, ImageContent } from '@core/types/messages';
import { copyText } from '@shared/clipboard';
import { translate, type SupportedLocale } from '@shared/i18n';
import type { AttachedFile } from '../types';

/**
 * Builds the structured Markdown guide injected by "/help" (Issue #9): the full command
 * catalog split into client (run locally) and agent (forwarded to Pi) sections, localized
 * to `language`. Delivered via `ADD_SYSTEM_MESSAGE` so it renders through the existing
 * Markdown pipeline.
 */
function buildHelpMarkdown(
  language: SupportedLocale,
  commands: readonly CommandSpec[]
): string {
  const line = (c: CommandSpec) =>
    `- \`${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ''}\` — ${c.description[language]}`;
  const clientCommands = commands.filter((c) => c.execution === 'client');
  const agentCommands = commands.filter((c) => c.execution === 'agent');

  return [
    translate(language, 'command_palette.help_title'),
    '',
    translate(language, 'command_palette.help_client_heading'),
    '',
    ...clientCommands.map(line),
    '',
    translate(language, 'command_palette.help_agent_heading'),
    '',
    ...agentCommands.map(line),
  ].join('\n');
}

export interface PromptConversation {
  projectId: string | null;
  sessionId: string | null;
  epoch?: number;
  target: WebTurnTarget | null;
}

export type PromptReloadOutcome = ReloadOutcome | { status: 'success'; conversation: PromptConversation };
export type PromptReloadRequest = Extract<ReloadRequest, { status: 'busy' }> | {
  status: 'started';
  result: Promise<PromptReloadOutcome>;
};

type PromptDrafts = Map<string, {
  prompt: string;
  attachedFiles: AttachedFile[];
  history?: { entries: string[]; index: number; original: string };
}>;

export function usePromptDrafts() {
  return useState<PromptDrafts>(() => new Map());
}

export interface UsePromptStateOptions {
  draftsState?: ReturnType<typeof usePromptDrafts>;
  globalShortcuts?: boolean;
  projectId: string | null;
  sessionId: string | null;
  turnTarget?: WebTurnTarget;
  conversationEpoch?: number;
  isConversationCurrent?: (projectId: string, sessionId: string | null, epoch: number, runtimeId?: string) => boolean;
  isReadyToSend: boolean;
  isBusy: boolean;
  /**
   * True when a steering prompt can be queued while the agent is busy (connected,
   * hydrated, not resetting). Distinct from `isReadyToSend`, which gates an ordinary
   * idle send; the two are mutually exclusive since `isReadyToSend` requires `!isBusy`.
   */
  canQueue: boolean;
  /**
   * True when the session is offline but a reconnect can be started (not already
   * connecting or resetting). A prompt sent in this state reconnects first, then sends.
   */
  canReconnect?: boolean;
  /**
   * The session shown on screen. Prompts and aborts are aimed at it explicitly so a
   * connect made for another project cannot redirect them.
   */
  sessionTarget?: PromptSessionTarget | null;
  pendingPromptId: string | null;
  dispatch: React.Dispatch<ProjectChatAction>;
  /**
   * T5a's scroll primitive (`useChatScroll`'s `pinAndJumpToBottom`), injected rather than
   * imported directly so this hook stays inside `features/chat` without reaching into
   * another cluster's internals.
   */
  pinAndJumpToBottom: () => void;
  /**
   * Active session messages: prompt history and the Alt+C / Alt+I code shortcuts.
   */
  messages: ChatMessage[];
  /** Active UI language, used to localize the "/help" guide and the "/reload" notice. */
  language: SupportedLocale;
  /**
   * Starts a new conversation (Issue #9's "/new" client command), reusing the same flow as
   * the sidebar's "New session" button (`useSessions`'s `handleNewConversation`).
   */
  onNewConversation: () => void | Promise<void>;
  /**
   * Reconnects the current session (Issue #9's "/reload" client command), reusing the same
   * flow as the header's Retry button (`App.tsx`'s `requestRetry`). Returns 'busy' when a
   * connection/reset is already in progress, otherwise the started attempt's real outcome.
   */
  onReload: (forPrompt?: boolean) => PromptReloadRequest;
  /**
   * Exports the loaded conversation (Issue #59's "/export" client command).
   * Receives the trailing arguments (e.g. "" for default md, "md", "json", or invalid args).
   */
  onExport?: (args: string) => void;
  /**
   * Toggles Zen focus mode (client-side '/zen' and '/focus' slash command).
   */
  onZenToggle?: () => void;
  /**
   * Command catalog used for dispatch and "/help": built-ins plus the user's custom
   * commands (Issue #9 T7, see `buildCommandCatalog`). Defaults to the built-in `COMMANDS`.
   * Custom commands always resolve as 'agent', so they are forwarded to Pi verbatim.
   */
  commands?: readonly CommandSpec[];
  /**
   * Commands listed by "/help" (Issue #9 T8): the catalog minus the ones the user hid in
   * Settings. Defaults to `commands`. Dispatch always uses the full `commands` catalog, so
   * hiding is purely visual.
   */
  helpCommands?: readonly CommandSpec[];
}

export interface PromptDispatchPlan {
  action: 'client_command' | 'send_prompt' | 'reconnect_then_send' | 'blocked';
  commandId?: string;
  args?: string;
}

/**
 * Pure decision planner for prompt submission dispatch:
 * - Rejects empty inputs.
 * - Recognizes '/export' locally regardless of attached files (preserving drafts).
 * - Enforces standard readiness guards (permitted when idle ready or busy with queueing).
 * - Offline, a prompt reconnects first when a reconnect can start; client commands stay blocked.
 * - Preserves existing dispatch behavior for all other commands and messages.
 */
export function planPromptDispatch({
  prompt,
  hasAttachments,
  isReadyToSend,
  canQueue,
  canReconnect = false,
  commands = COMMANDS,
}: {
  prompt: string;
  hasAttachments: boolean;
  isReadyToSend: boolean;
  canQueue: boolean;
  canReconnect?: boolean;
  commands?: readonly CommandSpec[];
}): PromptDispatchPlan {
  const trimmed = prompt.trim();
  if (!trimmed && !hasAttachments) {
    return { action: 'blocked' };
  }

  const decision = trimmed ? decideCommandDispatch(trimmed, commands) : null;

  if (decision?.kind === 'client' && decision.command) {
    const isExport = decision.command.id === 'export';
    // Finding 1 & 2: /export is recognized locally regardless of attachments.
    // Normal readiness guards apply: must be ready or queueable.
    if (isExport || !hasAttachments) {
      if (!isReadyToSend && !canQueue) {
        return { action: 'blocked' };
      }
      return {
        action: 'client_command',
        commandId: decision.command.id,
        args: decision.args,
      };
    }
  }

  if (!isReadyToSend && !canQueue) {
    return { action: canReconnect ? 'reconnect_then_send' : 'blocked' };
  }

  return { action: 'send_prompt' };
}

/**
 * Prompt cluster: the textarea draft, send/abort handlers, and the Enter-to-send key binding.
 */
export function usePromptState({
  draftsState,
  globalShortcuts = true,
  projectId,
  sessionId,
  turnTarget,
  conversationEpoch,
  isConversationCurrent,
  isReadyToSend,
  isBusy,
  canQueue,
  canReconnect = false,
  sessionTarget = null,
  pendingPromptId,
  dispatch,
  pinAndJumpToBottom,
  messages,
  language,
  onNewConversation,
  onReload,
  onExport,
  onZenToggle,
  commands = COMMANDS,
  helpCommands = commands,
}: UsePromptStateOptions) {
  const web = isWebShim();
  const localDrafts = usePromptDrafts();
  const [drafts, setDrafts] = draftsState ?? localDrafts;
  const target: WebTurnTarget | null = turnTarget ?? sessionTarget;
  const conversation: PromptConversation = { projectId, sessionId, epoch: conversationEpoch, target };
  const draftKey = JSON.stringify([projectId, sessionId, web ? target?.sessionFile : undefined]);
  const draft = drafts.get(draftKey);
  const prompt = draft?.prompt ?? '';
  const attachedFiles = draft?.attachedFiles ?? [];
  const route = (action: ChatAction, owner = conversation) => {
    if (!web || !owner.projectId) return dispatch(action);
    dispatch({ ...action, targetProjectId: owner.projectId, conversation: {
      sessionId: owner.sessionId, sessionFile: owner.target?.sessionFile,
      runtimeId: owner.target?.runtimeId, epoch: owner.epoch,
    } });
  };
  const stillOwnsConversation = useCallback(() => !web || !projectId || !isConversationCurrent ||
    isConversationCurrent(projectId, sessionId, conversationEpoch ?? 0, turnTarget?.runtimeId),
  [web, projectId, isConversationCurrent, sessionId, conversationEpoch, turnTarget?.runtimeId]);
  const historyCaret = useRef<{ input: HTMLTextAreaElement; backward: boolean } | null>(null);
  useLayoutEffect(() => {
    const caret = historyCaret.current;
    historyCaret.current = null;
    if (!caret || document.activeElement !== caret.input) return;
    const position = caret.backward ? 0 : caret.input.value.length;
    caret.input.setSelectionRange(position, position);
  });

  // Capture the identity in each callback so delayed work updates its original draft.
  const setPrompt = useCallback<React.Dispatch<React.SetStateAction<string>>>((update) => {
    if (!stillOwnsConversation()) return;
    setDrafts((previous) => {
      const current = previous.get(draftKey) ?? { prompt: '', attachedFiles: [] };
      const next = new Map(previous);
      next.set(draftKey, { ...current, history: undefined, prompt: typeof update === 'function' ? update(current.prompt) : update });
      return next;
    });
  }, [draftKey, stillOwnsConversation]);

  const appendTranscription = useCallback((text: string) => {
    setPrompt(previous => previous ? `${previous} ${text}` : text);
  }, [setPrompt]);

  const setAttachedFiles = useCallback<React.Dispatch<React.SetStateAction<AttachedFile[]>>>((update) => {
    if (!stillOwnsConversation()) return;
    setDrafts((previous) => {
      const current = previous.get(draftKey) ?? { prompt: '', attachedFiles: [] };
      const next = new Map(previous);
      next.set(draftKey, { ...current, attachedFiles: typeof update === 'function' ? update(current.attachedFiles) : update });
      return next;
    });
  }, [draftKey, stillOwnsConversation]);

  // Global Alt+C (copy all executable code from the last assistant message with code) /
  // Alt+I (insert its last snippet into the prompt draft) shortcuts (Issue #7). Uses
  // event.code (KeyC/KeyI) rather than event.key so both bindings work across keyboard
  // layouts. All matching/selection logic is pure core (`@core/markdown`); this effect is
  // thin glue wiring it to the DOM and the prompt draft setter.
  useEffect(() => {
    if (!globalShortcuts) return;
    function handleGlobalCodeShortcut(e: KeyboardEvent) {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;

      if (e.code === 'KeyC') {
        const blocks = getLastAssistantCodeBlocks(messages);
        const text = buildCopyAllCodeText(blocks);
        if (text === null) return;
        e.preventDefault();
        void copyText(text);
        return;
      }

      if (e.code === 'KeyI') {
        const blocks = getLastAssistantCodeBlocks(messages);
        const last = blocks[blocks.length - 1];
        if (!last || last.isDiff) return;
        e.preventDefault();
        setPrompt((prev) => buildInsertCodeDraft(prev, last.code, last.language));
      }
    }

    window.addEventListener('keydown', handleGlobalCodeShortcut);
    return () => window.removeEventListener('keydown', handleGlobalCodeShortcut);
  }, [globalShortcuts, messages, setPrompt]);

  const addAttachedFiles = (files: AttachedFile[]) => {
    setAttachedFiles((prev) => [...prev, ...files]);
  };

  const removeAttachedFile = (id: string) => {
    setAttachedFiles((prev) => prev.filter((f) => f.id !== id));
  };

  const clearAttachedFiles = () => {
    setAttachedFiles([]);
  };

  /**
   * Runs a recognized 'client' command locally (Issue #9 T4). Never called for 'agent' or
   * unrecognized commands — those fall through to the ordinary send path below and reach
   * Pi unchanged, exactly as typed.
   */
  const executeClientCommand = (commandId: string, args: string = '') => {
    switch (commandId) {
      case 'clear': {
        route({ type: 'CLEAR_MESSAGES' });
        return;
      }
      case 'new': {
        void onNewConversation();
        return;
      }
      case 'export': {
        onExport?.(args);
        return;
      }
      case 'zen': {
        onZenToggle?.();
        return;
      }
      case 'reload': {
        // Issue #9 T6: report the reload's real outcome. The final notice is appended only
        // after the attempt settled, i.e. after its CONNECT_SUCCESS/SESSION_READY/
        // CONNECT_FAIL dispatch, so a session hydration that replaces the transcript cannot
        // wipe it.
        const notify = (notice: ReloadNotice) =>
          route({
            type: 'ADD_SYSTEM_MESSAGE',
            payload: { content: translate(language, notice.key, notice.params) },
          });
        const request = onReload();
        if (request.status === 'busy') {
          notify(describeReloadOutcome(request));
          return;
        }
        route({
          type: 'ADD_SYSTEM_MESSAGE',
          payload: { content: translate(language, 'command_palette.reload_notice') },
        });
        void request.result
          .catch(
            (err: unknown): ReloadOutcome => ({
              status: 'error',
              error: err instanceof Error ? err.message : String(err),
            })
          )
          .then((outcome) => notify(describeReloadOutcome(outcome)));
        return;
      }
      case 'help': {
        route({
          type: 'ADD_SYSTEM_MESSAGE',
          payload: { content: buildHelpMarkdown(language, helpCommands) },
        });
        return;
      }
      default:
        return;
    }
  };

  // handleSend/handleAbort/handleKeyDown stay plain functions, recreated every render,
  // exactly as they were in App.tsx (they were never wrapped in useCallback there).
  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!stillOwnsConversation()) return;
    const trimmed = prompt.trim();
    const hasAttachments = attachedFiles.length > 0;
    // isReadyToSend and canQueue are mutually exclusive (canQueue requires isBusy, which
    // isReadyToSend excludes); `queuing` picks which lifecycle this submit follows.
    const queuing = !isReadyToSend && canQueue;

    const plan = planPromptDispatch({
      prompt: trimmed,
      hasAttachments,
      isReadyToSend,
      canQueue,
      canReconnect,
      commands,
    });

    if (plan.action === 'blocked') {
      return;
    }

    // Offline: reconnect the same way Retry does, then send. The draft stays until the
    // reconnect succeeds, and nothing is dispatched earlier because the session hydration
    // that follows a reconnect replaces the transcript.
    let sendOwner = conversation;
    if (plan.action === 'reconnect_then_send') {
      const notify = (notice: ReloadNotice) =>
        route({
          type: 'ADD_SYSTEM_MESSAGE',
          payload: { content: translate(language, notice.key, notice.params) },
        });
      const request = onReload(true);
      if (request.status === 'busy') {
        notify(describeReloadOutcome(request));
        return;
      }
      const outcome = await request.result.catch(
        (err: unknown): ReloadOutcome => ({
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
        })
      );
      if (outcome.status !== 'success') {
        notify(describeReloadOutcome(outcome));
        return;
      }
      // A web retry can hydrate another saved session. Adopt a new runtime only
      // for the project, session ID and file that own the submitted draft.
      if ('conversation' in outcome) {
        const recovered = outcome.conversation;
        if (recovered.projectId !== projectId || (web && (
          recovered.sessionId !== sessionId || recovered.target?.sessionFile !== target?.sessionFile
        ))) return;
        sendOwner = recovered;
      } else {
        if (web) return;
        sendOwner = { ...conversation, target: null };
      }
    }

    if (plan.action === 'client_command' && plan.commandId) {
      setPrompt('');
      executeClientCommand(plan.commandId, plan.args ?? '');
      return;
    }

    const stillOwnsSend = () => !web || !sendOwner.projectId || !isConversationCurrent ||
      isConversationCurrent(sendOwner.projectId, sendOwner.sessionId, sendOwner.epoch ?? 0, sendOwner.target?.runtimeId);
    if (web && (!sendOwner.target || !stillOwnsSend())) return;

    const defaultAttachmentText = attachedFiles.some((f) => f.type === 'image')
      ? '(see attached image)'
      : '(see attached file)';
    const reqId = generatePromptRequestId();

    const imageAttachments: ImageContent[] = attachedFiles
      .filter((f) => f.type === 'image' && Boolean(f.data))
      .map((f) => ({
        type: 'image',
        data: f.data!,
        mimeType: f.mimeType,
      }));

    route({
      type: queuing ? 'PROMPT_QUEUED' : 'PROMPT_SUBMIT',
      payload: {
        id: reqId,
        message: trimmed || defaultAttachmentText,
        images: imageAttachments.length > 0 ? imageAttachments : undefined,
      },
    }, sendOwner);

    const textFiles = attachedFiles.filter((f) => f.type === 'text' && f.content !== undefined);
    let messageToSend = trimmed;
    if (textFiles.length > 0) {
      const fileBlocks = textFiles
        .map((f) => `<file name="${f.name}">\n${f.content}\n</file>`)
        .join('\n\n');
      messageToSend = messageToSend ? `${messageToSend}\n\n${fileBlocks}` : fileBlocks;
    }
    const otherFiles = attachedFiles.filter((f) => f.type !== 'image' && f.type !== 'text');
    if (otherFiles.length > 0) {
      const otherBlocks = otherFiles
        .map((f) => `<attached_${f.type} name="${f.name}" size="${f.size}" mime="${f.mimeType}" />`)
        .join('\n');
      messageToSend = messageToSend ? `${messageToSend}\n\n${otherBlocks}` : otherBlocks;
    }
    if (!messageToSend && imageAttachments.length > 0) {
      messageToSend = '(see attached image)';
    } else if (!messageToSend && attachedFiles.length > 0) {
      messageToSend = '(see attached file)';
    }

    const clearedDraft = { prompt: '', attachedFiles: [] };
    setDrafts(previous => previous.get(draftKey) === draft ? new Map(previous).set(draftKey, clearedDraft) : previous);
    // Rehydration already restores the web viewport; the single shell may now show another project.
    if (!web || plan.action !== 'reconnect_then_send') pinAndJumpToBottom();

    try {
      const res = await sendPromptPi(
        reqId,
        messageToSend,
        imageAttachments.length > 0 ? imageAttachments : undefined,
        undefined,
        queuing ? 'steer' : undefined,
        sendOwner.target
      );
      if (web && !stillOwnsSend()) return;
      if (web && res.id !== reqId) {
        route({ type: 'WEB_PROMPT_UNKNOWN', payload: { id: reqId } }, sendOwner);
        return;
      }
      // An RPC-handled submission is reconciled by its session-scoped activity event,
      // not by the streaming acceptance action. Steers leave the running turn alone.
      if (!queuing && res.handled !== true) {
        route({
          type: 'PROMPT_ACCEPTED',
          payload: { id: res.id },
        }, sendOwner);
      }
    } catch (err: unknown) {
      if (web && !stillOwnsSend()) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (web && ((err instanceof Error && err.name === 'WebIpcDeliveryUnknown') ||
          /^(Timeout waiting for response to prompt|Subprocess terminated for request|Backend response missing required request ID)/.test(msg))) {
        route({ type: 'WEB_PROMPT_UNKNOWN', payload: { id: reqId } }, sendOwner);
        return;
      }
      if (web) {
        setDrafts(previous => previous.get(draftKey) === clearedDraft
          ? new Map(previous).set(draftKey, { prompt, attachedFiles }) : previous);
      }
      route({
        type: queuing ? 'QUEUED_PROMPT_REJECTED' : 'PROMPT_REJECTED',
        payload: { id: reqId, error: msg, ...(web ? { recoverable: true } : {}) },
      }, sendOwner);
    }
  };

  const handleAbort = async () => {
    if (!isBusy || (web && (!target || !stillOwnsConversation()))) return;
    const targetPromptId = pendingPromptId;
    route({ type: 'ABORT_CLICKED' });
    try {
      await abortPi(undefined, target);
      // Web Pi's scoped settlement is authoritative; a late abort ACK must not
      // finalize an unrelated or newer turn. Native still uses its legacy cleanup.
    } catch (err) {
      if (web && sessionId && target) route({ type: 'WEB_COMMAND_NOTICE', payload: {
        sessionId, sessionFile: target.sessionFile, content: err instanceof Error ? err.message : String(err),
      } });
    } finally {
      if (!web) route({ type: 'ABORT_COMPLETED', payload: { promptId: targetPromptId } });
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const input = e.currentTarget;
      if (e.defaultPrevented || e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey
        || input.selectionStart !== input.selectionEnd) return;
      const backward = e.key === 'ArrowUp';
      // Only the absolute text boundaries intercept arrows; wrapped and multiline
      // cursor movement elsewhere stays native to the textarea.
      if (input.selectionStart !== (backward ? 0 : input.value.length)) return;
      const entries = draft?.history?.entries ?? messages
        .filter(message => message.role === 'user' && message.content.trim())
        .map(message => message.content);
      if (!entries.length || (!backward && !draft?.history)) return;
      e.preventDefault();
      setDrafts(previous => {
        const current = previous.get(draftKey) ?? { prompt: '', attachedFiles: [] };
        const history = current.history ?? { entries, index: entries.length, original: current.prompt };
        const index = Math.max(0, Math.min(history.entries.length, history.index + (backward ? -1 : 1)));
        const next = new Map(previous);
        next.set(draftKey, {
          ...current,
          prompt: history.entries[index] ?? history.original,
          history: index === history.entries.length ? undefined : { ...history, index },
        });
        return next;
      });
      // Position after the controlled value commits, before the next keyboard event.
      historyCaret.current = { input, backward };
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend(e);
    }
  };

  return {
    prompt,
    setPrompt,
    appendTranscription,
    attachedFiles,
    addAttachedFiles,
    removeAttachedFile,
    clearAttachedFiles,
    handleSend,
    handleAbort,
    handleKeyDown,
  };
}
