import { expect, test, type Page } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { negotiatedAgent } from '../fixtures/negotiated-agent.js';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { completedTurn, expectNoHorizontalOverflow } from '../fixtures/session-ui.js';
import { openSettings } from '../fixtures/settings.js';

const rail = (page: Page) => page.getByRole('region', { name: 'Bots', exact: true });
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true });
const input = (name: string, value: string) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(value) });

test('reviewing an imported Bot is local, merging preserves edits and its launch options reach the Agent', async ({ page }) => {
  test.setTimeout(60_000);
  const host = await sessionHost();
  try {
    await writeFile(join(host.directory, 'controlled-agent.mjs'), negotiatedAgent());
    const { workspace, input: selection } = await sessionEnvironment(host);
    const session = (await (await host.command('sessions.create', selection)).json()).result;
    expect((await host.command('sessions.startRun', { sessionId: session.id })).ok).toBe(true);
    await expect.poll(async () => (await (await host.query()).json()).sessions[0].execution.state, { timeout: 15_000 }).toBe('ready');
    await page.goto(host.host.accessUrl);
    await rail(page).getByRole('button', { name: '新建 Bot 或群组' }).click();
    await rail(page).getByRole('button', { name: '从其他应用导入' }).click();
    const importer = dialog(page, '导入 Bot');
    const files = [
      input('IDENTITY.md', '- **Name:** 晨报员'), input('SOUL.md', '整理晨报'),
      input('MEMORY.md', '每天 9 点\napiKey = omit-me'),
      input('SKILL.md', '---\nname: bulletin\n---\n先写摘要'),
      input('jobs.json', '[{"name":"定期投递","cron":"0 9 * * *","prompt":"汇总昨天的进展"}]'),
    ];
    await importer.getByLabel('Bot 导入文件').setInputFiles(files);
    await importer.getByRole('button', { name: '预览导入计划' }).click();
    await expect(importer.getByLabel('导入记忆')).toHaveValue('每天 9 点');
    await importer.getByRole('button', { name: '填入新建表单' }).click();
    const form = dialog(page, '新建 Bot');
    await expect(form.getByLabel('Bot 名称')).toHaveValue('晨报员');
    await form.getByLabel('模型', { exact: true }).selectOption('research-large');
    await form.getByLabel('权限', { exact: true }).selectOption('write');
    await form.getByLabel('Careful reasoning', { exact: true }).selectOption('true');
    expect((await (await host.query()).json()).sessions).toHaveLength(1);
    await form.getByRole('button', { name: '创建', exact: true }).click();
    const home = page.getByRole('region', { name: 'Bot 主页', exact: true });
    await expect(home.getByRole('button', { name: /定期投递.*已暂停/ })).toBeVisible();
    await expect(completedTurn(page, 1)).toContainText('Negotiated answer', { timeout: 15_000 });
    const message = page.getByRole('textbox', { name: '消息输入', exact: true });
    await message.fill('本周进展');
    await message.press('Enter');
    await expect(completedTurn(page, 2)).toContainText('Negotiated answer', { timeout: 15_000 });
    const sessionId = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('session');
    const botHome = (await (await host.query()).json()).sessions.find((entry: { session: { id: string } }) => entry.session.id === sessionId).session.workspace;
    expect(botHome.directory).not.toBe(workspace.directory);
    const wire = await readFile(join(botHome.directory, 'negotiated-wire'), 'utf8');
    for (const token of ['research-large', '"modeId":"write"', '"value":true', '每天 9 点', '先写摘要', '本周进展'])
      expect(wire).toContain(token);
    expect(wire).not.toContain('omit-me');
    await rail(page).getByRole('button', { name: '编辑 晨报员' }).click();
    const edit = dialog(page, '编辑 Bot');
    await edit.getByRole('button', { name: '从文件更新' }).click();
    await importer.getByLabel('Bot 导入文件').setInputFiles(files);
    await importer.getByRole('button', { name: '预览导入计划' }).click();
    await expect(importer.getByText(/保留 2 项/)).toBeVisible();
    await importer.getByRole('button', { name: '填入编辑表单' }).click();
    await edit.getByRole('button', { name: '导出 Bot' }).click();
    const exportForm = dialog(page, '导出 Bot');
    await expect(exportForm.getByLabel('导出内容预览')).not.toHaveValue(/每天 9 点/);
    await exportForm.getByLabel('包含长期记忆').check();
    await expect(exportForm.getByLabel('导出内容预览')).toHaveValue(/每天 9 点/);
    const download = page.waitForEvent('download');
    await exportForm.getByRole('link', { name: '下载 JSON' }).click();
    expect((await download).suggestedFilename()).toBe('晨报员.aork-bot.json');
    await page.setViewportSize({ width: 375, height: 720 });
    await expect(exportForm).toBeVisible();
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
  } finally { await page.goto('about:blank').catch(() => {}); await host.close(); }
});

test('Bot ordering and the follow-up setting survive a reload', async ({ page }) => {
  const host = await sessionHost();
  try {
    const { workspace, profile } = await sessionEnvironment(host);
    for (const name of ['晨报员', '审查员']) {
      const result = await host.command('bots.create', { name, avatar: 'A1', purpose: '', profileId: profile.id, workspaceId: workspace.id });
      expect(result.ok).toBe(true);
    }
    await page.goto(host.host.accessUrl);
    const settings = await openSettings(page, 'Bots');
    const queue = settings.getByRole('switch', { name: 'Bot 忙碌时排队发送' });
    await queue.click();
    await expect(queue).toBeChecked();
    await settings.getByRole('button', { name: '上移 晨报员' }).click();
    await expect(settings.getByRole('button', { name: '上移 晨报员' })).toBeDisabled();
    await page.reload();
    await openSettings(page, 'Bots');
    await expect(queue).toBeChecked();
    await expect(settings.getByRole('button', { name: '上移 晨报员' })).toBeDisabled();
    await settings.getByRole('button', { name: '返回工作台' }).click();
    await expect(rail(page).getByRole('button', { name: /^(晨报员|审查员)$/ })).toHaveText(['晨报员', '审查员']);
  } finally { await page.goto('about:blank').catch(() => {}); await host.close(); }
});
