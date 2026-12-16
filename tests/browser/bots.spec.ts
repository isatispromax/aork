import { expect, test, type Locator, type Page } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { negotiatedAgent } from '../fixtures/negotiated-agent.js';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { completedTurn, expectNoHorizontalOverflow } from '../fixtures/session-ui.js';
import { openSettings } from '../fixtures/settings.js';

const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true });
const rail = (page: Page) => page.getByRole('region', { name: 'Bots', exact: true });
const home = (page: Page) => page.getByRole('region', { name: 'Bot 主页', exact: true });
const selectedSession = (page: Page) => new URLSearchParams(new URL(page.url()).hash.slice(1)).get('session');

async function setup(page: Page, host: Awaited<ReturnType<typeof sessionHost>>, agent = negotiatedAgent()) {
  const env = await sessionEnvironment(host);
  await writeFile(join(host.directory, 'controlled-agent.mjs'), agent);
  await page.goto(host.host.accessUrl);
  await expect(rail(page)).toBeVisible();
  return env;
}

async function prompts(directory: string) {
  const wire = await readFile(join(directory, 'negotiated-wire'), 'utf8');
  return wire.trim().split('\n').map(line => JSON.parse(line))
    .filter(request => request.method === 'session/prompt').map(request => JSON.stringify(request.params.prompt));
}

test('a sidebar Bot carries its purpose and edited memory into a new chat while keeping the transcript clean', async ({ page }) => {
  test.setTimeout(60_000);
  const host = await sessionHost();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { workspace, profile } = await setup(page, host);
    await button(rail(page), '新建 Bot').click();
    const form = page.getByRole('dialog', { name: '新建 Bot', exact: true });
    await form.getByLabel('Bot 名称', { exact: true }).fill('小舟');
    await form.getByLabel('职责', { exact: true }).fill('整理发布日志');
    await form.getByLabel('工作区', { exact: true }).selectOption(workspace.id);
    await form.getByLabel('Agent', { exact: true }).selectOption('profile:' + profile.id);
    expect((await (await host.query()).json()).sessions).toHaveLength(0);
    await button(form, '创建').click();
    await expect(home(page)).toBeVisible();
    const homeId = selectedSession(page);
    expect(homeId).toBeTruthy();
    await expect(completedTurn(page, 1)).toContainText('Negotiated answer', { timeout: 15_000 });
    const homeSession = (await (await host.query()).json()).sessions.find((entry: { session: { id: string } }) => entry.session.id === homeId).session;
    expect(homeSession.workspace.directory).not.toBe(workspace.directory);
    expect(homeSession.workspace.managedBy).toBe('bots');

    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('列出上周的更新');
    await input.press('Enter');
    await expect(completedTurn(page, 2)).toContainText('Negotiated answer', { timeout: 15_000 });
    await expect(completedTurn(page, 2)).not.toContainText('整理发布日志');
    await button(home(page), '记忆').click();
    const memory = home(page).getByLabel('长期记忆');
    await memory.fill('按模块分组，保留版本号');
    const saved = page.waitForResponse(response => response.url().endsWith('/api/commands/bots.memory'));
    await button(home(page), '保存记忆').click();
    expect((await saved).ok()).toBe(true);

    await page.reload();
    await button(rail(page), '小舟').click();
    await button(home(page), '记忆').click();
    await expect(memory).toHaveValue('按模块分组，保留版本号');
    await button(page, '新建 Bot 会话').click();
    await expect.poll(() => selectedSession(page)).not.toBe(homeId);
    await expect(completedTurn(page, 1)).toHaveCount(0);
    await input.fill('总结本周的进展');
    await input.press('Enter');
    const answer = page.locator('article[data-state="completed"]').filter({ hasText: '总结本周的进展' });
    await expect(answer).toContainText('Negotiated answer', { timeout: 15_000 });
    await expect(answer).not.toContainText('按模块分组，保留版本号');
    const [intro, ...requests] = await prompts(homeSession.workspace.directory);
    expect(intro).toContain('整理发布日志');
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain('整理发布日志');
    expect(requests[0]).not.toContain('按模块分组，保留版本号');
    expect(requests[1]).toContain('按模块分组，保留版本号');
    expect(requests[1]).toContain('总结本周的进展');

    await button(rail(page), '小舟').click();
    await expect.poll(() => selectedSession(page)).toBe(homeId);
    await expect(completedTurn(page, 2)).toContainText('列出上周的更新');
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await host.close(); }
});

test('automation controls can pause a future schedule, run once on demand, and open the resulting Session', async ({ page }) => {
  test.setTimeout(45_000);
  const host = await sessionHost();
  try {
    const { workspace, profile } = await setup(page, host);
    const bot = await host.command('bots.create', {
      name: '晨报', avatar: 'A1', purpose: '总结仓库更新', workspaceId: workspace.id, profileId: profile.id,
    });
    expect(bot.ok).toBe(true);
    await button(rail(page), '晨报').click();
    await button(home(page), '新建自动化').click();
    await home(page).getByLabel('名称', { exact: true }).fill('变更摘要');
    await home(page).getByLabel('任务内容').fill('整理本周变更清单');
    await home(page).getByLabel('重复方式').selectOption('once');
    await button(home(page), '保存自动化').click();
    await button(home(page), '暂停 变更摘要').click();
    await expect(button(home(page), '启用 变更摘要')).toBeVisible();
    await button(home(page), '立即运行 变更摘要').click();
    const result = home(page).getByRole('button').filter({ hasText: '已完成' });
    await expect(result).toBeVisible({ timeout: 20_000 });
    await result.click();
    await expect(completedTurn(page, 1)).toContainText('Negotiated answer');
    const requests = await prompts(workspace.directory);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain('整理本周变更清单');
  } finally { await page.goto('about:blank').catch(() => {}); await host.close(); }
});

test('a template starts with a paused schedule and survives turning Bots off and on', async ({ page }) => {
  const host = await sessionHost();
  try {
    await setup(page, host);
    await button(rail(page), '新建 Bot 或群组').click();
    await button(rail(page), '浏览模板').click();
    const gallery = page.getByRole('dialog', { name: 'Bot 模板', exact: true });
    await gallery.getByLabel('搜索模板').fill('依赖更新');
    await gallery.getByRole('button', { name: /^依赖更新/ }).click();
    await button(gallery, '使用此模板').click();
    const form = page.getByRole('dialog', { name: '新建 Bot', exact: true });
    await expect(form.getByLabel('Bot 名称')).toHaveValue('依赖更新');
    await expect(form.getByRole('checkbox', { name: /添加自动化/ })).toBeChecked();
    await button(form, '创建').click();
    await expect(home(page).getByRole('button', { name: /依赖更新.*已暂停/ })).toBeVisible();
    const homeId = selectedSession(page);
    const settings = await openSettings(page, 'Bots');
    const enabled = settings.getByRole('switch', { name: '启用 Bots' });
    await enabled.click();
    await expect(enabled).not.toBeChecked();
    await button(settings, '返回工作台').click();
    await expect(rail(page)).toHaveCount(0);
    await openSettings(page, 'Bots');
    await enabled.click();
    await expect(enabled).toBeChecked();
    await button(settings, '返回工作台').click();
    await button(rail(page), '依赖更新').click();
    await expect.poll(() => selectedSession(page)).toBe(homeId);
    await expect(home(page).getByRole('button', { name: /依赖更新.*已暂停/ })).toBeVisible();
    expect((await (await host.query()).json()).sessions).toHaveLength(1);
  } finally { await page.goto('about:blank').catch(() => {}); await host.close(); }
});

async function createGroup(page: Page, host: Awaited<ReturnType<typeof sessionHost>>, agent?: string) {
  const { workspace, profile } = await setup(page, host, agent);
  for (const name of ['观察员', '记录员']) {
    const created = await host.command('bots.create', {
      name, avatar: 'B1', purpose: name + '的工作', workspaceId: workspace.id, profileId: profile.id,
    });
    expect(created.ok).toBe(true);
    await expect(button(rail(page), name)).toBeVisible();
  }
  await button(rail(page), '新建 Bot 或群组').click();
  await button(page, '新建群组').click();
  const form = page.getByRole('dialog', { name: '新建群组' });
  await form.getByLabel('群组名称').fill('进度小组');
  await form.getByLabel('观察员').check();
  await expect(button(form, '创建群组')).toBeDisabled();
  await form.getByLabel('记录员').check();
  await button(form, '创建群组').click();
  return { workspace, room: page.getByRole('dialog', { name: '进度小组' }) };
}

test('group mentions address only the selected Bot, and its reply opens the underlying Session', async ({ page }) => {
  test.setTimeout(45_000);
  const host = await sessionHost();
  try {
    const { workspace, room } = await createGroup(page, host);
    const message = room.getByLabel('群聊消息');
    await message.fill('@不存在 查看进度');
    await expect(room.getByRole('button', { name: /^发送/ })).toBeDisabled();
    await message.fill('@记录员 查看进度');
    await button(room, '发送').click();
    const log = room.getByRole('log', { name: '群聊记录' });
    await expect(log).toContainText('Negotiated answer', { timeout: 20_000 });
    await expect(log).not.toContainText('观察员');
    await log.getByRole('button', { name: /打开会话/ }).click();
    await expect(completedTurn(page, 1)).toContainText('Negotiated answer');
    const requests = await prompts(workspace.directory);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain('记录员的工作');
  } finally { await page.goto('about:blank').catch(() => {}); await host.close(); }
});

test('an open group shows both formatted replies exactly once even when event delivery goes silent', async ({ page }) => {
  test.setTimeout(45_000);
  const host = await sessionHost();
  try {
    let silent = false;
    let suppressed = 0;
    await page.routeWebSocket('**/api/events?*', ws => {
      const server = ws.connectToServer();
      server.onMessage(message => {
        const frame = JSON.parse(String(message));
        // Keep the socket and ACKs alive so a reconnect cannot rescue a stale transcript.
        if (silent && frame.kind === 'events') {
          suppressed += frame.events.length;
          ws.send(JSON.stringify({ ...frame, events: [] }));
        } else ws.send(message);
      });
    });
    await page.addInitScript(() => {
      let text = '';
      Object.defineProperty(navigator, 'clipboard', { value: {
        async writeText(value: string) { text = value; }, async readText() { return text; },
      } });
    });
    const code = 'const entry = "' + 'abcdef'.repeat(60) + '";';
    const reply = [
      '## 检查结果', '', '- **成功**', '', '```js', code, '```', '',
      '<script>void 0</script><span onclick="void 0">报告结束</span>',
    ].join('\n');
    const agent = negotiatedAgent().replace("'Negotiated answer'", JSON.stringify(reply));
    const { workspace, room } = await createGroup(page, host, agent);
    const log = room.getByRole('log', { name: '群聊记录' });
    await expect(log).toContainText('一起处理一个任务');
    await button(room, '全部').click();
    silent = true;
    await room.getByLabel('群聊消息').fill('请各自检查');
    await room.getByRole('button', { name: /^发送/ }).click();
    await expect(log.getByText('请各自检查', { exact: true })).toHaveCount(1);
    await expect(log.getByRole('heading', { name: '检查结果', level: 2 })).toHaveCount(2, { timeout: 20_000 });
    expect(suppressed).toBeGreaterThan(0);
    await expect(log.locator('li strong')).toHaveText(['成功', '成功']);
    await expect(log.locator('pre .hljs-keyword')).toHaveText(['const', 'const']);
    await expect(log.getByText('报告结束', { exact: true })).toHaveCount(2);
    await expect(log.locator('script, [onclick]')).toHaveCount(0);
    const wrap = button(log, '自动换行').first();
    await wrap.click();
    await expect(wrap).toHaveAttribute('aria-pressed', 'true');
    await expect(log.locator('pre').first()).toHaveCSS('white-space', 'pre-wrap');
    await button(log, '复制代码').first().click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(code);
    expect(await log.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
    const requests = await prompts(workspace.directory);
    expect(requests).toHaveLength(2);
    for (const name of ['观察员', '记录员']) {
      expect(requests.filter(text => text.includes(name + '的工作') && text.includes('请各自检查'))).toHaveLength(1);
    }
  } finally { await page.goto('about:blank').catch(() => {}); await host.close(); }
});

test('explicit mention sends only task text to a new Bot chat and leaves the original Session untouched', async ({ page }) => {
  test.setTimeout(45_000);
  const host = await sessionHost();
  try {
    const { workspace, profile } = await setup(page, host);
    const created = await host.command('bots.create', {
      name: '代码审查', purpose: '按严重程度报告', avatar: 'B1', workspaceId: workspace.id, profileId: profile.id,
    });
    expect(created.ok).toBe(true);
    await button(rail(page), '代码审查').click();
    await expect(home(page)).toBeVisible();
    const original = selectedSession(page);
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('@代码');
    await button(page, '提及 代码审查').click();
    await expect(input).toHaveValue('@代码审查 ');
    await input.fill('@代码审查：查看当前改动');
    await button(page, '发给 代码审查').click();
    await expect.poll(() => selectedSession(page)).not.toBe(original);
    await expect(completedTurn(page, 1)).toContainText('查看当前改动', { timeout: 20_000 });
    await expect(completedTurn(page, 1)).not.toContainText('@代码审查');
    const requests = await prompts(workspace.directory);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain('按严重程度报告');
    await button(rail(page), '代码审查').click();
    await expect.poll(() => selectedSession(page)).toBe(original);
    await expect(input).toHaveValue('');
    await expect(completedTurn(page, 1)).toHaveCount(0);
  } finally { await page.goto('about:blank').catch(() => {}); await host.close(); }
});

test('group @ suggestions complete by keyboard and mouse without sending or closing the room', async ({ page }) => {
  test.setTimeout(45_000);
  const host = await sessionHost();
  try {
    const { workspace, room } = await createGroup(page, host);
    const message = room.getByLabel('群聊消息');
    const choices = room.getByRole('listbox', { name: '群成员候选' });
    const options = choices.getByRole('option');
    let posts = 0;
    page.on('request', request => { if (request.url().endsWith('/api/commands/bots.post')) posts++; });
    await message.fill('@');
    await expect(options.filter({ hasText: '观察员' })).toBeVisible();
    await expect(options.filter({ hasText: '记录员' })).toBeVisible();
    await page.keyboard.insertText('观');
    await expect(options).toHaveCount(1);
    await expect(options).toContainText('观察员');
    await message.press('Enter');
    await expect(message).toHaveValue('@观察员 ');
    await expect(choices).toBeHidden();

    await page.keyboard.insertText('@');
    await expect(choices).toBeVisible();
    await message.press('Escape');
    await expect(choices).toBeHidden();
    await expect(room).toBeVisible();
    await expect(message).toHaveValue('@观察员 @');
    await message.press('Backspace');
    await page.keyboard.insertText('@');
    await options.filter({ hasText: '记录员' }).click();
    await expect(message).toHaveValue('@观察员 @记录员 ');
    await expect(message).toBeFocused();
    expect(posts).toBe(0);

    await page.keyboard.insertText('汇报进度');
    await message.press('Enter');
    const log = room.getByRole('log', { name: '群聊记录' });
    await expect(log.getByText('Negotiated answer', { exact: true })).toHaveCount(2, { timeout: 20_000 });
    expect(posts).toBe(1);
    const requests = await prompts(workspace.directory);
    expect(requests).toHaveLength(2);
    for (const name of ['观察员', '记录员']) {
      expect(requests.filter(text => text.includes(name + '的工作') && text.includes('汇报进度'))).toHaveLength(1);
    }
  } finally { await page.goto('about:blank').catch(() => {}); await host.close(); }
});
