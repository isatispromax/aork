import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { completedTurn, openProcessGroup, startRun } from '../fixtures/session-ui.js';

// F-13 任务停靠条 / F-15 子代理行: the Agent reports the plan twice (the second report completes
// the two open entries, so the Turn ends with a fully completed plan) and one Task subagent call
// (run_in_background) that settles with its report. The first report holds long enough for the
// folded dock and its task list; the running subagent holds long enough for its running row.
const plan = [
  { content: '梳理 Provider 契约', priority: 'high', status: 'completed' },
  { content: '实现 Agent 类型芯片', priority: 'high', status: 'completed' },
  { content: '接入真实 Agent', priority: 'medium', status: 'completed' },
  { content: '联调子代理调用', priority: 'high', status: 'in_progress' },
  { content: '补测试与文档', priority: 'low', status: 'pending' },
];
const agent = `import {createInterface} from 'node:readline';
if(process.argv[2]==='--version'){console.log('1.2.3');process.exit(0);}
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
const SID='plan-subagent-native';const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const plan=${JSON.stringify(plan)};
createInterface({input:process.stdin}).on('line',async line=>{const r=JSON.parse(line);
if(r.method==='initialize')send({id:r.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}});
else if(r.method==='session/new')send({id:r.id,result:{sessionId:SID}});
else if(r.method==='session/prompt'){
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'plan',entries:plan.map((entry,index)=>index<3?entry:{...entry,status:index===3?'in_progress':'pending'})}}});
  await sleep(2500);
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'tool_call',toolCallId:'agent-1',title:'派出子代理',name:'Task',kind:'other',status:'in_progress',rawInput:{prompt:'调研 dsh 的 Agent 类型选择实现',description:'调研子代理的类型选择方案',subagent_type:'code-reviewer',run_in_background:true}}}});
  await sleep(1800);
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'plan',entries:plan.map(entry=>({...entry,status:'completed'}))}}});
  await sleep(1500);
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'tool_call_update',toolCallId:'agent-1',status:'completed',rawOutput:{result:'dsh 用一个芯片加菜单实现类型选择，选中项带勾。'}}}});
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'子代理调研完成，任务清单全部收尾。'}}}});
  send({id:r.id,result:{stopReason:'end_turn'}});
}});`;

test('the task dock folds above the composer and the subagent row reports its prompt and report', async ({ page }) => {
  test.setTimeout(120000);
  const f = await sessionHost();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(`console: ${message.text()}`); });
  try {
    await writeFile(join(f.directory, 'controlled-agent.mjs'), agent);
    const env = await sessionEnvironment(f);
    const session = (await (await f.command('sessions.create', env.input)).json()).result;
    await page.goto(f.host.accessUrl);
    await page.evaluate(({ workspaceId, sessionId }) => { location.hash = new URLSearchParams({ workspace: workspaceId, session: sessionId }).toString(); }, { workspaceId: env.workspace.id, sessionId: session.id });
    await startRun(page);
    await expect(page.getByText('运行已就绪', { exact: true })).toBeVisible({ timeout: 30_000 });
    // The composer's own ready hint shares the Run view its send reads: sending before it shows
    // races the start receipt and reads RUN_NOT_READY.
    await expect(page.getByText('Enter 发送 · Shift+Enter 换行', { exact: true })).toBeVisible({ timeout: 30_000 });
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('整理这一轮的导出报告');
    // The start command's receipt lands after 运行已就绪 shows; until it does the composer keeps
    // 发送消息 disabled (an empty draft also does), so the filled draft plus the enabled control
    // is the point where Enter is guaranteed to submit.
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeEnabled();
    await input.press('Enter');
    const messages = page.getByRole('region', { name: '会话消息', exact: true });
    const turn = page.locator('article[data-turn-id]');
    const dock = page.locator('section[data-task-dock]');
    // Both rows live in the Turn's open process group; the dock mirrors the plan and would
    // otherwise make these locators ambiguous (strict mode).
    const subagent = turn.locator("[data-chat-group] [data-tool='subagent']");
    const planRow = turn.locator("[data-chat-group] [data-tool='plan']");

    // The dock sits above the composer, folded, and its title line is the progress label; the
    // plan row inside the running Turn's open process group carries the same snapshot.
    await expect(dock).toBeVisible();
    const dockHeader = dock.locator('button[aria-expanded]');
    await expect(dockHeader).toHaveAttribute('aria-expanded', 'false');
    await expect(dock.getByText('已完成 3 · 进行中 1 · 待办 1', { exact: true })).toBeVisible();
    await expect(planRow).toHaveAttribute('data-state', 'running');
    // The group can carry the same snapshot line on more than one plan fact row while updates land.
    await expect(planRow.getByText('3/5 已完成 · 联调子代理调用', { exact: true }).first()).toBeVisible();

    // Expanding the dock shows every task with its status glyph; collapsing it again lets the
    // dock disappear once the plan completes and the Turn settles.
    await dockHeader.click();
    const items = dock.locator('li[data-status]');
    await expect(items).toHaveCount(5);
    await expect(dock.locator('li[data-status="completed"]')).toHaveCount(3);
    await expect(dock.locator('li[data-status="in_progress"]')).toHaveCount(1);
    await expect(dock.locator('li[data-status="pending"]')).toHaveCount(1);
    await expect(dock.locator('li[data-status="in_progress"]').getByText('联调子代理调用', { exact: true })).toBeVisible();
    await expect(dock.locator('span[role="img"][aria-label="已完成"]')).toHaveCount(3);
    await expect(dock.locator('span[role="img"][aria-label="进行中"]')).toHaveCount(1);
    await expect(dock.locator('span[role="img"][aria-label="待办"]')).toHaveCount(1);
    await dockHeader.click();
    await expect(dockHeader).toHaveAttribute('aria-expanded', 'false');

    // The Task call is a subagent row: named by its subagent_type, described by its description,
    // marked 后台 while it runs in the background, and running until its Turn settles.
    await expect(subagent).toHaveAttribute('data-state', 'running');
    await expect(subagent).toHaveAttribute('data-background', 'true');
    await expect(subagent.getByText('code-reviewer', { exact: true }).first()).toBeVisible();
    await expect(subagent.getByText('调研子代理的类型选择方案', { exact: true }).first()).toBeVisible();
    // 后台 renders in the row and again in the shimmer's inert decoration layer while running.
    await expect(subagent.getByText('后台', { exact: true }).first()).toBeVisible();

    // The second report completes the plan (已完成 5) and the call settles with its report;
    // the reply arrives, the Turn ends, and the completed dock goes away.
    await expect(dock.getByText('已完成 5', { exact: true })).toBeVisible();
    await expect(messages.getByText('子代理调研完成，任务清单全部收尾。', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(completedTurn(page, 1)).toBeVisible({ timeout: 30_000 });
    await expect(dock).toHaveCount(0);

    // The settled Turn folds its group; reopened, the plan row reads 5/5 and the subagent row
    // reads ok with its 已完成 glyph and expands into the prompt it was given and its report.
    const settled = await openProcessGroup(page, 1);
    const settledPlan = settled.locator("[data-tool='plan']");
    await expect(settledPlan).toHaveAttribute('data-state', 'ok');
    await expect(settledPlan.getByText('5/5 已完成', { exact: true })).toBeVisible();
    const settledSubagent = settled.locator("[data-tool='subagent']");
    await expect(settledSubagent).toHaveAttribute('data-state', 'ok');
    console.log('SETTLED-ROW:', await settledSubagent.innerHTML());
    await expect(settledSubagent.locator('[aria-label="已完成"]')).toBeVisible();
    await expect(settledSubagent.getByText('code-reviewer', { exact: true })).toBeVisible();
    await expect(settledSubagent.getByText('调研子代理的类型选择方案', { exact: true })).toBeVisible();
    await settledSubagent.getByRole('button').click();
    await expect(settledSubagent.getByText('交给子代理的任务', { exact: true })).toBeVisible();
    await expect(settledSubagent.getByText('调研 dsh 的 Agent 类型选择实现', { exact: true })).toBeVisible();
    await expect(settledSubagent.getByText('子代理的报告', { exact: true })).toBeVisible();
    await expect(settledSubagent.getByText('dsh 用一个芯片加菜单实现类型选择，选中项带勾。', { exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});
