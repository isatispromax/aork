import { expect, test } from '@playwright/test';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { expectNoHorizontalOverflow } from '../fixtures/session-ui.js';

test('a Bot can preview zoned schedules, target a group, review suggestions and undo a memory cleanup', async ({ page }) => {
  test.setTimeout(60_000);
  const host = await sessionHost();
  try {
    const { workspace, profile } = await sessionEnvironment(host);
    const add = async (name: string) => {
      const response = await host.command('bots.create', {
        avatar: 'E1', name, purpose: '', workspaceId: workspace.id, profileId: profile.id, memory: '项目规范\n项目规范',
      });
      return (await response.json()).result.id;
    };
    const id = await add('设计评审');
    const other = await add('文档');
    const group = await host.command('bots.saveGroup', { name: '站会', memberIds: [id, other] });
    const groupId = (await group.json()).result.id;
    const item = await host.command('bots.createItem', { botId: id, title: '准备发布', status: 'waiting', note: '等 CI' });
    expect(item.ok).toBe(true);
    await page.goto(host.host.accessUrl);
    const rail = page.getByRole('region', { name: 'Bots', exact: true });
    const panel = page.getByRole('region', { name: 'Bot 主页', exact: true });
    const click = (name: string) => panel.getByRole('button', { name, exact: true }).click();
    await rail.getByRole('button', { name: '设计评审', exact: true }).click();
    await click('立即查看建议');
    await expect(panel.getByRole('button', { name: '让 Bot 跟进' })).toBeVisible();
    await click('忽略');
    await expect(panel.getByRole('button', { name: '让 Bot 跟进' })).toHaveCount(0);

    await click('记忆');
    await panel.getByLabel('检查频率').selectOption('mornings');
    await panel.getByLabel('整理频率').selectOption('week');
    await panel.getByLabel('整理时间').fill('04:30');
    await click('保存检查与整理设置');
    await click('立即整理');
    const memory = panel.getByLabel('长期记忆', { exact: true });
    await expect(memory).toHaveValue('项目规范');
    await click('撤销整理');
    await expect(memory).toHaveValue('项目规范\n项目规范');

    await click('自动化');
    await click('新建自动化');
    await panel.getByLabel('名称', { exact: true }).fill('站会总结');
    await panel.getByLabel('任务内容').fill('汇总进度');
    await panel.getByLabel('重复方式').selectOption('rrule');
    const expression = panel.getByLabel('RRULE 表达式');
    await expression.fill('FREQ=DAILY;COUNT=1');
    await click('保存自动化');
    await expect(panel.getByRole('alert')).toContainText('RRULE');
    await expression.fill('FREQ=WEEKLY;BYDAY=MO,TU;BYHOUR=10');
    await panel.getByLabel('时区', { exact: true }).fill('Asia/Shanghai');
    await expect(panel.getByText('预计下次', { exact: false })).toBeVisible();
    await panel.getByLabel('结果发送到').selectOption(groupId);
    await panel.getByLabel('启用自动化').uncheck();
    await click('保存自动化');
    await expect(panel.getByText('群组 · 站会', { exact: true })).toBeVisible();
    await click('编辑 站会总结');
    await expect(expression).toHaveValue('FREQ=WEEKLY;BYDAY=MO,TU;BYHOUR=10');
    await expect(panel.getByLabel('结果发送到')).toHaveValue(groupId);
    await expect(panel.getByLabel('时区', { exact: true })).toHaveValue('Asia/Shanghai');
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
    await page.reload();
    await rail.getByRole('button', { name: '设计评审', exact: true }).click();
    await click('记忆');
    await expect(panel.getByLabel('检查频率')).toHaveValue('mornings');
    await expect(panel.getByLabel('整理频率')).toHaveValue('week');
    await expect(panel.getByLabel('整理时间')).toHaveValue('04:30');
  } finally { await page.goto('about:blank').catch(() => {}); await host.close(); }
});
