import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setStorageFilePathForTest } from '@server/storage';
import { installWebApi, type Middleware } from '@server/web-api';

const detailCommand = 'get_project_github_issue_detail';
const listCommand = 'list_project_github_issues';
const pat = 'synthetic-issue-detail-pat';
const loginKey = 'synthetic-issue-detail-viewer-key';
const cliToken = 'synthetic-issue-detail-stored-gh-token';
const legacyPrivateFlag = 'PI_VIEWER_GITHUB_PRIVATE_ISSUES_ENABLED';
const githubTokenOverrides = ['GH_TOKEN', 'github_token', 'GH_ENTERPRISE_TOKEN', 'GitHub_Enterprise_Token'];
const hiddenIssue = { errors: [{ message: 'Synthetic repository permission denied' }] };
const repo = 'fixture-owner/origin-repo';
const number = 1;
const payload = { projectId: 'project', number };
const markdown = '## Fixture description\n\nA **synthetic** issue body.';
type GraphqlCall = { query: string; variables: Record<string, unknown> };
type IpcResponse = {
  status: number | undefined;
  cacheControl: string | undefined;
  cookie: string | undefined;
  body: unknown;
};

type FixtureOptions = {
  authEnabled?: boolean;
  secureCookie?: boolean;
  savedPat?: boolean;
  storedGh?: boolean;
  ambientTokens?: boolean;
};

async function fixture(t: TestContext, options: FixtureOptions = {}) {
  const { authEnabled = true, secureCookie = false, savedPat = true, storedGh = false, ambientTokens = false } = options;
  // Keep the default-access check independent of the parent environment.
  const env = [[legacyPrivateFlag, undefined], ...githubTokenOverrides.map(key =>
    [key, ambientTokens ? `synthetic-ambient-${key}` : undefined] as const)] as const;
  for (const [key, value] of env) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-github-issue-detail-'));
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

  const origins = new Map<string, string | undefined>();
  const projects = [
    [payload.projectId, `https://github.com/${repo}.git`],
    ['missing-origin', undefined],
    ['non-github', 'https://example.invalid/fixture-owner/origin-repo.git'],
  ].map(([id, origin]) => {
    assert.ok(id);
    const cwd = path.join(root, id);
    fs.mkdirSync(cwd);
    origins.set(cwd, origin);
    return { id, path: cwd, createdAt: '2026-01-01T00:00:00Z', lastOpenedAt: '2026-01-01T00:00:00Z' };
  });
  // No real subprocesses or requests leave this fixture.
  const ghCalls: { args: string[]; overrides: string[] }[] = [];
  const spawn = t.mock.method(childProcess, 'spawn', (file: string, args: string[], options: childProcess.SpawnOptions) => {
    let stdout = '';
    let stderr = '';
    let exitCode = 0;
    if (file === 'gh') {
      ghCalls.push({ args, overrides: githubTokenOverrides.filter(key =>
        !options.env || Object.keys(options.env).some(name => name.toUpperCase() === key.toUpperCase())) });
      assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com']);
      if (storedGh) stdout = `${cliToken}\n`;
      else {
        exitCode = 1;
        stderr = 'Synthetic stored gh login unavailable';
      }
    } else {
      assert.equal(file, 'git', 'no other executable may run');
      assert.ok(typeof options.cwd === 'string' && origins.has(options.cwd));
      if (args[0] === 'rev-parse') {
        assert.deepEqual(args, ['rev-parse', '--show-prefix']);
        stdout = '\n';
      } else {
        assert.deepEqual(args, ['config', '--local', '--null', '--get-all', 'remote.origin.url']);
        const origin = origins.get(options.cwd);
        if (origin === undefined) exitCode = 1;
        else stdout = `${origin}\0`;
      }
    }
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from(stdout));
      child.stderr.emit('data', Buffer.from(stderr));
      child.emit('close', exitCode, null);
    });
    return child;
  });

  const calls: GraphqlCall[] = [];
  const authorizations: (string | null)[] = [];
  const responses: (object | (() => Promise<Response>))[] = [];
  const upstream = t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    assert.equal(request.url, 'https://api.github.com/graphql');
    assert.equal(request.method, 'POST');
    const authorization = request.headers.get('authorization');
    authorizations.push(authorization);
    assert.ok(authorization === `Bearer ${pat}` || (storedGh && authorization === `Bearer ${cliToken}`));
    assert.equal(request.redirect, 'error');
    calls.push(await request.json() as GraphqlCall);
    const response = responses.shift();
    assert.ok(response, 'unexpected GitHub request');
    if (typeof response === 'function') return response();
    return response instanceof Response ? response : Response.json(response);
  });

  installWebApi({ use(route: string | Middleware, handler?: Middleware) {
    layers.push(typeof route === 'string' ? { route, handler: handler! } : { handler: route });
  } }, server, { enabled: authEnabled, key: loginKey, secureCookie }, { available: false });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  // A TLS-terminating proxy still connects to the fixture over HTTP.
  const ingressOrigin = secureCookie ? base.replace('http:', 'https:') : base;
  const post = (route: string, input: unknown, cookie?: string, origin: string | null = ingressOrigin) => new Promise<IpcResponse>((resolve, reject) => {
    const req = http.request(base + route, {
      method: 'POST', headers: { ...(origin === null ? {} : { origin }), 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { raw += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, cacheControl: res.headers['cache-control'],
            cookie: res.headers['set-cookie']?.[0]?.split(';')[0], body: JSON.parse(raw) });
        } catch (error) { reject(error); }
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error('Local IPC request timed out')));
    req.on('error', reject);
    req.end(JSON.stringify(input));
  });
  let cookie: string | undefined;
  if (authEnabled) {
    const login = await post('/api/auth/login', { key: loginKey });
    assert.equal(login.status, 200);
    assert.deepEqual(login.body, { ok: true });
    assert.ok(login.cookie);
    cookie = login.cookie;
  }
  const ipc = (cmd: string, input?: unknown, useSession = true, origin?: string | null) =>
    post('/api/ipc', { cmd, args: { payload: input } }, useSession ? cookie : undefined, origin);
  const registry = { activeProjectId: payload.projectId, projects };
  const saved = await ipc('update_viewer_storage_key', { key: 'projects', value: registry });
  assert.equal(saved.status, 200);
  assert.deepEqual((saved.body as { result?: { projects?: unknown } }).result?.projects, registry);
  if (savedPat) {
    const credential = await ipc('save_github_credential', { token: pat });
    assert.equal(credential.status, 200);
    assert.deepEqual(credential.body, { result: { configured: true } });
  }

  return {
    ipc, calls, responses, ghCalls, authorizations, base,
    logout: () => post('/api/auth/logout', {}, cookie),
    upstreamCount: () => upstream.mock.callCount(),
    spawnCount: () => spawn.mock.callCount(),
  };
}

function githubDetail(visibility: string | null | undefined, issueNumber: number, body: string, nameWithOwner = repo) {
  return { data: { repository: { nameWithOwner, visibility, issue: { number: issueNumber, body } } } };
}

function assertDetailQuery({ query, variables }: GraphqlCall) {
  const repository = query.match(/\brepository\s*\(([^)]*)\)/)?.[1];
  const issue = query.match(/\bissue\s*\(([^)]*)\)\s*\{([^}]*)\}/);
  assert.ok(repository && issue, 'select one issue directly within its repository');
  for (const [args, key, value] of [[repository, 'owner', 'fixture-owner'], [repository, 'name', 'origin-repo'],
    [issue[1], 'number', number]] as const) {
    const variable = args.match(new RegExp(`\\b${key}\\s*:\\s*\\$(\\w+)`))?.[1];
    assert.ok(variable, `${key} is bound as a GraphQL variable`);
    assert.equal(variables[variable], value);
  }
  assert.match(query, /\bnameWithOwner\b/);
  assert.match(query, /\bvisibility\b/);
  assert.match(issue[2], /\bnumber\b/);
  assert.match(issue[2], /\bbody\b/);
  assert.doesNotMatch(query, /\b(?:issues|search|pullRequests|mutation)\b/);
}

function assertNoStore(response: IpcResponse) {
  assert.ok(response.cacheControl?.split(',').some(directive => directive.trim().toLowerCase() === 'no-store'),
    'detail responses must not be stored');
}

function redactedError(response: IpcResponse, ...redact: string[]): string {
  assert.equal(response.status, 200, 'IPC returns application errors in the response body');
  assertNoStore(response);
  const error = (response.body as { error?: unknown })?.error;
  assert.ok(typeof error === 'string' && error.trim());
  assert.deepEqual(response.body, { error });
  for (const value of [pat, loginKey, cliToken, ...githubTokenOverrides.map(key => `synthetic-ambient-${key}`), ...redact]) {
    assert.ok(!error.includes(value), 'IPC error must be redacted');
  }
  return error;
}

test('S2.1 returns only the matching PUBLIC issue body and marks detail no-store', async t => {
  const f = await fixture(t);
  f.responses.push(githubDetail('PUBLIC', number, markdown, 'Fixture-Owner/Origin-Repo'));
  const response = await f.ipc(detailCommand, payload);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { result: { number, body: markdown } });
  assertNoStore(response);
  assert.equal(f.upstreamCount(), 1);
  assertDetailQuery(f.calls[0]);
});

test('S2.1 denies INTERNAL, unknown, null and absent visibility with one fixed redacted error', async t => {
  const f = await fixture(t);
  const before = await f.ipc('get_viewer_storage');
  const errors: string[] = [];
  for (const visibility of ['INTERNAL', 'UNKNOWN', null, undefined]) {
    const withheld = `Synthetic withheld description (${String(visibility)}).`;
    f.responses.push(githubDetail(visibility, number, withheld));
    errors.push(redactedError(await f.ipc(detailCommand, payload), withheld));
    assert.equal(f.upstreamCount(), errors.length);
    assertDetailQuery(f.calls[f.calls.length - 1]!);
  }
  assert.deepEqual(errors, errors.map(() => errors[0]), 'visibility failures must not use upstream data in their error');
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('S2.1 denies a PUBLIC response for a different repository or issue with a fixed redacted error', async t => {
  const f = await fixture(t);
  const before = await f.ipc('get_viewer_storage');
  const errors = [];
  for (const [identity, issueNumber] of [['other-owner/other-repo', number], [repo, number + 1]] as const) {
    const withheld = `Synthetic nonmatching description (${identity}, ${issueNumber}).`;
    f.responses.push(githubDetail('PUBLIC', issueNumber, withheld, identity));
    errors.push(redactedError(await f.ipc(detailCommand, payload), withheld, identity));
    assert.equal(f.upstreamCount(), errors.length);
    assertDetailQuery(f.calls[f.calls.length - 1]!);
  }
  assert.equal(errors[0], errors[1], 'identity failures must not use upstream data in their error');
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('S2.1 enforces the detail body limit in UTF-8 bytes without disclosing oversized content', async t => {
  const f = await fixture(t);
  const before = await f.ipc('get_viewer_storage');
  const boundary = 'é'.repeat(128 * 1024);
  const withheld = 'Synthetic oversized description.';
  f.responses.push(githubDetail('PUBLIC', number, boundary), githubDetail('PUBLIC', number, boundary + withheld));

  const accepted = await f.ipc(detailCommand, payload);
  assert.equal(accepted.status, 200);
  assertNoStore(accepted);
  assert.deepEqual(accepted.body, { result: { number, body: boundary } });

  redactedError(await f.ipc(detailCommand, payload), boundary, withheld);
  assert.equal(f.upstreamCount(), 2);
  f.calls.forEach(assertDetailQuery);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('S2.1 rejects invalid detail requests before querying GitHub or looking up credentials', async t => {
  const f = await fixture(t);
  // With no saved token, accidentally resolving credentials would try the mocked subprocess.
  const cleared = await f.ipc('clear_github_credential');
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.body, { result: { configured: false } });
  const before = await f.ipc('get_viewer_storage');
  const startSpawns = f.spawnCount();
  const malformed = [undefined, [], {}, { projectId: payload.projectId }, { number }, { ...payload, projectId: '' },
    ...[0, -1, 1.5, '1', null, 2 ** 31, Number.MAX_SAFE_INTEGER + 1].map(value => ({ ...payload, number: value })),
    { ...payload, repo: 'other-owner/other-repo' }, { ...payload, path: 'another-project' }];
  const errors: string[] = [];
  for (const invalid of malformed) {
    errors.push(redactedError(await f.ipc(detailCommand, invalid)));
    assert.equal(f.upstreamCount(), 0);
    assert.equal(f.spawnCount(), startSpawns, 'malformed input must not even resolve the local origin');
  }
  assert.deepEqual(errors, errors.map(() => errors[0]), 'malformed payloads must use a fixed error');

  redactedError(await f.ipc(detailCommand, { ...payload, projectId: 'unregistered' }));
  assert.equal(f.upstreamCount(), 0);
  assert.equal(f.spawnCount(), startSpawns);
  for (const projectId of ['missing-origin', 'non-github']) {
    const start = f.spawnCount();
    redactedError(await f.ipc(detailCommand, { ...payload, projectId }), 'example.invalid');
    assert.equal(f.upstreamCount(), 0);
    assert.equal(f.spawnCount(), start + 2, 'only the two local Git origin checks may run');
  }
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('S2.1 listing neither requests nor returns issue bodies', async t => {
  const f = await fixture(t);
  const pageInfo = { hasNextPage: false, hasPreviousPage: false, startCursor: 'fixture', endCursor: 'fixture' };
  const issue = { number, title: 'Fixture issue', state: 'open', url: `https://github.com/${repo}/issues/${number}`,
    author: 'fixture-author', labels: ['bug'] };
  f.responses.push({ data: { repository: { nameWithOwner: repo, issues: { pageInfo, nodes: [{
    ...issue, state: 'OPEN', author: { login: issue.author }, labels: { nodes: [{ name: 'bug' }] }, body: markdown,
  }] } } } });
  const response = await f.ipc(listCommand, { projectId: payload.projectId, state: 'open', labels: [] });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { result: { repo, issues: [issue], pageInfo } });
  assert.equal(f.upstreamCount(), 1);
  assert.match(f.calls[0].query, /\bissues\s*\(/);
  assert.doesNotMatch(f.calls[0].query, /\b(?:body|bodyText|bodyHTML)\b/);
});

function assertStoredGhLookups(ghCalls: { args: string[]; overrides: string[] }[], count: number) {
  assert.deepEqual(ghCalls, Array.from({ length: count }, () => ({
    args: ['auth', 'token', '--hostname', 'github.com'], overrides: [],
  })));
}

function assertSessionRequired(response: IpcResponse) {
  assert.equal(response.status, 401);
  assertNoStore(response);
  assert.deepEqual(response.body, { error: 'Unauthorized: Web login session required' });
}

test('S1.1 keeps the public PAT fast path when stored gh is available', async t => {
  const f = await fixture(t, { storedGh: true });
  f.responses.push(githubDetail('PUBLIC', number, markdown));
  const response = await f.ipc(detailCommand, payload);
  assert.equal(response.status, 200);
  assertNoStore(response);
  assert.deepEqual(response.body, { result: { number, body: markdown } });
  assert.deepEqual(f.authorizations, [`Bearer ${pat}`]);
  assertStoredGhLookups(f.ghCalls, 0);
  assertDetailQuery(f.calls[0]);
});

test('S1.1 falls back from PAT private or hidden detail to the stored gh login without a feature flag', async t => {
  const f = await fixture(t, { storedGh: true, ambientTokens: true });
  const before = await f.ipc('get_viewer_storage');
  for (const [index, patResult] of [githubDetail('PRIVATE', number, 'Synthetic PAT body'), hiddenIssue].entries()) {
    f.responses.push(patResult, githubDetail('PRIVATE', number, markdown));
    const response = await f.ipc(detailCommand, payload);
    assert.equal(response.status, 200);
    assertNoStore(response);
    assert.deepEqual(response.body, { result: { number, body: markdown } });
    assertStoredGhLookups(f.ghCalls, index + 1);
  }
  assert.deepEqual(f.authorizations, [`Bearer ${pat}`, `Bearer ${cliToken}`, `Bearer ${pat}`, `Bearer ${cliToken}`]);
  f.calls.forEach(assertDetailQuery);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('S3.1 PAT-D03: a stored gh denial never retries private detail with the saved PAT', async t => {
  const f = await fixture(t, { storedGh: true, ambientTokens: true });
  const before = await f.ipc('get_viewer_storage');
  f.responses.push(githubDetail('PRIVATE', number, markdown), new Response(markdown, { status: 403 }));
  assert.equal(redactedError(await f.ipc(detailCommand, payload), markdown), 'Could not read this GitHub issue');
  assert.deepEqual(f.authorizations, [`Bearer ${pat}`, `Bearer ${cliToken}`]);
  assertStoredGhLookups(f.ghCalls, 1);
  f.calls.forEach(assertDetailQuery);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('S1.2 no Viewer session is denied before any origin or credential lookup', async t => {
  const f = await fixture(t, { storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  assertSessionRequired(await f.ipc(detailCommand, payload, false));
  assert.equal(f.spawnCount(), 0);
  assert.equal(f.upstreamCount(), 0);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

for (const [ingress, secureCookie] of [['HTTP', false], ['HTTPS proxy', true]] as const) {
  test(`External perimeter S1.1 reads same-origin private detail with stored gh over ${ingress}`, async t => {
    const f = await fixture(t, { authEnabled: false, secureCookie, storedGh: true, ambientTokens: true });
    const before = await f.ipc('get_viewer_storage');
    f.responses.push(githubDetail('PRIVATE', number, 'Synthetic PAT body'), githubDetail('PRIVATE', number, markdown));
    const response = await f.ipc(detailCommand, payload);
    assert.equal(response.status, 200);
    assertNoStore(response);
    assert.deepEqual(response.body, { result: { number, body: markdown } });
    assert.deepEqual(f.authorizations, [`Bearer ${pat}`, `Bearer ${cliToken}`]);
    assertStoredGhLookups(f.ghCalls, 1);
    f.calls.forEach(assertDetailQuery);
    assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
  });
}

test('S1.1 PAT-D02: same-origin perimeter reads private detail with a saved PAT and no stored gh', async t => {
  const f = await fixture(t, { authEnabled: false, ambientTokens: true });
  const before = await f.ipc('get_viewer_storage');
  f.responses.push(githubDetail('PRIVATE', number, markdown));
  const response = await f.ipc(detailCommand, payload);
  assert.equal(response.status, 200);
  assertNoStore(response);
  assert.deepEqual(response.body, { result: { number, body: markdown } });
  assert.deepEqual(f.authorizations, [`Bearer ${pat}`]);
  assertStoredGhLookups(f.ghCalls, 1);
  f.calls.forEach(assertDetailQuery);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('External perimeter S1.2 preserves public detail but denies private detail for missing, foreign or wrong-scheme origin', async t => {
  const f = await fixture(t, { authEnabled: false, secureCookie: true, storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  for (const origin of [null, 'https://cross-origin.invalid', f.base]) {
    f.responses.push(githubDetail('PRIVATE', number, markdown));
    assert.equal(redactedError(await f.ipc(detailCommand, payload, false, origin), markdown),
      'Could not read this GitHub issue');
    f.responses.push(githubDetail('PUBLIC', number, markdown));
    const response = await f.ipc(detailCommand, payload, false, origin);
    assert.equal(response.status, 200);
    assertNoStore(response);
    assert.deepEqual(response.body, { result: { number, body: markdown } });
    assertStoredGhLookups(f.ghCalls, 0);
  }
  assert.deepEqual(f.authorizations, Array(6).fill(`Bearer ${pat}`));
  f.calls.forEach(assertDetailQuery);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('S1.1 PAT-D01: a Viewer session reads private detail with a saved PAT and no stored gh', async t => {
  const f = await fixture(t, { ambientTokens: true });
  const before = await f.ipc('get_viewer_storage');
  f.responses.push(githubDetail('PRIVATE', number, markdown));
  const response = await f.ipc(detailCommand, payload);
  assert.equal(response.status, 200);
  assertNoStore(response);
  assert.deepEqual(response.body, { result: { number, body: markdown } });
  assert.deepEqual(f.authorizations, [`Bearer ${pat}`]);
  assertStoredGhLookups(f.ghCalls, 1);
  f.calls.forEach(assertDetailQuery);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('S1.1 PAT-D04: a denied saved PAT with no stored gh preserves the detail auth error', async t => {
  const f = await fixture(t);
  const before = await f.ipc('get_viewer_storage');
  f.responses.push(new Response(markdown, { status: 403 }));
  assert.equal(redactedError(await f.ipc(detailCommand, payload), markdown),
    'Save a GitHub token or sign in with gh auth login --hostname github.com');
  assert.equal(f.upstreamCount(), 1);
  assert.deepEqual(f.authorizations, [`Bearer ${pat}`]);
  assertStoredGhLookups(f.ghCalls, 1);
  assertDetailQuery(f.calls[0]!);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('S1.2 detail rejects unexpected client fields', async t => {
  const f = await fixture(t, { storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  for (const extra of [{ privateIssuesEnabled: true }, { token: 'synthetic-client-token' }, { path: 'another-project' }]) {
    redactedError(await f.ipc(detailCommand, { ...payload, ...extra }), 'synthetic-client-token', 'another-project');
    assert.equal(f.spawnCount(), 0);
    assert.equal(f.upstreamCount(), 0);
  }
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('S1.2 logout before the deferred upstream reply prevents private detail release', async t => {
  const f = await fixture(t, { savedPat: false, storedGh: true });
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let releaseReply!: () => void;
  const release = new Promise<void>(resolve => { releaseReply = resolve; });
  f.responses.push(async () => {
    markStarted();
    await release;
    return Response.json(githubDetail('PRIVATE', number, markdown));
  });
  const pending = f.ipc(detailCommand, payload);
  try {
    await Promise.race([started, pending.then(() => { throw new Error('Detail ended before the upstream lookup'); })]);
    const logout = await f.logout();
    assert.equal(logout.status, 200);
    assert.deepEqual(logout.body, { ok: true });
  } finally {
    releaseReply();
  }
  const response = await pending;
  if (response.status === 401) assertSessionRequired(response);
  else redactedError(response, markdown);
  assertSessionRequired(await f.ipc(detailCommand, payload));
  assert.deepEqual(f.authorizations, [`Bearer ${cliToken}`]);
  assertStoredGhLookups(f.ghCalls, 1);
  assertDetailQuery(f.calls[0]);
});

test('S1.3 rejects gh permission failures, malformed or mismatched responses, and oversized private detail', async t => {
  const f = await fixture(t, { savedPat: false, storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  const boundary = 'é'.repeat(128 * 1024);
  f.responses.push(githubDetail('PRIVATE', number, boundary));
  const accepted = await f.ipc(detailCommand, payload);
  assert.equal(accepted.status, 200);
  assertNoStore(accepted);
  assert.deepEqual(accepted.body, { result: { number, body: boundary } });

  const denied = [
    new Response(markdown, { status: 403 }), hiddenIssue, new Response(markdown),
    githubDetail('PRIVATE', number, markdown, 'other-owner/other-repo'),
    githubDetail('PRIVATE', number + 1, markdown),
    ...['INTERNAL', 'UNKNOWN', null, undefined].map(visibility => githubDetail(visibility, number, markdown)),
    githubDetail('PRIVATE', number, `${boundary}${markdown}`),
    { ...githubDetail('PRIVATE', number, markdown), extra: 'x'.repeat(2 * 1024 * 1024) },
  ];
  for (const [index, upstream] of denied.entries()) {
    f.responses.push(upstream);
    redactedError(await f.ipc(detailCommand, payload), markdown, boundary, 'other-owner/other-repo', 'Synthetic repository permission denied');
    assert.equal(f.upstreamCount(), index + 2);
  }
  assert.deepEqual(f.authorizations, Array(denied.length + 1).fill(`Bearer ${cliToken}`));
  assertStoredGhLookups(f.ghCalls, denied.length + 1);
  f.calls.forEach(assertDetailQuery);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});
