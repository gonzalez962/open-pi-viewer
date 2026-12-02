import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { GitHubIssuesPage, GitHubIssueStateFilter, GitHubIssueSort, ListProjectGitHubIssuesPayload } from '@core/types/github-issues';
import { getProjectGitHubIssueDetailPi, listProjectGitHubIssuesPi } from '@infra/bridge';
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
type Settled = { request: Request } & ({ page: GitHubIssuesPage } | { error: string });
const states = ['open', 'closed', 'all'] as const;

type Issue = GitHubIssuesPage['issues'][number];
type Detail = { issue: Issue } & ({ status: 'loading' } | { status: 'ready'; body: string } | { status: 'error'; error: TranslationKey });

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
  const backRef = useRef<HTMLButtonElement>(null);
  const listPosition = useRef<{ trigger: HTMLButtonElement; scroll: HTMLElement; top: number } | null>(null);
  const viewingDetail = detail !== null;
  const t = (key: TranslationKey) => translate(locale, key);

  useLayoutEffect(() => {
    const position = listPosition.current;
    if (viewingDetail) {
      if (position) position.scroll.scrollTop = 0;
      backRef.current?.focus({ preventScroll: true });
    } else if (position) {
      position.trigger.focus({ preventScroll: true });
      position.scroll.scrollTop = position.top;
      listPosition.current = null;
    }
  }, [viewingDetail]);

  useEffect(() => {
    let active = true;
    listProjectGitHubIssuesPi(request).then(
      page => { if (active) setSettled({ request, page }); },
      cause => {
        if (active) setSettled({ request, error: cause instanceof Error ? cause.message : String(cause) });
      },
    );
    return () => { active = false; };
  }, [request]);

  // A new request invalidates the previous view immediately, before effects run.
  const result = settled?.request === request ? settled : null;
  const page = result && 'page' in result ? result.page : null;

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

  function openDetail(issue: Issue, trigger: HTMLButtonElement) {
    const scroll = trigger.closest<HTMLElement>('.modal-scrollable-body');
    if (scroll) listPosition.current = { trigger, scroll, top: scroll.scrollTop };

    // Request identity distinguishes even repeated selections of the same issue.
    const pending: Detail = { issue, status: 'loading' };
    setDetail(pending);
    const settle = (result: Detail) => setDetail(current => current === pending ? result : current);
    getProjectGitHubIssueDetailPi({ projectId, number: issue.number }).then(
      response => settle(response?.number === issue.number && typeof response.body === 'string'
        ? { issue, status: 'ready', body: response.body }
        : { issue, status: 'error', error: 'github_issues.detail_error' }),
      cause => settle({ issue, status: 'error', error: detailError(cause) }),
    );
  }

  const previousCursor = page?.pageInfo.hasPreviousPage ? page.pageInfo.startCursor : null;
  const nextCursor = page?.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;

  return <ResourceModalLayout
    titleId={headingId}
    title={t('github_issues.title')}
    isOpen
    className="github-issues-dialog"
    onClose={viewingDetail ? () => setDetail(null) : onClose}
    closeButtonOnly
    onSubmit={(event) => { event.preventDefault(); if (!viewingDetail) applyFilters(request.state); }}
    footer={detail
      ? <button type="button" className="btn" ref={backRef} onClick={() => setDetail(null)}>{t('github_issues.back')}</button>
      : <>
        <button type="button" className="btn" disabled={!previousCursor} onClick={() => changePage('previous')}>{t('github_issues.previous')}</button>
        <button type="button" className="btn" disabled={!nextCursor} onClick={() => changePage('next')}>{t('github_issues.next')}</button>
      </>}
  >
    {detail && <>
      <header className="github-issues-detail-header">
        <div className="github-issues-summary">
          <h3><span className="github-issues-number">#{detail.issue.number}</span> {detail.issue.title}</h3>
          {detail.issue.labels.length > 0 && <div className="github-issues-meta">
            {detail.issue.labels.map(label => <span key={label}>{label}</span>)}
          </div>}
        </div>
        <GitHubIssueLink issue={detail.issue} label={t('github_issues.open_on_github')} />
      </header>
      {detail.status === 'loading' && <p role="status">{t('github_issues.detail_loading')}</p>}
      {detail.status === 'error' && <p role="alert">{t(detail.error)}</p>}
      {detail.status === 'ready' && (detail.body.trim()
        ? <GitHubIssueMarkdown body={detail.body} />
        : <p>{t('github_issues.detail_empty')}</p>)}
    </>}
    <div className="github-issues-list-view" hidden={viewingDetail}>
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
        <h3>{page.repo}</h3>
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
                  {issue.labels.map(label => <span key={label}>{label}</span>)}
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
