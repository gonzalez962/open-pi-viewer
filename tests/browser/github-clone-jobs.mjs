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

async function withViewer(run) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const jobs = [];
  const calls = [];
  const errors = [];
  const unexpected = [];
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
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
          case list: return route.fulfill({ json: { result: jobs } });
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
    await page.goto(origin);
    await run({ page, jobs, calls });
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpected, []);
  } finally {
    await context.close();
  }
}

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
  await page.waitForResponse(response => response.url() === `${origin}/api/ipc`
    && response.request().method() === 'POST' && response.request().postDataJSON().cmd === list);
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
}));

test('Close keeps finished clone activity dismissed after a reload', () => withViewer(async ({ page, jobs }) => {
  jobs.push({ id: 'dismissed-job', repository, status: 'failed' });
  await indicator(page).click();
  await expectVisible(jobRow(page, repository), 'the finished job is visible before Close');
  await closeActivity(page).click();
  await indicator(page).waitFor({ state: 'hidden' });

  const isListResponse = response => response.url() === `${origin}/api/ipc`
    && response.request().method() === 'POST' && response.request().postDataJSON().cmd === list;
  const listed = page.waitForResponse(isListResponse);
  await page.reload();
  assert.deepEqual(await (await listed).json(), { result: jobs }, 'the server still returns the dismissed job');
  await page.waitForResponse(isListResponse); // The first poll had time to update the UI.
  assert.equal(await indicator(page).count(), 0, 'Close keeps the icon hidden after reload');

  jobs.push({ id: 'new-job', repository: 'acme/new-repo', status: 'running' });
  await indicator(page).click();
  await expectVisible(jobRow(page, 'acme/new-repo'), 'a new running clone brings the icon back');
  assert.equal(await jobRow(page, repository).count(), 0, 'older dismissed activity stays hidden');
}));
