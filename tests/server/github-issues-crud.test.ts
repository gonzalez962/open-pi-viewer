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
  const post = (route: string, input: unknown, cookie?: string, origin: string | null = ingressOrigin, host?: string) => new Promise<IpcResponse>((resolve, reject) => {
    const req = http.request(base + route, {
      method: 'POST', headers: { ...(origin === null ? {} : { origin }), ...(host ? { host } : {}), 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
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
    ipc, post, calls, responses, ghCalls, authorizations, base,
    logout: () => post('/api/auth/logout', {}, cookie),
    upstreamCount: () => upstream.mock.callCount(),
    spawnCount: () => spawn.mock.callCount(),
  };
}

const capabilities = 'get_project_github_issue_write_capabilities';
const mutate = 'mutate_project_github_issue';
const close = { ...payload, operation: 'close' };
const errors = {
  session: 'Unauthorized: Web login session required',
  origin: 'Origin validation failed: access denied',
  invalid: 'Invalid GitHub issue write request',
  login: 'Sign in with gh auth login --hostname github.com to write GitHub issues',
  denied: 'GitHub denied this issue operation',
  target: 'Could not verify the GitHub issue target',
};

function assertError(response: IpcResponse, status: number, error: string) {
  assert.deepEqual({ status: response.status, body: response.body }, { status, body: { error } });
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const issueId = 'synthetic-issue-node';
const repositoryId = 'synthetic-repository-node';
const issueUrl = `https://github.com/${repo}/issues/${number}`;
const issuePermissions = { locked: false, viewerCanUpdate: true, viewerCanClose: true, viewerCanReopen: false };

function target(repositoryFields: object = {}, issueFields: object = {}) {
  return { data: { repository: {
    id: repositoryId, nameWithOwner: repo, hasIssuesEnabled: true, isArchived: false,
    issue: { id: issueId, number, state: 'OPEN', url: issueUrl, ...issuePermissions, ...issueFields },
    ...repositoryFields,
  } } };
}

function assertNoMutation(f: Fixture) {
  assert.ok(f.calls.every(({ query }) => !/\bmutation\b/.test(query)), 'must not dispatch any GraphQL mutation');
}

test('External perimeter S1.2 looks up same-origin capabilities via stored gh without a Viewer login', async t => {
  const f = await fixture(t, { authEnabled: false, storedGh: true, ambientTokens: true });
  const before = await f.ipc('get_viewer_storage');
  f.responses.push(target());
  const response = await f.ipc(capabilities, payload);
  assertResult(response, allowed);
  assert.equal(response.cacheControl, 'no-store');
  assert.equal(f.upstreamCount(), 1);
  assert.deepEqual(f.ghCalls, [storedAuth]);
  assert.deepEqual(f.authorizations, [`Bearer ${cliToken}`]);
  assertTargetQuery(f.calls[0]!);
  assertNoMutation(f);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('External perimeter S1.2 closes a same-origin issue via stored gh behind an HTTPS proxy', async t => {
  const f = await fixture(t, { authEnabled: false, secureCookie: true, storedGh: true, ambientTokens: true });
  const before = await f.ipc('get_viewer_storage');
  f.responses.push(target(), { data: { closeIssue: { issue: { ...issue, state: 'CLOSED' } } } });
  const response = await f.ipc(mutate, close);
  assertResult(response, { operation: 'close', ...issueResult });
  assert.equal(response.cacheControl, 'no-store');
  assert.equal(f.upstreamCount(), 2);
  assert.deepEqual(f.ghCalls, [storedAuth]);
  assert.deepEqual(f.authorizations, Array(2).fill(`Bearer ${cliToken}`));
  assertTargetQuery(f.calls[0]!);
  assertMutation(f.calls[1]!, 'closeIssue', { issueId });
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('External perimeter S1.2 denies missing, foreign or wrong-scheme origin before write dispatch', async t => {
  const f = await fixture(t, { authEnabled: false, secureCookie: true, storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  const replies = [];
  for (const origin of [null, 'https://cross-origin.invalid', f.base]) {
    replies.push(await f.ipc(capabilities, payload, false, origin), await f.ipc(mutate, close, false, origin));
  }
  assert.equal(f.upstreamCount(), 0);
  assert.equal(f.spawnCount(), 0);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
  for (const reply of replies) {
    assertError(reply, 403, errors.origin);
    assert.equal(reply.cacheControl, 'no-store');
  }
});

test('S2.1 PAT-W01: same-origin perimeter can resolve capabilities and close with the saved PAT', async t => {
  const f = await fixture(t, { authEnabled: false, ambientTokens: true });
  const before = await f.ipc('get_viewer_storage');
  f.responses.push(target(), target(), { data: { closeIssue: { issue: { ...issue, state: 'CLOSED' } } } });
  const capabilityReply = await f.ipc(capabilities, payload);
  const closeReply = await f.ipc(mutate, close);
  assertResult(capabilityReply, allowed);
  assertResult(closeReply, { operation: 'close', ...issueResult });
  for (const reply of [capabilityReply, closeReply]) assert.equal(reply.cacheControl, 'no-store');
  assert.deepEqual(f.authorizations, Array(3).fill(`Bearer ${pat}`));
  assert.deepEqual(f.ghCalls, [storedAuth, storedAuth]);
  assertTargetQuery(f.calls[0]!);
  assertTargetQuery(f.calls[1]!);
  assertMutation(f.calls[2]!, 'closeIssue', { issueId });
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('External perimeter S1.3 does not authorize terminal IPC on a non-loopback host', async t => {
  const f = await fixture(t, { authEnabled: false, secureCookie: true });
  const before = await f.ipc('get_viewer_storage');
  const host = 'viewer.example.invalid';
  assertError(await f.post('/api/ipc', { cmd: 'terminal_list' }, undefined, `https://${host}`, host),
    403, 'Access denied: remote shell execution requires authentication');
  assert.equal(f.upstreamCount(), 0);
  assert.equal(f.spawnCount(), 0);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('S1.1b denies a missing session and an absent or foreign origin before dispatch', async t => {
  const f = await fixture(t, { storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  for (const [session, origin, status, error] of [
    [false, undefined, 401, errors.session],
    [true, null, 403, errors.origin],
    [true, 'https://cross-origin.invalid', 403, errors.origin],
  ] as const) {
    assertError(await f.ipc(mutate, close, session, origin), status, error);
    assertError(await f.ipc(capabilities, payload, session, origin), status, error);
  }
  assert.equal(f.upstreamCount(), 0);
  assert.equal(f.spawnCount(), 0);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('S1.1c rechecks the original Viewer session after permission lookup and before mutation', async t => {
  const f = await fixture(t, { storedGh: true });
  f.responses.push(async () => {
    const logout = await f.logout();
    assert.equal(logout.status, 200);
    assert.deepEqual(logout.body, { ok: true });
    return Response.json(target());
  });
  const response = await f.ipc(mutate, close);
  assertNoMutation(f);
  assertError(response, 401, errors.session);
  assert.equal(f.upstreamCount(), 1);
  assertError(await f.ipc('get_viewer_storage'), 401, errors.session);
});

const storedAuth = { args: ['auth', 'token', '--hostname', 'github.com'], overrides: [] };
const allowed = { canCreate: true, canComment: true, canEdit: true, canClose: true, canReopen: false };
const none = { canCreate: false, canComment: false, canEdit: false, canClose: false, canReopen: false };

function assertTargetQuery({ query, variables }: GraphqlCall, selected = true) {
  assert.match(query, /^\s*query\b/);
  assert.match(query, /\brepository\s*\(\s*owner\s*:\s*\$owner\s*,\s*name\s*:\s*\$name\s*\)/);
  assert.deepEqual(variables, { owner: 'fixture-owner', name: 'origin-repo', ...(selected ? { number } : {}) });
  assert.match(query, /\bisArchived\b/);
  assert.doesNotMatch(query, /\b(?:viewerCanComment|viewerCanCreateIssues)\b/);
  if (selected) {
    assert.match(query, /\bissue\s*\(\s*number\s*:\s*\$number\s*\)/);
    assert.match(query, /\blocked\b/);
  } else assert.doesNotMatch(query, /\bissue\s*\(/);
}

function assertResult(response: IpcResponse, result: unknown) {
  assert.deepEqual({ status: response.status, body: response.body }, { status: 200, body: { result } });
}

test('S1.2a capabilities use stored gh, the project origin and explicit permissions', async t => {
  const f = await fixture(t, { storedGh: true, ambientTokens: true });
  f.responses.push(target(), target({ issue: undefined }), target({ hasIssuesEnabled: false }, {
    locked: true, viewerCanUpdate: false, viewerCanClose: false,
  }));
  assertResult(await f.ipc(capabilities, payload), allowed);
  assertResult(await f.ipc(capabilities, { projectId: payload.projectId }), { ...none, canCreate: true });
  assertResult(await f.ipc(capabilities, payload), none);
  assert.equal(f.upstreamCount(), 3);
  assert.deepEqual(f.ghCalls, [storedAuth, storedAuth, storedAuth]);
  assert.deepEqual(f.authorizations, Array(3).fill(`Bearer ${cliToken}`));
  f.calls.forEach((call, i) => assertTargetQuery(call, i !== 1));
  assertNoMutation(f);
});

test('S3.2 PAT-W02: ambient credentials alone never enable capabilities or writes', async t => {
  const f = await fixture(t, { savedPat: false, ambientTokens: true });
  const before = await f.ipc('get_viewer_storage');
  const replies = [await f.ipc(capabilities, payload), await f.ipc(mutate, close)];
  assert.equal(f.upstreamCount(), 0);
  assertNoMutation(f);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
  for (const reply of replies) {
    assertError(reply, 200, errors.login);
    assert.equal(reply.cacheControl, 'no-store');
  }
  assert.deepEqual(f.ghCalls, [storedAuth, storedAuth]);
});

test('S2.1 PAT-W03: a saved PAT resolves repository and issue capabilities without stored gh', async t => {
  const f = await fixture(t, { ambientTokens: true });
  const before = await f.ipc('get_viewer_storage');
  f.responses.push(target({ issue: undefined }), target());
  const repository = await f.ipc(capabilities, { projectId: payload.projectId });
  const selected = await f.ipc(capabilities, payload);
  assertResult(repository, { ...none, canCreate: true });
  assertResult(selected, allowed);
  for (const reply of [repository, selected]) assert.equal(reply.cacheControl, 'no-store');
  assert.deepEqual(f.authorizations, Array(2).fill(`Bearer ${pat}`));
  assert.deepEqual(f.ghCalls, [storedAuth, storedAuth]);
  assertTargetQuery(f.calls[0]!, false);
  assertTargetQuery(f.calls[1]!);
  assertNoMutation(f);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('S1.2c rejects client authority overrides, unknown actions and malformed fields before GitHub', async t => {
  const f = await fixture(t, { storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  const cases = [
    ...Object.entries({ owner: 'other', repo: 'other', number: 0, token: 'synthetic-injected',
      issueId: 'other', repositoryId: 'other', url: 'https://example.invalid' }).map(([key, value]) =>
      [mutate, { ...close, [key]: value }] as const),
    [capabilities, { ...payload, token: 'synthetic-injected' }],
    [mutate, { ...close, operation: 'delete' }],
    [mutate, { ...close, number: 2 ** 31 }],
    [mutate, { ...close, number: 1.5 }],
    [mutate, { projectId: payload.projectId, operation: 'create', title: '  ', body: '' }],
    [mutate, { ...payload, operation: 'comment', body: ' ' }],
    [mutate, { ...payload, operation: 'edit', title: 'valid', body: 7 }],
  ] as const;
  const replies = [];
  for (const [command, input] of cases) replies.push(await f.ipc(command, input));
  assert.equal(f.upstreamCount(), 0);
  assert.equal(f.spawnCount(), 0);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
  for (const reply of replies) assertError(reply, 200, errors.invalid);
});

test('S1.2d unknown projects, non-GitHub origins and mismatched upstream resources cannot mutate', async t => {
  const f = await fixture(t, { storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  const localReplies = [];
  for (const projectId of ['unregistered', 'missing-origin', 'non-github']) {
    localReplies.push(await f.ipc(mutate, { ...close, projectId }));
  }
  assert.equal(f.upstreamCount(), 0);
  f.responses.push(target({ nameWithOwner: 'different-owner/different-repo' }), target({}, { number: number + 1 }),
    target({ issue: null }), target({}, { id: null }));
  const upstreamReplies = [];
  for (let i = 0; i < 4; i++) upstreamReplies.push(await f.ipc(mutate, close));
  assertNoMutation(f);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
  for (const reply of [...localReplies, ...upstreamReplies]) assertError(reply, 200, errors.target);
  assert.equal(f.upstreamCount(), 4);
  f.calls.forEach(call => assertTargetQuery(call));
});

for (const [scenario, storedGh] of [
  ['S1.2e permission denial gates every action with stored gh', true],
  ['S2.1 PAT-W04: existing permission checks deny disallowed PAT mutations', false],
] as const) {
  test(scenario, async t => {
    const f = await fixture(t, { storedGh, ambientTokens: true });
    const before = await f.ipc('get_viewer_storage');
    const cases = [
      [{ projectId: payload.projectId, operation: 'create', title: 'New', body: '' }, target({ hasIssuesEnabled: false, issue: undefined })],
      [{ projectId: payload.projectId, operation: 'create', title: 'New', body: '' }, target({ isArchived: true, issue: undefined })],
      [{ ...payload, operation: 'comment', body: 'Comment' }, target({}, { locked: true })],
      [{ ...payload, operation: 'edit', title: 'Edited', body: '' }, target({}, { viewerCanUpdate: false })],
      [close, target({}, { viewerCanClose: false })],
      [{ ...payload, operation: 'reopen' }, target({}, { state: 'CLOSED', viewerCanReopen: false })],
    ] as const;
    const replies = [];
    for (const [input, upstream] of cases) {
      f.responses.push(upstream);
      replies.push(await f.ipc(mutate, input));
    }
    assertNoMutation(f);
    assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
    for (const reply of replies) {
      assertError(reply, 200, errors.denied);
      assert.equal(reply.cacheControl, 'no-store');
    }
    assert.deepEqual(f.authorizations, Array(cases.length).fill(`Bearer ${storedGh ? cliToken : pat}`));
    assert.deepEqual(f.ghCalls, Array(cases.length).fill(storedAuth));
    assert.equal(f.upstreamCount(), cases.length);
    f.calls.forEach((call, i) => assertTargetQuery(call, i >= 2));
  });
}

test('S1.2f upstream mutation denial is sanitized and is never retried', async t => {
  const f = await fixture(t, { storedGh: true, ambientTokens: true });
  const before = await f.ipc('get_viewer_storage');
  const denied = { errors: [{ type: 'FORBIDDEN', message: `Synthetic diagnostic: ${cliToken} ${pat} ${repo}` }] };
  f.responses.push(target(), denied, target(), new Response(JSON.stringify(denied), { status: 403 }));
  const replies = [await f.ipc(mutate, close), await f.ipc(mutate, close)];
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
  for (const reply of replies) assertError(reply, 200, errors.denied);
  assert.equal(f.upstreamCount(), 4);
  assert.deepEqual(f.authorizations, Array(4).fill(`Bearer ${cliToken}`));
  for (const i of [0, 2]) {
    assertTargetQuery(f.calls[i]!);
    assertMutation(f.calls[i + 1]!, 'closeIssue', { issueId });
  }
});

test('S3.1 PAT-W05: stored gh target denial does not fall back to the saved PAT', async t => {
  const f = await fixture(t, { storedGh: true, ambientTokens: true });
  const before = await f.ipc('get_viewer_storage');
  f.responses.push(new Response(null, { status: 403 }), new Response(null, { status: 403 }));
  for (const [command, input] of [[capabilities, payload], [mutate, close]] as const) {
    const reply = await f.ipc(command, input);
    assertError(reply, 200, errors.target);
    assert.equal(reply.cacheControl, 'no-store');
  }
  assert.deepEqual(f.authorizations, Array(2).fill(`Bearer ${cliToken}`));
  assert.deepEqual(f.ghCalls, [storedAuth, storedAuth]);
  assertNoMutation(f);
  f.calls.forEach(call => assertTargetQuery(call));
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

function assertMutation({ query, variables }: GraphqlCall, field: string, input: object) {
  assert.match(query, /^\s*mutation\b/);
  const argument = query.match(new RegExp(`\\b${field}\\s*\\(\\s*input\\s*:\\s*\\$(\\w+)\\s*\\)`))?.[1];
  assert.ok(argument, `${field} input must be bound as a GraphQL variable`);
  assert.deepEqual(variables, { [argument]: input });
  assert.deepEqual(Array.from(query.matchAll(/\b(createIssue|addComment|updateIssue|closeIssue|reopenIssue|addLabelsToLabelable|removeLabelsFromLabelable)\s*\(/g),
    match => match[1]), [field]);
}

async function successfulMutation(t: TestContext, options: {
  request: object; field: string; input: object; lookup?: object; mutation: object; result: object; selected?: boolean;
}) {
  for (const [scenario, storedGh] of [
    ['stored gh remains authoritative', true],
    ['S2.1 PAT-W06: saved PAT fallback', false],
  ] as const) {
    await t.test(scenario, async t => {
      const f = await fixture(t, { storedGh, ambientTokens: true });
      const before = await f.ipc('get_viewer_storage');
      f.responses.push(options.lookup ?? target(), { data: { [options.field]: options.mutation } });
      const response = await f.ipc(mutate, options.request);
      assertResult(response, options.result);
      assert.equal(response.cacheControl, 'no-store');
      assert.equal(f.upstreamCount(), 2);
      assert.deepEqual(f.ghCalls, [storedAuth]);
      assert.deepEqual(f.authorizations, Array(2).fill(`Bearer ${storedGh ? cliToken : pat}`));
      assertTargetQuery(f.calls[0]!, options.selected);
      assertMutation(f.calls[1]!, options.field, options.input);
      assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
    });
  }
}

const issue = { id: issueId, number, url: issueUrl, state: 'OPEN', repository: { nameWithOwner: repo } };
const issueResult = { number, url: issueUrl };

test('S2.1a creates in the registered origin using the verified repository id', async t => {
  const title = 'New issue';
  const created = { ...issue, number: 2, url: `https://github.com/${repo}/issues/2` };
  await successfulMutation(t, {
    request: { projectId: payload.projectId, operation: 'create', title, body: markdown },
    lookup: target({ issue: undefined }), selected: false, field: 'createIssue',
    input: { repositoryId, title, body: markdown }, mutation: { issue: created },
    result: { operation: 'create', number: created.number, url: created.url },
  });
});

test('S2.1b comments only on the selected issue, preserving multiline Markdown', async t => {
  await successfulMutation(t, {
    request: { ...payload, operation: 'comment', body: markdown }, field: 'addComment',
    input: { subjectId: issueId, body: markdown }, mutation: { subject: issue },
    result: { operation: 'comment', ...issueResult },
  });
});

for (const [scenario, body] of [['S2.2a preserves Markdown', markdown], ['S2.2b clears the description', '']] as const) {
  test(`${scenario} when editing only the selected issue`, async t => {
    const title = 'Edited issue';
    await successfulMutation(t, {
      request: { ...payload, operation: 'edit', title, body }, field: 'updateIssue',
      input: { id: issueId, title, body }, mutation: { issue: { ...issue, title, body } },
      result: { operation: 'edit', ...issueResult },
    });
  });
}

test('S2.2c closes only the selected issue', async t => {
  await successfulMutation(t, {
    request: close, field: 'closeIssue', input: { issueId }, mutation: { issue: { ...issue, state: 'CLOSED' } },
    result: { operation: 'close', ...issueResult },
  });
});

test('S2.2d reopens only the selected issue', async t => {
  await successfulMutation(t, {
    request: { ...payload, operation: 'reopen' }, field: 'reopenIssue', input: { issueId },
    lookup: target({}, { state: 'CLOSED', viewerCanClose: false, viewerCanReopen: true }), mutation: { issue },
    result: { operation: 'reopen', ...issueResult },
  });
});

test('S1.3a existing list still prefers the PAT and preserves its response shape', async t => {
  const f = await fixture(t, { storedGh: true });
  const pageInfo = { hasNextPage: false, hasPreviousPage: false, startCursor: 'cursor', endCursor: 'cursor' };
  const row = { number, title: 'Fixture issue', url: issueUrl, state: 'open', author: 'fixture-author', labels: ['bug'] };
  f.responses.push({ data: { repository: { nameWithOwner: repo, issues: { pageInfo, nodes: [{
    ...row, body: markdown, state: 'OPEN', author: { login: row.author }, labels: { nodes: [{ name: 'bug' }] },
  }] } } } });
  assertResult(await f.ipc(listCommand, { projectId: payload.projectId, state: 'open', labels: [] }),
    { repo, issues: [row], pageInfo });
  assert.deepEqual(f.authorizations, [`Bearer ${pat}`]);
  assert.deepEqual(f.ghCalls, []);
  assert.doesNotMatch(f.calls[0]!.query, /\b(?:body|bodyText|bodyHTML)\b/);
});

test('S1.3b existing detail retains the PAT public path and the session-bound stored-gh private path', async t => {
  const f = await fixture(t, { storedGh: true, ambientTokens: true });
  f.responses.push({ data: { repository: { nameWithOwner: repo, visibility: 'PUBLIC', issue: { number, body: markdown } } } },
    hiddenIssue, { data: { repository: { nameWithOwner: repo, visibility: 'PRIVATE', issue: { number, body: markdown } } } });
  const publicResult = await f.ipc(detailCommand, payload);
  const privateWithoutSession = await f.ipc(detailCommand, payload, false);
  const privateResult = await f.ipc(detailCommand, payload);
  assertResult(publicResult, { number, body: markdown });
  assertError(privateWithoutSession, 401, errors.session);
  assertResult(privateResult, { number, body: markdown });
  for (const result of [publicResult, privateWithoutSession, privateResult]) {
    assert.ok(result.cacheControl?.split(',').map(value => value.trim()).includes('no-store'));
  }
  assert.deepEqual(f.authorizations, [`Bearer ${pat}`, `Bearer ${pat}`, `Bearer ${cliToken}`]);
  assert.deepEqual(f.ghCalls, [storedAuth]);
  assertNoMutation(f);
});

const bug = { id: 'label-bug', name: 'bug', color: 'd73a4a' };
const docs = { id: 'label-docs', name: 'documentation', color: '0075ca' };
const external = { id: 'label-external', name: 'external' };
const labelWrite = { ...payload, operation: 'labels' };
const labelConnection = (nodes: object[], endCursor: string | null = null) => ({
  nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor },
});

function labelTarget(assigned: object[], catalog = labelConnection([bug, docs, external]), viewerCanLabel = true) {
  return target({ visibility: 'PUBLIC', labels: catalog }, {
    viewerCanLabel, body: markdown, labels: labelConnection(assigned),
  });
}

test('Labels S1.1 opt-in detail pages the catalog and adds an unused repo label with the write identity', async t => {
  const f = await fixture(t, { storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  const firstPage = labelTarget([bug], labelConnection([bug], 'next-label-page'));
  const secondPage = labelTarget([bug], labelConnection([docs, { ...external, color: 'ffffff\n' }]));
  const complete = labelTarget([bug]);
  f.responses.push(firstPage, secondPage);
  const editorReply = await f.ipc(detailCommand, { ...payload, includeLabelCatalog: true });
  assertResult(editorReply, { number, body: markdown, labelEditor: { assigned: [bug], catalog: [bug, docs, external] } });
  assert.equal(editorReply.cacheControl, 'no-store');
  assert.equal(f.upstreamCount(), 2);
  for (const call of f.calls) {
    assert.match(call.query, /^\s*query\b/);
    assert.match(call.query, /\blabels\s*\(/);
    assert.match(call.query, /\bnodes\s*\{\s*id\s+name\s+color\b/);
    assert.deepEqual({ owner: call.variables.owner, name: call.variables.name }, { owner: 'fixture-owner', name: 'origin-repo' });
  }
  assert.match(f.calls[0]!.query, /\bviewerCanLabel\b/);
  assert.equal(f.calls[1]!.variables.after, 'next-label-page');

  f.responses.push(complete, { data: { addLabelsToLabelable: { labelable: { id: issueId } } } }, labelTarget([bug, docs]));
  const writeReply = await f.ipc(mutate, { ...labelWrite, addLabelIds: [docs.id], removeLabelIds: [] });
  assertResult(writeReply, { operation: 'labels', ...issueResult, labels: ['bug', 'documentation'],
    labelColors: { bug: bug.color, documentation: docs.color } });
  assert.equal(writeReply.cacheControl, 'no-store');
  assert.equal(f.upstreamCount(), 5);
  assertMutation(f.calls[3]!, 'addLabelsToLabelable', { labelableId: issueId, labelIds: [docs.id] });
  assert.match(f.calls[4]!.query, /^\s*query\b/);
  assert.deepEqual(f.authorizations, Array(5).fill(`Bearer ${cliToken}`));
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('Labels S1.2 removes all selected assignments without replacing concurrent labels or writing issue fields', async t => {
  const f = await fixture(t, { storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  // A different GitHub user added external after this editor's snapshot.
  f.responses.push(labelTarget([bug, docs, external]),
    { data: { removeLabelsFromLabelable: { labelable: { id: issueId } } } }, labelTarget([external]));
  const reply = await f.ipc(mutate, { ...labelWrite, addLabelIds: [], removeLabelIds: [bug.id, docs.id] });
  assertResult(reply, { operation: 'labels', ...issueResult, labels: ['external'] });
  assert.equal(reply.cacheControl, 'no-store');
  assert.equal(f.upstreamCount(), 3);
  assert.match(f.calls[0]!.query, /\bviewerCanLabel\b/);
  assertMutation(f.calls[1]!, 'removeLabelsFromLabelable', { labelableId: issueId, labelIds: [bug.id, docs.id] });
  assert.match(f.calls[2]!.query, /^\s*query\b/);
  assert.deepEqual(f.authorizations, Array(3).fill(`Bearer ${cliToken}`));
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('Labels S1.3 checks viewerCanLabel on the write identity and denies a direct label write without side effects', async t => {
  const f = await fixture(t, { storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  const noLabelPermission = labelTarget([bug], labelConnection([bug, docs]), false);
  f.responses.push(noLabelPermission, noLabelPermission);
  const caps = await f.ipc(capabilities, payload);
  const deniedWrite = await f.ipc(mutate, { ...labelWrite, addLabelIds: [docs.id], removeLabelIds: [] });
  assertNoMutation(f);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
  assertError(deniedWrite, 200, errors.denied);
  assertResult(caps, { ...allowed, canLabel: false });
  for (const reply of [caps, deniedWrite]) assert.equal(reply.cacheControl, 'no-store');
  assert.equal(f.upstreamCount(), 2);
  assert.deepEqual(f.authorizations, Array(2).fill(`Bearer ${cliToken}`));
  for (const call of f.calls) assert.match(call.query, /\bviewerCanLabel\b/);
});

test('Labels S1.1/S1.2 stops after a failed second delta without replaying either write', async t => {
  const f = await fixture(t, { storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  f.responses.push(labelTarget([bug]),
    { data: { addLabelsToLabelable: { labelable: { id: issueId } } } },
    { errors: [{ message: 'Synthetic failure after add' }] });
  const reply = await f.ipc(mutate, { ...labelWrite, addLabelIds: [docs.id], removeLabelIds: [bug.id] });
  assertError(reply, 200, errors.denied);
  assert.equal(reply.cacheControl, 'no-store');
  assert.equal(f.upstreamCount(), 3);
  assertMutation(f.calls[1]!, 'addLabelsToLabelable', { labelableId: issueId, labelIds: [docs.id] });
  assertMutation(f.calls[2]!, 'removeLabelsFromLabelable', { labelableId: issueId, labelIds: [bug.id] });
  assert.deepEqual(f.authorizations, Array(3).fill(`Bearer ${cliToken}`));
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);
});

test('Labels S1.3 enforces the write origin for catalog reads and rechecks the session between deltas', async t => {
  const f = await fixture(t, { storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  const catalogRequest = { ...payload, includeLabelCatalog: true };
  const crossOrigin = 'https://cross-origin.invalid';
  assertError(await f.ipc(detailCommand, catalogRequest, true, crossOrigin), 403, errors.origin);
  assertError(await f.ipc(mutate, { ...labelWrite, addLabelIds: [docs.id], removeLabelIds: [bug.id] }, true, null), 403, errors.origin);
  assert.equal(f.upstreamCount(), 0);
  assert.equal(f.spawnCount(), 0);
  assert.deepEqual((await f.ipc('get_viewer_storage')).body, before.body);

  f.responses.push(labelTarget([bug]), async () => {
    const logout = await f.logout();
    assert.equal(logout.status, 200);
    assert.deepEqual(logout.body, { ok: true });
    return Response.json({ data: { addLabelsToLabelable: { labelable: { id: issueId } } } });
  });
  const reply = await f.ipc(mutate, { ...labelWrite, addLabelIds: [docs.id], removeLabelIds: [bug.id] });
  assertError(reply, 401, errors.session);
  assert.equal(reply.cacheControl, 'no-store');
  assert.equal(f.upstreamCount(), 2);
  assertMutation(f.calls[1]!, 'addLabelsToLabelable', { labelableId: issueId, labelIds: [docs.id] });
  assertError(await f.ipc('get_viewer_storage'), 401, errors.session);
});
