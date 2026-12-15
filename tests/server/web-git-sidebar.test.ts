import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WorkspaceGitStatus } from '@core/types/workspace';
import { SessionSidebar } from '@features/sessions/SessionSidebar';
import { FileTree } from '@features/workspace/FileTree';
import { useWorkspaceView } from '@features/workspace/hooks/useWorkspaceView';
import { deleteWorkspaceSnapshot, updateWorkspaceSnapshot } from '@features/workspace/workspace-cache';
import { getWorkspaceGitStatusPi } from '@infra/bridge';
import { createProductionServer } from '@server/production-server';
import type { SupportedLocale } from '@shared/i18n';

const porcelain = ['status', '--porcelain=v1', '-z', '--untracked-files=all'];
const emptyChanges = { modifiedFiles: [], addedFiles: [], untrackedFiles: [] };

async function fixture(t: TestContext, branch: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-web-git-sidebar-'));
  const workingDirectory = path.join(root, 'repository');
  const staticDir = path.join(root, 'static');
  fs.mkdirSync(workingDirectory);
  fs.mkdirSync(staticDir);
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<html>Files fixture</html>');
  const server = createProductionServer({ staticDir, authConfig: { enabled: false } });
  t.after(async () => {
    deleteWorkspaceSnapshot(workingDirectory);
    try {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
          server.closeAllConnections();
        });
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  const git = (args: string[], input?: string) => execFileSync('git', args, {
    cwd: workingDirectory, input, encoding: 'utf8', timeout: 10_000, maxBuffer: 12 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  git(['init', '--quiet', '--template=', '-b', branch]);
  const tree = git(['mktree'], '').trim();
  const head = git(['-c', 'user.name=Test User', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'initial']).trim();
  git(['update-ref', 'HEAD', head]);

  const status = (cwd = workingDirectory) => getWorkspaceGitStatusPi(cwd,
    async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/ipc`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cmd, args }), signal: AbortSignal.timeout(10_000),
      });
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/);
      const body = await response.json() as { result?: T; error?: string };
      assert.equal(body.error, undefined);
      assert.ok(body.result);
      return body.result;
    });
  return { root, workingDirectory, git, status };
}

function renderFiles(workingDirectory: string, gitStatus: WorkspaceGitStatus, locale: SupportedLocale = 'en') {
  updateWorkspaceSnapshot(workingDirectory, { loaded: true, gitStatus });
  const noop = () => {};
  function Sidebar() {
    const { gitChangesCount, handleGitStatusChange } = useWorkspaceView(workingDirectory);
    return React.createElement(SessionSidebar, {
      sessions: [], isLoading: false, isSwitching: false, error: null,
      activeSessionId: null, activeSessionFile: null, onSelectSession: noop,
      onNewSession: noop, onDeleteSession: noop, onRenameSession: noop, onClose: noop,
      locale, filesChangesCount: gitChangesCount,
      filesPanel: React.createElement(FileTree, {
        workingDirectory, locale, onOpenFile: noop, onGitStatusChange: handleGitStatusChange,
      }),
    });
  }
  try {
    return renderToStaticMarkup(React.createElement(Sidebar));
  } finally {
    deleteWorkspaceSnapshot(workingDirectory);
  }
}

function assertBranch(markup: string, branch: string) {
  assert.ok(markup.includes(`<span class="git-branch-name">${branch}</span>`),
    `Files must render branch ${branch}`);
}

test('S1.1: web IPC and the Files sidebar retain all 55,616 changed paths', { timeout: 30_000 }, async (t) => {
  const branch = 'status-volume';
  const { workingDirectory, git, status } = await fixture(t, branch);
  git(['branch', 'base']);
  git(['branch', '--set-upstream-to=base']);
  // A real, populated Git index emits the target volume without creating 55,616 worktree files.
  const blob = git(['hash-object', '-w', '--stdin'], 'contents').trim();
  const expected = Array.from({ length: 55_616 }, (_, i) =>
    `bulk/${String(i).padStart(5, '0')}-${'x'.repeat(109)}.txt`);
  git(['update-index', '--index-info'], expected.map((name) => `100644 ${blob}\t${name}\n`).join(''));
  git(['update-index', '--skip-worktree', '-z', '--stdin'], expected.join('\0') + '\0');
  const raw = git(porcelain);
  assert.ok(Buffer.byteLength(raw) >= 6_839_959, `Git fixture emitted ${Buffer.byteLength(raw)} bytes`);
  assert.equal(raw.split('\0').length - 1, expected.length);

  const result = await status();
  const markup = renderFiles(workingDirectory, result);
  assert.equal(result.addedFiles.length, expected.length, 'IPC lost staged paths from the full-volume status');
  assert.equal(result.addedFiles.findIndex((name, index) => name !== expected[index]), -1,
    'Every staged path must survive JSON transport exactly and in Git order');
  assert.deepEqual([result.modifiedFiles, result.untrackedFiles], [[], []]);
  assert.equal(result.isRepo, true);
  assert.equal(result.upstreamBranch, 'base');
  assertBranch(markup, branch);
  assert.ok(markup.includes('title="55616 changed">55616</span>'), 'Files tab must display the complete change count');
});

test('S2.1: Files distinguishes unavailable Git status from clean and non-repository workspaces', { timeout: 20_000 }, async (t) => {
  const branch = 'status-clean-or-unavailable';
  const { root, workingDirectory, git, status } = await fixture(t, branch);
  assert.equal(git(porcelain), '');
  const clean = await status();
  assert.deepEqual({ isRepo: clean.isRepo, modifiedFiles: clean.modifiedFiles,
    addedFiles: clean.addedFiles, untrackedFiles: clean.untrackedFiles }, { isRepo: true, ...emptyChanges });
  const cleanMarkup = renderFiles(workingDirectory, clean);
  assertBranch(cleanMarkup, branch);
  assert.ok(!cleanMarkup.includes('Git status unavailable'));
  assert.doesNotMatch(cleanMarkup, /title="\d+ changed"/);

  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  const nonRepo = await status(outside);
  assert.deepEqual(nonRepo, { isRepo: false, ...emptyChanges });
  const outsideMarkup = renderFiles(outside, nonRepo);
  assert.ok(!outsideMarkup.includes('git-branch-name') && !outsideMarkup.includes('Git status unavailable'));

  fs.writeFileSync(path.join(workingDirectory, '.git', 'index'), 'not a Git index');
  assert.throws(() => git(porcelain), { status: 128 });
  const unavailable = await status();
  assert.deepEqual([unavailable.modifiedFiles, unavailable.addedFiles, unavailable.untrackedFiles], [[], [], []]);
  for (const [locale, message] of [['en', 'Git status unavailable'], ['es', 'Estado de Git no disponible']] as const) {
    const markup = renderFiles(workingDirectory, unavailable, locale);
    assertBranch(markup, branch);
    assert.ok(markup.includes(`>${message}</`), `Files must display the unavailable message in ${locale}`);
    assert.doesNotMatch(markup, /title="\d+ (changed|cambiados)"/);
  }
});
