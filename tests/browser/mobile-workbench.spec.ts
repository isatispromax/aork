import { expect, test, type Page } from '@playwright/test';
import { sessionHost } from '../fixtures/session-host.js';
import { openWorkbench } from '../fixtures/workbench-host.js';

test.use({ viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true });

const back = (page: Page) => page.evaluate(() => !window.dispatchEvent(new Event('aork:back', { cancelable: true })));
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function showSession(page: Page, host: Awaited<ReturnType<typeof sessionHost>>) {
  const { env, session } = await openWorkbench(host, 'Mobile');
  await page.goto(host.host.accessUrl);
  await page.evaluate(({ workspace, session }) => {
    location.hash = new URLSearchParams({ workspace, session }).toString();
  }, { workspace: env.workspace.id, session: session.id });
  await expect(page.getByLabel('消息输入', { exact: true })).toBeVisible();
}

test('phone settings search, nested menus and Back leave the conversation and draft in place', async ({ page }) => {
  const host = await sessionHost();
  try {
    await showSession(page, host);
    const draft = page.getByLabel('消息输入', { exact: true });
    await draft.fill('未发送');
    await button(page, '切换导航').tap();
    const sidebar = page.getByRole('dialog', { name: '工作台侧栏' });
    await sidebar.getByRole('button', { name: '设置', exact: true }).tap();
    const settings = page.getByRole('dialog', { name: '设置', exact: true });
    const search = settings.getByRole('searchbox', { name: '搜索设置' });
    await expect(search).toBeVisible();
    await button(page, '排序方式').tap();
    const sort = settings.getByRole('menu', { name: '排序方式' });
    await expect(sort).toBeVisible();
    expect((await sort.boundingBox())!.x + (await sort.boundingBox())!.width).toBeLessThanOrEqual(360);
    expect(await back(page)).toBe(true);
    await expect(sort).toBeHidden();
    await settings.getByRole('button', { name: '外观', exact: true }).tap();
    await settings.getByRole('radio', { name: '收起', exact: true }).tap();
    await expect.poll(async () => (await (await host.query('workbench.preferences')).json()).sidebarOpen).toBe(false);
    await button(page, '返回设置列表').tap();
    await search.fill('会话');
    await settings.getByRole('button', { name: '会话', exact: true }).tap();
    await expect(settings.getByRole('region', { name: '自动归档规则' })).toBeVisible();
    await expect(search).toBeHidden();
    expect(await back(page)).toBe(true);
    await expect(search).toHaveValue('会话');
    expect(await back(page)).toBe(true);
    await expect(settings).toBeHidden();
    await expect(sidebar).toBeVisible();
    expect(await back(page)).toBe(true);
    await expect(sidebar).toBeHidden();
    await expect(draft).toHaveValue('未发送');
    expect(await back(page)).toBe(false);
  } finally { await host.close(); }
});

test('phone tools fill the viewport and tabs move, split and float without drag', async ({ page }) => {
  const host = await sessionHost();
  try {
    await showSession(page, host);
    await button(page, '切换右侧栏').tap();
    const tools = page.getByRole('dialog', { name: '右侧栏' });
    const actions = tools.getByRole('button', { name: '标签页操作' });
    const entries = tools.getByRole('group', { name: '打开面板' });
    await entries.getByRole('button', { name: /文件/ }).tap();
    expect((await tools.boundingBox())!.width).toBe(360);
    await button(page, '新建标签页').tap();
    await entries.getByRole('button', { name: /浏览器/ }).tap();
    const address = tools.getByLabel('输入 HTTP(S) 地址');
    await address.fill('https://example.test');
    await page.setViewportSize({ width: 360, height: 360 });
    await expect(address).toBeInViewport();
    await page.setViewportSize({ width: 360, height: 780 });
    await actions.tap();
    await tools.getByRole('menuitem', { name: '左移标签页' }).tap();
    await expect(tools.getByRole('tab').first()).toContainText('浏览器');
    await actions.tap();
    expect(await back(page)).toBe(true);
    await expect(tools.getByRole('menu')).toBeHidden();
    await button(page, '分屏').tap();
    const panes = tools.locator('[data-dock-pane]');
    await expect(panes).toHaveCount(2);
    expect((await panes.last().boundingBox())!.y).toBeGreaterThan((await panes.first().boundingBox())!.y);
    await actions.last().tap();
    await tools.getByRole('menuitem', { name: '移到另一分屏' }).tap();
    await expect(panes).toHaveCount(1);
    await actions.tap();
    await tools.getByRole('menuitem', { name: '浮动显示' }).tap();
    await button(page, '收回到停靠栏').tap();
    await expect(tools.locator('[data-dock-float]')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await back(page)).toBe(true);
    await expect(tools).toBeHidden();
  } finally { await host.close(); }
});

test('terminal sends touch control sequences once and pauses after an unacknowledged write', async ({ page }) => {
  test.skip(process.platform !== 'darwin', 'The Host terminal launcher requires macOS.');
  const host = await sessionHost();
  try {
    await showSession(page, host);
    await button(page, '切换右侧栏').tap();
    await page.getByRole('group', { name: '打开面板' }).getByRole('button', { name: /终端/ }).tap();
    const keys = page.getByRole('group', { name: '终端快捷键' });
    await expect(keys).toBeVisible({ timeout: 15000 });
    const writes: string[] = [];
    let drop = false;
    await page.route('**/api/commands/terminal.write', async route => {
      writes.push(Buffer.from(route.request().postDataJSON().payload.data, 'base64').toString());
      if (drop) await route.abort();
      else await route.fulfill({ json: { written: true } });
    });
    const press = (name: string) => keys.getByRole('button', { name, exact: true }).tap();
    await press('Ctrl');
    await page.keyboard.type('c');
    await press('Tab');
    await press('Esc');
    await press('↑');
    await expect.poll(() => writes.join('')).toEqual('\x03\t\x1b\x1b[A');
    drop = true;
    await press('Ctrl+C');
    await expect(page.getByRole('alert').filter({ hasText: '已暂停输入' })).toBeVisible();
    const count = writes.length;
    drop = false;
    await button(page, '继续输入').tap();
    await press('Tab');
    await expect.poll(() => writes.slice(count)).toEqual(['\t']);
  } finally { await host.close(); }
});
