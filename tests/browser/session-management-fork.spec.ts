import { expect, test } from '@playwright/test';
import { openMenu } from '../fixtures/menu.js';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { openSettings } from '../fixtures/settings.js';
import { openWorkbench } from '../fixtures/workbench-host.js';

test('a response starts an independent fork through the selected turn', async ({ page }) => {
  const f = await sessionHost();
  try {
    const { session, turn } = await openWorkbench(f, 'First topic', 'Research thread');
    const later = await f.command('sessions.sendText', { sessionId: session.id, text: 'Source-only topic' });
    expect(later.status).toBe(200);

    await page.goto(f.host.accessUrl);
    await page.evaluate(({ workspaceId, id }) => {
      location.hash = new URLSearchParams({ workspace: workspaceId, session: id }).toString();
    }, session);
    await expect(page.getByText('Completed ordinary question: Source-only topic?', { exact: true })).toBeVisible();
    const first = page.locator(`[data-turn-id="${turn.id}"]`);
    const fork = first.getByRole('button', { name: '从此回复分叉' });
    await first.hover();
    await fork.click();

    await expect(page.getByRole('heading', { name: /Research thread/ })).toBeVisible();
    const transcript = page.getByRole('region', { name: '会话详情', exact: true });
    await expect(transcript.getByText('分叉自', { exact: true })).toBeVisible();
    await expect(transcript.getByText('Completed ordinary question: First topic?', { exact: true })).toBeVisible();
    await expect(transcript.getByText('Source-only topic', { exact: true })).toHaveCount(0);
    await expect(transcript.getByText('已读位置尚未同步', { exact: true })).toHaveCount(0);
    const selected = new URL(page.url()).hash;
    expect(new URLSearchParams(selected.slice(1)).get('session')).not.toBe(session.id);
    await page.reload();
    await expect(transcript.getByText('Completed ordinary question: First topic?', { exact: true })).toBeVisible();
    await transcript.getByRole('button', { name: 'Research thread', exact: true }).click();
    await expect(transcript.getByText('Completed ordinary question: Source-only topic?', { exact: true })).toBeVisible();
    expect(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('session')).toBe(session.id);
  } finally {
    await page.goto('about:blank').catch(() => {});
    await f.close();
  }
});

test('an archived session stays readable and can be restored from the settings', async ({ page }) => {
  const f = await sessionHost();
  try {
    const { input } = await sessionEnvironment(f);
    const created = await f.command('sessions.create', { ...input, name: 'Move to archive' });
    expect(created.status).toBe(200);
    await page.goto(f.host.accessUrl);
    const row = page.getByRole('treeitem', { name: 'Move to archive', exact: true });
    await row.click();
    await (await openMenu(page)).getByRole('button', { name: '归档会话', exact: true }).click();
    await expect(row).toHaveCount(0);
    await expect(page.getByText('此会话已归档', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: '会话输入', exact: true })).toHaveCount(0);
    // The Workspace browser no longer lists archived Sessions: 设置 → 会话 does.
    const layer = await openSettings(page, '会话');
    const shelf = layer.getByRole('list', { name: '已归档会话' });
    await expect(shelf.getByRole('button', { name: 'Move to archive', exact: true })).toBeVisible();
    await shelf.getByRole('button', { name: '恢复会话 Move to archive', exact: true }).click();
    await expect(layer.getByText('没有已归档的会话。', { exact: true })).toBeVisible();
    await layer.getByRole('button', { name: '返回工作台', exact: true }).click();
    await expect(row).toBeVisible();
    await expect(page.getByRole('region', { name: '会话输入', exact: true })).toBeVisible();
  } finally {
    await page.goto('about:blank').catch(() => {});
    await f.close();
  }
});

test('marking a session unread reopens its latest saved reply', async ({ page }) => {
  const f = await sessionHost();
  try {
    const { session, turn } = await openWorkbench(f, 'Set aside', 'Unread thread');
    await expect.poll(async () => (await (await f.query('workbench.unread')).json()).count).toBe(1);
    expect((await f.command('workbench.markRead', { sessionId: session.id, activityIds: [turn.id] })).status).toBe(200);

    await page.goto(f.host.accessUrl);
    await page.getByRole('treeitem', { name: 'Unread thread', exact: true }).click({ button: 'right' });
    await page.getByRole('menu', { name: '会话操作' }).getByRole('menuitem', { name: '标记为未读' }).click();
    await expect(page.getByRole('button', { name: '通知中心 · 1', exact: true })).toBeVisible();
    await page.getByRole('treeitem', { name: 'Unread thread', exact: true }).click();
    await expect(page.getByText('Completed ordinary question: Set aside?', { exact: true })).toBeVisible();
    await expect.poll(async () => (await (await f.query('workbench.unread')).json()).count).toBe(0);
  } finally {
    await page.goto('about:blank').catch(() => {});
    await f.close();
  }
});
