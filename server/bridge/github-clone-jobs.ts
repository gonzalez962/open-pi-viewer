import { randomUUID } from 'node:crypto';
import {
  cloneGithubRepositoryInBackground,
  parseGithubRepository,
  sanitizeErrorMessage,
  type CloneGithubRepositoryArgs,
  type CloneGithubRepositoryResult,
} from './github';

export type BackgroundGithubClone = (
  args: CloneGithubRepositoryArgs,
  options: { signal: AbortSignal },
) => Promise<CloneGithubRepositoryResult>;

// An auth-disabled installation uses an internal symbol for its shared perimeter.
export type GithubCloneJobOwner = string | symbol;

type JobState =
  | { status: 'running' }
  | { status: 'succeeded'; path: string }
  | { status: 'failed'; error: string; cleanupIncomplete?: true }
  | { status: 'cancelled'; cleanupIncomplete?: true };

type Job = {
  owner: GithubCloneJobOwner;
  repository: string;
  state: JobState;
  controller: AbortController;
};

const MAX_ACTIVE = 4;
const MAX_ACTIVE_PER_VIEWER = 2;
const MAX_TRACKED = 100;
const MAX_TRACKED_PER_VIEWER = 50;
const CLEANUP_INCOMPLETE = '; cleanup incomplete';

const CLONE_JOB_COMMANDS = new Set([
  'start_github_clone_job', 'list_github_clone_jobs', 'cancel_github_clone_job',
]);

export function isGithubCloneJobCommand(cmd: string): boolean {
  return CLONE_JOB_COMMANDS.has(cmd);
}

function validatedCloneInput(input: unknown) {
  if (!input || typeof input !== 'object') throw new Error('Invalid GitHub clone payload');
  const { repository, parentPath, token } = input as Partial<CloneGithubRepositoryArgs>;
  if (typeof repository !== 'string' || repository.length > 4096) throw new Error('Invalid GitHub repository');
  let name: string;
  try {
    const { owner, repo } = parseGithubRepository(repository);
    name = `${owner}/${repo}`;
  } catch {
    throw new Error('Invalid GitHub repository');
  }
  if (typeof parentPath !== 'string' || parentPath.length > 4096 || !parentPath.trim() || parentPath.includes('\0')) {
    throw new Error('Invalid parent directory path');
  }
  if (token !== undefined && (typeof token !== 'string' || token.length > 4096 || /[\r\n\0]/.test(token.trim()))) {
    throw new Error('Token contains invalid characters');
  }
  // Pass the original identifier through T1's executor, which independently validates it.
  const args: CloneGithubRepositoryArgs = token === undefined ? { repository, parentPath } : { repository, parentPath, token };
  return { args, name };
}

export function createGithubCloneJobs(execute: BackgroundGithubClone = cloneGithubRepositoryInBackground) {
  const jobs = new Map<string, Job>();
  let disposed = false;

  async function run(job: Job, args: CloneGithubRepositoryArgs) {
    const { signal } = job.controller;
    if (signal.aborted) {
      job.state = { status: 'cancelled' };
      return;
    }
    try {
      const { path } = await execute(args, { signal });
      job.state = signal.aborted ? { status: 'cancelled' } : { status: 'succeeded', path };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      // T1 only emits this suffix if it cannot prove safe cleanup or removal fails.
      const cleanup = message.endsWith(CLEANUP_INCOMPLETE) ? { cleanupIncomplete: true as const } : {};
      job.state = signal.aborted
        ? { status: 'cancelled', ...cleanup }
        : { status: 'failed', error: sanitizeErrorMessage(message, args.token), ...cleanup };
    }
  }

  return {
    start(owner: GithubCloneJobOwner, input: unknown) {
      const { args, name } = validatedCloneInput(input);
      if (disposed) throw new Error('GitHub clone jobs are unavailable');
      let active = 0;
      let viewerActive = 0;
      let viewerTracked = 0;
      let oldestViewerTerminal: string | undefined;
      for (const [id, job] of jobs) {
        const running = job.state.status === 'running';
        if (running) active++;
        if (job.owner !== owner) continue;
        viewerTracked++;
        if (running) viewerActive++;
        else oldestViewerTerminal ??= id;
      }
      if (viewerActive >= MAX_ACTIVE_PER_VIEWER) throw new Error('Too many active GitHub clone jobs for this viewer');
      if (active >= MAX_ACTIVE) throw new Error('Too many active GitHub clone jobs');
      if (viewerTracked >= MAX_TRACKED_PER_VIEWER || jobs.size >= MAX_TRACKED) {
        // Admission may rotate this viewer's history, but cannot displace another viewer's result.
        if (oldestViewerTerminal === undefined) throw new Error('GitHub clone job history is full');
        jobs.delete(oldestViewerTerminal);
      }

      const id = randomUUID();
      const job: Job = { owner, repository: name, state: { status: 'running' }, controller: new AbortController() };
      jobs.set(id, job);
      setImmediate(() => { void run(job, args); });
      return { id };
    },
    list(owner: GithubCloneJobOwner) {
      return Array.from(jobs).flatMap(([id, job]) =>
        job.owner === owner ? [{ id, repository: job.repository, ...job.state }] : [],
      );
    },
    cancel(owner: GithubCloneJobOwner, id: unknown) {
      const job = typeof id === 'string' ? jobs.get(id) : undefined;
      if (!job || job.owner !== owner || job.state.status !== 'running' || job.controller.signal.aborted) {
        return { cancelled: false };
      }
      // The abort request wins if completion hasn't been recorded. Keep the worker
      // and state running until the executor finishes its cancellation and cleanup.
      job.controller.abort();
      return { cancelled: true };
    },
    dispose() {
      disposed = true;
      for (const job of jobs.values()) {
        if (job.state.status === 'running') job.controller.abort();
      }
      jobs.clear();
    },
  };
}

export type GithubCloneJobs = ReturnType<typeof createGithubCloneJobs>;
