import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import {
  handleReadWorkspaceFile,
  handleSaveWorkspaceFile,
  handleListWorkspaceDir,
  handleGetWorkspaceGitStatus,
  handleCreateWorkspaceDir,
  handleDeleteWorkspaceDir,
  handleCreateWorkspaceBranch,
  handleSwitchWorkspaceBranch,
} from '@server/bridge/paths';
import { execFileSync, execSync } from 'node:child_process';
import {
  MAX_TEXT_FILE_BYTES,
  MAX_MEDIA_FILE_BYTES,
} from '@core/workspace/file-kind';

test('home download S2.1 S3.2: home-relative, tilde and absolute paths preserve binary and empty files', async () => {
  const paths = await import('@server/bridge/paths');
  const download = (args: any) => { const result = paths.openDownloadWorkspaceFile(args); try { return { name: result.name, base64: fs.readFileSync(result.fd).toString('base64') }; } finally { fs.closeSync(result.fd); } };
  assert.equal(typeof download, 'function', 'download IPC handler must exist');
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-home-download-'));
  const originalHome = process.env.HOME;
  try {
    process.env.HOME = fixture;
    const bytes = Buffer.from([0, 255, 128, 42]);
    fs.writeFileSync(path.join(fixture, '.env.example'), bytes);
    fs.writeFileSync(path.join(fixture, 'empty.bin'), Buffer.alloc(0));
    for (const sourcePath of ['.env.example', '~/.env.example', path.join(fixture, '.env.example')]) {
      const result = await download({ payload: { sourcePath } });
      assert.equal(result.name, '.env.example');
      assert.deepEqual(Buffer.from(result.base64, 'base64'), bytes);
    }
    const empty = await download({ payload: { sourcePath: 'empty.bin' } });
    assert.equal(empty.name, 'empty.bin');
    assert.deepEqual(Buffer.from(empty.base64, 'base64'), Buffer.alloc(0));
  } finally { if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome; fs.rmSync(fixture, { recursive: true, force: true }); }
});

test('home download S3.1 S3.3: manual home and project boundaries are distinct', async () => {
  const paths = await import('@server/bridge/paths');
  const download = (args: any) => { const result = paths.openDownloadWorkspaceFile(args); try { return { name: result.name, base64: fs.readFileSync(result.fd).toString('base64') }; } finally { fs.closeSync(result.fd); } };
  assert.equal(typeof download, 'function', 'download IPC handler must exist');
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-home-boundary-'));
  const originalHome = process.env.HOME;
  try {
    const home = path.join(fixture, 'home');
    const outside = path.join(fixture, 'outside');
    fs.mkdirSync(home); fs.mkdirSync(outside);
    const file = path.join(outside, 'data.bin');
    const bytes = Buffer.from([0, 123, 255]);
    fs.writeFileSync(file, bytes);
    fs.symlinkSync(outside, path.join(home, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    process.env.HOME = home;
    const projectDownload = download({ payload: { workingDirectory: outside, relativePath: 'data.bin' } });
    assert.equal(projectDownload.name, 'data.bin');
    assert.deepEqual(Buffer.from(projectDownload.base64, 'base64'), bytes);
    for (const payload of [
      { sourcePath: file },
      { sourcePath: '../outside/data.bin' },
      { sourcePath: '~/link/data.bin' },
      { workingDirectory: home, relativePath: 'link/data.bin' },
      { workingDirectory: home, relativePath: '../outside/data.bin' },
      { workingDirectory: home, relativePath: file },
      { sourcePath: file, workingDirectory: outside, relativePath: 'data.bin' },
      { sourcePath: '', workingDirectory: outside, relativePath: 'data.bin' },
      { workingDirectory: outside, relativePath: 3 },
    ]) {
      await assert.rejects(async () => download({ payload }));
      assert.deepEqual(fs.readFileSync(file), bytes);
    }
  } finally { if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome; fs.rmSync(fixture, { recursive: true, force: true }); }
});

test('home download S4.1: transfers exact bytes above 25 MiB', async () => {
  const { openDownloadWorkspaceFile } = await import('@server/bridge/paths');
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-home-large-'));
  const originalHome = process.env.HOME;
  try {
    process.env.HOME = fixture;
    const bytes = Buffer.alloc(25 * 1024 * 1024 + 1, 0xa5);
    bytes[bytes.length - 1] = 0xff;
    fs.writeFileSync(path.join(fixture, 'large.bin'), bytes);
    const result = openDownloadWorkspaceFile({ payload: { sourcePath: 'large.bin' } });
    try { assert.equal(result.name, 'large.bin'); assert.deepEqual(fs.readFileSync(result.fd), bytes); }
    finally { fs.closeSync(result.fd); }
  } finally { if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome; fs.rmSync(fixture, { recursive: true, force: true }); }
});

test('home download S3.2: rejects directories without modification', async () => {
  const paths = await import('@server/bridge/paths');
  const download = (args: any) => { const result = paths.openDownloadWorkspaceFile(args); try { return { name: result.name, base64: fs.readFileSync(result.fd).toString('base64') }; } finally { fs.closeSync(result.fd); } };
  assert.equal(typeof download, 'function', 'download IPC handler must exist');
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-home-limit-'));
  const originalHome = process.env.HOME;
  try {
    process.env.HOME = fixture;
    fs.mkdirSync(path.join(fixture, 'directory'));
    const large = path.join(fixture, 'large.bin');
    const fd = fs.openSync(large, 'w');
    try { fs.ftruncateSync(fd, 25 * 1024 * 1024 + 1); } finally { fs.closeSync(fd); }
    for (const sourcePath of ['directory']) {
      await assert.rejects(async () => download({ payload: { sourcePath } }));
    }
    assert.equal(fs.statSync(large).size, 25 * 1024 * 1024 + 1);
    assert.equal(fs.statSync(path.join(fixture, 'directory')).isDirectory(), true);
  } finally { if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome; fs.rmSync(fixture, { recursive: true, force: true }); }
});

test('file editor S1.1: saves exact text and reads it back', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-save-'));
  try {
    const file = path.join(root, 'text.txt');
    fs.writeFileSync(file, 'original');
    for (const content of [' Unicode 日本語 \r\nnext\n  no final newline', '', ' \t\r\n', 'last']) {
      const originalContent = handleReadWorkspaceFile({ payload: { workingDirectory: root, relativePath: 'text.txt' } }).content;
      handleSaveWorkspaceFile({ payload: { workingDirectory: root, relativePath: 'text.txt', originalContent, content } });
      assert.equal(handleReadWorkspaceFile({ payload: { workingDirectory: root, relativePath: 'text.txt' } }).content, content);
      assert.deepEqual(fs.readFileSync(file), Buffer.from(content));
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('file editor S1.2: rejects unsafe and unsupported targets without changing bytes', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-save-guard-'));
  try {
    const root = path.join(fixture, 'workspace');
    const outside = path.join(fixture, 'outside');
    fs.mkdirSync(root); fs.mkdirSync(outside);
    const external = path.join(outside, 'external.txt');
    fs.writeFileSync(external, 'external');
    fs.mkdirSync(path.join(root, 'dir'));
    const sentinel = path.join(root, 'dir', 'sentinel.txt');
    fs.writeFileSync(sentinel, 'sentinel');
    const cases: Array<[string, string, Buffer]> = [
      [external, external, Buffer.from('external')],
      ['../outside/external.txt', external, Buffer.from('external')],
      ['binary.txt', path.join(root, 'binary.txt'), Buffer.from([65, 0, 66])],
      ['invalid.txt', path.join(root, 'invalid.txt'), Buffer.from([0xff, 0xfe])],
      ['huge.txt', path.join(root, 'huge.txt'), Buffer.alloc(MAX_TEXT_FILE_BYTES + 1, 65)],
      ['known.bin', path.join(root, 'known.bin'), Buffer.from('plain but binary extension')],
    ];
    for (const [, file, bytes] of cases.slice(2)) fs.writeFileSync(file, bytes);
    fs.symlinkSync(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    cases.push(['link/external.txt', external, Buffer.from('external')]);
    for (const [relativePath, file, before] of cases) {
      assert.throws(() => handleSaveWorkspaceFile({ payload: { workingDirectory: root, relativePath, originalContent: before.toString('utf8'), content: 'replacement' } }), relativePath);
      assert.deepEqual(fs.readFileSync(file), before, relativePath);
    }
    for (const relativePath of ['missing.txt', 'dir']) {
      assert.throws(() => handleSaveWorkspaceFile({ payload: { workingDirectory: root, relativePath, originalContent: '', content: 'replacement' } }), relativePath);
    }
    assert.equal(fs.existsSync(path.join(root, 'missing.txt')), false);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'sentinel');
    fs.writeFileSync(path.join(root, 'valid.txt'), 'valid');
    assert.throws(() => handleSaveWorkspaceFile({ payload: { workingDirectory: root, relativePath: 'valid.txt', originalContent: 'valid', content: 'x'.repeat(MAX_TEXT_FILE_BYTES + 1) } }));
    assert.equal(fs.readFileSync(path.join(root, 'valid.txt'), 'utf8'), 'valid');
  } finally { fs.rmSync(fixture, { recursive: true, force: true }); }
});

test('file editor S1.3: stale original is rejected without overwriting external edits', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-save-stale-'));
  try {
    const file = path.join(root, 'text.txt');
    fs.writeFileSync(file, 'original');
    const originalContent = handleReadWorkspaceFile({ payload: { workingDirectory: root, relativePath: 'text.txt' } }).content;
    fs.writeFileSync(file, 'external edit\r\n');
    assert.throws(() => handleSaveWorkspaceFile({ payload: { workingDirectory: root, relativePath: 'text.txt', originalContent, content: 'my edit' } }));
    assert.equal(fs.readFileSync(file, 'utf8'), 'external edit\r\n');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('file editor S1.2: rejects hard links without touching outside bytes', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-save-hardlink-'));
  try {
    const root = path.join(fixture, 'workspace');
    fs.mkdirSync(root);
    const outside = path.join(fixture, 'outside.txt');
    fs.writeFileSync(outside, 'original');
    fs.linkSync(outside, path.join(root, 'link.txt'));
    assert.throws(() => handleSaveWorkspaceFile({ payload: { workingDirectory: root, relativePath: 'link.txt', originalContent: 'original', content: 'changed' } }));
    assert.equal(fs.readFileSync(outside, 'utf8'), 'original');
    assert.equal(fs.readFileSync(path.join(root, 'link.txt'), 'utf8'), 'original');
  } finally { fs.rmSync(fixture, { recursive: true, force: true }); }
});

test('file editor S1.2: short write followed by disk full leaves original untouched', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-save-writefail-'));
  const originalWrite = fs.writeSync;
  try {
    const file = path.join(root, 'text.txt');
    fs.writeFileSync(file, 'original');
    let calls = 0;
    fs.writeSync = ((fd: number, buffer: Uint8Array, offset: number, length: number, position: number) => {
      calls++;
      if (calls === 1) return originalWrite(fd, buffer, offset, Math.min(2, length), position);
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    }) as typeof fs.writeSync;
    assert.throws(() => handleSaveWorkspaceFile({ payload: { workingDirectory: root, relativePath: 'text.txt', originalContent: 'original', content: 'replacement' } }), /disk full/);
    assert.equal(calls, 2);
    assert.equal(fs.readFileSync(file, 'utf8'), 'original');
    assert.deepEqual(fs.readdirSync(root), ['text.txt']);
  } finally { fs.writeSync = originalWrite; fs.rmSync(root, { recursive: true, force: true }); }
});

test('server bridge: path containment prevents directory traversal escape', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-test-'));
  try {
    const secretFile = path.join(os.tmpdir(), 'outside-secret.txt');
    fs.writeFileSync(secretFile, 'secret content');

    // 1. Traversal attempt with ..
    assert.throws(
      () => {
        handleReadWorkspaceFile({
          payload: {
            workingDirectory: tempDir,
            relativePath: '../outside-secret.txt',
          },
        });
      },
      /traversal|outside|denied/i,
      'Should reject traversal with ..'
    );

    // 2. Traversal embedded in path
    assert.throws(
      () => {
        handleReadWorkspaceFile({
          payload: {
            workingDirectory: tempDir,
            relativePath: 'sub/../../outside-secret.txt',
          },
        });
      },
      /traversal|outside|denied/i,
      'Should reject embedded .. traversal'
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('server bridge: reads text files within 2 MB and decodes UTF-8', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-text-'));
  try {
    const textPath = path.join(tempDir, 'README.md');
    fs.writeFileSync(textPath, '# Hello World\nWelcome to open-pi-viewer!', 'utf8');

    const result = handleReadWorkspaceFile({
      payload: {
        workingDirectory: tempDir,
        relativePath: 'README.md',
      },
    });

    assert.strictEqual(result.relativePath, 'README.md');
    assert.strictEqual(result.name, 'README.md');
    assert.strictEqual(result.content, '# Hello World\nWelcome to open-pi-viewer!');
    assert.strictEqual(result.isBinary, false);
    assert.strictEqual(result.kind, 'text');
    assert.strictEqual(result.extension, 'md');
    assert.strictEqual(result.mediaDataUrl, null);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('server bridge: rejects text files over 2 MB before full read', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-overtext-'));
  try {
    const bigTextPath = path.join(tempDir, 'huge.txt');
    // Allocate > 2 MB file (2 MB + 10 bytes)
    const fd = fs.openSync(bigTextPath, 'w');
    fs.writeSync(fd, Buffer.alloc(10), 0, 10, MAX_TEXT_FILE_BYTES);
    fs.closeSync(fd);

    assert.throws(
      () => {
        handleReadWorkspaceFile({
          payload: {
            workingDirectory: tempDir,
            relativePath: 'huge.txt',
          },
        });
      },
      /too large to preview/i,
      'Should reject text file > 2 MB'
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('server bridge: reads media files within 25 MB as base64 data URI and empty content', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-media-'));
  try {
    // 1. PNG Image
    const pngPath = path.join(tempDir, 'sample.png');
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.writeFileSync(pngPath, fakePng);

    const imgResult = handleReadWorkspaceFile({
      payload: {
        workingDirectory: tempDir,
        relativePath: 'sample.png',
      },
    });

    assert.strictEqual(imgResult.kind, 'image');
    assert.strictEqual(imgResult.isBinary, true);
    assert.strictEqual(imgResult.content, '', 'Media content must be empty, never data URL');
    assert.strictEqual(imgResult.mimeType, 'image/png');
    assert.ok(imgResult.mediaDataUrl?.startsWith('data:image/png;base64,'));

    // 2. MP4 Video
    const mp4Path = path.join(tempDir, 'sample.mp4');
    const fakeMp4 = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]);
    fs.writeFileSync(mp4Path, fakeMp4);

    const vidResult = handleReadWorkspaceFile({
      payload: {
        workingDirectory: tempDir,
        relativePath: 'sample.mp4',
      },
    });

    assert.strictEqual(vidResult.kind, 'video');
    assert.strictEqual(vidResult.isBinary, true);
    assert.strictEqual(vidResult.content, '');
    assert.strictEqual(vidResult.mimeType, 'video/mp4');
    assert.ok(vidResult.mediaDataUrl?.startsWith('data:video/mp4;base64,'));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('server bridge: rejects media files over 25 MB before full read', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-overmedia-'));
  try {
    const bigMediaPath = path.join(tempDir, 'huge.mp4');
    const fd = fs.openSync(bigMediaPath, 'w');
    fs.writeSync(fd, Buffer.alloc(10), 0, 10, MAX_MEDIA_FILE_BYTES);
    fs.closeSync(fd);

    assert.throws(
      () => {
        handleReadWorkspaceFile({
          payload: {
            workingDirectory: tempDir,
            relativePath: 'huge.mp4',
          },
        });
      },
      /too large to preview/i,
      'Should reject media file > 25 MB'
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('server bridge: returns empty binary metadata for deterministic binary files (.so, .db-wal)', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-bin-'));
  try {
    // 1. .so.1
    const soPath = path.join(tempDir, 'libcrypto.so.1');
    fs.writeFileSync(soPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));

    const soResult = handleReadWorkspaceFile({
      payload: {
        workingDirectory: tempDir,
        relativePath: 'libcrypto.so.1',
      },
    });

    assert.strictEqual(soResult.kind, 'binary');
    assert.strictEqual(soResult.isBinary, true);
    assert.strictEqual(soResult.content, '');
    assert.strictEqual(soResult.mediaDataUrl, null);

    // 2. .db-wal
    const walPath = path.join(tempDir, 'app.db-wal');
    fs.writeFileSync(walPath, Buffer.from([0x37, 0x7f, 0x06, 0x82]));

    const walResult = handleReadWorkspaceFile({
      payload: {
        workingDirectory: tempDir,
        relativePath: 'app.db-wal',
      },
    });

    assert.strictEqual(walResult.kind, 'binary');
    assert.strictEqual(walResult.isBinary, true);
    assert.strictEqual(walResult.content, '');
    assert.strictEqual(walResult.mediaDataUrl, null);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

/* ========================================================================= */
/* Regression tests: Git Status & Directory Enumeration                      */
/* ========================================================================= */

test('server bridge: handleListWorkspaceDir returns POSIX forward slash relative paths for nested folders', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-enum-'));
  try {
    const nestedDir = path.join(tempDir, 'nested', 'deep');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(nestedDir, 'file.txt'), 'hello');

    // 1. Listing root
    const rootEntries = handleListWorkspaceDir({
      payload: { workingDirectory: tempDir, relativePath: '' },
    });
    const nestedEntry = rootEntries.find((e: any) => e.name === 'nested');
    assert.ok(nestedEntry);
    assert.strictEqual(nestedEntry.relativePath, 'nested');

    // 2. Listing nested
    const nestedEntries = handleListWorkspaceDir({
      payload: { workingDirectory: tempDir, relativePath: 'nested' },
    });
    const deepEntry = nestedEntries.find((e: any) => e.name === 'deep');
    assert.ok(deepEntry);
    assert.strictEqual(deepEntry.relativePath, 'nested/deep');

    // 3. Listing deep
    const deepEntries = handleListWorkspaceDir({
      payload: { workingDirectory: tempDir, relativePath: 'nested/deep' },
    });
    const fileEntry = deepEntries.find((e: any) => e.name === 'file.txt');
    assert.ok(fileEntry);
    assert.strictEqual(fileEntry.relativePath, 'nested/deep/file.txt');

    // 4. Listing using backslash relativePath on Windows normalizes cleanly
    if (process.platform === 'win32') {
      const winEntries = handleListWorkspaceDir({
        payload: { workingDirectory: tempDir, relativePath: 'nested\\deep' },
      });
      const winFileEntry = winEntries.find((e: any) => e.name === 'file.txt');
      assert.ok(winFileEntry);
      assert.strictEqual(winFileEntry.relativePath, 'nested/deep/file.txt');
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('server bridge: handleGetWorkspaceGitStatus handles nested modified, staged, and untracked files', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-git-status-'));
  try {
    execSync('git init', { cwd: tempDir, stdio: 'ignore' });
    execSync('git config user.email "test@example.com"', { cwd: tempDir, stdio: 'ignore' });
    execSync('git config user.name "Test User"', { cwd: tempDir, stdio: 'ignore' });

    const subDir = path.join(tempDir, 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'initial.txt'), 'version 1');
    execSync('git add .', { cwd: tempDir, stdio: 'ignore' });
    execSync('git commit -m "init"', { cwd: tempDir, stdio: 'ignore' });

    // 1. Nested modified
    fs.writeFileSync(path.join(subDir, 'initial.txt'), 'version 2');

    // 2. Nested staged
    fs.writeFileSync(path.join(subDir, 'staged.txt'), 'staged content');
    execSync('git add sub/staged.txt', { cwd: tempDir, stdio: 'ignore' });

    // 3. Nested untracked
    fs.writeFileSync(path.join(subDir, 'untracked.txt'), 'untracked content');

    const status = await handleGetWorkspaceGitStatus({
      payload: { workingDirectory: tempDir },
    });

    assert.strictEqual(status.isRepo, true);
    assert.ok(status.modifiedFiles.includes('sub/initial.txt'), 'modifiedFiles should include sub/initial.txt');
    assert.ok(status.addedFiles.includes('sub/staged.txt'), 'addedFiles should include sub/staged.txt');
    assert.ok(status.untrackedFiles.includes('sub/untracked.txt'), 'untrackedFiles should include sub/untracked.txt');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('S2.1: workspace Git status reports a detected repo with a corrupt index as unavailable', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-git-unavailable-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 }));
  const git = (args: string[], input?: string) => execFileSync('git', args, {
    cwd: tempDir, encoding: 'utf8', input, timeout: 5000, stdio: ['pipe', 'pipe', 'ignore'],
  }).trim();
  git(['init', '--quiet', '--template=', '-b', 'status-unavailable']);
  const tree = git(['mktree'], '');
  const head = git(['-c', 'user.name=Test User', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'initial']);
  git(['update-ref', 'HEAD', head]);
  fs.writeFileSync(path.join(tempDir, '.git', 'index'), 'not a Git index');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD']), 'status-unavailable');
  assert.throws(() => git(['status', '--porcelain=v1', '-z', '--untracked-files=all']), { status: 128 });

  const status = await handleGetWorkspaceGitStatus({ payload: { workingDirectory: tempDir } });
  assert.equal(status.isRepo, true, 'A failing status scan must not erase the detected repository');
  assert.equal(status.repoName, path.basename(tempDir));
  assert.equal(status.branch, 'status-unavailable');
  assert.deepEqual([status.modifiedFiles, status.addedFiles, status.untrackedFiles], [[], [], []]);
  assert.equal('statusUnavailable' in status && status.statusUnavailable, true,
    'An unavailable status scan must not look like a successful clean scan');
});

test('server bridge: handleGetWorkspaceGitStatus enumerates newly untracked dir grandchildren as individual files', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-git-grandchild-'));
  try {
    execSync('git init', { cwd: tempDir, stdio: 'ignore' });
    execSync('git config user.email "test@example.com"', { cwd: tempDir, stdio: 'ignore' });
    execSync('git config user.name "Test User"', { cwd: tempDir, stdio: 'ignore' });

    fs.writeFileSync(path.join(tempDir, 'root.txt'), 'committed');
    execSync('git add root.txt', { cwd: tempDir, stdio: 'ignore' });
    execSync('git commit -m "init"', { cwd: tempDir, stdio: 'ignore' });

    // Create untracked nested directory with grandchild
    const deepDir = path.join(tempDir, 'parent', 'child');
    fs.mkdirSync(deepDir, { recursive: true });
    fs.writeFileSync(path.join(deepDir, 'grandchild.txt'), 'untracked nested file');

    const status = await handleGetWorkspaceGitStatus({
      payload: { workingDirectory: tempDir },
    });

    assert.strictEqual(status.isRepo, true);
    assert.ok(
      status.untrackedFiles.includes('parent/child/grandchild.txt'),
      'Should include grandchild file directly rather than parent/ directory'
    );
    assert.strictEqual(
      status.untrackedFiles.includes('parent/'),
      false,
      'Should not include parent/ directory token'
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('server bridge: handleGetWorkspaceGitStatus consumes extra rename token, keeps destination, and parses following entry', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-git-rename-'));
  try {
    execSync('git init', { cwd: tempDir, stdio: 'ignore' });
    execSync('git config user.email "test@example.com"', { cwd: tempDir, stdio: 'ignore' });
    execSync('git config user.name "Test User"', { cwd: tempDir, stdio: 'ignore' });

    fs.writeFileSync(path.join(tempDir, 'a_orig.txt'), 'orig a');
    fs.writeFileSync(path.join(tempDir, 'z_follower.txt'), 'follower z');
    execSync('git add .', { cwd: tempDir, stdio: 'ignore' });
    execSync('git commit -m "init"', { cwd: tempDir, stdio: 'ignore' });

    // Git rename
    execSync('git mv a_orig.txt a_renamed.txt', { cwd: tempDir, stdio: 'ignore' });
    // Modify follower
    fs.writeFileSync(path.join(tempDir, 'z_follower.txt'), 'follower modified');

    const status = await handleGetWorkspaceGitStatus({
      payload: { workingDirectory: tempDir },
    });

    assert.strictEqual(status.isRepo, true);
    // Destination kept in modifiedFiles
    assert.ok(status.modifiedFiles.includes('a_renamed.txt'), 'modifiedFiles should include rename destination');
    // Original path consumed and not present
    assert.strictEqual(status.modifiedFiles.includes('a_orig.txt'), false, 'Source path should not be in modifiedFiles');
    assert.strictEqual(status.addedFiles.includes('a_orig.txt'), false, 'Source path should not be in addedFiles');
    assert.strictEqual(status.untrackedFiles.includes('a_orig.txt'), false, 'Source path should not be in untrackedFiles');
    // Following entry correctly parsed
    assert.ok(status.modifiedFiles.includes('z_follower.txt'), 'Following entry should be parsed cleanly');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('server bridge: handleGetWorkspaceGitStatus preserves leading/trailing whitespace and Unicode', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-git-unicode-'));
  try {
    execSync('git init', { cwd: tempDir, stdio: 'ignore' });
    execSync('git config user.email "test@example.com"', { cwd: tempDir, stdio: 'ignore' });
    execSync('git config user.name "Test User"', { cwd: tempDir, stdio: 'ignore' });

    const spacedName = '  spaced file  .txt';
    const unicodeName = 'sub/日本語 unicode.txt';
    fs.mkdirSync(path.join(tempDir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, spacedName), 'spaced');
    fs.writeFileSync(path.join(tempDir, unicodeName), 'unicode');

    const status = await handleGetWorkspaceGitStatus({
      payload: { workingDirectory: tempDir },
    });

    assert.strictEqual(status.isRepo, true);
    assert.ok(
      status.untrackedFiles.includes(spacedName),
      `untrackedFiles should include '${spacedName}' with exact whitespace`
    );
    assert.ok(
      status.untrackedFiles.includes('sub/日本語 unicode.txt'),
      'untrackedFiles should include Unicode path without octal escaping'
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('server bridge: handleGetWorkspaceGitStatus nested workspace rebases paths and excludes siblings', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-git-nested-'));
  try {
    execSync('git init', { cwd: tempDir, stdio: 'ignore' });
    execSync('git config user.email "test@example.com"', { cwd: tempDir, stdio: 'ignore' });
    execSync('git config user.name "Test User"', { cwd: tempDir, stdio: 'ignore' });

    const wsDir = path.join(tempDir, 'app_sub');
    const siblingDir = path.join(tempDir, 'sibling_sub');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });

    // File in root
    fs.writeFileSync(path.join(tempDir, 'repo_root.txt'), 'root');
    // File in sibling
    fs.writeFileSync(path.join(siblingDir, 'sibling.txt'), 'sibling');
    // File inside workspace
    fs.writeFileSync(path.join(wsDir, 'inside.txt'), 'inside');
    // Nested file inside workspace
    const nestedInWs = path.join(wsDir, 'nested');
    fs.mkdirSync(nestedInWs, { recursive: true });
    fs.writeFileSync(path.join(nestedInWs, 'deep.txt'), 'deep inside');

    // Query status with targetCwd = wsDir
    const status = await handleGetWorkspaceGitStatus({
      payload: { workingDirectory: wsDir },
    });

    assert.strictEqual(status.isRepo, true);
    // Inside workspace paths rebased relative to wsDir
    assert.ok(status.untrackedFiles.includes('inside.txt'), 'Should include inside.txt relative to wsDir');
    assert.ok(status.untrackedFiles.includes('nested/deep.txt'), 'Should include nested/deep.txt relative to wsDir');
    // Outside paths excluded
    assert.strictEqual(
      status.untrackedFiles.some((f) => f.includes('sibling') || f.includes('repo_root')),
      false,
      'Sibling and root paths outside workspace must be excluded'
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('server bridge: handleGetWorkspaceGitStatus classifies merge conflicts in modifiedFiles', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-git-conflict-'));
  try {
    execSync('git init', { cwd: tempDir, stdio: 'ignore' });
    execSync('git config user.email "test@example.com"', { cwd: tempDir, stdio: 'ignore' });
    execSync('git config user.name "Test User"', { cwd: tempDir, stdio: 'ignore' });

    fs.writeFileSync(path.join(tempDir, 'conflict.txt'), 'base\n');
    execSync('git add conflict.txt', { cwd: tempDir, stdio: 'ignore' });
    execSync('git commit -m "base"', { cwd: tempDir, stdio: 'ignore' });

    execSync('git checkout -b branch1', { cwd: tempDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(tempDir, 'conflict.txt'), 'branch1 change\n');
    execSync('git commit -am "b1"', { cwd: tempDir, stdio: 'ignore' });

    execSync('git checkout master || git checkout main', { cwd: tempDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(tempDir, 'conflict.txt'), 'main change\n');
    execSync('git commit -am "main"', { cwd: tempDir, stdio: 'ignore' });

    try {
      execSync('git merge branch1', { cwd: tempDir, stdio: 'ignore' });
    } catch {}

    const status = await handleGetWorkspaceGitStatus({
      payload: { workingDirectory: tempDir },
    });

    assert.strictEqual(status.isRepo, true);
    assert.ok(
      status.modifiedFiles.includes('conflict.txt'),
      'Merge conflict (UU) must be classified in modifiedFiles'
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('server bridge: handleCreateWorkspaceDir creates a folder in workspace root', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-mkdir-'));
  try {
    const entry = handleCreateWorkspaceDir({
      payload: {
        workingDirectory: tempDir,
        name: 'test-folder',
      },
    });

    assert.strictEqual(entry.name, 'test-folder');
    assert.strictEqual(entry.relativePath, 'test-folder');
    assert.strictEqual(entry.isDir, true);
    assert.strictEqual(fs.existsSync(path.join(tempDir, 'test-folder')), true);
    assert.strictEqual(fs.statSync(path.join(tempDir, 'test-folder')).isDirectory(), true);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('server bridge: handleCreateWorkspaceDir rejects empty or whitespace name', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-mkdir-err-'));
  try {
    assert.throws(
      () => handleCreateWorkspaceDir({ payload: { workingDirectory: tempDir, name: '' } }),
      /Folder name must be a non-empty string/i
    );
    assert.throws(
      () => handleCreateWorkspaceDir({ payload: { workingDirectory: tempDir, name: '   ' } }),
      /Folder name must be a non-empty string/i
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('server bridge: handleCreateWorkspaceDir rejects traversal segments and path separators', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-mkdir-trav-'));
  try {
    // 1. .. traversal
    assert.throws(
      () => handleCreateWorkspaceDir({ payload: { workingDirectory: tempDir, name: '..' } }),
      /traversal|separator|invalid/i
    );
    // 2. nested slash / traversal
    assert.throws(
      () => handleCreateWorkspaceDir({ payload: { workingDirectory: tempDir, name: '../escaped' } }),
      /traversal|separator|invalid/i
    );
    // 3. forward slash
    assert.throws(
      () => handleCreateWorkspaceDir({ payload: { workingDirectory: tempDir, name: 'sub/dir' } }),
      /separator|invalid/i
    );
    // 4. backslash
    assert.throws(
      () => handleCreateWorkspaceDir({ payload: { workingDirectory: tempDir, name: 'sub\\dir' } }),
      /separator|invalid/i
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('server bridge: handleCreateWorkspaceDir rejects existing destinations without corrupting data', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-mkdir-exist-'));
  try {
    const existingFolder = path.join(tempDir, 'existing-folder');
    fs.mkdirSync(existingFolder);
    const existingFileInFolder = path.join(existingFolder, 'file.txt');
    fs.writeFileSync(existingFileInFolder, 'untouched data');

    assert.throws(
      () => handleCreateWorkspaceDir({ payload: { workingDirectory: tempDir, name: 'existing-folder' } }),
      /already exists/i
    );

    // Existing data must remain untouched
    assert.strictEqual(fs.existsSync(existingFileInFolder), true);
    assert.strictEqual(fs.readFileSync(existingFileInFolder, 'utf8'), 'untouched data');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

// S2.1: Recursive deletion of directory and nested contents with valid confirmation
test('server bridge S2.1: handleDeleteWorkspaceDir recursively deletes folder with nested files when confirmed', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-rmdir-valid-'));
  try {
    const targetFolder = path.join(tempDir, 'to-delete');
    const nestedSubdir = path.join(targetFolder, 'nested-sub');
    fs.mkdirSync(nestedSubdir, { recursive: true });
    fs.writeFileSync(path.join(targetFolder, 'root-file.txt'), 'file1');
    fs.writeFileSync(path.join(nestedSubdir, 'child-file.txt'), 'file2');

    const siblingFolder = path.join(tempDir, 'sibling-folder');
    fs.mkdirSync(siblingFolder);
    fs.writeFileSync(path.join(siblingFolder, 'sibling-file.txt'), 'keep me');

    const result = handleDeleteWorkspaceDir({
      payload: {
        workingDirectory: tempDir,
        name: 'to-delete',
        confirmationName: 'to-delete',
      },
    });

    assert.strictEqual(result.success, true);
    assert.strictEqual(result.name, 'to-delete');
    assert.strictEqual(fs.existsSync(targetFolder), false, 'Target folder must be completely deleted');
    assert.strictEqual(fs.existsSync(siblingFolder), true, 'Sibling folder must remain untouched');
    assert.strictEqual(
      fs.readFileSync(path.join(siblingFolder, 'sibling-file.txt'), 'utf8'),
      'keep me',
      'Sibling files must remain intact'
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

// S2.2: Rejects when confirmation name does not match
test('server bridge S2.2: handleDeleteWorkspaceDir rejects when confirmationName does not match name', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-rmdir-mismatch-'));
  try {
    const targetFolder = path.join(tempDir, 'protected-folder');
    fs.mkdirSync(targetFolder);
    const secretFile = path.join(targetFolder, 'data.txt');
    fs.writeFileSync(secretFile, 'preserve this data');

    assert.throws(
      () => {
        handleDeleteWorkspaceDir({
          payload: {
            workingDirectory: tempDir,
            name: 'protected-folder',
            confirmationName: 'wrong-name',
          },
        });
      },
      /confirmation.*match/i,
      'Must reject when confirmation name does not match'
    );

    assert.strictEqual(fs.existsSync(targetFolder), true);
    assert.strictEqual(fs.existsSync(secretFile), true);
    assert.strictEqual(fs.readFileSync(secretFile, 'utf8'), 'preserve this data');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

// S2.3: Rejects missing workingDirectory (no fallback to active cwd or process.cwd)
test('server bridge S2.3: handleDeleteWorkspaceDir requires explicit workingDirectory and rejects empty/omitted parent', () => {
  assert.throws(
    () => {
      handleDeleteWorkspaceDir({
        payload: {
          name: 'some-folder',
          confirmationName: 'some-folder',
        },
      });
    },
    /workingDirectory|parent/i,
    'Must reject missing workingDirectory'
  );

  assert.throws(
    () => {
      handleDeleteWorkspaceDir({
        payload: {
          workingDirectory: '   ',
          name: 'some-folder',
          confirmationName: 'some-folder',
        },
      });
    },
    /workingDirectory|parent/i,
    'Must reject whitespace workingDirectory'
  );
});

// S2.3: Rejects missing or non-directory parent
test('server bridge S2.3: handleDeleteWorkspaceDir rejects non-existent parent or parent that is a file', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-rmdir-parent-'));
  try {
    const dummyFile = path.join(tempDir, 'file.txt');
    fs.writeFileSync(dummyFile, 'not a dir');

    assert.throws(
      () => {
        handleDeleteWorkspaceDir({
          payload: {
            workingDirectory: path.join(tempDir, 'non-existent-parent'),
            name: 'sub',
            confirmationName: 'sub',
          },
        });
      },
      /not exist/i
    );

    assert.throws(
      () => {
        handleDeleteWorkspaceDir({
          payload: {
            workingDirectory: dummyFile,
            name: 'sub',
            confirmationName: 'sub',
          },
        });
      },
      /not a directory/i
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

// S2.3: Rejects invalid names, traversal, and path separators
test('server bridge S2.3: handleDeleteWorkspaceDir rejects path separators, traversal, and invalid characters', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-rmdir-invalid-'));
  try {
    // 1. Empty name
    assert.throws(
      () => handleDeleteWorkspaceDir({ payload: { workingDirectory: tempDir, name: '', confirmationName: '' } }),
      /non-empty/i
    );
    // 2. Traversal ..
    assert.throws(
      () => handleDeleteWorkspaceDir({ payload: { workingDirectory: tempDir, name: '..', confirmationName: '..' } }),
      /traversal|separator|invalid/i
    );
    // 3. Embedded traversal
    assert.throws(
      () => handleDeleteWorkspaceDir({ payload: { workingDirectory: tempDir, name: '../escaped', confirmationName: '../escaped' } }),
      /traversal|separator|invalid/i
    );
    // 4. Forward slash
    assert.throws(
      () => handleDeleteWorkspaceDir({ payload: { workingDirectory: tempDir, name: 'sub/dir', confirmationName: 'sub/dir' } }),
      /separator|invalid/i
    );
    // 5. Backslash
    assert.throws(
      () => handleDeleteWorkspaceDir({ payload: { workingDirectory: tempDir, name: 'sub\\dir', confirmationName: 'sub\\dir' } }),
      /separator|invalid/i
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

// S2.3: Rejects when target is not a directory or target is missing
test('server bridge S2.3: handleDeleteWorkspaceDir rejects when target does not exist or target is a file', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-rmdir-target-'));
  try {
    const regularFile = path.join(tempDir, 'regular.txt');
    fs.writeFileSync(regularFile, 'just a file');

    // Missing target
    assert.throws(
      () => {
        handleDeleteWorkspaceDir({
          payload: {
            workingDirectory: tempDir,
            name: 'does-not-exist',
            confirmationName: 'does-not-exist',
          },
        });
      },
      /not exist/i
    );

    // File target
    assert.throws(
      () => {
        handleDeleteWorkspaceDir({
          payload: {
            workingDirectory: tempDir,
            name: 'regular.txt',
            confirmationName: 'regular.txt',
          },
        });
      },
      /not a directory/i
    );
    assert.strictEqual(fs.existsSync(regularFile), true, 'File must not be deleted');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

// S2.3: Rejects target symlink/junction and preserves external symlink targets
test('server bridge S2.3: handleDeleteWorkspaceDir rejects symlink/junction target and preserves external symlink target contents', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-rmdir-symlink-'));
  try {
    const externalDir = path.join(tempDir, 'external-dir');
    fs.mkdirSync(externalDir);
    fs.writeFileSync(path.join(externalDir, 'external-file.txt'), 'precious external data');

    const folderToDelete = path.join(tempDir, 'folder-to-delete');
    fs.mkdirSync(folderToDelete);
    fs.writeFileSync(path.join(folderToDelete, 'local-file.txt'), 'local file');

    const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';

    // 1. Target itself is a symlink/junction -> MUST be rejected
    const targetSymlink = path.join(tempDir, 'symlink-target');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(externalDir, targetSymlink, symlinkType);
      symlinkCreated = true;
    } catch {
      // If OS environment does not permit symlink/junction creation, skip symlink creation check
    }

    if (symlinkCreated) {
      assert.throws(
        () => {
          handleDeleteWorkspaceDir({
            payload: {
              workingDirectory: tempDir,
              name: 'symlink-target',
              confirmationName: 'symlink-target',
            },
          });
        },
        /symbolic link|junction/i,
        'Must reject deletion of symlink/junction target'
      );
      assert.strictEqual(fs.existsSync(path.join(externalDir, 'external-file.txt')), true);
    }

    // 2. Symlink inside folderToDelete pointing to externalDir
    // Deleting folderToDelete must delete the symlink without deleting externalDir contents!
    const internalSymlink = path.join(folderToDelete, 'symlink-inside');
    try {
      fs.symlinkSync(externalDir, internalSymlink, symlinkType);
    } catch {}

    const delResult = handleDeleteWorkspaceDir({
      payload: {
        workingDirectory: tempDir,
        name: 'folder-to-delete',
        confirmationName: 'folder-to-delete',
      },
    });

    assert.strictEqual(delResult.success, true);
    assert.strictEqual(fs.existsSync(folderToDelete), false);
    // External directory and its files must be completely untouched!
    assert.strictEqual(fs.existsSync(externalDir), true);
    assert.strictEqual(
      fs.readFileSync(path.join(externalDir, 'external-file.txt'), 'utf8'),
      'precious external data',
      'External symlink target contents must be completely preserved!'
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('server bridge: create branch with leaveChangesInBase stashes changes, and switching back automatically restores them', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-branch-stash-'));
  try {
    execSync('git init -b main', { cwd: tempDir, stdio: 'ignore' });
    execSync('git config user.email "test@example.com"', { cwd: tempDir, stdio: 'ignore' });
    execSync('git config user.name "Test User"', { cwd: tempDir, stdio: 'ignore' });

    fs.writeFileSync(path.join(tempDir, 'initial.txt'), 'hello main');
    execSync('git add .', { cwd: tempDir, stdio: 'ignore' });
    execSync('git commit -m "initial commit"', { cwd: tempDir, stdio: 'ignore' });

    // Make an uncommitted change on main
    fs.writeFileSync(path.join(tempDir, 'wip.txt'), 'work in progress on main');

    // Create a new branch and choose leaveChangesInBase: true
    const createRes = handleCreateWorkspaceBranch({
      payload: {
        workingDirectory: tempDir,
        name: 'feat/new-isolated-feature',
        leaveChangesInBase: true,
      },
    });

    assert.strictEqual(createRes.success, true);
    assert.strictEqual(createRes.branch, 'feat/new-isolated-feature');

    // New branch must be clean and not have wip.txt
    assert.strictEqual(fs.existsSync(path.join(tempDir, 'wip.txt')), false, 'New branch must start clean without uncommitted WIP');

    // Now switch back to main
    const switchRes = handleSwitchWorkspaceBranch({
      payload: {
        workingDirectory: tempDir,
        branch: 'main',
      },
    });

    assert.strictEqual(switchRes.success, true);
    assert.strictEqual(switchRes.branch, 'main');

    // The WIP file that was left in the base branch must be automatically restored!
    assert.strictEqual(fs.existsSync(path.join(tempDir, 'wip.txt')), true, 'WIP file must be automatically restored on main');
    assert.strictEqual(
      fs.readFileSync(path.join(tempDir, 'wip.txt'), 'utf8'),
      'work in progress on main'
    );

    // Now switch again to feat/new-isolated-feature:
    // main's uncommitted changes must be auto-stashed, leaving feat/new-isolated-feature clean!
    const switchAgain = handleSwitchWorkspaceBranch({
      payload: {
        workingDirectory: tempDir,
        branch: 'feat/new-isolated-feature',
      },
    });
    assert.strictEqual(switchAgain.success, true);
    assert.strictEqual(fs.existsSync(path.join(tempDir, 'wip.txt')), false, 'Branch must remain clean when switching from main with uncommitted changes');

    // And returning to main restores wip.txt again!
    const returnToMain = handleSwitchWorkspaceBranch({
      payload: {
        workingDirectory: tempDir,
        branch: 'main',
      },
    });
    assert.strictEqual(returnToMain.success, true);
    assert.strictEqual(fs.existsSync(path.join(tempDir, 'wip.txt')), true, 'wip.txt must be restored once more when returning to main');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
