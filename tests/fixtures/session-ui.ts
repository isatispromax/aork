import { expect, type Locator, type Page } from '@playwright/test';
import { openMenu } from './menu.js';
import { openSettings } from './settings.js';

/** Locators and interactions of the redesigned new-Session hero and the Session page. Every
 * helper only locates and acts — the expectations stay in the spec that calls it. */

/** The hero of a new Session: the centred region inside the workbench main. */
export function heroRegion(page: Page): Locator {
    return page.getByRole('main').getByRole('region', { name: '新建会话', exact: true });
}

/** The Workspace chip of the hero toolbar: named 选择工作区 and opens a menu (the card trigger
 * below carries the same name, so this one is told apart by `aria-haspopup`). */
export function workspaceChip(page: Page): Locator {
    return page.getByRole('button', { name: '选择工作区', exact: true }).and(page.locator('[aria-haspopup="menu"]'));
}

/** The dashed composer card that acts as the Workspace picker while nothing is chosen: same
 * name as the chip, so it is told apart by its card root. */
export function heroCardTrigger(page: Page): Locator {
    return page.locator('[data-composer-card]').getByRole('button', { name: '选择工作区', exact: true });
}

/** Picks a Workspace through the chip: chip button → `选择工作区` menu → its `menuitemradio`.
 * From two Workspaces on, the menu offers a `搜索工作区` searchbox, and `添加工作区…` sits in
 * its footer. */
export async function pickWorkspace(page: Page, name: string): Promise<void> {
    await workspaceChip(page).click();
    await page.getByRole('menu', { name: '选择工作区', exact: true }).getByRole('menuitemradio', { name }).click();
}

/** Opens the Agent type menu of the hero toolbar and returns it: chip button → `选择 Agent
 * 类型` menu, one row per Agent type, one further row per saved Profile of a type. */
export async function openAgentTypeMenu(page: Page): Promise<Locator> {
    await page.getByRole('button', { name: '选择 Agent 类型', exact: true }).click();
    return page.getByRole('menu', { name: '选择 Agent 类型', exact: true });
}

/** Chooses an Agent type: a type with a single configuration (or none) is selected by its own
 * row; a type with several saved Profiles is selected by its row named `类型 · 配置名`. Rows
 * are `menuitemradio` while something is chosen and `menuitem` otherwise. */
export async function pickAgentType(page: Page, type: string, configuration?: string): Promise<void> {
    const menu = await openAgentTypeMenu(page);
    await menu.locator('[role="menuitemradio"], [role="menuitem"]').filter({ hasText: configuration ? `${type} · ${configuration}` : type }).click();
}

/** Opens the composer's ＋ panel and returns its `添加上下文` dialog. */
export async function openAddContext(page: Page): Promise<Locator> {
    await page.getByRole('button', { name: '添加上下文', exact: true }).click();
    return page.getByRole('dialog', { name: '添加上下文', exact: true });
}

/** The ＋ panel places itself against the height it has when it opens; content that grows
 * afterwards (the file list, the Session's tools once their disclosure expands) is not
 * re-measured, so the panel can stretch past the viewport bottom with nothing left to scroll.
 * A window-resize event asks it to place again against the height it now has. Call it after
 * the panel's content grew and before pressing controls near its end. */
export async function refitAddContext(page: Page): Promise<void> {
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
}

/** Adds one Workspace file as input context: its option inside the panel's `工作区文件`
 * list joins the input on click. The panel must already be open (see openAddContext). */
export async function addWorkspaceFile(page: Page, path: string): Promise<void> {
    const dialog = page.getByRole('dialog', { name: '添加上下文', exact: true });
    await dialog.getByRole('listbox', { name: '工作区文件', exact: true }).getByRole('option', { name: path }).click();
}

/** Chooses one value of a Run option chip: the chip named `选项名` opens the menu of the same
 * name, and its `menuitemradio` named `取值名` applies the value. */
export async function chooseRunOption(page: Page, option: string, value: string): Promise<void> {
    await page.getByRole('button', { name: option, exact: true }).click();
    await page.getByRole('menu', { name: option, exact: true }).getByRole('menuitemradio', { name: value }).click();
}

/** Flips one boolean Run option: its chip is an `aria-pressed` toggle button, not a menu. */
export async function toggleRunOption(page: Page, option: string): Promise<void> {
    await page.getByRole('button', { name: option, exact: true }).and(page.locator('[aria-pressed]')).click();
}

/** Starts the Run of the open Session: the `启动运行` link under the composer card when it is
 * showing, otherwise the same action in the header's ··· menu. */
export async function startRun(page: Page): Promise<void> {
    const link = page.getByRole('button', { name: '启动运行', exact: true });
    if (await link.isVisible()) { await link.click(); return; }
    const menu = await openMenu(page);
    await menu.getByRole('button', { name: '启动运行', exact: true }).click();
}

/** Opens the Session's facts dialog through the header's ··· menu and returns it; the caller
 * closes it again with its `关闭` button or Escape. */
export async function openSessionDetails(page: Page): Promise<Locator> {
    const menu = await openMenu(page);
    await menu.getByRole('button', { name: '会话与运行详情…', exact: true }).click();
    return page.getByRole('dialog', { name: '会话与运行详情', exact: true });
}

/** Switches the workbench theme through the settings layer. */
export async function setTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
    await openSettings(page, '外观');
    const name = theme === 'dark' ? '月之暗面' : '月之亮面';
    await page.getByRole('dialog', { name: '设置', exact: true }).getByRole('radio', { name, exact: true }).click();
    await page.getByRole('button', { name: '返回工作台', exact: true }).click();
}

/** Whether the document keeps itself inside the viewport width; the spec asserts the value. */
export function expectNoHorizontalOverflow(page: Page): Promise<boolean> {
    return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
}

/** A finished Turn by its acceptance order: the finished article of that number. */
export function completedTurn(page: Page, order: number): Locator {
    return page.locator(`article[data-state="completed"][aria-label="轮次 ${order}"]`);
}

/** Reveals each process subgroup, opening the whole-turn work disclosure first if it exists. */
export async function revealProcessGroups(turn: Locator): Promise<void> {
    const work = turn.locator('button[data-turn-work][aria-expanded="false"]');
    if (await work.isVisible()) await work.click();
    for (const toggle of await turn.locator('[data-chat-group]:not([data-flat]) > button').all()) {
        if (await toggle.isVisible() && (await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
    }
}

/** A finished Turn, with its process rows accessible. */
export async function openProcessGroup(page: Page, order: number): Promise<Locator> {
    const turn = completedTurn(page, order);
    await expect(turn).toBeVisible();
    await revealProcessGroups(turn);
    return turn;
}
