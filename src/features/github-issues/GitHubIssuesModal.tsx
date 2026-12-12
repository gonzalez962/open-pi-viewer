import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  GitHubIssueLabels, GitHubIssuesPage, GitHubIssueStateFilter, GitHubIssueSort, ListProjectGitHubIssuesPayload,
  GitHubIssueCommentsPage, GitHubIssueLabelEditor, GitHubIssueWriteCapabilities,
  GitHubIssueWriteOperation, MutateProjectGitHubIssuePayload,
} from '@core/types/github-issues';
import {
  getProjectGitHubIssueDetailPi, getProjectGitHubIssueWriteCapabilitiesPi,
  listProjectGitHubIssueCommentsPi, listProjectGitHubIssuesPi, mutateProjectGitHubIssuePi,
} from '@infra/bridge';
import { translate, type SupportedLocale, type TranslationKey } from '@shared/i18n';
import { ResourceModalLayout } from '@shared/components/ResourceModalLayout';
import { GitHubIssueMarkdown } from './GitHubIssueMarkdown';
import './github-issues.css';

interface Props {
  projectId: string;
  locale: SupportedLocale;
  onClose: () => void;
}

export function GitHubIssuesModal(props: Props) {
  return createPortal(<ProjectIssues key={props.projectId} {...props} />, document.body);
}

type Request = ListProjectGitHubIssuesPayload;
type Settled = { request: Request; revision: number } & ({ page: GitHubIssuesPage } | { error: string });
const states = ['open', 'closed', 'all'] as const;

type Issue = GitHubIssuesPage['issues'][number];
type Selection = { number: number };
type Detail = { issue: Issue; selection: Selection; confirmedLabels?: GitHubIssueLabels } & (
  { status: 'loading' } | { status: 'ready'; body: string } | { status: 'error'; error: TranslationKey }
);
type Conversation = {
  selection: Selection;
  page: GitHubIssueCommentsPage | null;
  before?: string;
  status: 'loading' | 'ready' | 'error';
};
type Draft = { title: string; body: string };
type LabelEditor = { selection: Selection } & (
  { status: 'loading' } | { status: 'ready'; choices: GitHubIssueLabelEditor; selectedIds: Set<string> }
);
type ReadyLabelEditor = Extract<LabelEditor, { status: 'ready' }>;
type WriteFeedback = { kind: 'error' | 'success'; message: TranslationKey } | { kind: 'labels-saved' };

function labelOptions({ assigned, catalog }: GitHubIssueLabelEditor) {
  return [...new Map([...catalog, ...assigned].map(label => [label.id, label])).values()];
}

function labelColors(color: string | undefined) {
  if (typeof color !== 'string' || color.length !== 6 || !/^[0-9a-f]+$/i.test(color)) return undefined;
  const linear = (offset: number) => {
    const channel = Number.parseInt(color.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * linear(0) + 0.7152 * linear(2) + 0.0722 * linear(4);
  // At this luminance, black and white offer the same contrast ratio.
  return { backgroundColor: `#${color}`, color: luminance > 0.17913 ? '#000' : '#fff' };
}

function IssueLabel({ name, color }: { name: string; color?: string }) {
  return <span className="github-issues-label-name" style={labelColors(color)}>{name}</span>;
}

function IssueLabels({ labels, labelColors }: GitHubIssueLabels) {
  return labels.map(name => <IssueLabel key={name} name={name} color={labelColors?.[name]} />);
}

function labelSelectionChanged({ selectedIds, choices }: ReadyLabelEditor) {
  return selectedIds.size !== choices.assigned.length || choices.assigned.some(label => !selectedIds.has(label.id));
}

const capabilityFor = {
  create: 'canCreate', comment: 'canComment', edit: 'canEdit', close: 'canClose', reopen: 'canReopen', labels: 'canLabel',
} as const;

const issueActionPaths = {
  add: 'M12 5v14M5 12h14',
  edit: 'm14 6 4 4M4 20l4-.8L20 7l-4-4L4.8 15z',
  close: 'M9 12l2 2 4-4M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  reopen: 'M3 11a9 9 0 1 1 2 7M3 5v6h6',
  comment: 'M20 15a2 2 0 0 1-2 2H9l-5 4V5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2zM8 8h8m-8 4h5',
  save: 'm5 12 4 4L19 6',
  cancel: 'm6 6 12 12M18 6 6 18',
} as const;

function IssueActionIcon({ name }: { name: keyof typeof issueActionPaths }) {
  return <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d={issueActionPaths[name]} />
  </svg>;
}

function writeError(cause: unknown): TranslationKey {
  switch (cause instanceof Error ? cause.message : cause) {
    case 'GitHub denied this issue operation': return 'github_issues.write_denied';
    case 'Invalid GitHub issue write request': return 'github_issues.write_invalid';
    default: return 'github_issues.write_error';
  }
}

function detailError(cause: unknown): TranslationKey {
  // Match only known bridge errors; never display the raw diagnostic.
  switch (cause instanceof Error ? cause.message : cause) {
    case 'Could not read this GitHub issue': return 'github_issues.detail_denied';
    case 'Could not read this public GitHub issue': return 'github_issues.detail_public_only';
    case 'Set origin to a github.com repository in the project Git configuration': return 'github_issues.detail_origin';
    case 'Save a GitHub token or sign in with gh auth login --hostname github.com': return 'github_issues.detail_auth';
    case 'Select a registered Git project before reading GitHub issues': return 'github_issues.detail_project';
    default: return 'github_issues.detail_error';
  }
}

function GitHubIssueLink({ issue, label }: { issue: Issue; label: string }) {
  return <a className="github-issues-link" href={issue.url} target="_blank" rel="noopener noreferrer"
    aria-label={`${label} #${issue.number}`}>
    {label} <span aria-hidden="true">↗</span>
  </a>;
}

function ProjectIssues({ projectId, locale, onClose }: Props) {
  const headingId = useId();
  const firstFieldRef = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    firstFieldRef.current?.focus();
    return () => {
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, []);

  const [request, setRequest] = useState<Request>(() => ({ projectId, state: 'open', labels: [] }));
  const [settled, setSettled] = useState<Settled | null>(null);
  const [labelsInput, setLabelsInput] = useState('');
  const [assigneeInput, setAssigneeInput] = useState('');
  const [detail, setDetail] = useState<Detail | null>(null);
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [listRevision, setListRevision] = useState(0);
  const [detailRevision, setDetailRevision] = useState(0);
  const [repoCaps, setRepoCaps] = useState<GitHubIssueWriteCapabilities | null>(null);
  const [issueCaps, setIssueCaps] = useState<{ selection: Selection; revision: number; value: GitHubIssueWriteCapabilities } | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [labelEditor, setLabelEditor] = useState<LabelEditor | null>(null);
  const labelRead = useRef<LabelEditor | null>(null);
  const [comment, setComment] = useState('');
  const [feedback, setFeedback] = useState<WriteFeedback | null>(null);
  const [writing, setWriting] = useState(false);
  // Replaced on navigation or unmount before a pending write can settle into another view.
  const pendingWrite = useRef<{ operation: GitHubIssueWriteOperation } | null>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const listPosition = useRef<{ trigger: HTMLButtonElement; scroll: HTMLElement; top: number } | null>(null);
  const viewingDetail = detail !== null;
  const composing = draft !== null;
  const draftTitleRef = useRef<HTMLInputElement>(null);
  const selection = detail?.selection;
  const visibleConversation = conversation?.selection === selection ? conversation : null;
  const t = (key: TranslationKey) => translate(locale, key);
  const labelText = locale === 'es'
    ? { edit: 'Editar etiquetas', save: 'Guardar etiquetas', saved: 'Etiquetas actualizadas',
      loading: 'Cargando etiquetas…', empty: 'Este repositorio no tiene etiquetas.' }
    : { edit: 'Edit labels', save: 'Save labels', saved: 'Labels updated',
      loading: 'Loading labels…', empty: 'This repository has no labels.' };

  useLayoutEffect(() => () => { pendingWrite.current = null; labelRead.current = null; }, []);

  useLayoutEffect(() => {
    if (composing) draftTitleRef.current?.focus();
  }, [composing]);

  useLayoutEffect(() => {
    const position = listPosition.current;
    if (viewingDetail) {
      if (position) position.scroll.scrollTop = 0;
      backRef.current?.focus({ preventScroll: true });
    } else if (position) {
      (position.trigger.isConnected ? position.trigger : firstFieldRef.current)?.focus({ preventScroll: true });
      position.scroll.scrollTop = position.top;
      listPosition.current = null;
    }
  }, [viewingDetail]);

  useEffect(() => {
    let active = true;
    getProjectGitHubIssueWriteCapabilitiesPi({ projectId }).then(
      value => { if (active) setRepoCaps(value); },
      () => { if (active) setRepoCaps(null); },
    );
    return () => { active = false; };
  }, [projectId]);

  useEffect(() => {
    if (!selection) return;
    let active = true;
    getProjectGitHubIssueWriteCapabilitiesPi({ projectId, number: selection.number }).then(
      value => { if (active) setIssueCaps({ selection, revision: detailRevision, value }); },
      () => { if (active) setIssueCaps(null); },
    );
    return () => { active = false; };
  }, [projectId, selection, detailRevision]);

  useEffect(() => {
    let active = true;
    listProjectGitHubIssuesPi(request).then(
      page => { if (active) setSettled({ request, revision: listRevision, page }); },
      cause => {
        if (active) setSettled({ request, revision: listRevision, error: cause instanceof Error ? cause.message : String(cause) });
      },
    );
    return () => { active = false; };
  }, [request, listRevision]);

  // A new request invalidates the previous view immediately, before effects run.
  const result = settled?.request === request ? settled : null;
  const page = result && 'page' in result ? result.page : null;
  // Until the refreshed list arrives (or if the issue is filtered out), retain the confirmed summary.
  const detailIssue = detail && ((result?.revision === listRevision
    ? page?.issues.find(issue => issue.number === detail.selection.number && issue.url === detail.issue.url)
    : undefined) ?? detail.issue);

  function applyFilters(state: GitHubIssueStateFilter) {
    const labels = labelsInput.split(',').map(label => label.trim()).filter(Boolean);
    const assignee = assigneeInput.trim();
    setRequest({ projectId, state, labels, ...(assignee ? { assignee } : {}), ...(request.sort ? { sort: request.sort } : {}) });
  }

  function changeSort(sort: GitHubIssueSort) {
    setRequest({ projectId, state: request.state, labels: request.labels, assignee: request.assignee, sort });
  }

  function changePage(direction: 'previous' | 'next') {
    const cursor = direction === 'previous' ? previousCursor : nextCursor;
    if (cursor) setRequest({ ...request, direction, cursor });
  }

  function clearWriteView() {
    pendingWrite.current = null;
    setWriting(false);
    setIssueCaps(null);
    setDraft(null);
    cancelLabelEditor();
    setComment('');
    setFeedback(null);
  }

  function backToList() {
    clearWriteView();
    setDetail(null);
    setConversation(null);
  }

  function loadDetail(issue: Issue, selection: Selection) {
    // Request identity distinguishes even repeated selections of the same issue.
    const pending: Detail = { issue, selection, status: 'loading' };
    setDetail(pending);
    const settle = (result: Detail) => setDetail(current => current === pending ? result : current);
    getProjectGitHubIssueDetailPi({ projectId, number: selection.number }).then(
      response => settle(response?.number === selection.number && typeof response.body === 'string'
        ? { ...pending, status: 'ready', body: response.body }
        : { ...pending, status: 'error', error: 'github_issues.detail_error' }),
      cause => settle({ ...pending, status: 'error', error: detailError(cause) }),
    );
  }

  function openDetail(issue: Issue, trigger: HTMLButtonElement) {
    const scroll = trigger.closest<HTMLElement>('.modal-scrollable-body');
    if (scroll) listPosition.current = { trigger, scroll, top: scroll.scrollTop };
    clearWriteView();
    const selection = { number: issue.number };
    loadDetail(issue, selection);
    loadComments(selection);
  }

  function loadComments(selection: Selection, older?: { page: GitHubIssueCommentsPage; before: string }) {
    // Retain the current page only when prepending. Replacing the pending request also
    // prevents a late older page from settling after a refresh or a new selection.
    const pending: Conversation = { selection, page: older?.page ?? null, before: older?.before, status: 'loading' };
    setConversation(pending);
    const settle = (result: Conversation) => setConversation(current => current === pending ? result : current);
    const fail = () => settle({ ...pending, status: 'error' });
    listProjectGitHubIssueCommentsPi({ projectId, number: selection.number, ...(older && { before: older.before }) }).then(
      response => {
        if (response?.number !== selection.number || !Array.isArray(response.comments) || !response.pageInfo) {
          fail();
          return;
        }
        const page = older ? { ...response, comments: [...response.comments, ...older.page.comments] } : response;
        settle({ selection, page, status: 'ready' });
      },
      fail,
    );
  }

  function canWrite(operation: GitHubIssueWriteOperation) {
    if (operation === 'create') return !detail && repoCaps?.canCreate === true;
    return !!detail && issueCaps?.selection === detail.selection && issueCaps.revision === detailRevision &&
      issueCaps.value?.[capabilityFor[operation]] === true;
  }

  async function readLabelEditor(selection: Selection) {
    const response = await getProjectGitHubIssueDetailPi({ projectId, number: selection.number, includeLabelCatalog: true });
    if (response?.number !== selection.number || !response.labelEditor) throw new Error();
    return response.labelEditor;
  }

  function cancelLabelEditor() {
    labelRead.current = null;
    setLabelEditor(null);
  }

  function openLabelEditor(selection: Selection) {
    if (!canWrite('labels') || pendingWrite.current) return;
    const pending: LabelEditor = { status: 'loading', selection };
    labelRead.current = pending;
    setLabelEditor(pending);
    setFeedback(null);
    readLabelEditor(selection).then(choices => {
      if (labelRead.current !== pending) return;
      labelRead.current = null;
      setLabelEditor({ selection, status: 'ready', choices, selectedIds: new Set(choices.assigned.map(label => label.id)) });
    }, cause => {
      if (labelRead.current !== pending) return;
      cancelLabelEditor();
      setFeedback({ kind: 'error', message: writeError(cause) });
    });
  }

  function updateLabels(selection: Selection, labels: GitHubIssueLabels) {
    setDetail(current => current?.selection === selection ? { ...current, confirmedLabels: labels } : current);
    setListRevision(current => current + 1);
  }

  async function saveLabels(editor: ReadyLabelEditor) {
    if (!canWrite('labels') || pendingWrite.current || !labelSelectionChanged(editor)) return;
    const assigned = new Set(editor.choices.assigned.map(label => label.id));
    const addLabelIds = [...editor.selectedIds].filter(id => !assigned.has(id));
    const removeLabelIds = [...assigned].filter(id => !editor.selectedIds.has(id));
    const ticket = { operation: 'labels' } as const;
    pendingWrite.current = ticket;
    setWriting(true);
    setFeedback(null);
    try {
      const result = await mutateProjectGitHubIssuePi({
        projectId, number: editor.selection.number, operation: 'labels', addLabelIds, removeLabelIds,
      });
      if (pendingWrite.current !== ticket) return;
      if (result?.operation !== 'labels' || result.number !== editor.selection.number || !Array.isArray(result.labels)) {
        throw new Error();
      }
      updateLabels(editor.selection, { labels: result.labels, labelColors: result.labelColors });
      setFeedback({ kind: 'labels-saved' });
    } catch (cause) {
      if (pendingWrite.current !== ticket) return;
      setFeedback({ kind: 'error', message: writeError(cause) });
      // GitHub may have accepted one delta even when the request reports failure.
      // Reconcile with a read, never by replaying the submitted deltas.
      try {
        const current = await readLabelEditor(editor.selection);
        if (pendingWrite.current === ticket) updateLabels(editor.selection, {
          labels: current.assigned.map(label => label.name),
          labelColors: Object.fromEntries(current.assigned.flatMap(({ name, color }) => color ? [[name, color]] : [])),
        });
      } catch {
        // Keep the error visible and discard the stale draft even if the read fails.
      }
      if (pendingWrite.current === ticket) {
        setIssueCaps(null);
        setDetailRevision(current => current + 1);
      }
    } finally {
      if (pendingWrite.current === ticket) {
        cancelLabelEditor();
        pendingWrite.current = null;
        setWriting(false);
      }
    }
  }

  async function writeIssue(operation: Exclude<GitHubIssueWriteOperation, 'labels'>) {
    if (!canWrite(operation) || pendingWrite.current) return;
    let payload: MutateProjectGitHubIssuePayload;
    if (operation === 'create') {
      if (!draft?.title.trim()) return;
      payload = { projectId, operation, title: draft.title, body: draft.body };
    } else {
      if (!detail) return;
      const number = detail.selection.number;
      if (operation === 'edit') {
        if (!draft?.title.trim()) return;
        payload = { projectId, operation, number, title: draft.title, body: draft.body };
      } else if (operation === 'comment') {
        if (!comment.trim()) return;
        payload = { projectId, operation, number, body: comment };
      } else {
        payload = { projectId, operation, number };
      }
    }

    const ticket = { operation };
    pendingWrite.current = ticket;
    setWriting(true);
    setFeedback(null);
    try {
      const result = await mutateProjectGitHubIssuePi(payload);
      if (pendingWrite.current !== ticket) return;
      if (result?.operation !== operation || !Number.isInteger(result.number) || result.number < 1 ||
          (payload.number !== undefined && result.number !== payload.number)) throw new Error();

      setFeedback({ kind: 'success', message: `github_issues.write_success_${operation}` });
      if (payload.operation === 'create' || payload.operation === 'edit') setDraft(null);
      if (payload.operation === 'comment') setComment('');
      if (payload.operation !== 'comment') setListRevision(current => current + 1);
      if (detail && detailIssue) {
        if (payload.operation === 'comment') loadComments(detail.selection);
        // Detail reads return only the body; the refreshed list may no longer contain this issue.
        const issue = { ...detailIssue };
        if (payload.operation === 'edit') issue.title = payload.title;
        if (payload.operation === 'close') issue.state = 'closed';
        if (payload.operation === 'reopen') issue.state = 'open';
        loadDetail(issue, detail.selection);
        setIssueCaps(null);
        setDetailRevision(current => current + 1);
      }
    } catch (cause) {
      if (pendingWrite.current === ticket) setFeedback({ kind: 'error', message: writeError(cause) });
    } finally {
      if (pendingWrite.current === ticket) {
        pendingWrite.current = null;
        setWriting(false);
      }
    }
  }

  function cancelDraft() {
    if (writing) return;
    setDraft(null);
    setFeedback(null);
  }

  function renderDraft(operation: 'create' | 'edit', values: Draft) {
    return <section className="github-issues-editor github-issues-composer">
      <header>
        <h3>{t(operation === 'create' ? 'github_issues.write_new' : 'github_issues.write_edit')}</h3>
        {detailIssue ? <p>#{detailIssue.number} {detailIssue.title}</p> : page && <p>{page.repo}</p>}
      </header>
      <label>{t('github_issues.write_title')}
        <input ref={draftTitleRef} type="text" maxLength={256} disabled={writing} value={values.title}
          onChange={event => setDraft({ ...values, title: event.currentTarget.value })}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void writeIssue(operation);
            }
          }} />
      </label>
      <label>{t('github_issues.write_description')}
        <textarea rows={10} disabled={writing} value={values.body} onChange={event => setDraft({ ...values, body: event.currentTarget.value })} />
      </label>
      <div className="github-issues-write-actions">
        <button type="button" className="btn btn-primary github-issues-action" disabled={writing || !canWrite(operation) || !values.title.trim()}
          onClick={() => { void writeIssue(operation); }}>
          <IssueActionIcon name={operation === 'create' ? 'add' : 'save'} />
          {t(operation === 'create' ? 'github_issues.write_create' : 'github_issues.write_save')}
        </button>
        <button type="button" className="btn github-issues-action" disabled={writing} onClick={cancelDraft}>
          <IssueActionIcon name="cancel" />
          {t('github_issues.write_cancel')}
        </button>
      </div>
    </section>;
  }

  const previousCursor = page?.pageInfo.hasPreviousPage ? page.pageInfo.startCursor : null;
  const nextCursor = page?.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;

  return <ResourceModalLayout
    titleId={headingId}
    title={t('github_issues.title')}
    isOpen
    className="github-issues-dialog"
    onClose={composing ? cancelDraft : labelEditor ? () => { if (!writing) cancelLabelEditor(); } : viewingDetail ? backToList : onClose}
    closeButtonOnly
    onSubmit={(event) => { event.preventDefault(); if (!viewingDetail && !composing) applyFilters(request.state); }}
    footer={detail
      ? <button type="button" className="btn" ref={backRef} onClick={backToList}>{t('github_issues.back')}</button>
      : composing ? null : <>
        <button type="button" className="btn" disabled={!previousCursor} onClick={() => changePage('previous')}>{t('github_issues.previous')}</button>
        <button type="button" className="btn" disabled={!nextCursor} onClick={() => changePage('next')}>{t('github_issues.next')}</button>
      </>}
  >
    {feedback && <p className="github-issues-write-feedback" role={feedback.kind === 'error' ? 'alert' : 'status'}>
      {feedback.kind === 'labels-saved' ? labelText.saved : t(feedback.message)}
    </p>}
    {draft && renderDraft(viewingDetail ? 'edit' : 'create', draft)}
    {!composing && detail && detailIssue && <>
      <header className="github-issues-detail-header">
        <div className="github-issues-summary">
          <h3><span className="github-issues-number">#{detailIssue.number}</span> {detailIssue.title}</h3>
          <div className="github-issues-meta">
            <span>{t(`github_issues.${detailIssue.state}`)}</span>
            <IssueLabels {...(detail.confirmedLabels ?? detailIssue)} />
          </div>
        <div className="github-issues-write-actions github-issues-detail-actions">
          {canWrite('labels') && detail.status === 'ready' && !labelEditor && <button type="button"
            className="btn github-issues-action" disabled={writing} onClick={() => openLabelEditor(detail.selection)}>
            <IssueActionIcon name="edit" />
            {labelText.edit}
          </button>}
          {canWrite('edit') && detail.status === 'ready' && <button type="button" className="btn github-issues-action" disabled={writing || !!labelEditor}
            onClick={() => { setFeedback(null); setDraft({ title: detailIssue.title, body: detail.body }); }}>
            <IssueActionIcon name="edit" />
            {t('github_issues.write_edit')}
          </button>}
          {(['close', 'reopen'] as const).map(operation => canWrite(operation) && <button key={operation} type="button"
            className={`btn github-issues-action github-issues-action--${operation}`} disabled={writing || !!labelEditor} onClick={() => { void writeIssue(operation); }}>
            <IssueActionIcon name={operation} />
            {t(`github_issues.write_${operation}`)}
          </button>)}
        </div>
        </div>
        <GitHubIssueLink issue={detailIssue} label={t('github_issues.open_on_github')} />
      </header>
      {labelEditor?.selection === detail.selection && <section className="github-issues-label-editor" aria-label={labelText.edit}>
        {labelEditor.status === 'loading' ? <p role="status">{labelText.loading}</p> : <fieldset disabled={writing || !canWrite('labels')}>
          <legend>{t('github_issues.labels')}</legend>
          <div className="github-issues-label-options">
            {labelOptions(labelEditor.choices).map(({ id, name, color }) => <label className="github-issues-label-option" key={id}>
              <input type="checkbox" checked={labelEditor.selectedIds.has(id)} onChange={event => {
                const selectedIds = new Set(labelEditor.selectedIds);
                if (event.currentTarget.checked) selectedIds.add(id);
                else selectedIds.delete(id);
                setLabelEditor({ ...labelEditor, selectedIds });
              }} />
              <IssueLabel name={name} color={color} />
            </label>)}
            {!labelEditor.choices.catalog.length && !labelEditor.choices.assigned.length && <p>{labelText.empty}</p>}
          </div>
        </fieldset>}
        <div className="github-issues-write-actions">
          {labelEditor.status === 'ready' && <button type="button" className="btn btn-primary github-issues-action"
            disabled={writing || !canWrite('labels') || !labelSelectionChanged(labelEditor)}
            onClick={() => { void saveLabels(labelEditor); }}>
            <IssueActionIcon name="save" />
            {labelText.save}
          </button>}
          <button type="button" className="btn github-issues-action" disabled={writing} onClick={cancelLabelEditor}>
            <IssueActionIcon name="cancel" />
            {t('github_issues.write_cancel')}
          </button>
        </div>
      </section>}
      {detail.status === 'loading' && <p role="status">{t('github_issues.detail_loading')}</p>}
      {detail.status === 'error' && <p role="alert">{t(detail.error)}</p>}
      {detail.status === 'ready' && (detail.body.trim()
        ? <GitHubIssueMarkdown body={detail.body} />
        : <p>{t('github_issues.detail_empty')}</p>)}
      {visibleConversation && (() => {
        const { selection, page, before, status } = visibleConversation;
        const olderCursor = page?.pageInfo.hasPreviousPage ? page.pageInfo.startCursor : null;
        return <section className="github-issues-conversation" aria-labelledby={`${headingId}-comments`}>
          <h4 id={`${headingId}-comments`}>{t('github_issues.comments_title')}</h4>
          {status === 'loading' && <p role="status">{t('github_issues.comments_loading')}</p>}
          {status === 'error' && <div>
            <p role="status">{t('github_issues.comments_error')}</p>
            <button type="button" className="btn" onClick={() => loadComments(selection, page && before ? { page, before } : undefined)}>
              {t('github_issues.comments_retry')}
            </button>
          </div>}
          {status === 'ready' && page?.comments.length === 0 && <p>{t('github_issues.comments_empty')}</p>}
          {status !== 'error' && page && olderCursor && <div>
            <button type="button" className="btn" disabled={status === 'loading'} onClick={() => loadComments(selection, { page, before: olderCursor })}>
              {t('github_issues.comments_older')}
            </button>
          </div>}
          {page?.comments.map(comment => <article className="github-issues-comment" key={comment.id}>
            <header>
              <strong>{comment.author ?? t('github_issues.unknown_author')}</strong>
              <time dateTime={comment.createdAt}>{new Date(comment.createdAt).toLocaleDateString(locale, { dateStyle: 'medium', timeZone: 'UTC' })}</time>
            </header>
            <GitHubIssueMarkdown body={comment.body} />
          </article>)}
        </section>;
      })()}
      <>
        {canWrite('comment') && <div className="github-issues-editor">
          {writing && pendingWrite.current?.operation === 'comment' && <p role="status">{t('github_issues.comments_posting')}</p>}
          <label>{t('github_issues.write_comment')}
            <textarea rows={3} disabled={writing} value={comment} onChange={event => setComment(event.currentTarget.value)} />
          </label>
          <div className="github-issues-write-actions">
            <button type="button" className="btn btn-primary github-issues-action" disabled={writing || !!labelEditor || !comment.trim()} onClick={() => { void writeIssue('comment'); }}>
              <IssueActionIcon name="comment" />
              {t('github_issues.write_post_comment')}
            </button>
          </div>
        </div>}
      </>
    </>}
    <div className="github-issues-list-view" hidden={viewingDetail || composing}>
      {page && <header className="github-issues-repo-header">
        <h3>{page.repo}</h3>
        {!draft && canWrite('create') && <button type="button" className="btn btn-primary github-issues-action"
          onClick={() => { setFeedback(null); setDraft({ title: '', body: '' }); }}>
          <IssueActionIcon name="add" />
          {t('github_issues.write_new')}
        </button>}
      </header>}
      <div className="github-issues-filters">
        <label>{t('github_issues.state')}
          <select ref={firstFieldRef} value={request.state} onChange={(event) => {
            const state = states.find(value => value === event.currentTarget.value);
            if (state) applyFilters(state);
          }}>
            {states.map(state => <option key={state} value={state}>{t(`github_issues.${state}`)}</option>)}
          </select>
        </label>
        <label>{t('github_issues.labels')}
          <input type="text" value={labelsInput} onChange={(event) => setLabelsInput(event.target.value)} />
        </label>
        <label>{t('github_issues.assignee')}
          <input type="text" value={assigneeInput} onChange={(event) => setAssigneeInput(event.target.value)} />
        </label>
        <label>{t('github_issues.sort')}
          <select value={request.sort ?? 'desc'} onChange={(event) => changeSort(event.currentTarget.value === 'asc' ? 'asc' : 'desc')}>
            <option value="desc">{t('github_issues.newest')}</option>
            <option value="asc">{t('github_issues.oldest')}</option>
          </select>
        </label>
        <button type="submit" className="btn btn-primary">{t('github_issues.apply')}</button>
      </div>
      {!result && <div role="status"><p>{t('github_issues.loading')}</p></div>}
      {result && 'error' in result && <>
        <p role="alert">{result.error || t('github_issues.load_error')}</p>
        <button type="button" className="btn" onClick={() => setRequest({ ...request })}>{t('github_issues.retry')}</button>
      </>}
      {page && <>
        {page.issues.length ? (
          <ul className="github-issues-list" role="list">
            {page.issues.map(issue => <li key={issue.number}>
              <div className="github-issues-summary">
                <h4><span className="github-issues-number">#{issue.number}</span>{' '}
                  <button type="button" className="github-issues-title" onClick={event => openDetail(issue, event.currentTarget)}>{issue.title}</button>
                </h4>
                <div className="github-issues-meta">
                  <span>{t(`github_issues.${issue.state}`)}</span>
                  <span title={t('github_issues.author')}>{issue.author ? `@${issue.author}` : t('github_issues.unknown_author')}</span>
                  {issue.commentCount !== undefined && <span>
                    {new Intl.NumberFormat(locale).format(issue.commentCount)}{' '}
                    {t(issue.commentCount === 1 ? 'github_issues.comment_count_one' : 'github_issues.comment_count_other')}
                  </span>}
                  <IssueLabels {...issue} />
                </div>
              </div>
              <GitHubIssueLink issue={issue} label={t('github_issues.open_on_github')} />
            </li>)}
          </ul>
        ) : <div role="status"><p>{t('github_issues.empty')}</p></div>}
      </>}
    </div>
  </ResourceModalLayout>;
}
