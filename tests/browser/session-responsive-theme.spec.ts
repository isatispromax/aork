import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { extraProvidersFlag, sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import {
  completedTurn,
  expectNoHorizontalOverflow,
  heroCardTrigger,
  heroRegion,
  openAgentTypeMenu,
  openProcessGroup,
  pickWorkspace,
  setTheme,
  workspaceChip,
} from '../fixtures/session-ui.js';

// F-18 窄屏（390×844）与 F-19 深色主题：覆盖新建会话 Hero（未选/已选工作区、fixed portal 类型菜单）、
// 含完整过程行（思考、工具、计划、子代理、提问记录）的会话页、展开态任务停靠条以及提问/审批接管卡。
const SCREENSHOT_DIR = '/tmp/aork-responsive-theme';

const planEntries = [
  { content: '梳理 Provider 契约', priority: 'high', status: 'completed' },
  { content: '实现 Agent 类型芯片', priority: 'high', status: 'in_progress' },
  { content: '补窄屏与深色主题用例', priority: 'low', status: 'pending' },
];

// Controlled ACP Agent: streams thought, Read tool, an open plan (so the task dock stays visible
// after the Turn settles), a background Task subagent and a choice question, then finishes the
// Turn once the question is answered. Prompts prefixed with `approve` request a canonical
// three-option permission takeover card and finish once answered.
const agent = `import {createInterface} from 'node:readline';
if(process.argv[2]==='--version'){console.log('1.2.3');process.exit(0);}
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
const SID='responsive-theme-native';const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const plan=${JSON.stringify(planEntries)};
let pendingPrompt;
let seq=0;
let pendingAskId;
let pendingPermId;
createInterface({input:process.stdin}).on('line',async line=>{
  const r=JSON.parse(line);
  if(r.method==='initialize'){
    send({id:r.id,result:{protocolVersion:1,agentCapabilities:{loadSession:false,promptCapabilities:{image:true}},authMethods:[]}});
    return;
  }
  if(r.method==='session/new'){
    send({id:r.id,result:{sessionId:SID,modes:{currentModeId:'default',availableModes:[{id:'default',name:'默认'},{id:'plan',name:'计划'}]}}});
    return;
  }
  if(r.method==='session/set_mode'||r.method==='session/set_config_option'){
    send({id:r.id,result:{}});
    return;
  }
  if(r.method==='session/cancel'&&pendingPrompt!==undefined){
    const id=pendingPrompt;pendingPrompt=undefined;
    send({id,result:{stopReason:'cancelled'}});
    return;
  }
  if(r.method==='session/prompt'){
    const text=r.params.prompt[0]?.text??'';
    pendingPrompt=r.id;
    if(text.startsWith('approve')){
      pendingPermId='perm-'+(++seq);
      send({id:pendingPermId,method:'session/request_permission',params:{sessionId:SID,toolCall:{toolCallId:'write-1',title:'写入 src/app.ts',kind:'edit',status:'pending'},options:[{optionId:'allow',name:'仅允许',kind:'allow_once'},{optionId:'always',name:'总是允许',kind:'allow_always'},{optionId:'reject',name:'拒绝',kind:'reject_once'}]}});
      return;
    }
    send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'先核对窄屏容器宽度与深色变量，再汇总工具、任务、子代理与提问记录。'}}}});
    await sleep(150);
    send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'tool_call',toolCallId:'read-1',title:'读取 packages/contracts/src/agent.ts',name:'Read',kind:'read',status:'in_progress',rawInput:{file_path:'packages/contracts/src/agent.ts'}}}});
    await sleep(150);
    send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'tool_call_update',toolCallId:'read-1',status:'completed',content:[{type:'content',content:{type:'text',text:'export interface AgentProvider { id: string }'}}]}}});
    await sleep(150);
    send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'plan',entries:plan}}});
    await sleep(150);
    send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'tool_call',toolCallId:'agent-1',title:'派出子代理',name:'Task',kind:'other',status:'in_progress',rawInput:{prompt:'核对窄屏下的芯片菜单边距与翻转规则',description:'核对芯片菜单窄屏定位',subagent_type:'code-reviewer',run_in_background:true}}}});
    await sleep(150);
    send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'tool_call_update',toolCallId:'agent-1',status:'completed',rawOutput:{result:'芯片菜单以 fixed portal 挂载并保持 8px 视口边距。'}}}});
    await sleep(150);
    pendingAskId='ask-'+(++seq);
    send({id:pendingAskId,method:'elicitation/create',params:{mode:'form',sessionId:SID,toolCallId:'ask-tool',message:'用哪种方式实现 Agent 类型选择？',requestedSchema:{type:'object',properties:{question_0:{type:'string',title:'实现方式',oneOf:[{const:'chip',title:'芯片菜单',description:'工具栏里一个芯片，点开列出所有类型'},{const:'tabs',title:'标签页',description:'输入框上方一排标签'}]},question_0_custom:{type:'string',title:'其他',description:'或者写下你的想法'}}}}});
    return;
  }
  if(!r.method&&pendingAskId!==undefined&&r.id===pendingAskId&&pendingPrompt!==undefined){
    const id=pendingPrompt;pendingPrompt=undefined;pendingAskId=undefined;
    await sleep(150);
    send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'过程行、任务停靠条与提问记录已经全部落盘。'}}}});
    await sleep(150);
    send({id,result:{stopReason:'end_turn'}});
    return;
  }
  if(!r.method&&pendingPermId!==undefined&&r.id===pendingPermId&&pendingPrompt!==undefined){
    const id=pendingPrompt;pendingPrompt=undefined;pendingPermId=undefined;
    await sleep(150);
    send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'审批决定已收到。'}}}});
    await sleep(150);
    send({id,result:{stopReason:'end_turn'}});
  }
});`;

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(`console: ${message.text()}`); });
  return errors;
}

function extraProvidersHost() {
  return sessionHost(false, async ({ directory }) => {
    await writeFile(extraProvidersFlag(directory), 'on');
  });
}

async function openHeroWithoutWorkspace(page: Page): Promise<void> {
  await page.evaluate(() => { location.hash = new URLSearchParams({ createSession: '1' }).toString(); });
  await expect(heroRegion(page)).toBeVisible();
  await expect(heroCardTrigger(page)).toBeVisible();
}

async function expectAllProcessRows(settled: Locator): Promise<void> {
  const thoughtRow = settled.locator('[data-thought]');
  await expect(thoughtRow).toBeVisible();
  await expect(thoughtRow).toHaveAttribute('data-state', 'ok');
  await expect(thoughtRow.getByText('思考', { exact: true })).toBeVisible();

  const toolRow = settled.locator("[data-tool-kind='read']");
  await expect(toolRow).toBeVisible();
  await expect(toolRow).toHaveAttribute('data-state', 'ok');
  await expect(toolRow.getByText('读取 packages/contracts/src/agent.ts', { exact: true })).toBeVisible();

  const planRow = settled.locator("[data-tool='plan']");
  await expect(planRow).toBeVisible();
  await expect(planRow.getByText('1/3 已完成 · 实现 Agent 类型芯片', { exact: true })).toBeVisible();

  const subagentRow = settled.locator("[data-tool='subagent']");
  await expect(subagentRow).toBeVisible();
  await expect(subagentRow).toHaveAttribute('data-state', 'ok');
  await expect(subagentRow.getByText('code-reviewer', { exact: true })).toBeVisible();

  const questionRow = settled.locator("[data-tool='question']");
  await expect(questionRow).toBeVisible();
  await expect(questionRow).toHaveAttribute('data-state', 'ok');
  await expect(questionRow.getByText('向你提问', { exact: true })).toBeVisible();
  await expect(questionRow.getByText('chip', { exact: true })).toBeVisible();
}

test('hero states, portaled type menu, process rows and expanded task dock stay inside 390px without horizontal overflow (F-18)', async ({ page }) => {
  test.setTimeout(120_000);
  const f = await extraProvidersHost();
  const errors = collectErrors(page);
  try {
    await writeFile(join(f.directory, 'controlled-agent.mjs'), agent);
    const env = await sessionEnvironment(f);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(f.host.accessUrl!);

    // 1. Hero without a Workspace: dashed picker card + chip row stay inside 390px.
    await openHeroWithoutWorkspace(page);
    const typeChip = page.getByRole('button', { name: '选择 Agent 类型', exact: true });
    const sendButton = page.getByRole('button', { name: '发送消息', exact: true });
    await expect(heroCardTrigger(page)).toBeInViewport();
    await expect(workspaceChip(page)).toBeInViewport();
    await expect(typeChip).toBeDisabled();
    await expect(typeChip).toBeInViewport();
    await expect(sendButton).toBeInViewport();
    expect(await expectNoHorizontalOverflow(page)).toBe(true);

    // 2. Hero with a Workspace: chip shows name and truncated path; composer toolbar controls fit.
    await pickWorkspace(page, 'Notes');
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    const addContextButton = page.getByRole('button', { name: '添加上下文', exact: true });
    await expect(workspaceChip(page)).toContainText('Notes');
    await expect(workspaceChip(page)).toBeInViewport();
    await expect(heroRegion(page).getByText(env.workspace.directory, { exact: true })).toBeVisible();
    await expect(typeChip).toBeEnabled();
    await expect(input).toBeInViewport();
    await expect(addContextButton).toBeInViewport();
    await expect(typeChip).toBeInViewport();
    await expect(sendButton).toBeInViewport();
    expect(await expectNoHorizontalOverflow(page)).toBe(true);

    // 3. Expanded Agent type menu: portaled fixed list respects the 8px viewport margin and keeps
    // the page free of horizontal overflow.
    const typeMenu = await openAgentTypeMenu(page);
    await expect(typeMenu).toBeVisible();
    await expect(typeMenu).toBeInViewport();
    await expect.poll(async () => typeMenu.evaluate((node) => {
      const list = node.parentElement;
      if (!list) return null;
      const style = getComputedStyle(list);
      const rect = list.getBoundingClientRect();
      return {
        portaled: list.parentElement === document.body,
        position: style.position,
        withinHorizontalMargin: rect.left >= 7.5 && rect.right <= window.innerWidth - 7.5,
        withinVerticalMargin: rect.top >= 7.5 && rect.bottom <= window.innerHeight - 7.5,
      };
    })).toEqual({
      portaled: true,
      position: 'fixed',
      withinHorizontalMargin: true,
      withinVerticalMargin: true,
    });
    await expect(input).toBeInViewport();
    await expect(typeChip).toBeInViewport();
    await expect(sendButton).toBeInViewport();
    expect(await expectNoHorizontalOverflow(page)).toBe(true);

    // Explicitly pick Controlled Agent so the first message starts our fake ACP script.
    await typeMenu.locator('[role="menuitem"], [role="menuitemradio"]').filter({ hasText: 'Controlled Agent' }).click();
    await expect(typeMenu).toHaveCount(0);

    // 4. Session page with thought, tool, plan, subagent and answered question rows + expanded dock.
    const promptTitle = '窄屏过程与停靠条验收';
    await input.fill(promptTitle);
    await input.press('Enter');
    await expect(page.getByRole('heading', { name: promptTitle, exact: true })).toBeVisible({ timeout: 30_000 });
    // At 390px the header's run-state span is squeezed to zero width, so the composer dock's
    // ready hint is the visible readiness signal the narrow screen actually offers. The first
    // message is already this Run's active Turn, so the hint reads the queueing variant.
    await expect(page.getByText('Enter 加入队列 · Shift+Enter 换行 · 连按两次 Esc 停止', { exact: true })).toBeVisible({ timeout: 30_000 });

    const questionForm = page.getByRole('form', { name: '结构化输入表单', exact: true });
    await expect(questionForm).toBeVisible({ timeout: 15_000 });
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
    await questionForm.getByRole('radio', { name: /芯片菜单/ }).click();
    await questionForm.getByRole('button', { name: '发送回答', exact: true }).click();
    await expect(questionForm).toHaveCount(0, { timeout: 15_000 });

    await expect(completedTurn(page, 1)).toBeVisible({ timeout: 15_000 });
    const settled = await openProcessGroup(page, 1);
    await expectAllProcessRows(settled);
    expect(await expectNoHorizontalOverflow(page)).toBe(true);

    const dock = page.locator('section[data-task-dock]');
    await expect(dock).toBeVisible();
    const dockHeader = dock.locator('button[aria-expanded]');
    await expect(dockHeader).toHaveAttribute('aria-expanded', 'false');
    await dockHeader.click();
    await expect(dockHeader).toHaveAttribute('aria-expanded', 'true');
    await expect(dock.locator('li[data-status]')).toHaveCount(3);
    await expect(dock.getByText('实现 Agent 类型芯片', { exact: true })).toBeVisible();

    const modeChip = page.getByRole('button', { name: '运行模式', exact: true });
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
    await expect(dock).toBeInViewport();
    await expect(input).toBeInViewport();
    await expect(sendButton).toBeInViewport();
    await expect(addContextButton).toBeInViewport();
    await expect(modeChip).toBeInViewport();
    expect(errors).toEqual([]);
  } finally {
    await page.goto('about:blank').catch(() => {});
    await f.close();
  }
});

test('dark theme keeps data-aork-theme=dark and key surfaces visible across hero, process rows, dock and takeover cards (F-19)', async ({ page }) => {
  test.setTimeout(120_000);
  await mkdir(SCREENSHOT_DIR, { recursive: true });
  const f = await extraProvidersHost();
  const errors = collectErrors(page);
  const expectDark = () => expect(page.locator('html')).toHaveAttribute('data-aork-theme', 'dark');
  try {
    await writeFile(join(f.directory, 'controlled-agent.mjs'), agent);
    const env = await sessionEnvironment(f);
    await page.setViewportSize({ width: 1440, height: 940 });
    await page.goto(f.host.accessUrl!);

    // Switch to dark theme via Settings -> 外观.
    await setTheme(page, 'dark');
    await expectDark();

    // 1. Hero without a Workspace (dark).
    await openHeroWithoutWorkspace(page);
    await expectDark();
    const typeChip = page.getByRole('button', { name: '选择 Agent 类型', exact: true });
    const sendButton = page.getByRole('button', { name: '发送消息', exact: true });
    await expect(heroCardTrigger(page)).toBeVisible();
    await expect(workspaceChip(page)).toBeVisible();
    await expect(typeChip).toBeVisible();
    await expect(sendButton).toBeVisible();
    await page.screenshot({ path: join(SCREENSHOT_DIR, 'dark-hero-empty.png') });

    // 2. Hero with a Workspace (dark).
    await pickWorkspace(page, 'Notes');
    await expectDark();
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await expect(workspaceChip(page)).toContainText('Notes');
    await expect(heroRegion(page).getByText(env.workspace.directory, { exact: true })).toBeVisible();
    await expect(typeChip).toBeEnabled();
    await expect(input).toBeVisible();
    await expect(page.getByRole('button', { name: '添加上下文', exact: true })).toBeVisible();
    await expect(sendButton).toBeVisible();
    await page.screenshot({ path: join(SCREENSHOT_DIR, 'dark-hero-workspace.png') });

    // 3. Hero Agent type menu expanded (dark).
    const typeMenu = await openAgentTypeMenu(page);
    await expectDark();
    await expect(typeMenu).toBeVisible();
    const controlledRow = typeMenu.locator('[role="menuitem"], [role="menuitemradio"]').filter({ hasText: 'Controlled Agent' });
    await expect(controlledRow).toBeVisible();
    await page.screenshot({ path: join(SCREENSHOT_DIR, 'dark-hero-type-menu.png') });
    await controlledRow.click();
    await expect(typeMenu).toHaveCount(0);

    // 4. Question takeover card (dark).
    const promptTitle = '深色主题过程与接管卡验收';
    await input.fill(promptTitle);
    await input.press('Enter');
    await expect(page.getByRole('heading', { name: promptTitle, exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-session-header] [data-run-state="ready"]')).toContainText('进程运行中', { timeout: 20_000 });

    const questionForm = page.getByRole('form', { name: '结构化输入表单', exact: true });
    await expect(questionForm).toBeVisible({ timeout: 15_000 });
    await expectDark();
    await expect(questionForm.getByText('Agent 需要你补充信息', { exact: true })).toBeVisible();
    await expect(questionForm.getByRole('radio', { name: /芯片菜单/ })).toBeVisible();
    await expect(questionForm.getByRole('button', { name: '发送回答', exact: true })).toBeVisible();
    await expect(questionForm.getByRole('button', { name: '跳过', exact: true })).toBeVisible();
    await page.screenshot({ path: join(SCREENSHOT_DIR, 'dark-question-card.png') });

    await questionForm.getByRole('radio', { name: /芯片菜单/ }).click();
    await questionForm.getByRole('button', { name: '发送回答', exact: true }).click();
    await expect(questionForm).toHaveCount(0, { timeout: 15_000 });

    // 5. Session process group (thought / tool / plan / subagent / question) + expanded task dock (dark).
    await expect(completedTurn(page, 1)).toBeVisible({ timeout: 15_000 });
    const settled = await openProcessGroup(page, 1);
    await expectDark();
    await expectAllProcessRows(settled);
    const dock = page.locator('section[data-task-dock]');
    await expect(dock).toBeVisible();
    const dockHeader = dock.locator('button[aria-expanded]');
    await dockHeader.click();
    await expect(dockHeader).toHaveAttribute('aria-expanded', 'true');
    await expect(dock.locator('li[data-status]')).toHaveCount(3);
    await page.screenshot({ path: join(SCREENSHOT_DIR, 'dark-session-process-dock.png') });

    // 6. Approval takeover card (dark).
    await input.fill('approve 请写入文件');
    await input.press('Enter');
    const approvalCard = page.getByRole('group', { name: '权限审批表单', exact: true });
    await expect(approvalCard).toBeVisible({ timeout: 15_000 });
    await expectDark();
    await expect(page.getByText('Agent 正在等待你的决定', { exact: true })).toBeVisible();
    await expect(approvalCard.getByText('写入 src/app.ts', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '仅允许', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '总是允许', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '拒绝', exact: true })).toBeVisible();
    await page.screenshot({ path: join(SCREENSHOT_DIR, 'dark-approval-card.png') });

    await page.getByRole('button', { name: '拒绝', exact: true }).click();
    await expect(approvalCard).toHaveCount(0, { timeout: 15_000 });
    await expect(completedTurn(page, 2)).toBeVisible({ timeout: 15_000 });
    expect(errors).toEqual([]);
  } finally {
    await page.goto('about:blank').catch(() => {});
    await f.close();
  }
});
