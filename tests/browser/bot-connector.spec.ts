import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { negotiatedAgent } from '../fixtures/negotiated-agent.js';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { expectNoHorizontalOverflow } from '../fixtures/session-ui.js';

test('connector controls configure an allowlist and route an authenticated event without external traffic', async ({ page }) => {
  test.setTimeout(60_000);
  const host = await sessionHost();
  try {
    const { workspace, profile } = await sessionEnvironment(host);
    await writeFile(join(host.directory, 'controlled-agent.mjs'), negotiatedAgent());
    const created = await host.command('bots.create', {
      name: '构建监控', avatar: 'A1', purpose: '', workspaceId: workspace.id, profileId: profile.id,
    });
    expect(created.ok).toBe(true);
    await page.goto(host.host.accessUrl);
    const rail = page.getByRole('region', { name: 'Bots', exact: true });
    const panel = page.getByRole('region', { name: 'Bot 主页', exact: true });
    const click = (name: string) => panel.getByRole('button', { name, exact: true }).click();
    await rail.getByRole('button', { name: '构建监控', exact: true }).click();
    await click('连接');
    await click('添加连接');
    await panel.getByLabel('仓库', { exact: true }).fill('owner/repo');
    await panel.getByLabel('提及名').fill('qa');
    await panel.getByLabel('你的用户 ID').fill('1234');
    await click('添加并保持暂停');
    await expect(panel.getByLabel('向提问处回传最终回复')).not.toBeChecked();
    await panel.getByText('谁可以提问', { exact: false }).click();
    await panel.getByLabel('允许提问的用户 ID').fill('5678');
    await click('添加用户');
    await expect(panel.getByText('5678', { exact: true })).toBeVisible();
    await click('仅保留我');
    await expect(panel.getByText('5678', { exact: true })).toHaveCount(0);
    await click('移除连接');
    await click('确认移除');
    await expect(panel.getByText('0 个连接')).toBeVisible();

    await click('添加连接');
    await panel.getByLabel('服务', { exact: true }).selectOption('webhook');
    await panel.getByLabel('事件源名称').fill('build');
    const result = page.waitForResponse(response => response.url().endsWith('/api/commands/bots.addConnector'));
    await click('添加并保持暂停');
    const { id } = (await (await result).json()).result;
    await panel.getByText('事件自动化', { exact: false }).click();
    await click('添加规则');
    await panel.getByLabel('包含文字').fill('failed');
    await panel.getByLabel('执行任务').fill('分析失败的原因');
    await panel.getByLabel('启用规则').check();
    await click('保存规则');
    await expect(panel.getByText('分析失败的原因')).toBeVisible();
    await click('启用连接');
    await expect(panel.getByRole('button', { name: '暂停连接' })).toBeVisible();
    const response = await host.command('bots.triggerWebhook', { id, eventId: 'build-47', text: 'CI failed on main' });
    expect((await response.json()).result.jobId).toBeTruthy();
    await panel.getByText('最近记录', { exact: false }).click();
    await expect(panel.getByRole('button', { name: /收到调用.*仅在 Aork/ })).toBeVisible();
    await click('暂停连接');
    await expect(panel.getByRole('button', { name: '启用连接' })).toBeVisible();
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
  } finally { await page.goto('about:blank').catch(() => {}); await host.close(); }
});
