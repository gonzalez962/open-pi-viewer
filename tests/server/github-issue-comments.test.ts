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

const commentsCommand = 'list_project_github_issue_comments';
const detailCommand = 'get_project_github_issue_detail';
const listCommand = 'list_project_github_issues';
const pat = 'synthetic-issue-comments-pat';
const loginKey = 'synthetic-issue-comments-viewer-key';
const cliToken = 'synthetic-issue-comments-stored-gh-token';
const githubTokenOverrides = ['GH_TOKEN', 'github_token', 'GH_ENTERPRISE_TOKEN', 'GitHub_Enterprise_Token'];
const repo = 'fixture-owner/origin-repo';
const number = 1;
const payload = { projectId: 'project', number };
const pageSize = 10;
const bodyLimit = 256 * 1024;
const commentsResponseLimit = 16 * 1024 * 1024;
const cursorLimit = 4096;
const invalidRequest = 'Invalid GitHub issue comments request';
const readError = 'Could not read this GitHub issue';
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
  const overrideNames = githubTokenOverrides.map(key => key.toUpperCase());
  const envKeys = new Set([...githubTokenOverrides, ...Object.keys(process.env).filter(key =>
    overrideNames.includes(key.toUpperCase()))]);
  for (const key of envKeys) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  for (const key of envKeys) delete process.env[key];
  if (ambientTokens) {
    for (const key of githubTokenOverrides) process.env[key] = `synthetic-ambient-${key}`;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-github-issue-comments-'));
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

  const origins = new Map<string, string>();
  const projects = [
    [payload.projectId, `https://github.com/${repo}.git`],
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
      if (options.env?.GH_TOKEN === 'synthetic-ambient-GH_TOKEN') stdout = `${options.env.GH_TOKEN}\n`;
      else if (storedGh) stdout = `${cliToken}\n`;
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
        stdout = `${origins.get(options.cwd)}\0`;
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
    assert.ok((savedPat && authorization === `Bearer ${pat}`) || (storedGh && authorization === `Bearer ${cliToken}`) ||
      (ambientTokens && authorization === 'Bearer synthetic-ambient-GH_TOKEN'));
    assert.equal(request.redirect, 'error');
    calls.push(await request.json() as GraphqlCall);
    const response = responses.shift();
    assert.ok(response, 'unexpected GitHub request');
    return typeof response === 'function' ? response() : Response.json(response);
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
  async function login() {
    const login = await post('/api/auth/login', { key: loginKey });
    assert.equal(login.status, 200);
    assert.deepEqual(login.body, { ok: true });
    assert.ok(login.cookie);
    return login.cookie;
  }
  const cookie = authEnabled ? await login() : undefined;
  const ipc = (cmd: string, input?: unknown, origin?: string | null, session: string | null = cookie ?? null) =>
    post('/api/ipc', { cmd, args: { payload: input } }, session ?? undefined, origin);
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
    ipc, calls, responses, ghCalls, authorizations, base, login,
    logout: () => post('/api/auth/logout', {}, cookie),
    upstreamCount: () => upstream.mock.callCount(),
    spawnCount: () => spawn.mock.callCount(),
  };
}

type Comment = { id: string; author: string | null; body: string; createdAt: string };
type PageInfo = { hasPreviousPage: boolean; startCursor: string | null };

function comment(day: number, body = 'Synthetic **comment**', author: string | null = 'fixture-author'): Comment {
  return { id: 'IC_fixture_' + day, author, body, createdAt: '2026-01-' + String(day).padStart(2, '0') + 'T00:00:00Z' };
}

function githubPage(comments: Comment[], pageInfo: PageInfo, visibility = 'PUBLIC', nameWithOwner = repo, issueNumber = number) {
  return { data: { repository: { nameWithOwner, visibility, issue: { number: issueNumber, comments: {
    nodes: comments.map(({ author, ...node }) => ({ ...node, author: author === null ? null : { login: author } })),
    pageInfo,
  } } } } };
}

const lastPage = { hasPreviousPage: false, startCursor: 'opaque-start' };
const privateComments = [comment(1, 'Synthetic private comment')];
const unauthorized = { error: 'Unauthorized: Web login session required' };
const storedGhLookup = { args: ['auth', 'token', '--hostname', 'github.com'], overrides: [] };

function assertResponse(response: IpcResponse, body: unknown, status = 200) {
  assert.equal(response.status, status);
  assert.deepEqual(response.body, body);
  assert.ok(response.cacheControl?.split(',').some(value => value.trim().toLowerCase() === 'no-store'));
}

function assertCommentsQuery({ query, variables }: GraphqlCall, before: string | null) {
  const repository = query.match(/\brepository\s*\(([^)]*)\)\s*\{/);
  const issue = query.match(/\bissue\s*\(([^)]*)\)\s*\{/);
  const connection = query.match(/\bcomments\s*\(([^)]*)\)\s*\{/);
  assert.ok(repository && issue && connection, 'query a single repository issue comment connection');
  for (const [args, key, value] of [
    [repository[1], 'owner', 'fixture-owner'], [repository[1], 'name', 'origin-repo'], [issue[1], 'number', number],
    [connection[1], 'last', pageSize], [connection[1], 'before', before],
  ] as const) {
    const variable = args.match(new RegExp('\\b' + key + '\\s*:\\s*\\$(\\w+)'))?.[1];
    assert.ok(variable, key + ' must be bound as a GraphQL variable');
    assert.equal(variables[variable] ?? null, value);
  }
  assert.match(query, /\bnameWithOwner\b/);
  assert.match(query, /\bvisibility\b/);
  assert.match(query, /\bpageInfo\s*\{[^}]*\bhasPreviousPage\b[^}]*\}/);
  assert.match(query, /\bpageInfo\s*\{[^}]*\bstartCursor\b[^}]*\}/);
  assert.match(query, /\bauthor\s*\{\s*login\s*\}/);
  for (const field of ['id', 'body', 'createdAt']) assert.match(query, new RegExp('\\b' + field + '\\b'));
  assert.doesNotMatch(connection[1], /\b(?:first|after|orderBy)\s*:/);
  assert.doesNotMatch(query, /\b(?:issues|search|pullRequests|mutation)\b/);
}

test('S1.1 C01: latest and older public pages use one fixed backwards query and return comments chronologically', async t => {
  const f = await fixture(t, { storedGh: true });
  const latest = Array.from({ length: pageSize }, (_, index) => comment(index + 3));
  const older = [comment(1), comment(2, 'No author available', null)];
  const olderCursor = 'opaque+cursor/==';
  const latestPage = { hasPreviousPage: true, startCursor: olderCursor };
  f.responses.push(githubPage(latest, latestPage, 'PUBLIC', 'Fixture-Owner/Origin-Repo'), githubPage(older, lastPage));
  assertResponse(await f.ipc(commentsCommand, payload), { result: { number, comments: latest, pageInfo: latestPage } });
  assertResponse(await f.ipc(commentsCommand, { ...payload, before: olderCursor }),
    { result: { number, comments: older, pageInfo: lastPage } });
  assert.equal(f.upstreamCount(), 2);
  assertCommentsQuery(f.calls[0], null);
  assertCommentsQuery(f.calls[1], olderCursor);
  assert.equal(f.calls[0].query, f.calls[1].query);
  assert.deepEqual(f.authorizations, ['Bearer ' + pat, 'Bearer ' + pat]);
  assert.deepEqual(f.ghCalls, []);
});

test('S1.1 C02: ambient gh may read an empty PUBLIC page when no PAT is saved', async t => {
  const f = await fixture(t, { savedPat: false, ambientTokens: true });
  const before = 'c'.repeat(cursorLimit);
  const pageInfo = { hasPreviousPage: false, startCursor: null };
  f.responses.push(githubPage([], pageInfo));
  assertResponse(await f.ipc(commentsCommand, { ...payload, before }), { result: { number, comments: [], pageInfo } });
  assert.equal(f.upstreamCount(), 1);
  assertCommentsQuery(f.calls[0], before);
  assert.deepEqual(f.authorizations, ['Bearer synthetic-ambient-GH_TOKEN']);
  assert.deepEqual(f.ghCalls, [{ ...storedGhLookup, overrides: githubTokenOverrides }]);
});

test('S1.1 C03: invalid requests and unresolved project targets leave storage untouched and never query GitHub', async t => {
  const f = await fixture(t, { savedPat: false });
  const before = await f.ipc('get_viewer_storage');
  const invalid = [undefined, [], { number }, { projectId: payload.projectId }, { ...payload, projectId: '' },
    ...[0, -1, 1.5, '1', null, 2 ** 31].map(value => ({ ...payload, number: value })),
    ...['', ' ', 'invalid\ncursor', null, 1, 'c'.repeat(cursorLimit + 1)].map(value => ({ ...payload, before: value })),
    ...[{ repo: 'other/repo' }, { path: 'another-project' }, { token: 'synthetic-client-token' },
      { last: pageSize + 1 }, { canComment: true }].map(extra => ({ ...payload, ...extra }))];
  for (const input of invalid) {
    assertResponse(await f.ipc(commentsCommand, input), { error: invalidRequest });
    assert.equal(f.spawnCount(), 0);
    assert.equal(f.upstreamCount(), 0);
  }
  assertResponse(await f.ipc(commentsCommand, { ...payload, projectId: 'not-registered' }),
    { error: 'Select a registered Git project before reading GitHub issues' });
  assert.equal(f.spawnCount(), 0);
  assertResponse(await f.ipc(commentsCommand, { ...payload, projectId: 'non-github' }),
    { error: 'Set origin to a github.com repository in the project Git configuration' });
  assert.equal(f.spawnCount(), 2);
  assert.deepEqual(f.ghCalls, []);
  assert.equal(f.upstreamCount(), 0);
  assert.deepEqual(await f.ipc('get_viewer_storage'), before);
});

test('S1.1 C04: ten write-sized bodies fit even with six-byte JSON escapes; larger pages are rejected', async t => {
  const f = await fixture(t, { storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  const boundary = 'é'.repeat(bodyLimit / 2);
  const accepted = [comment(1, boundary)];
  f.responses.push(githubPage(accepted, lastPage));
  const utf8Page = await f.ipc(commentsCommand, payload);
  assert.equal((utf8Page.body as { error?: string }).error, undefined, 'accept the 256 KiB UTF-8 body');
  assertResponse(utf8Page, { result: { number, comments: accepted, pageInfo: lastPage } });

  const fullPage = Array.from({ length: pageSize }, (_, index) => comment(index + 1, 'x' + '\t'.repeat(bodyLimit - 1)));
  const escapedPage = JSON.stringify(githubPage(fullPage, lastPage)).replace(/\\t/g, '\\u0009');
  assert.ok(Buffer.byteLength(escapedPage) > 15 * 1024 * 1024, 'exercise six-byte JSON escapes for valid input');
  const atCap = escapedPage.padEnd(commentsResponseLimit);
  f.responses.push(async () => new Response(atCap));
  const escapedResult = await f.ipc(commentsCommand, payload);
  assert.equal((escapedResult.body as { error?: string }).error, undefined, 'accept the full escaped page at the transport cap');
  assertResponse(escapedResult, { result: { number, comments: fullPage, pageInfo: lastPage } });

  const invalid = [githubPage(Array.from({ length: pageSize + 1 }, (_, index) => comment(index + 1)), lastPage),
    githubPage([comment(1, boundary + '!')], lastPage), async () => new Response(atCap + ' ')];
  for (const response of invalid) {
    f.responses.push(response);
    assertResponse(await f.ipc(commentsCommand, payload), { error: readError });
  }
  const oversizedDetail = JSON.stringify({ data: { repository: { nameWithOwner: repo, visibility: 'PUBLIC',
    issue: { number, body: markdown },
  } } }).padEnd(2 * 1024 * 1024 + 1);
  assert.equal(f.upstreamCount(), 5);
  assert.deepEqual(f.ghCalls, [], 'oversized comment pages do not trigger a credential fallback');
  // Detail still retries with stored gh, but neither attempt may exceed its 2 MiB default.
  f.responses.push(async () => new Response(oversizedDetail), async () => new Response(oversizedDetail));
  assertResponse(await f.ipc(detailCommand, payload), { error: readError });
  assert.equal(f.upstreamCount(), 7);
  assert.deepEqual(f.ghCalls, [storedGhLookup]);
  assert.deepEqual(await f.ipc('get_viewer_storage'), before);
});

test('S1.1 C05: matched PRIVATE pages require a stored-only gh grant and are not cacheable', async t => {
  const f = await fixture(t, { storedGh: true, ambientTokens: true });
  const before = await f.ipc('get_viewer_storage');
  f.responses.push(githubPage([comment(1, 'Synthetic PAT comment')], lastPage, 'PRIVATE'),
    githubPage(privateComments, lastPage, 'PRIVATE'));
  assertResponse(await f.ipc(commentsCommand, payload), { result: { number, comments: privateComments, pageInfo: lastPage } });
  assert.deepEqual(f.authorizations, ['Bearer ' + pat, 'Bearer ' + cliToken]);
  assert.deepEqual(f.ghCalls, [storedGhLookup]);
  f.calls.forEach(call => assertCommentsQuery(call, null));
  assert.deepEqual(await f.ipc('get_viewer_storage'), before);
});

test('S1.2 PAT-C01 (C06a): a saved PAT can read a private page without stored gh', async t => {
  const f = await fixture(t, { ambientTokens: true });
  const before = await f.ipc('get_viewer_storage');
  const cursor = 'older-page';
  f.responses.push(githubPage(privateComments, lastPage, 'PRIVATE'));
  assertResponse(await f.ipc(commentsCommand, { ...payload, before: cursor }),
    { result: { number, comments: privateComments, pageInfo: lastPage } });
  assert.deepEqual(f.authorizations, ['Bearer ' + pat]);
  assert.deepEqual(f.ghCalls, [storedGhLookup]);
  f.calls.forEach(call => assertCommentsQuery(call, cursor));
  assert.deepEqual(await f.ipc('get_viewer_storage'), before);
});

test('S1.2 PAT-C04: a denied saved PAT with no stored gh preserves the comments auth error', async t => {
  const f = await fixture(t);
  const before = await f.ipc('get_viewer_storage');
  f.responses.push(new Response(JSON.stringify(privateComments), { status: 403 }));
  assertResponse(await f.ipc(commentsCommand, payload),
    { error: 'Save a GitHub token or sign in with gh auth login --hostname github.com' });
  assert.equal(f.upstreamCount(), 1);
  assert.deepEqual(f.authorizations, ['Bearer ' + pat]);
  assert.deepEqual(f.ghCalls, [storedGhLookup]);
  assertCommentsQuery(f.calls[0]!, null);
  assert.deepEqual(await f.ipc('get_viewer_storage'), before);
});

test('S3.2 PAT-C02 (C06b): ambient credentials alone cannot read a private page', async t => {
  const f = await fixture(t, { savedPat: false, ambientTokens: true });
  const before = await f.ipc('get_viewer_storage');
  f.responses.push(githubPage(privateComments, lastPage, 'PRIVATE'));
  assertResponse(await f.ipc(commentsCommand, payload),
    { error: 'Save a GitHub token or sign in with gh auth login --hostname github.com' });
  assert.deepEqual(f.authorizations, ['Bearer synthetic-ambient-GH_TOKEN']);
  assert.deepEqual(f.ghCalls, [{ ...storedGhLookup, overrides: githubTokenOverrides }, storedGhLookup]);
  assertCommentsQuery(f.calls[0]!, null);
  assert.deepEqual(await f.ipc('get_viewer_storage'), before);
});

test('S3.1 PAT-C03: a stored gh denial never retries a private comment page with the saved PAT', async t => {
  const f = await fixture(t, { storedGh: true, ambientTokens: true });
  const before = await f.ipc('get_viewer_storage');
  f.responses.push(githubPage(privateComments, lastPage, 'PRIVATE'), new Response(null, { status: 403 }));
  assertResponse(await f.ipc(commentsCommand, payload), { error: readError });
  assert.deepEqual(f.authorizations, ['Bearer ' + pat, 'Bearer ' + cliToken]);
  assert.deepEqual(f.ghCalls, [storedGhLookup]);
  f.calls.forEach(call => assertCommentsQuery(call, null));
  assert.deepEqual(await f.ipc('get_viewer_storage'), before);
});

test('S1.1 C07: same-origin external HTTPS perimeter allows stored gh, but missing, foreign or wrong-scheme origins do not', async t => {
  const f = await fixture(t, { authEnabled: false, secureCookie: true, storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  for (const origin of [null, 'https://cross-origin.invalid', f.base]) {
    f.responses.push(githubPage(privateComments, lastPage, 'PRIVATE'));
    assertResponse(await f.ipc(commentsCommand, payload, origin), { error: readError });
    assert.deepEqual(f.ghCalls, []);
  }
  f.responses.push(githubPage(privateComments, lastPage, 'PRIVATE'), githubPage(privateComments, lastPage, 'PRIVATE'));
  assertResponse(await f.ipc(commentsCommand, payload), { result: { number, comments: privateComments, pageInfo: lastPage } });
  assert.deepEqual(f.authorizations, [...Array(4).fill('Bearer ' + pat), 'Bearer ' + cliToken]);
  assert.deepEqual(f.ghCalls, [storedGhLookup]);
  assert.deepEqual(await f.ipc('get_viewer_storage'), before);
});

test('S1.1 C08: a wrong repository or issue number never discloses a page, even with stored gh', async t => {
  const f = await fixture(t, { savedPat: false, storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  for (const visibility of ['PUBLIC', 'PRIVATE']) {
    f.responses.push(githubPage(privateComments, lastPage, visibility, 'other/repo'),
      githubPage(privateComments, lastPage, visibility, repo, number + 1));
    assertResponse(await f.ipc(commentsCommand, payload), { error: readError });
    assertResponse(await f.ipc(commentsCommand, payload), { error: readError });
  }
  assert.deepEqual(f.authorizations, Array(4).fill('Bearer ' + cliToken));
  assert.deepEqual(f.ghCalls, Array(4).fill(storedGhLookup));
  assert.deepEqual(await f.ipc('get_viewer_storage'), before);
});

test('S1.1 C09: logout blocks a deferred private reply even after a new Viewer login', async t => {
  const f = await fixture(t, { savedPat: false, storedGh: true });
  const before = await f.ipc('get_viewer_storage');
  let start!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  f.responses.push(async () => {
    start();
    await held;
    return Response.json(githubPage(privateComments, lastPage, 'PRIVATE'));
  });
  const pending = f.ipc(commentsCommand, payload);
  try {
    await Promise.race([started, pending.then(res => assert.fail('Comments ended before upstream: ' + JSON.stringify(res.body)))]);
    const logout = await f.logout();
    assert.equal(logout.status, 200);
    assert.deepEqual(logout.body, { ok: true });
    const newSession = await f.login();
    assertResponse(await f.ipc(commentsCommand, payload), unauthorized, 401);
    assert.deepEqual(await f.ipc('get_viewer_storage', undefined, undefined, newSession), before);
    assert.equal(f.spawnCount(), 3, 'the invalidated cookie must not start another origin or credential lookup');
  } finally {
    release();
    await pending;
  }
  assertResponse(await pending, { error: readError });
  assert.deepEqual(f.authorizations, ['Bearer ' + cliToken]);
  assert.deepEqual(f.ghCalls, [storedGhLookup]);
});

test('S1.2 C10: existing description and issue list keep exact responses and do not query comment bodies', async t => {
  const f = await fixture(t, { storedGh: true });
  f.responses.push({ data: { repository: { nameWithOwner: repo, visibility: 'PRIVATE', issue: { number, body: markdown } } } },
    { data: { repository: { nameWithOwner: repo, visibility: 'PRIVATE', issue: { number, body: markdown } } } });
  assertResponse(await f.ipc(detailCommand, payload), { result: { number, body: markdown } });
  assertResponse(await f.ipc(detailCommand, payload, undefined, null), unauthorized, 401);
  assert.deepEqual(f.authorizations, ['Bearer ' + pat, 'Bearer ' + cliToken]);
  for (const { query } of f.calls) assert.doesNotMatch(query, /\bcomments\b/);

  const pageInfo = { hasNextPage: false, hasPreviousPage: false, startCursor: 'list-start', endCursor: 'list-end' };
  const title = 'Fixture issue';
  const url = 'https://github.com/' + repo + '/issues/' + number;
  f.responses.push({ data: { repository: { nameWithOwner: repo, issues: { pageInfo, nodes: [{
    number, title, state: 'OPEN', url, author: { login: 'fixture-author' }, labels: { nodes: [{ name: 'bug' }] },
    comments: { totalCount: 3 },
  }] } } } });
  const result = await f.ipc(listCommand, { projectId: payload.projectId, state: 'open', labels: [] });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { result: { repo, issues: [
    { number, title, state: 'open', url, author: 'fixture-author', labels: ['bug'], commentCount: 3 },
  ], pageInfo } });
  assert.equal(f.upstreamCount(), 3);
  assert.match(f.calls[2].query, /\bcomments\s*\{\s*totalCount\s*\}/);
  assert.doesNotMatch(f.calls[2].query, /\b(?:body|bodyText|bodyHTML)\b/);
});
