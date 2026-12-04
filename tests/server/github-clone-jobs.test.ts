import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { CloneGithubRepositoryArgs, CloneGithubRepositoryResult } from '@server/bridge/github';
import { handleIpcCommand, type WebIpcContext } from '@server/web-ipc-bridge';

// Exercise the job lifecycle through the public IPC commands, not the registry.
function cloneFixture(viewerOwner: string) {
  const payload = { repository: 'alice/tools', parentPath: os.tmpdir(), token: 'synthetic-clone-input' };
  const destination = path.join(payload.parentPath, 'alice', 'tools');
  let resolve!: (result: CloneGithubRepositoryResult) => void;
  let reject!: (error: Error) => void;
  const clone = new Promise<CloneGithubRepositoryResult>((res, rej) => { resolve = res; reject = rej; });
  const calls: Array<{ args: CloneGithubRepositoryArgs; signal: AbortSignal }> = [];
  const context: WebIpcContext & {
    viewerOwner: string;
    backgroundGithubClone: (args: CloneGithubRepositoryArgs, options: { signal: AbortSignal }) => Promise<CloneGithubRepositoryResult>;
  } = {
    viewerOwner,
    backgroundGithubClone: (args, { signal }) => {
      calls.push({ args, signal });
      return clone;
    },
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
    fail: () => reject(new Error(`unrecognized fake clone output: ${payload.token}`)),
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

  job.succeed(); // The fake deliberately resolves normally despite the abort.
  await nextTurn();
  const cancelled = { id, repository: job.payload.repository, status: 'cancelled' };
  assert.deepEqual(await job.list(), [cancelled]);
  assert.deepEqual(await job.cancel(id), { cancelled: false });
  assert.deepEqual(await job.list(), [cancelled]);
  assert.equal(job.calls.length, 1);
});
