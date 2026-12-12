import { expect, test } from '@playwright/test';
import { sessionHost } from '../fixtures/session-host.js';

test('an open development page reloads when its Host serves a new generation', async ({ page, request }) => {
  const normal = await request.get('/');
  expect(await normal.text()).not.toContain('aork-dev-epoch');

  const host = await sessionHost(false, async ({ serverArguments }) => { serverArguments.push('--dev-reload'); });
  try {
    await page.goto(host.host.accessUrl);
    await expect(page.getByRole('main').getByRole('heading', { name: '新建会话' })).toBeVisible();
    const epoch = page.locator('meta[name="aork-dev-epoch"]');
    await expect(epoch).toHaveAttribute('content', host.bootstrap.hostEpoch);
    const before = host.bootstrap.hostEpoch;

    await host.restart();
    expect(host.bootstrap.hostEpoch).not.toBe(before);
    await expect(epoch).toHaveAttribute('content', host.bootstrap.hostEpoch);
    await expect(page.getByRole('main').getByRole('heading', { name: '新建会话' })).toBeVisible();
  } finally { await host.close(); }
});
