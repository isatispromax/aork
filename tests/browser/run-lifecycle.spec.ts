import { openMenu } from '../fixtures/menu.js';
import { completedTurn, openSessionDetails, startRun } from '../fixtures/session-ui.js';
import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';

const agentSource = `import { createInterface } from 'node:readline';
if (process.argv[2] === '--version') { console.log('1.2.3'); process.exit(0); }
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  let result;
  if (request.method === 'initialize') result = { protocolVersion: 1, agentCapabilities: { loadSession: false }, agentInfo: { name: 'controlled-browser-acp', version: '1.2.3' }, authMethods: [] };
  else if (request.method === 'session/new') result = { sessionId: 'browser-native-context' };
  else if (request.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: request.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply after reconnect' } } } });
    result = { stopReason: 'end_turn' };
  } else continue;
  send({ id: request.id, result });
}`;

test('public Session UI starts a real ACP Run, survives browser disconnect, and restarts an ended Run from the next message',async({page})=>{
  const f=await sessionHost();const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  try{
    await writeFile(join(f.directory,'controlled-agent.mjs'),agentSource);
    const env=await sessionEnvironment(f);const session=(await(await f.command('sessions.create',env.input)).json()).result;
    // Start the first Run from the Session UI without sending a message.
    await page.goto(f.host.accessUrl!);await page.evaluate(({workspace,session})=>{location.hash=new URLSearchParams({workspace,session}).toString();},{workspace:env.workspace.id,session:session.id});
    await startRun(page);await expect(page.getByText('运行已就绪',{exact:true})).toBeVisible();
    const details=await openSessionDetails(page);await expect(details.getByText('1.2.3',{exact:true})).toHaveCount(2);await expect(details.getByText('工作区占用用于协调可信 Agent 和插件，不构成操作系统安全沙箱。',{exact:true})).toBeVisible();await details.getByRole('button',{name:'关闭',exact:true}).click();await expect(details).toHaveCount(0);
    const url=page.url();await page.goto('about:blank');expect((await(await f.query()).json()).sessions[0].execution.state).toBe('ready');await page.goto(url);await expect(page.getByText('运行已就绪',{exact:true})).toBeVisible();
    const detailsAgain=await openSessionDetails(page);await expect(detailsAgain.getByText('结束运行会停止此 Run 的进程和任务。可以重新连接 Agent，或直接发送下一条消息。',{exact:true})).toBeVisible();await detailsAgain.getByRole('button',{name:'关闭',exact:true}).click();await expect(detailsAgain).toHaveCount(0);
    await openMenu(page);await page.getByRole('button',{name:'结束运行',exact:true}).click();await expect(page.getByText('运行已结束',{exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'新建原生上下文',exact:true})).toHaveCount(0);await expect(page.getByRole('region',{name:'原生会话恢复',exact:true})).toHaveCount(0);
    // A next message starts the ended Run and clears its empty queue pause.
    await expect(page.getByRole('button', { name: '重新连接 Agent', exact: true })).toBeEnabled();
    await writeFile(join(f.directory,'controlled-agent.mjs'),agentSource.replace("agentInfo: { name: 'controlled-browser-acp', version: '1.2.3' }, ",''));
    const input=page.getByRole('textbox',{name:'消息输入',exact:true});await input.fill('continue after the ended Run');await expect(page.getByRole('button',{name:/^(发送消息|加入队列)$/})).toBeEnabled();await input.press('Enter');
    await expect.poll(async () => {
      const { sessions: [entry] } = await (await f.query()).json();
      return { generation: entry.execution.generation, state: entry.execution.state, turn: entry.currentTurn?.state, paused: entry.dispatchPaused };
    }, { timeout: 15_000 }).toEqual({ generation: 2, state: 'ready', turn: 'completed', paused: false });
    await expect(completedTurn(page, 1).getByText('Reply after reconnect', { exact: true })).toBeVisible();
    await expect(page.getByRole('button',{name:'继续队列',exact:true})).toHaveCount(0);
    const restarted=await openSessionDetails(page);await expect(restarted.getByText('未报告',{exact:true})).toBeVisible();await expect(restarted.getByText('1.2.3',{exact:true})).toHaveCount(1);await expect(restarted).not.toContainText(/原生|本次续接/);await restarted.getByRole('button',{name:'关闭',exact:true}).click();await expect(restarted).toHaveCount(0);
    const entry=(await(await f.query()).json()).sessions[0];expect(entry.dispatchPaused).toBe(false);expect(entry.execution).toMatchObject({ generation: 2, detectedVersion: '1.2.3' });expect(entry.execution).not.toHaveProperty('agentVersion');
    await openMenu(page);await page.getByRole('button',{name:'结束运行',exact:true}).click();await expect(page.getByText('运行已结束',{exact:true})).toBeVisible();await page.screenshot({path:'/tmp/aork-ticket11-run.png',fullPage:true});await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:'/tmp/aork-ticket11-run-mobile.png',fullPage:true});expect(errors).toEqual([]);
  }finally{await page.goto('about:blank').catch(()=>{});await f.close();}
});

test('run details hide session-resume capabilities advertised by the Agent', async ({ page }) => {
  const f = await sessionHost();
  try {
    const resumeOnly = agentSource.replace('loadSession: false', 'sessionCapabilities: { resume: {} }');
    await writeFile(join(f.directory, 'controlled-agent.mjs'), resumeOnly);
    const env = await sessionEnvironment(f);
    const session = (await (await f.command('sessions.create', env.input)).json()).result;
    await page.goto(f.host.accessUrl!);
    await page.evaluate(({ workspace, session }) => { location.hash = new URLSearchParams({ workspace, session }).toString(); }, { workspace: env.workspace.id, session: session.id });
    await startRun(page);
    await expect(page.getByText('运行已就绪', { exact: true })).toBeVisible();
    const { sessions: [entry] } = await (await f.query()).json();
    expect(entry.execution.resumeSession).toBe(true);
    const details = await openSessionDetails(page);
    const runInfo = details.getByRole('region', { name: '运行信息', exact: true });
    await expect(runInfo).toBeVisible();
    await expect(runInfo).not.toContainText('原生');
  } finally {
    await page.goto('about:blank').catch(() => {});
    await f.close();
  }
});

test('first send starts another Agent Session in the already active Workspace', async ({ page }) => {
  const f = await sessionHost();
  try {
    await writeFile(join(f.directory, 'controlled-agent.mjs'), agentSource);
    const env = await sessionEnvironment(f);
    const first = (await (await f.command('sessions.create', env.input)).json()).result;
    const second = (await (await f.command('sessions.create', { ...env.input, name: 'Parallel conversation' })).json()).result;
    const selectSession = (session: string) => page.evaluate(({ workspace, session }) => {
      location.hash = new URLSearchParams({ workspace, session }).toString();
    }, { workspace: env.workspace.id, session });

    await page.goto(f.host.accessUrl!);
    await selectSession(first.id);
    await expect(page.getByRole('heading', { name: env.input.name, exact: true })).toBeVisible();
    await startRun(page);
    await expect(page.getByText('运行已就绪', { exact: true })).toBeVisible();

    await selectSession(second.id);
    await expect(page.getByRole('heading', { name: 'Parallel conversation', exact: true })).toBeVisible();
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('Start in the same Workspace');
    await input.press('Enter');
    await expect(completedTurn(page, 1).getByText('Reply after reconnect', { exact: true })).toBeVisible();

    const { sessions } = await (await f.query()).json();
    expect(sessions).toEqual(expect.arrayContaining([first, second].map(session => expect.objectContaining({
      session: expect.objectContaining({ id: session.id }), execution: expect.objectContaining({ state: 'ready' }),
    }))));
  } finally {
    await page.goto('about:blank').catch(() => {});
    await f.close();
  }
});
