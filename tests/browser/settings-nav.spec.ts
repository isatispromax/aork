import { expect, test } from '@playwright/test';
import { sessionHost } from '../fixtures/session-host.js';
import { openSettings } from '../fixtures/settings.js';

test('settings keep distinct section icons through search and icon-only navigation', async ({ page }) => {
  const host = await sessionHost();
  try {
    await page.goto(host.host.accessUrl);
    const settings = await openSettings(page);
    const nav = settings.getByRole('complementary', { name: '设置导航' });
    const items = nav.locator('[data-settings-nav-item]');
    const sessions = nav.getByRole('button', { name: '会话', exact: true });
    const label = sessions.getByText('会话', { exact: true });
    const icon = sessions.locator('[data-settings-icon] svg');
    await expect(label).toBeVisible();
    await expect(icon).toBeVisible();
    const artwork = await icon.innerHTML();
    const appearance = nav.getByRole('button', { name: '外观', exact: true });
    await expect(appearance).toBeVisible();
    await expect(settings.getByRole('radio').locator('svg[aria-hidden="true"]')).toHaveCount(5);

    const search = nav.getByRole('searchbox', { name: '搜索设置' });
    await search.fill('会话');
    await expect(items).toHaveCount(1);
    expect(await icon.innerHTML()).toBe(artwork);

    await page.setViewportSize({ width: 800, height: 720 });
    await expect(search).toBeHidden();
    await expect(appearance).toBeVisible();
    await expect(label).toBeHidden();
    const icons = await items.evaluateAll(buttons => buttons.map(button => {
      const svg = button.querySelector('[data-settings-icon] svg');
      return svg?.checkVisibility() && svg.closest('[aria-hidden="true"]') ? svg.innerHTML : '';
    }));
    expect(icons).not.toContain('');
    expect(new Set(icons).size).toBe(icons.length);
    expect(await icon.innerHTML()).toBe(artwork);
    await sessions.click();
    await expect(sessions).toHaveAttribute('aria-current', 'page');
    await expect(settings.getByRole('region', { name: '自动归档规则' })).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(search).toHaveValue('会话');
    await expect(items).toHaveCount(1);
    await search.clear();
    await expect(appearance).toBeVisible();
  } finally {
    await host.close();
  }
});
