import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { planPromptDispatch } from '@features/chat/hooks/usePromptState';

const bundle = build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React, {useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {usePromptState} from './src/features/chat/hooks/usePromptState.ts';
    function App() {
      const [context, setContext] = useState({ready:true, busy:false, canReconnect:false,
        sessionTarget:{cwd:'/work/a', sessionFile:'/work/a/s.jsonl'}});
      const hook = usePromptState({projectId:'A', sessionId:'1', isReadyToSend:context.ready && !context.busy,
        isBusy:context.busy, canQueue:context.ready && context.busy, canReconnect:context.canReconnect,
        sessionTarget:context.sessionTarget, pendingPromptId:null, dispatch: action => window.actions.push(action),
        pinAndJumpToBottom:()=>{}, messages:[], language:'en', onNewConversation:()=>{},
        onReload:() => { window.reloads++; return {status:'started', result:new Promise(r => { window.settleReload = r; })}; }});
      window.hook = hook; window.setContext = setContext;
      return <form onSubmit={hook.handleSend}><textarea value={hook.prompt} onChange={e=>hook.setPrompt(e.target.value)} />
        <button id="submit">submit</button><button id="abort" type="button" onClick={hook.handleAbort}>abort</button></form>;
    }
    window.actions=[]; window.sent=[]; window.aborts=[]; window.reloads=0;
    createRoot(document.getElementById('root')).render(<App/>);
  ` }, bundle: true, write: false, platform: 'browser', format: 'iife', tsconfig: 'tsconfig.app.json',
  define: { 'process.env.NODE_ENV': '"test"' },
  plugins: [{name:'bridge', setup(b) {
    b.onResolve({filter:/^@infra\/bridge$/},()=>({path:'bridge',namespace:'mock'}));
    b.onLoad({filter:/.*/,namespace:'mock'},()=>({contents:`
      export const sendPromptPi=async (id,message,images,invokeFn,streamingBehavior,target)=>{window.sent.push({message,target:target??null});return {id};};
      export const abortPi=async (invokeFn,target)=>{window.aborts.push(target??null);};`,loader:'js'}));
  }}],
});

async function withPage(run: (page: any) => Promise<void>) {
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(2000);
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({content:(await bundle).outputFiles[0].text});
    await page.waitForFunction('window.hook && window.setContext');
    await run(page);
  } finally { await browser.close(); }
}

async function setContext(page: any, patch: Record<string, unknown>) {
  await page.evaluate((patch: any) => (window as any).setContext((prev: any) => ({...prev, ...patch})), patch);
  await page.waitForTimeout(30);
}
async function submit(page: any, text: string) {
  await page.locator('textarea').fill(text);
  await page.locator('#submit').click();
  await page.waitForTimeout(30);
}
const read = (page: any, expr: string) => page.evaluate(expr);
const actionTypes = async (page: any) => (await read(page, 'window.actions')).map((a: any) => a.type);

test('a prompt is sent to the session shown on screen', async () => withPage(async page => {
  await submit(page, 'hello');
  assert.deepEqual(await read(page, 'window.sent'), [
    {message:'hello', target:{cwd:'/work/a', sessionFile:'/work/a/s.jsonl'}},
  ]);
}));

test('stopping the agent targets the session shown on screen', async () => withPage(async page => {
  await setContext(page, {busy:true});
  await page.locator('#abort').click();
  await page.waitForTimeout(30);
  assert.deepEqual(await read(page, 'window.aborts'), [{cwd:'/work/a', sessionFile:'/work/a/s.jsonl'}]);
}));

test('sending while disconnected reconnects first and then sends the prompt', async () => withPage(async page => {
  await setContext(page, {ready:false, canReconnect:true});
  await submit(page, 'wake up');
  assert.equal(await read(page, 'window.reloads'), 1);
  assert.deepEqual(await read(page, 'window.sent'), []);
  await page.evaluate("window.settleReload({status:'success'})");
  await page.waitForFunction('window.sent.length === 1');
  // The reconnect re-pins the foreground session, so no stale pre-disconnect target is sent.
  assert.deepEqual(await read(page, 'window.sent'), [{message:'wake up', target:null}]);
  assert.ok((await actionTypes(page)).includes('PROMPT_SUBMIT'));
  assert.equal(await page.locator('textarea').inputValue(), '');
}));

test('a failed reconnect keeps the draft and reports the failure without sending', async () => withPage(async page => {
  await setContext(page, {ready:false, canReconnect:true});
  await submit(page, 'keep me');
  await page.evaluate("window.settleReload({status:'error', error:'spawn failed'})");
  await page.waitForTimeout(50);
  assert.deepEqual(await read(page, 'window.sent'), []);
  assert.equal(await page.locator('textarea').inputValue(), 'keep me');
  const types = await actionTypes(page);
  assert.ok(!types.includes('PROMPT_SUBMIT'));
  assert.ok(types.includes('ADD_SYSTEM_MESSAGE'));
}));

test('planPromptDispatch: offline prompts reconnect only when a reconnect is possible', () => {
  const offline = { hasAttachments: false, isReadyToSend: false, canQueue: false };
  assert.deepEqual(planPromptDispatch({ ...offline, prompt: 'hi', canReconnect: true }), { action: 'reconnect_then_send' });
  assert.deepEqual(planPromptDispatch({ ...offline, prompt: 'hi', canReconnect: false }), { action: 'blocked' });
  assert.deepEqual(planPromptDispatch({ ...offline, prompt: 'hi' }), { action: 'blocked' });
  assert.deepEqual(planPromptDispatch({ ...offline, prompt: '/export', canReconnect: true }), { action: 'blocked' });
});
