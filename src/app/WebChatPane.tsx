import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ComposerControls, ComposerProfileModal } from './ChatComposer';
import type { ChatSessionState, ProjectChatAction } from '@core/reducer';
import type { ConnectConfig } from '@core/types/connection';
import type { ExtensionUiRequest } from '@core/types/events';
import type { ReportedAssistantModel, ThinkingBlock, ToolCallBlock } from '@core/types/messages';
import type { ThinkingLevel } from '@core/types/models';
import type { CommandSpec, ReloadRequest } from '@core/commands';
import { qualifyProfileModelId } from '@core/types/profiles';
import { getSubagentDetails } from '@core/agent-activity';
import { buildInsertCodeDraft, calculateContextMetrics, isMessageEmpty } from '@core/prompt-controls-utils';
import { preserveScrollOnPrepend } from '@shared/scroll';
import { formatLocalizedStatus, type TranslationKey, type SupportedLocale } from '@shared/i18n';
import type { UiPreferences, computeWorkAnimationStyles } from '@infra/preferences';
import { canRetryConnection } from '@features/settings/connection';
import { ActivityBlocksScrollContainer, ThinkingCard, ToolCard } from '@features/chat/ActivityBlocks';
import { MarkdownContent, shouldRenderAsMarkdown } from '@features/chat/MarkdownContent';
import { groupMessagesByDay } from '@features/chat/message-days';
import { restoreTurnDurations, saveTurnDurations, turnOwner } from '@features/chat/turn-duration';
import { MessageSpeechButton } from '@features/chat/components/MessageSpeechButton';
import { MessageImageThumbnails } from '@features/chat/components/MessageImageThumbnails';
import { UserMessageContent } from '@features/chat/components/UserMessageContent';
import { PendingAttachments } from '@features/chat/components/PendingAttachments';
import { ExtensionUiPromptBar } from '@features/chat/components/ExtensionUiPromptBar';
import { CommandPalettePopover } from '@features/chat/components/CommandPalettePopover';
import { ExportToast } from '@features/chat/components/ExportToast';
import { PromptMicButton } from '@features/chat/components/PromptMicButton';
import { TodoPanel } from '@features/chat/TodoPanel';
import { deriveAgentWorkingStatus, getSelectedSessionJobCount } from '@features/chat/agent-working-status';
import { SubagentActivityEntry } from '@features/chat/subagent-activity-modal';
import { useChatScroll, type UseChatScrollResult } from '@features/chat/hooks/useChatScroll';
import { useCommandPalette } from '@features/chat/hooks/useCommandPalette';
import { useConversationExport } from '@features/chat/hooks/useConversationExport';
import { resolveExportTitle } from '@features/chat/conversation-export';
import { useExtensionUiDialog, type ScopedExtensionUiDialogs } from '@features/chat/hooks/useExtensionUiDialog';
import { usePromptState, type usePromptDrafts, type UsePromptStateOptions } from '@features/chat/hooks/usePromptState';
import { useSessions, type UseSessionsOptions } from '@features/sessions/hooks/useSessions';
import { useModels } from '@features/providers/hooks/useModels';
import { resolveModelDefaultThinkingLevel } from '@features/providers/providers';
import { loadSessionProfileSnapshot, updateSessionProfileSnapshotManualSelection } from '@features/profiles/lib/sessionProfileSnapshot';
import { useProfileRuntime } from '@features/profiles/hooks/useProfileRuntime';
import { useProfiles } from '@features/profiles/hooks/useProfiles';
import { getProjectDisplayName, type ProjectItem } from '@features/projects/projects';

type Translate = (key: TranslationKey, params?: Record<string, string | number>) => string;

function formatReportedModels(models: readonly ReportedAssistantModel[]): string {
  const labels = models.map(({ provider, model }) => qualifyProfileModelId(provider, model));
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  // Quote only the ambiguous slash labels.
  return models.map(({ provider, model }, index) => counts.get(labels[index]) === 1
    ? labels[index] : `${JSON.stringify(provider)}/${JSON.stringify(model)}`).join(', ');
}

interface TranscriptProps {
  state: ChatSessionState;
  cwd: string;
  language: SupportedLocale;
  speech?: UiPreferences['speech'];
  scroll: Pick<UseChatScrollResult, 'chatViewportRef' | 'handleViewportScroll' | 'showScrollBottom' | 'handleScrollToBottom'>;
  messagesWithDurations: ChatSessionState['messages'];
  splitId?: string;
  handleRetry: () => void;
  handleOpenSettings: () => void;
  handleLoadOlderMessages: () => void;
  insertCodeIntoPrompt: (code: string, language?: string) => void;
  t: Translate;
}

/** The same transcript, history pagination and code/attachment rendering in both layouts. */
export function ChatTranscript({ state, cwd, language, speech, scroll, messagesWithDurations, splitId,
  handleRetry, handleOpenSettings, handleLoadOlderMessages, insertCodeIntoPrompt, t }: TranscriptProps) {
  const { chatViewportRef, handleViewportScroll, showScrollBottom, handleScrollToBottom } = scroll;
  const isConnected = state.connectionStatus === 'connected';
  const isConnecting = state.connectionStatus === 'connecting';
  return (
        <div className="chat-container">
          <section
            ref={chatViewportRef}
            onScroll={handleViewportScroll}
            className={`chat-viewport ${state.messages.length === 0 ? 'is-empty' : 'has-messages'}`}
            aria-label={t('empty.history_label')}
            tabIndex={0}
          >
          {state.messages.length === 0 ? (
            <div className="empty-state">
              <div className="empty-state-icon" aria-hidden="true">
                <svg
                  width="48"
                  height="48"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                </svg>
              </div>
              <h3 className="empty-state-title">
                {isConnected
                  ? t('empty.connected_title')
                  : isConnecting
                    ? t('empty.connecting_title')
                    : state.connectionStatus === 'error'
                      ? t('empty.error_title')
                      : t('empty.offline_title')}
              </h3>
              <p className="empty-state-description">
                {isConnected
                  ? t('empty.connected_desc')
                  : isConnecting
                    ? t('empty.connecting_desc')
                    : state.connectionStatus === 'error'
                      ? state.lastError || t('empty.error_desc_fallback')
                      : t('empty.offline_desc')}
              </p>
              {canRetryConnection(state.connectionStatus) && (
                <div className="empty-state-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleRetry}
                    disabled={isConnecting}
                  >
                    {t('empty.retry_button')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={handleOpenSettings}
                  >
                    {t('empty.configure_button')}
                  </button>
                </div>
              )}
              <div className="empty-state-meta">
                <span className="meta-badge">{t('empty.meta_strict_lf')}</span>
                <span className="meta-badge">{t('empty.meta_direct_argv')}</span>
                <span className="meta-badge">{t('empty.meta_plain_text')}</span>
                <span className="meta-badge">{t('empty.meta_auto_lifecycle')}</span>
              </div>
            </div>
          ) : (
            <ul className="message-list">
              {state.hasMoreMessages && (
                <li className="load-older-messages-item">
                  <button
                    type="button"
                    className="load-older-messages-btn"
                    onClick={handleLoadOlderMessages}
                    disabled={state.isLoadingOlderMessages}
                    aria-label={t('chat.load_older_messages')}
                  >
                    {state.isLoadingOlderMessages ? (
                      <span className="load-older-spinner" aria-hidden="true" />
                    ) : null}
                    <span>
                      {state.isLoadingOlderMessages
                        ? t('chat.loading_older_messages')
                        : t('chat.load_older_messages')}
                    </span>
                  </button>
                </li>
              )}
              {groupMessagesByDay(
                messagesWithDurations.filter((msg) => !isMessageEmpty(msg))
              ).map(({ message: msg, divider }) => (
                <React.Fragment key={msg.id}>
                {divider && (
                  <li className="message-date-divider">
                    <time dateTime={divider.day}>
                      {divider.date.toLocaleDateString(language, { dateStyle: 'long' })}
                    </time>
                  </li>
                )}
                <li
                  className={`message-item message-${msg.role}${msg.isCancelled ? ' message-cancelled' : ''}`}
                >
                  <div className="message-header">
                    <span className="message-role">
                      {msg.role === 'user'
                        ? t('message.role_user')
                        : msg.role === 'assistant'
                          ? t('message.role_assistant')
                          : t('message.role_system')}
                    </span>
                    {msg.isCancelled && (
                      <span className="message-badge-cancelled">
                        {t('message.status_cancelled')}
                      </span>
                    )}
                    {msg.isQueued && (
                      <span className="message-badge-queued">
                        {t('message.status_queued')}
                      </span>
                    )}
                    <span className="message-time">
                      {msg.timestamp}
                      {msg.role === 'assistant' && (
                        Boolean(msg.reportedModels?.length) ||
                        (msg.turnDurationMs !== undefined && !msg.isCancelled && !msg.isStreaming)
                      ) && (
                        <span className="message-metadata">
                          <button
                            type="button"
                            className="message-metadata-trigger"
                            aria-label={t('message.response_details')}
                            aria-describedby={`${splitId ?? "response"}-details-${msg.id}`}
                            onClick={event => event.currentTarget.focus()}
                          >
                            <span className="message-metadata-icon" aria-hidden="true" />
                          </button>
                          <span id={`${splitId ?? "response"}-details-${msg.id}`} role="tooltip" className="message-metadata-tooltip">
                            {msg.reportedModels?.length ? (
                              <span>{t('message.reported_models', { models: formatReportedModels(msg.reportedModels) })}</span>
                            ) : null}
                            {msg.turnDurationMs !== undefined && !msg.isCancelled && !msg.isStreaming ? (
                              <span>{t('message.turn_duration', { seconds: Math.round(msg.turnDurationMs / 100) / 10 })}</span>
                            ) : null}
                          </span>
                        </span>
                      )}
                    </span>
                  </div>
                  <div className={`message-content message-content-${msg.role}`}>
                    {msg.role === 'assistant' && msg.blocks && msg.blocks.length > 0 ? (
                      (() => {
                        type BlockGroup =
                          | { type: 'activity'; blocks: (ThinkingBlock | ToolCallBlock)[]; key: string }
                          | { type: 'text'; text: string; key: string };

                        const groups: BlockGroup[] = [];
                        let currentActivity: (ThinkingBlock | ToolCallBlock)[] = [];
                        let activityKey = '';

                        for (let i = 0; i < msg.blocks.length; i++) {
                          const block = msg.blocks[i];
                          if (block.type === 'thinking' || block.type === 'tool_call') {
                            if (currentActivity.length === 0) {
                              activityKey = `act-${i}`;
                            }
                            currentActivity.push(block);
                          } else if (block.type === 'text') {
                            if (currentActivity.length > 0) {
                              groups.push({ type: 'activity', blocks: currentActivity, key: activityKey });
                              currentActivity = [];
                            }
                            groups.push({ type: 'text', text: block.text, key: `text-${i}` });
                          }
                        }
                        if (currentActivity.length > 0) {
                          groups.push({ type: 'activity', blocks: currentActivity, key: activityKey });
                        }

                        return groups.map((g) => {
                          if (g.type === 'activity') {
                            return (
                              <ActivityBlocksScrollContainer key={g.key} blocksCount={g.blocks.length}>
                                {g.blocks.map((b, idx) => {
                                  if (b.type === 'thinking') {
                                    return (
                                      <ThinkingCard
                                        key={`thinking-${g.key}-${idx}`}
                                        block={b}
                                        t={t}
                                      />
                                    );
                                  }
                                  return (
                                    <ToolCard
                                      key={b.id || `tool-${g.key}-${idx}`}
                                      block={b}
                                      t={t}
                                    />
                                  );
                                })}
                              </ActivityBlocksScrollContainer>
                            );
                          }
                          return (
                            <div key={g.key} style={{ display: 'flex', flexDirection: 'column' }}>
                              <MarkdownContent
                                content={g.text}
                                workingDirectory={cwd}
                                t={t}
                                onInsertCode={insertCodeIntoPrompt}
                              />
                              {speech?.ttsEnabled && (
                                <div style={{ marginTop: '4px', alignSelf: 'flex-start' }}>
                                  <MessageSpeechButton text={g.text} preferences={speech} messageId={msg.id} />
                                </div>
                              )}
                            </div>
                          );
                        });
                      })()
                    ) : shouldRenderAsMarkdown(msg.role) ? (
                      <div style={{ display: 'flex', flexDirection: 'column' }}>
                        <MarkdownContent content={msg.content} workingDirectory={cwd} t={t} onInsertCode={insertCodeIntoPrompt} />
                        {speech?.ttsEnabled && msg.role !== 'user' && (
                          <div style={{ marginTop: '4px', alignSelf: 'flex-start' }}>
                            <MessageSpeechButton text={msg.content} preferences={speech} messageId={msg.id} />
                          </div>
                        )}
                      </div>
                    ) : msg.role === 'user' ? (
                      <>
                        {msg.images && msg.images.length > 0 && (
                          <MessageImageThumbnails images={msg.images} t={t} />
                        )}
                        <UserMessageContent content={msg.content} />
                      </>
                    ) : (
                      <>
                        {msg.images && msg.images.length > 0 && (
                          <MessageImageThumbnails images={msg.images} t={t} />
                        )}
                        <div className="message-literal">{msg.content}</div>
                      </>
                    )}
                    {msg.isStreaming && (
                      <span
                        className="streaming-dot"
                        aria-label={t('message.generating')}
                      />
                    )}
                    {msg.isCancelled && (
                      <div className="message-cancelled-notice">
                        <span aria-hidden="true">⏹</span>
                        <span>{t('message.cancelled_note')}</span>
                      </div>
                    )}
                  </div>
                </li>
                </React.Fragment>
              ))}
              <li className="scroll-anchor" aria-hidden="true" />
            </ul>
          )}
        </section>

        {showScrollBottom && state.messages.length > 0 && (
          <button
            type="button"
            className="btn-scroll-bottom"
            onClick={handleScrollToBottom}
            title={t('chat.scroll_to_bottom')}
            aria-label={t('chat.scroll_to_bottom')}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </button>
        )}
      </div>
  );
}

interface WebChatPaneProps {
  project: ProjectItem;
  state: ChatSessionState;
  config: ConnectConfig;
  focused: boolean;
  hidden: boolean;
  compact: boolean;
  dispatch: React.Dispatch<ProjectChatAction>;
  draftsState: ReturnType<typeof usePromptDrafts>;
  isConversationCurrent: NonNullable<UsePromptStateOptions['isConversationCurrent']>;
  dialogs: ScopedExtensionUiDialogs;
  language: SupportedLocale;
  speech: UiPreferences['speech'];
  profileCatalogRevision: number;
  onProfileModalOpen: (projectId: string) => void;
  profileModalProjectId: string | null;
  onProfileModalClose: (projectId: string) => void;
  workStyles: ReturnType<typeof computeWorkAnimationStyles>;
  commands: readonly CommandSpec[];
  helpCommands: readonly CommandSpec[];
  restoreExtensionPrompts: (requests: ExtensionUiRequest[]) => void;
  startConnection: UseSessionsOptions['startConnection'];
  requestRetry: () => ReloadRequest;
  requestFileTreeRefresh: () => void;
  onFocus: () => void;
  onRequestClose: () => void;
  onOpenSettings: () => void;
  onToggleZen: () => void;
  onOpenSubagent: (id: string, trigger: HTMLButtonElement) => void;
  t: Translate;
}

/** A project projection only: it neither owns the app shell nor subscribes to IPC events. */
export function WebChatPane({ project, state, config, focused, hidden, compact, dispatch, draftsState,
  isConversationCurrent, dialogs, language, speech, profileCatalogRevision,
  onProfileModalOpen, profileModalProjectId, onProfileModalClose, workStyles, commands, helpCommands, restoreExtensionPrompts,
  startConnection, requestRetry, requestFileTreeRefresh, onFocus, onRequestClose, onOpenSettings, onToggleZen, onOpenSubagent, t,
}: WebChatPaneProps) {
  const id = useId();
  const paneRef = useRef<HTMLElement>(null);
  const [narrowPane, setNarrowPane] = useState(false);
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setNarrowPane(entry.contentRect.width <= 500));
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);
  const [todoExpanded, setTodoExpanded] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const compactControls = compact || narrowPane;
  const optionsExpanded = optionsOpen || isRecording;
  const isConnected = state.connectionStatus === 'connected';
  const isConnecting = state.connectionStatus === 'connecting';
  const isBusy = state.agentActivity === 'busy';
  const ready = isConnected && state.isHydrated && Boolean(state.sessionFile) && !state.isResetting && !state.isSwitchingSession;
  const scroll = useChatScroll({ ...state, projectId: project.id, showSettings: hidden,
    isHydrated: state.isHydrated && !state.isSwitchingSession });
  const { handleNewConversation, handleLoadOlderMessages } = useSessions({
    activeProjectId: project.id, config, connectionStatus: state.connectionStatus, isBusy, isConnected, isConnecting,
    isResetting: state.isResetting, isSwitchingSession: state.isSwitchingSession, sessionId: state.sessionId,
    sessionFile: state.sessionFile, runtimeId: state.runtimeId, enabled: false, showSettings: false,
    setShowSettings: () => {}, dispatch, t, requestFileTreeRefresh, restoreExtensionPrompts,
    pinAndHide: scroll.pinAndHide, scrollToBottomNextFrame: scroll.scrollToBottomNextFrame, startConnection,
  });
  const approval = useExtensionUiDialog({ cwd: project.path, sessionId: state.sessionId,
    sessionFile: state.sessionFile, runtimeId: state.runtimeId }, dialogs);
  const durationOwner = turnOwner(project.path, state.sessionId, state.sessionFile);
  const messagesWithDurations = useMemo(() => restoreTurnDurations(durationOwner, state.messages), [durationOwner, state.messages]);
  useEffect(() => { saveTurnDurations(durationOwner, state.messages); }, [durationOwner, state.messages]);
  const sessionTitle = resolveExportTitle(state.sessions.find(session => session.id === state.sessionId));
  const { handleExport, toast, dismissToast } = useConversationExport({ messages: state.messages, sessionTitle, language });
  const { prompt, setPrompt, appendTranscription, attachedFiles, addAttachedFiles, removeAttachedFile, handleSend, handleAbort, handleKeyDown } = usePromptState({
    draftsState, globalShortcuts: focused, projectId: project.id, sessionId: state.sessionId,
    turnTarget: state.sessionFile ? { cwd: project.path, sessionFile: state.sessionFile, runtimeId: state.runtimeId } : undefined,
    conversationEpoch: state.conversationEpoch, isConversationCurrent, isReadyToSend: ready && !isBusy,
    isBusy, canQueue: ready && isBusy, pendingPromptId: state.pendingPromptId, dispatch,
    pinAndJumpToBottom: scroll.pinAndJumpToBottom, messages: state.messages, language,
    onNewConversation: handleNewConversation, onReload: requestRetry, onExport: handleExport,
    onZenToggle: onToggleZen, commands, helpCommands,
  });
  const palette = useCommandPalette({ prompt, setPrompt, commands: helpCommands });
  const showPalette = focused && palette.isOpen;
  const resolveSessionSnapshot = useCallback((cwd: string, sessionId: string) => loadSessionProfileSnapshot(cwd, sessionId).snapshot, []);
  const { handleSelectModel, handleSelectThinkingLevel, modelThinkingLevels, isSessionInitialized } = useModels({
    connectionStatus: state.connectionStatus, projectId: project.id, cwd: project.path, sessionId: state.sessionId,
    sessionFile: state.sessionFile, runtimeId: state.runtimeId, modelInfo: state.modelInfo,
    availableModels: state.availableModels, dispatch, resolveSessionSnapshot,
  });
  const { sessionId, sessionFile, runtimeId, conversationEpoch } = state;
  const ownsConversation = useCallback(() => Boolean(sessionId && sessionFile &&
    isConversationCurrent(project.id, sessionId, conversationEpoch ?? 0, runtimeId)),
  [project.id, sessionId, sessionFile, runtimeId, conversationEpoch, isConversationCurrent]);
  // The pane remains mounted across focus changes. Session/cwd changes or removal invalidate continuations.
  const runtimeReady = useRef(false);
  runtimeReady.current = ready && !isBusy;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const canApplyProfile = useCallback(() => mounted.current && ownsConversation() && runtimeReady.current, [ownsConversation]);
  const profiles = useProfiles({
    cwd: project.path, availableModels: state.availableModels, observeCatalogChanges: false, catalogRevision: profileCatalogRevision,
  });
  const profileRuntime = useProfileRuntime({
    cwd: project.path, sessionId, isConnected: ready, isBusy, isSessionInitialized,
    isProfilesLoaded: profiles.isProfilesLoaded, loadedCwd: profiles.loadedCwd, effectiveProfile: profiles.effectiveProfile,
    isConversationCurrent: canApplyProfile, availableModels: state.availableModels,
    onSelectModel: handleSelectModel, onSelectThinkingLevel: handleSelectThinkingLevel,
  });
  useEffect(() => {
    if (!profiles.isModalOpen) onProfileModalClose(project.id);
  }, [profiles.isModalOpen, onProfileModalClose, project.id]);
  useEffect(() => () => onProfileModalClose(project.id), [onProfileModalClose, project.id]);
  const selectSetting = async (apply: () => Promise<void>, patch: Parameters<typeof updateSessionProfileSnapshotManualSelection>[2]) => {
    const { sessionId, conversationEpoch, runtimeId } = state;
    try {
      await apply();
      if (sessionId && isConversationCurrent(project.id, sessionId, conversationEpoch ?? 0, runtimeId)) {
        profileRuntime.recordManualSelection();
        updateSessionProfileSnapshotManualSelection(project.path, sessionId, patch);
      }
    } catch (error) {
      // useModels already exposes a scoped error in the pane; never persist a rejection.
      console.warn('Chat runtime setting rejected:', error);
    }
  };
  const { isHighContext } = calculateContextMetrics(state.sessionStats, state.modelInfo, state.availableModels);
  const working = deriveAgentWorkingStatus(state, language);
  const jobCount = getSelectedSessionJobCount(state);
  const subagents = isConnected ? getSubagentDetails(state) : [];
  const name = getProjectDisplayName(project);
  const pendingId = `${id}-attachments`;
  const hintId = `${id}-hint`;
  const displayOptions = !compactControls || optionsExpanded;
  const promptBlocked = !ready || isBusy;
  const promptHint = isBusy ? 'prompt.hint_busy' : state.isResetting ? 'prompt.hint_resetting'
    : isConnected && !state.isHydrated ? 'prompt.hint_hydrating'
    : isConnecting ? 'prompt.hint_connecting' : 'prompt.hint_disabled';
  const placeholder = isConnecting ? 'prompt.placeholder_connecting' : state.isResetting ? 'prompt.placeholder_resetting'
    : isConnected && !state.isHydrated ? 'prompt.placeholder_hydrating'
    : state.connectionStatus === 'error' ? 'prompt.placeholder_error' : !isConnected ? 'prompt.placeholder_offline'
    : isBusy ? 'prompt.placeholder_busy' : 'prompt.hint_ready';

  async function loadOlderMessages() {
    const getViewport = scroll.captureViewport();
    const height = getViewport()?.scrollHeight ?? 0;
    await handleLoadOlderMessages();
    if (height > 0) requestAnimationFrame(() => {
      const viewport = getViewport();
      if (viewport) preserveScrollOnPrepend(viewport, height);
    });
  }

  const focusFromPane = (event: React.SyntheticEvent<HTMLElement>) => {
    // Requesting closure must not activate the pane, including on keyboard focus or restoration.
    if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target) || event.target.closest('.web-chat-pane-close')) return;
    onFocus();
  };

  return (
    <section ref={paneRef} className="web-chat-pane" aria-label={name} hidden={hidden} data-focused={focused}
      data-compact-composer={compactControls}
      onFocusCapture={focusFromPane} onPointerDownCapture={focusFromPane}>
      <header className="web-chat-pane-header">
        <h2>{name}</h2>
        <span role="status">{formatLocalizedStatus(state.connectionStatus, state.agentActivity, language)}</span>
        <button type="button" className="web-chat-pane-close"
          aria-label={t('chat.close_pane', { project: name })} aria-haspopup="dialog"
          onMouseDown={event => event.preventDefault()} onClick={onRequestClose}>
          <span aria-hidden="true">×</span>
        </button>
      </header>
      {state.lastError && <div className="error-banner" role="alert">{state.lastError}</div>}
      <div className="chat-file-drop-zone" data-file-drop-zone>
        <ChatTranscript state={state} cwd={project.path} language={language} scroll={scroll} splitId={id}
          messagesWithDurations={messagesWithDurations} handleRetry={requestRetry} handleOpenSettings={onOpenSettings}
          handleLoadOlderMessages={loadOlderMessages} insertCodeIntoPrompt={(code, lang) => setPrompt(previous => buildInsertCodeDraft(previous, code, lang))} t={t} />
        <footer className="app-footer">
          {approval.activeDialog ? <ExtensionUiPromptBar keyboardScope="pane" dialog={approval.activeDialog}
            pendingCount={approval.pendingCount} canGoBack={approval.canGoBack} flowAnswers={approval.flowAnswers}
            onBack={approval.handleBack} onSelect={approval.handleSelect} onMultiSelectSubmit={approval.handleMultiSelectSubmit}
            onInput={approval.handleInput} onConfirm={approval.handleConfirm} onCancel={approval.handleCancel} /> : (
            <form className="prompt-form" onSubmit={handleSend}>
              <div className="prompt-field-group">
                <div className="prompt-header-row">
                  <div className="prompt-label-wrapper">
                    {(working.isWorking || isBusy || jobCount > 0) && <span className={workStyles.className} style={workStyles.style as React.CSSProperties}>
                      <span className="working-text">
                        {working.parts?.map(part => part.taskId === undefined ? part.text : (
                          <SubagentActivityEntry key={part.taskId} tasks={subagents} taskId={part.taskId} onClick={onOpenSubagent} />
                        )) ?? (isBusy ? t('agent_working_status.fallback') : '')}
                        {jobCount > 0 && <span>{` · ${t(jobCount === 1 ? 'jobs.count_one' : 'jobs.count_many', { count: jobCount })}`}</span>}
                      </span>
                    </span>}
                  </div>
                  {promptBlocked && <span id={hintId} className="prompt-hint">{t(promptHint)}</span>}
                </div>
                <PendingAttachments key={state.sessionId} id={pendingId} draftKey={JSON.stringify([project.id, state.sessionId])}
                  files={attachedFiles} hidden={!displayOptions} onRemove={removeAttachedFile} t={t} />
                <TodoPanel todo={state.todo} expanded={todoExpanded} onToggle={() => setTodoExpanded(value => !value)} t={t} />
                <div className="prompt-input-wrapper" style={{ position: 'relative', width: '100%' }}>
                  <textarea id={`${id}-prompt`} name="prompt" aria-label={t('prompt.label')}
                    className={`prompt-textarea ${isHighContext ? 'context-pulse-red' : ''}`} value={prompt}
                    onChange={event => setPrompt(event.target.value)} onKeyDown={event => {
                      if (!(showPalette && palette.handleKeyDown(event))) handleKeyDown(event);
                    }} role="combobox" aria-expanded={showPalette} aria-autocomplete="list"
                    aria-controls={showPalette ? 'command-palette-listbox' : undefined}
                    placeholder={t(placeholder)} disabled={!ready} aria-disabled={!ready}
                    aria-describedby={promptBlocked ? hintId : undefined} rows={3} />
                  {speech?.sttEnabled && <PromptMicButton
                    key={JSON.stringify([project.path, sessionId, sessionFile, runtimeId, conversationEpoch])}
                    preferences={speech} disabled={promptBlocked} t={t} onRecordingChange={setIsRecording}
                    onTranscription={appendTranscription}
                  />}
                </div>
                {showPalette && <CommandPalettePopover commands={palette.filteredCommands} selectedIndex={palette.selectedIndex}
                  onSelect={palette.select} onHoverIndex={palette.setSelectedIndex} language={language} t={t} />}
                <ComposerControls cwd={project.path} profileState={profiles}
                  onSelectProfile={profile => profiles.selectComposerProfile(profile, profileRuntime.applyProfile)}
                  onCreateProfile={() => { onProfileModalOpen(project.id); profiles.openCreateModal(); }}
                  globalShortcuts={focused && !profileModalProjectId} activePane={focused} modelInfo={state.modelInfo}
                  mobileOptions={compactControls ? { open: optionsExpanded, lockedOpen: isRecording,
                    onToggle: () => setOptionsOpen(value => !value), relatedIds: attachedFiles.length ? [pendingId] : [] } : undefined}
                  gentleMode={isConnected ? state.gentleMode : null} availableModels={state.availableModels}
                  isChangingModel={state.isChangingModel} thinkingLevel={state.thinkingLevel}
                  defaultThinkingLevel={resolveModelDefaultThinkingLevel(state.modelInfo, modelThinkingLevels, state.availableThinkingLevels)}
                  availableThinkingLevels={state.availableThinkingLevels} sessionStats={state.sessionStats} isHighContext={isHighContext}
                  isConnected={ready} isBusy={isBusy} canSend={ready && (prompt.trim().length > 0 || attachedFiles.length > 0)}
                  attachedFiles={attachedFiles} onAttachFiles={addAttachedFiles} onAbort={handleAbort}
                  onSelectModel={(provider, modelId) => selectSetting(() => handleSelectModel(provider, modelId), { provider, modelId })}
                  onSelectThinkingLevel={(level: ThinkingLevel) => selectSetting(() => handleSelectThinkingLevel(level), { reasoningEffort: level })} t={t} />
              </div>
            </form>
          )}
        </footer>
      </div>
      {profileModalProjectId === project.id && <ComposerProfileModal cwd={project.path} profiles={profiles} portal />}
      <ExportToast toast={toast} onDismiss={dismissToast} closeAriaLabel={t('command_palette.toast_close')} />
    </section>
  );
}
