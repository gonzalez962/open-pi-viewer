import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';

const origin = 'http://viewer-issue-writes.test';
const projects = [
  { id: 'issues-a', path: '/fixture/a', customName: 'Project A', createdAt: '2026-01-01' },
  { id: 'issues-b', path: '/fixture/b', customName: 'Project B', createdAt: '2026-01-01' },
];
const cmds = {
  list: 'list_project_github_issues', detail: 'get_project_github_issue_detail',
  capabilities: 'get_project_github_issue_write_capabilities', mutate: 'mutate_project_github_issue',
} as const;
type Command = keyof typeof cmds;
type Payload = { projectId?: string; number?: number; workingDirectory?: string; state?: string };
type Reply = { result: unknown } | { error: string };
type Call = { cmd: string; args: { payload?: Payload } };
type MockIpc = { calls: Call[]; deliver(cmd: Command, index: number, reply: Reply): void };
const blocked = { canCreate: false, canComment: false, canEdit: false, canClose: false, canReopen: false };
const denied = 'GitHub denied this issue operation';
const initial = { projectId: projects[0].id, state: 'open', labels: [] };
const markdown = '### Synthetic draft\n\nA **multi-line** example.';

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

async function withViewer(run: (page: Page) => Promise<void>) {
  const bundle = await bundleViewer();
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(3000);
    await page.context().route('**/*', route => route.request().url() === `${origin}/` && route.request().isNavigationRequest()
      ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }) : route.abort());
    await page.context().routeWebSocket('**/*', socket => socket.close());
    await page.goto(origin);
    await page.evaluate(({ projects, cmds }) => {
      const [active] = projects;
      localStorage.setItem('pi_viewer_projects', JSON.stringify({ projects, activeProjectId: active.id }));
      localStorage.setItem('pi_viewer_connect_config', JSON.stringify({
        nodePath: '/node', piEntrypoint: '/pi.js', workingDirectory: active.path,
      }));
      localStorage.setItem('pi_viewer_ui_preferences', JSON.stringify({ language: 'en' }));
      const calls: Call[] = [];
      const pending: Record<Command, Array<(reply: Response) => void>> = { list: [], detail: [], capabilities: [], mutate: [] };
      const ipc: MockIpc = {
        calls,
        deliver(cmd, index, reply) { pending[cmd][index](Response.json(reply)); },
      };
      Object.assign(window, { fixtureIpc: ipc });
      window.fetch = async (input, options) => {
        if (input !== '/api/ipc') return Response.json({}, { status: 404 });
        const call: Call = JSON.parse(String(options?.body));
        calls.push(call);
        const issueCommand = (Object.keys(cmds) as Command[]).find(key => cmds[key] === call.cmd);
        if (issueCommand) return new Promise<Response>(resolve => pending[issueCommand].push(resolve));
        const cwd = call.args.payload?.workingDirectory ?? active.path;
        switch (call.cmd) {
          case 'connect': return Response.json({ result: { canonicalCwd: cwd, sessionId: cwd, messages: [], activity: 'idle' } });
          case 'get_custom_providers': return Response.json({ result: { providers: {} } });
          case 'get_mcp_servers': return Response.json({ result: { servers: [] } });
          case 'get_sdd_profiles': return Response.json({ result: { profiles: [] } });
          default: return Response.json({ result: [] });
        }
      };
    }, { projects, cmds });
    await page.addStyleTag({ content: bundle.styles });
    await page.addScriptTag({ content: bundle.script });
    await page.locator('.project-tile[aria-current="true"][aria-label="Project A"]').waitFor();
    await run(page);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

async function expectRequest(page: Page, cmd: Command, index: number, payload: object) {
  const args = await page.waitForFunction(({ name, index }) => {
    const { calls } = (window as unknown as { fixtureIpc: MockIpc }).fixtureIpc;
    return calls.filter(call => call.cmd === name)[index]?.args;
  }, { name: cmds[cmd], index }).catch(error => {
    throw new Error(`Expected browser IPC ${cmds[cmd]} #${index + 1} with ${JSON.stringify(payload)}: ${String(error)}`);
  });
  assert.deepEqual(await args.jsonValue(), { payload });
}

function requests(page: Page, cmd: Command) {
  return page.evaluate(name => (window as unknown as { fixtureIpc: MockIpc }).fixtureIpc.calls
    .filter(call => call.cmd === name).map(call => call.args), cmds[cmd]);
}

function deliver(page: Page, cmd: Command, index: number, reply: Reply) {
  return page.evaluate(async ({ cmd, index, reply }) => {
    (window as unknown as { fixtureIpc: MockIpc }).fixtureIpc.deliver(cmd, index, reply);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, { cmd, index, reply });
}

const dialog = (page: Page) => page.getByRole('dialog', { name: /issues/i });
const button = (page: Page, name: string | RegExp) => dialog(page).getByRole('button', { name, exact: true });
const back = (page: Page) => button(page, 'Back to issues');
const field = (page: Page, name: RegExp) => dialog(page).getByRole('textbox', { name });
const stateFilter = (page: Page) => dialog(page).getByRole('combobox', { name: 'State' });
const issue = (number: number, title: string, state: 'open' | 'closed' = 'open', repo = 'example/project-a') =>
  ({ number, title, state, repo, url: `https://github.com/${repo}/issues/${number}`, labels: ['bug'] });
const selected = { ...issue(17, 'Synthetic first issue'), labelColors: { bug: 'fef2c0' } };
const neighbor = issue(25, 'Synthetic neighbor issue');
const issuePage = (issues: ReturnType<typeof issue>[]) => ({
  repo: issues[0].repo, issues, pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
});

async function openIssues(page: Page) {
  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  await page.getByRole('menu', { name: 'Tools' }).getByRole('menuitem', { name: /issues/i }).click();
  await dialog(page).waitFor();
}

async function showList(page: Page, index: number, payload: object, items: ReturnType<typeof issue>[] = [selected, neighbor]) {
  await expectRequest(page, 'list', index, payload);
  await deliver(page, 'list', index, { result: issuePage(items) });
}

async function showDetail(page: Page, item: ReturnType<typeof issue> = selected, index = 0, projectId = initial.projectId, body = 'Original fixture description') {
  await button(page, item.title).click();
  await expectRequest(page, 'detail', index, { projectId, number: item.number });
  await deliver(page, 'detail', index, { result: { number: item.number, body } });
  await dialog(page).getByText(body, { exact: true }).waitFor();
}

const actions = {
  create: { capability: 'canCreate', button: /^(New|Create) issue$/i, success: /issue created|created (?:an? |the )?issue/i },
  comment: { capability: 'canComment', button: /^(Add|Post|Submit) comment$|^Comment$/i, success: /comment (?:added|posted)|(?:added|posted) (?:a |the )?comment/i },
  edit: { capability: 'canEdit', button: /^Edit(?: issue)?$/i, success: /issue (?:updated|saved)|changes saved/i },
  close: { capability: 'canClose', button: /^Close issue$/i, success: /issue closed|closed (?:the )?issue/i },
  reopen: { capability: 'canReopen', button: /^Reopen(?: issue)?$/i, success: /issue reopened|reopened (?:the )?issue/i },
} as const;
type Operation = keyof typeof actions;
const operations = Object.keys(actions) as Operation[];
const action = (page: Page, operation: Operation) => button(page, actions[operation].button);
const feedback = (page: Page, operation: Operation) => dialog(page).getByText(actions[operation].success);

async function assertUnavailable(page: Page, except?: Operation) {
  for (const operation of operations) {
    if (operation === except) continue;
    const control = action(page, operation);
    assert.ok(!(await control.isVisible()) || await control.isDisabled(), `${operation} must not be enabled`);
  }
}

async function grantOnly(page: Page, operation: Operation, index: number, projectId: string, number?: number) {
  await expectRequest(page, 'capabilities', index, { projectId, ...(number === undefined ? {} : { number }) });
  await assertUnavailable(page);
  await deliver(page, 'capabilities', index, { result: { ...blocked, [actions[operation].capability]: true } });
  await action(page, operation).waitFor();
  await assertUnavailable(page, operation);
}

async function submit(page: Page, operation: Operation, title: string, body: string) {
  if (operation === 'create' || operation === 'edit') {
    await action(page, operation).click();
    // The composer replaces the browse/read surface without leaving the Issues dialog.
    assert.equal(await stateFilter(page).isVisible(), false);
    assert.equal(await dialog(page).getByRole('paragraph').filter({ hasText: 'Original fixture description' }).isVisible(), false);
    const editor = await field(page, /^Description$/i).boundingBox();
    assert.ok(editor && editor.height >= 200, 'the description has room for a multiline draft');
    await field(page, /^Title$/i).fill(title);
    await field(page, /^Description$/i).fill(body);
    await button(page, operation === 'create' ? /^(Create(?: issue)?|Submit)$/i : /^Save(?: changes| issue)?$/i).click();
  } else if (operation === 'comment') {
    await field(page, /^Comment$/i).fill(body);
    await action(page, operation).click();
  } else {
    await action(page, operation).click();
  }
}

test('S3.1 leaves filtered list and detail usable when write capabilities are missing or denied', async () => withViewer(async page => {
  await openIssues(page);
  await showList(page, 0, initial);
  await expectRequest(page, 'capabilities', 0, { projectId: initial.projectId });
  await deliver(page, 'capabilities', 0, { result: null });
  await assertUnavailable(page);
  const filtered = { ...initial, state: 'closed', labels: ['bug'] };
  await field(page, /labels/i).fill('bug');
  await stateFilter(page).selectOption('closed');
  const closed = { ...selected, state: 'closed' as const };
  await showList(page, 1, filtered, [closed]);
  await showDetail(page, closed);
  await expectRequest(page, 'capabilities', 1, { projectId: initial.projectId, number: closed.number });
  await deliver(page, 'capabilities', 1, { error: denied });
  await assertUnavailable(page);
  await back(page).click();
  assert.equal(await stateFilter(page).inputValue(), 'closed');
  assert.equal(await field(page, /labels/i).inputValue(), 'bug');
  assert.equal(await button(page, closed.title).isVisible(), true);
  assert.deepEqual(await requests(page, 'list'), [initial, filtered].map(payload => ({ payload })));
  assert.deepEqual(await requests(page, 'mutate'), []);
}));

for (const operation of operations) {
  test(`S3.1/S3.2 gates ${operation} on its capability and refreshes after success`, async () => withViewer(async page => {
    await openIssues(page);
    await showList(page, 0, initial);
    const projectId = initial.projectId;
    const listPayload = operation === 'close' || operation === 'reopen' ? { ...initial, state: 'all' } : initial;
    const listIndex = listPayload === initial ? 0 : 1;
    const item = operation === 'reopen' ? { ...selected, state: 'closed' as const } : selected;
    if (listIndex) {
      await stateFilter(page).selectOption('all');
      await showList(page, listIndex, listPayload, [item, neighbor]);
    }
    const listCapabilities = { projectId };
    if (operation === 'create') {
      await grantOnly(page, operation, 0, projectId);
    } else {
      await expectRequest(page, 'capabilities', 0, listCapabilities);
      await deliver(page, 'capabilities', 0, { result: blocked });
      await showDetail(page, item);
      await grantOnly(page, operation, 1, projectId, item.number);
    }

    const title = operation === 'create' ? 'New synthetic issue' : 'Edited synthetic issue';
    const body = operation === 'edit' ? '' : markdown;
    const target = operation === 'create' ? listCapabilities : { projectId, number: item.number };
    const content = operation === 'create' || operation === 'edit' ? { title, body } : operation === 'comment' ? { body } : {};
    await submit(page, operation, title, body);
    await expectRequest(page, 'mutate', 0, { ...target, operation, ...content });
    assert.equal(await feedback(page, operation).count(), 0, 'do not claim success before IPC settles');

    const changed = operation === 'create' ? issue(42, title)
      : operation === 'edit' ? { ...item, title }
        : operation === 'close' ? { ...item, state: 'closed' as const }
          : { ...item, state: 'open' as const };
    await deliver(page, 'mutate', 0, { result: { operation, number: changed.number, url: changed.url } });
    await feedback(page, operation).waitFor();
    if (operation === 'comment' || operation === 'edit') {
      await expectRequest(page, 'detail', 1, target);
      const refreshedBody = operation === 'edit' ? '' : 'Refreshed fixture description';
      await deliver(page, 'detail', 1, { result: { number: item.number, body: refreshedBody } });
      if (refreshedBody) await dialog(page).getByText(refreshedBody, { exact: true }).waitFor();
      else await dialog(page).getByText('This issue has no description.', { exact: true }).waitFor();
    }
    if (operation !== 'comment') {
      if (await back(page).isVisible()) await back(page).click();
      await showList(page, listIndex + 1, listPayload, operation === 'create' ? [changed, selected, neighbor] : [changed, neighbor]);
      await button(page, changed.title).waitFor();
      const row = dialog(page).getByRole('listitem').filter({
        has: page.getByRole('button', { name: changed.title, exact: true }),
      });
      await row.getByText(new RegExp(`^${changed.state}$`, 'i')).waitFor();
      assert.equal(await stateFilter(page).inputValue(), listPayload.state);
    }
    assert.equal((await requests(page, 'mutate')).length, 1);
  }));
}

test('S3.2 a denied edit reports failure, retains the draft, and does not refresh', async () => withViewer(async page => {
  await openIssues(page);
  await showList(page, 0, initial);
  await expectRequest(page, 'capabilities', 0, { projectId: initial.projectId });
  await deliver(page, 'capabilities', 0, { result: blocked });
  await showDetail(page);
  await grantOnly(page, 'edit', 1, initial.projectId, selected.number);
  const title = 'Synthetic unsaved title';
  await submit(page, 'edit', title, markdown);
  await expectRequest(page, 'mutate', 0, { projectId: initial.projectId, number: selected.number, operation: 'edit', title, body: markdown });
  await deliver(page, 'mutate', 0, { error: denied });
  const alert = dialog(page).getByRole('alert').filter({ hasText: /denied|permission|could not|failed|unable/i });
  await alert.waitFor();
  assert.equal(await feedback(page, 'edit').count(), 0);
  assert.equal(await field(page, /^Title$/i).inputValue(), title);
  assert.equal(await field(page, /^Description$/i).inputValue(), markdown);
  assert.deepEqual(await requests(page, 'list'), [{ payload: initial }]);
  assert.deepEqual(await requests(page, 'detail'), [{ payload: { projectId: initial.projectId, number: selected.number } }]);
  assert.equal((await requests(page, 'mutate')).length, 1);
}));

for (const scope of ['selection', 'project'] as const) {
  test(`S3.2 a late edit result leaves the current ${scope} untouched`, async () => withViewer(async page => {
    await openIssues(page);
    await showList(page, 0, initial);
    await expectRequest(page, 'capabilities', 0, { projectId: initial.projectId });
    await deliver(page, 'capabilities', 0, { result: blocked });
    await showDetail(page);
    await grantOnly(page, 'edit', 1, initial.projectId, selected.number);
    const title = 'Late synthetic title';
    await submit(page, 'edit', title, markdown);
    await expectRequest(page, 'mutate', 0, { projectId: initial.projectId, number: selected.number, operation: 'edit', title, body: markdown });

    let projectId = initial.projectId;
    let item = neighbor;
    if (scope === 'selection') {
      await back(page).click();
    } else {
      await page.evaluate(project => window.dispatchEvent(new CustomEvent('viewer:storage_synced', {
        detail: { projects: { projects: [project], activeProjectId: project.id } },
      })), projects[1]);
      await page.locator('.project-tile[aria-current="true"][aria-label="Project B"]').waitFor();
      if (!(await dialog(page).isVisible())) await openIssues(page);
      projectId = projects[1].id;
      item = issue(selected.number, 'Same issue number in Project B', 'open', 'example/project-b');
      await showList(page, 1, { ...initial, projectId }, [item]);
    }
    const currentBody = 'Current fixture description';
    await showDetail(page, item, 1, projectId, currentBody);
    await deliver(page, 'mutate', 0, { result: { operation: 'edit', number: selected.number, url: selected.url } });
    assert.equal(await dialog(page).getByText(currentBody, { exact: true }).isVisible(), true);
    assert.equal(await dialog(page).getByRole('heading', { name: `#${item.number} ${item.title}` }).isVisible(), true);
    assert.equal(await feedback(page, 'edit').count(), 0);
    assert.equal(await dialog(page).getByText(title, { exact: true }).count(), 0);
    assert.deepEqual(await requests(page, 'detail'), [
      { payload: { projectId: initial.projectId, number: selected.number } }, { payload: { projectId, number: item.number } },
    ]);
    if (scope === 'project') assert.deepEqual(await requests(page, 'list'), [initial, { ...initial, projectId }].map(payload => ({ payload })));
  }));
}

const labelTarget = { projectId: initial.projectId, number: selected.number };
const assignedLabel = { id: 'label-bug', name: 'bug', color: 'fef2c0' };
const unusedLabel = { id: 'label-docs', name: 'documentation', color: '0075ca' };
const editLabels = (page: Page) => button(page, 'Edit labels');
const saveLabels = (page: Page) => button(page, 'Save labels');
const labelChoice = (page: Page, name: string) => dialog(page).getByRole('checkbox', { name, exact: true });
const detailHeader = (page: Page) => dialog(page).locator('.github-issues-detail-header');
const detailLabel = (page: Page, name: string | RegExp) => detailHeader(page).getByText(name, { exact: true });
const description = 'Original fixture description';

async function showLabelDetail(page: Page, canLabel: boolean, beforeDetail?: () => Promise<void>) {
  await openIssues(page);
  await showList(page, 0, initial);
  await expectRequest(page, 'capabilities', 0, { projectId: initial.projectId });
  await deliver(page, 'capabilities', 0, { result: blocked });
  await beforeDetail?.();
  await showDetail(page);
  await expectRequest(page, 'capabilities', 1, labelTarget);
  await deliver(page, 'capabilities', 1, { result: { ...blocked, canEdit: !canLabel, canLabel } });
}

async function openLabelEditor(page: Page) {
  await editLabels(page).click();
  await expectRequest(page, 'detail', 1, { ...labelTarget, includeLabelCatalog: true });
  await deliver(page, 'detail', 1, { result: { number: selected.number, body: description,
    labelEditor: { assigned: [assignedLabel], catalog: [assignedLabel, unusedLabel] } } });
  await labelChoice(page, assignedLabel.name).waitFor();
}

function deliverLabels(page: Page, labels: string[], labelColors?: Record<string, string>) {
  return deliver(page, 'mutate', 0, { result: { operation: 'labels', number: selected.number, url: selected.url, labels, labelColors } });
}

test('uses the GitHub label color in the issue list and read-only detail header', async () => withViewer(async page => {
  const background = (chip: ReturnType<Page['locator']>) => chip.evaluate(node => getComputedStyle(node).backgroundColor);
  await showLabelDetail(page, false, async () => {
    const row = dialog(page).getByRole('listitem').filter({ hasText: selected.title });
    assert.equal(await background(row.getByText(assignedLabel.name, { exact: true })), 'rgb(254, 242, 192)');
  });
  assert.equal(await background(detailLabel(page, assignedLabel.name)), 'rgb(254, 242, 192)');
  assert.equal(await detailHeader(page).getByText(/#[0-9a-f]{6}/i).count(), 0);
}));

test('Labels S1.1 preselects assignments, offers unused labels and updates the open detail on save', async () => withViewer(async page => {
  await showLabelDetail(page, true);
  await editLabels(page).waitFor();
  assert.deepEqual(await requests(page, 'detail'), [{ payload: labelTarget }], 'do not load the catalog until the editor opens');
  await openLabelEditor(page);
  assert.equal(await labelChoice(page, assignedLabel.name).isChecked(), true);
  assert.equal(await labelChoice(page, unusedLabel.name).isChecked(), false);
  const editor = dialog(page).getByRole('region', { name: 'Edit labels' });
  assert.equal(await editor.getByText(/#[0-9a-f]{6}/i).count(), 0);
  const labelColors = (name: string) => editor.getByText(name, { exact: true }).evaluate(node => {
    const { backgroundColor, color } = getComputedStyle(node);
    return { backgroundColor, color };
  });
  assert.deepEqual(await labelColors(unusedLabel.name), { backgroundColor: 'rgb(0, 117, 202)', color: 'rgb(255, 255, 255)' });
  assert.deepEqual(await labelColors(assignedLabel.name), { backgroundColor: 'rgb(254, 242, 192)', color: 'rgb(0, 0, 0)' });
  await labelChoice(page, unusedLabel.name).check();
  await saveLabels(page).click();
  await expectRequest(page, 'mutate', 0, { ...labelTarget, operation: 'labels', addLabelIds: [unusedLabel.id], removeLabelIds: [] });
  await deliverLabels(page, [assignedLabel.name, unusedLabel.name], { bug: assignedLabel.color, documentation: unusedLabel.color });
  await saveLabels(page).waitFor({ state: 'hidden' });
  assert.equal(await detailLabel(page, unusedLabel.name).evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(0, 117, 202)');
  assert.equal(await detailLabel(page, assignedLabel.name).isVisible(), true);
  assert.equal(await dialog(page).getByRole('heading', { name: `#${selected.number} ${selected.title}` }).isVisible(), true);
  assert.equal((await requests(page, 'mutate')).length, 1);
}));

test('Labels S1.2 saves an empty selection without editing the title, description or state', async () => withViewer(async page => {
  await showLabelDetail(page, true);
  await openLabelEditor(page);
  await labelChoice(page, assignedLabel.name).uncheck();
  await saveLabels(page).click();
  await expectRequest(page, 'mutate', 0, { ...labelTarget, operation: 'labels', addLabelIds: [], removeLabelIds: [assignedLabel.id] });
  await deliverLabels(page, []);
  await saveLabels(page).waitFor({ state: 'hidden' });
  assert.equal(await detailLabel(page, assignedLabel.name).count(), 0);
  assert.equal(await dialog(page).getByRole('heading', { name: `#${selected.number} ${selected.title}` }).isVisible(), true);
  assert.equal(await dialog(page).getByText(description, { exact: true }).isVisible(), true);
  assert.equal(await detailLabel(page, /^open$/i).isVisible(), true);
  assert.equal((await requests(page, 'mutate')).length, 1);
}));

test('Labels S1.3 shows no label editor when the active identity can edit text but cannot label', async () => withViewer(async page => {
  await showLabelDetail(page, false);
  await action(page, 'edit').waitFor(); // The issue's capability response has settled.
  assert.equal(await editLabels(page).count(), 0);
  assert.equal(await detailLabel(page, assignedLabel.name).isVisible(), true);
  assert.deepEqual(await requests(page, 'detail'), [{ payload: labelTarget }]);
  assert.deepEqual(await requests(page, 'mutate'), []);
}));

test('Labels S1.1/S1.2 reports a partial save and reconciles current labels without retrying', async () => withViewer(async page => {
  await showLabelDetail(page, true);
  await openLabelEditor(page);
  await labelChoice(page, assignedLabel.name).uncheck();
  await labelChoice(page, unusedLabel.name).check();
  await saveLabels(page).click();
  const write = { ...labelTarget, operation: 'labels', addLabelIds: [unusedLabel.id], removeLabelIds: [assignedLabel.id] };
  await expectRequest(page, 'mutate', 0, write);
  await deliver(page, 'mutate', 0, { error: denied });
  await dialog(page).getByRole('alert').filter({ hasText: /denied|permission/i }).waitFor();
  await expectRequest(page, 'detail', 2, { ...labelTarget, includeLabelCatalog: true });
  await deliver(page, 'detail', 2, { result: { number: selected.number, body: description,
    labelEditor: { assigned: [assignedLabel, unusedLabel], catalog: [assignedLabel, unusedLabel] } } });
  await saveLabels(page).waitFor({ state: 'hidden' });
  assert.equal(await detailLabel(page, assignedLabel.name).isVisible(), true);
  assert.equal(await detailLabel(page, unusedLabel.name).isVisible(), true);
  assert.equal(await dialog(page).getByText('Labels updated', { exact: true }).count(), 0);
  assert.deepEqual(await requests(page, 'mutate'), [{ payload: write }]);
}));
