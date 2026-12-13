import { expect, test } from '@playwright/test';
import { sessionHost } from '../fixtures/session-host.js';

test('a malformed invitation is cleared before use and never reaches the claim endpoint', async ({ page }) => {
  const fixture = await sessionHost();
  try {
    let calls = 0;
    page.on('request', request => { if (request.url().endsWith('/api/pairing')) calls++; });
    await page.goto(fixture.host.url + '/#pair=' + 'a'.repeat(43) + '&pair=' + 'b'.repeat(43));
    await expect(page.getByRole('heading', { name: '无法配对' })).toBeVisible();
    await expect(page).toHaveURL(fixture.host.url + '/');
    expect(calls).toBe(0);
    await page.getByRole('button', { name: '返回登录页' }).click();
    await expect(page.getByRole('heading', { name: '需要工作台访问链接' })).toBeVisible();
  } finally { await page.goto('about:blank'); await fixture.close(); }
});

test('a desktop approves, denies and independently revokes mobile access to the same Host', async ({ browser, page }) => {
  const fixture = await sessionHost();
  // Only this disposable test context trusts the fixture's self-signed LAN endpoint.
  // The actual APK verifies its certificate fingerprint before displaying the page.
  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/141 AorkAndroid/1',
  });
  try {
    const { addresses } = await (await fixture.query('auth.devices')).json();
    test.skip(!addresses.length, 'A LAN IPv4 interface is required');
    // Keep even short-lived test invitations off the developer's system clipboard.
    await page.addInitScript(() => {
      let text = '';
      Object.defineProperty(navigator, 'clipboard', { value: {
        async writeText(value: string) { text = value; }, async readText() { return text; },
      } });
    });
    await page.goto(fixture.host.accessUrl);
    await page.getByRole('button', { name: '手机接入', exact: true }).click();
    const modal = page.getByRole('dialog', { name: '手机接入' });
    await modal.getByRole('button', { name: '开启局域网接入' }).click();
    const mobile = await phone.newPage();
    const claims: string[] = [];
    mobile.on('request', request => {
      if (request.url().endsWith('/api/pairing') && request.postDataJSON().action === 'claim') claims.push(request.url());
    });
    async function invitePhone() {
      await modal.getByRole('button', { name: '生成配对码' }).click();
      await expect(modal.getByRole('img', { name: '手机配对二维码' })).toBeVisible();
      await modal.getByRole('button', { name: '复制配对链接' }).click();
      await expect(modal.getByRole('button', { name: '已复制' })).toBeVisible();
      const link = new URL(await page.evaluate(() => navigator.clipboard.readText()));
      expect(link.protocol).toBe('https:');
      const fragment = new URLSearchParams(link.hash.slice(1));
      expect(fragment.get('pair')).toHaveLength(43);
      expect(fragment.get('pin')).toHaveLength(43);
      await mobile.goto(link.href);
      await expect(mobile.getByRole('heading', { name: '请在电脑上确认' })).toBeVisible();
      await expect(mobile).toHaveURL(link.origin + '/');
      const code = await mobile.getByLabel('配对确认码').innerText();
      expect(code).toMatch(/^[0-9]{6}$/);
      await expect(modal.getByLabel('配对确认码')).toHaveText(code);
      await expect(modal.getByRole('img', { name: '手机配对二维码' })).toHaveCount(0);
      expect(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      return link;
    }

    await invitePhone();
    await modal.getByRole('button', { name: '拒绝配对' }).click();
    await expect(mobile.getByRole('heading', { name: '无法配对' })).toBeVisible();
    await mobile.goto('about:blank');
    const link = await invitePhone();
    await modal.getByRole('button', { name: '允许配对' }).click();
    const home = mobile.getByRole('main').getByRole('heading', { name: '新建会话', exact: true });
    await expect(home).toBeVisible();
    expect(claims).toHaveLength(2);
    await expect(modal.getByText('Aork 安卓应用', { exact: false })).toBeVisible();
    await mobile.reload();
    await expect(home).toBeVisible();
    await mobile.getByRole('button', { name: '切换导航' }).tap();
    await expect(mobile.getByRole('button', { name: '退出访问' })).toBeVisible();
    await expect(mobile.getByRole('button', { name: '手机接入', exact: true })).toHaveCount(0);
    const access = await phone.request.get(link.origin + '/api/queries/auth.devices');
    expect((await access.json()).canManage).toBe(false);

    await modal.getByRole('button', { name: '撤销访问' }).click();
    await modal.getByRole('button', { name: '确认撤销' }).click();
    await expect(mobile.getByRole('heading', { name: '需要工作台访问链接' })).toBeVisible({ timeout: 9000 });
    await expect(modal.getByRole('heading', { name: '已配对设备 · 0' })).toBeVisible();
    expect((await fixture.query('auth.devices')).ok).toBe(true);
    await modal.getByRole('button', { name: '关闭局域网接入' }).click();
    await expect(modal.getByRole('button', { name: '开启局域网接入' })).toBeVisible();
  } finally {
    await phone.close();
    await page.goto('about:blank');
    await fixture.close();
  }
});
