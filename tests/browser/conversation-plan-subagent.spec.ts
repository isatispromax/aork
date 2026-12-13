import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { completedTurn, expectNoHorizontalOverflow, openProcessGroup, revealProcessGroups } from '../fixtures/session-ui.js';

// The fixture waits for each observation before sending the next progress update.
const plan = [
  { content: '梳理 Provider 契约', priority: 'high', status: 'completed' },
  { content: '实现 Agent 类型芯片', priority: 'high', status: 'completed' },
  { content: '接入真实 Agent', priority: 'medium', status: 'completed' },
  { content: '联调子代理调用', priority: 'high', status: 'in_progress' },
  { content: '补测试与文档', priority: 'low', status: 'pending' },
];
const agent = `import {createInterface} from 'node:readline';
import {access} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
if(process.argv[2]==='--version'){console.log('1.2.3');process.exit(0);}
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
const SID='plan-subagent-native';
async function waitForStep(name) {
  const file = new URL('./' + name, import.meta.url);
  while (true) {
    try { await access(file); return; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await delay(25);
  }
}
const plan=${JSON.stringify(plan)};
createInterface({input:process.stdin}).on('line',async line=>{const r=JSON.parse(line);
if(r.method==='initialize')send({id:r.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}});
else if(r.method==='session/new')send({id:r.id,result:{sessionId:SID}});
else if(r.method==='session/prompt'){
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'plan',entries:plan.map((entry,index)=>index<3?entry:{...entry,status:index===3?'in_progress':'pending'})}}});
  await waitForStep('start-subagents');
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'tool_call',toolCallId:'agent-1',title:'派出子代理',name:'Task',kind:'other',status:'in_progress',rawInput:{prompt:'调研 dsh 的 Agent 类型选择实现',description:'调研子代理的类型选择方案',subagent_type:'code-reviewer',run_in_background:true}}}});
  await waitForStep('start-parallel-subagent');
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'tool_call',toolCallId:'agent-3',title:'验证类型选择',name:'Task',kind:'other',status:'pending',rawInput:{subagent_type:'validation-runner'}}}});
  await waitForStep('finish-plan');
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'plan',entries:plan.map(entry=>({...entry,status:'completed'}))}}});
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'tool_call_update',toolCallId:'agent-3',status:'failed',rawOutput:{result:'验证未通过。'}}}});
  await waitForStep('finish-subagents');
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'tool_call_update',toolCallId:'agent-1',status:'completed',rawOutput:{result:'dsh 用一个芯片加菜单实现类型选择，选中项带勾。'}}}});
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'tool_call',toolCallId:'agent-2',title:'整理结果',name:'Task',kind:'other',status:'pending',rawInput:{subagent_type:'cleanup-runner'}}}});
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'子代理调研完成，任务清单全部收尾。'}}}});
  send({id:r.id,result:{stopReason:'end_turn'}});
}});`;

test('the composer tracks parallel subagents and chat opens their reports inline or in the inspector', async ({ page }) => {
  test.setTimeout(120000);
  page.setDefaultTimeout(10000);
  const f = await sessionHost();
  const release = (step: string) => writeFile(join(f.directory, step), '');
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(`console: ${message.text()}`); });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await writeFile(join(f.directory, 'controlled-agent.mjs'), agent);
    const env = await sessionEnvironment(f);
    const session = (await (await f.command('sessions.create', env.input)).json()).result;
    await page.goto(f.host.accessUrl);
    await page.evaluate(({ workspaceId, sessionId }) => { location.hash = new URLSearchParams({ workspace: workspaceId, session: sessionId }).toString(); }, { workspaceId: env.workspace.id, sessionId: session.id });
    await page.getByRole('button', { name: '启动运行', exact: true }).click();
    await expect(page.getByText('运行已就绪', { exact: true })).toBeVisible({ timeout: 30_000 });
    const right = page.getByRole('complementary', { name: '右侧栏', exact: true });
    const guide = right.getByRole('group', { name: '打开面板' });
    await expect(guide).toBeVisible();
    await expect(guide.getByRole('button', { name: /子代理|工作流 Agent/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '子代理目录' })).toHaveCount(0);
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
    const activity = page.locator('[data-composer="docked"] button[data-background-total-count]');
    const progress = page.getByRole('dialog', { name: '后台任务', exact: true });
    const subagent = turn.locator("[data-tool='subagent']").filter({ hasText: 'code-reviewer' });
    const planRow = turn.locator("[data-tool='plan']");

    // The dock sits above the composer, folded. Open the Turn's group to see the same progress.
    await expect(dock).toBeVisible();
    const dockHeader = dock.locator('button[aria-expanded]');
    await expect(dockHeader).toHaveAttribute('aria-expanded', 'false');
    await expect(dock.getByText('已完成 3 · 进行中 1 · 待办 1', { exact: true })).toBeVisible();
    await expect(planRow.first()).toHaveAttribute('data-state', 'running');
    await revealProcessGroups(turn);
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
    await expect(activity).toHaveCount(0);

    await release('start-subagents');
    await expect(subagent).toHaveAttribute('data-state', 'running');
    await expect(subagent).toHaveAttribute('data-background', 'true');
    await expect(subagent.getByText('code-reviewer', { exact: true }).first()).toBeVisible();
    await expect(subagent.getByText('调研子代理的类型选择方案', { exact: true }).first()).toBeVisible();
    await expect(subagent.getByText('后台', { exact: true })).toBeVisible();
    // A background child appears once, even though it also belongs to the conversation.
    await expect(activity).toHaveAttribute('data-background-total-count', '1');
    await expect(activity).toHaveAttribute('data-background-subagent-count', '1');
    await expect(activity).toHaveAttribute('data-background-workflow-count', '0');
    await expect(activity).toHaveAccessibleName(/后台任务.*子代理/);
    await expect(page.getByRole('region', { name: '子代理进度' })).toHaveCount(0);
    await expect(activity).toHaveAttribute('aria-expanded', 'false');
    const buttonBox = (await activity.boundingBox())!;
    const composerBox = (await page.locator('[data-composer="docked"]').boundingBox())!;
    expect(buttonBox.x + buttonBox.width / 2).toBeCloseTo(composerBox.x + composerBox.width / 2, 0);
    expect(buttonBox.y + buttonBox.height).toBeLessThanOrEqual((await input.boundingBox())!.y);
    await activity.press('Enter');
    await expect(progress).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(progress).toBeHidden();
    await expect(activity).toBeFocused();
    await activity.click();
    await expect(activity).toHaveAttribute('aria-expanded', 'true');
    const runningAgent = progress.getByRole('button', { name: /code-reviewer/ });
    await expect(runningAgent).toBeVisible();
    await runningAgent.click();
    await expect(progress).toBeHidden();
    const details = right.getByRole('region', { name: '子代理详情', exact: true });
    await expect(details.getByText('调研 dsh 的 Agent 类型选择实现', { exact: true })).toBeVisible();
    await expect(details.getByText('等待子代理输出…', { exact: true })).toBeVisible();

    // Clicking the same running child in the conversation reuses its live tab.
    await subagent.getByRole('button', { name: /code-reviewer/ }).click();
    await expect(right.getByRole('tab')).toHaveCount(1);
    await expect(right.getByRole('tab', { name: /^调研子代理的类型选择方案/ })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('button', { name: '子代理目录' })).toHaveCount(0);

    await activity.click();
    await expect(runningAgent).toBeVisible();
    await release('start-parallel-subagent');
    await expect(activity).toHaveAttribute('data-background-subagent-count', '2');
    const waitingAgent = progress.getByRole('button', { name: /validation-runner/ });
    await expect(waitingAgent).toBeVisible();
    await expect(runningAgent).toBeVisible();
    await expect(waitingAgent).toContainText('等待中');

    await release('finish-plan');
    await expect(dock.getByText('已完成 5', { exact: true })).toBeVisible();
    await expect(activity).toHaveAttribute('data-background-subagent-count', '1');
    await expect(waitingAgent).toHaveCount(0);
    await expect(runningAgent).toBeVisible();
    await expect(turn.locator('[data-tool="subagent"]').filter({ hasText: 'validation-runner' })).toHaveAttribute('data-state', 'error');

    await release('finish-subagents');
    await expect(messages.getByText('子代理调研完成，任务清单全部收尾。', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(completedTurn(page, 1)).toBeVisible({ timeout: 30_000 });
    await expect(dock).toHaveCount(0);
    await expect(activity).toHaveCount(0);
    await expect(progress).toBeHidden();

    // The selected report stays open when the live progress list disappears.
    await expect(details.getByText('已完成', { exact: true })).toBeVisible();
    await expect(right.getByRole('tab', { name: /^调研子代理的类型选择方案/ })).toHaveCount(1);
    const task = details.getByLabel('交给子代理的任务', { exact: true });
    await expect(task).toContainText('调研 dsh 的 Agent 类型选择实现');
    const subagentReply = details.getByLabel('Agent 回复', { exact: true });
    await expect(subagentReply).toContainText('dsh 用一个芯片加菜单实现类型选择，选中项带勾。');
    const parentReply = messages.getByLabel('Agent 回复', { exact: true }).filter({ hasText: '子代理调研完成，任务清单全部收尾。' });
    await expect(subagentReply).toHaveClass((await parentReply.getAttribute('class'))!);

    const settled = await openProcessGroup(page, 1);
    // A child with no recorded outcome keeps an unknown state once its parent has settled.
    const unfinished = settled.locator('[data-tool="subagent"]').filter({ hasText: 'cleanup-runner' });
    await expect(unfinished).toHaveAttribute('data-state', 'unknown');
    await expect(unfinished.getByText('状态未知', { exact: true })).toBeVisible();
    const settledPlan = settled.locator("[data-tool='plan']");
    await expect(settledPlan).toHaveAttribute('data-state', 'ok');
    await expect(settledPlan.getByText('5/5 已完成', { exact: true })).toBeVisible();
    const settledSubagent = settled.locator("[data-tool='subagent']").filter({ hasText: 'code-reviewer' });
    await expect(settledSubagent).toHaveAttribute('data-state', 'ok');
    await expect(settledSubagent.getByText('已完成', { exact: true })).toBeVisible();
    await expect(settledSubagent.getByText('code-reviewer', { exact: true })).toBeVisible();
    await expect(settledSubagent.getByText('调研子代理的类型选择方案', { exact: true })).toBeVisible();
    await page.getByRole('tab', { name: /^调研子代理的类型选择方案/ }).hover();
    await page.getByRole('button', { name: '关闭：调研子代理的类型选择方案', exact: true }).click();
    await expect(details).toBeHidden();
    await page.getByRole('button', { name: '关闭右侧栏', exact: true }).click();
    const inlineToggle = settledSubagent.getByRole('button', { name: /code-reviewer/, expanded: false });
    await inlineToggle.click();
    const expandedToggle = settledSubagent.getByRole('button', { name: /code-reviewer/, expanded: true });
    await expect(expandedToggle).toBeVisible();
    await expect(settledSubagent.getByText('调研 dsh 的 Agent 类型选择实现', { exact: true })).toBeVisible();
    await expect(settledSubagent.getByText('dsh 用一个芯片加菜单实现类型选择，选中项带勾。', { exact: true })).toBeVisible();
    await expect(right).toBeHidden();
    await expandedToggle.click();
    await expect(inlineToggle).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
    const inspect = settledSubagent.getByRole('button', { name: '在右侧栏查看 code-reviewer', exact: true });
    await inspect.evaluate(button => button.scrollIntoView({ block: 'center' }));
    await inspect.click();
    const drawer = page.getByRole('dialog', { name: '右侧栏', exact: true });
    const drawerDetails = drawer.getByRole('region', { name: '子代理详情', exact: true });
    await expect(drawerDetails.getByLabel('Agent 回复', { exact: true })).toContainText('dsh 用一个芯片加菜单实现类型选择，选中项带勾。');
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});
