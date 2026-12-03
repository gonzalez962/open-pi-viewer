import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';

const origin = 'http://viewer-issue-comments.test';
const projects = [
  { id: 'issues-a', path: '/fixture/a', customName: 'Project A', createdAt: '2026-01-01' },
  { id: 'issues-b', path: '/fixture/b', customName: 'Project B', createdAt: '2026-01-01' },
];
const commands = {
  list: 'list_project_github_issues', detail: 'get_project_github_issue_detail',
  capabilities: 'get_project_github_issue_write_capabilities', mutate: 'mutate_project_github_issue',
  comments: 'list_project_github_issue_comments',
} as const;
type Command = keyof typeof commands;
type Call = { cmd: string; args: { payload?: { workingDirectory?: string } } };
type Reply = { result: unknown } | { error: string };
type MockIpc = { calls: Call[]; deliver(cmd: Command, index: number, reply: Reply): void };

// Use the same real app/Web IPC entry as the CRUD browser fixture, with no network.
let bundle: ReturnType<typeof build<{ write: false }>> | undefined;
async function withViewer(run: (page: Page, blockedRequests: string[]) => Promise<void>) {
  const { outputFiles } = await (bundle ??= build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import './src/infra/web-ipc-client';
      import './src/features/settings/settings.css';
      import { createRoot } from 'react-dom/client';
      import { App } from './src/app/App';
      createRoot(document.getElementById('root')).render(<App />);
    ` },
    bundle: true, write: false, platform: 'browser', format: 'iife', tsconfig: 'tsconfig.app.json',
    outdir: 'unused-browser-test-output', define: { 'process.env.NODE_ENV': '"test"' },
  }));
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
    await page.evaluate(({ projects, commands }) => {
      const [active] = projects;
      localStorage.setItem('pi_viewer_projects', JSON.stringify({ projects, activeProjectId: active.id }));
      localStorage.setItem('pi_viewer_connect_config', JSON.stringify({
        nodePath: '/node', piEntrypoint: '/pi.js', workingDirectory: active.path,
      }));
      localStorage.setItem('pi_viewer_ui_preferences', JSON.stringify({ language: 'en' }));
      const calls: Call[] = [];
      const pending: Record<Command, Array<(reply: Response) => void>> = {
        list: [], detail: [], capabilities: [], mutate: [], comments: [],
      };
      const ipc: MockIpc = {
        calls,
        deliver(cmd, index, reply) { pending[cmd][index](Response.json(reply)); },
      };
      Object.assign(window, { fixtureIpc: ipc });
      window.fetch = async (input, options) => {
        if (input !== '/api/ipc') return Response.json({}, { status: 404 });
        const call: Call = JSON.parse(String(options?.body));
        calls.push(call);
        const command = (Object.keys(commands) as Command[]).find(key => commands[key] === call.cmd);
        if (command) return new Promise<Response>(resolve => pending[command].push(resolve));
        const cwd = call.args.payload?.workingDirectory ?? active.path;
        switch (call.cmd) {
          case 'connect': return Response.json({ result: { canonicalCwd: cwd, sessionId: cwd, messages: [], activity: 'idle' } });
          case 'get_custom_providers': return Response.json({ result: { providers: {} } });
          case 'get_mcp_servers': return Response.json({ result: { servers: [] } });
          case 'get_sdd_profiles': return Response.json({ result: { profiles: [] } });
          default: return Response.json({ result: [] });
        }
      };
    }, { projects, commands });
    assert.ok(outputFiles, 'browser fixture bundle must be emitted in memory');
    await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css'))!.text });
    await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js'))!.text });
    await run(page, blockedRequests);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

async function expectRequest(page: Page, cmd: Command, index: number, payload: object) {
  const args = await page.waitForFunction(({ name, index }) => {
    const { calls } = (window as unknown as { fixtureIpc: MockIpc }).fixtureIpc;
    return calls.filter(call => call.cmd === name)[index]?.args;
  }, { name: commands[cmd], index }).catch(error => {
    throw new Error(`Expected browser IPC ${commands[cmd]} #${index + 1} with ${JSON.stringify(payload)}: ${String(error)}`);
  });
  assert.deepEqual(await args.jsonValue(), { payload });
}

function requests(page: Page, cmd: Command) {
  return page.evaluate(name => (window as unknown as { fixtureIpc: MockIpc }).fixtureIpc.calls
    .filter(call => call.cmd === name).map(call => call.args), commands[cmd]);
}

function deliver(page: Page, cmd: Command, index: number, reply: Reply) {
  return page.evaluate(async ({ cmd, index, reply }) => {
    (window as unknown as { fixtureIpc: MockIpc }).fixtureIpc.deliver(cmd, index, reply);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, { cmd, index, reply });
}

const dialog = (page: Page) => page.getByRole('dialog', { name: /issues/i });
const button = (page: Page, name: string | RegExp) => dialog(page).getByRole('button', { name, exact: true });
const text = (page: Page, value: string) => dialog(page).getByText(value, { exact: true });
const older = (page: Page) => button(page, /older comments/i);
const issue = (number: number, title: string, repo = 'example/project-a') =>
  ({ number, title, state: 'open', repo, url: `https://github.com/${repo}/issues/${number}`, labels: ['bug'] });
const selected = issue(17, 'Selected synthetic issue');
const neighbor = issue(25, 'Neighbor synthetic issue');
const projectId = projects[0].id;
const target = { projectId, number: selected.number };
const description = 'Original fixture description';
const olderCursor = 'fixture-older-cursor';
const comment = (id: string, body: string, day = 14) =>
  ({ id, body, author: 'fixture-author', createdAt: `2026-03-${day}T12:00:00Z` });

async function openIssues(page: Page) {
  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  await page.getByRole('menu', { name: 'Tools' }).getByRole('menuitem', { name: /issues/i }).click();
  await dialog(page).waitFor();
}

async function showList(page: Page, index = 0, id = projectId, items = [selected, neighbor]) {
  await expectRequest(page, 'list', index, { projectId: id, state: 'open', labels: [] });
  await deliver(page, 'list', index, { result: {
    repo: items[0].repo, issues: items,
    pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
  } });
}

async function showDetail(page: Page, item = selected, index = 0, id = projectId, body = description) {
  await button(page, item.title).click();
  await expectRequest(page, 'detail', index, { projectId: id, number: item.number });
  await deliver(page, 'detail', index, { result: { number: item.number, body } });
  await text(page, body).waitFor();
}

async function showComments(page: Page, index: number, number: number, comments: ReturnType<typeof comment>[], startCursor: string | null = null) {
  await deliver(page, 'comments', index, { result: { number, comments, pageInfo: { hasPreviousPage: startCursor !== null, startCursor } } });
}

async function assertReadingOrder(page: Page, markers: string[]) {
  const topPositions = await Promise.all(markers.map(body => text(page, body).evaluate(node => node.getBoundingClientRect().top)));
  assert.ok(topPositions.every((top, index) => index === 0 || top > topPositions[index - 1]), markers.join(' before '));
}

test('S2.1 shows the latest comments under the description and loads older comments in chronological order', async () => withViewer(async (page, blockedRequests) => {
  await openIssues(page);
  await showList(page);
  assert.deepEqual(await requests(page, 'comments'), [], 'the list must not read comments');
  await showDetail(page);
  await expectRequest(page, 'comments', 0, target);
  const loading = dialog(page).getByText(/loading (?:issue )?comments/i);
  await loading.waitFor();
  assert.equal(await text(page, description).isVisible(), true);

  const guide = 'https://docs.example.invalid/comment-guide';
  const image = 'https://media.example.invalid/comment.png';
  const latestBody = 'Latest fixture with safe formatting.';
  const body = `Latest fixture with **safe formatting**.\n\n[Fixture guide](${guide})\n\n<i data-fixture-html="yes">Harmless text</i>\n\n[Unsafe fixture](fixture:preview)\n\n![Fixture image](${image})`;
  await showComments(page, 0, selected.number, [comment('latest', body), comment('newer', 'Newer fixture', 15)], olderCursor);
  await text(page, latestBody).waitFor();
  assert.equal(await loading.isVisible(), false);
  await dialog(page).locator('strong').filter({ hasText: /^safe formatting$/ }).waitFor();
  assert.ok(await text(page, 'fixture-author').first().isVisible());
  assert.ok(await dialog(page).getByText(/Mar(?:ch)? 14,? 2026|3\/14\/2026|2026-03-14/).first().isVisible());
  assert.equal(await dialog(page).getByRole('link', { name: 'Fixture guide' }).getAttribute('href'), guide);
  assert.equal(await dialog(page).locator('[data-fixture-html], img, a[href^="fixture:"]').count(), 0);
  assert.ok(!blockedRequests.includes(image), 'no comment image fetch');
  await assertReadingOrder(page, [description, latestBody, 'Newer fixture']);

  await older(page).click();
  await expectRequest(page, 'comments', 1, { ...target, before: olderCursor });
  assert.equal(await text(page, description).isVisible(), true);
  assert.equal(await text(page, latestBody).isVisible(), true);
  await showComments(page, 1, selected.number, [comment('old', 'Older fixture', 12)]);
  await text(page, 'Older fixture').waitFor();
  await assertReadingOrder(page, [description, 'Older fixture', latestBody, 'Newer fixture']);
  assert.equal(await older(page).isVisible(), false);
  assert.deepEqual(await requests(page, 'detail'), [{ payload: target }]);
}));

test('S2.1 distinguishes a comment read failure from an empty conversation and retries without reloading the description', async () => withViewer(async page => {
  await openIssues(page);
  await showList(page);
  await showDetail(page);
  await expectRequest(page, 'comments', 0, target);
  const diagnostic = 'Synthetic comment transport diagnostic';
  const empty = dialog(page).getByText(/^No comments\b/i);
  const failure = dialog(page).getByText(/(?:could not|unable to|failed to|error).*(?:load|read|loading|reading).*comments/i);
  const retry = button(page, /^(?:Retry|Retry comments)$/i);
  await deliver(page, 'comments', 0, { error: diagnostic });
  await failure.waitFor();
  assert.equal(await empty.isVisible(), false);
  assert.equal(await text(page, diagnostic).count(), 0);
  assert.equal(await text(page, description).isVisible(), true);
  await retry.click();
  await expectRequest(page, 'comments', 1, target);
  assert.equal(await text(page, description).isVisible(), true);
  await showComments(page, 1, selected.number, []);
  await empty.waitFor();
  assert.equal(await failure.isVisible(), false);
  assert.equal(await retry.isVisible(), false);
  assert.equal(await text(page, description).isVisible(), true);
  assert.deepEqual(await requests(page, 'detail'), [{ payload: target }]);
  assert.deepEqual(await requests(page, 'mutate'), []);
}));

test('S2.2 refreshes the latest comments only after a confirmed post without leaving detail or posting twice', async () => withViewer(async page => {
  await openIssues(page);
  await showList(page);
  await showDetail(page);
  await expectRequest(page, 'comments', 0, target);
  const existing = comment('existing', 'Existing fixture comment');
  await showComments(page, 0, selected.number, [existing], olderCursor);
  await text(page, existing.body).waitFor();
  await expectRequest(page, 'capabilities', 1, target);
  await deliver(page, 'capabilities', 1, { result: {
    canCreate: false, canComment: true, canEdit: false, canClose: false, canReopen: false,
  } });
  const posted = comment('posted', 'New fixture comment', 15);
  const editor = dialog(page).getByRole('textbox', { name: 'Comment', exact: true });
  const post = button(page, 'Post comment');
  const status = dialog(page).getByRole('status').filter({ hasText: /^Posting comment\u2026$/ });
  const renderedPost = dialog(page).getByRole('article').getByText(posted.body, { exact: true });
  await editor.fill(posted.body);
  await post.click();
  const mutation = { ...target, operation: 'comment', body: posted.body };
  await expectRequest(page, 'mutate', 0, mutation);
  await status.waitFor();
  assert.equal(await editor.isVisible(), true, 'keep the draft visible while posting');
  assert.equal(await post.isVisible(), true);
  assert.equal(await editor.isDisabled(), true);
  assert.equal(await post.isDisabled(), true);
  assert.equal(await editor.inputValue(), posted.body);
  assert.deepEqual(await requests(page, 'comments'), [{ payload: target }]);
  assert.equal(await renderedPost.count(), 0);

  await deliver(page, 'mutate', 0, { error: 'GitHub denied this issue operation' });
  await dialog(page).getByRole('alert').waitFor();
  assert.equal(await status.isVisible(), false);
  assert.equal(await editor.isEnabled(), true);
  assert.equal(await post.isEnabled(), true);
  assert.equal(await editor.inputValue(), posted.body);
  assert.equal(await renderedPost.count(), 0);
  assert.deepEqual(await requests(page, 'comments'), [{ payload: target }]);
  assert.deepEqual(await requests(page, 'mutate'), [{ payload: mutation }]);

  await post.click();
  await expectRequest(page, 'mutate', 1, mutation);
  await deliver(page, 'mutate', 1, { result: { operation: 'comment', number: selected.number, url: selected.url } });
  await expectRequest(page, 'comments', 1, target);
  await expectRequest(page, 'detail', 1, target); // Preserve the existing CRUD detail reload.
  await deliver(page, 'detail', 1, { result: { number: selected.number, body: description } });
  await showComments(page, 1, selected.number, [existing, posted], olderCursor);
  await renderedPost.waitFor();
  assert.equal(await text(page, existing.body).isVisible(), true);
  assert.equal(await text(page, description).isVisible(), true);
  assert.equal(await button(page, 'Back to issues').isVisible(), true);
  assert.equal(page.url(), `${origin}/`);
  assert.deepEqual(await requests(page, 'mutate'), [{ payload: mutation }, { payload: mutation }]);
  assert.deepEqual(await requests(page, 'comments'), [{ payload: target }, { payload: target }]);
  assert.equal((await requests(page, 'list')).length, 1);
}));

for (const scope of ['issue', 'project'] as const) {
  test(`S2.2 ignores a late comment page from another ${scope}`, async () => withViewer(async page => {
    await openIssues(page);
    await showList(page);
    await showDetail(page);
    await expectRequest(page, 'comments', 0, target);
    let staleIndex = 0;
    let item = neighbor;
    let id = projectId;
    if (scope === 'issue') {
      const firstComment = comment('first', 'Previous issue comment');
      await showComments(page, 0, selected.number, [firstComment], olderCursor);
      await text(page, firstComment.body).waitFor();
      await older(page).click();
      staleIndex = 1;
      await expectRequest(page, 'comments', staleIndex, { ...target, before: olderCursor });
      await button(page, 'Back to issues').click();
      assert.equal((await requests(page, 'list')).length, 1);
    } else {
      const project = projects[1];
      id = project.id;
      item = issue(selected.number, 'Same number in Project B', 'example/project-b');
      await page.evaluate(project => window.dispatchEvent(new CustomEvent('viewer:storage_synced', {
        detail: { projects: { projects: [project], activeProjectId: project.id } },
      })), project);
      await page.locator('.project-tile[aria-current="true"][aria-label="Project B"]').waitFor();
      if (!(await dialog(page).isVisible())) await openIssues(page);
      await showList(page, 1, id, [item]);
    }
    const currentBody = 'Current fixture description';
    const current = comment('current', 'Current fixture conversation');
    await showDetail(page, item, 1, id, currentBody);
    await expectRequest(page, 'comments', staleIndex + 1, { projectId: id, number: item.number });
    await showComments(page, staleIndex + 1, item.number, [current]);
    await text(page, current.body).waitFor();
    const stale = comment('stale', 'Stale fixture conversation');
    await showComments(page, staleIndex, selected.number, [stale], olderCursor);
    assert.equal(await page.getByText(stale.body, { exact: true }).count(), 0);
    assert.equal(await text(page, 'Previous issue comment').count(), 0);
    assert.equal(await text(page, current.body).isVisible(), true);
    assert.equal(await text(page, currentBody).isVisible(), true);
    assert.equal(await older(page).isVisible(), false);
  }));
}
