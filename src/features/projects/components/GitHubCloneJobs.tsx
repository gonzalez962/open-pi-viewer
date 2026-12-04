import { useEffect, useRef, useState } from 'react';
import { cancelGitHubCloneJobPi, listGitHubCloneJobsPi, type GitHubCloneJob } from '@infra/bridge';
import { translate, type SupportedLocale } from '@shared/i18n';
import { sanitizeCloneErrorMessage } from '../github-clone';

const POLL_INTERVAL_MS = 2_000;

interface GitHubCloneJobsProps {
  locale: SupportedLocale;
  refreshVersion: number;
  onSucceeded: (path: string) => void;
}

export function GitHubCloneJobs({ locale, refreshVersion, onSucceeded }: GitHubCloneJobsProps) {
  const [jobs, setJobs] = useState<GitHubCloneJob[]>([]);
  const [listUnavailable, setListUnavailable] = useState(false);
  const [cancelling, setCancelling] = useState<Record<string, boolean>>({});
  const [cancelError, setCancelError] = useState<string>();
  const reportedSuccesses = useRef(new Set<string>());

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;

    async function poll() {
      try {
        const rows = await listGitHubCloneJobsPi();
        if (disposed) return;
        setJobs(rows);
        setListUnavailable(false);
        const runningIds = new Set(rows.filter(job => job.status === 'running').map(job => job.id));
        setCancelling(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => runningIds.has(id))));
        for (const job of rows) {
          if (job.status === 'succeeded' && !reportedSuccesses.current.has(job.id)) {
            onSucceeded(job.path);
            reportedSuccesses.current.add(job.id);
          }
        }
        for (const id of reportedSuccesses.current) {
          if (!rows.some(job => job.id === id)) reportedSuccesses.current.delete(id);
        }
      } catch {
        if (!disposed) setListUnavailable(true);
      } finally {
        if (!disposed) timer = setTimeout(poll, POLL_INTERVAL_MS);
      }
    }

    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [onSucceeded, refreshVersion]);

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

  if (jobs.length === 0 && !listUnavailable) return null;

  return (
    <section className="github-clone-jobs" aria-label={translate(locale, 'projects.github_clone.jobs.title')}>
      <h2>{translate(locale, 'projects.github_clone.jobs.title')}</h2>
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
    </section>
  );
}
