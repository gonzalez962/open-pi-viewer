import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const bundle = build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React, {useReducer, useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {usePromptState} from './src/features/chat/hooks/usePromptState.ts';
    import {PromptControls} from './src/features/chat/PromptControls.tsx';
    import {useCommandPalette} from './src/features/chat/hooks/useCommandPalette.ts';
    import {createInitialMultiProjectState, getActiveProjectState, multiProjectChatReducer} from '@core/reducer';
    function openSession(projectId, sessionId) {
      return {type:'SESSION_READY', targetProjectId:projectId,
        payload:{sessionId,sessionFile:sessionId && '/' + projectId + '/' + sessionId + '.jsonl',messages:[]}};
    }
    function App() {
      const [context, setContext] = useState({projectId:'A', sessionId:'1', busy:false});
      const [projects, dispatch] = useReducer(multiProjectChatReducer, null, () =>
        multiProjectChatReducer(createInitialMultiProjectState('A'), openSession('A','1')));
      const state = getActiveProjectState(projects);
      const [messages, setMessages] = useState([]);
      const [completed, setCompleted] = useState(0);
      window.setMessages = setMessages;
      const turnTarget = context.sessionId && window.__TAURI_INTERNALS__.__isWebIpc
        ? {cwd:'/' + context.projectId, sessionFile:'/' + context.projectId + '/' + context.sessionId + '.jsonl'} : undefined;
      const hook = usePromptState({...context, turnTarget, isReadyToSend:!context.busy, isBusy:context.busy, canQueue:context.busy,
        pendingPromptId:state.pendingPromptId, dispatch: action => { window.actions.push(action); dispatch(action); },
        pinAndJumpToBottom:()=>{}, messages, language:'en',
        onNewConversation:()=>{}, onReload:()=>({status:'busy'}), onExport:args=>window.exports.push(args)});
      const palette = useCommandPalette({prompt:hook.prompt, setPrompt:hook.setPrompt});
      window.hook = hook;
      window.setContext = next => {
        setContext(next);
        dispatch({type:'SET_ACTIVE_PROJECT', payload:{projectId:next.projectId}});
        if (projects.projects[next.projectId]?.sessionId !== next.sessionId) dispatch(openSession(next.projectId,next.sessionId));
      };
      return <form data-context={JSON.stringify(context)} data-completed={completed}
        onSubmit={e=>{ void hook.handleSend(e).then(()=>setCompleted(count=>count+1)); }}>
        <textarea value={hook.prompt} onChange={e=>hook.setPrompt(e.target.value)}
          onKeyDown={e=>{if (!palette.handleKeyDown(e)) hook.handleKeyDown(e);}} />
        <output id="attachments">{hook.attachedFiles.map(f=>f.name).join(',')}</output>
        <output id="status">{state.statusDetail}</output>
        <output id="error">{state.lastError}</output>
        <PromptControls modelInfo={{id:'model',provider:'p',input_modalities:['text']}} availableModels={[]} isChangingModel={false}
          thinkingLevel={null} availableThinkingLevels={[]} sessionStats={null} isConnected={true} isBusy={false}
          onSelectModel={async()=>{}} onSelectThinkingLevel={async()=>{}} supportsFiles={true} onAttachFiles={hook.addAttachedFiles} t={key=>key} />
        <button id="submit">submit</button></form>;
    }
    window.actions=[]; window.exports=[]; window.sends=[];
    const replies = new Map();
    window.isTauri = true;
    window.__TAURI_INTERNALS__ = {
      async invoke(command, { payload } = {}) {
        if (command !== 'send_prompt') throw new Error('Unexpected IPC: ' + command);
        window.sends.push(payload);
        if (!window.deferSends) return { id:payload.id, accepted:true };
        return new Promise((resolve,reject) => replies.set(payload.id, {resolve,reject}));
      },
    };
    window.finishSend = (id, error) => {
      const {resolve,reject} = replies.get(id);
      replies.delete(id);
      if (error) reject(new Error(error));
      else resolve({id,accepted:true});
    };
    const root = createRoot(document.getElementById('root'));
    window.mountComposer = () => root.render(<App/>);
  ` }, bundle: true, write: false, platform: 'browser', format: 'iife', tsconfig: 'tsconfig.app.json',
  define: { 'process.env.NODE_ENV': '"test"' },
});

async function withPage(run: (page: any) => Promise<void>, web = false) {
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(2000);
    await page.setContent('<div id="root"></div>');
    // about:blank is not a secure context, so Chromium omits randomUUID.
    await page.evaluate(`{
      let id = 0;
      if (!crypto.randomUUID) Object.defineProperty(crypto,'randomUUID',{value:()=> 'browser-fixture-' + ++id});
    }`);
    await page.addScriptTag({content:(await bundle).outputFiles[0].text});
    await page.evaluate(web => {
      (window as any).__TAURI_INTERNALS__.__isWebIpc = web;
      (window as any).deferSends = web;
      (window as any).mountComposer();
    }, web);
    await page.waitForFunction('window.hook && window.setContext');
    await run(page);
  } finally { await browser.close(); }
}

async function context(page: any, projectId: string, sessionId: string | null, busy = false) {
  const next = {projectId,sessionId,busy};
  await page.evaluate((value: typeof next) => (window as any).setContext(value), next);
  await page.waitForFunction((value: string) => document.querySelector('form')?.dataset.context === value, JSON.stringify(next));
}
async function draft(page: any) {
  return {text: await page.locator('textarea').inputValue(), files: await page.locator('#attachments').textContent()};
}
async function attach(page: any, name: string) {
  await page.locator('input[type=file]').setInputFiles({name,mimeType:'text/plain',buffer:Buffer.from('content')});
  await page.waitForFunction((name: string) => document.querySelector('#attachments')?.textContent?.includes(name), name);
}

test('S1.1 session drafts are isolated and restored', async () => withPage(async page => {
  await page.locator('textarea').fill('session one');
  await context(page,'A','2');
  assert.deepEqual(await draft(page), {text:'',files:''});
  await page.locator('textarea').fill('session two');
  await context(page,'A','1');
  assert.deepEqual(await draft(page), {text:'session one',files:''});
  await context(page,'A','2');
  assert.deepEqual(await draft(page), {text:'session two',files:''});
}));

test('S1.2 project drafts are isolated and restored', async () => withPage(async page => {
  await page.locator('textarea').fill('project A');
  await context(page,'B','1');
  assert.deepEqual(await draft(page), {text:'',files:''});
  await page.locator('textarea').fill('project B');
  await context(page,'A','1');
  assert.equal((await draft(page)).text,'project A');
  await context(page,'B','1');
  assert.equal((await draft(page)).text,'project B');
}));

test('S1.3 unbound drafts are distinct from projects and sessions', async () => withPage(async page => {
  await context(page,'A',null);
  await page.locator('textarea').fill('unbound A');
  await context(page,'B',null);
  assert.equal((await draft(page)).text,'');
  await page.locator('textarea').fill('unbound B');
  await context(page,'A','1');
  assert.equal((await draft(page)).text,'');
  await context(page,'A',null);
  assert.equal((await draft(page)).text,'unbound A');
  await context(page,'B',null);
  assert.equal((await draft(page)).text,'unbound B');
}));

test('S2.1 attachments follow session and project', async () => withPage(async page => {
  await attach(page,'one.txt');
  await context(page,'A','2');
  assert.equal((await draft(page)).files,'');
  await context(page,'B','1');
  assert.equal((await draft(page)).files,'');
  await context(page,'A','1');
  assert.equal((await draft(page)).files,'one.txt');
}));

test('S2.2 late attachment completion belongs to originating session', async () => withPage(async page => {
  await page.evaluate(`{
    const original = File.prototype.text;
    File.prototype.text = function() { return new Promise(resolve => { window.finishFile = () => original.call(this).then(resolve); }); };
  }`);
  await page.locator('input[type=file]').setInputFiles({name:'late.txt',mimeType:'text/plain',buffer:Buffer.from('late')});
  await page.waitForFunction('window.finishFile');
  await context(page,'A','2');
  await page.evaluate(() => (window as any).finishFile());
  await page.waitForTimeout(100);
  assert.equal((await draft(page)).files,'');
  await context(page,'A','1');
  assert.equal((await draft(page)).files,'late.txt');
}));

test('S3.2 export clears text and preserves attachments', async () => withPage(async page => {
  await attach(page,'keep.txt');
  await page.locator('textarea').fill('/export json');
  await page.locator('#submit').click();
  await page.waitForFunction('window.exports.length === 1');
  assert.deepEqual(await draft(page), {text:'',files:'keep.txt'});
  assert.deepEqual(await page.evaluate('window.exports'), ['json']);
  assert.deepEqual(await page.evaluate('window.actions'), []);
}));

test('S3.3 functional setters use latest originating draft', async () => withPage(async page => {
  await page.locator('textarea').fill('A');
  await page.evaluate(() => { (window as any).savedSetter = (window as any).hook.setPrompt; });
  await context(page,'B','1');
  await page.locator('textarea').fill('B');
  await page.evaluate(() => (window as any).savedSetter((value: string) => value + '!'));
  await page.waitForTimeout(30);
  assert.equal((await draft(page)).text,'B');
  await context(page,'A','1');
  assert.equal((await draft(page)).text,'A!');
}));

for (const busy of [false,true]) test(`S3.1 ${busy ? 'queue' : 'send'} clears only its draft`, async () => withPage(async page => {
  await page.locator('textarea').fill('other');
  await context(page,'B','1',busy);
  await page.locator('textarea').fill('send me');
  await attach(page,'send.txt');
  await page.locator('#submit').click();
  await page.waitForFunction(() => (window as any).actions.some((a: any) => a.type === 'PROMPT_SUBMIT' || a.type === 'PROMPT_QUEUED'));
  assert.deepEqual(await draft(page), {text:'',files:''});
  const actions = await page.evaluate('window.actions') as any[];
  assert.equal(actions[0].type,busy ? 'PROMPT_QUEUED' : 'PROMPT_SUBMIT');
  assert.deepEqual(await page.evaluate('window.sends'), [{
    id: actions[0].payload.id, message: 'send me\n\n<file name="send.txt">\ncontent\n</file>',
    ...(busy ? { streamingBehavior:'steer' } : {}),
  }], 'native send and queue retain their untargeted IPC payloads');
  await context(page,'A','1');
  assert.equal((await draft(page)).text,'other');
}));

async function startSend(page: any, count: number) {
  await page.locator('#submit').click();
  await page.waitForFunction((expected: number) => (window as any).sends.length === expected, count);
  return await page.evaluate((index: number) => (window as any).sends[index].id, count - 1) as string;
}

async function finishSend(page: any, id: string, error?: string) {
  const completed = Number(await page.locator('form').getAttribute('data-completed'));
  await page.evaluate(([requestId, detail]: [string, string | undefined]) =>
    (window as any).finishSend(requestId, detail), [id, error]);
  await page.waitForFunction((expected: string) => document.querySelector('form')?.dataset.completed === expected, String(completed+1));
}

test('web split S3.1: out-of-order acknowledgments update their originating composer without clearing newer input', async () => withPage(async page => {
  await page.locator('textarea').fill('send A');
  const a = await startSend(page, 1);
  await page.locator('textarea').fill('next A');
  await attach(page,'next-a.txt');
  await context(page,'B','1');
  await page.locator('textarea').fill('send B');
  const b = await startSend(page, 2);
  assert.notEqual(a,b);
  await page.locator('textarea').fill('next B');
  await attach(page,'next-b.txt');

  // B started later but acknowledges first while A is foreground.
  await context(page,'A','1');
  await finishSend(page,b);
  const aBeforeAck = { status: await page.locator('#status').textContent(), draft: await draft(page) };
  await context(page,'B','1');
  await finishSend(page,a);
  const bAfterAck = { status: await page.locator('#status').textContent(), draft: await draft(page) };
  await context(page,'A','1');
  assert.deepEqual({ aBeforeAck, bAfterAck, aAfterAck: { status: await page.locator('#status').textContent(), draft: await draft(page) },
    sends: await page.evaluate('window.sends') }, {
    aBeforeAck: { status:'Prompt sent, waiting for agent response...', draft:{text:'next A',files:'next-a.txt'} },
    bAfterAck: { status:'Prompt accepted by Pi; streaming response...', draft:{text:'next B',files:'next-b.txt'} },
    aAfterAck: { status:'Prompt accepted by Pi; streaming response...', draft:{text:'next A',files:'next-a.txt'} },
    sends: [
      { id:a, message:'send A', cwd:'/A', sessionFile:'/A/1.jsonl' },
      { id:b, message:'send B', cwd:'/B', sessionFile:'/B/1.jsonl' },
    ],
  });
}, true));

test('web split S3.1: a rejected web send leaves recoverable text and attachments in its own project', async () => withPage(async page => {
  await page.locator('textarea').fill('retry A');
  await attach(page,'retry-a.txt');
  const a = await startSend(page, 1);
  await context(page,'B','1');
  await page.locator('textarea').fill('draft B');
  await attach(page,'draft-b.txt');
  await finishSend(page,a,'Pi rejected the prompt');
  const b = { error: await page.locator('#error').textContent(), draft: await draft(page) };
  await context(page,'A','1');
  assert.deepEqual({ b, a: { error: await page.locator('#error').textContent(), draft: await draft(page) },
    sends: await page.evaluate('window.sends.map(({id}) => id)') }, {
    b: {error:'',draft:{text:'draft B',files:'draft-b.txt'}},
    a: {error:'Pi rejected the prompt',draft:{text:'retry A',files:'retry-a.txt'}},
    sends:[a],
  });
}, true));

test('web split S3.1: late rejection does not replace a newer draft in the originating composer', async () => withPage(async page => {
  await page.locator('textarea').fill('submitted A');
  await attach(page,'submitted-a.txt');
  const a = await startSend(page, 1);
  await page.locator('textarea').fill('newer A');
  await attach(page,'newer-a.txt');
  await context(page,'B','1');
  await page.locator('textarea').fill('draft B');
  await finishSend(page,a,'Pi rejected the prompt');
  const b = { error: await page.locator('#error').textContent(), draft: await draft(page) };
  await context(page,'A','1');
  assert.deepEqual({ b, a: { error: await page.locator('#error').textContent(), draft: await draft(page) },
    sends: await page.evaluate('window.sends.map(({id}) => id)') }, {
    b: {error:'',draft:{text:'draft B',files:''}},
    a: {error:'Pi rejected the prompt',draft:{text:'newer A',files:'newer-a.txt'}},
    sends:[a],
  });
}, true));

async function history(page: any) {
  await page.evaluate(() => (window as any).setMessages([
    {id:'1', role:'user', content:'first prompt'},
    {id:'2', role:'assistant', content:'not a prompt'},
    {id:'3', role:'user', content:'latest prompt'},
  ]));
  await page.waitForTimeout(30);
}

test('prompt history traverses loaded user messages, clamps and restores draft without sending', async () => withPage(async page => {
  await history(page);
  const input = page.locator('textarea');
  await input.fill('unsent draft');
  await input.press('Home');
  await input.press('ArrowUp');
  assert.equal(await input.inputValue(), 'latest prompt');
  await input.press('ArrowUp');
  assert.equal(await input.inputValue(), 'first prompt');
  await input.press('ArrowUp');
  assert.equal(await input.inputValue(), 'first prompt');
  await input.press('End');
  await input.press('ArrowDown');
  assert.equal(await input.inputValue(), 'latest prompt');
  await input.press('ArrowDown');
  assert.equal(await input.inputValue(), 'unsent draft');
  assert.deepEqual(await page.evaluate('window.actions'), []);
}));

test('history preserves cursor editing, selections, modifiers and command palette priority', async () => withPage(async page => {
  await history(page);
  const input = page.locator('textarea');
  await input.fill(`line one\nline two`);
  await input.press('ArrowUp');
  assert.equal(await input.inputValue(), `line one\nline two`);
  await input.fill('draft');
  await input.press('Home');
  await input.press('Shift+ArrowUp');
  assert.equal(await input.inputValue(), 'draft');
  await input.fill('/');
  await input.press('Home');
  await input.press('ArrowUp');
  assert.equal(await input.inputValue(), '/');
}));

test('history resets after edits and does not leak between sessions', async () => withPage(async page => {
  await history(page);
  const input = page.locator('textarea');
  await input.press('ArrowUp');
  assert.equal(await input.inputValue(), 'latest prompt');
  await input.fill('edited prompt');
  await input.press('End');
  await input.press('ArrowDown');
  assert.equal(await input.inputValue(), 'edited prompt');
  await context(page,'A','2');
  await page.evaluate(() => (window as any).setMessages([]));
  await input.press('ArrowUp');
  assert.equal(await input.inputValue(), '');
  await context(page,'A','1');
  assert.equal(await input.inputValue(), 'edited prompt');
}));
