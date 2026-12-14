import { expect, test } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionHost } from '../fixtures/session-host.js';
import { openSettings } from '../fixtures/settings.js';

const renderer = `<!doctype html><meta charset="utf-8"><h1>原生 CC Switch</h1><p id="provider"></p><script>
const nonce = '__AORK_CC_SWITCH_CHANNEL__';
addEventListener('message', event => {
  if (event.source !== parent || event.data.type !== 'cc-switch.connect' || event.data.nonce !== nonce) return;
  const port = event.ports[0];
  port.onmessage = ({ data }) => {
    if (data.type === 'cc-switch.result' && data.result.ok) document.querySelector('#provider').textContent = data.result.value;
  };
  port.postMessage({ type: 'cc-switch.invoke', id: 1, command: 'get_providers', args: { app: 'claude' } });
}, { once: true });
parent.postMessage({ type: 'cc-switch.ready', nonce }, '*');
</script>`;

test('reading an installed CC Switch config refreshes the standalone view and preserves it on failure', async ({ page }) => {
  const host = await sessionHost(false, async ({ directory, hostArguments }) => {
    const isolatedHome = join(directory, 'test-home');
    const preload = join(directory, 'test-cc-switch-env.cjs');
    await mkdir(isolatedHome);
    await writeFile(preload, `process.env.HOME = ${JSON.stringify(isolatedHome)};\nprocess.env.AORK_CC_SWITCH_DEPENDENCY = ${JSON.stringify(join(directory, 'no-native-dependency'))};\n`);
    hostArguments.push('--require', preload);
  });
  let completeFirstImport: (() => void) | undefined;
  try {
    let available = false;
    let statusReads = 0;
    let providerReads = 0;
    let importRequests = 0;
    let providerName = 'Aork 供应商';
    await page.route('**/api/queries/cc-switch.status', route => {
      statusReads++;
      return route.fulfill({ json: { state: 'running', installedConfigAvailable: available } });
    });
    await page.route('**/api/resources/cc-switch.renderer*', route => route.fulfill({
      contentType: 'application/octet-stream', body: renderer,
    }));
    await page.route('**/api/commands/cc-switch.start', route => route.fulfill({ json: { ok: true } }));
    await page.route('**/api/snapshots/cc-switch.events?*', route => route.fulfill({
      json: { cursor: '0', streamId: 'controlled-cc-switch', snapshot: { cursor: 0, events: [] } },
    }));
    await page.route('**/api/commands/cc-switch.invoke', route => {
      expect(route.request().postDataJSON().payload.command).toBe('get_providers');
      providerReads++;
      return route.fulfill({ json: { ok: true, value: providerName } });
    });
    await page.route('**/api/commands/cc-switch.readInstalledConfig', async route => {
      expect(route.request().postDataJSON().payload).toEqual({});
      importRequests++;
      if (importRequests === 1) {
        await new Promise<void>(resolve => { completeFirstImport = resolve; });
        providerName = '普通安装的供应商';
        available = false;
        await route.fulfill({ json: { read: 3, added: 1, updated: 1, selected: 1, skipped: 1 } });
      } else {
        await route.fulfill({ status: 409, json: { error: { code: 'CC_SWITCH_BUSY', message: '请结束正在进行的操作后重试。' } } });
      }
    });

    await page.goto(host.host.accessUrl);
    const settings = await openSettings(page, 'CC Switch');
    const native = settings.frameLocator('iframe[title="CC Switch"]');
    const read = settings.getByRole('button', { name: '读取普通安装的配置' });
    await expect(native.getByRole('heading', { name: '原生 CC Switch' })).toBeVisible();
    await expect(native.getByText('Aork 供应商')).toBeVisible();
    await expect(read).toHaveCount(0);
    await openSettings(page, 'Aork 连接与代理');
    await expect(settings.getByRole('navigation', { name: 'Agent 配置导航' })).toBeVisible();
    await expect(settings.locator('iframe[title="CC Switch"]')).toHaveCount(0);

    available = true;
    await openSettings(page, 'Agent 选项');
    await expect(settings.locator('iframe[title="CC Switch"]')).toHaveCount(0);
    await openSettings(page, 'CC Switch');
    await expect(settings.getByRole('navigation', { name: 'Agent 选项导航' })).toHaveCount(0);
    await expect(native.getByText('Aork 供应商')).toBeVisible();
    await expect(read).toBeEnabled();
    const statusReadsBeforeImport = statusReads;
    const providerReadsBeforeImport = providerReads;
    await read.click();
    await expect(read).toBeDisabled();
    await expect(native.getByText('Aork 供应商')).toBeVisible();
    await expect.poll(() => importRequests).toBe(1);
    expect(completeFirstImport).toBeDefined();
    completeFirstImport?.();

    await expect(native.getByText('普通安装的供应商')).toBeVisible();
    await expect(settings.getByText('已读取 3 个供应商，新增 1 个，更新 1 个，应用 1 项连接，跳过 1 个。')).toBeVisible();
    expect(providerReads).toBe(providerReadsBeforeImport + 1);
    expect(statusReads).toBe(statusReadsBeforeImport);

    await read.click();
    await expect(settings.getByRole('alert').getByText('读取配置失败。请结束正在进行的操作后重试。')).toBeVisible();
    await expect(read).toBeEnabled();
    await expect(native.getByText('普通安装的供应商')).toBeVisible();
    expect(providerReads).toBe(providerReadsBeforeImport + 1);
  } finally {
    completeFirstImport?.();
    await page.goto('about:blank').catch(() => undefined);
    await host.close();
  }
});
