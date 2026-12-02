import { agentRequests, controlledAgent } from '../fixtures/acp-agent.js';
import { negotiatedAgent } from '../fixtures/negotiated-agent.js';
import { chooseRunOption, heroCardTrigger, heroRegion, openAgentTypeMenu, pickAgentType, pickWorkspace } from '../fixtures/session-ui.js';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { extraProvidersFlag, sessionEnvironment, sessionHost } from '../fixtures/session-host.js';

/** The formal journeys of the redesigned new-Session hero: Workspace chip → Agent type chip →
 * Enter creates the Session, names it after the message and sends it once the Agent is ready
 * (spec 验收边界·浏览器 F-09), plus the toolbar's trigger state (D-05), the mode and model
 * chips of the type's last negotiation (D-11), stopping the waiting first message (D-12) and
 * the type menu's manage footer walking the public selection contract into Settings (C-17).
 * Every test ends on an empty page-error list. */

/** The first line of the hero's message names the Session (heading markers stripped per the
 * server's title rule); the rest proves the multiline input went out whole. */
const FIRST_LINE = 'Hero 回车建会话的首行标题';
const FIRST_MESSAGE = `## ${FIRST_LINE}\n第二行说明先选工作区、再显式选类型。\n第三行收尾。`;
const REPLY = '首轮回复完成。';

/** Opens the workbench and puts it on the hero without naming a Workspace: the card starts as
 * the picker trigger. */
async function openHero(page: Page, f: Awaited<ReturnType<typeof sessionHost>>): Promise<void> {
  await page.goto(f.host.accessUrl!);
  await page.evaluate(() => { location.hash = new URLSearchParams({ createSession: '1' }).toString(); });
  await expect(heroRegion(page)).toBeVisible();
  await expect(heroCardTrigger(page)).toBeVisible();
}

/** Captures the payload of every sessions.create while letting each request through unchanged. */
async function watchSessionCreate(page: Page): Promise<Array<Record<string, unknown>>> {
  const payloads: Array<Record<string, unknown>> = [];
  await page.route('**/api/commands/sessions.create', async route => {
    const body = JSON.parse(route.request().postData() ?? '{}') as { payload?: Record<string, unknown> };
    if (body.payload) payloads.push(body.payload);
    await route.continue();
  });
  return payloads;
}

/** The ordered journey: Workspace first (a change of Workspace remounts the hero), then the
 * Agent type explicitly, then the multiline message and Enter. */
async function createThroughHero(page: Page, type: string): Promise<void> {
  await pickWorkspace(page, 'Notes');
  await pickAgentType(page, type);
  const input = page.getByRole('textbox', { name: '消息输入', exact: true });
  await input.fill(FIRST_MESSAGE);
  await input.press('Enter');
}

/** The first message has gone out exactly once and with exactly the typed text: one prompt on
 * the wire, and the Session named itself after the message's first line. */
async function expectFirstMessage(page: Page, f: Awaited<ReturnType<typeof sessionHost>>, env: Awaited<ReturnType<typeof sessionEnvironment>>): Promise<void> {
  await expect(page.getByRole('heading', { name: FIRST_LINE, exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('运行已就绪', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => (await agentRequests(env.workspace.directory)).filter(method => method === 'session/prompt')).toHaveLength(1);
  const sessionId = new URLSearchParams(page.url().split('#')[1] ?? '').get('session');
  const timeline = await (await page.request.get(`${f.host.url}/api/resources/sessions.timeline?sessionId=${sessionId}`)).json() as { messages: Array<{ role: string; text: string }> };
  expect(timeline.messages.filter(message => message.role === 'user').map(message => message.text)).toEqual([FIRST_MESSAGE]);
  await expect(page.getByText(REPLY)).toBeVisible();
}

test('the hero picks a Workspace and an Agent type, and Enter creates the Session and sends the first message (F-09 Profile path)', async ({ page }) => {
  test.setTimeout(120_000);
  const f = await sessionHost(); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  try {
    const env = await sessionEnvironment(f);
    // The default controlled-agent.mjs answers nothing; the Run needs this ACP script on disk
    // before the Session spawns it.
    await writeFile(join(f.directory, 'controlled-agent.mjs'), controlledAgent({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已收到首条输入。' } }], reply: REPLY }));
    const payloads = await watchSessionCreate(page);
    await openHero(page, f);
    await createThroughHero(page, 'Controlled Agent');
    // The create named the chosen Profile, not the Provider: one payload, and nothing else —
    // the Run's tool selection travels with it as the (still empty) default.
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toEqual({ workspaceId: env.workspace.id, profileId: env.profile.id, tools: [] });
    await expectFirstMessage(page, f, env);
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('the same journey with the parameterless Provider creates through providerId instead of a Profile (F-09 providerId path)', async ({ page }) => {
  test.setTimeout(120_000);
  // The optional test Providers register only when their switch file exists at plugin
  // activation, so it is written in the hook that runs before the Host launches.
  const f = await sessionHost(false, async ({ directory }) => { await writeFile(extraProvidersFlag(directory), ''); });
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  try {
    const env = await sessionEnvironment(f);
    await writeFile(join(f.directory, 'controlled-agent.mjs'), controlledAgent({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已收到首条输入。' } }], reply: REPLY }));
    const payloads = await watchSessionCreate(page);
    await openHero(page, f);
    await createThroughHero(page, 'Controlled Plain Agent');
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toEqual({ workspaceId: env.workspace.id, providerId: 'session.plain', tools: [] });
    await expectFirstMessage(page, f, env);
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('without a Workspace the Agent type chip stays locked and Enter on the card opens only the Workspace menu (D-05)', async ({ page }) => {
  test.setTimeout(120_000);
  const f = await sessionHost(); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  try {
    await sessionEnvironment(f);
    await openHero(page, f);
    const typeChip = page.getByRole('button', { name: '选择 Agent 类型', exact: true });
    await expect(typeChip).toBeDisabled();
    // The card is the picker trigger; a press on it must not open a second menu besides the
    // Workspace one the type chip would fall through to.
    await heroCardTrigger(page).press('Enter');
    await expect(page.getByRole('menu', { name: '选择工作区', exact: true })).toBeVisible();
    expect(await page.getByRole('menu').count()).toBe(1);
    await page.getByRole('menu', { name: '选择工作区', exact: true }).getByRole('menuitemradio', { name: 'Notes' }).click();
    await expect(typeChip).toBeEnabled();
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('after a negotiated round the hero shows the mode and model chips and keeps the round\'s choice (D-11)', async ({ page }) => {
  test.setTimeout(120_000);
  const f = await sessionHost(); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  try {
    await writeFile(join(f.directory, 'controlled-agent.mjs'), negotiatedAgent());
    await sessionEnvironment(f);
    await openHero(page, f);
    await pickWorkspace(page, 'Notes');
    await pickAgentType(page, 'Controlled Agent');
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('跑完一轮，让协商结果写进该类型的本地缓存');
    await input.press('Enter');
    await expect(page.getByText('Negotiated answer', { exact: true })).toBeVisible({ timeout: 30_000 });
    // What this round chose is what the type starts from again: change the model before leaving.
    await chooseRunOption(page, 'Research model', 'Research Large');
    await page.getByRole('button', { name: '新建会话', exact: true }).click();
    await expect(heroRegion(page)).toBeVisible();
    await expect(page.getByRole('button', { name: '运行模式', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '运行模式', exact: true })).toHaveText('Inspect');
    const model = page.getByRole('button', { name: 'Research model', exact: true });
    await expect(model).toBeVisible();
    await expect(model).toHaveText('Research Large');
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('stopping the first message while the Agent starts ends the Run, sends nothing and offers retry or edit (D-12)', async ({ page }) => {
  test.setTimeout(120_000);
  // initialize answers only after 30s — beyond the Host's 20s bound, so the round cannot start
  // by itself while the test acts, and 停止 is the only way out.
  const slowAgent = `import { appendFileSync } from 'node:fs'; import { createInterface } from 'node:readline';
if (process.argv[2] === '--version') { console.log('1.2.3'); process.exit(0); }
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  appendFileSync('agent-requests', request.method + '\\n');
  if (request.method === 'initialize') { setTimeout(() => send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'slow-acp', version: '1.2.3' }, authMethods: [] } }), 30000); return; }
  if (request.method === 'session/new') { send({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'slow-native' } }); return; }
  send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'unsupported' } });
});
`;
  const f = await sessionHost(); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  try {
    const env = await sessionEnvironment(f);
    await writeFile(join(f.directory, 'controlled-agent.mjs'), slowAgent);
    await openHero(page, f);
    await pickWorkspace(page, 'Notes');
    await pickAgentType(page, 'Controlled Agent');
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('首条消息停在启动中，等停止');
    await input.press('Enter');
    await expect(page.getByText('正在启动 Agent…', { exact: true }).first()).toBeVisible({ timeout: 20_000 });
    const stop = page.getByRole('button', { name: '停止', exact: true });
    await expect(stop).toBeEnabled();
    // 停止 may enable before the adapter process spawned; the contract under test is that the
    // Agent was reached and never prompted, so wait until initialize is on the wire first.
    for (let tries = 0; tries < 100 && !(await agentRequests(env.workspace.directory)).includes('initialize'); tries++) await page.waitForTimeout(100);
    await stop.click();
    await expect(page.locator('[data-run-state="stopped"]').first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: '重试启动', exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: '编辑消息', exact: true })).toBeVisible();
    // The Agent was reached but never prompted: the stopped Run carried no message.
    const requests = await agentRequests(env.workspace.directory);
    expect(requests).toContain('initialize');
    expect(requests.filter(method => method === 'session/prompt')).toHaveLength(0);
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('the type menu footer opens Settings on the Agent 配置 section through the public selection contract (C-17)', async ({ page }) => {
  test.setTimeout(120_000);
  const f = await sessionHost(); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  try {
    await sessionEnvironment(f);
    await openHero(page, f);
    // The type menu needs a Workspace: without one the chip is the card's locked control (D-05).
    await pickWorkspace(page, 'Notes');
    const menu = await openAgentTypeMenu(page);
    await menu.locator('[role="menuitemradio"], [role="menuitem"]').filter({ hasText: '管理 Agent 与登录…' }).click();
    const layer = page.getByRole('dialog', { name: '设置', exact: true });
    await expect(layer).toBeVisible();
    // The section is addressed by its extension id, so the layer lands on Agent 配置 itself
    // instead of falling back to the first navigation entry.
    await expect(layer.getByRole('region', { name: '设置内容' }).locator('header strong').first()).toHaveText('Agent 配置');
    await expect(layer.getByRole('complementary', { name: '设置导航' }).getByRole('button', { name: 'Agent 配置', exact: true })).toHaveAttribute('aria-current', 'page');
    await layer.getByRole('button', { name: '返回工作台', exact: true }).click();
    await expect(heroRegion(page)).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});
