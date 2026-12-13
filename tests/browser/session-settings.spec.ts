import { expect, test } from '@playwright/test';
import { openMenu } from '../fixtures/menu.js';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { openSettings } from '../fixtures/settings.js';

const settings = (page: import('@playwright/test').Page) => page.getByRole('dialog', { name: '设置', exact: true });
const address = (page: import('@playwright/test').Page, key: string) => new URLSearchParams(new URL(page.url()).hash.slice(1)).get(key);

test('the top menu leads to the archived Sessions in 设置 → 会话, where a title opens its Session', async ({ page }) => {
  const f = await sessionHost();
  try {
    const { input } = await sessionEnvironment(f);
    for (const name of ['Still open', 'Done long ago']) expect((await f.command('sessions.create', { ...input, name })).status).toBe(200);
    const sessions = (await (await f.query()).json()).sessions.map((entry: { session: { id: string; name?: string } }) => entry.session);
    expect((await f.command('sessions.archive', { id: sessions[1]!.id })).status).toBe(200);
    await page.goto(f.host.accessUrl);
    // The entry is there with no Session selected, and it asks for the section by its public address key.
    const menu = await openMenu(page);
    await menu.getByRole('menuitem', { name: '已归档会话…', exact: true }).click();
    const layer = settings(page);
    await expect(layer).toBeVisible();
    await expect(menu).toBeHidden();
    await expect(layer.getByRole('region', { name: '设置内容' }).locator('header strong').first()).toHaveText('会话');
    expect(address(page, 'settings')).toBe('sessions:settings');
    const shelf = layer.getByRole('list', { name: '已归档会话' });
    await expect(layer.getByRole('heading', { name: /已归档会话/ })).toHaveText('已归档会话 1');
    await expect(shelf.getByRole('button', { name: 'Done long ago', exact: true })).toBeVisible();
    await expect(shelf.getByRole('button', { name: 'Still open', exact: true })).toHaveCount(0);
    // A title opens that Session's read-only view: the settings layer closes for it and leaves no key behind.
    await shelf.getByRole('button', { name: 'Done long ago', exact: true }).click();
    await expect(layer).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Done long ago', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '恢复会话', exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: '会话输入', exact: true })).toHaveCount(0);
    expect(address(page, 'session')).toBe(sessions[1]!.id);
    expect(address(page, 'settings')).toBeNull();
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Done long ago', exact: true })).toBeVisible();
    await expect(layer).toHaveCount(0);
    const remove = page.getByRole('button', { name: '删除会话…', exact: true });
    await remove.click();
    const confirmation = page.getByRole('dialog', { name: '删除会话', exact: true });
    await expect(confirmation).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(confirmation).toBeHidden();
    await expect(page.getByRole('button', { name: '恢复会话', exact: true })).toBeVisible();
    await expect(remove).toBeFocused();
  } finally {
    await page.goto('about:blank').catch(() => {});
    await f.close();
  }
});

test('deleting an archived Session requires confirmation and clears the selected Session', async ({ page }) => {
  const f = await sessionHost();
  try {
    const { input } = await sessionEnvironment(f);
    const targetTitle = 'Discarded notes';
    const remainingTitle = 'Kept notes';
    async function createArchivedSession(name: string): Promise<string> {
      const created = await f.command('sessions.create', { ...input, name });
      expect(created.status).toBe(200);
      const { result: { id } } = await created.json();
      expect((await f.command('sessions.archive', { id })).status).toBe(200);
      return id;
    }
    const targetId = await createArchivedSession(targetTitle);
    await createArchivedSession(remainingTitle);

    await page.goto(f.host.accessUrl);
    const layer = await openSettings(page, '会话');
    const shelf = layer.getByRole('list', { name: '已归档会话' });
    const target = shelf.getByRole('button', { name: targetTitle, exact: true });
    const remaining = shelf.getByRole('button', { name: remainingTitle, exact: true });
    await target.click();
    await expect(page.getByRole('heading', { name: targetTitle, exact: true })).toBeVisible();
    expect(address(page, 'session')).toBe(targetId);
    await openSettings(page, '会话');

    const remove = shelf.getByRole('button', { name: `删除会话 ${targetTitle}`, exact: true });
    const confirmation = page.getByRole('dialog', { name: '删除会话', exact: true });
    const cancel = confirmation.getByRole('button', { name: '取消', exact: true });
    await remove.click();
    await expect(confirmation).toBeVisible();
    await expect(cancel).toBeFocused();
    await cancel.click();
    await expect(confirmation).toBeHidden();
    await expect(target).toBeVisible();
    expect(address(page, 'session')).toBe(targetId);

    await remove.click();
    await confirmation.getByRole('button', { name: '永久删除', exact: true }).click();
    await expect(confirmation).toBeHidden();
    await expect(layer).toBeVisible();
    await expect(target).toHaveCount(0);
    await expect(remaining).toBeVisible();
    await expect.poll(() => address(page, 'session')).toBeNull();

    await page.reload();
    await openSettings(page, '会话');
    await expect(remaining).toBeVisible();
    await expect(target).toHaveCount(0);
    const deletedDetail = await page.request.get(`${f.host.url}/api/resources/sessions.detail?id=${targetId}`);
    expect(deletedDetail.status()).toBe(404);
  } finally {
    await page.goto('about:blank').catch(() => {});
    await f.close();
  }
});

test('the automatic archival rule is chosen in the settings and kept across a reload', async ({ page }) => {
  const f = await sessionHost();
  try {
    await page.goto(f.host.accessUrl);
    let layer = await openSettings(page, '会话');
    const rule = () => layer.getByRole('combobox', { name: '自动归档', exact: true });
    const read = async () => await (await f.query('sessions.archivePolicy')).json();
    await expect(rule()).toHaveValue('7');
    await expect(layer.getByText('距最后一次活动满 7 天后归档；发送消息、收到回复或重命名都算活动。置顶的会话、运行尚未结束的会话，以及还有排队输入的会话不会归档。', { exact: true })).toBeVisible();
    await expect(layer.getByText('上次自动归档：尚未归档过会话', { exact: true })).toBeVisible();

    // A preset saves as it is chosen.
    await rule().selectOption('14');
    await expect(layer.getByRole('status').filter({ hasText: '已保存' })).toBeVisible();
    expect(await read()).toEqual({ inactiveDays: 14, lastAutoArchiveAt: null });
    // 自定义 saves a count of its own, and nothing that is not one.
    await rule().selectOption('custom');
    const days = layer.getByRole('spinbutton', { name: '自定义天数', exact: true });
    await expect(days).toHaveValue('');
    const save = layer.getByRole('button', { name: '保存', exact: true });
    await expect(save).toBeDisabled();
    await days.fill('45');
    await page.screenshot({ path: '/tmp/aork-auto-archive-rule-custom.png' });
    await save.click();
    await expect(layer.getByRole('status').filter({ hasText: '已保存' })).toBeVisible();
    expect(await read()).toEqual({ inactiveDays: 45, lastAutoArchiveAt: null });
    await page.reload();
    layer = await openSettings(page, '会话');
    await expect(rule()).toHaveValue('custom');
    await expect(layer.getByRole('spinbutton', { name: '自定义天数', exact: true })).toHaveValue('45');

    await rule().selectOption('0');
    expect(await read()).toEqual({ inactiveDays: 0, lastAutoArchiveAt: null });
    await expect(layer.getByText('不会自动归档会话。', { exact: true })).toBeVisible();
    await expect(layer.getByText(/上次自动归档/)).toHaveCount(0);
    await page.reload();
    layer = await openSettings(page, '会话');
    await expect(rule()).toHaveValue('0');
  } finally {
    await page.goto('about:blank').catch(() => {});
    await f.close();
  }
});

test('with more than eight archived Sessions the list filters by name, and a title opens its Session from the rail-opened layer', async ({ page }) => {
  const f = await sessionHost();
  try {
    const { input } = await sessionEnvironment(f);
    for (let index = 1; index <= 9; index += 1) {
      const created = await f.command('sessions.create', { ...input, name: index === 9 ? 'Ninth report' : `Report ${index}` });
      expect(created.status).toBe(200);
      expect((await f.command('sessions.archive', { id: (await created.json()).result.id })).status).toBe(200);
    }
    await page.goto(f.host.accessUrl);
    const layer = await openSettings(page, '会话');
    const shelf = layer.getByRole('list', { name: '已归档会话' });
    await expect(layer.getByRole('heading', { name: /已归档会话/ })).toHaveText('已归档会话 9');
    await expect(shelf.getByRole('listitem')).toHaveCount(9);
    const filter = layer.getByRole('searchbox', { name: '筛选已归档会话', exact: true });
    await filter.fill('ninth');
    await expect(shelf.getByRole('listitem')).toHaveCount(1);
    await expect(shelf.getByRole('button', { name: 'Ninth report', exact: true })).toBeVisible();
    await filter.fill('no such report');
    await expect(layer.getByText('没有匹配的已归档会话。', { exact: true })).toBeVisible();
    await filter.fill('');
    await expect(shelf.getByRole('listitem')).toHaveCount(9);
    await page.screenshot({ path: '/tmp/aork-auto-archive-settings.png', fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: '/tmp/aork-auto-archive-settings-mobile.png', fullPage: true });
    await page.setViewportSize({ width: 1280, height: 900 });
    // Opened from the rail there is no address key to clear: choosing a Session just closes the layer.
    expect(address(page, 'settings')).toBeNull();
    await shelf.getByRole('button', { name: 'Ninth report', exact: true }).click();
    await expect(layer).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Ninth report', exact: true })).toBeVisible();
  } finally {
    await page.goto('about:blank').catch(() => {});
    await f.close();
  }
});
