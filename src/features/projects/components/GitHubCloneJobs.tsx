import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { SettingsToastContainer, SettingsToastContext, useToastManager } from '@features/settings/toast';
import '@features/settings/toast/settings-toast.css';
import { cancelGitHubCloneJobPi, listGitHubCloneJobsPi, type GitHubCloneJob } from '@infra/bridge';
import { translate, type SupportedLocale } from '@shared/i18n';
import { sanitizeCloneErrorMessage } from '../github-clone';

const ACTIVE_POLL_INTERVAL_MS = 2_000;
const IDLE_POLL_INTERVAL_MS = 60_000;
const BACKOFF_POLL_INTERVAL_MS = 12_000;
const DISMISSED_JOBS_KEY = 'pi_viewer_dismissed_clone_jobs';

function loadDismissedJobs(): Set<string> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(DISMISSED_JOBS_KEY) ?? '[]');
    if (Array.isArray(value)) return new Set(value.filter((id): id is string => typeof id === 'string'));
  } catch {
    // Storage can be unavailable; Close still works for the current page.
  }
  return new Set();
}

interface GitHubCloneJobsProps {
  locale: SupportedLocale;
  refreshVersion: number;
  acceptedJobs: Set<string>;
  onSucceeded: (path: string) => void;
}

export function GitHubCloneJobs({ locale, refreshVersion, acceptedJobs, onSucceeded }: GitHubCloneJobsProps) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [dismissed] = useState(loadDismissedJobs);
  const observedRunning = useRef(new Set<string>());
  const toast = useToastManager();
  const { showToast } = toast;
  const [jobs, setJobs] = useState<GitHubCloneJob[]>([]);
  const [listUnavailable, setListUnavailable] = useState(false);
  const [cancelling, setCancelling] = useState<Record<string, boolean>>({});
  const [cancelError, setCancelError] = useState<string>();
  const reportedSuccesses = useRef(new Set<string>());
  const pendingList = useRef<ReturnType<typeof listGitHubCloneJobsPi> | undefined>(undefined);
  const refreshQueued = useRef(false);
  const requestRefresh = useRef<(() => void) | undefined>(undefined);
  const previousRefreshVersion = useRef(refreshVersion);

  useEffect(() => {
    let disposed = false;
    let polling = false;
    let visibleInterval = IDLE_POLL_INTERVAL_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function schedule() {
      clearTimeout(timer);
      const interval = document.hidden && visibleInterval !== IDLE_POLL_INTERVAL_MS
        ? BACKOFF_POLL_INTERVAL_MS
        : visibleInterval;
      timer = setTimeout(() => {
        timer = undefined;
        void poll();
      }, interval);
    }

    function refresh() {
      if (polling) {
        refreshQueued.current = true;
        return;
      }
      clearTimeout(timer);
      timer = undefined;
      void poll();
    }

    function handleVisibilityChange() {
      if (!document.hidden) refresh();
      // A settled idle list keeps its deadline when the page becomes hidden.
      else if (timer !== undefined && visibleInterval !== IDLE_POLL_INTERVAL_MS) schedule();
    }

    async function poll() {
      polling = true;
      try {
        // Effect re-setup (e.g. a locale change) can reuse an unsettled list read.
        const rows = await (pendingList.current ??= listGitHubCloneJobsPi().finally(() => {
          pendingList.current = undefined;
        }));
        if (disposed) return;
        if (!Array.isArray(rows)) throw new Error('Invalid clone activity');
        const currentIds = new Set(rows.map(job => job.id));
        const runningIds = new Set(rows.filter(job => job.status === 'running').map(job => job.id));
        visibleInterval = runningIds.size > 0 ? ACTIVE_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS;
        for (const id of dismissed) if (!currentIds.has(id)) dismissed.delete(id);
        const visibleRows = rows.filter(job => job.status === 'running' || !dismissed.has(job.id));
        setJobs(previous => [
          ...previous.filter(job => job.status !== 'running' && !currentIds.has(job.id)).slice(-100),
          ...visibleRows,
        ]);
        setListUnavailable(false);
        setCancelling(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => runningIds.has(id))));
        for (const job of rows) {
          if (job.status === 'running') continue;
          const accepted = acceptedJobs.delete(job.id);
          if ((accepted || observedRunning.current.has(job.id)) && (job.status === 'succeeded' || job.status === 'failed')) {
            showToast(job.status === 'succeeded' ? 'success' : 'error', translate(locale,
              job.status === 'succeeded' ? 'projects.github_clone.jobs.toast_succeeded' : 'projects.github_clone.jobs.toast_failed',
              { repository: job.repository }));
          }
          if (job.status === 'succeeded' && !reportedSuccesses.current.has(job.id)) {
            onSucceeded(job.path);
            reportedSuccesses.current.add(job.id);
          }
        }
        observedRunning.current = runningIds;
        for (const id of reportedSuccesses.current) {
          if (!rows.some(job => job.id === id)) reportedSuccesses.current.delete(id);
        }
      } catch {
        if (!disposed) {
          visibleInterval = BACKOFF_POLL_INTERVAL_MS;
          setListUnavailable(true);
        }
      } finally {
        polling = false;
        if (!disposed) {
          if (refreshQueued.current) {
            refreshQueued.current = false;
            void poll();
          } else {
            schedule();
          }
        }
      }
    }

    requestRefresh.current = refresh;
    document.addEventListener('visibilitychange', handleVisibilityChange);
    void poll();
    return () => {
      disposed = true;
      requestRefresh.current = undefined;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [acceptedJobs, dismissed, locale, onSucceeded, showToast]);

  useEffect(() => {
    if (previousRefreshVersion.current === refreshVersion) return;
    previousRefreshVersion.current = refreshVersion;
    requestRefresh.current?.();
  }, [refreshVersion]);

  async function cancel(id: string) {
    setCancelError(undefined);
    setCancelling(previous => ({ ...previous, [id]: true }));
    try {
      const result = await cancelGitHubCloneJobPi(id);
      if (result.cancelled) return; // Wait for the terminal state reported by list.
    } catch {
      setCancelError(id);
    }
    setCancelling(previous => ({ ...previous, [id]: false }));
  }

  function clearFinished() {
    for (const job of jobs) if (job.status !== 'running') dismissed.add(job.id);
    try {
      window.localStorage.setItem(DISMISSED_JOBS_KEY, JSON.stringify([...dismissed]));
    } catch {
      // Keep the in-memory dismissal if the browser rejects persistence.
    }
    setJobs(previous => previous.filter(job => job.status === 'running'));
    dialog.current?.close();
  }

  const title = translate(locale, 'projects.github_clone.jobs.title');
  const activeCount = jobs.filter(job => job.status === 'running').length;
  const notices = (
    <SettingsToastContext.Provider value={toast}>
      <SettingsToastContainer closeAriaLabel={translate(locale, 'command_palette.toast_close')} />
    </SettingsToastContext.Provider>
  );

  return (
    <>
      {(jobs.length > 0 || listUnavailable || open) && (
        <button type="button" className="btn btn-sm github-clone-indicator" aria-label={title} title={title}
          aria-haspopup="dialog" aria-expanded={open} onClick={() => { dialog.current?.showModal(); setOpen(true); }}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4" />
          </svg>
          <span>{activeCount}</span>
        </button>
      )}
      {createPortal(<>
        <dialog ref={dialog} aria-labelledby={titleId} className="github-clone-jobs-dialog" onClose={() => setOpen(false)}>
          <header className="modal-header"><h2 id={titleId} className="modal-title">{title}</h2></header>
          <div className="github-clone-jobs">
            {listUnavailable && <p role="status">{translate(locale, 'projects.github_clone.jobs.unavailable')}</p>}
            <ul>
        {[...jobs].reverse().map(job => (
          <li key={job.id}>
            <div className="github-clone-job-details">
              <strong>{job.repository}</strong>
              <span>{translate(locale, `projects.github_clone.jobs.${job.status}`)}</span>
              {job.status === 'succeeded' && <span>{job.path}</span>}
              {job.status === 'failed' && <span>{translate(locale, sanitizeCloneErrorMessage(job.error))}</span>}
              {(job.status === 'failed' || job.status === 'cancelled') && job.cleanupIncomplete && (
                <span>{translate(locale, 'projects.github_clone.jobs.cleanup_incomplete')}</span>
              )}
              {job.status === 'running' && cancelError === job.id && (
                <span role="status">{translate(locale, 'projects.github_clone.jobs.cancel_error')}</span>
              )}
            </div>
            {job.status === 'running' && (
              <button
                type="button"
                className="github-clone-btn-cancel"
                disabled={cancelling[job.id]}
                aria-label={translate(locale, 'projects.github_clone.jobs.cancel_label', { repository: job.repository })}
                onClick={() => void cancel(job.id)}
              >
                {translate(locale, cancelling[job.id] ? 'projects.github_clone.jobs.cancelling' : 'projects.github_clone.jobs.cancel')}
              </button>
            )}
          </li>
        ))}
            </ul>
          </div>
          <footer className="modal-footer">
            <button type="button" className="btn btn-primary" onClick={clearFinished}>{translate(locale, 'action.close')}</button>
          </footer>
          {open && notices}
        </dialog>
        {!open && notices}
      </>, document.body)}
    </>
  );
}
