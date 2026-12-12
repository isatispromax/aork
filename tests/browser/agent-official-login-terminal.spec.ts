import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionHost } from '../fixtures/session-host.js';
import { openSettings } from '../fixtures/settings.js';

const LABEL = 'Test Official Login';

async function loginHost(terminal: boolean, existingAccount = false) {
  return sessionHost(false, async ({ directory, distributionDir, profile }) => {
    if (!terminal) {
      const terminalPlugin = profile.plugins.find(plugin => plugin.id === 'terminal');
      if (terminalPlugin) terminalPlugin.enabled = false;
    }
    const packagePath = join(distributionDir, 'plugins/official-login-fixture/0.1.0');
    const script = join(directory, 'login.sh');
    const state = join(directory, 'login-complete');
    await mkdir(packagePath, { recursive: true });
    if (existingAccount) await writeFile(state, 'existing');
    await writeFile(script, [
      'if [ -f "$1" ]; then',
      '  printf "Test existing account prompt\\n"',
      '  IFS= read -r reply',
      '  [ "$reply" = /login ] || exit 1',
      'fi',
      'printf "Test authorization prompt\\n"',
      'IFS= read -r reply',
      'if [ "$reply" = confirm ]; then',
      '  printf authorized > "$1"',
      '  printf "Test authorization completed\\n"',
      'fi',
      '',
    ].join('\n'));
    await writeFile(join(packagePath, 'aork.plugin.json'), JSON.stringify({
      manifestVersion: 1, id: 'official-login-fixture', version: '0.1.0', sdkRange: '^0.1.0', server: 'server.js',
      requires: ['aork.agent.providers@1'], ui: { providers: [] },
    }));
    await writeFile(join(packagePath, 'server.js'), `import { existsSync } from 'node:fs';
      export function activate(context) {
        return context.service('aork.agent.providers@1').register({
          id: ${JSON.stringify(existingAccount ? 'codebuddy' : 'official-test')}, label: ${JSON.stringify(existingAccount ? 'CodeBuddy' : LABEL)}, version: '1.0.0', parameters: [],
          authentication: ['host-login'], defaultAuthentication: 'host-login',
          login: [{ authentication: 'host-login', command: ${JSON.stringify(['/bin/sh', script, state])}${existingAccount ? ", reauthenticate: '/login'" : ''} }],
          launch: { executable: process.execPath, arguments: [], protocol: 'acp-stdio' },
          parseParameters: value => value, detect: () => ({ status: 'available', version: '1.0.0' }),
          observeHostLogin: () => existsSync(${JSON.stringify(state)}) ? 'observed' : 'absent'
        }, context.owner);
      }`);
    profile.plugins.push({ id: 'official-login-fixture', version: '0.1.0', enabled: true });
  });
}

async function openOfficialAccount(page: Page, url: string, label: string) {
  await page.goto(url);
  const settings = await openSettings(page, 'Agent 选项');
  await settings.getByRole('region', { name: '会话 Agent 选项', exact: true }).getByRole('button', { name: label, exact: true }).click();
  return settings.getByRole('region', { name: '登录', exact: true });
}

async function openOfficialLogin(page: Page, url: string) {
  const official = await openOfficialAccount(page, url, LABEL);
  await official.getByRole('button', { name: '登录', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `登录 ${LABEL} 官方账号` });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('official login runs the advertised command in an attended terminal and refreshes the account state on close', async ({ page }) => {
  test.skip(process.platform !== 'darwin', 'the managed terminal is available on macOS');
  const previous = process.env.SHELL;
  process.env.SHELL = '/bin/sh';
  const host = await loginHost(true);
  const terminals = async () => ((await (await host.query('terminal.list')).json()) as { terminals: unknown[] }).terminals;
  try {
    expect(await terminals()).toEqual([]);
    const dialog = await openOfficialLogin(page, host.host.accessUrl);
    const screen = dialog.locator('.xterm-rows');
    await expect(screen).toContainText('Test authorization prompt', { timeout: 15_000 });
    await dialog.getByLabel('终端输入').focus();
    await page.keyboard.type('confirm');
    await page.keyboard.press('Enter');
    await expect(screen).toContainText('Test authorization completed');
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(terminals).toEqual([]);
    await expect(page.getByRole('button', { name: '登录', exact: true })).toHaveCount(0);
  } finally {
    if (previous === undefined) delete process.env.SHELL; else process.env.SHELL = previous;
    await page.goto('about:blank').catch(() => {});
    await host.close();
  }
});

test('official login offers the execution host command when the terminal plugin is disabled', async ({ page }) => {
  const host = await loginHost(false);
  try {
    const dialog = await openOfficialLogin(page, host.host.accessUrl);
    await expect(dialog.getByRole('button', { name: '复制登录命令', exact: true })).toBeVisible();
    await expect(dialog.locator('code')).toContainText('/bin/sh');
    await expect(dialog.locator('[data-terminal-id]')).toHaveCount(0);
  } finally {
    await page.goto('about:blank').catch(() => {});
    await host.close();
  }
});

test('CodeBuddy re-login runs the official slash command in the attended terminal', async ({ page }) => {
  test.skip(process.platform !== 'darwin', 'the managed terminal is available on macOS');
  const previous = process.env.SHELL;
  process.env.SHELL = '/bin/sh';
  const host = await loginHost(true, true);
  const state = join(host.directory, 'login-complete');
  try {
    const official = await openOfficialAccount(page, host.host.accessUrl, 'CodeBuddy');
    await expect(official.getByText('检测到本机登录记录，尚未验证授权是否有效。', { exact: true })).toBeVisible();
    await official.getByText('账号授权失效？', { exact: true }).click();
    await official.getByRole('button', { name: '重新登录', exact: true }).click();

    const dialog = page.getByRole('dialog', { name: /^(?:重新)?登录 CodeBuddy 官方账号$/ });
    const screen = dialog.locator('.xterm-rows');
    await expect(screen).toContainText('Test existing account prompt', { timeout: 15_000 });
    await expect(screen).not.toContainText('Test authorization prompt');
    expect(await readFile(state, 'utf8')).toBe('existing');

    await dialog.getByRole('button', { name: '运行 /login', exact: true }).click();
    await expect(dialog).toHaveAccessibleName('重新登录 CodeBuddy 官方账号');
    await expect(screen).toContainText('Test authorization prompt');
    await dialog.getByLabel('终端输入').focus();
    await page.keyboard.type('confirm');
    await page.keyboard.press('Enter');
    await expect(screen).toContainText('Test authorization completed');
    expect(await readFile(state, 'utf8')).toBe('authorized');

    await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/api/queries/agents.overview') && response.ok()),
      dialog.getByRole('button', { name: '关闭', exact: true }).click(),
    ]);
    await expect(dialog).toBeHidden();
    await expect(official.getByText('检测到本机登录记录，尚未验证授权是否有效。', { exact: true })).toBeVisible();
    await expect.poll(async () => ((await (await host.query('terminal.list')).json()) as { terminals: unknown[] }).terminals).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.SHELL; else process.env.SHELL = previous;
    await page.goto('about:blank').catch(() => {});
    await host.close();
  }
});

test('CodeBuddy re-login explains the slash command when the terminal plugin is disabled', async ({ page }) => {
  const host = await loginHost(false, true);
  try {
    const official = await openOfficialAccount(page, host.host.accessUrl, 'CodeBuddy');
    await official.getByText('账号授权失效？', { exact: true }).click();
    await official.getByRole('button', { name: '重新登录', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '重新登录 CodeBuddy 官方账号', exact: true });
    await expect(dialog.getByRole('button', { name: '复制登录命令', exact: true })).toBeVisible();
    await expect(dialog.locator('code').filter({ hasText: /^\/login$/ })).toBeVisible();
    await expect(dialog.locator('[data-terminal-id]')).toHaveCount(0);
  } finally {
    await page.goto('about:blank').catch(() => {});
    await host.close();
  }
});
