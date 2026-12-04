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
      const { origin: requestOrigin, pathname } = new URL(route.request().url());
      if (requestOrigin === origin && route.request().method() === 'GET') {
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
    await page.exposeFunction('cloneFixtureInvoke', (command, args) => {
      if ([start, list, cancel, nativeClone].includes(command)) calls.push({ command, args });
      switch (command) {
        case 'get_github_auth_status': return { installed: false, authenticated: false };
        case 'get_custom_providers': return { providers: {} };
        case 'list_worktrees': return { worktrees: [] };
        case start: {
          const id = `job-${jobs.length + 1}`;
          jobs.push({ id, repository: args.payload.repository, status: 'running' });
          return { id };
        }
        case list: return jobs;
        case cancel: {
          const job = jobs.find(row => row.id === args.payload.id && row.status === 'running');
          if (job) job.status = 'cancelled';
          return { cancelled: Boolean(job) };
        }
        case nativeClone: throw new Error('Legacy clone IPC used in web fixture');
        default: return [];
      }
    });
    await page.addInitScript(({ base }) => {
      window.__IS_WEB_IPC__ = true;
      window.isTauri = true;
      window.cloneSubmission = null;
      window.__TAURI_INTERNALS__ = {
        __isWebIpc: true,
        transformCallback: () => 1,
        unregisterCallback() {},
        invoke(command, args = {}) {
          if (command === 'plugin:event|listen') return Promise.resolve(args.handler);
          if (command === 'plugin:event|unlisten') return Promise.resolve(null);
          if (command === 'start_github_clone_job' || command === 'clone_github_repository') {
            window.cloneSubmission = { command, args };
          }
          return window.cloneFixtureInvoke(command, args);
        },
      };
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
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

const jobState = (page, state) => page.getByText(state).first();

async function expectVisible(locator, message) {
  assert.equal(await locator.waitFor({ state: 'visible' }).then(() => true, () => false), true, message);
}

test('S3.1: web modal previews the owner/repository path below the base', () => withViewer(async ({ page, calls }) => {
  const modal = await fillClone(page);
  await expectVisible(modal.getByText(destination, { exact: false }), `modal should preview ${destination}`);
  assert.deepEqual(calls.filter(call => call.command !== list), []);
}));

test('S3.1: acceptance lets the modal close; only completion registers one project, including after reload', () => withViewer(async ({ page, jobs, calls }) => {
  const modal = await submitClone(page);
  await page.waitForFunction(() => window.cloneSubmission !== null);
  assert.deepEqual(await page.evaluate(() => window.cloneSubmission), { command: start, args: { payload } }, 'web submit should use background job IPC');
  if (await modal.isVisible()) {
    await modal.getByRole('button', { name: /^(close|cancel)$/i }).last().click();
  }
  await modal.waitFor({ state: 'hidden' });
  await expectVisible(jobState(page, /^(running|cloning)(?:[.…]+)?$/i), 'accepted clone should appear as running independently of the modal');
  assert.deepEqual(calls.filter(call => call.command === start || call.command === nativeClone), [{ command: start, args: { payload } }]);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, 'running');
  assert.deepEqual(calls.filter(call => call.command === cancel), []);
  assert.equal(await project(page, 'tools').count(), 0);

  jobs[0] = { ...jobs[0], status: 'succeeded', path: destination };
  await expectVisible(jobState(page, /^(succeeded|completed|success)$/i), 'activity should show completion');
  await project(page, 'tools').waitFor();
  assert.equal(await project(page, 'tools').count(), 1);
  const listCalls = calls.filter(call => call.command === list).length;
  await page.reload();
  await expectVisible(jobState(page, /^(succeeded|completed|success)$/i), 'reload should recover the completed job');
  assert.ok(calls.filter(call => call.command === list).length > listCalls);
  assert.ok(calls.filter(call => call.command === list).every(call => Object.keys(call.args).length === 0));
  assert.equal(await project(page, 'tools').count(), 1);
}));

test('S3.1: the activity can cancel a running clone and failed or cancelled jobs do not add projects', () => withViewer(async ({ page, jobs, calls }) => {
  jobs.push(
    { id: 'failed-fixture', repository: 'https://github.com/acme/failed-repo', status: 'failed', error: 'Fixture clone failed' },
    { id: 'running-fixture', repository: payload.repository, status: 'running' },
  );
  await page.reload();
  await expectVisible(jobState(page, /^failed$/i), 'activity should show the failed clone');
  await expectVisible(jobState(page, /^(running|cloning)(?:[.…]+)?$/i), 'activity should recover the running clone');
  await page.getByRole('button', { name: /cancel/i }).click();
  await expectVisible(jobState(page, /^(cancelled|canceled)$/i), 'activity should show cancellation');
  assert.deepEqual(calls.filter(call => call.command === cancel), [{ command: cancel, args: { payload: { id: 'running-fixture' } } }]);
  assert.equal(await project(page, 'failed-repo').count(), 0);
  assert.equal(await project(page, 'tools').count(), 0);
}));
