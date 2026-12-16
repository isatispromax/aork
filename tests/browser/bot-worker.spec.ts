import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { negotiatedAgent } from '../fixtures/negotiated-agent.js';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { completedTurn, expectNoHorizontalOverflow } from '../fixtures/session-ui.js';

test('a Worker suggestion waits for review, opens its own checkout and links back to the original Bot chat', async ({ page }) => {
  test.setTimeout(60_000);
  const host = await sessionHost();
  try {
    const { workspace, profile } = await sessionEnvironment(host);
    const git = (...args: string[]) => promisify(execFile)('git', args, {
      cwd: workspace.directory, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
    await git('init', '-q');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial', '--allow-empty');
    const suggestion = '```aork-worker\n{"task":"实现断线重试"}\n```';
    const agent = negotiatedAgent().replace("'Negotiated answer'",
      "process.cwd().includes('worker-') ? 'Worker 已验证重试逻辑' : " + JSON.stringify(suggestion));
    await writeFile(join(host.directory, 'controlled-agent.mjs'), agent);
    const response = await host.command('bots.create', {
      name: '开发助手', avatar: 'A1', purpose: '完成开发任务', workspaceId: workspace.id, profileId: profile.id,
    });
    expect(response.ok).toBe(true);
    const { result: bot } = await response.json();
    await page.goto(host.host.accessUrl);
    const home = page.getByRole('region', { name: 'Bot 主页', exact: true });
    const selection = (key: string) => new URLSearchParams(new URL(page.url()).hash.slice(1)).get(key);
    await page.getByRole('region', { name: 'Bots', exact: true }).getByRole('button', { name: '开发助手', exact: true }).click();
    const box = page.getByRole('textbox', { name: '消息输入', exact: true });
    await box.fill('请安排实现断线重试。');
    await box.press('Enter');
    await home.getByRole('button', { name: /检查 Bot 的派发建议/ }).click({ timeout: 15_000 });
    expect((await (await host.query()).json()).sessions).toHaveLength(1);
    const task = home.getByLabel('开发任务');
    await expect(task).toHaveValue('实现断线重试');
    await task.fill('实现断线重试，补充用例');
    await home.getByRole('button', { name: '创建并派发' }).click();
    await expect.poll(() => selection('workspace')).not.toBe(workspace.id);
    await expect(completedTurn(page, 1)).toContainText('Worker 已验证重试逻辑', { timeout: 20_000 });
    await expect(completedTurn(page, 1)).toContainText('实现断线重试，补充用例');
    await home.getByRole('button', { name: '返回原会话', exact: true }).click();
    await expect.poll(() => selection('session')).toBe(bot.homeSessionId);
    await expect(home.getByRole('button', { name: /检查 Bot 的派发建议/ })).toHaveCount(0);
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
  } finally { await page.goto('about:blank').catch(() => {}); await host.close(); }
});
