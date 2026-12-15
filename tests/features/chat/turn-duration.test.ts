import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';

const origin = 'http://turn-duration.test';
const owner = { cwd: '/fixture', sessionId: 'one', sessionFile: '/fixture/one.jsonl' };
const model = { provider: 'openai', id: 'fixture-model', name: 'fixture-model', reasoning: true, input: ['text', 'image'] };
const prompt = 'Inspect the fixture';
const answer = 'Inspection complete';
const timestamp = 1704067200000;
const text = (value: string) => [{ type: 'text', text: value }];
const user = { role: 'user', content: text(prompt), timestamp };
const args = { path: 'fixture.txt' };
const tool = { toolCallId: 'call_read_fixture', toolName: 'read' };
const output = { content: text('fixture data'), isError: false };
const result = { role: 'toolResult', timestamp: timestamp + 1900, ...tool, ...output };
const assistant = {
  role: 'assistant', provider: model.provider, model: model.id, api: 'openai-responses',
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
};
const toolCall = { ...assistant, content: [{ type: 'toolCall', id: tool.toolCallId, name: tool.toolName, arguments: args }],
  stopReason: 'toolUse', timestamp: timestamp + 200 };
const final = { ...assistant, content: text(answer), stopReason: 'stop', timestamp: timestamp + 2400 };
const history = [user, toolCall, result, final];

let browser: Browser;
let script: string;
before(async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { App } from './src/app/App';
      createRoot(document.getElementById('root')).render(<App />);
    ` },
    bundle: true, write: false, platform: 'browser', format: 'iife', tsconfig: 'tsconfig.app.json',
    loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"test"' },
  });
  script = bundle.outputFiles[0].text;
  browser = await chromium.launch({ headless: true });
});
after(async () => { await browser?.close(); });

type Owner = typeof owner;
type Model = typeof model;
type InitialConnect = Pick<import('../../../src/core/types/connection').ConnectResult, 'activity' | 'pendingExtensionPrompts'> & { messages: object[] };
type UiResponse = import('../../../src/core/types/events').ExtensionUiResponsePayload;
type ViewerOptions = { initialConnect?: InitialConnect; language?: string; sttEnabled?: boolean };

async function withViewer(run: (page: Page) => Promise<void>, { initialConnect, language = 'en', sttEnabled = false }: ViewerOptions = {}) {
  const page = await browser.newPage();
  try {
    page.setDefaultTimeout(5000);
    await page.route('**/*', route => route.request().url() === `${origin}/`
      ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' })
      : route.abort());
    const init = (defaults: { owner: Owner; model: Model; initialConnect?: InitialConnect; language: string; sttEnabled: boolean }) => {
      const { owner, messages = [] } = JSON.parse(sessionStorage.getItem('fixture-reopen') ?? 'null') ?? defaults;
      const fixtureUiResponses: UiResponse[] = [];
      const callbacks = new Map<number, (event: object) => void>();
      const listeners = new Map<string, Set<number>>();
      let next = 1;
      let elapsed = 0;
      const promptCommands: { command: string; payload?: { id: string; message?: string; streamingBehavior?: string } }[] = [];
      Date.now = () => 1704067200000 + elapsed;
      performance.now = () => elapsed;
      Object.assign(window, {
        fixtureUiResponses,
        isTauri: true,
        __TAURI_INTERNALS__: {
          transformCallback(callback: (event: object) => void) {
            const id = next++;
            callbacks.set(id, callback);
            return id;
          },
          unregisterCallback(id: number) { callbacks.delete(id); },
          async invoke(command: string, args: { event: string; handler: number; eventId: number; payload?: UiResponse & { message?: string; streamingBehavior?: string } }) {
            if (command === 'plugin:event|listen') {
              if (!listeners.has(args.event)) listeners.set(args.event, new Set());
              listeners.get(args.event)!.add(args.handler);
              return args.handler;
            }
            if (command === 'plugin:event|unlisten') {
              listeners.get(args.event)?.delete(args.eventId);
              return null;
            }
            if (command === 'connect') return { ...owner, canonicalCwd: owner.cwd, connected: true, messages, activity: 'idle', model: defaults.model, ...defaults.initialConnect };
            if (['send_prompt', 'abort', 'new_session', 'reset_session'].includes(command)) {
              promptCommands.push({ command, payload: args?.payload });
            }
            if (command === 'send_prompt') return { accepted: true, id: args.payload?.id };
            if (command === 'send_extension_ui_response' && args.payload) {
              fixtureUiResponses.push(args.payload);
              return { id: args.payload.id, success: true };
            }
            if (command === 'get_custom_providers') return { providers: {} };
            if (command === 'get_mcp_servers') return { servers: [] };
            if (command === 'get_engram_project') return 'fixture';
            if (command === 'get_sdd_profiles') return { profiles: [] };
            return null;
          },
        },
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
        fixturePromptCommands: () => promptCommands,
        fixtureEvent(at: number, payload: object) {
          elapsed = at;
          const event = 'pi://event';
          for (const id of listeners.get(event) ?? []) callbacks.get(id)?.({ event, id, payload: { ...owner, ...payload } });
        },
      });
      localStorage.setItem('pi_viewer_projects', JSON.stringify({
        projects: [{ id: 'p1', path: owner.cwd, createdAt: new Date(0).toISOString() }], activeProjectId: 'p1',
      }));
      localStorage.setItem('pi_viewer_connect_config', JSON.stringify({ nodePath: '/node', piEntrypoint: '/pi.js', workingDirectory: owner.cwd }));
      localStorage.setItem('pi_viewer_ui_preferences', JSON.stringify({ language: defaults.language, theme: 'dark', speech: { sttEnabled: defaults.sttEnabled } }));
    };
    await page.addInitScript({ content: `(() => {
      const __name = value => value;
      (${init.toString()})(${JSON.stringify({ owner, model, initialConnect, language, sttEnabled })});
    })()` });
    await page.goto(origin);
    await mount(page, initialConnect?.pendingExtensionPrompts?.[0]?.title);
    await run(page);
  } finally {
    await page.close();
  }
}

for (const name of ['ask_user_choice', 'ask_user_question']) {
  test(`S2.1 restores ${name} descriptions on initial connect and sends the original selection`, () => {
    const question = {
      question: 'Which delivery method should we use?',
      options: [
        { label: 'Morning delivery', description: 'Arrives before noon.' },
        { label: 'Evening delivery', description: 'Arrives after six.' },
      ],
    };
    const labels = question.options.map(option => option.label);
    const requestId = 'connect-prompt';
    const initialConnect: InitialConnect = {
      activity: 'waiting',
      messages: [user, {
        ...toolCall,
        content: [{ type: 'toolCall', id: 'call_connect_question', name,
          arguments: name === 'ask_user_question' ? { questions: [question] } : question }],
      }],
      pendingExtensionPrompts: [{
        type: 'extension_ui_request', id: requestId, method: 'select', title: question.question, options: labels,
      }],
    };

    return withViewer(async page => {
      const choices = page.getByRole('contentinfo').locator('.extension-prompt-choice-item');
      assert.deepEqual(await choices.locator('.extension-prompt-choice-label').allTextContents(), labels);
      const descriptions = await choices.evaluateAll(items => items.map(item => {
        const description = item.querySelector('button + .extension-prompt-choice-description');
        return description?.getClientRects().length ? description.textContent : null;
      }));

      // Check the existing response behavior before asserting the missing descriptions.
      await choices.getByRole('option').filter({ hasText: labels[1] }).click();
      await page.getByRole('contentinfo').locator('.extension-prompt-footer-actions .btn-extension-prompt-primary').click();
      const response = await page.waitForFunction(() => {
        if (!('fixtureUiResponses' in window) || !Array.isArray(window.fixtureUiResponses)) throw new Error('missing fixture response recorder');
        return window.fixtureUiResponses.length > 0 && window.fixtureUiResponses;
      }, undefined, { timeout: 5000 });
      await choices.first().waitFor({ state: 'hidden' });
      assert.deepEqual(await response.jsonValue(), [{
        id: requestId, method: 'select', value: labels[1], cwd: owner.cwd, sessionFile: owner.sessionFile,
      }]);
      assert.deepEqual(descriptions, question.options.map(option => option.description),
        'initial connect should restore both tool-call descriptions below their labels');
    }, { initialConnect });
  });
}

async function mount(page: Page, pendingTitle?: string) {
  await page.addScriptTag({ content: script });
  // A restored dialog replaces the prompt form, including its model indicator.
  const ready = pendingTitle
    ? page.getByRole('contentinfo').getByText(pendingTitle, { exact: true })
    : page.locator('.model-name').getByText(model.id, { exact: true });
  await ready.waitFor();
}

async function reopen(page: Page, owner: Owner, messages: object[]) {
  await page.evaluate(data => sessionStorage.setItem('fixture-reopen', JSON.stringify(data)), { owner, messages });
  await page.reload();
  await mount(page);
}

async function emit(page: Page, at: number, type: string, data: object = {}) {
  await page.evaluate(({ at, event }) => {
    if (!('fixtureEvent' in window) || typeof window.fixtureEvent !== 'function') throw new Error('missing fixture bridge');
    window.fixtureEvent(at, event);
  }, { at, event: { ...data, type } });
}

async function send(page: Page, value: string) {
  await page.locator('#prompt-input').fill(value);
  await page.locator('.prompt-action-btn.btn-send').click();
  await page.locator('.message-user').filter({ hasText: value }).waitFor();
}

async function message(page: Page, at: number, complete: { role: string; content: object[]; stopReason?: string }) {
  const initial = complete.role === 'assistant' ? { ...complete, content: [], stopReason: 'pending' } : complete;
  await emit(page, at, 'message_start', { message: initial });
  await emit(page, at + 100, 'message_end', { message: complete });
}

async function start(page: Page, observed = true) {
  await send(page, prompt);
  if (observed) await emit(page, 1000, 'agent_start');
  await emit(page, 1100, 'turn_start');
  await message(page, 1200, user);
}

async function throughTools(page: Page) {
  await message(page, 1700, toolCall);
  await emit(page, 2000, 'tool_execution_start', { ...tool, args });
  await emit(page, 9000, 'tool_execution_end', { ...tool, result: output, isError: false, durationMs: 7000 });
  await message(page, 9100, result);
  await emit(page, 9300, 'turn_end', { message: toolCall, toolResults: [result] });
  await emit(page, 9400, 'turn_start');
  await message(page, 10000, final);
  await emit(page, 10200, 'turn_end', { message: final, toolResults: [] });
}

async function lowLevelEnd(page: Page, messages: object[] = history, transport: 'desktop' | 'web' = 'desktop') {
  const end = { messages, willRetry: false };
  await emit(page, 11000, 'agent_end', end);
  // Desktop clones agent_end; web also synthesizes settlement but drops willRetry.
  // Neither synthetic frame has Pi's explicit aborted flag.
  await emit(page, 11000, 'agent_settled', transport === 'desktop' ? end : { messages });
}

async function metadata(page: Page, response = answer) {
  const card = page.locator('.message-assistant').filter({ has: page.getByText(response, { exact: true }) });
  return card.locator('[role="tooltip"]').evaluateAll(nodes => nodes.flatMap(node => Array.from(node.children, child => child.textContent ?? '')).join(' '));
}

const twelveSeconds = /\b(?:12(?:[.,]0+)?\s*(?:s\b|sec(?:ond)?s?\b)|00:12)(?!:\d)/i;
const duration = /\b(?:duration|elapsed|turn time)\b|\b\d+(?:[.,]\d+)?\s*(?:ms|s|sec(?:ond)?s?)\b/i;

test('S3.1 measures the whole observed turn, including tools, only at Pi settlement', () => withViewer(async page => {
  await start(page);
  await throughTools(page);
  assert.equal(await page.locator('.message-assistant').count(), 1, 'tool call and answer share a card');
  assert.doesNotMatch(await metadata(page), duration, 'a final assistant message is not a settled run');
  await lowLevelEnd(page);
  assert.doesNotMatch(await metadata(page), duration, 'a bridge-synthesized settle does not prove completion');
  await emit(page, 13000, 'agent_settled', { aborted: false });
  assert.match(await metadata(page), twelveSeconds, 'expected 12 s from browser-observed start to Pi settle, not 7 s of tool execution or the message timestamps');
}));

test('S1.1 reveals model and duration together beside the timestamp', () => withViewer(async page => {
  await page.addStyleTag({ path: 'src/features/chat/chat.css' });
  await start(page);
  await throughTools(page);
  await lowLevelEnd(page);
  await emit(page, 13000, 'agent_settled', { aborted: false });
  const card = page.locator('.message-assistant').filter({ has: page.getByText(answer, { exact: true }) });
  await card.waitFor();
  const trigger = card.locator('.message-header .message-time').getByRole('button', { name: 'Response details' });
  assert.equal(await trigger.count(), 1, 'the assistant timestamp has a response details button');
  const icon = trigger.locator('[aria-hidden="true"]');
  assert.match(await icon.evaluate(el => getComputedStyle(el).maskImage), /\/icons\/info\.svg/);
  assert.deepEqual(await trigger.evaluate(button => {
    const style = getComputedStyle(button);
    return [style.paddingLeft, style.paddingRight];
  }), ['0px', '0px']);
  const centerY = ({ y, height }: { y: number; height: number }) => y + height / 2;
  const timeBounds = await card.locator('.message-time').boundingBox();
  const iconBounds = await icon.boundingBox();
  assert.ok(timeBounds && iconBounds);
  assert.ok(Math.abs(centerY(timeBounds) - centerY(iconBounds)) <= 1, 'the timestamp and icon share a center line');
  const tooltip = card.getByRole('tooltip', { includeHidden: true });
  assert.equal(await tooltip.isVisible(), false);
  assert.equal(await card.locator('.message-footer').count(), 0);
  await trigger.hover();
  assert.equal(await tooltip.isVisible(), true);
  assert.deepEqual(await tooltip.locator(':scope > span').allTextContents(), ['openai/fixture-model', '12s']);
  await page.mouse.move(0, 0);
  assert.equal(await tooltip.isVisible(), false);
  await trigger.focus();
  assert.equal(await tooltip.isVisible(), true);
}));

test('S3.2 restores the idless Pi response duration on page reload only for its owner', () => withViewer(async page => {
  await start(page);
  await throughTools(page);
  await lowLevelEnd(page, history, 'web');
  assert.doesNotMatch(await metadata(page), duration, 'web-synthesized settle also lacks completion evidence');
  await emit(page, 13000, 'agent_settled', { aborted: false });
  await reopen(page, owner, history);
  const sameOwner = await metadata(page);
  // Cold web hydration adds JSONL entry IDs not present on the live RPC messages.
  const copiedHistory = history.map((entry, index) => ({ ...entry, id: `entry-${index}` }));
  await reopen(page, { ...owner, sessionFile: '/fixture/copy.jsonl' }, copiedHistory);
  assert.doesNotMatch(await metadata(page), duration, 'copy with identical sessionId and payload is not the same file');
  await reopen(page, { ...owner, cwd: '/different-connection', sessionFile: '/different-connection/one.jsonl' }, copiedHistory);
  assert.doesNotMatch(await metadata(page), duration, 'a different connection cannot claim the duration');
  await reopen(page, owner, copiedHistory);
  const diskHistory = await metadata(page);
  // If two cards in the same owner have the same raw anchors, neither is a unique match.
  await reopen(page, owner, [...history, ...history]);
  const duplicateCards = page.locator('.message-assistant').filter({ has: page.getByText(answer, { exact: true }) });
  assert.equal(await duplicateCards.count(), 2);
  for (const card of await duplicateCards.all()) assert.doesNotMatch(await card.locator('[role="tooltip"]').evaluateAll(nodes => nodes.map(n => n.textContent ?? '').join(' ')), duration);
  assert.deepEqual([sameOwner, diskHistory].map(value => twelveSeconds.test(value)), [true, true],
    `expected the saved 12 s in raw RPC and disk-backed history; got ${JSON.stringify([sameOwner, diskHistory])}`);
}));

for (const missing of ['start', 'finish'] as const) {
  test(`S1.2 does not display or restore a duration with no observed ${missing}`, () => withViewer(async page => {
    await page.addStyleTag({ path: 'src/features/chat/chat.css' });
    await start(page, missing !== 'start');
    await throughTools(page);
    await lowLevelEnd(page);
    if (missing !== 'finish') await emit(page, 13000, 'agent_settled', { aborted: false });
    const card = page.locator('.message-assistant').filter({ has: page.getByText(answer, { exact: true }) });
    const trigger = card.getByRole('button', { name: 'Response details' });
    const expectModelOnly = async () => {
      await card.waitFor();
      assert.equal(await trigger.count(), 1, 'reported model remains available in response details');
      await trigger.focus();
      const tooltip = card.getByRole('tooltip');
      assert.equal(await tooltip.isVisible(), true);
      assert.deepEqual(await tooltip.locator(':scope > span').allTextContents(), ['openai/fixture-model']);
    };
    await expectModelOnly();
    await reopen(page, owner, history);
    await page.addStyleTag({ path: 'src/features/chat/chat.css' });
    await expectModelOnly();
  }));
}

test('S3.3 cancelled after the final response is not completed, even after reopening', () => withViewer(async page => {
  await start(page);
  await throughTools(page);
  await lowLevelEnd(page);
  await emit(page, 13000, 'agent_settled', { aborted: true });
  assert.doesNotMatch(await metadata(page), duration);
  await reopen(page, owner, history);
  assert.doesNotMatch(await metadata(page), duration);
}));

for (const [language, label, hint] of [
  ['en', 'Prompt', 'Enter to send, Shift+Enter for newline'],
  ['es', 'Mensaje', 'Enter para enviar, Shift+Enter para nueva línea'],
]) {
  test(`S4: ready composer shows the shortcut only in the ${language} placeholder`, () => withViewer(async page => {
    const input = page.getByRole('combobox', { name: label, exact: true });
    await input.waitFor();
    assert.equal(await input.getAttribute('placeholder'), hint);
    assert.equal(await input.getAttribute('aria-describedby'), null);
    assert.equal(await page.getByText(hint, { exact: true }).count(), 0);
  }, { language }));
}

test('Enabled prompt microphone stays visible when mobile options are closed', () => withViewer(async page => {
  const mic = page.locator('.prompt-mic-btn');
  await mic.waitFor();
  assert.equal(await mic.count(), 1);
  await page.setViewportSize({ width: 390, height: 800 });
  const options = page.locator('.prompt-options-toggle');
  await options.waitFor();
  assert.equal(await options.getAttribute('aria-expanded'), 'false');
  assert.equal(await mic.isVisible(), true);
  await options.click();
  assert.equal(await options.getAttribute('aria-expanded'), 'true');
  assert.equal(await mic.count(), 1);
  assert.equal(await mic.isVisible(), true);
  await options.click();
  assert.equal(await mic.isVisible(), true);
}, { sttEnabled: true }));

test('Disabled audio recording keeps the mobile prompt microphone absent', () => withViewer(async page => {
  await page.setViewportSize({ width: 390, height: 800 });
  const options = page.locator('.prompt-options-toggle');
  await options.waitFor();
  const mic = page.locator('.prompt-mic-btn');
  assert.equal(await mic.count(), 0);
  await options.click();
  assert.equal(await mic.count(), 0);
}));

test('On mobile Attach keeps the only toolbar SVG and Model is usable before opening More', () => withViewer(async page => {
  await page.addStyleTag({ path: 'src/features/chat/chat.css' });
  const attach = page.getByRole('button', { name: 'Attach', exact: true });
  const toolbar = page.locator('.prompt-controls-bar');
  const modelButton = toolbar.getByRole('button', { name: model.name, exact: true });
  for (const width of [1200, 768, 480, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const more = toolbar.getByRole('button', { name: 'More', exact: true });
    if (width <= 768) {
      assert.equal(await more.getAttribute('aria-expanded'), 'false');
      const positionInToolbar = () => more.evaluate(el => {
        const button = el.getBoundingClientRect();
        const bar = el.closest('.prompt-controls-bar')!.getBoundingClientRect();
        return [button.right - bar.right, button.top - bar.top];
      });
      await modelButton.click();
      await toolbar.getByRole('listbox', { name: 'Available models' }).waitFor();
      await page.keyboard.press('Escape');
      assert.equal(await modelButton.getAttribute('aria-expanded'), 'false');
      assert.equal(await modelButton.evaluate(el => el === document.activeElement), true);
      const collapsedPosition = await positionInToolbar();
      await more.click();
      await attach.waitFor();
      assert.deepEqual(await positionInToolbar(), collapsedPosition);
      assert.ok((await attach.boundingBox())!.y > (await more.boundingBox())!.y);
    }
    await attach.waitFor();
    const layout = await attach.evaluate(button => {
      const { width, height } = button.getBoundingClientRect();
      const { paddingLeft, paddingRight } = getComputedStyle(button);
      return { width, height, paddingLeft, paddingRight };
    });
    const icons = toolbar.locator('.prompt-control-btn > svg:visible');
    assert.ok(layout.width > 0);
    assert.equal(layout.width, layout.height);
    assert.deepEqual([layout.paddingLeft, layout.paddingRight], ['0px', '0px']);
    assert.equal(await attach.locator('svg').isVisible(), true);
    assert.equal(await attach.innerText(), '');
    if (width > 768) {
      assert.ok(await icons.count() > 1);
    } else {
      assert.equal(await icons.count(), 1);
      assert.equal(await modelButton.isVisible(), true);
      await attach.click();
      assert.equal(await attach.getAttribute('aria-expanded'), 'true');
      await page.keyboard.press('Escape');
      await more.click();
    }
  }
}));

test('The toolbar hides the effort emoji on mobile and keeps Engram visible without a container', () => withViewer(async page => {
  await page.addStyleTag({ path: 'src/shared/styles/tokens.css' });
  await page.addStyleTag({ path: 'src/features/chat/chat.css' });
  const effort = page.locator('.thinking-btn');
  const engram = page.locator('.engram-project-btn');
  const spacing = (trigger: typeof effort) => trigger.evaluate(el => {
    const style = getComputedStyle(el);
    return [style.gap, style.padding];
  });
  await engram.waitFor();
  const brain = engram.getByText('🧠', { exact: true });
  const assertBareEngram = async (verticalPadding: string) => {
    assert.equal(await brain.isVisible(), true);
    assert.deepEqual(await engram.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.backgroundColor, style.borderTopColor, style.padding];
    }), ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)', verticalPadding]);
  };
  await assertBareEngram('4px 0px');
  await engram.hover();
  await assertBareEngram('4px 0px');
  const bolt = effort.locator('.control-icon-emoji');
  const readBoltLayout = () => bolt.evaluate(el => {
    const label = el.nextElementSibling!.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el);
    const glyph = range.getBoundingClientRect();
    return { width: box.width, overlapsLabel: glyph.right > label.left };
  });
  assert.equal(await bolt.textContent(), '⚡');
  assert.deepEqual(await spacing(effort), ['5px', '4px 9px']);
  assert.deepEqual(await readBoltLayout(), { width: 14, overlapsLabel: false });
  for (const [width, gap, padding, engramPadding] of [
    [768, '5px', '4px 8px', '4px 0px'],
    [480, '4px', '3px 6px', '3px 0px'],
  ] as const) {
    await page.setViewportSize({ width, height: 800 });
    const options = page.locator('.prompt-options-toggle');
    await options.click();
    assert.equal(await effort.isVisible(), true);
    assert.deepEqual(await spacing(effort), [gap, padding]);
    assert.equal(await bolt.isVisible(), false);
    await assertBareEngram(engramPadding);
    await options.click();
  }
}));

test('S4: the composer retains its shortcuts and gives the palette first chance at Enter', () => withViewer(async page => {
  const input = page.getByRole('combobox', { name: 'Prompt', exact: true });
  const commandCount = () => page.evaluate(() => {
    if (!('fixturePromptCommands' in window) || typeof window.fixturePromptCommands !== 'function') throw new Error('missing fixture prompt recorder');
    return window.fixturePromptCommands().length;
  });
  await input.fill('/expo');
  await page.locator('#command-palette-listbox').waitFor();
  await input.press('Enter');
  assert.equal(await input.inputValue(), '/export ');
  assert.equal(await commandCount(), 0);

  await input.fill('first line');
  await input.press('End');
  await input.press('Shift+Enter');
  assert.equal(await input.inputValue(), 'first line\n');
  assert.equal(await commandCount(), 0);
  await input.press('Control+Enter');
  await page.locator('.message-user').getByText('first line', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), '');
  assert.equal(await commandCount(), 1);
}));

test('composer Enter steers an active run and keeps its message queued until the user echo', () => withViewer(async page => {
  const input = page.locator('#prompt-input');
  const readCommands = () => page.evaluate(() => {
    if (!('fixturePromptCommands' in window) || typeof window.fixturePromptCommands !== 'function') throw new Error('missing fixture prompt recorder');
    return window.fixturePromptCommands() as { command: string; payload: { id: string; message: string; streamingBehavior?: string } }[];
  });
  await input.fill(prompt);
  await input.press('Enter');
  const first = page.locator('.message-user').filter({ hasText: prompt });
  await first.waitFor();
  const [idle] = await readCommands();
  assert.equal(idle.command, 'send_prompt');
  assert.equal(idle.payload.message, prompt);
  assert.equal(Object.prototype.hasOwnProperty.call(idle.payload, 'streamingBehavior'), false);
  assert.equal(await first.locator('.message-badge-queued').count(), 0);

  await emit(page, 1000, 'agent_start');
  await emit(page, 1100, 'turn_start');
  await message(page, 1200, user);
  const live = { ...final, content: text('Still working'), stopReason: 'pending' };
  await emit(page, 1400, 'message_start', { message: live });
  const active = page.locator('.message-assistant').filter({ hasText: 'Still working' });
  await active.waitFor();

  assert.equal(await input.getAttribute('placeholder'), 'Pi is generating response...');
  assert.equal(await input.getAttribute('aria-describedby'), 'prompt-status-hint');
  assert.equal(await page.locator('#prompt-status-hint').textContent(), 'Agent generating response (Stop available)');

  const steering = 'Use the other fixture';
  await input.fill(steering);
  await input.press('Enter');
  const row = page.locator('.message-user').filter({ hasText: steering });
  const pending = row.locator('.message-badge-queued');
  await pending.waitFor();
  const commands = await readCommands();
  assert.deepEqual(commands.map(({ command }) => command), ['send_prompt', 'send_prompt']);
  assert.equal(commands[1].payload.message, steering);
  assert.notEqual(commands[1].payload.id, idle.payload.id);
  assert.equal(await active.count(), 1, 'sending must not reset the active assistant');

  await emit(page, 1500, 'queue_update', { steering: [steering], followUp: [] });
  await emit(page, 1600, 'message_update', { message: live, assistantMessageEvent: { type: 'text_delta', delta: ' on the first fixture' } });
  await active.getByText('Still working on the first fixture', { exact: true }).waitFor();
  await emit(page, 1700, 'queue_update', { steering: [], followUp: [] });
  assert.equal(await pending.count(), 1, 'queue telemetry must not clear the optimistic row');
  await emit(page, 1800, 'message_start', { message: { ...user, content: text(steering), timestamp: timestamp + 1800 } });
  await pending.waitFor({ state: 'detached' });
  assert.equal(await row.count(), 1, 'the echo reconciles the existing message before settlement');
  assert.ok(await page.locator('.prompt-action-btn.btn-cancel').isVisible(), 'the original run is still active');
  assert.equal(commands[1].payload.streamingBehavior, 'steer');
}));

test('S3.3 one run with a steering prompt does not assign elapsed time to either response', () => withViewer(async page => {
  const steering = 'Inspect the second fixture';
  const steeredUser = { ...user, content: text(steering), timestamp: timestamp + 2500 };
  const steeredAnswer = 'Second fixture inspected';
  const steeredFinal = { ...final, content: text(steeredAnswer), timestamp: timestamp + 3000 };
  await start(page);
  await send(page, steering);
  await emit(page, 1400, 'queue_update', { steering: [steering], followUp: [] });
  await throughTools(page);
  await emit(page, 10300, 'turn_start');
  await emit(page, 10400, 'queue_update', { steering: [], followUp: [] });
  await message(page, 10500, steeredUser);
  await message(page, 10650, steeredFinal);
  await emit(page, 10800, 'turn_end', { message: steeredFinal, toolResults: [] });
  const mixedHistory = [...history, steeredUser, steeredFinal];
  await lowLevelEnd(page, mixedHistory);
  await emit(page, 13000, 'agent_settled', { aborted: false });
  for (const response of [answer, steeredAnswer]) assert.doesNotMatch(await metadata(page, response), duration);
  await reopen(page, owner, mixedHistory);
  for (const response of [answer, steeredAnswer]) assert.doesNotMatch(await metadata(page, response), duration);
}));
