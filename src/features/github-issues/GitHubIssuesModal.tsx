import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { GitHubIssuesPage, GitHubIssueStateFilter, ListProjectGitHubIssuesPayload } from '@core/types/github-issues';
import { listProjectGitHubIssuesPi } from '@infra/bridge';
import { translate, type SupportedLocale, type TranslationKey } from '@shared/i18n';
import './github-issues.css';

interface Props {
  projectId: string;
  locale: SupportedLocale;
  onClose: () => void;
}

export function GitHubIssuesModal({ projectId, locale, onClose }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    dialog.showModal();
    return () => {
      dialog.close();
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, []);

  return createPortal(
    <dialog ref={dialogRef} className="github-issues-dialog" aria-modal="true" aria-labelledby={headingId}
      onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <header>
        <h2 id={headingId}>{translate(locale, 'github_issues.title')}</h2>
        <button type="button" className="btn" onClick={onClose}>{translate(locale, 'github_issues.close')}</button>
      </header>
      <ProjectIssues key={projectId} projectId={projectId} locale={locale} />
    </dialog>, document.body,
  );
}

type Request = ListProjectGitHubIssuesPayload;
type Settled = { request: Request } & ({ page: GitHubIssuesPage } | { error: string });
const states = ['open', 'closed', 'all'] as const;

function ProjectIssues({ projectId, locale }: Omit<Props, 'onClose'>) {
  const [request, setRequest] = useState<Request>(() => ({ projectId, state: 'open', labels: [] }));
  const [settled, setSettled] = useState<Settled | null>(null);
  const [labelsInput, setLabelsInput] = useState('');
  const [assigneeInput, setAssigneeInput] = useState('');
  const t = (key: TranslationKey) => translate(locale, key);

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
    setRequest({ projectId, state, labels, ...(assignee ? { assignee } : {}) });
  }

  function changePage(direction: 'previous' | 'next') {
    const cursor = direction === 'previous' ? previousCursor : nextCursor;
    if (cursor) setRequest({ ...request, direction, cursor });
  }

  const previousCursor = page?.pageInfo.hasPreviousPage ? page.pageInfo.startCursor : null;
  const nextCursor = page?.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;

  return <>
    <form onSubmit={(event) => { event.preventDefault(); applyFilters(request.state); }}>
      <label>{t('github_issues.state')}
        <select value={request.state} onChange={(event) => {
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
      <button type="submit" className="btn btn-primary">{t('github_issues.apply')}</button>
    </form>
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
            <a href={issue.url} target="_blank" rel="noopener noreferrer">#{issue.number} {issue.title}</a>
            <div className="github-issues-meta">
              <span>{t(`github_issues.${issue.state}`)}</span>
              {issue.labels.map(label => <span key={label}>{label}</span>)}
            </div>
          </li>)}
        </ul>
      ) : <div role="status"><p>{t('github_issues.empty')}</p></div>}
    </>}
    <footer>
      <button type="button" className="btn" disabled={!previousCursor} onClick={() => changePage('previous')}>{t('github_issues.previous')}</button>
      <button type="button" className="btn" disabled={!nextCursor} onClick={() => changePage('next')}>{t('github_issues.next')}</button>
    </footer>
  </>;
}
