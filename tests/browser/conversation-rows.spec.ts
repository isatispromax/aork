import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openMenu } from '../fixtures/menu.js';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { completedTurn, openProcessGroup, startRun } from '../fixtures/session-ui.js';
import { openSettings } from '../fixtures/settings.js';

const firstLine = '先检查消息模型。';
const afterRead = '准备核对接口定义。';
const thought = '先把 contracts 里的 Turn、Run 与会话时间线模型读了一遍，又对照 runtime-acp 的 turns 与恢复路径确认了思考更新的落点：思考行要落在过程分组里，运行中带流光和只给读屏的提示，完成后折叠成一行摘要，展开才能看到完整正文，并且始终不会混进助手的回复里。这样的分层让读者先扫一眼过程，再决定要不要深入。';
const preview = Array.from(thought).slice(0, 140).join('');
const toolTitle = '读取 packages/contracts/src/agent.ts';
const toolPath = 'packages/contracts/src/agent.ts';
const toolOutput = 'export interface AgentProvider { id: string }';
const reply = '类型选择的落点已经确定：放在新建会话的视角，下一步开始动工。';
// Hold each streamed update until the test has inspected it, independent of rendering speed.
const agent = (stepped = false) => `import {createInterface} from 'node:readline';
import {existsSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
if(process.argv[2]==='--version'){console.log('1.2.3');process.exit(0);}
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
const SID='rows-native';
const waitFor=async name=>{while(${stepped}&&!existsSync(name))await delay(20);};
const think=text=>send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text}}}});
const thought=${JSON.stringify(thought)};const output=${JSON.stringify(toolOutput)};const replyText=${JSON.stringify(reply)};
createInterface({input:process.stdin}).on('line',async line=>{const r=JSON.parse(line);
if(r.method==='initialize')send({id:r.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}});
else if(r.method==='session/new')send({id:r.id,result:{sessionId:SID}});
else if(r.method==='session/prompt'){
  think(${JSON.stringify(firstLine)});
  await waitFor('extend-thought');
  think('\\r\\n\\r\\n'+thought.slice(0, 20));
  await waitFor('finish-line');
  think(thought.slice(20)+'\\r\\n  \\n');
  await waitFor('start-read');
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'tool_call',toolCallId:'read-1',title:'读取 packages/contracts/src/agent.ts',name:'Read',kind:'read',status:'in_progress',rawInput:{file_path:'packages/contracts/src/agent.ts'}}}});
  await waitFor('finish-read');
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'tool_call_update',toolCallId:'read-1',status:'completed',content:[{type:'content',content:{type:'text',text:output}}]}}});
  think('检查完成。\\n'+${JSON.stringify(afterRead)});
  await waitFor('send-reply');
  send({method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:replyText}}}});
  send({id:r.id,result:{stopReason:'end_turn'}});
}});`;

test('standalone and grouped thinking follow the latest streamed line while collapsed', async ({ page }) => {
  test.setTimeout(120000);
  const f = await sessionHost();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(`console: ${message.text()}`); });
  try {
    await writeFile(join(f.directory, 'controlled-agent.mjs'), agent(true));
    const env = await sessionEnvironment(f);
    const advance = (name: string) => writeFile(join(env.workspace.directory, name), '');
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
    const thoughtRow = turn.locator('[data-thought]').first();
    const thoughtButton = thoughtRow.getByRole('button', { name: '思考', exact: true });
    await expect(thoughtRow).toHaveAttribute('data-state', 'running');
    await expect(thoughtRow.getByRole('status')).toHaveText('思考中');
    await expect(thoughtButton).toHaveAttribute('aria-expanded', 'false');
    const line = thoughtButton.locator('[data-reasoning-streaming-line]');
    await expect(line).toBeVisible();
    await expect(line).toHaveText(firstLine);
    await advance('extend-thought');
    await expect(line).toHaveText(thought.slice(0, 20));
    await advance('finish-line');
    await expect(line).toHaveText(thought);
    const atEnd = () => line.evaluate(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth &&
      Math.abs(el.scrollWidth - el.clientWidth - el.scrollLeft) <= 1);
    await expect.poll(atEnd).toBe(true);
    const initialSize = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(atEnd).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize(initialSize);
    const thoughtIcon = thoughtButton.locator('[data-think-icon]');
    const isAnimating = (element: Element) => element.getAnimations({ subtree: true }).some(animation => animation.playState === 'running');
    await expect.poll(() => thoughtIcon.evaluate(isAnimating)).toBe(true);
    await thoughtButton.press('Enter');
    await expect(thoughtButton).toHaveAttribute('aria-expanded', 'true');
    await expect(line).toHaveCount(0);
    await expect(thoughtRow.getByText(firstLine, { exact: true })).toBeVisible();
    await expect(thoughtRow.getByText(thought, { exact: true })).toBeVisible();
    await expect.poll(() => thoughtIcon.evaluate(isAnimating)).toBe(true);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(thoughtIcon).toBeVisible();
    await expect.poll(() => thoughtIcon.evaluate(isAnimating)).toBe(false);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await thoughtButton.press('Enter');
    await expect(line).toHaveText(thought);
    await advance('start-read');

    const group = turn.locator('[data-chat-group]');
    const groupTitle = group.locator('> button');
    await expect(groupTitle).toContainText('正在读取');
    await expect(line).toHaveCount(0);
    await expect(groupTitle).toContainText(toolTitle);
    await expect(groupTitle).toHaveAttribute('aria-expanded', 'false');
    await expect(groupTitle.locator('svg').first()).toBeVisible();

    const toolRow = group.locator("[data-tool-kind='read']");
    await expect(group.locator('> div[inert]')).toContainText(toolTitle);
    await groupTitle.click();
    await expect(toolRow).toBeVisible();
    await expect(toolRow).toHaveAttribute('data-state', 'running');
    await expect(toolRow).toHaveAttribute('data-tool', 'Read');
    await expect(toolRow.getByText(toolTitle, { exact: true })).toBeVisible();

    await groupTitle.click();
    await advance('finish-read');
    const groupLine = groupTitle.locator('[data-reasoning-streaming-line]');
    await expect(groupLine).toBeVisible();
    await expect(groupLine).toHaveText(afterRead);
    await groupTitle.click();
    await expect(groupLine).toHaveCount(0);
    await expect(group.locator('[data-thought] [data-reasoning-streaming-line]')).toHaveText(afterRead);
    await advance('send-reply');
    await expect(completedTurn(page, 1)).toBeVisible({ timeout: 30_000 });
    await expect(turn.locator('[data-reasoning-streaming-line]')).toHaveCount(0);
    const work = turn.locator('button[data-turn-work]');
    await expect(work).toHaveAttribute('aria-expanded', 'true');
    await expect(groupTitle).toBeFocused();
    await expect(work).toContainText(/已工作 \d+ 秒/);
    await work.click();
    await expect(work).toHaveAttribute('aria-expanded', 'false');
    await expect(toolRow).toBeHidden();

    await work.click();
    await expect(groupTitle).toHaveAttribute('aria-expanded', 'true');
    await expect(thoughtRow).toHaveAttribute('data-state', 'ok');
    await expect(thoughtButton).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(() => thoughtIcon.evaluate(isAnimating)).toBe(false);
    await thoughtButton.click();
    await expect(thoughtButton).toHaveAttribute('aria-expanded', 'true');
    await expect(thoughtRow.getByText(thought, { exact: true })).toBeVisible();
    const replyBox = turn.locator('[aria-label="Agent 回复"]');
    await expect(replyBox).toHaveText(reply);

    await expect(toolRow).toHaveAttribute('data-state', 'ok');
    await expect(toolRow.getByText(toolOutput, { exact: true })).toBeHidden();
    const toolRowButton = toolRow.locator('[data-disclosure-row]');
    await toolRowButton.click();
    await expect(toolRowButton).toHaveAttribute('aria-expanded', 'true');
    await expect(toolRow.getByRole('heading', { name: '输入', exact: true })).toBeVisible();
    await expect(toolRow.getByText(`file_path: ${toolPath}`, { exact: true })).toBeVisible();
    await expect(toolRow.getByRole('heading', { name: '输出', exact: true })).toBeVisible();
    await expect(toolRow.locator('pre').getByText(toolOutput, { exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('completed Edit shows its file diff and other tool output after refresh', async ({ page }) => {
  const f = await sessionHost();
  const path = '/workspace/src/example.ts';
  const before = "export const message = 'before';";
  const after = "export const message = 'after';";
  const contextLine = `// ${'context'.repeat(32)}`;
  const output = '修改已保存';
  const content = [
    { type: 'diff', path, oldText: `${before}\n${contextLine}\n`, newText: `${after}\n${contextLine}\n` },
    { type: 'content', content: { type: 'text', text: output } },
    { type: 'terminal', terminalId: 'edit-terminal' },
    { type: 'content', content: { type: 'image', data: 'AA==', mimeType: 'image/png' } },
    { type: 'content', content: { type: 'resource_link', name: 'edit-report.txt', uri: 'file:///workspace/edit-report.txt' } },
  ];
  const source = `import { createInterface } from 'node:readline';
if (process.argv[2] === '--version') { console.log('1.2.3'); process.exit(0); }
const sessionId = 'edit-output-native';
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
const update = data => send({ method: 'session/update', params: { sessionId, update: data } });
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') send({ id: request.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  if (request.method === 'session/new') send({ id: request.id, result: { sessionId } });
  if (request.method !== 'session/prompt') return;
  update({ sessionUpdate: 'tool_call', toolCallId: 'edit-1', title: '编辑 example.ts', name: 'Edit', kind: 'edit', status: 'in_progress', content: ${JSON.stringify(content)} });
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-1', status: 'completed' });
  update({ sessionUpdate: 'tool_call', toolCallId: 'fetch-1', title: '读取网页', name: 'WebFetch', kind: 'fetch', status: 'completed', rawInput: { url: 'https://example.test/guide', label: '查看指南' }, content: [{ type: 'content', content: { type: 'text', text: '指南内容已获取' } }] });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '文件已更新。' } });
  send({ id: request.id, result: { stopReason: 'end_turn' } });
});`;

  try {
    await writeFile(join(f.directory, 'controlled-agent.mjs'), source);
    const env = await sessionEnvironment(f);
    const session = (await (await f.command('sessions.create', env.input)).json()).result;
    await page.goto(f.host.accessUrl);
    await page.evaluate(({ workspaceId, sessionId }) => {
      location.hash = new URLSearchParams({ workspace: workspaceId, session: sessionId }).toString();
    }, { workspaceId: env.workspace.id, sessionId: session.id });
    await startRun(page);
    await expect(page.getByText('Enter 发送 · Shift+Enter 换行', { exact: true })).toBeVisible({ timeout: 30_000 });
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('修改示例文件');
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeEnabled();
    await input.press('Enter');
    await expect(completedTurn(page, 1)).toBeVisible({ timeout: 30_000 });

    const turn = await openProcessGroup(page, 1);
    const fileSummary = turn.locator('[data-turn-file-summary]');
    const summaryToggle = fileSummary.locator('summary').first();
    await expect(summaryToggle).toContainText('1 个文件已更改');
    await expect(summaryToggle).toContainText('+1');
    await expect(summaryToggle).toContainText('−1');
    await summaryToggle.click();
    const fileToggle = fileSummary.locator('summary').filter({ hasText: 'example.ts' });
    await fileToggle.click();
    await expect(fileSummary.getByText(after, { exact: true })).toBeVisible();
    await summaryToggle.click();

    const edit = turn.locator('[data-tool="Edit"]');
    const disclosure = edit.locator('[data-disclosure-row]');
    await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    await expect(disclosure).toContainText(/1\s*个文件/u);
    await expect(edit.getByText(after, { exact: true })).toBeHidden();
    await disclosure.click();
    const changes = edit.locator('section').filter({ has: page.getByRole('heading', { name: '文件变更', exact: true }) });
    await expect(changes.getByText(path, { exact: true })).toBeVisible();
    await expect(changes.getByText('+1', { exact: true })).toBeVisible();
    await expect(changes.getByText('−1', { exact: true })).toBeVisible();
    await expect(changes.getByText(before, { exact: true })).toBeVisible();
    await expect(changes.getByText(after, { exact: true })).toBeVisible();
    await expect(edit.getByText('已完成', { exact: true })).toBeVisible();
    await expect(edit.getByRole('heading', { name: '输出', exact: true })).toBeVisible();
    await expect(edit.locator('pre').getByText(output, { exact: true })).toBeVisible();
    const otherOutput = edit.locator('section').filter({ has: page.getByRole('heading', { name: '其他输出', exact: true }) });
    await expect(otherOutput).toBeVisible();
    await expect(otherOutput).toContainText('终端');
    await expect(otherOutput).toContainText('图片');
    await expect(otherOutput).toContainText('资源');
    await expect(otherOutput).toContainText('edit-report.txt');
    await expect(edit).not.toContainText('[Unsupported tool content]');

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(edit.getByText(after, { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    const fetch = turn.locator('[data-tool="WebFetch"]');
    await expect(fetch.getByRole('link', { name: '查看指南' })).toBeVisible();
    await fetch.locator('[data-disclosure-row]').click();
    await expect(fetch.locator('pre').getByText('指南内容已获取', { exact: true })).toBeVisible();

    await page.reload();
    await expect(turn.locator('button[data-turn-work]')).toHaveAttribute('aria-expanded', 'true');
    await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    await expect(edit.getByText(after, { exact: true })).toBeVisible();
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('work modes configured in Appearance keep the final reply separate from ordered process history', async ({ page }) => {
  test.setTimeout(120000);
  const f = await sessionHost();
  const interim = '我先核对会话里的索引。';
  const search = '搜索会话索引';
  const final = '已找到可复用的会话索引。';
  const following = '记录索引检查结果';
  const startSearch = join(f.directory, 'start-work-display-search');
  const finish = join(f.directory, 'finish-work-display');
  const settleCommand = join(f.directory, 'settle-work-display-command');
  let releasePreferences = () => {};
  const heldPreferences = new Promise<void>(resolve => { releasePreferences = resolve; });
  const source = `import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
if (process.argv[2] === '--version') { console.log('1.2.3'); process.exit(0); }
const sessionId = 'work-display-native';
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
const update = data => send({ method: 'session/update', params: { sessionId, update: data } });
const chunk = (sessionUpdate, text) => update({ sessionUpdate, content: { type: 'text', text } });
createInterface({ input: process.stdin }).on('line', async line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') send({ id: request.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  if (request.method === 'session/new') send({ id: request.id, result: { sessionId } });
  if (request.method !== 'session/prompt') return;
  chunk('agent_thought_chunk', ${JSON.stringify(thought)});
  while (!existsSync(${JSON.stringify(startSearch)})) await delay(20);
  chunk('agent_message_chunk', ${JSON.stringify(interim)});
  update({ sessionUpdate: 'tool_call', toolCallId: 'search-1', title: ${JSON.stringify(search)}, kind: 'search', status: 'in_progress' });
  while (!existsSync(${JSON.stringify(finish)})) await delay(20);
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'search-1', status: 'completed' });
  update({ sessionUpdate: 'tool_call', toolCallId: 'exec-1', title: '检查索引状态', kind: 'execute', status: 'in_progress' });
  chunk('agent_message_chunk', ${JSON.stringify(final)});
  while (!existsSync(${JSON.stringify(settleCommand)})) await delay(20);
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'exec-1', status: 'completed' });
  update({ sessionUpdate: 'tool_call', toolCallId: 'report-1', title: ${JSON.stringify(following)}, kind: 'search', status: 'completed' });
  send({ id: request.id, result: { stopReason: 'end_turn' } });
});`;

  try {
    await writeFile(join(f.directory, 'controlled-agent.mjs'), source);
    const env = await sessionEnvironment(f);
    const session = (await (await f.command('sessions.create', env.input)).json()).result;
    const other = await f.command('sessions.create', { ...env.input, name: 'Other conversation' });
    expect(other.ok).toBe(true);
    await page.route(url => url.pathname === '/api/snapshots/workbench.preferences', async route => {
      const response = await route.fetch();
      await heldPreferences;
      await route.fulfill({ response });
    }, { times: 1 });
    await page.goto(f.host.accessUrl);
    await page.evaluate(({ workspaceId, sessionId }) => { location.hash = new URLSearchParams({ workspace: workspaceId, session: sessionId }).toString(); }, { workspaceId: env.workspace.id, sessionId: session.id });
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await expect(input).toBeVisible();
    await expect(page.getByRole('combobox', { name: '工作步骤展示', exact: true })).toHaveCount(0);
    const settings = await openSettings(page, '外观');
    const mode = settings.getByRole('combobox', { name: '工作步骤展示', exact: true });
    async function closeSettings() {
      await settings.getByRole('button', { name: '返回工作台', exact: true }).click();
      await expect(settings).toBeHidden();
    }
    await expect(mode).toBeDisabled();
    releasePreferences();
    await expect(mode).toBeEnabled();
    await expect(mode).toHaveValue('standard');
    await closeSettings();
    await startRun(page);
    await expect(page.getByText('Enter 发送 · Shift+Enter 换行', { exact: true })).toBeVisible({ timeout: 30_000 });
    await input.fill('检查会话索引');
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeEnabled();
    await input.press('Enter');

    const turn = page.locator('article[data-turn-id]');
    const groups = turn.locator('[data-chat-group]');
    const thoughtRow = turn.locator('[data-thought]');
    const work = turn.locator('button[data-turn-work]');
    const interimReply = turn.getByText(interim, { exact: true });
    const finalReply = turn.locator('[data-final-reply]');
    await expect(thoughtRow).toBeVisible();
    await expect(groups).toHaveCount(0);
    await writeFile(startSearch, '');
    await expect(groups).toHaveCount(1);
    await expect(turn).toHaveAttribute('data-state', 'running');
    await expect(work).toHaveCount(0);
    await expect(interimReply).toBeVisible();
    const bundled = turn.locator('[data-chat-group][data-bundled]').first();
    const bundleToggle = bundled.locator('> button');
    await expect(bundleToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(bundleToggle).toContainText(search);
    await bundleToggle.click();
    await expect(bundleToggle).toHaveAttribute('aria-expanded', 'true');

    // Switch sessions during the run. Returning keeps the reader's explicit choice.
    const nav = page.getByRole('region', { name: '工作区', exact: true });
    await nav.getByRole('treeitem', { name: 'Other conversation', exact: true }).click();
    await expect(turn).toHaveCount(0);
    await nav.getByRole('treeitem', { name: 'Research conversation', exact: true }).click();
    await expect(bundleToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(bundled.getByText(search, { exact: true }).last()).toBeVisible();

    await writeFile(finish, '');
    await expect(finalReply).toHaveText(final);
    await expect(finalReply).toBeVisible();
    await expect(turn).toHaveAttribute('data-state', 'running');
    await expect(bundleToggle).toContainText('已查阅 1 项，1 项执行中');
    await expect(bundled).not.toHaveAttribute('data-running', 'true');
    await expect(interimReply).toBeVisible();
    await input.focus();
    await writeFile(settleCommand, '');
    await expect(completedTurn(page, 1)).toBeVisible();
    await expect(work).toHaveAttribute('aria-expanded', 'false');
    await expect(work).toContainText(/已工作 \d+ 秒/);
    await expect(interimReply).toBeHidden();
    await expect(finalReply).toHaveText(final);
    await expect(finalReply).toBeVisible();
    await expect(groups.last().locator('> button')).toContainText(following);
    await expect(groups.last().locator('> button')).toBeVisible();
    await work.click();
    await expect(bundleToggle).toContainText('已查阅 1 项，已执行 1 条命令');
    await expect(bundleToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(interimReply).toBeVisible();
    expect(await finalReply.evaluate(node => Boolean(node.closest('[id^="reply-"]')))).toBe(true);
    expect(await work.evaluate(node => Boolean(node.closest('[id^="reply-"]')))).toBe(false);

    const screenshot = process.env.AORK_CONVERSATION_SCREENSHOT;
    if (screenshot) {
      await bundleToggle.click();
      await expect(bundleToggle).toHaveAttribute('aria-expanded', 'false');
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({ path: screenshot, animations: 'disabled' });
      await bundleToggle.click();
    }

    await work.click();
    await expect(work).toHaveAttribute('aria-expanded', 'false');
    await expect(interimReply).toBeHidden();
    await expect(finalReply).toBeVisible();
    await work.click();
    await expect(interimReply).toBeVisible();

    async function chooseMode(value: string) {
      await openSettings(page, '外观');
      const saved = page.waitForResponse(response => response.url().endsWith('/api/commands/workbench.savePreferences'));
      await mode.selectOption(value);
      expect((await saved).ok()).toBe(true);
      await expect(mode).toHaveValue(value);
      await closeSettings();
    }

    const thoughtGroup = groups.first();
    const searchGroup = groups.nth(1);
    const searchToggle = searchGroup.locator('> button');
    await chooseMode('compact');
    await expect(searchToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(thoughtGroup.getByText(preview, { exact: true })).toBeHidden();
    await searchToggle.click();
    await expect(searchToggle).toHaveAttribute('aria-expanded', 'false');

    await chooseMode('detailed');
    await expect(turn.locator('[data-chat-group][data-flat]')).toHaveCount(3);
    await expect(searchToggle).toBeHidden();
    await expect(searchGroup.getByText(search, { exact: true })).toBeVisible();
    const order = await turn.locator('[data-chat-group], [aria-label="Agent 回复"]').evaluateAll(nodes => nodes.map(node => node.hasAttribute('data-chat-group') ? 'work' : node.textContent?.trim()));
    expect(order).toEqual(['work', interim, 'work', final, 'work']);

    await chooseMode('verbose');
    await expect(work).toHaveCount(0);
    await expect(turn.locator('[data-chat-group][data-flat]')).toHaveCount(3);
    await expect(interimReply).toBeVisible();
    await expect(searchGroup.getByText(search, { exact: true })).toBeVisible();
    await expect(finalReply).toBeVisible();
    await page.reload();
    await openSettings(page, '外观');
    await expect(mode).toHaveValue('verbose');
    await closeSettings();
    await expect(turn.locator('[data-chat-group][data-flat]')).toHaveCount(3);
    await expect(finalReply).toHaveText(final);
  } finally { releasePreferences(); await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('long prompts expand and both message actions copy their full text on a compact screen', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  const f = await sessionHost();
  try {
    await writeFile(join(f.directory, 'controlled-agent.mjs'), agent());
    const env = await sessionEnvironment(f);
    const session = (await (await f.command('sessions.create', env.input)).json()).result;
    await page.goto(f.host.accessUrl);
    await page.evaluate(({ workspaceId, sessionId }) => { location.hash = new URLSearchParams({ workspace: workspaceId, session: sessionId }).toString(); }, { workspaceId: env.workspace.id, sessionId: session.id });
    const menu = await openMenu(page);
    await menu.getByRole('button', { name: '启动运行', exact: true }).tap();
    await page.getByLabel('更多菜单', { exact: true }).tap();
    await expect(page.getByText('Enter 发送 · Shift+Enter 换行', { exact: true })).toBeVisible({ timeout: 30_000 });
    const prompt = '  保留首尾空格\n' + '保留正文和每一行换行\n'.repeat(10) + '以及结尾两个空格  ';
    await page.getByRole('textbox', { name: '消息输入', exact: true }).fill(prompt);
    const send = page.getByRole('button', { name: '发送消息', exact: true });
    await expect(send).toBeEnabled();
    await send.tap();
    const turn = completedTurn(page, 1);
    await expect(turn).toBeVisible({ timeout: 30_000 });
    const expand = turn.getByRole('button', { name: '展开消息', exact: true });
    await expect(expand).toHaveAttribute('aria-expanded', 'false');
    const contentId = await expand.getAttribute('aria-controls');
    const content = turn.locator(`[id="${contentId}"]`);
    const collapsedHeight = (await content.boundingBox())!.height;
    expect(collapsedHeight).toBeLessThanOrEqual(120);
    await expand.tap();
    const collapse = turn.getByRole('button', { name: '收起消息', exact: true });
    await expect(collapse).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(async () => (await content.boundingBox())?.height).toBeGreaterThan(collapsedHeight);
    await collapse.tap();
    await expect(expand).toHaveAttribute('aria-expanded', 'false');

    const copyPrompt = turn.getByRole('button', { name: '复制你的消息', exact: true });
    await expect(copyPrompt).toBeVisible();
    await expect(copyPrompt.locator('..')).toHaveCSS('opacity', '1');
    await copyPrompt.tap();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(prompt);
    await turn.getByRole('button', { name: '复制', exact: true }).tap();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(reply);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  } finally { await context.close().catch(() => {}); await f.close(); }
});
