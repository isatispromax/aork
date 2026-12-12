import { openMenu } from '../fixtures/menu.js';
import { openPanel } from '../fixtures/right-region.js';
import { openSettings } from '../fixtures/settings.js';
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expectNoHorizontalOverflow, heroCardTrigger, heroRegion, openAgentTypeMenu, openSessionDetails, pickAgentType, pickWorkspace, workspaceChip } from '../fixtures/session-ui.js';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';

/** The Workspace browser: one region whose Workspace rows head groups with the Session rows under them. */
const browser = (page: Page) => page.getByRole('region', { name: '工作区', exact: true });
const browserRow = (page: Page, name: string) => browser(page).getByRole('treeitem', { name, exact: true });

/** The fixture's controlled agent only reports a version and exits. The tests that let the hero
 * start a Session's first Run replace it with this one: it answers the ACP handshake like a real
 * Agent, so the Run becomes ready and the first input is accepted (and names the Session). */
const answeringAgent = `import {createInterface} from 'node:readline';
if(process.argv[2]==='--version'){console.log('1.2.3');process.exit(0);}
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
createInterface({input:process.stdin}).on('line',line=>{const request=JSON.parse(line);
if(request.method==='initialize')send({id:request.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}});
if(request.method==='session/new')send({id:request.id,result:{sessionId:'sessions-hero-native'}});
if(request.method==='session/prompt')send({id:request.id,result:{stopReason:'end_turn'}});});`;

test('Session navigation restores a real conversation and guards archival while its run is active', async ({ page }) => {
  const f = await sessionHost(); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  try {
    await page.setViewportSize({ width: 1440, height: 940 });
    // The hero starts the Session's first Run by itself, so the controlled agent must answer the ACP handshake.
    await writeFile(join(f.directory, 'controlled-agent.mjs'), answeringAgent);
    await page.goto(f.host.accessUrl!);
    // The Workspace is named after the confirmed folder, so the folder itself carries the name this test expects.
    const notesDirectory = join(f.directory, 'Notes'); await mkdir(notesDirectory, { recursive: true });
    const browser = page.getByRole('region', { name: '工作区', exact: true });
    await browser.getByRole('button', { name: '添加工作区', exact: true }).click();
    const picker = page.getByRole('dialog', { name: '目录选择器' });
    await picker.getByLabel('前往文件夹').fill(notesDirectory);
    await picker.getByRole('button', { name: '前往', exact: true }).click();
    await picker.getByRole('button', { name: '选择', exact: true }).click();
    await expect(picker).toHaveCount(0);
    // The folder names the Workspace, its row joins the browser, and adding opens the hero in it.
    await expect(browser.getByRole('treeitem', { name: 'Notes', exact: true })).toBeVisible();
    const hero = heroRegion(page);
    const inspector = page.getByRole('complementary', { name: '右侧栏', exact: true });
    // Before any Profile exists nothing can be sent: the send control is off, and the type's own
    // row names the configuration it is still missing.
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeDisabled();
    const agentMenu = await openAgentTypeMenu(page);
    const typeRow = agentMenu.getByRole('menuitem', { name: 'Controlled Agent' });
    await expect(typeRow).toBeDisabled(); await expect(typeRow).toContainText('需要先保存一个配置');
    await page.keyboard.press('Escape');
    // The Workspace's own region is there beside the new-Session surface, open on its start page.
    await expect(inspector).toBeVisible();
    await expect(inspector.getByRole('tablist').getByRole('tab', { name: /开始/ })).toBeVisible();
    const settings = await openSettings(page, 'Agent 选项');
    await settings.getByRole('region', { name: '会话 Agent 选项', exact: true }).getByRole('button', { name: 'Controlled Agent', exact: true }).click();
    await settings.getByText('会话配置', { exact: true }).click();
    await settings.getByRole('button', { name: '添加登录方式', exact: true }).click();
    await settings.getByLabel('配置名称', { exact: true }).fill('Research Agent');
    await settings.getByLabel('版本要求').fill('^1.0.0');
    await settings.getByLabel('Model', { exact: true }).fill('controlled-model');
    await settings.getByRole('button', { name: '保存', exact: true }).click();
    await expect(settings.getByText('登录方式已保存', { exact: true })).toBeVisible();
    await settings.getByRole('button', { name: '返回工作台', exact: true }).click();
    // The Agent row selects its single saved login method.
    await pickAgentType(page, 'Controlled Agent');
    const input = hero.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('Explore sources');
    // Enter during a composition creates nothing; the Session exists only once the composition ended.
    await input.dispatchEvent('compositionstart'); await input.press('Enter'); await expect(hero).toBeVisible(); expect((await (await f.query()).json()).sessions).toHaveLength(0); await input.dispatchEvent('compositionend');
    await hero.getByRole('button', { name: '发送消息', exact: true }).click();
    // The Session takes its title from the first message, and its first Run starts by itself.
    await expect(page.getByRole('heading', { name: 'Explore sources', exact: true })).toBeVisible(); await expect(page.getByText('运行已就绪', { exact: true })).toBeVisible();
    const selectedUrl = page.url(); const sessionId = new URLSearchParams(new URL(selectedUrl).hash.slice(1)).get('session'); expect(sessionId).toBeTruthy();
    const overview = await (await page.request.get(`${f.host.url}/api/queries/sessions.overview`)).json(); expect(overview.sessions[0].session.id).toBe(sessionId);
    const details = await openSessionDetails(page);
    await expect(details.getByText(overview.sessions[0].session.workspace.directory, { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.reload(); await expect(page.getByRole('heading', { name: 'Explore sources', exact: true })).toBeVisible(); expect(page.url()).toBe(selectedUrl);
    const menu = await openMenu(page); await expect(menu.getByRole('button', { name: '归档会话', exact: true })).toBeDisabled(); await expect(menu.getByRole('button', { name: '交接到新会话…', exact: true })).toBeVisible();
    await page.keyboard.press('Escape'); await expect(page.getByLabel('更多菜单', { exact: true })).toBeFocused();
    await page.goto('about:blank'); await f.restart(); await page.goto(selectedUrl); await expect(page.getByRole('heading', { name: 'Explore sources', exact: true })).toBeVisible();
    // A Session no input has started yet stays 未启动 and shows the empty start of a conversation.
    const quiet = (await (await f.command('sessions.create', { name: 'Quiet conversation', workspaceId: overview.sessions[0].session.workspaceId, profileId: overview.sessions[0].session.profile.id })).json()).result;
    await page.evaluate(({ workspaceId, id }) => { location.hash = new URLSearchParams({ workspace: workspaceId, session: id }).toString(); }, { workspaceId: overview.sessions[0].session.workspaceId, id: quiet.id });
    await expect(page.getByRole('heading', { name: 'Quiet conversation', exact: true })).toBeVisible(); await expect(page.getByText('从一个任务开始', { exact: true })).toBeVisible(); await expect(page.getByText('尚未启动', { exact: true })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    const navigationToggle = page.getByRole('button', { name: '切换导航', exact: true });
    const drawer = page.getByRole('dialog', { name: '工作台侧栏', exact: true });
    await navigationToggle.click();
    await drawer.getByRole('button', { name: '新建会话', exact: true }).click();
    await expect(drawer).toBeHidden();
    await expect(hero.getByRole('textbox', { name: '消息输入', exact: true })).toBeFocused();
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(hero).toBeHidden();
    await expect(navigationToggle).toBeFocused();
    await page.screenshot({ path: '/tmp/aork-ticket10-session-mobile.png', fullPage: true }); await page.setViewportSize({ width: 1440, height: 940 }); await page.screenshot({ path: '/tmp/aork-ticket10-session.png', fullPage: true }); expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('the session menu exposes run, handoff and archive controls', async ({ page }) => {
  const f = await sessionHost();
  try {
    const { input } = await sessionEnvironment(f);
    const first = (await (await f.command('sessions.create', input)).json()).result;
    const second = (await (await f.command('sessions.create', { ...input, name: 'Second conversation' })).json()).result;
    await page.goto(f.host.accessUrl);
    await page.evaluate(({ workspaceId, id }) => {
      location.hash = new URLSearchParams({ workspace: workspaceId, session: id }).toString();
    }, second);
    await page.getByRole('region', { name: '工作区', exact: true }).getByRole('treeitem', { name: first.name, exact: true }).click();
    await page.getByLabel('更多菜单', { exact: true }).click();
    await expect(page.getByRole('button', { name: '归档会话', exact: true })).toBeEnabled();
    await expect(page.getByRole('button', { name: '交接到新会话…', exact: true })).toBeVisible();
    // Archived Sessions left the Workspace browser for 设置 → 会话; the menu is the way there.
    await expect(page.getByRole('menuitem', { name: '已归档会话…', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('region', { name: '工作区', exact: true }).getByRole('treeitem', { name: second.name, exact: true }).click();
    await expect(page.getByRole('heading', { name: second.name, exact: true })).toBeVisible();
    expect((await (await f.query()).json()).sessions.map((entry: { session: { status: string } }) => entry.session.status)).toEqual(['open', 'open']);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('a late create receipt preserves browser Back navigation', async ({ page }) => {
  const f = await sessionHost();
  let releaseReceipt = () => {};
  const heldReceipt = new Promise<void>(resolve => { releaseReceipt = resolve; });
  try {
    const { input } = await sessionEnvironment(f);
    const original = (await (await f.command('sessions.create', input)).json()).result;
    await page.goto(f.host.accessUrl);
    await page.evaluate(({ workspaceId, id }) => {
      location.hash = new URLSearchParams({ workspace: workspaceId, session: id }).toString();
    }, original);
    await expect(page.getByRole('heading', { name: original.name, exact: true })).toBeVisible();
    const originalUrl = page.url();
    await page.route('**/api/commands/sessions.create', async route => {
      const response = await route.fetch();
      await heldReceipt;
      await route.fulfill({ response });
    });
    await page.getByRole('button', { name: '新建会话', exact: true }).click();
    const hero = heroRegion(page);
    const menu = await openMenu(page);
    await expect(menu.getByRole('menuitem', { name: '待处理请求', exact: true })).toBeVisible();
    await expect(menu.getByRole('button', { name: '归档会话', exact: true })).toHaveCount(0);
    await page.getByLabel('更多菜单', { exact: true }).press('Escape');
    await hero.getByRole('textbox', { name: '消息输入', exact: true }).fill('Late receipt conversation');
    await hero.getByRole('button', { name: '发送消息', exact: true }).click();
    await page.goBack();
    await expect(hero).toBeHidden();
    const receipt = page.waitForResponse('**/api/commands/sessions.create');
    releaseReceipt();
    const response = await receipt;
    expect(response.ok()).toBe(true);
    await response.finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page).toHaveURL(originalUrl);
    // The late receipt still landed: its Session joins the tree. It stays untitled — the reader
    // navigated away, so no input was accepted yet and the first message has not named it.
    await expect(page.getByRole('region', { name: '工作区', exact: true }).getByRole('treeitem', { name: '未命名会话', exact: true })).toBeVisible();
  } finally { releaseReceipt(); await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('browser corrections reject a removed registration and retry a lost accepted response with the same command identity', async ({ page }) => {
  const f = await sessionHost(); const environment = await sessionEnvironment(f);
  try {
    // The retried create starts the Session's first Run, so the controlled agent must answer the handshake.
    await writeFile(join(f.directory, 'controlled-agent.mjs'), answeringAgent);
    await page.goto(f.host.accessUrl!); await page.evaluate(({ workspaceId }) => { location.hash = new URLSearchParams({ workspace: workspaceId }).toString(); }, environment.input);
    await page.getByRole('button', { name: '新建会话', exact: true }).click(); const hero = heroRegion(page);
    const input = hero.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('Reliable browser session'); await pickAgentType(page, 'Controlled Agent');
    await f.command('workspace.delete', { id: environment.workspace.id });
    // The removed registration takes the Workspace back out of the hero: chip and card both turn
    // into the picker again, sending is off, and nothing is created with the stale choice.
    await expect(workspaceChip(page)).toContainText('选择工作区');
    await expect(heroCardTrigger(page)).toBeVisible();
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeDisabled();
    expect(await (await f.query()).json()).toEqual({ sessions: [] });
    const nextDirectory = join(f.directory, 'next-notes'); await mkdir(nextDirectory, { recursive: true });
    const next = (await (await f.command('workspace.create', { workspace: { name: 'Next notes', directory: nextDirectory } })).json()).result;
    // The picker lists the new Workspace as soon as the overview reaches the hero; picking it makes
    // the card a composer again, with the draft it held all along.
    await pickWorkspace(page, 'Next notes'); void next.id;
    await expect(hero.getByRole('textbox', { name: '消息输入', exact: true })).toHaveValue('Reliable browser session');
    const commandIds: string[] = []; let savedReceipt: unknown;
    await page.route('**/api/commands/sessions.create', async route => {
      commandIds.push(route.request().postDataJSON().commandId); const response = await route.fetch();
      if (commandIds.length === 1) { savedReceipt = await response.json(); await route.abort('failed'); } else await route.fulfill({ response });
    });
    await hero.getByRole('button', { name: '发送消息', exact: true }).click(); await expect(hero.getByRole('alert')).toBeVisible();
    expect((await (await f.query()).json()).sessions).toHaveLength(1);
    await hero.getByRole('button', { name: '发送消息', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Reliable browser session', exact: true })).toBeVisible();
    expect(commandIds).toHaveLength(2); expect(commandIds[1]).toBe(commandIds[0]);
    const lookup = await page.request.get(`${f.host.url}/api/receipts/${commandIds[0]}`); expect(await lookup.json()).toEqual(savedReceipt);
    const overview = await (await f.query()).json(); expect(overview.sessions).toHaveLength(1);
    await rm(next.directory, { recursive: true }); await expect(page.getByText('目录不可用；历史仍保留，启动前须重新验证工作区。', { exact: true })).toBeVisible();
    await page.evaluate(() => { const values = new URLSearchParams(location.hash.slice(1)); values.set('workspace', crypto.randomUUID()); location.hash = values.toString(); }); await expect(page.getByRole('heading', { name: '会话与所选环境不匹配' })).toBeVisible(); await page.getByRole('button', { name: '打开会话所属工作区' }).click(); await expect(page.getByRole('heading', { name: 'Reliable browser session', exact: true })).toBeVisible();
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('an independently installed UI replaces all three Session views while preserving the same public Session identity', async ({ page }) => {
  const before = createHash('sha256').update(await readFile('dist/server/main.mjs')).digest('hex');
  const f = await sessionHost(true); const environment = await sessionEnvironment(f);
  try {
    expect(createHash('sha256').update(await readFile('dist/server/main.mjs')).digest('hex')).toBe(before);
    await page.goto(f.host.accessUrl!); await page.evaluate(({ workspaceId }) => { location.hash = new URLSearchParams({ workspace: workspaceId }).toString(); }, environment.input);
    // Without a Session the centre is the new-Session surface: the independent dialog is already up.
    const dialog = page.getByRole('dialog', { name: '独立创建会话' });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('独立会话名称').fill('Independent identity'); await dialog.getByLabel('独立 Profile').selectOption({ label: 'Research Agent' }); await dialog.getByRole('button', { name: '独立保存会话' }).click();
    await expect(page.getByRole('heading', { name: '独立历史视图', exact: true })).toBeVisible();
    const overview = await (await f.query()).json(); expect(overview.sessions).toHaveLength(1); const session = overview.sessions[0].session;
    await expect(page.getByRole('region', { name: '独立会话详情' }).getByText(session.id, { exact: true })).toBeVisible();
    await expect(page.getByRole('navigation', { name: '独立会话索引' }).getByRole('button', { name: 'Independent identity', exact: true })).toBeVisible();
    const selectedUrl = page.url(); await page.reload(); await expect(page.getByRole('region', { name: '独立会话详情' }).getByText(session.id, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '独立新建会话', exact: true }).click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('region', { name: '独立会话详情' })).toBeVisible();
    expect((await f.bootstrap).ui.providers['aork.sessions.detail@1']).toBe('independent-session-view:detail');
    await page.goto('about:blank'); await f.restart(); await page.goto(selectedUrl); await expect(page.getByRole('region', { name: '独立会话详情' }).getByText(session.id, { exact: true })).toBeVisible();
    expect((await (await f.query()).json()).sessions[0].session).toEqual(session);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('Session Workspace changes clear old Files selection while same-Workspace creation retains Files and unrelated plugin state', async ({ page }) => {
  const f = await sessionHost(); const environment = await sessionEnvironment(f);
  const secondDirectory = join(f.directory, 'second-notes'); await mkdir(secondDirectory, { recursive: true });
  const secondResponse = await f.command('workspace.create', { workspace: { name: 'Second notes', directory: secondDirectory } }); expect(secondResponse.status).toBe(200); const second = (await secondResponse.json()).result;
  for (const [workspace, text] of [[environment.workspace, 'AAA_WORKSPACE_SELECTED'], [second, 'BBB_WORKSPACE_SELECTED']] as const) {
    await mkdir(join(workspace.directory, 'sources')); await writeFile(join(workspace.directory, 'sources/shared.md'), `First line\n${text}\n`);
  }
  const files = page.getByRole('region', { name: '工作区文件', exact: true });
  // A file is read in the Preview panel, which the Files tree opens it in; the address still names it.
  const preview = page.getByRole('region', { name: '文档预览', exact: true });
  // A row is named by its file alone, so a file's row is found by its path.
  const current = (path: string) => files.locator(`button[data-file-path="${path}"]`);
  // Sessions are created and named through the Host API, so none of them starts a Run or sends the
  // fixture's agent anything. Opening one through the browser carries the routing itself: a
  // different Workspace drops the Files selection with it, the same Workspace keeps it.
  async function create(name: string, workspaceId = selection().get('workspace') ?? environment.workspace.id) {
    expect((await f.command('sessions.create', { name, workspaceId, profileId: environment.profile.id })).status).toBe(200);
    await browserRow(page, name).click();
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  }
  function selection() { return new URLSearchParams(new URL(page.url()).hash.slice(1)); }
  function expectClearedFiles() { const values = selection(); expect(values.get('workspace')).toBe(second.id); for (const key of ['directory', 'file', 'line']) expect(values.has(key)).toBe(false); expect(values.get('research.view')).toBe('keep-me'); }
  try {
    await page.goto(f.host.accessUrl); await page.evaluate(({ workspaceId }) => { location.hash = new URLSearchParams({ workspace: workspaceId, directory: 'sources', file: 'sources/shared.md', line: '2', 'research.view': 'keep-me' }).toString(); }, environment.input);
    await expect(files.getByText('AAA_WORKSPACE_SELECTED', { exact: true })).toHaveCount(0);
    // The address names a file. The right region belongs to a Session, so the first Session created here
    // keeps that link, and its tree opens the directories to it and marks its row.
    await create('First workspace session');
    await expect(current('sources/shared.md')).toHaveAttribute('aria-current', 'page');
    await create('Second workspace session', second.id); expectClearedFiles();
    // The new Session's right region is its own and opens on the start page; the link no longer names a file to open.
    await openPanel(page, '文件');
    await expect(files.getByText('BBB_WORKSPACE_SELECTED', { exact: true })).toHaveCount(0); await expect(files.getByRole('button', { name: '下载', exact: true })).toHaveCount(0);
    await current('sources').click(); await current('sources/shared.md').click();
    await page.evaluate(() => { const values = new URLSearchParams(location.hash.slice(1)); values.set('line', '2'); location.hash = values.toString(); });
    await expect(preview).toHaveAttribute('data-preview-path', 'sources/shared.md');
    await create('Same workspace session'); const same = selection(); expect(same.get('directory')).toBe('sources'); expect(same.get('file')).toBe('sources/shared.md'); expect(same.get('line')).toBe('2'); expect(same.get('research.view')).toBe('keep-me');
    // The new Session's region opens the Files tab on the file the address still names.
    await expect(current('sources/shared.md')).toHaveAttribute('aria-current', 'page'); const sessionId = same.get('session');
    // A Workspace chosen on its own keeps the Files selection that belongs to it.
    await page.evaluate(workspaceId => { const values = new URLSearchParams(location.hash.slice(1)); values.set('workspace', workspaceId); values.delete('session'); values.set('createSession', '1'); location.hash = values.toString(); }, second.id);
    await expect(heroRegion(page)).toBeVisible(); const sameWorkspace = selection(); expect(sameWorkspace.get('file')).toBe('sources/shared.md'); expect(sameWorkspace.get('directory')).toBe('sources'); expect(sameWorkspace.get('line')).toBe('2'); expect(sameWorkspace.get('research.view')).toBe('keep-me');
    await browserRow(page, 'Same workspace session').click(); await expect(page.getByRole('heading', { name: 'Same workspace session', exact: true })).toBeVisible();
    await page.evaluate(workspaceId => { const values = new URLSearchParams(location.hash.slice(1)); values.set('workspace', workspaceId); location.hash = values.toString(); }, environment.workspace.id);
    await expect(page.getByRole('heading', { name: '会话与所选环境不匹配', exact: true })).toBeVisible(); await page.getByRole('button', { name: '打开会话所属工作区', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Same workspace session', exact: true })).toBeVisible(); expectClearedFiles(); expect(selection().get('session')).toBe(sessionId); await expect(files.getByRole('button', { name: '下载', exact: true })).toHaveCount(0);
    // Another Workspace drops the Files selection with the Session that named it.
    await page.evaluate(workspaceId => { const values = new URLSearchParams(location.hash.slice(1)); values.set('workspace', workspaceId); values.set('createSession', '1'); for (const key of ['session', 'directory', 'file', 'line']) values.delete(key); location.hash = values.toString(); }, environment.workspace.id);
    await expect(heroRegion(page)).toBeVisible(); const firstWorkspace = selection(); expect(firstWorkspace.get('workspace')).toBe(environment.workspace.id); expect(firstWorkspace.get('research.view')).toBe('keep-me'); for (const key of ['session', 'directory', 'file', 'line']) expect(firstWorkspace.has(key)).toBe(false);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('deleting a Workspace registration leaves its Session in the 未分组 group with history intact', async ({ page }) => {
  const f = await sessionHost();
  try {
    const { input } = await sessionEnvironment(f);
    await f.command('sessions.create', input);
    await page.goto(f.host.accessUrl);
    // The Workspace row heads its group, with the Session under it.
    const row = browserRow(page, 'Notes');
    await expect(row).toBeVisible();
    await expect(browserRow(page, 'Research conversation')).toBeVisible();
    await expect(browser(page).getByText('未分组', { exact: true })).toHaveCount(0);

    await row.hover();
    await browser(page).getByRole('button', { name: '工作区“Notes”的操作' }).click();
    const menu = page.getByRole('menu', { name: '工作区操作' });
    await menu.getByRole('menuitem', { name: '删除工作区…' }).click();
    const dialog = page.getByRole('dialog', { name: '删除工作区' });
    // The confirmation names the Workspace and states the retention boundary; its button is the destructive one.
    await expect(dialog).toContainText('将把“Notes”从工作区列表中移除。文件夹与会话记录会保留，其会话将显示在“未分组”下。');
    await dialog.getByRole('button', { name: '删除工作区', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row).toHaveCount(0);

    // The Session trails in the 未分组 group: visible and openable, with no way to start a Session there.
    const ungrouped = browser(page).locator('[data-workspace-group="ungrouped"]');
    await expect(ungrouped.getByRole('treeitem', { name: '未分组', exact: true })).toBeVisible();
    await expect(ungrouped.getByRole('treeitem', { name: 'Research conversation', exact: true })).toBeVisible();
    await expect(ungrouped.getByRole('button', { name: /新建会话/ })).toHaveCount(0);
    const overview = await (await f.query()).json();
    expect(overview.sessions).toHaveLength(1);
    expect(overview.sessions[0].session.workspace.name).toBe('Notes');
    expect(overview.sessions[0].session.status).toBe('open');
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('the row ··· menu pins and copies the session id, and the watermark expands stepwise', async ({ page }) => {
  const f = await sessionHost();
  try {
    const { workspace, profile } = await sessionEnvironment(f);
    for (let index = 0; index < 12; index++) await f.command('sessions.create', { name: `Conversation ${String(index + 1).padStart(2, '0')}`, workspaceId: workspace.id, profileId: profile.id });
    await page.goto(f.host.accessUrl);
    await page.evaluate(({ workspaceId }) => { location.hash = new URLSearchParams({ workspace: workspaceId, createSession: '1' }).toString(); }, { workspaceId: workspace.id });
    const rows = browser(page);
    const rowOf = (name: string) => rows.locator(`[data-session-row]`, { hasText: name }).first();

    // Watermark: five rows at first; +5 per press, and the last press reveals the remainder.
    await expect(rows.locator('[data-session-row]')).toHaveCount(5);
    await rows.getByRole('button', { name: '展开其余 7 个会话', exact: true }).click();
    await expect(rows.locator('[data-session-row]')).toHaveCount(10);
    await rows.getByRole('button', { name: '展开其余 2 个会话', exact: true }).click();
    await expect(rows.locator('[data-session-row]')).toHaveCount(12);
    await rows.getByRole('button', { name: '收起', exact: true }).click();
    await expect(rows.locator('[data-session-row]')).toHaveCount(5);

    // The row actions collapsed into one ··· menu: pin, rename, copy id, handoff.
    // Rows run newest first, so the visible top row is Conversation 12.
    const first = rowOf('Conversation 12');
    await first.hover();
    await first.getByRole('button', { name: '会话“Conversation 12”的操作' }).click();
    const menu = page.getByRole('menu', { name: '会话操作' });
    await expect(menu.getByRole('menuitem', { name: '置顶' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: '重命名…' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: '复制会话 ID' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: '交接到新会话…' })).toBeVisible();
    await menu.getByRole('menuitem', { name: '置顶' }).click();
    await expect(rowOf('Conversation 12').getByRole('img', { name: '已置顶' })).toBeVisible();
    expect((await (await f.query()).json()).sessions.find((entry: { session: { name: string; pinned?: boolean } }) => entry.session.name === 'Conversation 12').session.pinned).toBe(true);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('the create form picks a Workspace through a searchable menu', async ({ page }) => {
  const f = await sessionHost();
  try {
    // Sending creates the Session and starts its Run, so the controlled agent must answer the handshake.
    await writeFile(join(f.directory, 'controlled-agent.mjs'), answeringAgent);
    const { workspace } = await sessionEnvironment(f);
    const other = join(f.directory, 'Other');
    await mkdir(other, { recursive: true });
    await f.command('workspace.create', { workspace: { name: 'Other', directory: other } });
    await page.goto(f.host.accessUrl);
    const rail = page.getByRole('complementary', { name: '工作台侧栏', exact: true });
    await rail.getByRole('button', { name: '新建会话', exact: true }).click();
    const hero = heroRegion(page);
    const trigger = workspaceChip(page);
    await trigger.click();
    // Two Workspaces open: the menu carries a search field above both rows and 添加工作区… pinned below them.
    const menu = page.getByRole('menu', { name: '选择工作区', exact: true });
    const search = page.getByRole('searchbox', { name: '搜索工作区' });
    await expect(search).toBeVisible();
    await expect(menu.getByRole('menuitemradio', { name: /Notes/ })).toBeVisible();
    await expect(menu.getByRole('menuitemradio', { name: /Other/ })).toBeVisible();
    await expect(menu.getByRole('menuitemradio', { name: '添加工作区…', exact: true })).toBeVisible();
    await search.fill('oth');
    await expect(menu.getByRole('menuitemradio', { name: /Notes/ })).toHaveCount(0);
    // Enter picks the first result; the chip shows the choice and the path beside the composer.
    await page.keyboard.press('Enter');
    await expect(menu).toHaveCount(0);
    await expect(trigger).toContainText('Other');
    await expect(hero.getByText(await realpath(other), { exact: true })).toBeVisible();
    // With a Workspace the card is a composer again, and the message names the Session.
    const input = hero.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('Picked');
    await pickAgentType(page, 'Controlled Agent');
    await hero.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Picked', exact: true })).toBeVisible();
    expect(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('workspace')).toBeTruthy();
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});
