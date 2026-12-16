import { expect, test } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { negotiatedAgent } from '../fixtures/negotiated-agent.js';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';

test('a phone-sized group keeps topic drafts and sends quoted replies with an attachment to the addressed member', async ({ page }) => {
  test.setTimeout(60_000);
  const host = await sessionHost();
  try {
    const { workspace, profile } = await sessionEnvironment(host);
    await writeFile(join(host.directory, 'controlled-agent.mjs'), negotiatedAgent());
    for (const name of ['代码审查', '测试']) {
      const result = await host.command('bots.create', {
        name, avatar: 'A1', purpose: name + '职责', workspaceId: workspace.id, profileId: profile.id,
      });
      expect(result.ok).toBe(true);
    }
    await page.goto(host.host.accessUrl);
    const rail = page.getByRole('region', { name: 'Bots', exact: true });
    await rail.getByRole('button', { name: '新建 Bot 或群组' }).click();
    await page.getByRole('button', { name: '新建群组' }).click();
    const form = page.getByRole('dialog', { name: '新建群组' });
    await form.getByLabel('群组名称').fill('审查组');
    await form.getByLabel('代码审查', { exact: true }).check();
    await form.getByLabel('测试', { exact: true }).check();
    await form.getByLabel('默认回复').selectOption({ label: '代码审查' });
    await form.getByRole('button', { name: '创建群组' }).click();
    const room = page.getByRole('dialog', { name: '审查组' });
    await expect(room).toBeVisible();
    await page.setViewportSize({ width: 390, height: 800 });
    const text = room.getByLabel('群聊消息');
    await text.fill('主群草稿');
    await room.getByRole('button', { name: '新建话题' }).click();
    await room.getByLabel('话题名称').fill('周五检查');
    await room.getByRole('button', { name: '保存话题' }).click();
    await expect(text).toHaveValue('');
    await room.getByLabel('群聊附件').setInputFiles({ name: 'context.md', mimeType: 'text/markdown', buffer: Buffer.from('Reviewed files') });
    await expect(room.getByRole('button', { name: '移除附件 context.md' })).toBeVisible();
    await text.fill('检查附件');
    await text.press('Enter');
    const log = room.getByRole('log');
    await expect(log.getByText('Negotiated answer')).toBeVisible({ timeout: 20_000 });
    await expect(log.getByText('测试', { exact: true })).toHaveCount(0);
    await log.getByRole('button', { name: '回复 代码审查' }).click();
    await text.fill('继续');
    await text.press('Enter');
    await expect(log.getByText('Negotiated answer')).toHaveCount(2, { timeout: 20_000 });
    await expect(log.getByText('回复 · 检查附件')).toBeVisible();
    await room.getByLabel('搜索群聊').fill('继续');
    await expect(log.getByText('Negotiated answer')).toHaveCount(1);
    expect(await room.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await log.getByRole('button', { name: '记为事项', exact: true }).click();
    await room.getByLabel('事项标题').fill('跟进审查意见');
    await room.getByRole('button', { name: '保存事项' }).click();
    await room.getByRole('button', { name: '事项 · 1' }).click();
    await room.getByLabel('筛选群事项').selectOption('thread');
    await room.getByRole('button', { name: /跟进审查意见/ }).click();
    await room.getByRole('textbox', { name: '评论', exact: true }).fill('周五汇总');
    await room.getByRole('button', { name: '仅评论' }).click();
    await expect(room.getByText('周五汇总', { exact: true })).toBeVisible();
    await room.getByRole('button', { name: '返回群聊' }).click();
    await room.getByLabel('切换话题').selectOption({ label: '主群聊' });
    await expect(text).toHaveValue('主群草稿');
    await expect(log).toContainText('一起处理一个任务');
    const wire = await readFile(join(workspace.directory, 'negotiated-wire'), 'utf8');
    expect(wire).toContain('Reviewed files');
    expect(wire).not.toContain('测试职责');
  } finally { await page.goto('about:blank').catch(() => {}); await host.close(); }
});
