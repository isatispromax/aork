import { expect, test } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentApplication, AgentAppInstallation } from '@aork/contracts/agent-apps';
import { sessionHost } from '../fixtures/session-host.js';
import { openSettings } from '../fixtures/settings.js';

const activePath = '/opt/aork/gemini/bin/gemini';
const externalPath = '/usr/local/bin/gemini';
const installationId = 'a'.repeat(64);
const externalId = 'b'.repeat(64);
const verifiedId = 'c'.repeat(64);

function application(id: string, label: string, installations: AgentAppInstallation[]): AgentApplication {
  const active = installations.find(item => item.active);
  return {
    id, label, installations, program: id, description: label, packageName: `test-${id}`,
    ...(active?.version ? { installedVersion: active.version } : {}),
    canInstall: installations.length === 0, canUpgrade: false,
    canUninstall: installations.some(item => item.canUninstall),
    manualCommands: { install: `npm install -g test-${id}`, uninstall: `npm uninstall -g test-${id}` },
  };
}

test('Agent applications checks updates, applies confirmed versions, and uninstalls only a verified choice', async ({ page }) => {
  const installed = application('gemini', 'Gemini CLI', [
    { id: installationId, source: 'managed', path: activePath, version: '1.2.0', active: true, canUpgrade: false, canUninstall: true },
    { id: externalId, source: 'external', path: externalPath, version: '1.0.0', active: false, canUpgrade: false, canUninstall: false },
  ]);
  const missing = application('codex', 'Codex ACP', []);
  const host = await sessionHost(false, async ({ distributionDir, profile }) => {
    profile.plugins.find(plugin => plugin.id === 'agent-applications')!.enabled = true;
    profile.plugins.find(plugin => plugin.id === 'cc-switch')!.enabled = false;
    profile.plugins.push({ id: 'test-applications-source', version: '0.1.0', enabled: true });
    const directory = join(distributionDir, 'plugins', 'test-applications-source', '0.1.0');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'aork.plugin.json'), JSON.stringify({
      manifestVersion: 1, id: 'test-applications-source', version: '0.1.0', sdkRange: '^0.1.0', server: 'server.js',
      provides: ['aork.agent.apps@1'], ui: { providers: [] },
    }));
    await writeFile(join(directory, 'server.js'), `
      import assert from 'node:assert/strict';
      export function activate(context) {
        const apps = ${JSON.stringify([installed, missing])};
        const get = id => apps.find(app => app.id === id);
        const plan = ({ id, action, installationId }) => {
          const app = get(id);
          if (action === 'uninstall') {
            assert.equal(installationId, ${JSON.stringify(installationId)});
            return { id, action, installationId: ${JSON.stringify(verifiedId)}, label: app.label,
              path: ${JSON.stringify(activePath)}, command: 'npm uninstall --global --prefix /opt/aork/gemini test-gemini' };
          }
          const targetVersion = action === 'upgrade' ? '1.3.0' : '2.0.0';
          return { id, action, ...(action === 'upgrade' ? { installationId: ${JSON.stringify(installationId)} } : {}),
            label: app.label, currentVersion: app.installedVersion,
            path: action === 'upgrade' ? ${JSON.stringify(activePath)} : '/opt/aork/codex/bin/codex',
            targetVersion, command: 'npm install test-' + id + '@' + targetVersion };
        };
        context.provide('aork.agent.apps@1', {
          list(options) {
            if (options?.refresh) {
              const app = get('gemini');
              app.latestVersion = '1.3.0';
              app.canUpgrade = app.installedVersion !== '1.3.0' && app.installations[0].canUninstall;
              app.installations[0].canUpgrade = app.canUpgrade;
            }
            return apps;
          },
          plan,
          execute(input) {
            const app = get(input.id);
            if (input.action === 'install') {
              assert.equal(input.targetVersion, '2.0.0');
              app.installations = [{ id: 'd'.repeat(64), source: 'managed', path: '/opt/aork/codex/bin/codex',
                version: input.targetVersion, active: true, canUpgrade: false, canUninstall: true }];
              app.installedVersion = input.targetVersion;
              app.canInstall = false;
              app.canUninstall = true;
            } else if (input.action === 'upgrade') {
              assert.equal(input.installationId, ${JSON.stringify(installationId)});
              assert.equal(input.targetVersion, '1.3.0');
              app.installedVersion = app.installations[0].version = input.targetVersion;
              app.canUpgrade = app.installations[0].canUpgrade = false;
            } else {
              assert.equal(input.installationId, ${JSON.stringify(verifiedId)});
              app.installations.shift();
              app.installations[0].active = true;
              app.installedVersion = app.installations[0].version;
              app.canUninstall = false;
            }
            return app;
          },
        });
      }\n`);
  });
  try {
    await page.goto(host.host.accessUrl);
    const settings = await openSettings(page, 'Aork 连接与代理');
    const globalSettings = settings.getByRole('navigation', { name: 'Agent 配置导航' }).getByRole('group', { name: '全局设置' });
    await expect(globalSettings.getByRole('button')).toHaveText(['应用', '本地路由', '出站代理', '请求日志']);
    await globalSettings.getByRole('button', { name: '应用', exact: true }).click();
    await expect(page.getByRole('heading', { name: '应用管理', exact: true })).toBeVisible();
    const installedGroup = page.getByRole('region', { name: '已安装', exact: true });
    const missingGroup = page.getByRole('region', { name: '未安装', exact: true });
    const gemini = installedGroup.locator('[data-agent-app="gemini"]');
    await expect(gemini.getByText('1.2.0', { exact: true })).toBeVisible();
    await expect(missingGroup.getByText('Codex ACP', { exact: true })).toBeVisible();
    await expect(page.getByText('尚未检查更新')).toBeVisible();

    await page.getByRole('button', { name: '检查更新' }).click();
    await expect(gemini.getByText('最新 1.3.0')).toBeVisible();
    const updateAll = page.getByRole('button', { name: '全部升级 (1)' });
    await updateAll.click();
    const upgrade = page.getByRole('dialog', { name: '升级 Gemini CLI' });
    await expect(upgrade.getByText('1.2.0 → 1.3.0')).toBeVisible();
    await upgrade.getByRole('button', { name: '确认升级' }).click();
    await expect(gemini.getByText('1.3.0', { exact: true })).toBeVisible();
    await expect(updateAll).toHaveCount(0);

    await gemini.getByRole('button', { name: '另有 1 处安装' }).click();
    await expect(gemini.getByRole('list', { name: 'Gemini CLI 安装位置' }).getByText(externalPath)).toBeVisible();
    await gemini.getByRole('button', { name: 'Gemini CLI 更多操作' }).click();
    await gemini.getByRole('menuitem', { name: '卸载' }).click();
    const uninstall = page.getByRole('dialog', { name: '卸载 Gemini CLI' });
    const confirm = uninstall.getByRole('button', { name: '卸载', exact: true });
    await expect(confirm).toBeDisabled();
    await expect(uninstall.getByRole('radio', { name: externalPath })).toBeDisabled();
    await uninstall.getByRole('radio', { name: activePath }).check();
    await expect(uninstall.getByText('npm uninstall --global --prefix /opt/aork/gemini test-gemini')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(uninstall).toHaveCount(0);
    await expect(gemini.getByText('1.3.0', { exact: true }).first()).toBeVisible();

    await gemini.getByRole('button', { name: 'Gemini CLI 更多操作' }).click();
    await gemini.getByRole('menuitem', { name: '卸载' }).click();
    await uninstall.getByRole('radio', { name: activePath }).check();
    await confirm.click();
    await expect(gemini.getByText(externalPath, { exact: true })).toBeVisible();
    await expect(gemini.getByText('1.0.0', { exact: true })).toBeVisible();

    await missingGroup.getByRole('button', { name: '安装 Codex ACP' }).click();
    await expect(installedGroup.locator('[data-agent-app="codex"]').getByText('2.0.0', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: '应用管理更多操作' }).click();
    await page.getByRole('menuitem', { name: '手动卸载命令' }).click();
    const manual = page.getByRole('dialog', { name: '手动卸载命令' });
    await expect(manual.getByText('npm uninstall -g test-codex')).toBeVisible();
    await manual.getByRole('button', { name: '关闭' }).click();

    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.locator('[data-agent-applications]').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  } finally { await host.close(); }
});
