import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { CloneGithubRepositoryArgs } from '@server/bridge/github';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installWebApi, type Middleware } from '@server/web-api';

async function withAvailabilityServer(run: (request: (sourcePath: string, extra?: Record<string, string>) => Promise<Response>, cookie: string) => Promise<void>) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-availability-api-'));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  fs.writeFileSync(path.join(home, 'available.bin'), 'private file content');
  fs.mkdirSync(path.join(home, 'directory'));
  const layers: { route?: string; handler: Middleware }[] = [];
  const app = { use(route: string | Middleware, handler?: Middleware) { layers.push(typeof route === 'string' ? { route, handler: handler! } : { handler: route }); } };
  const server = http.createServer((req, res) => {
    let i = 0;
    const next = () => { const layer = layers[i++]; if (!layer) { res.writeHead(404); res.end(); return; } if (layer.route && req.url !== layer.route) return next(); void layer.handler(req, res, next); };
    next();
  });
  installWebApi(app, server, { enabled: true, key: 'fixture-key' }, { enabled: false } as any);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const headers = { origin: base, 'content-type': 'application/json' };
    const request = (sourcePath: string, extra: Record<string, string> = {}) => fetch(`${base}/api/download/availability`, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify({ sourcePath }) });
    const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers, body: JSON.stringify({ key: 'fixture-key' }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    await run(request, cookie);
    assert.equal(fs.readFileSync(path.join(home, 'available.bin'), 'utf8'), 'private file content');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('S1.1 availability returns JSON without file content', () => withAvailabilityServer(async (request, cookie) => {
  const response = await request('available.bin', { cookie });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { available: true });
}));

test('S1.2 availability rejects missing files and directories', () => withAvailabilityServer(async (request, cookie) => {
  for (const sourcePath of ['missing.bin', 'directory']) {
    const response = await request(sourcePath, { cookie });
    assert.equal(response.status, 400, sourcePath);
  }
}));

test('S1.3 availability rejects unauthenticated, cross-origin and outside-root requests', () => withAvailabilityServer(async (request, cookie) => {
  assert.equal((await request('available.bin')).status, 401);
  assert.equal((await request('available.bin', { cookie, origin: 'http://evil.invalid' })).status, 403);
  assert.equal((await request('../outside.bin', { cookie })).status, 400);
}));

test('download HTTP S3 confines project and manual variants and preserves rejected sources', async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-download-http-boundary-'));
  const home = path.join(fixture, 'home');
  const project = path.join(fixture, 'project');
  const sibling = path.join(fixture, 'project-other');
  const external = path.join(fixture, 'external');
  fs.mkdirSync(home); fs.mkdirSync(project); fs.mkdirSync(sibling); fs.mkdirSync(external);
  const bytes = Buffer.from([0, 255, 23]);
  const file = path.join(project, 'data.bin');
  const siblingFile = path.join(sibling, 'data.bin');
  fs.writeFileSync(file, bytes); fs.writeFileSync(siblingFile, bytes); fs.writeFileSync(path.join(external, 'data.bin'), bytes);
  fs.symlinkSync(external, path.join(project, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.symlinkSync(sibling, path.join(project, 'prefix'), process.platform === 'win32' ? 'junction' : 'dir');
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  const layers: { route?: string; handler: Middleware }[] = [];
  const app = { use(route: string | Middleware, handler?: Middleware) { layers.push(typeof route === 'string' ? { route, handler: handler! } : { handler: route }); } };
  const server = http.createServer((req, res) => {
    let i = 0;
    const next = () => { const layer = layers[i++]; if (!layer) { res.writeHead(404); res.end(); return; } if (layer.route && req.url !== layer.route) return next(); void layer.handler(req, res, next); };
    next();
  });
  installWebApi(app, server, { enabled: true, key: 'fixture-key' }, { enabled: false } as any);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const headers = { origin: base, 'content-type': 'application/json' };
    const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers, body: JSON.stringify({ key: 'fixture-key' }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const request = (payload: unknown) => fetch(`${base}/api/download`, { method: 'POST', headers: { ...headers, cookie }, body: JSON.stringify(payload) });
    const success = await request({ workingDirectory: project, relativePath: 'data.bin' });
    assert.equal(success.status, 200);
    assert.equal(success.headers.get('content-disposition'), "attachment; filename*=UTF-8''data.bin");
    assert.deepEqual(Buffer.from(await success.arrayBuffer()), bytes);
    for (const [payload, error] of [
      [{ sourcePath: file }, 'Access denied: outside download root'],
      [{ workingDirectory: project, relativePath: '../project-other/data.bin' }, 'Invalid download payload'],
      [{ workingDirectory: project, relativePath: siblingFile }, 'Invalid download payload'],
      [{ workingDirectory: project, relativePath: 'escape/data.bin' }, 'Access denied: outside download root'],
      [{ workingDirectory: project, relativePath: 'prefix/data.bin' }, 'Access denied: outside download root'],
      [{ workingDirectory: project, relativePath: 'data.bin', sourcePath: null }, 'Invalid download payload'],
      [{ sourcePath: file, relativePath: null }, 'Invalid download payload'],
      [{ workingDirectory: project, relativePath: null }, 'Invalid download payload'],
    ] as const) {
      const response = await request(payload);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error });
      assert.deepEqual(fs.readFileSync(file), bytes);
      assert.deepEqual(fs.readFileSync(siblingFile), bytes);
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('home download web middleware enforces auth and origin and streams large exact bytes', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-download-api-'));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  const bytes = Buffer.alloc(25 * 1024 * 1024 + 1, 0xa5); bytes[bytes.length - 1] = 42;
  fs.writeFileSync(path.join(home, 'large.bin'), bytes);
  const layers: { route?: string; handler: Middleware }[] = [];
  const app = { use(route: string | Middleware, handler?: Middleware) { layers.push(typeof route === 'string' ? { route, handler: handler! } : { handler: route }); } };
  const server = http.createServer((req, res) => {
    let i = 0;
    const next = () => { const layer = layers[i++]; if (!layer) { res.writeHead(404); res.end(); return; } if (layer.route && req.url !== layer.route) return next(); void layer.handler(req, res, next); };
    next();
  });
  installWebApi(app, server, { enabled: true, key: 'fixture-key' }, { enabled: false } as any);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const headers = { origin: base, 'content-type': 'application/json' };
    const request = (extra: Record<string, string> = {}) => fetch(`${base}/api/download`, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify({ sourcePath: 'large.bin' }) });
    assert.equal((await request()).status, 401);
    const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers, body: JSON.stringify({ key: 'fixture-key' }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    assert.equal((await request({ cookie, origin: 'http://evil.invalid' })).status, 403);
    const response = await request({ cookie });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-disposition')!, /large.bin/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    const outside = await fetch(`${base}/api/download`, { method: 'POST', headers: { ...headers, cookie }, body: JSON.stringify({ sourcePath: '../outside.bin' }) });
    assert.equal(outside.status, 400);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// Run the real Viewer authentication and IPC middleware with in-process requests.
function cloneJobWebApi(enabled = true) {
  const key = 'fixture-viewer-key';
  const layers: { route?: string; handler: Middleware }[] = [];
  const app = { use(route: string | Middleware, handler?: Middleware) {
    layers.push(typeof route === 'string' ? { route, handler: handler! } : { handler: route });
  } };
  const server = new EventEmitter();
  const running = new Map<string, { signal: AbortSignal; finish: () => void }>();
  const options = {
    backgroundGithubClone(args: CloneGithubRepositoryArgs, { signal }: { signal: AbortSignal }) {
      return new Promise<{ path: string }>((resolve) => {
        running.set(args.repository, { signal, finish: () => resolve({ path: path.join(args.parentPath, args.repository) }) });
      });
    },
  };
  installWebApi(app, server, { enabled, key: enabled ? key : undefined, secureCookie: false }, { available: false }, options);

  function post(url: string, body: unknown, cookie?: string, origin = 'http://viewer.test') {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      url, method: 'POST', socket: { remoteAddress: '127.0.0.1' },
      headers: { host: 'viewer.test', origin, 'content-type': 'application/json', cookie },
    });
    return new Promise<{ status: number; body: any; cookie?: string }>((resolve, reject) => {
      const headers = new Map<string, string>();
      const res = Object.assign(new EventEmitter(), {
        statusCode: 200,
        writableEnded: false,
        setHeader(name: string, value: string) { headers.set(name.toLowerCase(), value); },
        end(data: string) {
          res.writableEnded = true;
          try { resolve({ status: res.statusCode, body: JSON.parse(data), cookie: headers.get('set-cookie')?.split(';')[0] }); }
          catch (error) { reject(error); }
        },
      });
      const handlers = layers.filter(layer => !layer.route || layer.route === url).map(layer => layer.handler);
      const next = (error?: unknown) => {
        if (error) { reject(error); return; }
        const handler = handlers.shift();
        if (!handler) { reject(new Error(`No handler for ${url}`)); return; }
        Promise.resolve(handler(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse, next)).catch(reject);
      };
      next();
    });
  }
  return {
    running,
    close() { for (const job of running.values()) job.finish(); server.emit('close'); },
    async login() {
      const response = await post('/api/auth/login', { key });
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, { ok: true });
      assert.ok(response.cookie);
      return response.cookie;
    },
    ipc(cookie: string | undefined, cmd: string, args = {}, origin?: string) { return post('/api/ipc', { cmd, args }, cookie, origin); },
  };
}

test('S2.2 clone job lists and cancellation are scoped to each authenticated Viewer', async (t) => {
  const api = cloneJobWebApi();
  t.after(api.close);
  const firstViewer = await api.login();
  const secondViewer = await api.login();
  const list = (viewer: string) => api.ipc(viewer, 'list_github_clone_jobs');
  const cancel = (viewer: string, id: string) => api.ipc(viewer, 'cancel_github_clone_job', { payload: { id } });
  const expectReply = (response: Awaited<ReturnType<typeof list>>, result: unknown) => {
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { result });
  };
  async function start(viewer: string, repository: string) {
    const response = await api.ipc(viewer, 'start_github_clone_job', { payload: { repository, parentPath: os.tmpdir() } });
    const id = response.body?.result?.id;
    assert.ok(typeof id === 'string' && id.length > 0, 'authenticated start must return a job ID');
    expectReply(response, { id });
    return { id, repository, status: 'running' };
  }
  const first = await start(firstViewer, 'alice/tools');
  const second = await start(secondViewer, 'acme/tools');
  assert.notEqual(first.id, second.id);
  await nextTurn();
  expectReply(await list(firstViewer), [first]);
  expectReply(await list(secondViewer), [second]);

  expectReply(await cancel(secondViewer, first.id), { cancelled: false });
  assert.equal(api.running.get(first.repository)?.signal.aborted, false);
  expectReply(await list(firstViewer), [first]);
  expectReply(await list(secondViewer), [second]);

  expectReply(await cancel(firstViewer, first.id), { cancelled: true });
  assert.equal(api.running.get(first.repository)?.signal.aborted, true);
  assert.equal(api.running.get(second.repository)?.signal.aborted, false);
  api.running.get(first.repository)?.finish();
  await nextTurn();
  expectReply(await list(firstViewer), [{ ...first, status: 'cancelled' }]);
  expectReply(await list(secondViewer), [second]);
});

test('S2.2 auth-disabled clone jobs use the same-origin server perimeter and need no login', async (t) => {
  const api = cloneJobWebApi(false);
  t.after(api.close);
  const payload = { repository: 'acme/tools', parentPath: os.tmpdir() };
  const rejected = await api.ipc(undefined, 'start_github_clone_job', { payload }, 'http://another.test');
  assert.equal(rejected.status, 403);
  assert.deepEqual(rejected.body, { error: 'Origin validation failed: access denied' });
  assert.equal(api.running.size, 0);
  const accepted = await api.ipc(undefined, 'start_github_clone_job', { payload });
  assert.equal(accepted.status, 200);
  const id = accepted.body?.result?.id;
  assert.ok(typeof id === 'string' && id.length > 0, 'same-origin start must return a job ID without login');
  assert.deepEqual(accepted.body, { result: { id } });
  const reloaded = await api.ipc(undefined, 'list_github_clone_jobs');
  assert.equal(reloaded.status, 200);
  assert.deepEqual(reloaded.body, { result: [{ id, repository: payload.repository, status: 'running' }] });
});
