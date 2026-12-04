import test from 'node:test';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  sanitizeErrorMessage,
  buildChildGitEnv,
  cloneGithubRepository,
  defaultProcessRunner,
  setProcessRunnerForTest,
} from '@server/bridge/github';

import { setStorageFilePathForTest } from '@server/storage';
const isolatedStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-execution-storage-'));
test.beforeEach(() => setStorageFilePathForTest(path.join(isolatedStorageDir, 'empty.json')));
test.after(() => { setStorageFilePathForTest(null); fs.rmSync(isolatedStorageDir, { recursive: true, force: true }); });

// ---------------------------------------------------------------------------
// 1. Error sanitization: generic fallback for unknown child output, no leaks
// ---------------------------------------------------------------------------

test('sanitizeErrorMessage maps unknown child output to generic fixed error', () => {
  // Unknown child outputs must never be echoed verbatim
  assert.strictEqual(
    sanitizeErrorMessage('fatal: some unexpected internal gh error with secrets xyz'),
    'Clone operation failed'
  );
  assert.strictEqual(
    sanitizeErrorMessage('https://x-access-token:ghp_secret@github.com/org/repo.git failed'),
    'Clone operation failed'
  );
  assert.strictEqual(
    sanitizeErrorMessage(''),
    'Clone operation failed'
  );
});

test('sanitizeErrorMessage preserves mapped known error classes', () => {
  assert.strictEqual(
    sanitizeErrorMessage('fatal: repository not found'),
    'Repository not found or access denied'
  );
  assert.strictEqual(
    sanitizeErrorMessage('fatal: could not read Username for https://github.com: terminal prompts disabled'),
    'Repository not found or access denied'
  );
  assert.strictEqual(
    sanitizeErrorMessage('fatal: Authentication failed for https://github.com/org/repo.git'),
    'Repository not found or access denied'
  );
  assert.strictEqual(
    sanitizeErrorMessage('fatal: destination path already exists and is not an empty directory.'),
    'Destination path already exists'
  );
  assert.strictEqual(
    sanitizeErrorMessage('Command timed out after 120000ms'),
    'Cloning timed out after 120 seconds'
  );
});

test('cloneGithubRepository returns generic error and redacts PAT on unknown runner failure', async (t) => {
  const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unknown-fail-test-'));
  t.after(() => {
    fs.rmSync(parentDir, { recursive: true, force: true });
  });

  const secretPat = 'ghp_secretTokenShouldNotLeak999';
  setProcessRunnerForTest(async () => {
    return {
      stdout: 'internal git trace with token: ' + secretPat,
      stderr: 'random internal failure with token: ' + secretPat,
      exitCode: 1,
    };
  });

  try {
    await assert.rejects(
      async () => {
        await cloneGithubRepository({
          repository: 'octocat/Hello-World',
          parentPath: parentDir,
          token: secretPat,
        });
      },
      (err: Error) => {
        assert.ok(!err.message.includes(secretPat), 'Secret PAT must not appear in error');
        assert.ok(!err.message.includes('random internal failure'), 'Raw child output must not be echoed');
        assert.strictEqual(err.message, 'Clone operation failed');
        return true;
      }
    );
  } finally {
    setProcessRunnerForTest(null);
  }
});

// ---------------------------------------------------------------------------
// 2. Child environment hardening: trace scrubbing and gh credential helper
// ---------------------------------------------------------------------------

test('buildChildGitEnv scrubs GIT_TRACE* and GIT_CONFIG* variables to prevent PAT leak', () => {
  const origEnv = process.env;
  try {
    process.env = {
      ...origEnv,
      GIT_TRACE: '1',
      GIT_TRACE_CURL: '1',
      GIT_TRACE_PACKET: '1',
      GIT_TRACE_SETUP: '1',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/tmp/evil.gitconfig',
      GIT_SSH_COMMAND: 'ssh -v',
    };

    const env = buildChildGitEnv('ghp_testToken123');
    assert.strictEqual(env.GIT_TRACE, undefined, 'GIT_TRACE must be scrubbed');
    assert.strictEqual(env.GIT_TRACE_CURL, undefined, 'GIT_TRACE_CURL must be scrubbed');
    assert.strictEqual(env.GIT_TRACE_PACKET, undefined, 'GIT_TRACE_PACKET must be scrubbed');
    assert.strictEqual(env.GIT_TRACE_SETUP, undefined, 'GIT_TRACE_SETUP must be scrubbed');
    assert.strictEqual(env.GIT_CONFIG_NOSYSTEM, undefined, 'GIT_CONFIG_NOSYSTEM must be scrubbed');
    assert.strictEqual(env.GIT_CONFIG_GLOBAL, undefined, 'GIT_CONFIG_GLOBAL must be scrubbed');
    assert.strictEqual(env.GIT_SSH_COMMAND, undefined, 'GIT_SSH_COMMAND must be scrubbed');
  } finally {
    process.env = origEnv;
  }
});

test('buildChildGitEnv configures scoped gh credential helper when useGhCredentialHelper is true', () => {
  const env = buildChildGitEnv(undefined, { isAnonymous: false, useGhCredentialHelper: true });

  const count = parseInt(env.GIT_CONFIG_COUNT || '0', 10);
  const configs: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    configs[env[`GIT_CONFIG_KEY_${i}`]!] = env[`GIT_CONFIG_VALUE_${i}`]!;
  }

  // Base credential.helper disabled to prevent ambient helpers
  assert.strictEqual(configs['credential.helper'], '');
  // Scoped helper configured for https://github.com without token interpolation
  assert.strictEqual(configs['credential.https://github.com.helper'], '!gh auth git-credential');
});

test('buildChildGitEnv neutralizes url rewrite for https://github.com', () => {
  const env = buildChildGitEnv();
  const count = parseInt(env.GIT_CONFIG_COUNT || '0', 10);
  const configs: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    configs[env[`GIT_CONFIG_KEY_${i}`]!] = env[`GIT_CONFIG_VALUE_${i}`]!;
  }

  assert.strictEqual(configs['url.https://github.com/.insteadOf'], 'https://github.com/');
});

// ---------------------------------------------------------------------------
// 3. Process runner: bounded output buffers and finite timeout
// ---------------------------------------------------------------------------

test('defaultProcessRunner caps stdout/stderr buffer to prevent memory exhaustion', async () => {
  // Use node to print 2MB of output
  const res = await defaultProcessRunner(
    process.execPath,
    ['-e', 'process.stdout.write("A".repeat(1500000)); process.stderr.write("B".repeat(1500000));'],
    { timeout: 10_000 }
  );

  assert.strictEqual(res.exitCode, 0);
  assert.ok(res.stdout.length <= 1024 * 1024, `stdout length (${res.stdout.length}) must be <= 1MB`);
  assert.ok(res.stderr.length <= 1024 * 1024, `stderr length (${res.stderr.length}) must be <= 1MB`);
});

test('defaultProcessRunner terminates within timeout if child process hangs', async () => {
  const start = Date.now();
  await assert.rejects(
    async () => {
      // Run node process that hangs indefinitely
      await defaultProcessRunner(
        process.execPath,
        ['-e', 'setInterval(() => {}, 10000);'],
        { timeout: 500 }
      );
    },
    (err: any) => {
      assert.strictEqual(err.code, 'ETIMEDOUT');
      return true;
    }
  );
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 5000, `Hanging process must terminate near timeout, elapsed: ${elapsed}ms`);
});

type BackgroundRunner = (
  file: string,
  args: string[],
  options: Parameters<import('@server/bridge/github').ProcessRunner>[2] & { signal?: AbortSignal },
) => Promise<import('@server/bridge/github').ProcessRunResult & { writersStopped?: boolean }>;

async function getBackgroundClone() {
  const github = await import('@server/bridge/github');
  const clone = (github as typeof github & {
    cloneGithubRepositoryInBackground?: (
      args: Parameters<typeof cloneGithubRepository>[0],
      options: { runner: BackgroundRunner; signal?: AbortSignal },
    ) => ReturnType<typeof cloneGithubRepository>;
  }).cloneGithubRepositoryInBackground;
  assert.ok(clone, 'web clone must expose an execution path that supports long-running and cancellable clones');
  return clone;
}

function webCloneFixture(t: import('node:test').TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'github-web-execution-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const owner = path.join(base, 'alice');
  const dest = path.join(owner, 'tools');
  const sibling = path.join(owner, 'notes', 'keep.txt');
  fs.mkdirSync(path.dirname(sibling), { recursive: true });
  fs.writeFileSync(sibling, 'unrelated checkout');
  return {
    args: { repository: 'alice/tools', parentPath: base, token: 'synthetic-test-token' },
    owner, dest, sibling,
  };
}

test('web clone T1 S1.2: progress continues across the 120-second wall-clock boundary', async (t) => {
  const clone = await getBackgroundClone();
  const { args, dest, sibling } = webCloneFixture(t);
  const progressTimes = [60_000, 119_999, 120_000, 120_001];
  const recordedTimes: number[] = [];
  const runner: BackgroundRunner = async (_file, command, { cwd, timeout }) => {
    assert.equal(command[command.length - 1], dest);
    assert.equal(cwd, dest);
    assert.ok(fs.statSync(dest).isDirectory());
    for (const elapsed of progressTimes) {
      if (timeout && elapsed >= timeout) {
        throw new Error(`Command timed out after ${timeout}ms`);
      }
      fs.appendFileSync(path.join(dest, 'checkout.txt'), `${elapsed}\n`);
      recordedTimes.push(elapsed);
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  };

  assert.deepEqual(await clone(args, { runner }), { path: dest });
  assert.deepEqual(recordedTimes, progressTimes);
  assert.equal(fs.readFileSync(path.join(dest, 'checkout.txt'), 'utf8'), '60000\n119999\n120000\n120001\n');
  assert.equal(fs.readFileSync(sibling, 'utf8'), 'unrelated checkout');
});

test('web clone T1 S1.2: cancel keeps the owned partial until the runner stops writing', async (t) => {
  const clone = await getBackgroundClone();
  const { args, dest, sibling } = webCloneFixture(t);
  const controller = new AbortController();
  const partial = path.join(dest, 'partial.txt');
  let reportStarted!: () => void;
  const started = new Promise<void>((resolve) => { reportStarted = resolve; });
  let reportStopped!: () => void;
  const stopped = new Promise<void>((resolve) => { reportStopped = resolve; });
  let runnerSignal: AbortSignal | undefined;
  const runner: BackgroundRunner = async (_file, _command, { signal }) => {
    runnerSignal = signal;
    fs.writeFileSync(partial, 'still writing');
    reportStarted();
    await stopped;
    fs.appendFileSync(partial, ' until shutdown');
    return { stdout: '', stderr: '', exitCode: 1, writersStopped: true };
  };
  const operation = clone(args, { runner, signal: controller.signal });
  let settled = false;
  const observed = operation.then(
    (result) => { settled = true; return { result }; },
    (error: unknown) => { settled = true; return { error }; },
  );

  try {
    await Promise.race([started, observed]);
    assert.equal(settled, false, 'clone must be running before cancellation');
    assert.ok(runnerSignal, 'the injected writer must receive cancellation');
    controller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(runnerSignal.aborted, true);
    assert.equal(settled, false, 'cancellation must not finish while the writer can still write');
    assert.equal(fs.readFileSync(partial, 'utf8'), 'still writing');
    assert.equal(fs.readFileSync(sibling, 'utf8'), 'unrelated checkout');
  } finally {
    reportStopped();
    await observed;
  }
  await assert.rejects(operation, /cancel|abort/i);
  assert.equal(fs.existsSync(dest), false);
  assert.equal(fs.readFileSync(sibling, 'utf8'), 'unrelated checkout');
});

function mockCloneChild(t: import('node:test').TestContext, platform: 'win32' | 'linux') {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
  t.after(() => Object.defineProperty(process, 'platform', descriptor));
  const child = Object.assign(new EventEmitter(), {
    pid: 12345,
    stdout: Object.assign(new EventEmitter(), { destroy() {} }),
    stderr: Object.assign(new EventEmitter(), { destroy() {} }),
    kill() { return true; },
    unref() {},
  });
  return child;
}

test('web clone T1 S1.2: Windows cancellation requests tree termination but retains unverified output', async (t) => {
  const clone = await getBackgroundClone();
  const { args, dest, sibling } = webCloneFixture(t);
  const child = mockCloneChild(t, 'win32');
  const controller = new AbortController();
  const taskkill = Object.assign(new EventEmitter(), { unref() {} });
  const directKill = t.mock.method(child, 'kill');
  const spawn = t.mock.method(childProcess, 'spawn', (file: string, _argv: string[], _options: { shell?: boolean }) => {
    if (file === 'git') {
      fs.writeFileSync(path.join(dest, 'partial.txt'), 'partial clone');
      setImmediate(() => {
        controller.abort();
        taskkill.emit('close', 0);
        child.emit('close', 1);
      });
      return child;
    }
    assert.equal(file, 'taskkill');
    return taskkill;
  });

  await assert.rejects(clone(args, { signal: controller.signal }), { message: 'Clone cancelled; cleanup incomplete' });
  assert.deepEqual(spawn.mock.calls.map(({ arguments: [file] }) => file), ['git', 'taskkill']);
  const [, argv, options] = spawn.mock.calls[1]!.arguments;
  assert.deepEqual(argv, ['/pid', String(child.pid), '/T', '/F']);
  assert.equal(options.shell, false);
  assert.equal(directKill.mock.callCount(), 0, 'do not kill the root before taskkill can traverse the tree');
  assert.equal(fs.readFileSync(path.join(dest, 'partial.txt'), 'utf8'), 'partial clone');
  assert.equal(fs.readFileSync(sibling, 'utf8'), 'unrelated checkout');
});

test('web clone T1 S1.2: POSIX cancellation rechecks the group after escalating past child close', async (t) => {
  const clone = await getBackgroundClone();
  const { args, dest, sibling } = webCloneFixture(t);
  const child = mockCloneChild(t, 'linux');
  const controller = new AbortController();
  t.mock.method(childProcess, 'spawn', (file: string) => {
    assert.equal(file, 'git');
    fs.writeFileSync(path.join(dest, 'partial.txt'), 'partial clone');
    setImmediate(() => {
      controller.abort();
      child.emit('close', 1);
    });
    return child;
  });
  let escalated = false;
  let postKillChecks = 0;
  const kill = t.mock.method(process, 'kill', (pid: number, signal: NodeJS.Signals | 0) => {
    assert.equal(pid, -child.pid);
    if (signal === 'SIGKILL') escalated = true;
    if (signal === 0 && escalated && ++postKillChecks === 2) {
      throw Object.assign(new Error('group gone'), { code: 'ESRCH' });
    }
    return true;
  });

  await assert.rejects(clone(args, { signal: controller.signal }), { message: 'Clone cancelled' });
  assert.deepEqual(kill.mock.calls.map(({ arguments: [, signal] }) => signal), ['SIGTERM', 0, 'SIGKILL', 0, 0]);
  assert.equal(fs.existsSync(dest), false);
  assert.equal(fs.readFileSync(sibling, 'utf8'), 'unrelated checkout');
});

for (const failure of ['owned', 'replaced', 'unconfirmed shutdown'] as const) {
  test(`web clone T1 S1.2: failed clone handles ${failure} partial output safely`, async (t) => {
    const clone = await getBackgroundClone();
    const { args, owner, dest, sibling } = webCloneFixture(t);
    const moved = path.join(owner, 'moved-tools');
    const runner: BackgroundRunner = async () => {
      assert.ok(fs.statSync(dest).isDirectory());
      fs.writeFileSync(path.join(dest, 'partial.txt'), 'partial clone');
      if (failure === 'replaced') {
        fs.renameSync(dest, moved);
        fs.mkdirSync(dest);
        fs.writeFileSync(path.join(dest, 'keep.txt'), 'unrelated replacement');
      }
      return { stdout: '', stderr: 'synthetic clone failure', exitCode: 1, writersStopped: failure !== 'unconfirmed shutdown' };
    };

    await assert.rejects(clone(args, { runner }), failure === 'owned'
      ? { message: 'Clone operation failed' }
      : /cleanup incomplete/i);
    assert.equal(fs.readFileSync(sibling, 'utf8'), 'unrelated checkout');
    if (failure === 'owned') {
      assert.equal(fs.existsSync(dest), false);
    } else if (failure === 'replaced') {
      assert.equal(fs.readFileSync(path.join(dest, 'keep.txt'), 'utf8'), 'unrelated replacement');
      assert.equal(fs.readFileSync(path.join(moved, 'partial.txt'), 'utf8'), 'partial clone');
    } else {
      assert.equal(fs.readFileSync(path.join(dest, 'partial.txt'), 'utf8'), 'partial clone');
    }
  });
}
