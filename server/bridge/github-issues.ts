import { getAgnosticExecEnv } from '../config';
import { getSavedGithubPat } from '../github-credentials';
import { loadViewerStorage } from '../storage';
import { buildChildGitEnv, defaultProcessRunner, parseGithubRepository } from './github';

const PAGE_SIZE = 25;
const GITHUB_ENDPOINT = 'https://api.github.com/graphql';
const GITHUB_TIMEOUT_MS = 15_000;
const RESPONSE_LIMIT = 2 * 1024 * 1024;
const ORIGIN_ERROR = 'Set origin to a github.com repository in the project Git configuration';
const AUTH_ERROR = 'Save a GitHub token or sign in with gh auth login --hostname github.com';
const REQUEST_ERROR = 'Could not list GitHub issues. Check that the repository has Issues enabled and your GitHub credential has access';
const PAYLOAD_KEYS = new Set(['projectId', 'state', 'labels', 'assignee', 'direction', 'cursor']);

const QUERY = `query ProjectGitHubIssues(
  $owner: String!, $name: String!, $first: Int, $after: String, $last: Int, $before: String,
  $filter: IssueFilters
) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    issues(first: $first, after: $after, last: $last, before: $before, filterBy: $filter) {
      pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
      nodes { number title state url labels(first: 100) { nodes { name } } }
    }
  }
}`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && value.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(value);
}

function parsePayload(value: unknown) {
  const invalid = new Error('Invalid GitHub issues request');
  if (!isRecord(value) || Object.keys(value).some(key => !PAYLOAD_KEYS.has(key))) throw invalid;
  const { projectId, state, labels, assignee, direction, cursor } = value;
  if (!boundedText(projectId, 256) || (state !== 'open' && state !== 'closed' && state !== 'all') ||
      !Array.isArray(labels) || labels.length > 100 || !labels.every(label => boundedText(label, 256)) ||
      (assignee !== undefined && !boundedText(assignee, 100)) ||
      (direction !== undefined && direction !== 'next' && direction !== 'previous') ||
      (direction === undefined ? cursor !== undefined : !boundedText(cursor, 4096))) {
    throw invalid;
  }
  return { projectId, state, labels, assignee, direction, cursor };
}

async function getOrigin(projectId: string) {
  const projects = loadViewerStorage().projects?.projects;
  const project = Array.isArray(projects) ? projects.find(item => isRecord(item) && item.id === projectId) : undefined;
  if (!isRecord(project) || typeof project.path !== 'string' || !project.path.trim() || project.path.includes('\0')) {
    throw new Error('Select a registered Git project before listing GitHub issues');
  }

  try {
    const options = { cwd: project.path, env: buildChildGitEnv(undefined, { isAnonymous: true, isolateConfig: true }), timeout: 5_000, maxBuffer: 8_192 };
    const root = await defaultProcessRunner('git', ['rev-parse', '--show-prefix'], options);
    if (root.exitCode !== 0 || root.stdout.trim()) throw new Error(ORIGIN_ERROR);
    // Read the literal fetch URL; `remote get-url` applies Git's URL rewrites.
    const result = await defaultProcessRunner('git', ['config', '--local', '--null', '--get-all', 'remote.origin.url'], options);
    const end = result.stdout.indexOf('\0');
    if (result.exitCode !== 0 || end === -1) throw new Error(ORIGIN_ERROR);
    const origin = result.stdout.slice(0, end);
    const identity = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-z0-9-]+\/[a-z0-9_.-]+)\/?$/i.exec(origin);
    if (!identity || identity[0] !== origin) throw new Error(ORIGIN_ERROR);
    return parseGithubRepository(identity[1]);
  } catch {
    throw new Error(ORIGIN_ERROR);
  }
}

async function getGithubIssuesToken() {
  const saved = getSavedGithubPat();
  if (saved) return saved;

  // Use gh only for credential lookup so both auth paths share the same no-redirect transport.
  try {
    const env: NodeJS.ProcessEnv = { ...getAgnosticExecEnv(), GH_PROMPT_DISABLED: '1' };
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'GH_DEBUG') delete env[key];
    const result = await defaultProcessRunner('gh', ['auth', 'token', '--hostname', 'github.com'], {
      env, timeout: 5_000, maxBuffer: 8_192,
    });
    const token = result.stdout.trim();
    if (result.exitCode === 0 && token.length < 8_192 && token && !/\s/.test(token)) return token;
  } catch {
    // Do not surface subprocess diagnostics, which may contain credentials.
  }
  throw new Error(AUTH_ERROR);
}

async function readResponse(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error(REQUEST_ERROR);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    size += value.byteLength;
    if (size > RESPONSE_LIMIT) throw new Error(REQUEST_ERROR);
    chunks.push(value);
  }
}

function parseResponse(data: unknown) {
  if (!isRecord(data) || data.errors || !isRecord(data.data) || !isRecord(data.data.repository)) throw new Error(REQUEST_ERROR);
  const { nameWithOwner: repo, issues: connection } = data.data.repository;
  if (typeof repo !== 'string' || !/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo) ||
      !isRecord(connection) || !isRecord(connection.pageInfo) ||
      !Array.isArray(connection.nodes) || connection.nodes.length > PAGE_SIZE) throw new Error(REQUEST_ERROR);

  const { hasNextPage, hasPreviousPage, startCursor, endCursor } = connection.pageInfo;
  if (typeof hasNextPage !== 'boolean' || typeof hasPreviousPage !== 'boolean' ||
      (startCursor !== null && typeof startCursor !== 'string') || (endCursor !== null && typeof endCursor !== 'string')) {
    throw new Error(REQUEST_ERROR);
  }
  const issues = connection.nodes.map((node: unknown) => {
    if (!isRecord(node)) throw new Error(REQUEST_ERROR);
    const { number, title, state, url, labels } = node;
    const labelNodes = labels === null ? [] : isRecord(labels) ? labels.nodes : undefined;
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1 || typeof title !== 'string' ||
        (state !== 'OPEN' && state !== 'CLOSED') || url !== `https://github.com/${repo}/issues/${number}` ||
        !Array.isArray(labelNodes)) throw new Error(REQUEST_ERROR);
    return {
      number, title, state: state === 'OPEN' ? 'open' as const : 'closed' as const, url,
      labels: labelNodes.map((label: unknown) => {
        if (!isRecord(label) || typeof label.name !== 'string') throw new Error(REQUEST_ERROR);
        return label.name;
      }),
    };
  });
  return { repo, issues, pageInfo: { hasNextPage, hasPreviousPage, startCursor, endCursor } };
}

export async function listProjectGithubIssues(payload: unknown) {
  const { projectId, state, labels, assignee, direction, cursor } = parsePayload(payload);
  const { owner, repo } = await getOrigin(projectId);
  const token = await getGithubIssuesToken();
  const previous = direction === 'previous';
  const variables = {
    owner, name: repo, first: previous ? null : PAGE_SIZE, after: direction === 'next' ? cursor : null,
    last: previous ? PAGE_SIZE : null, before: previous ? cursor : null,
    filter: {
      states: state === 'all' ? ['OPEN', 'CLOSED'] : [state === 'open' ? 'OPEN' : 'CLOSED'],
      ...(labels.length > 0 ? { labels } : {}),
      ...(assignee !== undefined ? { assignee } : {}),
    },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GITHUB_TIMEOUT_MS);
  try {
    const response = await fetch(GITHUB_ENDPOINT, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'open-pi-viewer' },
      body: JSON.stringify({ query: QUERY, variables }),
    });
    if (!response.ok) throw new Error(REQUEST_ERROR);
    return parseResponse(await readResponse(response));
  } catch {
    throw new Error(REQUEST_ERROR);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
