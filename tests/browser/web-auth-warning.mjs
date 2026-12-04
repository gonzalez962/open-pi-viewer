import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const origin = 'https://viewer.test';
const otherOrigin = 'https://other-viewer.test';
const disabled = { required: false, authenticated: false };
const warning = 'Web authentication is disabled';
let browser, js, css;

before(async () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const { outputFiles } = await build({
    absWorkingDir: root,
    tsconfig: 'tsconfig.app.json',
    stdin: {
      loader: 'tsx', resolveDir: root,
      contents: `
        import { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import { WebAuthGate } from '@app/WebAuthGate';
        import '@app/app.css';
        import '@shared/styles/tokens.css';
        function Viewer() {
          const [count, setCount] = useState(0);
          return <main className="app-container">
            <button onClick={() => setCount(count + 1)}>Viewer action ({count})</button>
          </main>;
        }
        window.__IS_WEB_IPC__ = true;
        createRoot(document.getElementById('root')).render(<WebAuthGate><Viewer /></WebAuthGate>);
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

async function withViewer(status, run) {
  const context = await browser.newContext({ viewport: { width: 320, height: 600 } });
  const page = await context.newPage();
  page.setDefaultTimeout(2500);
  const errors = [];
  const unexpected = [];
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'GET' && [origin, otherOrigin].includes(url.origin)) {
      switch (url.pathname) {
        case '/': return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><meta charset="utf-8"><style>body { margin: 0 }</style><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script defer src="/fixture.js"></script></html>' });
        case '/fixture.css': return route.fulfill({ contentType: 'text/css', body: css });
        case '/fixture.js': return route.fulfill({ contentType: 'text/javascript', body: js });
        case '/api/auth/status': return route.fulfill({ json: status });
      }
    }
    unexpected.push(`${request.method()} ${url.pathname}`);
    return route.abort();
  });
  try {
    await run(page);
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpected, []);
  } finally {
    await context.close();
  }
}

test('disabled web auth warns without blocking the viewer and remembers acknowledgement per origin', () => withViewer(disabled, async page => {
  await page.goto(origin);
  const notice = page.getByRole('region', { name: warning });
  await notice.waitFor();
  assert.equal(await notice.getByText(/Use a trusted private network or enable web authentication/).isVisible(), true);
  await page.getByRole('button', { name: 'Viewer action (0)' }).click();
  const action = page.getByRole('button', { name: 'Viewer action (1)' });
  await action.waitFor();
  const noticeBox = await notice.boundingBox();
  const appBox = await page.getByRole('main').boundingBox();
  assert.ok(noticeBox.x >= 0 && noticeBox.x + noticeBox.width <= 320);
  assert.ok(appBox.y >= noticeBox.y + noticeBox.height && appBox.y + appBox.height <= 600);

  await notice.getByRole('button', { name: 'I understand' }).click();
  await notice.waitFor({ state: 'hidden' });
  assert.equal(await action.isVisible(), true);
  assert.equal((await page.getByRole('main').boundingBox()).height, 600);
  await page.reload();
  await page.getByRole('main').waitFor();
  assert.equal(await notice.count(), 0);

  await page.goto(otherOrigin);
  await notice.waitFor();
}));

test('unavailable storage leaves the warning dismissible for the current view', () => withViewer(disabled, async page => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      get() { throw new DOMException('Fixture blocks storage', 'SecurityError'); },
    });
  });
  await page.goto(origin);
  const notice = page.getByRole('region', { name: warning });
  await notice.getByRole('button', { name: 'I understand' }).click();
  await notice.waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('main').isVisible(), true);
  await page.reload();
  await notice.waitFor();
}));

test('the warning and acknowledgement are localized in Spanish', () => withViewer(disabled, async page => {
  await page.addInitScript(() => {
    localStorage.setItem('pi_viewer_ui_preferences', JSON.stringify({ language: 'es' }));
  });
  await page.goto(origin);
  const notice = page.getByRole('region', { name: 'La autenticación web está desactivada' });
  await notice.waitFor();
  assert.equal(await notice.getByText(/Usa una red privada de confianza o activa la autenticación web/).isVisible(), true);
  await notice.getByRole('button', { name: 'Entendido' }).click();
  await notice.waitFor({ state: 'hidden' });
}));

test('required web auth still presents the login gate before admission', () => withViewer({ required: true, authenticated: false }, async page => {
  await page.goto(origin);
  await page.getByRole('heading', { name: 'Access Key Required' }).waitFor();
  await page.getByLabel('Access Key', { exact: true }).waitFor();
  assert.equal(await page.getByRole('main').count(), 0);
  assert.equal(await page.getByRole('region', { name: warning }).count(), 0);
}));

test('admitted users with web auth enabled see the viewer without the warning', () => withViewer({ required: true, authenticated: true }, async page => {
  await page.goto(origin);
  await page.getByRole('main').waitFor();
  assert.equal(await page.getByRole('region', { name: warning }).count(), 0);
  assert.equal((await page.getByRole('main').boundingBox()).height, 600);
}));
