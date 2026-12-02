import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { completedTurn, openProcessGroup, startRun } from '../fixtures/session-ui.js';

// F-11 思考行 / F-12 工具行: the Agent streams one thought, then one Read call that settles with
// its report. The waits hold both running states long enough to catch them: the thought row and
// the tool row read running inside the open process group, the group folds to 「工作了 N 秒」 once
// the Turn settles, and each row still expands into its own body, input and output.
const thought = '先把 contracts 里的 Turn、Run 与会话时间线模型读了一遍，又对照 runtime-acp 的 turns 与恢复路径确认了思考更新的落点：思考行要落在过程分组里，运行中带流光和只给读屏的提示，完成后折叠成一行摘要，展开才能看到完整正文，并且始终不会混进助手的回复里。这样的分层让读者先扫一眼过程，再决定要不要深入。';
const preview = Array.from(thought).slice(0, 140).join('');
const toolTitle = '读取 packages/contracts/src/agent.ts';
const toolPath = 'packages/contracts/src/agent.ts';
const toolOutput = 'export interface AgentProvider { id: string }';
const reply = '类型选择的落点已经确定：放在新建会话的视角，下一步开始动工。';
// A waiting Agent in two beats: the thought holds first, then
// the in-progress Read call, so both rows can be caught while their Turn still runs.
const agent = `import {createInterface} from 'node:readline';
if(process.argv[2]==='--version'){console.log('1.2.3');process.exit(0);}
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
const SID='rows-native';const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const thought=${JSON.stringify(thought)};const output=${JSON.stringify(toolOutput)};const replyText=${JSON.stringify(reply)};
createInterface({input:process.stdin}).on('line',async line=>{const r=JSON.parse(line);
if(r.method==='initialize')send({id:r.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}});
else if(r.method==='session/new')send({id:r.id,result:{sessionId:SID}});
else if(r.method==='session/prompt'){
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:thought}}}});
  await sleep(3000);
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'tool_call',toolCallId:'read-1',title:'读取 packages/contracts/src/agent.ts',name:'Read',kind:'read',status:'in_progress',rawInput:{file_path:'packages/contracts/src/agent.ts'}}}});
  await sleep(2500);
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'tool_call_update',toolCallId:'read-1',status:'completed',content:[{type:'content',content:{type:'text',text:output}}]}}});
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:replyText}}}});
  send({id:r.id,result:{stopReason:'end_turn'}});
}});`;

test('the thought row and the read tool row run in the process group, then fold into disclosures', async ({ page }) => {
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
    // races the start receipt and reads RUN_NOT_READY. The filled draft plus the enabled control
    // is the point where Enter is guaranteed to submit.
    await expect(page.getByText('Enter 发送 · Shift+Enter 换行', { exact: true })).toBeVisible({ timeout: 30_000 });
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('把思考行和工具行走一遍');
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeEnabled();
    await input.press('Enter');
    const turn = page.locator('article[data-turn-id]');
    const group = turn.locator('[data-chat-group]');
    const groupStatus = turn.locator('[data-chat-group] > span[role="status"]');

    // First beat — the thought streams: the group opens with 思考中 and the thought row reads
    // running, its summary still streaming beside its own hidden 思考中 status.
    await expect(group).toBeVisible();
    const thoughtRow = turn.locator('[data-chat-group] [data-preview]');
    await expect(thoughtRow).toHaveAttribute('data-state', 'running');
    await expect(thoughtRow.locator('[data-streaming]').first()).toBeVisible();
    await expect(thoughtRow.getByText('思考中', { exact: true })).toBeVisible();
    await expect(groupStatus).toHaveText('思考中');
    await expect(group.locator('> button')).toHaveAttribute('aria-expanded', 'true');

    // Second beat — the Read call runs: its row reads running (kind in data-tool-kind, name in
    // data-tool) with an icon and its own hidden 执行中, and the group's live line switches.
    const toolRow = turn.locator("[data-tool-kind='read']");
    await expect(toolRow).toHaveCount(1);
    await expect(toolRow).toHaveAttribute('data-state', 'running');
    await expect(toolRow).toHaveAttribute('data-tool', 'Read');
    await expect(toolRow.locator('svg').first()).toBeVisible();
    await expect(toolRow.getByText('执行中', { exact: true })).toBeVisible();
    await expect(groupStatus).toHaveText('正在读取');

    // The Turn settles: the group folds to how long the Turn worked.
    await expect(completedTurn(page, 1)).toBeVisible({ timeout: 30_000 });
    const groupTitle = turn.locator('[data-chat-group] > button');
    await expect(groupTitle).toHaveAttribute('aria-expanded', 'false');
    await expect(groupTitle).toContainText(/工作了 \d+ 秒/);

    // Reopened, the thought row sits folded with its own first-line preview (never the body) and
    // its 思考 title; expanding the row reveals the full thought.
    const settled = await openProcessGroup(page, 1);
    const settledThought = settled.locator('[data-chat-group] [data-preview]');
    await expect(settledThought).toHaveAttribute('data-state', 'ok');
    await expect(settledThought.getByText('思考', { exact: true })).toBeVisible();
    await expect(settledThought.getByText(preview, { exact: true })).toBeVisible();
    await expect(settledThought.getByText(thought, { exact: true })).toHaveCount(0);
    const thoughtRowButton = settledThought.locator('[data-disclosure-row]');
    await expect(thoughtRowButton).toHaveAttribute('role', 'button');
    await thoughtRowButton.click();
    await expect(thoughtRowButton).toHaveAttribute('aria-expanded', 'true');
    await expect(settledThought.getByText(thought, { exact: true })).toBeVisible();

    // The reply element carries only the reply: the thought text never crosses into it.
    const replyBox = settled.locator('[aria-label="Agent 回复"]');
    await expect(replyBox).toHaveCount(1);
    const replyText = await replyBox.innerText();
    expect(replyText).toContain(reply);
    expect(replyText).not.toContain(thought);

    // The tool row reads ok with its title and first-line summary; expanding it shows the 输入
    // card (the whitelisted file_path of the raw input) and the 输出 card (the report text).
    const settledTool = settled.locator("[data-tool-kind='read']");
    await expect(settledTool).toHaveAttribute('data-state', 'ok');
    await expect(settledTool.getByText(toolTitle, { exact: true })).toBeVisible();
    await expect(settledTool.getByText(toolOutput, { exact: true })).toBeVisible();
    const toolRowButton = settledTool.locator('[data-disclosure-row]');
    await expect(toolRowButton).toHaveAttribute('role', 'button');
    await toolRowButton.click();
    await expect(toolRowButton).toHaveAttribute('aria-expanded', 'true');
    await expect(settledTool.getByText('输入', { exact: true })).toBeVisible();
    await expect(settledTool.getByText(`file_path: ${toolPath}`, { exact: true })).toBeVisible();
    await expect(settledTool.getByText('输出', { exact: true })).toBeVisible();
    await expect(settledTool.locator('section').filter({ hasText: '输出' }).getByText(toolOutput, { exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});
