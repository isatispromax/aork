import { expect, test } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { negotiatedAgent } from '../fixtures/negotiated-agent.js';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { expectNoHorizontalOverflow } from '../fixtures/session-ui.js';

test('a Bot item can collect a decision, notify the Agent with a file and be found again when closed', async ({ page }) => {
  test.setTimeout(60_000);
  const host = await sessionHost();
  try {
    const { workspace, profile } = await sessionEnvironment(host);
    await writeFile(join(host.directory, 'controlled-agent.mjs'), negotiatedAgent());
    const created = await host.command('bots.create', {
      name: '发布助手', avatar: 'A1', purpose: '核对发布计划', workspaceId: workspace.id, profileId: profile.id,
    });
    expect(created.ok).toBe(true);
    await page.goto(host.host.accessUrl);
    await page.getByRole('region', { name: 'Bots', exact: true }).getByRole('button', { name: '发布助手', exact: true }).click();
    const panel = page.getByRole('region', { name: 'Bot 主页', exact: true });
    const button = (name: string) => panel.getByRole('button', { name, exact: true });
    await button('事项').click();
    await button('新建事项').click();
    await panel.getByRole('textbox', { name: '事项标题' }).fill('选择发布渠道');
    await panel.getByRole('textbox', { name: '相关链接和文件' }).fill('org/repo#654');
    await panel.getByRole('combobox', { name: '事项状态' }).selectOption('needs_you');
    await button('＋ 添加问题').click();
    await panel.getByRole('textbox', { name: '问题 1' }).fill('发布到哪里？');
    await panel.getByRole('textbox', { name: '快捷回复' }).fill('正式环境\n预发布环境');
    await panel.getByRole('combobox', { name: '推荐选项' }).selectOption('1');
    await button('创建事项').click();
    await expect(panel.getByRole('link', { name: /repo/ })).toHaveAttribute('href', 'https://github.com/org/repo/pull/654');
    await panel.getByRole('radio', { name: /预发布环境/ }).check();
    await button('回答并继续执行').click();
    const detail = panel.getByRole('article', { name: '事项详情' });
    await expect(detail).toContainText('Negotiated answer', { timeout: 15_000 });
    await panel.getByRole('textbox', { name: '评论' }).fill('请核对变更日志。');
    await panel.getByLabel('添加评论附件').setInputFiles({
      name: 'log.txt', mimeType: 'text/plain', buffer: Buffer.from('release-v2.5'),
    });
    await button('评论并通知').click();
    await expect(detail.getByText('Negotiated answer', { exact: true })).toHaveCount(2, { timeout: 15_000 });
    const wire = await readFile(join(workspace.directory, 'negotiated-wire'), 'utf8');
    expect(wire).toContain('预发布环境');
    expect(wire).toContain('release-v2.5');
    await button('完成事项').click();
    await expect(button('重新开启')).toBeVisible();
    await button('‹ 事项').click();
    await panel.getByRole('combobox', { name: '筛选事项' }).selectOption('closed');
    await panel.getByRole('searchbox', { name: '搜索事项' }).fill('变更日志');
    await expect(panel.getByRole('button', { name: /选择发布渠道.*已完成/ })).toBeVisible();
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
  } finally { await page.goto('about:blank').catch(() => {}); await host.close(); }
});
