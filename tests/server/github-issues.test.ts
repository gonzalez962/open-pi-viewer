import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setStorageFilePathForTest } from '@server/storage';
import { installWebApi, type Middleware } from '@server/web-api';

const command = 'list_project_github_issues';
const pat = 'synthetic-issues-test-pat';
const loginKey = 'synthetic-viewer-login-key';
const repo = 'fixture-owner/origin-repo';
const endpoint = 'https://api.github.com/graphql';
const defaultPayload = { projectId: 'project', state: 'open', labels: [] as string[] };
type PageInfo = {
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  startCursor: string | null;
  endCursor: string | null;
};
type GraphqlCall = { query: string; variables: Record<string, unknown> };

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-github-issues-'));
  const layers: { route?: string; handler: Middleware }[] = [];
  const server = http.createServer((req, res) => {
    let index = 0;
    const next = () => {
      const layer = layers[index++];
      if (!layer) { res.writeHead(404).end(); return; }
      if (layer.route && layer.route !== req.url) { next(); return; }
      void layer.handler(req, res, next);
    };
    next();
  });
  t.after(async () => {
    try {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    } finally {
      setStorageFilePathForTest(null);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  setStorageFilePathForTest(path.join(root, 'viewer.json'));
  const spawn = childProcess.spawn;
  const ghCalls: string[][] = [];
  let gitCalls = 0;
  let ghAuthenticated = false;
  const ghToken = 'synthetic-gh-login-token';
  t.mock.method(childProcess, 'spawn', (file: string, args: string[], options: childProcess.SpawnOptions) => {
    if (file === 'git') {
      gitCalls++;
      assert.ok(options.cwd && path.dirname(path.resolve(String(options.cwd))) === root);
      return spawn(file, args, options);
    }
    ghCalls.push(args);
    assert.equal(file, 'gh');
    assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com']);
    return spawn(process.execPath, ['-e', ghAuthenticated
      ? `console.log(${JSON.stringify(ghToken)})`
      : `console.error(${JSON.stringify(ghToken)}); process.exitCode = 1`], { stdio: options.stdio });
  });

  function gitResult(cwd: string, ...args: string[]) {
    const result = spawnGit(cwd, args);
    if (result.error) throw result.error;
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1 };
  }

  function project(id: string, origin?: string) {
    const cwd = path.join(root, id);
    fs.mkdirSync(cwd);
    const git = (...args: string[]) => {
      const result = gitResult(cwd, ...args);
      assert.equal(result.exitCode, 0, result.stderr);
    };
    git('init', '--template=');
    if (origin) git('remote', 'add', 'origin', origin);
    git('remote', 'add', 'upstream', 'https://github.com/other-owner/other-repo.git');
    return { id, path: cwd, createdAt: '2026-01-01T00:00:00Z', lastOpenedAt: '2026-01-01T00:00:00Z' };
  }

  const calls: GraphqlCall[] = [];
  const fetchMock = t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    assert.equal(request.url, endpoint, 'only the fixed GitHub GraphQL endpoint may be called');
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.get('authorization'), `Bearer ${ghAuthenticated ? ghToken : pat}`);
    assert.equal(request.redirect, 'error');
    assert.ok(init?.signal instanceof AbortSignal);
    const call = await request.json() as GraphqlCall;
    calls.push(call);
    const response = responses.shift();
    assert.ok(response, 'unexpected upstream request');
    return Response.json(response);
  });
  const responses: object[] = [];
  // Local IPC uses the real HTTP stack without going through the mocked GitHub transport.
  installWebApi({ use(route: string | Middleware, handler?: Middleware) {
    layers.push(typeof route === 'string' ? { route, handler: handler! } : { handler: route });
  } }, server, { enabled: true, key: loginKey }, { available: false });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const post = (route: string, input: unknown, cookie?: string) => new Promise<{
    status: number | undefined;
    cookie: string | undefined;
    body: Record<string, unknown>;
  }>((resolve, reject) => {
    const req = http.request(base + route, {
      method: 'POST', headers: { origin: base, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { raw += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, cookie: res.headers['set-cookie']?.[0]?.split(';')[0], body: JSON.parse(raw) }); }
        catch (error) { reject(error); }
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error('Local IPC request timed out')));
    req.on('error', reject);
    req.end(JSON.stringify(input));
  });
  const login = await post('/api/auth/login', { key: loginKey });
  assert.equal(login.status, 200);
  assert.deepEqual(login.body, { ok: true });
  assert.ok(login.cookie);
  const ipc = (cmd: string, payload?: unknown) => post('/api/ipc', { cmd, args: { payload } }, login.cookie);
  const registered = project(defaultPayload.projectId, `https://github.com/${repo}.git`);
  const register = async (...projects: typeof registered[]) => {
    const registry = { activeProjectId: registered.id, projects: [registered, ...projects] };
    const saved = await ipc('update_viewer_storage_key', { key: 'projects', value: registry });
    assert.equal(saved.status, 200);
    assert.deepEqual((saved.body.result as { projects?: unknown })?.projects, registry);
  };
  await register();
  const saved = await ipc('save_github_credential', { token: pat });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body, { result: { configured: true } });

  return {
    project, register, ipc, calls, responses, ghCalls,
    gitCount: () => gitCalls,
    setGhAuthenticated: () => { ghAuthenticated = true; },
    issues: (overrides: Partial<typeof defaultPayload & { assignee: string; direction: 'next' | 'previous'; cursor: string }> = {}) =>
      ipc(command, { ...defaultPayload, ...overrides }),
    unauthenticated: () => post('/api/ipc', { cmd: command, args: { payload: defaultPayload } }),
    upstreamCount: () => fetchMock.mock.callCount() + ghCalls.length,
  };
}

function spawnGit(cwd: string, args: string[]) {
  return spawnSync('git', args, {
    cwd, encoding: 'utf8', timeout: 5000,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
}

function issue(number: number, state: 'open' | 'closed' = 'open', labels = ['bug']) {
  return { number, title: `Fixture issue ${number}`, state, labels, url: `https://github.com/${repo}/issues/${number}`, author: null as string | null };
}

function githubPage(issues: ReturnType<typeof issue>[], pageInfo: PageInfo) {
  return { data: { repository: { nameWithOwner: repo, issues: { pageInfo, nodes: issues.map(item => ({
    ...item, author: item.author ? { login: item.author } : null,
    ...('commentCount' in item ? { comments: { totalCount: item.commentCount } } : {}),
    state: item.state.toUpperCase(), labels: { nodes: item.labels.map(name => ({ name })) },
  })) } } } };
}

function arg(query: string, name: string, variables: GraphqlCall['variables']): unknown {
  const value = query.match(new RegExp(`\\b${name}\\s*:\\s*(\\$\\w+|\\d+)`))?.[1];
  return value?.startsWith('$') ? variables[value.slice(1)] : value === undefined ? null : Number(value);
}

function assertIssueQuery({ query, variables }: GraphqlCall) {
  const repositoryArgs = query.match(/\brepository\s*\(([^)]*)\)/)?.[1];
  assert.ok(repositoryArgs, 'select a repository by typed variables');
  assert.equal(arg(repositoryArgs, 'owner', variables), 'fixture-owner');
  assert.equal(arg(repositoryArgs, 'name', variables), 'origin-repo');
  assert.match(query, /\bissues\s*\(/);
  assert.doesNotMatch(query, /\b(?:pullRequests|search|mutation)\b/);
  return query.match(/\bissues\s*\(([^)]*)\)/)![1];
}

const singlePage = { hasNextPage: false, hasPreviousPage: false, startCursor: 'first', endCursor: 'last' };

test('S4.1 orders issues upstream by creation date, newest first by default and oldest first on request', async t => {
  const f = await fixture(t);
  for (const [index, sort] of [undefined, 'asc', 'desc'].entries()) {
    f.responses.push(githubPage([], singlePage));
    const response = await f.ipc(command, { ...defaultPayload, ...(sort ? { sort } : {}) });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { result: { repo, issues: [], pageInfo: singlePage } });
    const { query, variables } = f.calls[index];
    const order = query.match(/\borderBy\s*:\s*\$(\w+)/)?.[1];
    assert.ok(order, 'send the ordering as a GitHub connection variable');
    assert.deepEqual(variables[order], { field: 'CREATED_AT', direction: sort === 'asc' ? 'ASC' : 'DESC' });
  }
  const invalid = await f.ipc(command, { ...defaultPayload, sort: 'recently-updated' });
  assert.equal(invalid.status, 200);
  assert.deepEqual(invalid.body, { error: 'Invalid GitHub issues request' });
  assert.equal(f.upstreamCount(), 3);
});

test('S4.2 returns the creator login and keeps issues whose author is unavailable', async t => {
  const f = await fixture(t);
  const issues = [{ ...issue(42), author: 'fixture-creator', commentCount: 3 }, { ...issue(43), commentCount: 0 }];
  f.responses.push(githubPage(issues, singlePage));
  const response = await f.issues();
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { result: {
    repo, issues, pageInfo: singlePage,
  } });
  assert.match(f.calls[0].query, /\bauthor\s*\{\s*login\s*\}/);
  assert.match(f.calls[0].query, /\bcomments\s*\{\s*totalCount\s*\}/);
});

test('S1.1 returns issue fields and valid label colors from the registered project origin only', async t => {
  const f = await fixture(t);
  const listed = issue(42, 'open', ['bug', 'triage', 'uncolored']);
  const upstream = { ...listed, state: 'OPEN', labels: { nodes: [
    { name: 'bug', color: 'd73a4a' }, { name: 'triage', color: '#122abc' }, { name: 'uncolored' },
  ] } };
  f.responses.push({ data: { repository: { nameWithOwner: repo, issues: { pageInfo: singlePage, nodes: [upstream] } } } });
  const response = await f.issues();
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { result: { repo, issues: [{ ...listed, labelColors: { bug: 'd73a4a' } }], pageInfo: singlePage } });
  assert.equal(f.upstreamCount(), 1);
  assertIssueQuery(f.calls[0]);
  assert.match(f.calls[0].query, /\blabels\([^)]*\)\s*\{\s*nodes\s*\{\s*name\s+color\b/);
});

test('S1.2 safely rejects an unregistered project and missing/non-GitHub origins without upstream calls', async t => {
  const f = await fixture(t);
  const unknown = f.project('unregistered', `https://github.com/${repo}.git`);
  const missing = f.project('missing-origin');
  const nonGithub = f.project('non-github', 'https://example.invalid/fixture-owner/repo.git');
  await f.register(missing, nonGithub);
  const before = await f.ipc('get_viewer_storage');
  const denied = await f.unauthenticated();
  assert.equal(denied.status, 401);
  assert.deepEqual(denied.body, { error: 'Unauthorized: Web login session required' });
  const rejections = [];
  for (const projectId of [unknown.id, missing.id, nonGithub.id]) {
    rejections.push(await f.issues({ projectId }));
    assert.equal(f.upstreamCount(), 0, `${projectId}: no GitHub request or authentication probe`);
  }
  assert.deepEqual(await f.ipc('get_viewer_storage'), before, 'rejections must not change viewer storage');
  // Upstream failures must not echo a server-side credential, even when GitHub includes it in diagnostics.
  f.responses.push({ errors: [{ message: `upstream diagnostic contains ${pat}` }] });
  const upstream = await f.issues();
  for (const response of [...rejections, upstream]) {
    assert.equal(response.status, 200, 'IPC encodes application errors in the response body');
    assert.doesNotMatch(JSON.stringify(response.body), /synthetic-issues-test-pat|upstream diagnostic/);
    assert.deepEqual(Object.keys(response.body), ['error']);
  }
  const errors = [...rejections, upstream].map(response => String(response.body.error));
  assert.deepEqual({
    unregistered: /project/i.test(errors[0]) && /(?:register|add|select|unknown|not found)/i.test(errors[0]),
    missingOrigin: /\borigin\b/i.test(errors[1]),
    nonGithubOrigin: /\borigin\b/i.test(errors[2]),
    upstreamCalls: f.upstreamCount(),
  }, { unregistered: true, missingOrigin: true, nonGithubOrigin: true, upstreamCalls: 1 }, JSON.stringify(errors));
  assert.match(errors[3], /github/i);
});

test('S1.2 rejects malformed IPC payloads and misleading origins before resolving credentials', async t => {
  const f = await fixture(t);
  const authInOrigin = f.project('userinfo', `https://user:${pat}@github.com/${repo}.git`);
  const impostor = f.project('impostor', `https://github.com.example.invalid/${repo}.git`);
  const oddPath = f.project('odd-path', 'https://github.com/unrelated/../fixture-owner/origin-repo.git');
  await f.register(authInOrigin, impostor, oddPath);
  const before = await f.ipc('get_viewer_storage');
  for (const payload of [undefined, [], { ...defaultPayload, projectId: '', state: 'open' },
    { ...defaultPayload, state: 'OPEN' }, { ...defaultPayload, labels: [''] }, { ...defaultPayload, labels: [42] },
    { ...defaultPayload, assignee: 42 }, { ...defaultPayload, cursor: 'cursor' },
    { ...defaultPayload, direction: 'next' }, { ...defaultPayload, cursor: 'cursor', direction: 'backward' },
    { ...defaultPayload, token: pat }, { ...defaultPayload, projectPath: authInOrigin.path }]) {
    const response = await f.ipc(command, payload);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { error: 'Invalid GitHub issues request' });
  }
  assert.equal(f.gitCount(), 0);
  for (const { id } of [authInOrigin, impostor, oddPath]) {
    const response = await f.issues({ projectId: id });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { error: 'Set origin to a github.com repository in the project Git configuration' });
  }
  assert.equal(f.upstreamCount(), 0);
  assert.deepEqual(await f.ipc('get_viewer_storage'), before);
});

test('S1.1 uses GitHub CLI credentials for a GitHub SSH origin only when no PAT is saved', async t => {
  const f = await fixture(t);
  const ssh = f.project('ssh', `git@github.com:${repo}.git`);
  await f.register(ssh);
  const issues = [issue(8)];
  const expected = { result: { repo, issues, pageInfo: singlePage } };
  f.responses.push(githubPage(issues, singlePage));
  const withPat = await f.issues({ projectId: ssh.id });
  assert.equal(withPat.status, 200);
  assert.deepEqual(withPat.body, expected);
  assert.deepEqual(f.ghCalls, []);
  assertIssueQuery(f.calls[0]);

  assert.deepEqual((await f.ipc('clear_github_credential')).body, { result: { configured: false } });
  const before = await f.ipc('get_viewer_storage');
  const noCredential = await f.issues({ projectId: ssh.id });
  assert.equal(noCredential.status, 200);
  assert.deepEqual(noCredential.body, { error: 'Save a GitHub token or sign in with gh auth login --hostname github.com' });
  assert.equal(f.calls.length, 1);

  f.setGhAuthenticated();
  f.responses.push(githubPage(issues, singlePage));
  const withGh = await f.issues({ projectId: ssh.id });
  assert.equal(withGh.status, 200);
  assert.deepEqual(withGh.body, expected);
  assert.equal(f.ghCalls.length, 2);
  assert.equal(f.calls.length, 2);
  assertIssueQuery(f.calls[1]);
  assert.deepEqual(await f.ipc('get_viewer_storage'), before);
});

test('S2.1 requests bounded 25-issue pages using upstream Next and Previous cursors', async t => {
  const f = await fixture(t);
  const first = Array.from({ length: 25 }, (_, i) => issue(i + 1));
  const next = [issue(26)];
  const firstInfo = { hasNextPage: true, hasPreviousPage: false, startCursor: 'opaque:first', endCursor: 'opaque:boundary+25=' };
  const nextInfo = { hasNextPage: false, hasPreviousPage: true, startCursor: 'opaque:boundary/26=', endCursor: 'opaque:last' };
  const pages = [
    { payload: {}, issues: first, info: firstInfo, first: 25, after: null, last: null, before: null },
    { payload: { direction: 'next', cursor: firstInfo.endCursor } as const, issues: next, info: nextInfo, first: 25, after: firstInfo.endCursor, last: null, before: null },
    { payload: { direction: 'previous', cursor: nextInfo.startCursor } as const, issues: first, info: firstInfo, first: null, after: null, last: 25, before: nextInfo.startCursor },
  ];
  for (const [index, page] of pages.entries()) {
    f.responses.push(githubPage(page.issues, page.info));
    const response = await f.issues(page.payload);
    assert.equal(response.status, 200);
    assert.ok(response.body.result, `page ${index + 1} must return a result, got ${JSON.stringify(response.body)}`);
    assert.deepEqual(response.body, { result: { repo, issues: page.issues, pageInfo: page.info } });
    assert.equal(f.upstreamCount(), index + 1, 'one request per displayed page, no eager fetches');
    const call = f.calls[index];
    const args = assertIssueQuery(call);
    if (page.payload.cursor !== undefined) assert.ok(!call.query.includes(page.payload.cursor), 'pass opaque cursors as variables');
    for (const key of ['first', 'after', 'last', 'before'] as const) {
      assert.equal(arg(args, key, call.variables) ?? null, page[key]);
    }
  }
});

test('S2.2 combines state, labels and assignee in the upstream paginated issues query', async t => {
  const f = await fixture(t);
  const labels = ['needs review', 'quote " check'];
  const assignee = 'fixture-reviewer';
  const cases = [
    { state: 'open', issues: [issue(8, 'open', labels)], states: ['OPEN'] },
    { state: 'closed', issues: [issue(9, 'closed', labels)], states: ['CLOSED'] },
    { state: 'all', issues: [issue(8, 'open', labels), issue(9, 'closed', labels)], states: ['OPEN', 'CLOSED'] },
  ];
  for (const [index, scenario] of cases.entries()) {
    f.responses.push(githubPage(scenario.issues, singlePage));
    const response = await f.issues({ state: scenario.state, labels, assignee });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { result: { repo, issues: scenario.issues, pageInfo: singlePage } });
    assert.equal(f.upstreamCount(), index + 1);
    const call = f.calls[index];
    assert.equal(call.query, f.calls[0].query, 'changing filters must not change the GraphQL operation');
    const args = assertIssueQuery(call);
    assert.equal(arg(args, 'first', call.variables), 25);
    const filter = arg(args, 'filterBy', call.variables) as Record<string, unknown> | null;
    assert.deepEqual(filter?.labels ?? arg(args, 'labels', call.variables), labels);
    assert.equal(filter?.assignee ?? arg(args, 'assignee', call.variables), assignee);
    const states = filter?.states ?? arg(args, 'states', call.variables) ?? null;
    if (scenario.state !== 'all' || states !== null) {
      assert.deepEqual(Array.isArray(states) ? [...states].sort() : states, [...scenario.states].sort());
    }
    assert.ok(!call.query.includes(labels[0]) && !call.query.includes(assignee), 'filters are values, not interpolated query text');
  }
});
