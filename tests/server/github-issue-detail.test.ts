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

async function fixture(t: TestContext) {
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
  // The origin resolver sees local Git results, but nothing can launch git or gh.
  const spawn = t.mock.method(childProcess, 'spawn', (file: string, args: string[], options: childProcess.SpawnOptions) => {
    assert.equal(file, 'git', 'no credential lookup subprocess or other executable');
    assert.ok(typeof options.cwd === 'string' && origins.has(options.cwd));
    let stdout = '';
    let exitCode = 0;
    if (args[0] === 'rev-parse') {
      assert.deepEqual(args, ['rev-parse', '--show-prefix']);
      stdout = '\n';
    } else {
      assert.deepEqual(args, ['config', '--local', '--null', '--get-all', 'remote.origin.url']);
      const origin = origins.get(options.cwd);
      if (origin === undefined) exitCode = 1;
      else stdout = `${origin}\0`;
    }
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from(stdout));
      child.emit('close', exitCode, null);
    });
    return child;
  });

  const calls: GraphqlCall[] = [];
  const responses: object[] = [];
  const upstream = t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    assert.equal(request.url, 'https://api.github.com/graphql');
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.get('authorization'), `Bearer ${pat}`);
    assert.equal(request.redirect, 'error');
    calls.push(await request.json() as GraphqlCall);
    const response = responses.shift();
    assert.ok(response, 'unexpected GitHub request');
    return Response.json(response);
  });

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
  const post = (route: string, input: unknown, cookie?: string) => new Promise<IpcResponse>((resolve, reject) => {
    const req = http.request(base + route, {
      method: 'POST', headers: { origin: base, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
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
  const login = await post('/api/auth/login', { key: loginKey });
  assert.equal(login.status, 200);
  assert.deepEqual(login.body, { ok: true });
  assert.ok(login.cookie);
  const ipc = (cmd: string, input?: unknown) => post('/api/ipc', { cmd, args: { payload: input } }, login.cookie);
  const registry = { activeProjectId: payload.projectId, projects };
  const saved = await ipc('update_viewer_storage_key', { key: 'projects', value: registry });
  assert.equal(saved.status, 200);
  assert.deepEqual((saved.body as { result?: { projects?: unknown } }).result?.projects, registry);
  const credential = await ipc('save_github_credential', { token: pat });
  assert.equal(credential.status, 200);
  assert.deepEqual(credential.body, { result: { configured: true } });

  return {
    ipc, calls, responses,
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
  for (const value of [pat, loginKey, ...redact]) assert.ok(!error.includes(value), 'IPC error must be redacted');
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

test('S2.1 denies PRIVATE, INTERNAL, unknown, null and absent visibility with one fixed redacted error', async t => {
  const f = await fixture(t);
  const before = await f.ipc('get_viewer_storage');
  const errors: string[] = [];
  for (const visibility of ['PRIVATE', 'INTERNAL', 'UNKNOWN', null, undefined]) {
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
