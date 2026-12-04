import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { CloneGithubRepositoryArgs, CloneGithubRepositoryResult } from '@server/bridge/github';
import { createGithubCloneJobs, type GithubCloneJobs } from '@server/bridge/github-clone-jobs';
import { handleIpcCommand, type WebIpcContext } from '@server/web-ipc-bridge';

// Exercise the job lifecycle through the public IPC commands, not the registry.
function cloneFixture(viewerOwner: string, shared?: { jobs: GithubCloneJobs; execute: Map<string, () => Promise<CloneGithubRepositoryResult>> }) {
  const payload = { repository: 'alice/tools', parentPath: os.tmpdir(), token: 'synthetic-clone-input' };
  const destination = path.join(payload.parentPath, 'alice', 'tools');
  let resolve!: (result: CloneGithubRepositoryResult) => void;
  let reject!: (error: Error) => void;
  const clone = new Promise<CloneGithubRepositoryResult>((res, rej) => { resolve = res; reject = rej; });
  const calls: Array<{ args: CloneGithubRepositoryArgs; signal: AbortSignal }> = [];
  const execute = () => clone;
  // The limits test shares a registry and dispatches fixture executors by synthetic input.
  if (shared) {
    payload.token = viewerOwner;
    shared.execute.set(payload.token, execute);
  }
  const context: WebIpcContext = {
    viewerOwner,
    githubCloneJobs: shared?.jobs ?? createGithubCloneJobs((args, { signal }) => {
      calls.push({ args, signal });
      return execute();
    }),
  };
  const list = () => handleIpcCommand('list_github_clone_jobs', {}, { ...context });
  return {
    destination, payload, calls, list,
    async start() {
      const pending = Symbol('admission still pending');
      const accepted = await Promise.race([
        handleIpcCommand('start_github_clone_job', { payload }, context),
        nextTurn(pending),
      ]);
      assert.notEqual(accepted, pending, 'admission must finish while the fake clone is unresolved');
      assert.ok(accepted && typeof accepted.id === 'string' && accepted.id.length > 0, 'start must return a job ID');
      assert.deepEqual(accepted, { id: accepted.id });
      return accepted.id as string;
    },
    cancel: (id: string) => handleIpcCommand('cancel_github_clone_job', { payload: { id } }, context),
    succeed: () => resolve({ path: destination }),
    fail: (message = `unrecognized fake clone output: ${payload.token}`) => reject(new Error(message)),
  };
}

test('S2.1 acknowledges an unresolved clone and recovers its successful path through list', async (t) => {
  const job = cloneFixture('viewer-success');
  t.after(job.succeed);
  const id = await job.start();
  const running = { id, repository: job.payload.repository, status: 'running' };
  assert.deepEqual(await job.list(), [running]);
  await nextTurn();
  assert.deepEqual(job.calls.map(({ args }) => args), [job.payload]);

  job.succeed();
  await nextTurn();
  const succeeded = { id, repository: job.payload.repository, status: 'succeeded', path: job.destination };
  assert.deepEqual(await job.list(), [succeeded]);
  assert.deepEqual(await job.cancel(id), { cancelled: false }, 'completion that already won cannot be undone');
  assert.equal(job.calls[0].signal.aborted, false);
  assert.deepEqual(await job.list(), [succeeded]);
});

test('S2.1 records a terminal failure without returning raw clone output or input tokens', async (t) => {
  const job = cloneFixture('viewer-failure');
  t.after(job.succeed);
  const id = await job.start();
  await nextTurn();
  assert.equal(job.calls.length, 1);
  job.fail();
  await nextTurn();
  assert.deepEqual(await job.list(), [{ id, repository: job.payload.repository, status: 'failed', error: 'Clone operation failed' }]);
});

test('S2.2 cancellation that wins cannot be overwritten by a later clone success', async (t) => {
  const job = cloneFixture('viewer-cancelled');
  t.after(job.succeed);
  const id = await job.start();
  await nextTurn();
  assert.equal(job.calls.length, 1);
  assert.equal(job.calls[0].signal.aborted, false);
  assert.deepEqual(await job.cancel(id), { cancelled: true });
  assert.equal(job.calls[0].signal.aborted, true);
  assert.deepEqual(await job.list(), [{ id, repository: job.payload.repository, status: 'running' }]);
  assert.deepEqual(await job.cancel(id), { cancelled: false });

  job.succeed(); // The fake deliberately resolves normally despite the abort.
  await nextTurn();
  const cancelled = { id, repository: job.payload.repository, status: 'cancelled' };
  assert.deepEqual(await job.list(), [cancelled]);
  assert.deepEqual(await job.cancel(id), { cancelled: false });
  assert.deepEqual(await job.list(), [cancelled]);
  assert.equal(job.calls.length, 1);
});

test('S2.2 cancellation reports incomplete cleanup only after the executor settles', async (t) => {
  const job = cloneFixture('viewer-cleanup');
  t.after(job.succeed);
  const id = await job.start();
  await nextTurn();
  assert.deepEqual(await job.cancel(id), { cancelled: true });
  assert.deepEqual(await job.list(), [{ id, repository: job.payload.repository, status: 'running' }]);
  job.fail('Clone cancelled; cleanup incomplete');
  await nextTurn();
  assert.deepEqual(await job.list(), [{ id, repository: job.payload.repository, status: 'cancelled', cleanupIncomplete: true }]);
});

test('S2.1 admission bounds each viewer and the server without displacing or starting jobs', async (t) => {
  const execute = new Map<string, () => Promise<CloneGithubRepositoryResult>>();
  const calls: string[] = [];
  const jobs = createGithubCloneJobs((args) => {
    calls.push(args.token!);
    return execute.get(args.token!)!();
  });
  const shared = { jobs, execute };
  const first = cloneFixture('viewer-limit-first', shared);
  const second = cloneFixture('viewer-limit-second', shared);
  const third = cloneFixture('viewer-limit-third', shared);
  t.after(() => { first.succeed(); second.succeed(); third.succeed(); });
  const firstId = await first.start();
  const secondId = await first.start();
  await assert.rejects(first.start(), { message: 'Too many active GitHub clone jobs for this viewer' });
  await second.start();
  await second.start();
  await assert.rejects(third.start(), { message: 'Too many active GitHub clone jobs' });
  await nextTurn();
  assert.deepEqual(await first.list(), [firstId, secondId].map(id => ({ id, repository: first.payload.repository, status: 'running' })));
  assert.deepEqual(await third.list(), []);
  assert.deepEqual(calls, [first.payload.token, first.payload.token, second.payload.token, second.payload.token]);

  // An abort request does not free a worker until the executor settles.
  assert.deepEqual(await first.cancel(firstId), { cancelled: true });
  await assert.rejects(third.start(), { message: 'Too many active GitHub clone jobs' });
  first.succeed();
  await nextTurn();
  await third.start();
});

test('S2.1 another viewer completing 100 clones cannot evict a recovered result', async (t) => {
  const execute = new Map<string, () => Promise<CloneGithubRepositoryResult>>();
  const jobs = createGithubCloneJobs((args) => execute.get(args.token!)!());
  const shared = { jobs, execute };
  const alice = cloneFixture('viewer-alice', shared);
  const bob = cloneFixture('viewer-bob', shared);
  t.after(() => { alice.succeed(); bob.succeed(); });
  const aliceId = await alice.start();
  alice.succeed();
  await nextTurn();
  const aliceResult = { id: aliceId, repository: alice.payload.repository, status: 'succeeded', path: alice.destination };
  assert.deepEqual(await alice.list(), [aliceResult]);

  bob.succeed();
  const bobIds: string[] = [];
  for (let i = 0; i < 100; i++) {
    bobIds.push(await bob.start());
    await nextTurn();
  }
  assert.deepEqual(await alice.list(), [aliceResult]);
  assert.deepEqual(await bob.list(), bobIds.slice(-50).map(id => ({
    id, repository: bob.payload.repository, status: 'succeeded', path: bob.destination,
  })));
});

test('S2.1 bounded history evicts the oldest terminal entry, never a running job', async (t) => {
  const execute = new Map<string, () => Promise<CloneGithubRepositoryResult>>();
  let finishActive!: (result: CloneGithubRepositoryResult) => void;
  const pending = new Promise<CloneGithubRepositoryResult>(resolve => { finishActive = resolve; });
  let calls = 0;
  const jobs = createGithubCloneJobs((args) => calls++ === 0 ? pending : execute.get(args.token!)!());
  const history = cloneFixture('viewer-history', { jobs, execute });
  t.after(() => finishActive({ path: history.destination }));
  const activeId = await history.start();
  history.succeed();
  const terminalIds: string[] = [];
  for (let i = 0; i < 50; i++) {
    terminalIds.push(await history.start());
    await nextTurn();
  }
  assert.deepEqual(await history.list(), [
    { id: activeId, repository: history.payload.repository, status: 'running' },
    ...terminalIds.slice(1).map(id => ({ id, repository: history.payload.repository, status: 'succeeded', path: history.destination })),
  ]);
});

test('S2.1 a full registry rejects admission that would displace another viewer', async () => {
  const execute = new Map<string, () => Promise<CloneGithubRepositoryResult>>();
  const calls: string[] = [];
  const jobs = createGithubCloneJobs((args) => {
    calls.push(args.token!);
    return execute.get(args.token!)!();
  });
  const shared = { jobs, execute };
  const first = cloneFixture('viewer-full-first', shared);
  const second = cloneFixture('viewer-full-second', shared);
  const third = cloneFixture('viewer-full-third', shared);
  first.succeed();
  second.succeed();
  third.succeed();
  for (const viewer of [first, second]) {
    for (let i = 0; i < 50; i++) {
      await viewer.start();
      await nextTurn();
    }
  }
  const before = [await first.list(), await second.list()];
  assert.deepEqual(before.map(rows => rows?.length), [50, 50]);
  await assert.rejects(third.start(), { message: 'GitHub clone job history is full' });
  await nextTurn();
  assert.deepEqual([await first.list(), await second.list()], before);
  assert.deepEqual(await third.list(), []);
  assert.equal(calls.length, 100);
});
