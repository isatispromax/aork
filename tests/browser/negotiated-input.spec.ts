import { openPanel } from '../fixtures/right-region.js';
import { addWorkspaceFile, chooseRunOption, completedTurn, expectNoHorizontalOverflow, openAddContext, startRun } from '../fixtures/session-ui.js';
import { expect, test } from '@playwright/test';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionHost, sessionEnvironment } from '../fixtures/session-host.js';
import { negotiatedAgent } from '../fixtures/negotiated-agent.js';
import { createHash } from 'node:crypto';
async function open(page:import('@playwright/test').Page,f:Awaited<ReturnType<typeof sessionHost>>,rich=true,source=negotiatedAgent(rich)){await writeFile(join(f.directory,'controlled-agent.mjs'),source);const env=await sessionEnvironment(f);const session=(await(await f.command('sessions.create',env.input)).json()).result;await page.goto(f.host.accessUrl);await page.evaluate(value=>{location.hash=new URLSearchParams(value).toString();},{workspace:env.workspace.id,session:session.id});await openPanel(page,'文件');await expect(page.getByLabel('上传文件',{exact:true})).toBeAttached();await expect(page.getByLabel('上传文件',{exact:true})).toBeEnabled();await page.getByLabel('上传文件',{exact:true}).setInputFiles({name:'browser-notes.txt',mimeType:'text/plain',buffer:Buffer.from('Browser notes')});await expect(page.getByText('文件已上传',{exact:true})).toBeVisible();if(await page.getByRole('dialog',{name:'右侧栏',exact:true}).isVisible())await page.getByRole('button',{name:'关闭右侧栏',exact:true}).click();await startRun(page);await expect.poll(async()=>(await(await f.query()).json()).sessions.find((entry:{session:{id:string}})=>entry.session.id===session.id)?.execution.state).toBe('ready');await expect(page.locator('[data-composer="docked"] [data-run-state="ready"]').or(page.getByRole('button',{name:'独立发送',exact:true}))).toBeVisible();return{env,session};}
test('the public input view shows each Agent choices and captures a Workspace attachment at mobile width',async({page})=>{
 for(const rich of [true,false]){const f=await sessionHost();try{const {env}=await open(page,f,rich);if(rich){await page.getByLabel('上传文件',{exact:true}).setInputFiles({name:'blocked-upload.txt',mimeType:'text/plain',buffer:Buffer.from('must not write')});await expect(page.getByRole('alert').filter({hasText:'Active Run holds this directory'})).toBeVisible();const model=page.getByRole('button',{name:'Research model',exact:true});await expect(model).toHaveText('Research Small');await expect(page.getByRole('button',{name:'运行模式',exact:true})).toHaveText('Inspect');await chooseRunOption(page,'Research model','Research Large');await expect(model).toHaveText('Research Large');await chooseRunOption(page,'运行模式','Write');await expect(page.getByRole('button',{name:'运行模式',exact:true})).toHaveText('Write');const dialog=await openAddContext(page);await expect(dialog.getByRole('radio',{name:'文字上下文',exact:true})).toBeVisible();await expect(dialog.getByRole('radio',{name:'图片',exact:true})).toBeVisible();await addWorkspaceFile(page,'browser-notes.txt');await page.keyboard.press('Escape');const attachments=page.getByRole('list',{name:'附件',exact:true});await expect(attachments.getByText('browser-notes.txt',{exact:true})).toBeVisible();await expect(attachments.getByText('文字上下文',{exact:true})).toBeVisible();}else{await expect(page.getByRole('button',{name:'Research model',exact:true})).toHaveCount(0);await expect(page.getByRole('button',{name:'Answer style',exact:true})).toHaveText('Brief');await expect(page.getByRole('button',{name:'添加上下文',exact:true})).toHaveCount(0);await expect(page.getByRole('radio',{name:'文字上下文',exact:true})).toHaveCount(0);}
 await page.setViewportSize({width:390,height:844});expect(await expectNoHorizontalOverflow(page)).toBe(true);await page.getByRole('textbox',{name:'消息输入',exact:true}).fill('browser capability input');await page.getByRole('button',{name:'发送消息',exact:true}).click();await expect(page.getByText('Negotiated answer',{exact:true})).toBeVisible();const wire=(await readFile(join(env.workspace.directory,'negotiated-wire'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));expect(wire.find(r=>r.method==='session/prompt').params.prompt).toHaveLength(rich?2:1);if(rich)await page.screenshot({path:'/tmp/aork-ticket17-mobile.png',fullPage:true});
 }finally{await page.goto('about:blank').catch(() => {});await f.close();}}
});

test('live mode, options, model and reasoning changes reach the Agent during a running reply', async ({ page }) => {
  test.setTimeout(60_000);
  const source = negotiatedAgent(true, [], [
    { value: 'research-small', name: 'Research Small', reasoning: {
      id: 'small-effort', name: 'Small effort', type: 'select', currentValue: 'low',
      options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }],
    } },
    { value: 'research-large', name: 'Research Large', reasoning: {
      id: 'large-effort', name: 'Large effort', type: 'select', currentValue: 'medium',
      options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
    } },
  ])
    .replace("import{appendFileSync}from'node:fs'", "import{appendFileSync,existsSync}from'node:fs'")
    .replace("if(r.method==='session/prompt'){", `
if(r.method==='session/prompt' && r.params.prompt[0].text==='Hold reply for live settings'){
  send({method:'session/update',params:{sessionId:'native-negotiated',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Still generating'}}}});
  function finishWhenReleased(){
    if(!existsSync('release-live-reply')){setTimeout(finishWhenReleased,20).unref();return;}
    send({id:r.id,result:{stopReason:'end_turn'}});
  }
  finishWhenReleased();
  return;
}
if(r.method==='session/prompt'){`);

  const f = await sessionHost();
  try {
    const { env, session } = await open(page, f, true, source);
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    const send = page.getByRole('button', { name: '发送消息', exact: true });
    await input.fill('Hold reply for live settings');
    await send.click();
    const first = page.getByRole('article', { name: '轮次 1', exact: true });
    await expect(first.getByText('Still generating', { exact: true })).toBeVisible();
    await expect(first).toHaveAttribute('data-state', 'running');

    await chooseRunOption(page, '运行模式', 'Write');
    await expect(page.getByRole('button', { name: '运行模式', exact: true })).toHaveText('Write');

    const more = page.getByRole('button', { name: '更多运行选项', exact: true });
    const careful = page.getByRole('menu', { name: '更多运行选项', exact: true })
      .getByRole('menuitem', { name: /Careful reasoning/ });
    await more.click();
    await expect(careful).toContainText('已关闭');
    const carefulChange = page.waitForResponse(response => response.url().endsWith('/api/commands/sessions.configureRun'));
    await careful.click();
    expect((await carefulChange).status()).toBe(200);
    await more.click();
    await expect(careful).toContainText('已开启');
    await page.keyboard.press('Escape');

    await chooseRunOption(page, 'Research model', 'Research Large');
    const slider = page.getByRole('slider', { name: 'Large effort', exact: true });
    await expect(slider).toHaveAttribute('aria-valuetext', 'Medium');
    await expect(slider).toBeEnabled();
    await slider.press('End');
    await expect(page.getByRole('button', { name: 'Research model', exact: true }))
      .toHaveAttribute('aria-description', 'Research Large · High');
    await expect(first).toHaveAttribute('data-state', 'running');

    const wire = (await readFile(join(env.workspace.directory, 'negotiated-wire'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { method: string; params: unknown });
    const calls = wire.filter(({ method }) => ['session/prompt', 'session/set_mode', 'session/set_config_option'].includes(method));
    const sessionId = 'native-negotiated';
    expect(calls.map(({ method, params }) => ({ method, params }))).toEqual([
      { method: 'session/prompt', params: expect.objectContaining({ sessionId }) },
      { method: 'session/set_mode', params: { sessionId, modeId: 'write' } },
      { method: 'session/set_config_option', params: { sessionId, configId: 'careful', type: 'boolean', value: true } },
      { method: 'session/set_config_option', params: { sessionId, configId: 'engine', value: 'research-large' } },
      { method: 'session/set_config_option', params: { sessionId, configId: 'large-effort', value: 'high' } },
    ]);

    await page.keyboard.press('Escape');
    await writeFile(join(env.workspace.directory, 'release-live-reply'), '');
    await expect(completedTurn(page, 1)).toBeVisible();
    await input.fill('Follow-up after live settings');
    await send.click();
    await expect(completedTurn(page, 2)).toContainText('Negotiated answer');
    const timeline = await (await page.request.get(`${f.host.url}/api/resources/sessions.timeline?sessionId=${session.id}`)).json();
    expect(timeline.turns[1].configuration).toMatchObject({
      modes: { currentModeId: 'write' },
      configOptions: expect.arrayContaining([
        expect.objectContaining({ id: 'careful', currentValue: true }),
        expect.objectContaining({ id: 'engine', currentValue: 'research-large' }),
        expect.objectContaining({ id: 'large-effort', currentValue: 'high' }),
      ]),
    });
  } finally {
    await page.goto('about:blank').catch(() => {});
    await f.close();
  }
});

test('configuration accepted in this tab releases its latch when another tab supersedes it before observation',async({page})=>{
 const f=await sessionHost();let release:()=>void=()=>{};const held=new Promise<void>(resolve=>{release=resolve;});let holding=true;
 try{const{session}=await open(page,f);const model=page.getByRole('button',{name:'Research model',exact:true});
 // Server readiness can precede this tab's initial options snapshot; hold only subsequent observations.
 await expect(model).toHaveText('Research Small');await expect(model).toBeEnabled();
 await page.route('**/api/queries/sessions.overview',async route=>{if(holding)await held;await route.continue().catch(()=>{});});await page.route('**/api/snapshots/sessions.overview*',async route=>{if(holding)await held;await route.continue().catch(()=>{});});
 const accepted=page.waitForResponse(response=>response.url().endsWith('/api/commands/sessions.configureRun'));await chooseRunOption(page,'Research model','Research Large');expect((await accepted).status()).toBe(200);await expect(model).toBeDisabled();
 await expect.poll(async()=>{const value=await(await f.query()).json();return value.sessions.find((entry:{session:{id:string}})=>entry.session.id===session.id).execution.configuration?.state;}).toBe('applied');const current=(await(await f.query()).json()).sessions[0].execution;
 expect((await f.command('sessions.configureRun',{runId:current.runId,generation:current.generation,expectedRevision:current.negotiated.revision,change:{kind:'option',configId:'engine',value:'research-small'}})).status).toBe(200);await expect.poll(async()=>(await(await f.query()).json()).sessions[0].execution.configuration.state).toBe('applied');
 holding=false;release();await expect(model).toHaveText('Research Small');await expect(model).toBeEnabled();await page.getByRole('button',{name:'添加上下文',exact:true}).click();await expect(page.getByRole('dialog',{name:'添加上下文',exact:true}).getByRole('option',{name:'browser-notes.txt'})).toBeEnabled();
 }finally{holding=false;release();await page.goto('about:blank').catch(() => {});await f.close();}
});

test('a delayed preacceptance owner snapshot cannot release a newer local configuration latch',async({page})=>{
 const f=await sessionHost();let releaseOld:()=>void=()=>{};let releaseFresh:()=>void=()=>{};let captured:()=>void=()=>{};const oldGate=new Promise<void>(resolve=>{releaseOld=resolve;});const freshGate=new Promise<void>(resolve=>{releaseFresh=resolve;});const oldRead=new Promise<void>(resolve=>{captured=resolve;});let phase:'old'|'fresh'='old';
 try{const{env}=await open(page,f);let run=(await(await f.query()).json()).sessions[0].execution;const prior=(await(await f.command('sessions.configureRun',{runId:run.runId,generation:run.generation,expectedRevision:run.negotiated.revision,change:{kind:'option',configId:'careful',value:true}})).json()).result.configuration;await expect.poll(async()=>(await(await f.query()).json()).sessions[0].execution.configuration.state).toBe('applied');await expect(page.getByRole('button',{name:'Careful reasoning',exact:true})).toHaveAttribute('aria-pressed','true');
 await page.route('**/api/snapshots/sessions.overview*',async route=>{if(phase==='old'){const response=await route.fetch();captured();await oldGate;await route.fulfill({response}).catch(()=>{});}else{await freshGate;await route.continue().catch(()=>{});}});
 // This unrelated saved Session emits a higher owner cursor while config C
 // remains current. Its real response is held before this tab accepts A.
 expect((await f.command('sessions.create',{...env.input,name:'Unrelated saved Session'})).status).toBe(200);await oldRead;phase='fresh';const model=page.getByRole('button',{name:'Research model',exact:true});const responsePromise=page.waitForResponse(response=>response.url().endsWith('/api/commands/sessions.configureRun'));await chooseRunOption(page,'Research model','Research Large');const accepted=(await(await responsePromise).json()).result.configuration;expect(accepted.sequence).toBeGreaterThan(prior.sequence);
 await expect.poll(async()=>(await(await f.query()).json()).sessions[0].execution.configuration.state).toBe('applied');releaseOld();await expect(model).toHaveText('Research Small');await expect(model).toBeDisabled();
 run=(await(await f.query()).json()).sessions[0].execution;expect((await f.command('sessions.configureRun',{runId:run.runId,generation:run.generation,expectedRevision:run.negotiated.revision,change:{kind:'option',configId:'engine',value:'research-small'}})).status).toBe(200);await expect.poll(async()=>(await(await f.query()).json()).sessions[0].execution.configuration.state).toBe('applied');releaseFresh();await expect(model).toBeEnabled();
 }finally{releaseOld();releaseFresh();await page.goto('about:blank').catch(() => {});await f.close();}
});

test('a definite rejection of an original retry releases only the unaccepted attachment draft',async({page})=>{
 const f=await sessionHost();let calls=0;const payloads:unknown[]=[];
 try{const{session}=await open(page,f);const dialog=await openAddContext(page);await dialog.getByRole('radio',{name:'图片',exact:true}).click();await addWorkspaceFile(page,'browser-notes.txt');await page.keyboard.press('Escape');
 await page.route('**/api/commands/sessions.sendText',async route=>{payloads.push(route.request().postDataJSON());if(++calls===1)await route.abort('failed');else await route.continue();});const input=page.getByRole('textbox',{name:'消息输入',exact:true});await input.fill('keep unaccepted draft');await page.getByRole('button',{name:'发送消息',exact:true}).click();await expect(page.getByRole('button',{name:'重试原输入',exact:true})).toBeVisible();await page.reload();await expect(page.locator('[data-composer="docked"] [data-run-state="ready"]')).toBeVisible();await page.getByRole('button',{name:'重试原输入',exact:true}).click();await expect(page.getByRole('alert').filter({hasText:'Attachment format is unsupported'})).toBeVisible();expect(payloads[1]).toEqual(payloads[0]);await expect(page.getByRole('button',{name:'重试原输入',exact:true})).toHaveCount(0);await expect(page.getByRole('button',{name:'移除附件 browser-notes.txt',exact:true})).toBeEnabled();await expect(input).toHaveValue('keep unaccepted draft');
 const timeline=await(await page.request.get(`${f.host.url}/api/resources/sessions.timeline?sessionId=${session.id}`)).json();expect(timeline.turns).toHaveLength(0);
 }finally{await page.goto('about:blank').catch(() => {});await f.close();}
});

test('an actual Workspace file-change rejection during an uncertain retry leaves an editable draft and no accepted input',async({page})=>{
 const source=negotiatedAgent().replace("import{appendFileSync}from'node:fs'","import{appendFileSync,writeFileSync,existsSync}from'node:fs'").replace("if(r.method==='session/prompt'){",`if(r.method==='session/prompt'&&r.params.prompt[0].text==='start-file-churn'){const bytes='x'.repeat(128*1024);writeFileSync('browser-notes.txt',bytes);writeFileSync('churn-ready','ready');setImmediate(function churn(){if(existsSync('stop-churn'))return;writeFileSync('browser-notes.txt',bytes,{flag:'r+'});setImmediate(churn);});}if(r.method==='session/prompt'){`);
 const f=await sessionHost();let directory:string|undefined;const firstRequests=new Set<string>();const payloads:Array<{commandId:string;payload:unknown}>=[];let confirmedChange=false;let started=false;
 try{const{env,session}=await open(page,f,true,source);directory=env.workspace.directory;
  await page.route('**/api/commands/sessions.sendText',async route=>{const request=route.request().postDataJSON();payloads.push(request);if(!firstRequests.has(request.commandId)){firstRequests.add(request.commandId);await route.abort('failed');}else await route.continue();});
  const input=page.getByRole('textbox',{name:'消息输入',exact:true});
  for(let attempt=0;attempt<8&&!confirmedChange;attempt++){
   // A concurrent writer need not overlap every read. A coherent read may be
   // validly accepted; create a new explicit input only after it completes.
   const picker=page.getByRole('dialog',{name:'添加上下文',exact:true});if(!await picker.isVisible())await page.getByRole('button',{name:'添加上下文',exact:true}).click();await addWorkspaceFile(page,'browser-notes.txt');await page.keyboard.press('Escape');const text=`original attachment attempt ${attempt}`;await input.fill(text);await page.getByRole('button',{name:'发送消息',exact:true}).click();await expect(page.getByRole('button',{name:'重试原输入',exact:true})).toBeVisible();
   if(!started){expect((await f.command('sessions.sendText',{sessionId:session.id,text:'start-file-churn'})).status).toBe(200);await expect.poll(async()=>{try{return await readFile(join(env.workspace.directory,'churn-ready'),'utf8');}catch{return'';}}).toBe('ready');started=true;}
   await page.reload();await expect(page.locator('[data-composer="docked"] [data-run-state="ready"]')).toBeVisible();const resultPromise=page.waitForResponse(response=>response.url().endsWith('/api/commands/sessions.sendText'));await page.getByRole('button',{name:'重试原输入',exact:true}).click();const response=await resultPromise;const result=await response.json();expect(payloads.at(-1)).toEqual(payloads.at(-2));
   if(response.status()===200){const id=result.result.id;await expect(page.getByRole('button',{name:'重试原输入',exact:true})).toHaveCount(0);await expect(input).toHaveValue('');await expect.poll(async()=>(await(await page.request.get(`${f.host.url}/api/resources/sessions.turn?turnId=${id}`)).json()).turn.state).toBe('completed');continue;}
   expect(response.status()).toBe(409);expect(result.error.code).toBe('WORKSPACE_FILE_CHANGED');confirmedChange=true;await writeFile(join(env.workspace.directory,'stop-churn'),'stop');await expect(page.getByRole('button',{name:'重试原输入',exact:true})).toHaveCount(0);await expect(input).toHaveValue(text);await expect(page.getByRole('button',{name:'移除附件 browser-notes.txt',exact:true})).toBeEnabled();expect((await page.request.get(`${f.host.url}/api/receipts/${payloads.at(-1)!.commandId}`)).status()).toBe(404);const value=await(await page.request.get(`${f.host.url}/api/resources/sessions.timeline?sessionId=${session.id}`)).json();expect(value.messages.filter((message:{role:string})=>message.role==='user').map((message:{text:string})=>message.text)).not.toContain(text);
  }
  expect(confirmedChange,'An actual changed-file rejection was observed through the public file service').toBe(true);
 }finally{if(directory)await writeFile(join(directory,'stop-churn'),'stop').catch(()=>{});await page.goto('about:blank').catch(()=>{});await f.close();}
});
test('an independently installed composer and extension retain negotiated attachments and original command identity after uncertain delivery',async({page})=>{
 const hostHash=createHash('sha256').update(await readFile('dist/server/main.mjs')).digest('hex');const f=await sessionHost('turns');expect(createHash('sha256').update(await readFile('dist/server/main.mjs')).digest('hex')).toBe(hostHash);expect(f.bootstrap.ui.providers['aork.sessions.composer@1']).toBe('independent-turn-view:composer');expect(f.bootstrap.ui.providers['aork.sessions.input-options@1']).toBe('sessions:input-options');const requests:Array<{commandId:string;payload:unknown}>=[];
 try{const{env,session}=await open(page,f);const extension=page.getByRole('region',{name:'独立附件扩展',exact:true});await expect(extension).toBeVisible();await extension.getByRole('button',{name:'扩展添加笔记',exact:true}).click();await expect(page.getByText('公开附件草稿：1',{exact:true})).toBeVisible();const dialog=await openAddContext(page);await expect(dialog.getByRole('radio',{name:'文字上下文',exact:true})).toBeVisible();await expect(dialog.getByRole('radio',{name:'图片',exact:true})).toBeVisible();await page.keyboard.press('Escape');
 await page.route('**/api/commands/sessions.sendText',async route=>{requests.push(route.request().postDataJSON());const response=await route.fetch();if(requests.length===1)await route.abort('failed');else await route.fulfill({response});});
 const input=page.getByRole('textbox',{name:'独立消息输入',exact:true});await input.fill('keep text and attachment');await page.getByRole('button',{name:'独立发送',exact:true}).click();await expect(page.getByRole('button',{name:'独立重试原输入',exact:true})).toBeVisible();await page.reload();await expect(input).toHaveValue('keep text and attachment');await expect(page.getByText('公开附件草稿：1',{exact:true})).toBeVisible();await page.getByRole('button',{name:'独立重试原输入',exact:true}).click();await expect(input).toHaveValue('');expect(requests).toHaveLength(2);expect(requests[1]).toEqual(requests[0]);await expect(page.getByRole('region',{name:'独立消息视图',exact:true}).getByText('Negotiated answer',{exact:true})).toBeVisible();const timeline=await(await page.request.get(`${f.host.url}/api/resources/sessions.timeline?sessionId=${session.id}`)).json();expect(timeline.turns).toHaveLength(1);expect(timeline.turns[0].attachments[0].path).toBe('browser-notes.txt');const wire=(await readFile(join(env.workspace.directory,'negotiated-wire'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));expect(wire.filter(r=>r.method==='session/prompt')).toHaveLength(1);expect(wire.find(r=>r.method==='session/prompt').params.prompt[1].resource.text).toBe('Browser notes');await page.setViewportSize({width:390,height:844});expect(await expectNoHorizontalOverflow(page)).toBe(true);await page.screenshot({path:'/tmp/aork-ticket17-replacement-mobile.png',fullPage:true});
 }finally{await page.goto('about:blank').catch(() => {});await f.close();}
});
test('a rejected attachment format is visible and the retained draft can be corrected without uncertain-delivery lockout',async({page})=>{
 const f=await sessionHost();try{const{session}=await open(page,f);const dialog=await openAddContext(page);await dialog.getByRole('radio',{name:'图片',exact:true}).click();await addWorkspaceFile(page,'browser-notes.txt');await page.keyboard.press('Escape');const input=page.getByRole('textbox',{name:'消息输入',exact:true});await input.fill('retain this corrected draft');await page.getByRole('button',{name:'发送消息',exact:true}).click();await expect(page.getByRole('alert').filter({hasText:'Attachment format is unsupported'})).toBeVisible();await expect(input).toHaveValue('retain this corrected draft');await expect(page.getByRole('button',{name:'重试原输入',exact:true})).toHaveCount(0);await page.getByRole('button',{name:'移除附件 browser-notes.txt',exact:true}).click();await page.getByRole('button',{name:'发送消息',exact:true}).click();await expect(page.getByText('Negotiated answer',{exact:true})).toBeVisible();const timeline=await(await page.request.get(`${f.host.url}/api/resources/sessions.timeline?sessionId=${session.id}`)).json();expect(timeline.turns).toHaveLength(1);expect(timeline.turns[0].attachments).toBeUndefined();}finally{await page.goto('about:blank').catch(() => {});await f.close();}
});
