import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';

const origin = 'http://viewer-issues.test';
const projects = [
  { id: 'issues-a', path: '/fixture/a', customName: 'Project A', createdAt: '2026-01-01' },
  { id: 'issues-b', path: '/fixture/b', customName: 'Project B', createdAt: '2026-01-01' },
];
type Payload = {
  projectId: string;
  state: 'open' | 'closed' | 'all';
  labels: string[];
  assignee?: string;
  direction?: 'next' | 'previous';
  cursor?: string;
};

let browser: Browser;
let appScript: string;
before(async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import './src/infra/web-ipc-client';
      import { createRoot } from 'react-dom/client';
      import { App } from './src/app/App';
      createRoot(document.getElementById('root')).render(<App />);
    ` },
    bundle: true, write: false, platform: 'browser', format: 'iife', tsconfig: 'tsconfig.app.json',
    loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"test"' },
  });
  appScript = bundle.outputFiles[0].text;
  browser = await chromium.launch({ headless: true });
});
after(async () => { await browser?.close(); });

async function withViewer(run: (page: Page) => Promise<void>, activeProject = projects[0]) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  try {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(3000);
    await page.route('**/*', route => route.request().url() === `${origin}/`
      ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' })
      : route.abort());
    await page.goto(origin);
    await page.evaluate(({ projects, activeProject }) => {
      localStorage.setItem('pi_viewer_projects', JSON.stringify({ projects, activeProjectId: activeProject.id }));
      localStorage.setItem('pi_viewer_connect_config', JSON.stringify({
        nodePath: '/node', piEntrypoint: '/pi.js', workingDirectory: activeProject.path,
      }));
      localStorage.setItem('pi_viewer_ui_preferences', JSON.stringify({ language: 'en' }));
      const calls: Array<{ cmd: string; args: { payload?: Partial<Payload> & { workingDirectory?: string } } }> = [];
      const pendingIssues: Array<(value: Response) => void> = [];
      Object.assign(window, {
        ipcCalls: calls,
        deliverIssues(index: number, result: unknown) {
          pendingIssues[index](Response.json({ result }));
        },
      });
      // Exercise the real web shim and argument envelope, without any HTTP or native IPC.
      window.fetch = async (input, options) => {
        if (input !== '/api/ipc') return Response.json({}, { status: 404 });
        const call: typeof calls[number] = JSON.parse(String(options?.body));
        calls.push(call);
        const cwd = call.args.payload?.workingDirectory ?? activeProject.path;
        switch (call.cmd) {
          case 'list_project_github_issues':
            return new Promise<Response>(resolve => pendingIssues.push(resolve));
          case 'connect':
            return Response.json({ result: { canonicalCwd: cwd, sessionId: cwd, messages: [], activity: 'idle' } });
          case 'get_custom_providers': return Response.json({ result: { providers: {} } });
          case 'get_mcp_servers': return Response.json({ result: { servers: [] } });
          case 'get_sdd_profiles': return Response.json({ result: { profiles: [] } });
          default: return Response.json({ result: [] });
        }
      };
    }, { projects, activeProject });
    await page.addScriptTag({ content: appScript });
    await page.locator('.project-tile[aria-current="true"]').waitFor();
    assert.equal(await page.locator('.project-tile[aria-current="true"]').getAttribute('aria-label'), activeProject.customName);
    assert.deepEqual(errors, []);
    await run(page);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

const issuesDialog = (page: Page) => page.getByRole('dialog', { name: /issues/i });
async function openIssues(page: Page) {
  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  const menu = page.getByRole('menu', { name: 'Tools', exact: true });
  assert.equal(await menu.getByRole('menuitem', { name: 'Docker', exact: true }).count(), 1, 'web Tools opened');
  const launcher = menu.getByRole('menuitem', { name: /issues/i });
  assert.equal(await launcher.count(), 1, 'web Tools must expose Issues for the active project');
  await launcher.click();
  await issuesDialog(page).waitFor();
}

async function issueRequest(page: Page, index: number): Promise<{ payload: Payload }> {
  const request = await page.waitForFunction(index => {
    const calls = (window as unknown as { ipcCalls: Array<{ cmd: string; args: { payload: Payload } }> }).ipcCalls;
    return calls.filter(call => call.cmd === 'list_project_github_issues')[index]?.args;
  }, index);
  return request.jsonValue();
}

function issuePage(repo: string, number: number, title: string, state: 'open' | 'closed', next = false, previous = false) {
  return {
    repo, issues: [{ number, title, state, labels: ['fixture-label'], url: `https://github.com/${repo}/issues/${number}` }],
    pageInfo: { hasNextPage: next, hasPreviousPage: previous, startCursor: `start-${number}`, endCursor: `end-${number}` },
  };
}

async function deliver(page: Page, index: number, result: ReturnType<typeof issuePage>) {
  await page.evaluate(async ({ index, result }) => {
    (window as unknown as { deliverIssues(i: number, result: unknown): void }).deliverIssues(index, result);
    // Give the released response a browser render turn, even when asserting absence.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, { index, result });
}

test('S3.1 web Tools opens read-only GitHub Issues for the active project independently of Kanban', async () => withViewer(async page => {
  await openIssues(page);
  const request = await issueRequest(page, 0);
  const { state } = request.payload;
  assert.ok(['open', 'closed', 'all'].includes(state));
  assert.deepEqual(request, { payload: { projectId: projects[1].id, labels: [], state } });
  const result = issuePage('example/project-b', 71, 'Render a real issue row', state === 'closed' ? 'closed' : 'open');
  await deliver(page, 0, result);
  const dialog = issuesDialog(page);
  const [issue] = result.issues;
  await dialog.getByText(issue.title, { exact: false }).waitFor();
  await dialog.getByText(result.repo, { exact: false }).waitFor();
  await dialog.getByText(/\b71\b/).waitFor();
  await dialog.getByText('fixture-label', { exact: true }).waitFor();
  assert.equal(await dialog.getByRole('link').and(dialog.locator(`a[href="${issue.url}"]`)).isVisible(), true);
  assert.equal(await page.getByRole('dialog', { name: /kanban/i }).count(), 0);
  assert.deepEqual(await page.evaluate(`window.ipcCalls.filter(({cmd}) => /kanban/.test(cmd))`), []);
}, projects[1]));

test('S3.2 changing the state filter on page two requests page one without the old cursor', async () => withViewer(async page => {
  await openIssues(page);
  const { payload: initial } = await issueRequest(page, 0);
  const first = issuePage('example/project-a', 1, 'Original first page', initial.state === 'closed' ? 'closed' : 'open', true);
  await deliver(page, 0, first);
  const dialog = issuesDialog(page);
  await dialog.getByRole('button', { name: /next/i }).click();
  assert.deepEqual(await issueRequest(page, 1), {
    payload: { ...initial, direction: 'next', cursor: first.pageInfo.endCursor },
  });
  await deliver(page, 1, issuePage(first.repo, 2, 'Original second page', first.issues[0].state, false, true));
  await dialog.getByText('Original second page', { exact: false }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: /previous/i }).isEnabled(), true);
  const state = initial.state === 'closed' ? 'open' : 'closed';
  await dialog.getByRole('combobox', { name: /state/i }).selectOption(state);
  assert.deepEqual(await issueRequest(page, 2), { payload: { ...initial, state } });
  await deliver(page, 2, issuePage(first.repo, 3, 'Filtered first page', state));
  await dialog.getByText('Filtered first page', { exact: false }).waitFor();
  assert.equal(await dialog.getByText('Original second page', { exact: false }).count(), 0);
  const previous = dialog.getByRole('button', { name: /previous/i });
  assert.ok((await previous.count()) === 0 || await previous.isDisabled(), 'page one has no previous page');
}));

test('S3.2 a late response from the previous project does not replace the active project results', async () => withViewer(async page => {
  await openIssues(page);
  assert.equal((await issueRequest(page, 0)).payload.projectId, projects[0].id);
  // A synced registry that no longer contains A changes the active project even while a modal is open.
  await page.evaluate(project => window.dispatchEvent(new CustomEvent('viewer:storage_synced', {
    detail: { projects: { projects: [project], activeProjectId: project.id } },
  })), projects[1]);
  await page.locator('.project-tile[aria-current="true"][aria-label="Project B"]').waitFor();
  if (!(await issuesDialog(page).isVisible())) await openIssues(page);
  assert.equal((await issueRequest(page, 1)).payload.projectId, projects[1].id);
  await deliver(page, 1, issuePage('example/project-b', 22, 'Active project issue', 'open'));
  const dialog = issuesDialog(page);
  await dialog.getByText('Active project issue', { exact: false }).waitFor();
  await deliver(page, 0, issuePage('example/project-a', 11, 'Stale project issue', 'open'));
  assert.equal(await dialog.getByText('Active project issue', { exact: false }).isVisible(), true);
  assert.equal(await dialog.getByText('Stale project issue', { exact: false }).count(), 0);
  assert.equal(await dialog.getByText('example/project-a', { exact: false }).count(), 0);
}));
