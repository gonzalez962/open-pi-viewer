import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const origin = 'http://viewer-issues.test';
const projects = [
  { id: 'issues-a', path: '/fixture/a', customName: 'Project A', createdAt: '2026-01-01' },
  { id: 'issues-b', path: '/fixture/b', customName: 'Project B', createdAt: '2026-01-01' },
];
const listCommand = 'list_project_github_issues';
const detailCommand = 'get_project_github_issue_detail';
type IssueCommand = typeof listCommand | typeof detailCommand;
type Call = { cmd: string; args: { payload?: { workingDirectory?: string } } };
type MockIpc = { calls: Call[]; deliver(cmd: IssueCommand, index: number, response: { result: unknown } | { error: string }): void };

const guideUrl = 'https://docs.example.invalid/synthetic-guide';
const imageUrl = 'https://media.example.invalid/synthetic-image.png';
const markdown = [
  '## Fixture description',
  '',
  'A **bold** note with *emphasis* and `notes/example.md`.',
  '',
  '- First fixture item',
  '- Second fixture item',
  '',
  '```text',
  'fixture output',
  '```',
  '',
  '<i data-fixture-html="yes">Harmless HTML sample</i>',
  '',
  '[Local fixture](fixture:preview)',
  '[Unencrypted guide](http://docs.example.invalid/plain-guide)',
  '[Fixture contact](mailto:hello@example.invalid)',
  '',
  `[Synthetic guide](${guideUrl})`,
  '',
  `![Synthetic image](${imageUrl})`,
].join('\n');

// Keep the same mocked app entry and viewport as github-issues.test.ts. Browser setup
// stays inside the browser cases so an SSR-only run never needs Chromium or esbuild.
let appBundle: Promise<{ script: string; styles: string }> | undefined;
function bundleViewer() {
  return appBundle ??= build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import './src/infra/web-ipc-client';
      import './src/features/settings/settings.css';
      import { createRoot } from 'react-dom/client';
      import { App } from './src/app/App';
      createRoot(document.getElementById('root')).render(<App />);
    ` },
    bundle: true, write: false, platform: 'browser', format: 'iife', tsconfig: 'tsconfig.app.json',
    outdir: 'unused-browser-test-output', define: { 'process.env.NODE_ENV': '"test"' },
  }).then(({ outputFiles }) => ({
    script: outputFiles.find(file => file.path.endsWith('.js'))!.text,
    styles: outputFiles.find(file => file.path.endsWith('.css'))!.text,
  }));
}

async function withViewer(run: (page: Page, blockedRequests: string[]) => Promise<void>, language: 'en' | 'es' = 'en') {
  const bundle = await bundleViewer();
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
    const errors: string[] = [];
    const blockedRequests: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(3000);
    await page.context().route('**/*', route => {
      const url = route.request().url();
      if (url === `${origin}/` && route.request().isNavigationRequest()) {
        return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
      }
      blockedRequests.push(url);
      return route.abort();
    });
    await page.context().routeWebSocket('**/*', socket => socket.close());
    await page.goto(origin);
    await page.evaluate(({ projects, listCommand, detailCommand, language }) => {
      const [active] = projects;
      localStorage.setItem('pi_viewer_projects', JSON.stringify({ projects, activeProjectId: active.id }));
      localStorage.setItem('pi_viewer_connect_config', JSON.stringify({
        nodePath: '/node', piEntrypoint: '/pi.js', workingDirectory: active.path,
      }));
      localStorage.setItem('pi_viewer_ui_preferences', JSON.stringify({ language }));
      const calls: Call[] = [];
      const pending: Record<IssueCommand, Array<(value: Response) => void>> = { [listCommand]: [], [detailCommand]: [] };
      const ipc: MockIpc = {
        calls,
        deliver(cmd, index, response) { pending[cmd][index](Response.json(response)); },
      };
      Object.assign(window, { fixtureIpc: ipc });
      // Exercise the real web IPC shim but never send HTTP or native IPC.
      window.fetch = async (input, options) => {
        if (input !== '/api/ipc') return Response.json({}, { status: 404 });
        const call: Call = JSON.parse(String(options?.body));
        calls.push(call);
        const cwd = call.args.payload?.workingDirectory ?? active.path;
        switch (call.cmd) {
          case listCommand:
          case detailCommand:
            return new Promise<Response>(resolve => pending[call.cmd as IssueCommand].push(resolve));
          case 'connect':
            return Response.json({ result: { canonicalCwd: cwd, sessionId: cwd, messages: [], activity: 'idle' } });
          case 'get_custom_providers': return Response.json({ result: { providers: {} } });
          case 'get_mcp_servers': return Response.json({ result: { servers: [] } });
          case 'get_sdd_profiles': return Response.json({ result: { profiles: [] } });
          default: return Response.json({ result: [] });
        }
      };
    }, { projects, listCommand, detailCommand, language } as const);
    await page.addStyleTag({ content: bundle.styles });
    await page.addScriptTag({ content: bundle.script });
    await page.locator('.project-tile[aria-current="true"][aria-label="Project A"]').waitFor();
    await run(page, blockedRequests);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

const issuesDialog = (page: Page) => page.getByRole('dialog', { name: /issues/i });
const backToList = (page: Page) => issuesDialog(page).getByRole('button', { name: /^(Back to issues|Volver a los issues)$/ });
const issueTitle = (page: Page, name: string) => issuesDialog(page).getByRole('button', { name });

async function openIssues(page: Page) {
  const tools = /^(Tools|Herramientas)$/;
  await page.getByRole('button', { name: tools }).click();
  await page.getByRole('menu', { name: tools }).getByRole('menuitem', { name: /issues/i }).click();
  await issuesDialog(page).waitFor();
}

async function request(page: Page, cmd: IssueCommand, index: number) {
  const args = await page.waitForFunction(({ cmd, index }) => {
    const { calls } = (window as unknown as { fixtureIpc: MockIpc }).fixtureIpc;
    return calls.filter(call => call.cmd === cmd)[index]?.args;
  }, { cmd, index });
  return args.jsonValue();
}

function requests(page: Page, cmd: IssueCommand) {
  return page.evaluate(cmd => (window as unknown as { fixtureIpc: MockIpc }).fixtureIpc.calls
    .filter(call => call.cmd === cmd).map(call => call.args), cmd);
}

function deliver(page: Page, cmd: IssueCommand, index: number, result: unknown) {
  return deliverResponse(page, cmd, index, { result });
}

async function deliverResponse(page: Page, cmd: IssueCommand, index: number, response: { result: unknown } | { error: string }) {
  await page.evaluate(async ({ cmd, index, response }) => {
    (window as unknown as { fixtureIpc: MockIpc }).fixtureIpc.deliver(cmd, index, response);
    // Flush the released promise and give React a render turn before asserting absence.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, { cmd, index, response });
}

function issue(number: number, title: string, repo = 'example/project-a') {
  return { number, title, url: `https://github.com/${repo}/issues/${number}`, state: 'closed', labels: ['bug'] };
}

function issuePage(issues: ReturnType<typeof issue>[], opts: { repo?: string; next?: boolean; previous?: boolean } = {}) {
  return {
    repo: opts.repo ?? 'example/project-a', issues,
    pageInfo: {
      hasNextPage: !!opts.next, hasPreviousPage: !!opts.previous,
      startCursor: `start-${issues[0].number}`, endCursor: `end-${issues[issues.length - 1].number}`,
    },
  };
}

async function assertGitHubLink(page: Page, item: ReturnType<typeof issue>) {
  const link = issuesDialog(page).getByRole('link', { name: new RegExp(`^(Open on GitHub|Abrir en GitHub) #${item.number}$`) });
  await link.waitFor();
  assert.equal(await link.getAttribute('href'), item.url);
  assert.equal(await link.getAttribute('target'), '_blank');
  assert.ok((await link.getAttribute('rel'))?.split(/\s+/).includes('noopener'));
}

test('S1.1/S3.1 opens Markdown inline on demand and returns to the same filtered, sorted page without refetching', async () => withViewer(async (page, blockedRequests) => {
  await openIssues(page);
  const initial = { projectId: projects[0].id, state: 'open', labels: [] };
  assert.deepEqual(await request(page, listCommand, 0), { payload: initial });
  const firstItem = issue(2, 'First page fixture');
  const first = issuePage([firstItem], { next: true });
  await deliver(page, listCommand, 0, { ...first, issues: [{ ...firstItem, state: 'open' }] });
  const dialog = issuesDialog(page);
  const state = dialog.getByRole('combobox', { name: 'State' });
  const sort = dialog.getByRole('combobox', { name: 'Sort by' });
  const labels = dialog.getByRole('textbox', { name: /labels/i });
  const assignee = dialog.getByRole('textbox', { name: 'Assignee' });
  const previous = dialog.getByRole('button', { name: 'Previous', exact: true });
  const next = dialog.getByRole('button', { name: 'Next', exact: true });
  await labels.fill('bug, help wanted');
  await assignee.fill('fixture-assignee');
  await state.selectOption('closed');
  const filtered = { ...initial, state: 'closed', labels: ['bug', 'help wanted'], assignee: 'fixture-assignee' };
  assert.deepEqual(await request(page, listCommand, 1), { payload: filtered });
  await deliver(page, listCommand, 1, first);
  await sort.selectOption('asc');
  const sorted = { ...filtered, sort: 'asc' };
  assert.deepEqual(await request(page, listCommand, 2), { payload: sorted });
  await deliver(page, listCommand, 2, first);
  await next.click();
  const nextPage = { ...sorted, direction: 'next', cursor: first.pageInfo.endCursor };
  assert.deepEqual(await request(page, listCommand, 3), { payload: nextPage });
  const selected = { ...issue(17, 'Selected fixture issue'), labels: ['bug', 'help wanted'] };
  const neighbor = issue(25, 'Neighbor fixture issue');
  const second = issuePage([selected, neighbor], { previous: true });
  await deliver(page, listCommand, 3, second);

  await assertGitHubLink(page, selected);
  const listLinks = dialog.getByRole('link', { name: /^Open on GitHub #/ });
  const expectedOrder = [selected.url, neighbor.url];
  const shownUrls = () => listLinks.evaluateAll(links => links.map(link => link.getAttribute('href')));
  assert.deepEqual(await shownUrls(), expectedOrder);
  assert.deepEqual(await requests(page, detailCommand), [], 'listing does not prefetch detail');
  await issueTitle(page, selected.title).click();
  const detail = { payload: { projectId: initial.projectId, number: selected.number } };
  assert.deepEqual(await request(page, detailCommand, 0), detail);
  assert.equal(await dialog.getByRole('heading', { name: 'Fixture description', exact: true }).count(), 0);
  // Authorized private detail has the same IPC shape as public detail.
  await deliver(page, detailCommand, 0, { number: selected.number, body: markdown });
  await dialog.getByRole('heading', { name: 'Fixture description', exact: true }).waitFor();
  await assertGitHubLink(page, selected);
  for (const label of selected.labels) {
    assert.equal(await dialog.locator('.github-issues-detail-header').getByText(label, { exact: true }).isVisible(), true);
  }
  const description = dialog.locator('.github-issue-markdown');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const alignment = await description.evaluate(element => {
      const body = element.closest('.modal-scrollable-body')!;
      const style = getComputedStyle(body);
      const bounds = body.getBoundingClientRect();
      const content = element.getBoundingClientRect();
      const leftPadding = parseFloat(style.paddingLeft);
      const rightPadding = parseFloat(style.paddingRight);
      return { leftPadding, rightPadding, leftGap: content.left - bounds.left - body.clientLeft,
        rightGap: bounds.left + body.clientLeft + body.clientWidth - content.right };
    });
    assert.ok(alignment.leftPadding > 0 && alignment.rightPadding > 0);
    assert.ok(Math.abs(alignment.leftGap - alignment.leftPadding) < 1);
    assert.ok(Math.abs(alignment.rightGap - alignment.rightPadding) < 1);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await dialog.getByRole('listitem').getByText('First fixture item', { exact: true }).waitFor();
  await dialog.locator('strong').filter({ hasText: /^bold$/ }).waitFor();
  await dialog.locator('em').filter({ hasText: /^emphasis$/ }).waitFor();
  await dialog.locator('pre code').filter({ hasText: /^\s*fixture output\s*$/ }).waitFor();
  assert.equal(await dialog.locator('[data-fixture-html], img, picture, iframe, embed, object, audio, video, source').count(), 0);
  assert.equal(await dialog.locator('a[href^="fixture:"], a[href^="https://media.example.invalid/"]').count(), 0);
  assert.equal(await dialog.getByRole('link', { name: /Local fixture|Synthetic image|notes\/example\.md/ }).count(), 0);
  assert.equal(await dialog.getByRole('button', { name: /notes\/example\.md|fixture output/ }).count(), 0);
  assert.deepEqual(blockedRequests.filter(url => url === imageUrl), [], 'rendering did not attempt to load media');
  assert.equal(page.url(), `${origin}/`, 'detail is inline, not a navigation');
  assert.equal(page.context().pages().length, 1, 'selection does not open GitHub');

  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  const restoredTitle = issueTitle(page, selected.title);
  assert.equal(await restoredTitle.isVisible(), true, 'closing detail with × returns to the list');
  assert.equal(await restoredTitle.evaluate(button => button === document.activeElement), true);
  await assertGitHubLink(page, selected);
  assert.deepEqual(await shownUrls(), expectedOrder);
  assert.equal(await dialog.getByRole('heading', { name: 'Fixture description', exact: true }).count(), 0);
  assert.equal(await state.inputValue(), 'closed');
  assert.equal(await sort.inputValue(), 'asc');
  assert.equal(await labels.inputValue(), 'bug, help wanted');
  assert.equal(await assignee.inputValue(), 'fixture-assignee');
  assert.equal(await previous.isEnabled(), true);
  assert.equal(await next.isDisabled(), true);
  assert.deepEqual(await requests(page, listCommand), [initial, filtered, sorted, nextPage].map(payload => ({ payload })));
  assert.deepEqual(await requests(page, detailCommand), [detail]);
  await previous.click();
  assert.deepEqual(await request(page, listCommand, 4), {
    payload: { ...sorted, direction: 'previous', cursor: second.pageInfo.startCursor },
  });
}));

test('S1.1 ignores a stale selection response after Back and a stale detail response after closing', async () => withViewer(async page => {
  const first = issue(11, 'First selectable fixture');
  const second = issue(12, 'Second selectable fixture');
  const fixturePage = issuePage([first, second]);
  const dialog = issuesDialog(page);
  await openIssues(page);
  await request(page, listCommand, 0);
  await deliver(page, listCommand, 0, fixturePage);
  await issueTitle(page, first.title).click();
  assert.deepEqual(await request(page, detailCommand, 0), { payload: { projectId: projects[0].id, number: first.number } });
  await backToList(page).click();
  await issueTitle(page, second.title).click();
  assert.deepEqual(await request(page, detailCommand, 1), { payload: { projectId: projects[0].id, number: second.number } });
  const oldSelection = 'Stale selection body';
  await deliver(page, detailCommand, 0, { number: first.number, body: oldSelection });
  assert.equal(await page.getByText(oldSelection, { exact: true }).count(), 0);
  assert.equal(await backToList(page).isVisible(), true, 'the current detail view remains active');

  const close = dialog.getByRole('button', { name: 'Close', exact: true });
  await close.click();
  assert.equal(await issueTitle(page, second.title).isVisible(), true, '× closes only the pending detail');
  assert.equal((await requests(page, listCommand)).length, 1, 'closing detail does not refetch the list');
  await close.click();
  await dialog.waitFor({ state: 'hidden' });
  await openIssues(page);
  await request(page, listCommand, 1);
  await deliver(page, listCommand, 1, fixturePage);
  await issueTitle(page, second.title).click();
  assert.deepEqual(await request(page, detailCommand, 2), { payload: { projectId: projects[0].id, number: second.number } });
  const current = 'Current selection body';
  await deliver(page, detailCommand, 2, { number: second.number, body: current });
  await dialog.getByText(current, { exact: true }).waitFor();
  const oldModal = 'Stale closed-modal body';
  await deliver(page, detailCommand, 1, { number: second.number, body: oldModal });
  assert.equal(await page.getByText(oldSelection, { exact: true }).count(), 0);
  assert.equal(await page.getByText(oldModal, { exact: true }).count(), 0);
  assert.equal(await dialog.getByText(current, { exact: true }).isVisible(), true);
  assert.equal((await requests(page, listCommand)).length, 2, 'Back did not refetch the list');
}));

test('S1.1 ignores a stale detail response from another project even for the same issue number', async () => withViewer(async page => {
  await openIssues(page);
  await request(page, listCommand, 0);
  const first = issue(17, 'Issue in Project A');
  await deliver(page, listCommand, 0, issuePage([first]));
  await issueTitle(page, first.title).click();
  assert.deepEqual(await request(page, detailCommand, 0), { payload: { projectId: projects[0].id, number: first.number } });

  await page.evaluate(project => window.dispatchEvent(new CustomEvent('viewer:storage_synced', {
    detail: { projects: { projects: [project], activeProjectId: project.id } },
  })), projects[1]);
  await page.locator('.project-tile[aria-current="true"][aria-label="Project B"]').waitFor();
  const dialog = issuesDialog(page);
  if (!(await dialog.isVisible())) await openIssues(page);
  assert.deepEqual(await request(page, listCommand, 1), { payload: { projectId: projects[1].id, state: 'open', labels: [] } });
  assert.equal((await requests(page, detailCommand)).length, 1, 'project change does not carry a selection');
  const repo = 'example/project-b';
  const second = issue(first.number, 'Issue in Project B', repo);
  await deliver(page, listCommand, 1, issuePage([second], { repo }));
  await issueTitle(page, second.title).click();
  assert.deepEqual(await request(page, detailCommand, 1), { payload: { projectId: projects[1].id, number: second.number } });
  const current = 'Current project body';
  await deliver(page, detailCommand, 1, { number: second.number, body: current });
  await dialog.getByText(current, { exact: true }).waitFor();
  const stale = 'Stale project body';
  await deliver(page, detailCommand, 0, { number: first.number, body: stale });
  assert.equal(await page.getByText(stale, { exact: true }).count(), 0);
  assert.equal(await dialog.getByText(current, { exact: true }).isVisible(), true);
}));

const deniedDetailMessages = {
  en: 'Could not read this issue. Check GitHub access permissions.',
  es: 'No se pudo leer este issue. Revisa los permisos de acceso en GitHub.',
} as const;

for (const language of ['en', 'es'] as const) {
  test(`S2.1 explains denied detail in ${language} without echoing transport errors`, async () => withViewer(async page => {
    const selected = issue(11, 'Unavailable fixture issue');
    await openIssues(page);
    await request(page, listCommand, 0);
    await deliver(page, listCommand, 0, issuePage([selected]));
    const dialog = issuesDialog(page);
    const details: { error: string; message: string }[] = [
      { error: 'Could not read this GitHub issue', message: deniedDetailMessages[language] },
    ];
    if (language === 'en') {
      details.push({ error: 'Fixture transport diagnostic', message: 'Could not load the issue description.' });
    }
    for (const [index, { error, message }] of details.entries()) {
      await issueTitle(page, selected.title).click();
      assert.deepEqual(await request(page, detailCommand, index), { payload: { projectId: projects[0].id, number: selected.number } });
      await deliverResponse(page, detailCommand, index, { error });
      const alert = dialog.getByRole('alert');
      await alert.waitFor();
      assert.equal(await alert.innerText(), message);
      assert.equal(await dialog.getByText(error).count(), 0);
      await assertGitHubLink(page, selected);
      await backToList(page).click();
    }
    assert.equal((await requests(page, listCommand)).length, 1);
  }, language));
}

test('S3.1 SSR renders permitted issue Markdown without active HTML, unsafe links, media, or actions', async () => {
  // Load inside this case so the missing renderer is attributed to SSR at the tests-only checkpoint.
  const rendererPath = '../../../src/features/github-issues/GitHubIssueMarkdown.tsx';
  const { GitHubIssueMarkdown } = await import(rendererPath) as { GitHubIssueMarkdown: ComponentType<{ body: string }> };
  const html = renderToStaticMarkup(createElement(GitHubIssueMarkdown, { body: markdown }));

  assert.match(html, /<h[1-6]\b[^>]*>Fixture description<\/h[1-6]>/);
  assert.match(html, /<strong\b[^>]*>bold<\/strong>/);
  assert.match(html, /<em\b[^>]*>emphasis<\/em>/);
  assert.match(html, /<code\b[^>]*>notes\/example\.md<\/code>/);
  assert.match(html, /<ul\b[^>]*>.*<li\b[^>]*>First fixture item<\/li>.*<li\b[^>]*>Second fixture item<\/li>.*<\/ul>/s);
  assert.match(html, /<pre\b[^>]*>\s*<code\b[^>]*>fixture output\s*<\/code>\s*<\/pre>/);
  assert.doesNotMatch(html, /<(?:i|img|picture|iframe|embed|object|audio|video|source|button|input|form)\b/i);
  assert.doesNotMatch(html, /\b(?:href|src|srcset)="(?:fixture:|https:\/\/media\.example\.invalid)/i);
  const anchors = [...html.matchAll(/<a\b[^>]*>/gi)].map(([anchor]) => anchor);
  assert.equal(anchors.length, 1);
  const [anchor] = anchors;
  assert.equal(anchor.match(/\shref="([^"]*)"/i)?.[1], guideUrl);
  assert.match(anchor, /\btarget="_blank"/);
  const rel = anchor.match(/\brel="([^"]*)"/)?.[1].split(/\s+/);
  assert.ok(rel?.includes('noopener') && rel.includes('noreferrer'));
});
