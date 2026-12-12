import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const origin = 'https://viewer.test';
const base = '/workspace/clones';
const repository = 'acme/tools';
const destination = `${base}/${repository}`;
const start = 'start_github_clone_job';
const list = 'list_github_clone_jobs';
const cancel = 'cancel_github_clone_job';
const nativeClone = 'clone_github_repository';
const payload = { repository: `https://github.com/${repository}`, parentPath: base };
let browser, js, css;

before(async () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const { outputFiles } = await build({
    absWorkingDir: root,
    tsconfig: 'tsconfig.app.json',
    stdin: {
      loader: 'tsx', resolveDir: root,
      contents: `
        import { createRoot } from 'react-dom/client';
        import { App } from '@app/App';
        import '@infra/web-ipc-client';
        import '@shared/styles/base.css';
        import '@shared/styles/tokens.css';
        import '@app/app.css';
        import '@features/projects/projects.css';
        createRoot(document.getElementById('root')).render(<App />);
      `,
    },
    bundle: true,
    write: false,
    outfile: 'fixture.js',
  });
  js = outputFiles.find(file => file.path.endsWith('.js')).text;
  css = outputFiles.find(file => file.path.endsWith('.css')).text;
  browser = await chromium.launch();
});

after(async () => { await browser?.close(); });

async function withViewer(run, { controlled = false, initialJobs = [], holdFirstList = false, failLists = false } = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const jobs = [...initialJobs];
  const calls = [];
  const errors = [];
  const unexpected = [];
  const firstList = Promise.withResolvers();
  let listCount = 0;
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    if (controlled) await installCloneClock(page);
    await context.route('**/*', route => {
      const request = route.request();
      const { origin: requestOrigin, pathname } = new URL(request.url());
      if (requestOrigin === origin && request.method() === 'POST' && pathname === '/api/ipc') {
        const { cmd: command, args } = request.postDataJSON();
        calls.push({ command, args });
        switch (command) {
          case 'get_github_auth_status': return route.fulfill({ json: { result: { installed: false, authenticated: false } } });
          case 'get_github_credential_status': return route.fulfill({ json: { result: { configured: false } } });
          case 'get_custom_providers': return route.fulfill({ json: { result: { providers: {} } } });
          case 'list_worktrees': return route.fulfill({ json: { result: { worktrees: [] } } });
          case start: {
            const id = `job-${jobs.length + 1}`;
            jobs.push({ id, repository: new URL(args.payload.repository).pathname.slice(1), status: 'running' });
            return route.fulfill({ json: { result: { id } } });
          }
          case list: {
            const json = failLists ? { error: 'Fixture list failure' } : { result: [...jobs] };
            if (++listCount === 1 && holdFirstList) {
              return firstList.promise.then(() => route.fulfill({ json }));
            }
            return route.fulfill({ json });
          }
          case cancel: {
            // T2 accepts the request but leaves the job running until cleanup settles.
            const cancelled = jobs.some(row => row.id === args.payload.id && row.status === 'running');
            return route.fulfill({ json: { result: { cancelled } } });
          }
          case nativeClone: return route.fulfill({ json: { error: 'Legacy clone IPC used in web fixture' } });
          default: return route.fulfill({ json: { result: [] } });
        }
      }
      if (requestOrigin === origin && request.method() === 'GET') {
        switch (pathname) {
          case '/': return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script defer src="/fixture.js"></script></html>' });
          case '/fixture.css': return route.fulfill({ contentType: 'text/css', body: css });
          case '/fixture.js': return route.fulfill({ contentType: 'text/javascript', body: js });
          case '/api/download/availability': return route.fulfill({ json: { available: false } });
        }
      }
      unexpected.push(route.request().url());
      return route.abort();
    });
    await page.addInitScript(({ base }) => {
      // Keep initial project state across reloads just as the viewer would.
      if (!localStorage.getItem('pi_viewer_projects')) {
        localStorage.setItem('pi_viewer_projects', JSON.stringify({
          projects: [{ id: 'fixture', path: '/workspace/existing', customName: 'Existing project', createdAt: '2026-01-01', lastOpenedAt: '2026-01-01' }],
          activeProjectId: 'fixture',
        }));
      }
      localStorage.setItem('pi_viewer_ui_preferences', JSON.stringify({ language: 'en', defaultProjectsDirectory: base }));
    }, { base });
    const mounted = controlled && page.waitForRequest(request => request.method() === 'POST'
      && request.url() === `${origin}/api/ipc` && request.postDataJSON().cmd === list);
    await page.goto(origin);
    await mounted;
    await run({ page, jobs, calls, releaseFirstList: firstList.resolve, recoverLists: () => { failLists = false; } });
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpected, []);
  } finally {
    firstList.resolve();
    await context.close();
  }
}

const fastInterval = 2_000;
const idleInterval = 60_000;

async function installCloneClock(page) {
  const time = new Date('2026-01-01T00:00:00Z');
  await page.clock.install({ time });
  await page.clock.pauseAt(new Date(time.getTime() + 1_000));
  await page.addInitScript(list => {
    let hidden = false;
    Object.defineProperties(document, {
      hidden: { get: () => hidden },
      visibilityState: { get: () => hidden ? 'hidden' : 'visible' },
    });
    window.setCloneFixtureHidden = value => {
      hidden = value;
      document.dispatchEvent(new Event('visibilitychange'));
    };
    // Count at the fetch boundary, before the test host routes the HTTP request.
    // Track body consumption so each next clock tick starts after IPC settles.
    const reads = window.cloneFixtureListReads = [];
    const fetch = window.fetch.bind(window);
    window.fetch = async (url, init) => {
      if (url !== '/api/ipc' || JSON.parse(init.body).cmd !== list) return fetch(url, init);
      const read = Promise.withResolvers();
      reads.push(read.promise);
      const response = await fetch(url, init);
      const json = response.json.bind(response);
      response.json = async () => {
        try { return await json(); }
        finally { read.resolve(); }
      };
      return response;
    };
  }, list);
}

async function settledListCount(page) {
  return page.evaluate(async () => {
    const reads = window.cloneFixtureListReads.slice();
    await Promise.all(reads);
    // Let the response's promise continuations finish before moving the clock.
    await new Promise(resolve => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        channel.port2.close();
        resolve();
      };
      channel.port2.postMessage(null);
    });
    return reads.length;
  });
}

async function advanceCloneClock(page, intervals) {
  let count;
  for (let step = 0; step < intervals; step++) {
    await page.clock.runFor(fastInterval);
    count = await settledListCount(page);
  }
  return count;
}

async function pollAfterIdleInterval(page) {
  const settled = await settledListCount(page);
  await page.clock.runFor(idleInterval);
  assert.equal(await settledListCount(page), settled + 1, 'the next idle list should settle');
}

const setHidden = (page, hidden) => page.evaluate(value => window.setCloneFixtureHidden(value), hidden);

const cloneDialog = page => page.getByRole('dialog', { name: 'Clone GitHub Repository' });
const project = (page, name) => page.getByRole('button', { name, exact: true });

async function fillClone(page) {
  await page.getByRole('button', { name: 'Clone GitHub repository', exact: true }).click();
  const modal = cloneDialog(page);
  await modal.getByRole('tab', { name: 'Public', exact: true }).click();
  await modal.getByRole('textbox', { name: 'Repository', exact: true }).fill(repository);
  return modal;
}

async function submitClone(page) {
  const modal = await fillClone(page);
  await modal.locator('button[type="submit"]').click();
  return modal;
}

const activity = page => page.getByRole('dialog', { name: 'GitHub clone activity' });
const indicator = page => page.getByRole('banner').getByRole('button', { name: 'GitHub clone activity' });
const closeActivity = page => activity(page).locator('footer').getByRole('button', { name: 'Close' });
const jobRow = (page, repository) => activity(page).getByRole('listitem').filter({ hasText: repository });
const jobState = (page, state) => activity(page).getByText(state).first();

async function expectVisible(locator, message) {
  assert.equal(await locator.waitFor({ state: 'visible' }).then(() => true, () => false), true, message);
}

test('S1.1: empty and terminal-only lists poll at 60 seconds even when hidden', async () => {
  const observations = {};
  for (const [state, initialJobs] of [
    ['empty', []],
    ['terminal', [{ id: 'finished', repository: 'acme/old', status: 'cancelled' }]],
  ]) {
    for (const hidden of [false, true]) {
      await withViewer(async ({ page }) => {
        const mounted = await settledListCount(page);
        assert.equal(mounted, 1, 'start from one settled list');
        await page.clock.runFor(1_000);
        // Hiding partway through idle must not move the deadline from the response.
        if (hidden) await setHidden(page, true);
        const remaining = idleInterval - 1_000 - 1;
        await advanceCloneClock(page, Math.floor(remaining / fastInterval));
        await page.clock.runFor(remaining % fastInterval);
        const beforeDeadline = await settledListCount(page);
        await page.clock.runFor(1);
        const atDeadline = await settledListCount(page);
        observations[`${state}-${hidden ? 'hidden' : 'visible'}`] = { beforeDeadline: beforeDeadline - mounted, atDeadline: atDeadline - beforeDeadline };
      }, { controlled: true, initialJobs });
    }
  }
  const expected = { beforeDeadline: 0, atDeadline: 1 };
  assert.deepEqual(observations, {
    'empty-visible': expected,
    'empty-hidden': expected,
    'terminal-visible': expected,
    'terminal-hidden': expected,
  }, 'idle list requests through 59,999 ms and at 60,000 ms from the settled response');
});

test('S1.1: idle lists slow down, discover another tab’s clone, and resume fast updates', async () => {
  const observations = {};
  for (const [state, initialJobs] of [
    ['empty', []],
    ['terminal', [{ id: 'finished', repository: 'acme/old', status: 'cancelled' }]],
  ]) {
    await withViewer(async ({ page, jobs }) => {
      const mounted = await settledListCount(page);
      const idle = await advanceCloneClock(page, 3);
      jobs.push({ id: 'other-tab', repository, status: 'running' });
      // Allow several minutes of virtual time for rediscovery without fixing an idle interval.
      let discovered = idle;
      for (let step = 0; step < 120 && discovered === idle; step++) {
        discovered = await advanceCloneClock(page, 1);
      }
      await indicator(page).click();
      await expectVisible(jobRow(page, repository).getByText('Running', { exact: true }), 'idle polling should discover a clone started in another tab');
      const active = await advanceCloneClock(page, 3);
      observations[state] = { idleListCalls: idle - mounted, activeListCalls: active - discovered };
    }, { controlled: true, initialJobs });
  }
  assert.ok(Object.values(observations).every(({ idleListCalls, activeListCalls }) => idleListCalls < 3 && activeListCalls === 3),
    `empty and terminal-only lists should make fewer than 3 requests in 3 fast intervals; active lists should make 3: ${JSON.stringify(observations)}`);
});

test('S1.2: hidden and failed requests slow down; returning to visible refreshes promptly', async () => {
  const observations = {};
  for (const state of ['hidden', 'failed']) {
    await withViewer(async ({ page, recoverLists }) => {
      const mounted = await settledListCount(page);
      if (state === 'hidden') await setHidden(page, true);
      const slower = await advanceCloneClock(page, 3);
      if (state === 'failed') {
        recoverLists();
        await setHidden(page, true);
      }
      const beforeVisible = await settledListCount(page);
      await setHidden(page, false);
      const visible = await settledListCount(page);
      observations[state] = { listCalls: slower - mounted, visibleRefreshes: visible - beforeVisible };
    }, {
      controlled: true,
      initialJobs: [{ id: 'active', repository, status: 'running' }],
      failLists: state === 'failed',
    });
  }
  assert.ok(Object.values(observations).every(({ listCalls, visibleRefreshes }) => listCalls < 3 && visibleRefreshes === 1),
    `hidden and failed lists should make fewer than 3 requests in 3 fast intervals and refresh once upon visibility: ${JSON.stringify(observations)}`);
});

test('S1.3: two accepted clones coalesce into one prompt refresh after a held list', () => withViewer(async ({ page, calls, releaseFirstList }) => {
  for (let clone = 0; clone < 2; clone++) {
    const modal = await submitClone(page);
    await modal.waitFor({ state: 'hidden' });
  }
  assert.deepEqual(calls.filter(call => call.command === start), [
    { command: start, args: { payload } },
    { command: start, args: { payload } },
  ]);
  const whileHeld = await page.evaluate(() => window.cloneFixtureListReads.length);
  releaseFirstList();
  await settledListCount(page);
  const afterRelease = await settledListCount(page);
  assert.deepEqual({ whileHeld, afterRelease }, { whileHeld: 1, afterRelease: 2 },
    'list IPC must not overlap and must follow up once without waiting for the next poll');
}, { controlled: true, holdFirstList: true }));

test('S3.1: web modal previews the owner/repository path below the base', () => withViewer(async ({ page, calls }) => {
  const modal = await fillClone(page);
  const preview = modal.getByText(destination, { exact: false });
  await expectVisible(preview, `modal should preview ${destination}`);
  const input = modal.getByRole('textbox', { name: 'Repository', exact: true });
  await input.fill('https://github.com/other/tools.git');
  await expectVisible(modal.getByText(`${base}/other/tools`, { exact: false }), 'preview should use the entered GitHub owner and strip .git');
  const directory = modal.getByRole('textbox', { name: 'Destination directory', exact: true });
  await directory.fill('/workspace/public/../clones');
  await expectVisible(modal.getByText('/workspace/clones/other/tools', { exact: false }), 'preview should resolve POSIX parent segments');
  await directory.fill(String.raw`C:\workspace\public\..\clones`);
  await expectVisible(modal.getByText(String.raw`C:\workspace\clones\other\tools`, { exact: false }), 'preview should resolve Windows parent segments');
  await directory.fill('public/../clones');
  assert.equal(await modal.getByText(/Final destination:/).count(), 0, 'relative base depends on the server working directory');
  await directory.fill(base);
  await input.fill('invalid');
  assert.equal(await modal.getByText(`${base}/other/tools`, { exact: false }).count(), 0);
  assert.deepEqual(calls.filter(call => [start, cancel, nativeClone].includes(call.command)), []);
}));

test('S3.1: acceptance lets the modal close; only completion registers one project, including after reload', () => withViewer(async ({ page, jobs, calls }) => {
  const request = page.waitForRequest(request => request.url() === `${origin}/api/ipc`
    && request.method() === 'POST' && [start, nativeClone].includes(request.postDataJSON().cmd));
  const modal = await submitClone(page);
  assert.deepEqual((await request).postDataJSON(), { cmd: start, args: { payload } }, 'web submit should use background job IPC');
  await modal.waitFor({ state: 'hidden' });
  await indicator(page).click();
  await expectVisible(jobState(page, /^(running|cloning)(?:[.…]+)?$/i), 'accepted clone should appear as running independently of the modal');
  const bounds = await activity(page).boundingBox();
  const viewport = page.viewportSize();
  assert.ok(bounds && viewport);
  assert.ok(Math.abs(bounds.x + bounds.width / 2 - viewport.width / 2) <= 1, 'activity dialog is horizontally centered');
  assert.ok(Math.abs(bounds.y + bounds.height / 2 - viewport.height / 2) <= 1, 'activity dialog is vertically centered');
  assert.deepEqual(calls.filter(call => call.command === start || call.command === nativeClone), [{ command: start, args: { payload } }]);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, 'running');
  assert.deepEqual(calls.filter(call => call.command === cancel), []);
  assert.equal(await project(page, 'tools').count(), 0);

  const projectSave = page.waitForRequest(request => request.url() === `${origin}/api/ipc`
    && request.method() === 'POST' && request.postDataJSON().cmd === 'update_viewer_storage_key'
    && request.postDataJSON().args.payload.key === 'projects');
  jobs[0] = { ...jobs[0], status: 'succeeded', path: destination };
  const saved = (await projectSave).postDataJSON().args.payload.value;
  assert.equal(saved.projects.filter(project => project.path === destination).length, 1);
  await expectVisible(jobState(page, /^(succeeded|completed|success)$/i), 'activity should show completion');
  await expectVisible(activity(page).locator('.settings-toast-success').getByText(`Cloned ${repository}.`, { exact: true }), 'completion should use the shared success toast inside the dialog');
  await project(page, 'tools').waitFor();
  assert.equal(await project(page, 'tools').count(), 1);
  const listCalls = calls.filter(call => call.command === list).length;
  const projectSaves = () => calls.filter(call => call.command === 'update_viewer_storage_key' && call.args.payload.key === 'projects').length;
  assert.equal(projectSaves(), 1);
  await page.keyboard.press('Escape'); // Leave the completed job unacknowledged for reload recovery.
  await activity(page).waitFor({ state: 'hidden' });
  await page.reload();
  await indicator(page).click();
  await expectVisible(jobState(page, /^(succeeded|completed|success)$/i), 'reload should recover the completed job');
  assert.equal(await page.getByText(`Cloned ${repository}.`, { exact: true }).count(), 0);
  assert.ok(calls.filter(call => call.command === list).length > listCalls);
  assert.ok(calls.filter(call => call.command === list).every(call => Object.keys(call.args).length === 0));
  assert.equal(await project(page, 'tools').count(), 1);
  assert.equal(projectSaves(), 1, 'recovering an already registered path does not save the registry again');
}));

test('S3.1: the activity can cancel a running clone and failed or cancelled jobs do not add projects', () => withViewer(async ({ page, jobs, calls }) => {
  jobs.push(
    { id: 'failed-fixture', repository: 'acme/failed-repo', status: 'failed', error: 'Fixture clone failed', cleanupIncomplete: true },
    { id: 'running-fixture', repository, status: 'running' },
  );
  await page.reload();
  await indicator(page).click();
  const failed = jobRow(page, 'acme/failed-repo');
  const running = jobRow(page, repository);
  await expectVisible(failed.getByText('Failed', { exact: true }), 'activity should show the failed clone');
  await expectVisible(failed.getByText(/cleanup incomplete/i), 'failed clone should show incomplete cleanup');
  await expectVisible(running.getByText('Running', { exact: true }), 'activity should recover the running clone');
  await closeActivity(page).click();
  await indicator(page).click();
  assert.equal(await failed.count(), 0, 'Close clears failed jobs but leaves running jobs');
  const cancelButton = running.getByRole('button', { name: `Cancel clone of ${repository}` });
  const response = page.waitForResponse(response => response.url() === `${origin}/api/ipc`
    && response.request().method() === 'POST' && response.request().postDataJSON().cmd === cancel);
  await cancelButton.click();
  assert.deepEqual(await (await response).json(), { result: { cancelled: true } });
  await expectVisible(cancelButton.getByText(/cancelling/i), 'activity should show cancellation is pending');
  assert.equal(await cancelButton.isDisabled(), true);
  assert.equal(await running.getByText('Running', { exact: true }).isVisible(), true);
  assert.equal(await running.getByText('Cancelled', { exact: true }).count(), 0);
  assert.deepEqual(calls.filter(call => call.command === cancel), [{ command: cancel, args: { payload: { id: 'running-fixture' } } }]);

  jobs[1] = { ...jobs[1], status: 'cancelled', cleanupIncomplete: true };
  await expectVisible(running.getByText('Cancelled', { exact: true }), 'activity should show cancellation once settled');
  await expectVisible(running.getByText(/cleanup incomplete/i), 'cancelled clone should show incomplete cleanup');
  assert.equal(await cancelButton.count(), 0);
  assert.equal(await project(page, 'failed-repo').count(), 0);
  assert.equal(await project(page, 'tools').count(), 0);
}));

test('a clone that fails before the first running poll toasts once with the modal closed', () => withViewer(async ({ page, jobs }) => {
  await page.route(`${origin}/api/ipc`, async route => {
    if (route.request().postDataJSON().cmd !== start) return route.fallback();
    jobs.push({ id: 'fast-failure', repository, status: 'failed', error: 'Fixture clone failed' });
    await route.fulfill({ json: { result: { id: 'fast-failure' } } });
  });
  const modal = await submitClone(page);
  await modal.waitFor({ state: 'hidden' });
  const toast = page.getByRole('alert').and(page.locator('.settings-toast-error')).filter({ hasText: `Could not clone ${repository}.` });
  await expectVisible(toast, 'fast failures still produce a toast');
  await toast.getByRole('button').click();
  await pollAfterIdleInterval(page);
  assert.equal(await toast.count(), 0);
  await indicator(page).click();
  await expectVisible(jobRow(page, repository).getByText('Failed', { exact: true }), 'failure remains in activity until Close');
  await page.keyboard.press('Escape');
  await activity(page).waitFor({ state: 'hidden' });
  await indicator(page).click();
  assert.equal(await jobRow(page, repository).count(), 1, 'Escape does not clear finished rows');
  await closeActivity(page).click();
  await indicator(page).waitFor({ state: 'hidden' });
  assert.equal(await project(page, 'tools').count(), 0);
}, { controlled: true }));

test('Close keeps finished clone activity dismissed after a reload', () => withViewer(async ({ page, jobs }) => {
  await settledListCount(page);
  jobs.push({ id: 'dismissed-job', repository, status: 'failed' });
  await pollAfterIdleInterval(page);
  await indicator(page).click();
  await expectVisible(jobRow(page, repository), 'the finished job is visible before Close');
  await closeActivity(page).click();
  await indicator(page).waitFor({ state: 'hidden' });

  const isListResponse = response => response.url() === `${origin}/api/ipc`
    && response.request().method() === 'POST' && response.request().postDataJSON().cmd === list;
  const listed = page.waitForResponse(isListResponse);
  await page.reload();
  assert.deepEqual(await (await listed).json(), { result: jobs }, 'the server still returns the dismissed job');
  await pollAfterIdleInterval(page);
  assert.equal(await indicator(page).count(), 0, 'Close keeps the icon hidden after reload');

  jobs.push({ id: 'new-job', repository: 'acme/new-repo', status: 'running' });
  await pollAfterIdleInterval(page);
  await indicator(page).click();
  await expectVisible(jobRow(page, 'acme/new-repo'), 'a new running clone brings the icon back');
  assert.equal(await jobRow(page, repository).count(), 0, 'older dismissed activity stays hidden');
}, { controlled: true }));
