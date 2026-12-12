import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { negotiatedAgent } from '../fixtures/negotiated-agent.js';
import { extraProvidersFlag, sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { heroRegion, openAgentTypeMenu } from '../fixtures/session-ui.js';
import { openSettings } from '../fixtures/settings.js';

// F-10 / D-08 / D-09 / D-10: the Agent type menu of the new-Session hero — one row per type with
// the line that says whether it can run for each installed type,
// the sign-in command of an unsigned host-login Profile, the Provider-level sign-in line of a
// type with no saved Profile at all, and the drill-in to a type's several saved Profiles. The
// Host's controlled extra Providers stand in for real adapters: nothing is downloaded and no
// real Agent account is touched.

type Fixture = Awaited<ReturnType<typeof sessionHost>>;

/** A row of the type menu by its label text: rows are `menuitem` while nothing is chosen and
 * `menuitemradio` afterwards — the footer's rows follow the same rule. */
const row = (menu: Locator, label: string): Locator =>
  menu.locator('[role="menuitem"], [role="menuitemradio"]').filter({ hasText: label });

/** The heading line of the drilled-in view: the one `div` a section group carries. */
const heading = (menu: Locator, label: string): Locator =>
  menu.locator('[role="group"] > div').filter({ hasText: label });

/** The type chip trigger, named by its own accessible label whichever type is chosen. */
const typeTrigger = (page: Page): Locator => page.getByRole('button', { name: '选择 Agent 类型', exact: true });

/** A Host with the controlled extra Providers switched on: the installable type is detected as
 * missing but installable until its own `installProgram` runs, and it reports host login by
 * switch. The switch file is read at plugin activation, and `augment` runs before that. */
function extraProvidersHost(): Promise<Fixture> {
  return sessionHost(false, async ({ directory }) => { await writeFile(extraProvidersFlag(directory), 'on'); });
}

/** The page errors the test asserts empty at its end. */
function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(`console: ${message.text()}`); });
  return errors;
}

/** Saves one Profile and returns it as `agents.overview` carries it, state directory included. */
async function savedProfile(f: Fixture, name: string, providerId: string, parameters: Record<string, string> = {}): Promise<{ id: string; stateDirectory: string }> {
  const saved = await f.command('agents.createProfile', { name, providerId, parameters, versionRequirement: '*', authentication: providerId === 'session.installable' ? 'host-login' : 'none', credentialRef: null });
  expect(saved.status).toBe(200);
  const overview = await (await f.query('agents.overview')).json() as { profiles: Array<{ profile: { id: string; name: string; stateDirectory: string } }> };
  const entry = overview.profiles.find(candidate => candidate.profile.name === name);
  if (!entry) throw new Error(`Profile ${name} is missing from agents.overview`);
  return entry.profile;
}

/** Opens the new-Session hero of the given Workspace. */
async function openHero(page: Page, accessUrl: string, workspaceId: string): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 940 });
  await page.goto(accessUrl);
  await page.evaluate(id => { location.hash = new URLSearchParams({ workspace: id, createSession: '1' }).toString(); }, workspaceId);
  await expect(heroRegion(page)).toBeVisible();
}

test('the type menu names each row its state and an unsigned host-login Profile shows its sign-in command', async ({ page }) => {
  const f = await extraProvidersHost(); const errors = collectErrors(page);
  try {
    const env = await sessionEnvironment(f);
    const profile = await savedProfile(f, 'Installable 配置', 'session.installable');
    await openHero(page, f.host.accessUrl!, env.workspace.id);
    const menu = await openAgentTypeMenu(page);
    // The usable rows: the type the hero can start without a saved Profile, and the type whose
    // single saved Profile is ready.
    const plain = row(menu, 'Controlled Plain Agent');
    await expect(plain).toContainText('尚未保存配置；首次使用时自动创建');
    await expect(plain).toBeEnabled();
    const controlled = row(menu, 'Controlled Agent');
    await expect(controlled).toContainText('无需认证 · 无需凭据');
    await expect(controlled).toBeEnabled();
    // Saving a Profile for a missing adapter does not add it to the chooser.
    const installable = row(menu, 'Installable Agent');
    await expect(installable).toHaveCount(0);
    // The adapter is installed out of band; the row then reports the unsigned Profile it gates on,
    // with the Profile's own state directory filled into the Provider's sign-in command.
    expect((await f.command('agents.installAdapter', { providerId: 'session.installable' })).status).toBe(200);
    const signIn = `在服务器上运行：controlled-installable-agent login --state-directory ${profile.stateDirectory}`;
    await expect(installable).toContainText(signIn, { timeout: 15000 });
    await expect(installable).toBeDisabled();
    await expect(installable).toHaveAttribute('title', signIn);
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('a type installed outside the chooser becomes selectable', async ({ page }) => {
  const f = await extraProvidersHost(); const errors = collectErrors(page);
  try {
    const env = await sessionEnvironment(f);
    await savedProfile(f, 'Installable 配置', 'session.installable');
    // The observed host login is on, so a completed install leaves the Profile usable at once.
    expect((await f.command('test.installableState', { hostLogin: true })).status).toBe(200);
    await openHero(page, f.host.accessUrl!, env.workspace.id);
    const menu = await openAgentTypeMenu(page);
    const installable = row(menu, 'Installable Agent');
    await expect(installable).toHaveCount(0);
    expect((await f.command('agents.installAdapter', { providerId: 'session.installable' })).status).toBe(200);
    await expect(installable).toContainText('本机登录 · 检测到服务器登录记录', { timeout: 15000 });
    await expect(installable).toBeEnabled();
    await installable.click();
    await expect(menu).toHaveCount(0);
    await expect(typeTrigger(page)).toContainText('Installable Agent');
    await expect(typeTrigger(page)).toHaveAttribute('data-agent-type', 'session.installable');
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('a remembered type that is no longer installed requires a new selection', async ({ page }) => {
  const f = await extraProvidersHost(); const errors = collectErrors(page);
  try {
    const env = await sessionEnvironment(f);
    const profile = await savedProfile(f, 'Installable 配置', 'session.installable');
    await page.addInitScript(({ identity, profileId }) => {
      sessionStorage.setItem(`aork.agentType:${identity}`, JSON.stringify({ providerId: 'session.installable', profileId }));
    }, { identity: f.bootstrap.access.identity ?? '', profileId: profile.id });
    await openHero(page, f.host.accessUrl!, env.workspace.id);
    await expect(typeTrigger(page)).toBeEnabled();
    const hero = heroRegion(page);
    const input = hero.getByRole('textbox', { name: '消息输入', exact: true });
    const send = hero.getByRole('button', { name: '发送消息', exact: true });
    await input.fill('Keep this draft');
    await expect(send).toBeDisabled();
    await input.press('Enter');
    const menu = page.getByRole('menu', { name: '选择 Agent 类型', exact: true });
    const selectionError = hero.getByRole('alert').filter({ hasText: '先选择一种 Agent 类型。' });
    await expect(menu).toBeVisible();
    await expect(selectionError).toBeVisible();
    await expect(row(menu, 'Installable Agent')).toHaveCount(0);
    expect((await (await f.query()).json()).sessions).toHaveLength(0);
    await row(menu, 'Controlled Agent').click();
    await expect(selectionError).toHaveCount(0);
    await expect(input).toHaveValue('Keep this draft');
    await expect(send).toBeEnabled();
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('CodeBuddy shown as installed in settings can start a new session', async ({ page }) => {
  const f = await sessionHost(false, async ({ directory, profile, hostArguments }) => {
    const bin = join(directory, 'bin');
    const home = join(directory, 'home');
    const appData = { darwin: ['Library', 'Application Support'], win32: ['AppData', 'Local'] };
    const appDataParts = process.platform === 'darwin' || process.platform === 'win32' ? appData[process.platform] : ['.local', 'share'];
    const auth = join(home, ...appDataParts, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
    await mkdir(bin);
    await mkdir(auth, { recursive: true });
    await writeFile(join(auth, 'Tencent-Cloud.coding-copilot.info'), '');
    const program = join(bin, 'codebuddy.mjs');
    await writeFile(program, `#!${process.execPath}\n${negotiatedAgent()}`, { mode: 0o755 });
    await symlink(program, join(bin, 'codebuddy'));
    const loginShell = join(directory, 'login-shell');
    await writeFile(loginShell, '#!/bin/sh\nexec /bin/sh -c "$2"\n', { mode: 0o755 });
    const environment = join(directory, 'environment.mjs');
    await writeFile(environment, `Object.assign(process.env, ${JSON.stringify({ HOME: home, PATH: bin, SHELL: loginShell })});`);
    hostArguments.push('--import', environment);
    const catalogue = profile.plugins.find(plugin => plugin.id === 'providers-acp')!;
    catalogue.enabled = true;
    catalogue.config = { searchInstallDirectories: false };
    profile.plugins.find(plugin => plugin.id === 'agent-applications')!.enabled = true;
    profile.plugins.find(plugin => plugin.id === 'cc-switch')!.enabled = false;
  });
  try {
    const { workspace } = await sessionEnvironment(f);
    await page.goto(f.host.accessUrl);
    const settings = await openSettings(page, 'Aork 连接与代理');
    await settings.getByRole('button', { name: '应用', exact: true }).click();
    await expect(settings.getByRole('region', { name: '已安装', exact: true }).locator('[data-agent-app="codebuddy"]')).toBeVisible();
    await expect(settings.getByRole('region', { name: '未安装', exact: true }).locator('[data-agent-app="qoder"]')).toBeVisible();
    await settings.getByRole('button', { name: '返回工作台', exact: true }).click();
    await expect(settings).toBeHidden();

    await page.evaluate(id => { location.hash = new URLSearchParams({ workspace: id, createSession: '1' }).toString(); }, workspace.id);
    const hero = heroRegion(page);
    await expect(hero).toBeVisible();
    const menu = await openAgentTypeMenu(page);
    const codeBuddy = row(menu, 'CodeBuddy');
    await expect(codeBuddy).toBeEnabled();
    await expect(row(menu, 'Qoder CLI')).toHaveCount(0);
    await codeBuddy.click();
    await expect(typeTrigger(page)).toHaveAttribute('data-agent-type', 'codebuddy');
    await hero.getByRole('textbox', { name: '消息输入', exact: true }).fill('Ask CodeBuddy');
    await hero.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Ask CodeBuddy', exact: true })).toBeVisible();
    await expect(page.getByText('Negotiated answer', { exact: true })).toBeVisible();
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('one type with several Profiles drills into its configs and back; a single-Profile type is chosen by its own row', async ({ page }) => {
  const f = await extraProvidersHost(); const errors = collectErrors(page);
  try {
    const env = await sessionEnvironment(f);
    await openHero(page, f.host.accessUrl!, env.workspace.id);
    // One saved Profile: the type's own row is that Profile, and clicking it chooses it.
    let menu = await openAgentTypeMenu(page);
    const controlled = row(menu, 'Controlled Agent');
    await expect(controlled).toHaveCount(1);
    await expect(controlled).toContainText('无需认证 · 无需凭据');
    await controlled.click();
    await expect(menu).toHaveCount(0);
    await expect(typeTrigger(page)).toContainText('Controlled Agent');
    await expect(typeTrigger(page)).toHaveAttribute('data-agent-type', 'session.test');
    // A second saved Profile turns the type's single row into the drill-in entry for its configs.
    await savedProfile(f, '备用配置', 'session.test');
    menu = await openAgentTypeMenu(page);
    const typeRow = row(menu, 'Controlled Agent');
    await expect(typeRow).toContainText('2 个配置 · 2 个可用', { timeout: 15000 });
    await typeRow.click();
    const configs = heading(menu, 'Controlled Agent');
    await expect(configs).toBeVisible();
    await expect(row(menu, 'Research Agent')).toContainText('无需认证 · 无需凭据');
    await expect(row(menu, '备用配置')).toBeVisible();
    // Back returns to the Agent choices within the picker.
    await row(menu, '‹ 返回').click();
    await expect(menu).toBeVisible();
    await expect(heading(menu, 'Controlled Agent')).toHaveCount(0);
    await expect(row(menu, 'Controlled Agent')).toContainText('2 个配置 · 2 个可用');
    await expect(row(menu, 'Research Agent')).toHaveCount(0);
    // Drilling in again, one config is chosen; its check lands on that config's own row.
    await row(menu, 'Controlled Agent').click();
    await row(menu, 'Research Agent').click();
    await expect(menu).toHaveCount(0);
    menu = await openAgentTypeMenu(page);
    await row(menu, 'Controlled Agent').click();
    await expect(row(menu, 'Research Agent')).toHaveAttribute('aria-checked', 'true');
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('a type with no saved Profile names the server sign-in command until the account login is observed', async ({ page }) => {
  const f = await extraProvidersHost(); const errors = collectErrors(page);
  try {
    // No Profile of this type exists, so the row reads the Provider-level observation alone.
    const env = await sessionEnvironment(f);
    const overviewLogin = async (): Promise<string | undefined> => {
      const overview = await (await f.query('agents.overview')).json() as { providers: Array<{ id: string; hostLogin?: string }> };
      return overview.providers.find(provider => provider.id === 'session.hostlogin')?.hostLogin;
    };
    await openHero(page, f.host.accessUrl!, env.workspace.id);
    const menu = await openAgentTypeMenu(page);
    const hostlogin = row(menu, 'Host-login Agent');
    await expect(hostlogin).toContainText('需要先登录 · 在服务器上运行：controlled-hostlogin-agent login');
    await expect(hostlogin).toBeDisabled();
    await expect(hostlogin).toHaveAttribute('title', '在服务器上运行：controlled-hostlogin-agent login');
    expect(await overviewLogin()).toBe('absent');
    // The account signs in out of band; the next polled overview carries the observation and the row opens.
    expect((await f.command('test.hostloginState', { observed: true })).status).toBe(200);
    await expect.poll(overviewLogin, { timeout: 15000 }).toBe('observed');
    await expect(hostlogin).toContainText('尚未保存配置；首次使用时自动创建', { timeout: 15000 });
    await expect(hostlogin).toBeEnabled();
    await hostlogin.click();
    await expect(menu).toHaveCount(0);
    await expect(typeTrigger(page)).toContainText('Host-login Agent');
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});
