import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { extraProvidersFlag, sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { heroRegion, openAgentTypeMenu } from '../fixtures/session-ui.js';

// F-10 / D-08 / D-09 / D-10: the Agent type menu of the new-Session hero — one row per type with
// the line that says whether it can run, a one-click install for a type whose adapter is missing,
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
    // The installable type's saved Profile cannot run, yet its row stays activable: it carries
    // the install pill instead of a disabled state.
    const installable = row(menu, 'Installable Agent');
    await expect(installable).toContainText('适配器未安装');
    await expect(installable.getByText('安装', { exact: true })).toBeVisible();
    await expect(installable).toBeEnabled();
    // The adapter is installed out of band; the row then reports the unsigned Profile it gates on,
    // with the Profile's own state directory filled into the Provider's sign-in command.
    expect((await f.command('agents.installAdapter', { providerId: 'session.installable' })).status).toBe(200);
    const signIn = `在服务器上运行：controlled-installable-agent login --state-directory ${profile.stateDirectory}`;
    await expect(installable).toContainText(signIn, { timeout: 15000 });
    await expect(installable).toBeDisabled();
    await expect(installable).toHaveAttribute('title', signIn);
    await expect(installable.getByText('安装', { exact: true })).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('installing from the type\'s own row sends the Provider id alone and turns the row usable', async ({ page }) => {
  const f = await extraProvidersHost(); const errors = collectErrors(page);
  try {
    const env = await sessionEnvironment(f);
    await savedProfile(f, 'Installable 配置', 'session.installable');
    // The observed host login is on, so a completed install leaves the Profile usable at once.
    expect((await f.command('test.installableState', { hostLogin: true })).status).toBe(200);
    let captured: { payload?: { providerId?: string } } | undefined;
    await page.route('**/api/commands/agents.installAdapter', async route => { captured = route.request().postDataJSON(); await route.continue(); });
    await openHero(page, f.host.accessUrl!, env.workspace.id);
    const menu = await openAgentTypeMenu(page);
    const installable = row(menu, 'Installable Agent');
    await expect(installable).toContainText('适配器未安装');
    await installable.click();
    await expect.poll(() => captured?.payload?.providerId).toBe('session.installable');
    // The install's own read lands between polls: the row reports the ready Profile and can be chosen.
    await expect(installable).toContainText('本机登录 · 服务器账号已登录', { timeout: 15000 });
    await expect(installable).toBeEnabled();
    await installable.click();
    await expect(menu).toHaveCount(0);
    await expect(typeTrigger(page)).toContainText('Installable Agent');
    await expect(typeTrigger(page)).toHaveAttribute('data-agent-type', 'session.installable');
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('a failed install names the failure on its row and returns the install pill for a retry', async ({ page }) => {
  const f = await extraProvidersHost(); const errors = collectErrors(page);
  try {
    const env = await sessionEnvironment(f);
    await savedProfile(f, 'Installable 配置', 'session.installable');
    // The fixture's own install cannot fail, so the server's failure answer is given here; the
    // row must show the reason it carries and keep the pill activable, menu still open.
    await page.route('**/api/commands/agents.installAdapter', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'ADAPTER_INSTALL_FAILED', message: 'Installable Agent 的适配器安装失败；请检查服务器网络与 npm 后重试' } }) }));
    await openHero(page, f.host.accessUrl!, env.workspace.id);
    const menu = await openAgentTypeMenu(page);
    const installable = row(menu, 'Installable Agent');
    await installable.click();
    await expect(installable).toContainText('适配器安装失败；请检查服务器网络与 npm 后重试', { timeout: 15000 });
    await expect(installable.getByText('安装', { exact: true })).toBeVisible();
    await expect(installable).toBeEnabled();
    await expect(menu).toBeVisible();
    // The mocked 503 itself is logged by the browser's network layer; anything beyond that
    // network line (a product pageerror or console.error) is what this assertion protects.
    expect(errors.filter(error => error !== 'console: Failed to load resource: the server responded with a status of 503 (Service Unavailable)')).toEqual([]);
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
    // The back row leaves the menu: reopening lands on the type rows again, not the drilled view.
    await row(menu, '‹ 返回').click();
    await expect(menu).toHaveCount(0);
    menu = await openAgentTypeMenu(page);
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
