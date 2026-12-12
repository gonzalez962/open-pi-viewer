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
  sort?: 'asc' | 'desc';
  direction?: 'next' | 'previous';
  cursor?: string;
};

let browser: Browser;
let appScript: string;
let appStyles: string;
before(async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import './src/infra/web-ipc-client';
      import './src/shared/styles/base.css';
      import './src/features/settings/settings.css';
      import { createRoot } from 'react-dom/client';
      import { App } from './src/app/App';
      createRoot(document.getElementById('root')).render(<App />);
    ` },
    bundle: true, write: false, platform: 'browser', format: 'iife', tsconfig: 'tsconfig.app.json',
    outdir: 'unused-browser-test-output', define: { 'process.env.NODE_ENV': '"test"' },
  });
  appScript = bundle.outputFiles.find(file => file.path.endsWith('.js'))!.text;
  appStyles = bundle.outputFiles.find(file => file.path.endsWith('.css'))!.text;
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
        rejectIssues(index: number, error: string) {
          pendingIssues[index](Response.json({ error }));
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
    await page.addStyleTag({ content: appStyles });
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
  assert.deepEqual(request, { payload: { projectId: projects[1].id, labels: [], state: 'open' } });
  const result = issuePage('example/project-b', 71, 'Render a real issue row', 'open');
  await deliver(page, 0, result);
  const dialog = issuesDialog(page);
  const [issue] = result.issues;
  await dialog.getByText(issue.title, { exact: false }).waitFor();
  await dialog.getByText(result.repo, { exact: false }).waitFor();
  await dialog.getByText(/\b71\b/).waitFor();
  await dialog.getByText('fixture-label', { exact: true }).waitFor();
  const link = dialog.getByRole('link').and(dialog.locator(`a[href="${issue.url}"]`));
  assert.equal(await link.isVisible(), true);
  assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await link.getAttribute('target'), '_blank');
  await dialog.getByText('Open', { exact: true }).and(dialog.getByRole('listitem').getByText('Open', { exact: true })).waitFor();
  assert.equal(await page.getByRole('dialog', { name: /kanban/i }).count(), 0);
  assert.deepEqual(await page.evaluate(`window.ipcCalls.filter(({cmd}) => /kanban/.test(cmd))`), []);
  await page.mouse.click(5, 5);
  assert.equal(await dialog.isVisible(), true, 'clicking the backdrop must not close Issues');
  await page.keyboard.press('Escape');
  assert.equal(await dialog.isVisible(), true, 'Escape must not close Issues');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('button', { name: 'Tools', exact: true }).evaluate(button => button === document.activeElement), true);
}, projects[1]));

test('S4.1 defaults to newest first and starts without a cursor when order changes', async () => withViewer(async page => {
  await openIssues(page);
  const { payload: initial } = await issueRequest(page, 0);
  const dialog = issuesDialog(page);
  const sort = dialog.getByRole('combobox', { name: 'Sort by' });
  await sort.waitFor();
  assert.equal(await sort.inputValue(), 'desc');
  const first = issuePage('example/project-a', 25, 'Newest issue first', 'open', true);
  await deliver(page, 0, first);
  await dialog.getByRole('button', { name: /next/i }).click();
  assert.deepEqual(await issueRequest(page, 1), { payload: { ...initial, direction: 'next', cursor: first.pageInfo.endCursor } });
  await deliver(page, 1, issuePage(first.repo, 1, 'Page two', 'open', false, true));
  await sort.selectOption('asc');
  assert.deepEqual(await issueRequest(page, 2), { payload: { ...initial, sort: 'asc' } });
}));

test('S4.2/S4.3 shows the author and a dedicated GitHub link in a centered dialog', async () => withViewer(async page => {
  await openIssues(page);
  await issueRequest(page, 0);
  const result = issuePage('example/project-a', 42, 'A focused issue', 'open');
  await deliver(page, 0, { ...result, issues: result.issues.map(issue => ({ ...issue, author: 'fixture-creator', commentCount: 3 })) });
  const dialog = issuesDialog(page);
  await dialog.getByText('@fixture-creator', { exact: true }).waitFor();
  assert.equal(await dialog.getByRole('listitem').getByText('3 comments', { exact: true }).isVisible(), true);
  const link = dialog.getByRole('link', { name: 'Open on GitHub #42', exact: true });
  assert.equal(await link.getAttribute('href'), result.issues[0].url);
  for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 720 }]) {
    await page.setViewportSize(viewport);
    const box = await dialog.locator('.modal-container').boundingBox();
    assert.ok(box);
    assert.ok(Math.abs(box.x + box.width / 2 - viewport.width / 2) <= 2, 'horizontally centered');
    assert.ok(Math.abs(box.y + box.height / 2 - viewport.height / 2) <= 2, 'vertically centered');
    assert.ok(box.x >= 0 && box.y >= 0 && box.height <= viewport.height, 'dialog fits the viewport');
  }
}));

test('Issues reuses the resource modal shell and aligns the filter button with the fields', async () => withViewer(async page => {
  await openIssues(page);
  const dialog = issuesDialog(page);
  assert.equal(await dialog.locator('.modal-container.ext-modal .modal-form .modal-scrollable-body').count(), 1);
  const controls = await dialog.locator('input, select, button[type=submit]').evaluateAll(items => items.map(item => item.getBoundingClientRect().height));
  assert.equal(controls.length, 5);
  assert.ok(controls.every(height => height > 0 && height === controls[0]), `control heights: ${controls.join(', ')}`);
}));

test('Issue filter selects align with their row and leave room for the text', async () => withViewer(async page => {
  await openIssues(page);
  const controls = await issuesDialog(page).locator('.github-issues-filters :is(input, select, button)').evaluateAll(items => items.map(item => {
    const { top, bottom, height } = item.getBoundingClientRect();
    const style = getComputedStyle(item);
    const blockInsets = [style.paddingTop, style.paddingBottom, style.borderTopWidth, style.borderBottomWidth]
      .reduce((total, value) => total + parseFloat(value), 0);
    // Native selects can report "normal"; leave room for one line at the surrounding form's typography.
    const lineHeight = parseFloat(getComputedStyle(item.parentElement!).lineHeight);
    return { tag: item.tagName, top, bottom, contentHeight: height - blockInsets, lineHeight };
  }));
  const selects = controls.filter(control => control.tag === 'SELECT');
  assert.equal(selects.length, 2);
  for (const { top, bottom, contentHeight, lineHeight } of selects) {
    assert.ok(controls.every(control => Math.abs(control.top - top) <= 1 && Math.abs(control.bottom - bottom) <= 1),
      'desktop selects share the row edges with the inputs and Apply button');
    assert.ok(contentHeight >= lineHeight, `select text needs ${lineHeight}px but has ${contentHeight}px`);
  }
}));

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

test('S2.1/S2.2/S3.2 previous uses the start cursor; labels and assignee each reset pagination', async () => withViewer(async page => {
  await openIssues(page);
  const dialog = issuesDialog(page);
  const previous = dialog.getByRole('button', { name: 'Previous', exact: true });
  const next = dialog.getByRole('button', { name: 'Next', exact: true });
  const { payload: initial } = await issueRequest(page, 0);
  const first = issuePage('example/project-a', 1, 'First page', 'open', true);
  const second = issuePage(first.repo, 2, 'Second page', 'open', false, true);
  await deliver(page, 0, first);
  assert.equal(await previous.isDisabled(), true);
  await next.click();
  await issueRequest(page, 1);
  await deliver(page, 1, second);
  assert.equal(await next.isDisabled(), true);
  await previous.click();
  assert.deepEqual(await issueRequest(page, 2), { payload: { ...initial, direction: 'previous', cursor: second.pageInfo.startCursor } });
  await deliver(page, 2, first);
  await next.click();
  await issueRequest(page, 3);
  await deliver(page, 3, second);
  await dialog.getByRole('textbox', { name: /labels/i }).fill('bug, help wanted');
  await dialog.getByRole('button', { name: /apply filters/i }).click();
  const withLabels = { ...initial, labels: ['bug', 'help wanted'] };
  assert.deepEqual(await issueRequest(page, 4), { payload: withLabels });
  await deliver(page, 4, first);
  await next.click();
  await issueRequest(page, 5);
  await deliver(page, 5, second);
  const assignee = dialog.getByRole('textbox', { name: /assignee/i });
  await assignee.fill('octocat');
  await assignee.press('Enter');
  assert.deepEqual(await issueRequest(page, 6), { payload: { ...withLabels, assignee: 'octocat' } });
  await dialog.getByRole('combobox', { name: /state/i }).selectOption('all');
  assert.deepEqual(await issueRequest(page, 7), { payload: { ...withLabels, assignee: 'octocat', state: 'all' } });
  await deliver(page, 7, issuePage(first.repo, 3, 'Latest filter', 'closed'));
  await dialog.getByText('Latest filter').waitFor();
  await deliver(page, 6, issuePage(first.repo, 4, 'Stale filter', 'open'));
  assert.equal(await dialog.getByText('Stale filter').count(), 0);
  assert.equal(await dialog.getByText('Latest filter').isVisible(), true);
}));

test('S1.2/S3.1 an actionable error is announced and the same request can be retried', async () => withViewer(async page => {
  await openIssues(page);
  const dialog = issuesDialog(page);
  const initial = await issueRequest(page, 0);
  const message = 'Set origin to a github.com repository in the project Git configuration';
  await page.evaluate(message => {
    (window as unknown as { rejectIssues(index: number, error: string): void }).rejectIssues(0, message);
  }, message);
  const error = dialog.getByRole('alert');
  await error.waitFor();
  assert.equal(await error.textContent(), message);
  assert.equal(await dialog.getByRole('link').count(), 0);
  await dialog.getByRole('button', { name: 'Retry', exact: true }).click();
  assert.deepEqual(await issueRequest(page, 1), initial);
  const result = issuePage('example/project-a', 1, 'Unused', 'open');
  await deliver(page, 1, { ...result, issues: [] });
  await dialog.getByRole('status').getByText('No matching issues.').waitFor();
  assert.equal(await error.count(), 0);
}));
