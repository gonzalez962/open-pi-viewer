import type { GitHubIssueLabelChoice, MutateProjectGitHubIssuePayload } from '../../src/core/types/github-issues';
import { getAgnosticExecEnv } from '../config';
import { getSavedGithubPat } from '../github-credentials';
import { loadViewerStorage } from '../storage';
import { buildChildGitEnv, defaultProcessRunner, parseGithubRepository } from './github';

const PAGE_SIZE = 25;
const GITHUB_ENDPOINT = 'https://api.github.com/graphql';
const GITHUB_TIMEOUT_MS = 15_000;
const RESPONSE_LIMIT = 2 * 1024 * 1024;
const DETAIL_BODY_LIMIT = 256 * 1024;
const COMMENT_PAGE_SIZE = 10;
// Six JSON bytes per body byte can use 15 MiB for ten write-sized bodies; leave room for metadata.
const COMMENTS_RESPONSE_LIMIT = 16 * 1024 * 1024;
const COMMENT_CURSOR_LIMIT = 4096;
const MAX_GRAPHQL_INT = 2 ** 31 - 1;
const ORIGIN_ERROR = 'Set origin to a github.com repository in the project Git configuration';
const AUTH_ERROR = 'Save a GitHub token or sign in with gh auth login --hostname github.com';
const REQUEST_ERROR = 'Could not list GitHub issues. Check that the repository has Issues enabled and your GitHub credential has access';
export const DETAIL_ERROR = 'Could not read this GitHub issue';
export const PRIVATE_ISSUE_DETAIL = Symbol('private GitHub issue detail');
const GITHUB_TOKEN_OVERRIDES = new Set(['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']);
const PAYLOAD_KEYS = new Set(['projectId', 'state', 'labels', 'assignee', 'sort', 'direction', 'cursor']);
const DETAIL_PAYLOAD_KEYS = new Set(['projectId', 'number']);
const LABEL_DETAIL_PAYLOAD_KEYS = new Set([...DETAIL_PAYLOAD_KEYS, 'includeLabelCatalog']);
const COMMENT_PAYLOAD_KEYS = new Set([...DETAIL_PAYLOAD_KEYS, 'before']);

const QUERY = `query ProjectGitHubIssues(
  $owner: String!, $name: String!, $first: Int, $after: String, $last: Int, $before: String,
  $filter: IssueFilters, $order: IssueOrder!
) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    issues(first: $first, after: $after, last: $last, before: $before, filterBy: $filter, orderBy: $order) {
      pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
      nodes { number title state url author { login } comments { totalCount } labels(first: 100) { nodes { name color } } }
    }
  }
}`;

const DETAIL_QUERY = `query ProjectGitHubIssueDetail($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    visibility
    issue(number: $number) { number body }
  }
}`;

const COMMENTS_QUERY = `query ProjectGitHubIssueComments(
  $owner: String!, $name: String!, $number: Int!, $last: Int!, $before: String
) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    visibility
    issue(number: $number) {
      number
      comments(last: $last, before: $before) {
        nodes { id author { login } body createdAt }
        pageInfo { hasPreviousPage startCursor }
      }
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
  const { projectId, state, labels, assignee, sort, direction, cursor } = value;
  if (!boundedText(projectId, 256) || (state !== 'open' && state !== 'closed' && state !== 'all') ||
      !Array.isArray(labels) || labels.length > 100 || !labels.every(label => boundedText(label, 256)) ||
      (assignee !== undefined && !boundedText(assignee, 100)) ||
      (sort !== undefined && sort !== 'asc' && sort !== 'desc') ||
      (direction !== undefined && direction !== 'next' && direction !== 'previous') ||
      (direction === undefined ? cursor !== undefined : !boundedText(cursor, 4096))) {
    throw invalid;
  }
  return { projectId, state, labels, assignee, sort, direction, cursor };
}

function parseIssueReadPayload(value: unknown, keys: Set<string>, invalid: Error) {
  if (!isRecord(value) || Object.keys(value).some(key => !keys.has(key))) throw invalid;
  const { projectId, number } = value;
  if (!boundedText(projectId, 256) || typeof number !== 'number' || !Number.isInteger(number) ||
      number < 1 || number > MAX_GRAPHQL_INT) throw invalid;
  return { projectId, number, before: value.before };
}

async function getOrigin(projectId: string, projectError = 'Select a registered Git project before listing GitHub issues') {
  const projects = loadViewerStorage().projects?.projects;
  const project = Array.isArray(projects) ? projects.find(item => isRecord(item) && item.id === projectId) : undefined;
  if (!isRecord(project) || typeof project.path !== 'string' || !project.path.trim() || project.path.includes('\0')) {
    throw new Error(projectError);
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
  return getSavedGithubPat() || getGithubCliToken();
}

async function getGithubCliToken(storedOnly = false) {
  // Use gh only for credential lookup so both auth paths share the same no-redirect transport.
  try {
    const env: NodeJS.ProcessEnv = { ...getAgnosticExecEnv(), GH_PROMPT_DISABLED: '1' };
    for (const key of Object.keys(env)) {
      const name = key.toUpperCase();
      if (name === 'GH_DEBUG' || (storedOnly && GITHUB_TOKEN_OVERRIDES.has(name))) delete env[key];
    }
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

class GithubResponseLimitError extends Error {}
class InvalidCommentPageError extends Error {}

async function readResponse(response: Response, requestError: string, limit: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error(REQUEST_ERROR);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    size += value.byteLength;
    if (size > limit) throw new GithubResponseLimitError(requestError);
    chunks.push(value);
  }
}

function readLabelColor(value: unknown) {
  return typeof value === 'string' && value.length === 6 && /^[0-9a-f]+$/i.test(value) ? value : undefined;
}

function summarizeIssueLabels(labels: Array<{ name: string; color?: string }>) {
  const colors = labels.flatMap(({ name, color }) => color ? [[name, color] as const] : []);
  return {
    labels: labels.map(label => label.name),
    ...(colors.length > 0 && { labelColors: Object.fromEntries(colors) }),
  };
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
    const { number, title, state, url, labels, author, comments } = node;
    const count = isRecord(comments) ? comments.totalCount : undefined;
    const labelNodes = labels === null ? [] : isRecord(labels) ? labels.nodes : undefined;
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1 || typeof title !== 'string' ||
        (state !== 'OPEN' && state !== 'CLOSED') || url !== `https://github.com/${repo}/issues/${number}` ||
        !Array.isArray(labelNodes)) throw new Error(REQUEST_ERROR);
    return {
      number, title, state: state === 'OPEN' ? 'open' as const : 'closed' as const, url,
      author: isRecord(author) && typeof author.login === 'string' ? author.login : null,
      ...(typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? { commentCount: count } : {}),
      ...summarizeIssueLabels(labelNodes.map((label: unknown) => {
        if (!isRecord(label) || typeof label.name !== 'string') throw new Error(REQUEST_ERROR);
        return { name: label.name, color: readLabelColor(label.color) };
      })),
    };
  });
  return { repo, issues, pageInfo: { hasNextPage, hasPreviousPage, startCursor, endCursor } };
}

export async function listProjectGithubIssues(payload: unknown) {
  const { projectId, state, labels, assignee, sort, direction, cursor } = parsePayload(payload);
  const { owner, repo } = await getOrigin(projectId);
  const token = await getGithubIssuesToken();
  const previous = direction === 'previous';
  const variables = {
    owner, name: repo, first: previous ? null : PAGE_SIZE, after: direction === 'next' ? cursor : null,
    last: previous ? PAGE_SIZE : null, before: previous ? cursor : null,
    order: { field: 'CREATED_AT', direction: sort === 'asc' ? 'ASC' : 'DESC' },
    filter: {
      states: state === 'all' ? ['OPEN', 'CLOSED'] : [state === 'open' ? 'OPEN' : 'CLOSED'],
      ...(labels.length > 0 ? { labels } : {}),
      ...(assignee !== undefined ? { assignee } : {}),
    },
  };

  return requestGithubIssues(token, QUERY, variables, REQUEST_ERROR, parseResponse);
}

async function readProjectGithubIssue<T extends object>(
  projectId: string, number: number, query: string, paging: object, parseIssue: (issue: Record<string, unknown>) => T,
  hasLivePrivateIssueSession?: () => boolean,
) {
  const { owner, repo } = await getOrigin(projectId, 'Select a registered Git project before reading GitHub issues');
  const variables = { ...paging, owner, name: repo, number };
  type IssueResult = T & { number: number; [PRIVATE_ISSUE_DETAIL]?: true };
  type ReadResult = { kind: 'ready'; result: IssueResult } | { kind: 'deferred'; parse: () => IssueResult };
  const read = (token: string, privateMode: 'deny' | 'allow' | 'defer' = 'deny') =>
    requestGithubIssues<ReadResult>(token, query, variables, DETAIL_ERROR, data => {
      if (!isRecord(data) || data.errors || !isRecord(data.data) || !isRecord(data.data.repository)) {
        throw new Error(DETAIL_ERROR);
      }
      const { nameWithOwner, visibility, issue } = data.data.repository;
      if ((visibility !== 'PUBLIC' && !(privateMode !== 'deny' && visibility === 'PRIVATE')) ||
          typeof nameWithOwner !== 'string' || !/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(nameWithOwner) ||
          nameWithOwner.toLowerCase() !== `${owner}/${repo}`.toLowerCase() ||
          !isRecord(issue) || issue.number !== number) throw new Error(DETAIL_ERROR);
      const parse = (): IssueResult => {
        const result = { number, ...parseIssue(issue) };
        // The HTTP bridge checks this server-only marker before releasing issue content.
        return visibility === 'PRIVATE' ? { ...result, [PRIVATE_ISSUE_DETAIL]: true } : result;
      };
      // A private PAT response is only a candidate: let stored gh take precedence before parsing it.
      return visibility === 'PRIVATE' && privateMode === 'defer'
        ? { kind: 'deferred', parse }
        : { kind: 'ready', result: parse() };
    });
  const finish = (response: ReadResult): IssueResult =>
    response.kind === 'deferred' ? response.parse() : response.result;

  if (!hasLivePrivateIssueSession?.()) return finish(await read(await getGithubIssuesToken()));

  const saved = getSavedGithubPat();
  const hasAmbientOverride = Object.keys(process.env).some(key => GITHUB_TOKEN_OVERRIDES.has(key.toUpperCase()));
  let parseSavedPrivate: (() => IssueResult) | undefined;
  if (saved || hasAmbientOverride) {
    try {
      const response = await read(saved || await getGithubCliToken(), saved ? 'defer' : 'deny');
      if (response.kind === 'ready') return response.result;
      parseSavedPrivate = response.parse;
    } catch (error) {
      // Retrying an oversized payload or an invalid matched comment page cannot grant access.
      if (query === COMMENTS_QUERY && (error instanceof InvalidCommentPageError || error instanceof GithubResponseLimitError)) {
        throw error;
      }
    }
  }

  if (!hasLivePrivateIssueSession()) throw new Error(DETAIL_ERROR);
  const stored = await getGithubCliToken(true).catch(() => undefined);
  if (stored) return finish(await read(stored, 'allow'));
  if (!parseSavedPrivate) throw new Error(AUTH_ERROR);
  if (!hasLivePrivateIssueSession()) throw new Error(DETAIL_ERROR);
  return parseSavedPrivate();
}

function parseIssueBody({ body }: Record<string, unknown>) {
  if (typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > DETAIL_BODY_LIMIT) throw new Error(DETAIL_ERROR);
  return body;
}

export async function getProjectGithubIssueDetail(
  payload: unknown, hasLivePrivateIssueSession?: () => boolean, hasLiveWriteSession?: () => boolean,
) {
  const invalid = new Error('Invalid GitHub issue detail request');
  const { projectId, number } = parseIssueReadPayload(payload, LABEL_DETAIL_PAYLOAD_KEYS, invalid);
  const includeLabelCatalog = (payload as Record<string, unknown>).includeLabelCatalog;
  if (includeLabelCatalog === true) {
    requireIssueWriteSession(hasLiveWriteSession);
    const context = await getIssueWriteContext(projectId);
    const { body, visibility, assigned, catalog } = await readIssueLabels(context, number, hasLiveWriteSession, { catalog: true, body: true });
    if (body === undefined) throw new Error(DETAIL_ERROR);
    return { number, body, labelEditor: { assigned, catalog }, ...(visibility === 'PRIVATE' && { [PRIVATE_ISSUE_DETAIL]: true }) };
  }
  if (includeLabelCatalog !== undefined && includeLabelCatalog !== false) throw invalid;
  return readProjectGithubIssue(projectId, number, DETAIL_QUERY, {}, issue => ({ body: parseIssueBody(issue) }), hasLivePrivateIssueSession);
}

export async function listProjectGithubIssueComments(payload: unknown, hasLivePrivateIssueSession?: () => boolean) {
  const invalid = new Error('Invalid GitHub issue comments request');
  const { projectId, number, before } = parseIssueReadPayload(payload, COMMENT_PAYLOAD_KEYS, invalid);
  if (before !== undefined && !boundedText(before, COMMENT_CURSOR_LIMIT)) throw invalid;
  return readProjectGithubIssue(projectId, number, COMMENTS_QUERY, { last: COMMENT_PAGE_SIZE, before: before ?? null },
    parseIssueComments, hasLivePrivateIssueSession);
}

function parseIssueComments({ comments: connection }: Record<string, unknown>) {
  const invalid = new InvalidCommentPageError(DETAIL_ERROR);
  if (!isRecord(connection) || !Array.isArray(connection.nodes) || connection.nodes.length > COMMENT_PAGE_SIZE ||
      !isRecord(connection.pageInfo)) throw invalid;
  const { hasPreviousPage, startCursor } = connection.pageInfo;
  if (typeof hasPreviousPage !== 'boolean' || (startCursor === null ? hasPreviousPage : !boundedText(startCursor, COMMENT_CURSOR_LIMIT))) {
    throw invalid;
  }
  const comments = connection.nodes.map((node: unknown) => {
    if (!isRecord(node)) throw invalid;
    const { id, author, body, createdAt } = node;
    if (!boundedText(id, 256) || typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > DETAIL_BODY_LIMIT ||
        typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) throw invalid;
    if (author !== null && (!isRecord(author) || typeof author.login !== 'string')) throw invalid;
    return { id, author: author === null ? null : author.login, body, createdAt };
  });
  comments.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return { comments, pageInfo: { hasPreviousPage, startCursor } };
}

const WRITE_TARGET_ERROR = 'Could not verify the GitHub issue target';
const WRITE_DENIED = 'GitHub denied this issue operation';
export const GITHUB_ISSUE_WRITE_SESSION_ERROR = 'Unauthorized: Web login session required';
export class GithubIssueWriteSessionError extends Error {
  constructor() { super(GITHUB_ISSUE_WRITE_SESSION_ERROR); }
}

export function isGithubIssueWriteCommand(cmd: unknown): boolean {
  return cmd === 'get_project_github_issue_write_capabilities' || cmd === 'mutate_project_github_issue';
}

export function isGithubIssueLabelCatalogRequest(cmd: unknown, payload: unknown): boolean {
  return cmd === 'get_project_github_issue_detail' && isRecord(payload) && payload.includeLabelCatalog === true;
}

const REPO_WRITE_FIELDS = 'id nameWithOwner hasIssuesEnabled isArchived';
const ISSUE_WRITE_RESULT_FIELDS = 'id number url state repository { nameWithOwner }';
const REPO_WRITE_QUERY = `query ProjectGitHubIssueCreation($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { ${REPO_WRITE_FIELDS} }
}`;
const issueTargetQuery = (labelPermission = '') => `query ProjectGitHubIssueWriteTarget($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    ${REPO_WRITE_FIELDS}
    issue(number: $number) { id number url state locked viewerCanUpdate viewerCanClose viewerCanReopen${labelPermission} }
  }
}`;
const ISSUE_WRITE_QUERY = issueTargetQuery();
const ISSUE_CAPABILITIES_QUERY = issueTargetQuery(' viewerCanLabel');
const LABEL_PAGE_FIELDS = 'nodes { id name color } pageInfo { hasNextPage endCursor }';
const LABEL_PAGE_LIMIT = 50;
const LABEL_PAGE_SIZE = 100;
const ISSUE_LABELS_QUERY = `query ProjectGitHubIssueLabels(
  $owner: String!, $name: String!, $number: Int!, $after: String, $assignedAfter: String,
  $readCatalog: Boolean!, $readAssigned: Boolean!, $readBody: Boolean!
) {
  repository(owner: $owner, name: $name) {
    ${REPO_WRITE_FIELDS}
    visibility @include(if: $readBody)
    labels(first: ${LABEL_PAGE_SIZE}, after: $after) @include(if: $readCatalog) { ${LABEL_PAGE_FIELDS} }
    issue(number: $number) {
      id number url state viewerCanLabel
      body @include(if: $readBody)
      labels(first: ${LABEL_PAGE_SIZE}, after: $assignedAfter) @include(if: $readAssigned) { ${LABEL_PAGE_FIELDS} }
    }
  }
}`;
const ADD_LABELS = `mutation ProjectAddGitHubIssueLabels($input: AddLabelsToLabelableInput!) {
  addLabelsToLabelable(input: $input) { labelable { ... on Issue { id } } }
}`;
const REMOVE_LABELS = `mutation ProjectRemoveGitHubIssueLabels($input: RemoveLabelsFromLabelableInput!) {
  removeLabelsFromLabelable(input: $input) { labelable { ... on Issue { id } } }
}`;
const CREATE_ISSUE = `mutation ProjectCreateGitHubIssue($input: CreateIssueInput!) {
  createIssue(input: $input) { issue { ${ISSUE_WRITE_RESULT_FIELDS} } }
}`;
const ADD_COMMENT = `mutation ProjectCommentOnGitHubIssue($input: AddCommentInput!) {
  addComment(input: $input) {
    subject { ... on Issue { ${ISSUE_WRITE_RESULT_FIELDS} } }
    commentEdge { node { issue { id } } }
  }
}`;
const UPDATE_ISSUE = `mutation ProjectEditGitHubIssue($input: UpdateIssueInput!) {
  updateIssue(input: $input) { issue { ${ISSUE_WRITE_RESULT_FIELDS} } }
}`;
const CLOSE_ISSUE = `mutation ProjectCloseGitHubIssue($input: CloseIssueInput!) {
  closeIssue(input: $input) { issue { ${ISSUE_WRITE_RESULT_FIELDS} } }
}`;
const REOPEN_ISSUE = `mutation ProjectReopenGitHubIssue($input: ReopenIssueInput!) {
  reopenIssue(input: $input) { issue { ${ISSUE_WRITE_RESULT_FIELDS} } }
}`;

type IssueWrite = MutateProjectGitHubIssuePayload;
type LabelWrite = Extract<IssueWrite, { operation: 'labels' }>;

function isIssueNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_GRAPHQL_INT;
}

function isWriteBody(body: unknown): body is string {
  return typeof body === 'string' && Buffer.byteLength(body, 'utf8') <= DETAIL_BODY_LIMIT &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(body);
}

function hasOnlyKeys(value: object, keys: string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}

function isLabelIdArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= LABEL_PAGE_LIMIT * LABEL_PAGE_SIZE &&
    value.every(id => boundedText(id, 1024)) && new Set(value).size === value.length;
}

function parseIssueWrite(value: unknown): IssueWrite {
  const invalid = new Error('Invalid GitHub issue write request');
  if (!isRecord(value) || !boundedText(value.projectId, 256)) throw invalid;
  const { projectId, operation, number, title, body } = value;
  const baseKeys = ['projectId', 'operation'];
  if (operation === 'create') {
    if (!hasOnlyKeys(value, [...baseKeys, 'title', 'body']) || !boundedText(title, 256) || !isWriteBody(body)) throw invalid;
    return { projectId, operation, title, body };
  }
  if (!isIssueNumber(number)) throw invalid;
  const issueKeys = [...baseKeys, 'number'];
  if (operation === 'labels') {
    const { addLabelIds, removeLabelIds } = value;
    if (!hasOnlyKeys(value, [...issueKeys, 'addLabelIds', 'removeLabelIds']) ||
        !isLabelIdArray(addLabelIds) || !isLabelIdArray(removeLabelIds) ||
        addLabelIds.length + removeLabelIds.length === 0) throw invalid;
    const additions = new Set(addLabelIds);
    if (removeLabelIds.some(id => additions.has(id))) throw invalid;
    return { projectId, operation, number, addLabelIds, removeLabelIds };
  }
  if (operation === 'edit' && hasOnlyKeys(value, [...issueKeys, 'title', 'body']) && boundedText(title, 256) && isWriteBody(body)) {
    return { projectId, operation, number, title, body };
  }
  if (operation === 'comment' && hasOnlyKeys(value, [...issueKeys, 'body']) && isWriteBody(body) && body.trim()) {
    return { projectId, operation, number, body };
  }
  if ((operation === 'close' || operation === 'reopen') && hasOnlyKeys(value, issueKeys)) {
    return { projectId, operation, number };
  }
  throw invalid;
}

function requireIssueWriteSession(isLive?: () => boolean) {
  if (!isLive?.()) throw new GithubIssueWriteSessionError();
}

function parseWriteIssue(issue: unknown, nameWithOwner: string, expectedNumber?: number) {
  if (!isRecord(issue) || !boundedText(issue.id, 1024) || !isIssueNumber(issue.number) ||
      (expectedNumber !== undefined && issue.number !== expectedNumber) ||
      issue.url !== `https://github.com/${nameWithOwner}/issues/${issue.number}` ||
      (issue.state !== 'OPEN' && issue.state !== 'CLOSED')) throw new Error(WRITE_TARGET_ERROR);
  return { id: issue.id, number: issue.number, url: issue.url, state: issue.state };
}

async function getIssueWriteContext(projectId: string) {
  const { owner, repo } = await getOrigin(projectId, WRITE_TARGET_ERROR).catch(() => { throw new Error(WRITE_TARGET_ERROR); });
  const token = await getGithubCliToken(true).catch(() => {
    const saved = getSavedGithubPat();
    if (saved) return saved;
    throw new Error('Sign in with gh auth login --hostname github.com to write GitHub issues');
  });
  return { token, owner, repo };
}

type IssueWriteContext = Awaited<ReturnType<typeof getIssueWriteContext>>;

function verifyWriteRepository(response: unknown, { owner, repo }: IssueWriteContext) {
  if (!isRecord(response) || response.errors || !isRecord(response.data) || !isRecord(response.data.repository)) {
    throw new Error(WRITE_TARGET_ERROR);
  }
  const { id, nameWithOwner, isArchived, hasIssuesEnabled, issue, labels, visibility } = response.data.repository;
  if (!boundedText(id, 1024) || typeof nameWithOwner !== 'string' ||
      nameWithOwner.toLowerCase() !== `${owner}/${repo}`.toLowerCase() ||
      typeof isArchived !== 'boolean' || typeof hasIssuesEnabled !== 'boolean') throw new Error(WRITE_TARGET_ERROR);
  return { repositoryId: id, nameWithOwner, issue, labels, visibility, active: !isArchived && hasIssuesEnabled };
}

async function getIssueWriteTarget(projectId: string, number?: number, includeLabelPermission = false) {
  const context = await getIssueWriteContext(projectId);
  const { token, owner, repo } = context;
  const query = number === undefined ? REPO_WRITE_QUERY : includeLabelPermission ? ISSUE_CAPABILITIES_QUERY : ISSUE_WRITE_QUERY;
  const target = await requestGithubIssues(token, query,
    { owner, name: repo, ...(number === undefined ? {} : { number }) }, WRITE_TARGET_ERROR, response => {
      const { repositoryId, nameWithOwner, issue, active } = verifyWriteRepository(response, context);
      const selected = number === undefined ? undefined : parseWriteIssue(issue, nameWithOwner, number);
      const enabled = active && selected !== undefined && isRecord(issue) ? issue : null;
      const capabilities = {
        canCreate: active,
        canComment: enabled?.locked === false,
        canEdit: enabled?.viewerCanUpdate === true,
        canClose: selected?.state === 'OPEN' && enabled?.viewerCanClose === true,
        canReopen: selected?.state === 'CLOSED' && enabled?.viewerCanReopen === true,
        ...(includeLabelPermission && isRecord(issue) && typeof issue.viewerCanLabel === 'boolean'
          ? { canLabel: enabled?.viewerCanLabel === true } : {}),
      };
      return { repositoryId, nameWithOwner, selected, capabilities };
    });
  return { token, ...target };
}

// Each connection advances independently; never silently truncate the editor's baseline.
function collectLabelPage(connection: unknown, choices: Map<string, GitHubIssueLabelChoice>, cursors: Set<string>) {
  if (!isRecord(connection) || !Array.isArray(connection.nodes) || connection.nodes.length > LABEL_PAGE_SIZE ||
      !isRecord(connection.pageInfo) || typeof connection.pageInfo.hasNextPage !== 'boolean') throw new Error(WRITE_TARGET_ERROR);
  for (const node of connection.nodes) {
    if (!isRecord(node) || !boundedText(node.id, 1024) || !boundedText(node.name, 256)) throw new Error(WRITE_TARGET_ERROR);
    const color = readLabelColor(node.color);
    choices.set(node.id, { id: node.id, name: node.name, ...(color && { color }) });
  }
  if (!connection.pageInfo.hasNextPage) return undefined;
  const { endCursor } = connection.pageInfo;
  if (!boundedText(endCursor, 4096) || cursors.has(endCursor) || cursors.size + 1 >= LABEL_PAGE_LIMIT) {
    throw new Error(WRITE_TARGET_ERROR);
  }
  cursors.add(endCursor);
  return endCursor;
}

type LabelTargetIdentity = { repositoryId: string; issueId: string };

async function readIssueLabels(
  context: IssueWriteContext, number: number, isLive: (() => boolean) | undefined,
  options: { catalog?: boolean; body?: boolean; expected?: LabelTargetIdentity } = {},
) {
  const { token, owner, repo } = context;
  const catalog = new Map<string, GitHubIssueLabelChoice>();
  const assigned = new Map<string, GitHubIssueLabelChoice>();
  const catalogCursors = new Set<string>();
  const assignedCursors = new Set<string>();
  let identity = options.expected;
  let url = '';
  let body: string | undefined;
  let visibility: 'PUBLIC' | 'PRIVATE' | undefined;
  let after: string | undefined;
  let assignedAfter: string | undefined;
  let readCatalog = options.catalog === true;
  let readAssigned = true;
  let readBody = options.body === true;
  do {
    requireIssueWriteSession(isLive);
    const page = await requestGithubIssues(token, ISSUE_LABELS_QUERY, {
      owner, name: repo, number, after: after ?? null, assignedAfter: assignedAfter ?? null,
      readCatalog, readAssigned, readBody,
    }, WRITE_TARGET_ERROR, response => {
      const repository = verifyWriteRepository(response, context);
      return { ...repository, selected: parseWriteIssue(repository.issue, repository.nameWithOwner, number) };
    });
    requireIssueWriteSession(isLive);
    if (!page.active || !isRecord(page.issue) || page.issue.viewerCanLabel !== true) throw new Error(WRITE_DENIED);
    const verified = { repositoryId: page.repositoryId, issueId: page.selected.id };
    if (identity && (identity.repositoryId !== verified.repositoryId || identity.issueId !== verified.issueId)) {
      throw new Error(WRITE_TARGET_ERROR);
    }
    identity = verified;
    url = page.selected.url;
    if (readBody) {
      if (page.visibility !== 'PUBLIC' && page.visibility !== 'PRIVATE') throw new Error(DETAIL_ERROR);
      visibility = page.visibility;
      body = parseIssueBody(page.issue);
    }
    if (readAssigned) assignedAfter = collectLabelPage(page.issue.labels, assigned, assignedCursors);
    if (readCatalog) after = collectLabelPage(page.labels, catalog, catalogCursors);
    readBody = false;
    readCatalog = after !== undefined;
    readAssigned = assignedAfter !== undefined;
  } while (readCatalog || readAssigned);

  return { identity, url, body, visibility, assigned: [...assigned.values()], catalog: [...catalog.values()] };
}

async function mutateIssueLabels(write: LabelWrite, isLive?: () => boolean) {
  const context = await getIssueWriteContext(write.projectId);
  const { identity, assigned, catalog } = await readIssueLabels(context, write.number, isLive, { catalog: true });
  const repoIds = new Set(catalog.map(label => label.id));
  const assignedIds = new Set(assigned.map(label => label.id));
  // Validate every choice before the first write. A concurrently unassigned repo label is a no-op.
  if (write.addLabelIds.some(id => !repoIds.has(id)) ||
      write.removeLabelIds.some(id => !repoIds.has(id) && !assignedIds.has(id))) throw new Error(WRITE_TARGET_ERROR);
  const deltas = [
    { field: 'addLabelsToLabelable', query: ADD_LABELS, labelIds: write.addLabelIds.filter(id => !assignedIds.has(id)) },
    { field: 'removeLabelsFromLabelable', query: REMOVE_LABELS, labelIds: write.removeLabelIds.filter(id => assignedIds.has(id)) },
  ];
  // Stop at the first error. Even a failed response can mean GitHub accepted the write;
  // the editor reads the live assignments again instead of retrying either delta.
  for (const { field, query, labelIds } of deltas) {
    if (!labelIds.length) continue;
    requireIssueWriteSession(isLive);
    await requestGithubIssues(context.token, query, { input: { labelableId: identity.issueId, labelIds } }, WRITE_DENIED, response => {
      if (!isRecord(response) || response.errors || !isRecord(response.data)) throw new Error(WRITE_DENIED);
      const result = response.data[field];
      if (!isRecord(result) || !isRecord(result.labelable) || result.labelable.id !== identity.issueId) throw new Error(WRITE_DENIED);
    });
  }
  const { url, assigned: updated } = await readIssueLabels(context, write.number, isLive, { expected: identity });
  return { operation: write.operation, number: write.number, url, ...summarizeIssueLabels(updated) };
}

export async function getProjectGithubIssueWriteCapabilities(payload: unknown, isLive?: () => boolean) {
  requireIssueWriteSession(isLive);
  if (!isRecord(payload) || !hasOnlyKeys(payload, ['projectId', 'number']) ||
      !boundedText(payload.projectId, 256) || (payload.number !== undefined && !isIssueNumber(payload.number))) {
    throw new Error('Invalid GitHub issue write request');
  }
  const target = await getIssueWriteTarget(payload.projectId, payload.number, true);
  requireIssueWriteSession(isLive);
  return target.capabilities;
}

const ISSUE_WRITE_PERMISSION = {
  create: 'canCreate', comment: 'canComment', edit: 'canEdit', close: 'canClose', reopen: 'canReopen',
} as const;

function buildIssueMutation(write: Exclude<IssueWrite, LabelWrite>, repositoryId: string, issueId?: string) {
  if (write.operation === 'create') {
    return { field: 'createIssue', query: CREATE_ISSUE, input: { repositoryId, title: write.title, body: write.body } };
  }
  if (issueId === undefined) throw new Error(WRITE_TARGET_ERROR);
  switch (write.operation) {
    case 'comment': return { field: 'addComment', query: ADD_COMMENT, input: { subjectId: issueId, body: write.body } };
    case 'edit': return { field: 'updateIssue', query: UPDATE_ISSUE, input: { id: issueId, title: write.title, body: write.body } };
    case 'close': return { field: 'closeIssue', query: CLOSE_ISSUE, input: { issueId } };
    case 'reopen': return { field: 'reopenIssue', query: REOPEN_ISSUE, input: { issueId } };
  }
}

export async function mutateProjectGithubIssue(payload: unknown, isLive?: () => boolean) {
  requireIssueWriteSession(isLive);
  const write = parseIssueWrite(payload);
  if (write.operation === 'labels') return mutateIssueLabels(write, isLive);
  const { token, repositoryId, nameWithOwner, selected, capabilities } = await getIssueWriteTarget(write.projectId, write.number);
  if (!capabilities[ISSUE_WRITE_PERMISSION[write.operation]]) throw new Error(WRITE_DENIED);
  const { field, query, input } = buildIssueMutation(write, repositoryId, selected?.id);
  // No async gap between checking the original Viewer cookie and starting fetch.
  requireIssueWriteSession(isLive);
  return requestGithubIssues(token, query, { input }, WRITE_DENIED, response => {
    if (!isRecord(response) || response.errors || !isRecord(response.data)) throw new Error(WRITE_DENIED);
    const result = response.data[field];
    if (!isRecord(result)) throw new Error(WRITE_DENIED);
    const returned = field === 'addComment' ? result.subject : result.issue;
    if (!isRecord(returned) || !isRecord(returned.repository) || returned.repository.nameWithOwner !== nameWithOwner) {
      throw new Error(WRITE_DENIED);
    }
    const issue = parseWriteIssue(returned, nameWithOwner, write.number);
    if ((selected && issue.id !== selected.id) || (write.operation === 'close' && issue.state !== 'CLOSED') ||
        (write.operation === 'reopen' && issue.state !== 'OPEN')) throw new Error(WRITE_DENIED);
    // GitHub's comment edge is nullable. The Issue subject is required to verify the target either way.
    if (field === 'addComment' && result.commentEdge != null) {
      const edge = result.commentEdge;
      if (!isRecord(edge) || !isRecord(edge.node) || !isRecord(edge.node.issue) || edge.node.issue.id !== issue.id) {
        throw new Error(WRITE_DENIED);
      }
    }
    return { operation: write.operation, number: issue.number, url: issue.url };
  });
}

async function requestGithubIssues<T>(
  token: string, query: string, variables: object, requestError: string, parse: (data: unknown) => T,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GITHUB_TIMEOUT_MS);
  try {
    const response = await fetch(GITHUB_ENDPOINT, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'open-pi-viewer' },
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) throw new Error(requestError);
    const limit = query === COMMENTS_QUERY ? COMMENTS_RESPONSE_LIMIT : RESPONSE_LIMIT;
    return parse(await readResponse(response, requestError, limit));
  } catch (error) {
    if (query === COMMENTS_QUERY && (error instanceof InvalidCommentPageError || error instanceof GithubResponseLimitError)) {
      throw error;
    }
    throw new Error(requestError);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
