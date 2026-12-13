import { expect, test, type Page } from '@playwright/test';
import { sessionHost } from '../fixtures/session-host.js';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 360, height: 740 } });

async function openSection(page: Page, section: string) {
  await page.evaluate(id => { location.hash = new URLSearchParams({ settings: id }).toString(); }, section);
  const content = page.getByRole('region', { name: '设置内容' });
  await expect(content).toBeVisible();
  return content;
}

test('phone settings expose Agent details, plugin controls and the supplier editor without a mouse', async ({ page }) => {
  const host = await sessionHost();
  try {
    // Keep this test independent of the installed CLI catalogue and native CC Switch.
    await page.route('**/api/queries/cc-switch.status', route => route.fulfill({ json: { state: 'unconfigured' } }));
    await page.route('**/api/queries/agents.overview', route => route.fulfill({ json: {
      providers: [{
        id: 'claude', label: 'Claude Code', authentication: ['host-login'], parameters: [],
        version: '1.0.0', detection: { status: 'available', version: '1.0.0' },
      }],
      profiles: [], credentials: [], credentialStorage: { status: 'missing-key', message: '' },
    } }));
    await page.goto(host.host.accessUrl);
    const agents = await openSection(page, 'agent-profiles:agents');
    const available = agents.getByRole('region', { name: '可用 Agent', exact: true });
    await available.getByRole('button', { name: 'Claude Code', exact: true }).tap();
    const close = agents.getByRole('button', { name: '关闭详情' });
    await expect(close).toBeVisible();
    expect(await close.evaluate(button => button.clientHeight)).toBeGreaterThanOrEqual(38);
    await close.tap();

    const plugins = await openSection(page, 'plugin-management:section');
    await plugins.getByRole('button', { name: /^配置 agent-proxy@/ }).tap();
    await expect(plugins.getByLabel('JSON 配置')).toBeEditable();
    await plugins.getByRole('group', { name: '分区' }).getByRole('button', { name: '扩展' }).tap();
    const hide = plugins.getByRole('button', { name: '隐藏 plugin-diagnostics:section', exact: true });
    await hide.tap();
    await expect(hide).toHaveAttribute('aria-pressed', 'true');
    await plugins.getByRole('button', { name: '撤销更改' }).tap();
    await expect(hide).toHaveAttribute('aria-pressed', 'false');

    const proxy = await openSection(page, 'agent-proxy:agent-proxy');
    const navigation = proxy.getByRole('navigation', { name: 'Agent 配置导航' });
    await navigation.getByRole('button', { name: '请求日志', exact: true }).tap();
    await expect(proxy.getByRole('heading', { name: '请求日志', exact: true }).first()).toBeVisible();
    await navigation.getByRole('button', { name: 'Claude Code', exact: true }).tap();
    await proxy.getByRole('group', { name: '连接模式' }).getByRole('button', { name: /^路由/ }).tap();
    await proxy.locator('#agent-proxy-providers').getByRole('button', { name: '添加供应商' }).tap();
    await page.getByRole('button', { name: '自定义配置', exact: true }).tap();
    const editor = page.getByRole('dialog', { name: '添加供应商', exact: true });
    await editor.locator('#provider-name').fill('Mobile draft');
    await page.setViewportSize({ width: 360, height: 380 });
    await expect(editor.locator('#provider-name')).toHaveValue('Mobile draft');
    await expect(editor.locator('footer')).toBeInViewport();
    expect(await editor.evaluate(element => element.clientWidth)).toBe(360);
  } finally { await host.close(); }
});

test('a phone can reach both edges of an embedded CC Switch without changing its sandbox or reloading it', async ({ page }) => {
  const host = await sessionHost();
  try {
    const renderer = `<!doctype html><head><meta name="channel" content="__AORK_CC_SWITCH_CHANNEL__"></head>
      <input aria-label="供应商" style="position:absolute;left:8px;width:120px">
      <button style="position:absolute;right:8px" onclick="this.textContent='已点按'">远端操作</button>`;
    await page.route('**/api/queries/cc-switch.status', route => route.fulfill({ json: { state: 'running' } }));
    await page.route('**/api/resources/cc-switch.renderer*', route => route.fulfill({ contentType: 'application/octet-stream', body: renderer }));
    await page.route('**/api/commands/cc-switch.start', route => route.fulfill({ json: { ok: true } }));
    await page.goto(host.host.accessUrl);
    const settings = await openSection(page, 'cc-switch:cc-switch');
    const frame = settings.locator('iframe[title="CC Switch"]');
    await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
    const field = frame.contentFrame().getByLabel('供应商');
    await field.fill('草稿');
    const pan = settings.getByRole('group', { name: '移动 CC Switch 视窗' });
    const move = async (label: string) => {
      const step = pan.getByRole('button', { name: label });
      for (let i = 0; i < 3; i++) await step.tap();
    };
    await move('向右');
    await expect.poll(() => frame.evaluate(el => el.getBoundingClientRect().right <= innerWidth)).toBe(true);
    await frame.contentFrame().getByRole('button', { name: '远端操作' }).tap();
    await expect(frame.contentFrame().getByText('已点按')).toBeVisible();
    await move('向左');
    await expect(field).toHaveValue('草稿');
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(pan).toBeHidden();
    await expect(field).toHaveValue('草稿');
  } finally { await host.close(); }
});
