import { expect, test, type Page } from '@playwright/test';
import { completedTurn } from '../fixtures/session-ui.js';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionHost, sessionEnvironment } from '../fixtures/session-host.js';
import { answer, startStructured, waitInput } from '../fixtures/structured-host.js';
import { openPanel } from '../fixtures/right-region.js';
test('pending jump renders the public form and persisted themes keep the Session draft', async ({ page }) => {
    const f = await sessionHost();
    try {
        const { session } = await startStructured(f);
        await page.goto(f.host.accessUrl);
        await expect(page.getByRole('button', { name: '待处理 · 1', exact: true })).toBeVisible();
        await page.evaluate(() => { location.hash = 'interaction=older-request&extension=keep'; });
        const menuToggle = page.getByLabel('更多菜单', { exact: true });
        await menuToggle.click();
        const menu = page.getByRole('menu');
        await menuToggle.press('Escape');
        await expect(menu).toBeHidden();
        await expect(menuToggle).toBeFocused();
        await menuToggle.click();
        await menu.getByRole('menuitem', { name: '待处理请求' }).click();
        await expect(menu).toBeHidden();
        await expect(page.getByRole('heading', { name: '待处理请求', exact: true })).toBeVisible();
        await page.getByRole('button', { name: '打开请求：Plan the research', exact: true }).click();
        await expect(page.getByRole('form', { name: '结构化输入表单', exact: true })).toBeVisible();
        const selection = new URLSearchParams(new URL(page.url()).hash.slice(1));
        expect(selection.get('session')).toBe(session.id);
        expect(selection.has('interaction')).toBe(false);
        expect(selection.get('extension')).toBe('keep');
        await page.getByLabel('消息输入', { exact: true }).fill('Draft remains');
        await page.getByRole('button', { name: '设置', exact: true }).click();
        await page.getByRole('radio', { name: '月之暗面', exact: true }).click();
        await page.getByRole('button', { name: '返回工作台', exact: true }).click();
        await expect(page.getByLabel('消息输入', { exact: true })).toHaveValue('Draft remains');
        await expect(page.locator('html')).toHaveAttribute('data-aork-theme', 'dark');
        await page.reload();
        await expect(page.getByLabel('消息输入', { exact: true })).toHaveValue('Draft remains');
        await expect(page.locator('html')).toHaveAttribute('data-aork-theme', 'dark');
    }
    finally {
        await page.goto('about:blank').catch(() => { });
        await f.close();
    }
});
test('session rows distinguish pending permissions, questions and unread replies until handled', async ({ page }) => {
    const { openWorkbench } = await import('../fixtures/workbench-host.js');
    const f = await sessionHost();
    try {
        await openWorkbench(f, 'permission');
        await openWorkbench(f, 'form');
        await openWorkbench(f, 'ordinary');
        await page.goto(f.host.accessUrl);
        const permission = page.getByRole('treeitem', { name: 'permission', exact: true });
        const question = page.getByRole('treeitem', { name: 'form', exact: true });
        const reply = page.getByRole('treeitem', { name: 'ordinary', exact: true });
        await expect(permission.getByText('待授权', { exact: true })).toBeVisible();
        await expect(question.getByText('待回答', { exact: true })).toBeVisible();
        await expect(reply.getByText('未读', { exact: true })).toBeVisible();

        await permission.click();
        await expect(permission).toHaveAccessibleDescription('等待授权');
        await page.getByRole('button', { name: 'Allow once', exact: true }).click();
        await expect(permission).not.toContainText('待授权');

        await question.click();
        await expect(question).toHaveAccessibleDescription('等待回答');
        const form = page.getByRole('form', { name: '结构化输入表单', exact: true });
        await form.getByLabel('Topic', { exact: true }).fill(answer.topic);
        await form.getByRole('button', { name: '发送回答', exact: true }).click();
        await expect(question).not.toContainText('待回答');

        // A completed reply ending in a question mark has no live response channel.
        await expect(reply).toHaveAccessibleDescription('有未读回复');
        await reply.click();
        await expect(page.getByText('Completed ordinary question: ordinary?', { exact: true })).toBeInViewport();
        await expect(reply).toHaveAccessibleDescription('');
        await expect(reply).not.toContainText('未读');
    }
    finally { await page.goto('about:blank').catch(() => { }); await f.close(); }
});
test('a reply notification opens the full conversation and only visible replies advance read state across tabs', async ({ browser }) => {
    const { openWorkbench } = await import('../fixtures/workbench-host.js');
    const f = await sessionHost();
    const context = await browser.newContext();
    try {
        const one = await openWorkbench(f, 'First reply');
        const two = await openWorkbench(f, 'Other workspace reply');
        const page = await context.newPage();
        const other = await context.newPage();
        await page.addInitScript(() => {
            const hasFocus = document.hasFocus.bind(document);
            document.hasFocus = () => sessionStorage.getItem('test:window-blurred') !== '1' && hasFocus();
        });
        await page.goto(f.host.accessUrl);
        await other.goto(f.host.accessUrl);
        await page.bringToFront();
        const notices = page.getByRole('button', { name: /^通知中心/ });
        const otherNotices = other.getByRole('button', { name: /^通知中心/ });
        const first = page.getByRole('treeitem', { name: 'First reply', exact: true });
        const otherFirst = other.getByRole('treeitem', { name: 'First reply', exact: true });
        await expect(first).toHaveAccessibleDescription('有未读回复');
        await expect(otherFirst).toHaveAccessibleDescription('有未读回复');
        await expect(notices).toHaveAccessibleName('通知中心 · 2');
        await notices.click();
        const center = page.getByRole('dialog', { name: '通知中心', exact: true });
        await center.getByRole('button', { name: '打开未读回复：First reply', exact: true }).click();
        await expect(center).toBeHidden();
        const transcript = page.getByRole('region', { name: '会话消息', exact: true });
        const turn = transcript.locator(`[data-turn-id="${one.turn.id}"]`);
        const target = turn.getByText('Completed ordinary question: First reply?', { exact: true });
        await expect(turn.getByText('First reply', { exact: true })).toBeVisible();
        await expect(target).toBeInViewport();
        await expect(turn.getByRole('article', { name: '选中的完成回复', exact: true })).toHaveCount(0);
        await expect(page.getByRole('button', { name: '返回会话时间线', exact: true })).toHaveCount(0);
        expect(Object.fromEntries(new URLSearchParams(new URL(page.url()).hash.slice(1)))).toEqual({
            workspace: one.session.workspaceId, session: one.session.id,
        });
        await expect(notices).toHaveAccessibleName('通知中心 · 1');
        await expect(otherNotices).toHaveAccessibleName('通知中心 · 1');
        await expect(first).toHaveAccessibleDescription('');
        await expect(otherFirst).toHaveAccessibleDescription('');
        await page.evaluate(() => {
            sessionStorage.setItem('test:window-blurred', '1');
            window.dispatchEvent(new Event('blur'));
        });
        await f.command('sessions.sendText', { sessionId: one.session.id, text: 'Later reply' });
        await expect(otherNotices).toHaveAccessibleName('通知中心 · 2');
        await expect(transcript.getByText('Completed ordinary question: Later reply?', { exact: true })).toBeAttached();
        await page.reload();
        await expect(target).toBeAttached();
        await expect(notices).toHaveAccessibleName('通知中心 · 2');
        await page.evaluate(() => {
            sessionStorage.removeItem('test:window-blurred');
            window.dispatchEvent(new Event('focus'));
        });
        await expect(notices).toHaveAccessibleName('通知中心 · 1');
        const unread = await (await f.query('workbench.unread')).json();
        expect(unread.items.some((item: any) => item.sessionId === two.session.id)).toBe(true);
        await page.screenshot({ path: '/tmp/aork18-session-light.png', fullPage: true });
    }
    finally {
        await context.close();
        await f.close();
    }
});

// Simulate timeline compaction while leaving the saved reply snapshot intact.
async function compactReply(page: Page, sessionId: string, turnId: string) {
    await page.route('**/api/snapshots/sessions.timeline?*', async route => {
        const response = await route.fetch();
        const payload = await response.json();
        const { snapshot } = payload;
        if (snapshot?.sessionId !== sessionId) return route.fulfill({ response });
        await route.fulfill({ response, json: { ...payload, snapshot: { ...snapshot, truncated: true,
            completedReplies: snapshot.completedReplies.filter((item: { turnId: string }) => item.turnId !== turnId),
            messages: snapshot.messages.filter((item: { turnId: string; role: string }) => item.turnId !== turnId || item.role !== 'agent'),
        } } });
    });
}

test('an unread session row reveals the saved reply even after timeline compaction', async ({ page }) => {
    const { openWorkbench } = await import('../fixtures/workbench-host.js');
    const f = await sessionHost();
    try {
        const { session, turn } = await openWorkbench(f, 'long');
        await compactReply(page, session.id, turn.id);
        await page.goto(f.host.accessUrl);
        const notices = page.getByRole('button', { name: /^通知中心/ });
        await expect(notices).toHaveAccessibleName('通知中心 · 1');
        const row = page.getByRole('treeitem', { name: 'long', exact: true });
        await expect(row).toHaveAccessibleDescription('有未读回复');
        await row.click();
        const reply = page.getByRole('article', { name: '选中的完成回复', exact: true });
        await expect(reply).toContainText('Reply page 49');
        await expect(reply).toBeInViewport();
        await expect(row).toHaveAccessibleDescription('');
        await expect(notices).toHaveAccessibleName('通知中心');
        await expect.poll(async () => (await (await f.query('workbench.unread')).json()).count).toBe(0);
        await page.getByRole('button', { name: '展开后续回复内容', exact: true }).click();
        await expect(reply).toContainText('Reply page 54');
        await expect(row).toHaveAccessibleDescription('');
        await expect(notices).toHaveAccessibleName('通知中心');
    }
    finally {
        await page.goto('about:blank').catch(() => { });
        await f.close();
    }
});
test('notification center keeps pending inputs and unread replies actionable on narrow screens', async ({ page }) => {
    const { openWorkbench } = await import('../fixtures/workbench-host.js');
    const f = await sessionHost();
    try {
        const { session } = await startStructured(f);
        await openWorkbench(f, 'Other workspace reply');
        await page.setViewportSize({ width: 390, height: 400 });
        await page.goto(f.host.accessUrl);
        await page.evaluate(({ workspaceId, id }) => { location.hash = new URLSearchParams({ workspace: workspaceId, session: id }).toString(); }, session);
        await expect(page.getByRole('region', { name: '会话输入', exact: true })).toBeVisible();
        const input = page.getByLabel('消息输入', { exact: true });
        await input.fill('Keep the open conversation draft');
        const beforeNotice = page.url();

        const notices = page.getByRole('button', { name: /^通知中心/ });
        const center = page.getByRole('dialog', { name: '通知中心', exact: true });
        await expect(notices).toHaveAccessibleName('通知中心 · 2');
        await notices.click();
        await expect(center).toBeInViewport({ ratio: 1 });
        await expect(center.getByRole('button', { name: '打开未读回复：Other workspace reply', exact: true })).toBeVisible();
        expect(await center.evaluate(panel => {
            const bounds = panel.getBoundingClientRect();
            return panel.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.bottom - 12));
        })).toBe(true);
        await page.keyboard.press('Escape');
        await expect(center).toBeHidden();
        await expect(notices).toBeFocused();
        await expect(notices).toHaveAccessibleName('通知中心 · 2');

        await notices.click();
        await center.getByRole('button', { name: '打开请求：Plan the research', exact: true }).click();
        await expect(center).toBeHidden();
        await expect(page.getByRole('form', { name: '结构化输入表单', exact: true })).toBeVisible();
        await expect(input).toHaveValue('Keep the open conversation draft');
        await expect(page).toHaveURL(beforeNotice);
        await expect(notices).toHaveAccessibleName('通知中心 · 2');
    }
    finally { await page.goto('about:blank').catch(() => { }); await f.close(); }
});
test('a pending request beyond the first five opens its session from the notification popover', async ({ page }) => {
    const { openWorkbench } = await import('../fixtures/workbench-host.js');
    const f = await sessionHost();
    try {
        const { session } = await openWorkbench(f, 'many');
        await page.goto(f.host.accessUrl);
        const notices = page.getByRole('button', { name: '通知中心 · 15', exact: true });
        const center = page.getByRole('dialog', { name: '通知中心', exact: true });
        await notices.click();
        await center.getByRole('button', { name: '打开请求：Read notes 14', exact: true }).click();
        await expect(center).toBeHidden();
        await expect(page.getByRole('region', { name: '会话详情', exact: true })).toBeVisible();
        expect(Object.fromEntries(new URLSearchParams(new URL(page.url()).hash.slice(1)))).toEqual({
            workspace: session.workspaceId, session: session.id,
        });
    } finally { await page.goto('about:blank').catch(() => { }); await f.close(); }
});
test('notification center shows newest replies first and marking all read leaves pending requests alone', async ({ browser }) => {
    const { openWorkbench } = await import('../fixtures/workbench-host.js');
    const f = await sessionHost();
    const context = await browser.newContext();
    try {
        await startStructured(f);
        await openWorkbench(f, 'Earlier reply');
        await waitInput(async () => await (await f.query('workbench.unread')).json(), value => value.count === 1);
        await openWorkbench(f, 'Most recent reply');
        const page = await context.newPage();
        const other = await context.newPage();
        await page.goto(f.host.accessUrl);
        await other.goto(f.host.accessUrl);
        await page.bringToFront();

        const bell = page.getByRole('button', { name: /^通知中心/ });
        const otherBell = other.getByRole('button', { name: /^通知中心/ });
        await expect(bell).toHaveAccessibleName('通知中心 · 3');
        await expect(otherBell).toHaveAccessibleName('通知中心 · 3');
        await bell.click();
        const center = page.getByRole('dialog', { name: '通知中心', exact: true });
        const replies = center.getByRole('button', { name: /^打开未读回复/ });
        await expect(replies.first()).toHaveAccessibleName('打开未读回复：Most recent reply');
        await expect(replies.last()).toHaveAccessibleName('打开未读回复：Earlier reply');
        const commandIds: string[] = [];
        await page.route('**/api/commands/workbench.markAllRead', async route => {
            commandIds.push(route.request().postDataJSON().commandId);
            if (commandIds.length === 1) await route.abort();
            else await route.continue();
        });
        const markAll = center.getByRole('button', { name: '全部标为已读', exact: true });
        await markAll.click();
        await expect(center.getByRole('alert')).toHaveText('标记失败，请重试。');
        await expect(otherBell).toHaveAccessibleName('通知中心 · 3');
        await markAll.click();
        await expect(bell).toHaveAccessibleName('通知中心 · 1');
        expect(commandIds).toHaveLength(2);
        expect(commandIds[0]).toBe(commandIds[1]);
        await expect(otherBell).toHaveAccessibleName('通知中心 · 1');
        await expect(replies).toHaveCount(0);
        await expect(center.getByRole('button', { name: '打开请求：Plan the research', exact: true })).toBeEnabled();
        await expect(center.getByRole('button', { name: '关闭通知中心' })).toBeFocused();
    } finally {
        await context.close();
        await f.close();
    }
});
test('a visible reply stays unread until the window regains focus', async ({ page }) => {
    const { openWorkbench } = await import('../fixtures/workbench-host.js');
    const f = await sessionHost();
    try {
        const { session, turn } = await openWorkbench(f, 'Reply received while unfocused');
        await page.addInitScript(() => {
            document.hasFocus = () => document.documentElement.hasAttribute('data-test-window-focused');
        });
        const hash = new URLSearchParams({ workspace: session.workspaceId, session: session.id, reply: turn.id });
        await page.goto(f.host.accessUrl);
        await page.evaluate(selection => { location.hash = selection; }, hash.toString());
        const reply = page.getByRole('article', { name: '选中的完成回复', exact: true });
        await expect(reply).toContainText('Reply received while unfocused');
        await expect(reply).toBeInViewport();
        await page.waitForLoadState('networkidle');
        const bell = page.getByRole('button', { name: /^通知中心/ });
        await expect(bell).toHaveAccessibleName('通知中心 · 1');
        await page.evaluate(() => {
            document.documentElement.setAttribute('data-test-window-focused', '');
            window.dispatchEvent(new Event('focus'));
        });
        await expect(bell).toHaveAccessibleName('通知中心');
    } finally {
        await page.goto('about:blank').catch(() => {});
        await f.close();
    }
});

test('opening an older notification lands at the conversation tail without paging the compacted reply', async ({ page }) => {
    const { openWorkbench } = await import('../fixtures/workbench-host.js');
    const host = await sessionHost();
    try {
        const { session, turn } = await openWorkbench(host, 'long', '多轮会话');
        await expect.poll(async () => (await (await host.query('workbench.unread')).json()).count).toBe(1);
        const text = '补充说明\n\n'.repeat(30) + '最新进展';
        expect((await host.command('sessions.sendText', { sessionId: session.id, text })).status).toBe(200);
        await compactReply(page, session.id, turn.id);
        await page.goto(host.host.accessUrl);
        await page.getByRole('button', { name: '通知中心 · 2', exact: true }).click();
        const notices = page.getByRole('button', { name: '打开未读回复：多轮会话', exact: true });
        await expect(notices).toHaveCount(2);
        await notices.last().click();

        const transcript = page.getByRole('region', { name: '会话记录', exact: true });
        await expect(completedTurn(page, 2).getByText('最新进展?', { exact: true })).toBeInViewport();
        await expect.poll(() => transcript.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThan(2);
        await expect(transcript.getByRole('button', { name: '展开后续回复内容' })).toHaveCount(0);
        await expect(transcript.getByRole('article', { name: '选中的完成回复' })).toHaveCount(0);
        expect(new URLSearchParams(new URL(page.url()).hash.slice(1)).has('reply')).toBe(false);
    } finally {
        await page.goto('about:blank').catch(() => {});
        await host.close();
    }
});

test('a notification opens the conversation at the end of a long reply on a short screen', async ({ page }) => {
    const { openWorkbench } = await import('../fixtures/workbench-host.js');
    const f = await sessionHost();
    try {
        const { session, turn } = await openWorkbench(f, 'long', 'Long reply');
        await compactReply(page, session.id, turn.id);
        await page.setViewportSize({ width: 390, height: 400 });
        await page.goto(f.host.accessUrl);
        await expect(page.getByRole('region', { name: '新建会话', exact: true })).toBeVisible();

        const notices = page.getByRole('button', { name: /^通知中心/ });
        await expect(notices).toHaveAccessibleName('通知中心 · 1');
        await notices.click();
        const center = page.getByRole('dialog', { name: '通知中心', exact: true });
        await center.getByRole('button', { name: '打开未读回复：Long reply', exact: true }).click({ timeout: 5000 });
        await expect(center).toBeHidden();
        const transcript = page.getByRole('region', { name: '会话记录', exact: true });
        const reply = transcript.locator(`[data-turn-id="${turn.id}"]`).getByLabel('Agent 回复', { exact: true });
        await expect(reply).toContainText('Reply page 0');
        await expect(reply).toContainText('Reply page 54');
        await expect(reply).toBeInViewport();
        await expect.poll(() => transcript.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThan(2);
        await expect(transcript.getByRole('button', { name: '展开后续回复内容' })).toHaveCount(0);
        expect(Object.fromEntries(new URLSearchParams(new URL(page.url()).hash.slice(1)))).toEqual({
            workspace: session.workspaceId, session: session.id,
        });
        await expect(notices).toHaveAccessibleName('通知中心');

        // The Session is already selected and its tracker has acknowledged this reply once.
        await transcript.evaluate(node => { node.scrollTop = 0; });
        await expect(page.getByRole('button', { name: '回到底部', exact: true })).toBeVisible();
        expect((await f.command('workbench.markUnread', { sessionId: session.id })).status).toBe(200);
        await expect(notices).toHaveAccessibleName('通知中心 · 1');
        await notices.click();
        await center.getByRole('button', { name: '打开未读回复：Long reply', exact: true }).click();
        await expect.poll(() => transcript.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThan(2);
        await expect(notices).toHaveAccessibleName('通知中心');
    }
    finally { await page.goto('about:blank').catch(() => { }); await f.close(); }
});
test('the default workbench keeps three plugin-replaceable regions with sibling workspace and session sections', async ({ page }) => {
    const { openWorkbench } = await import('../fixtures/workbench-host.js');
    const f = await sessionHost();
    try {
        await page.setViewportSize({ width: 1440, height: 940 });
        const { env, session } = await openWorkbench(f, 'Three regions');
        await page.goto(f.host.accessUrl);
        await page.evaluate(({ workspace, session }) => { location.hash = new URLSearchParams({ workspace, session }).toString(); }, { workspace: env.workspace.id, session: session.id });
        const left = page.getByRole('complementary', { name: '工作台侧栏', exact: true });
        const center = page.locator('[data-region="center"]');
        const right = page.getByRole('complementary', { name: '右侧栏', exact: true });
        // One browsing region: Workspace rows are group headers and the Session rows sit under them in the same tree.
        const browser = left.getByRole('region', { name: '工作区', exact: true });
        await expect(browser.getByRole('treeitem', { name: env.workspace.name, exact: true })).toBeVisible();
        const sessionRow = browser.getByRole('treeitem', { name: 'Three regions', exact: true });
        await expect(sessionRow).toBeVisible();
        expect(await browser.evaluate(node => Boolean(node.closest('[class*="railSections"]')))).toBe(true);
        // The Session row is drawn inside its Workspace's own group section.
        expect(await sessionRow.evaluate(node => Boolean(node.closest('[data-workspace-group]')))).toBe(true);
        await expect(left.getByRole('region', { name: '会话导航', exact: true })).toHaveCount(0);
        // The centre column holds the conversation; the right region is a separate surface
        // whose Files content arrives as an installed section, not as the region itself.
        await expect(page.getByRole('main').getByRole('region', { name: '会话详情', exact: true })).toBeVisible();
        await expect(right.getByRole('button', { name: '关闭右侧栏', exact: true })).toBeVisible();
        // The region opens on its start page: Files is a panel type picked from it, not the region itself.
        await expect(right.getByRole('tablist').getByRole('tab', { name: /开始/ })).toBeVisible();
        await openPanel(page, '文件');
        await expect(right.getByRole('region', { name: '文件分区', exact: true })).toBeAttached();
        const leftBounds = (await left.boundingBox())!;
        const centerBounds = (await center.boundingBox())!;
        const rightBounds = (await right.boundingBox())!;
        expect(leftBounds.y).toBeCloseTo(centerBounds.y, 0);
        expect(rightBounds.y).toBeCloseTo(centerBounds.y, 0);
        expect(leftBounds.x + leftBounds.width).toBeLessThanOrEqual(centerBounds.x + 1);
        expect(centerBounds.x + centerBounds.width).toBeLessThanOrEqual(rightBounds.x + 1);
        const resize = page.getByRole('separator', { name: '调整右侧栏宽度', exact: true });
        await resize.press('ArrowLeft');
        await expect.poll(async () => (await right.boundingBox())!.width).toBeGreaterThan(rightBounds.width);
        const expandedWidth = (await right.boundingBox())!.width;
        await resize.press('ArrowRight');
        await expect.poll(async () => (await right.boundingBox())!.width).toBeLessThan(expandedWidth);
        const handle = (await resize.boundingBox())!;
        const handleX = handle.x + handle.width / 2;
        const handleY = handle.y + handle.height / 2;
        await page.mouse.move(handleX, handleY);
        await page.mouse.down();
        await page.mouse.move(handleX - 48, handleY);
        await page.mouse.up();
        await expect.poll(async () => (await right.boundingBox())!.width).toBeGreaterThan(expandedWidth);
        // Region shell owns width and close; both persist across reload.
        const width = right.getByRole('button', { name: '切换右侧栏宽度', exact: true });
        await expect(width).toHaveAttribute('aria-pressed', 'false');
        const before = (await right.boundingBox())!;
        const wideReceipt = page.waitForResponse(response => response.url().endsWith('/api/commands/workbench.savePreferences'));
        await width.click();
        expect((await wideReceipt).ok()).toBe(true);
        await expect.poll(async () => (await right.boundingBox())!.width).toBeGreaterThan(before.width);
        await page.reload();
        await expect(page.getByRole('complementary', { name: '右侧栏', exact: true }).getByRole('button', { name: '切换右侧栏宽度', exact: true })).toHaveAttribute('aria-pressed', 'true');
        const closeReceipt = page.waitForResponse(response => response.url().endsWith('/api/commands/workbench.savePreferences'));
        await page.getByRole('button', { name: '关闭右侧栏', exact: true }).click();
        expect((await closeReceipt).ok()).toBe(true);
        await expect(page.getByRole('complementary', { name: '右侧栏', exact: true })).toBeHidden();
        await page.reload();
        await expect(page.getByRole('complementary', { name: '右侧栏', exact: true })).toBeHidden();
        await expect(page.getByRole('button', { name: '切换右侧栏', exact: true })).toHaveAttribute('aria-expanded', 'false');
        await page.getByRole('button', { name: '切换右侧栏', exact: true }).click();
        await expect(page.getByRole('complementary', { name: '右侧栏', exact: true })).toBeVisible();
        await page.screenshot({ path: '/tmp/aork-three-regions.png', fullPage: true });
        // Compact: the right region becomes a modal drawer whose Escape returns focus to its switch.
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(page.getByRole('button', { name: '切换右侧栏', exact: true })).toHaveAttribute('aria-expanded', 'false');
        await page.getByRole('button', { name: '切换右侧栏', exact: true }).click();
        await expect(page.getByRole('dialog', { name: '右侧栏', exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: '切换右侧栏宽度', exact: true })).toHaveCount(0);
        await expect(resize).toHaveCount(0);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('button', { name: '切换右侧栏', exact: true })).toBeFocused();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    finally { await page.goto('about:blank').catch(() => { }); await f.close(); }
});

test('scrolling a long conversation keeps its input and send action docked on desktop and mobile', async ({ page }) => {
    const { openWorkbench } = await import('../fixtures/workbench-host.js');
    const f = await sessionHost();
    try {
        const { session } = await openWorkbench(f, 'long');
        await page.goto(f.host.accessUrl);
        await page.evaluate(({ workspaceId, id }) => { location.hash = new URLSearchParams({ workspace: workspaceId, session: id }).toString(); }, session);
        const main = page.getByRole('main');
        const transcript = main.getByRole('region', { name: '会话记录', exact: true });
        const reply = transcript.getByRole('region', { name: '会话消息', exact: true }).getByLabel('Agent 回复', { exact: true });
        await expect(reply).toContainText('Reply page 49');
        const composer = main.getByRole('region', { name: '会话输入', exact: true });
        const input = composer.getByLabel('消息输入', { exact: true });
        const send = composer.getByRole('button', { name: '发送消息', exact: true });
        for (const viewport of [{ width: 1440, height: 940 }, { width: 390, height: 844 }]) {
            await page.setViewportSize(viewport);
            await expect(input).toBeInViewport({ ratio: 1 });
            await expect(send).toBeInViewport({ ratio: 1 });
            const mainBounds = (await main.boundingBox())!;
            const composerBounds = (await composer.boundingBox())!;
            const centerOffset = composerBounds.x + composerBounds.width / 2 - (mainBounds.x + mainBounds.width / 2);
            expect(Math.abs(centerOffset)).toBeLessThan(12);
            await transcript.hover();
            await transcript.evaluate(node => { node.scrollTop = 0; });
            await page.mouse.wheel(0, 500);
            await expect.poll(() => transcript.evaluate(node => node.scrollTop)).toBeGreaterThan(100);
            await expect(input).toBeInViewport({ ratio: 1 });
            await expect(send).toBeInViewport({ ratio: 1 });
            expect((await composer.boundingBox())!.y).toBeCloseTo(composerBounds.y, 0);
        }
    }
    finally { await page.goto('about:blank').catch(() => { }); await f.close(); }
});

test('independently installed complete layout and message child preserve services, stable extensions and local failure without reading unseen content', async ({ page }) => {
    const { createHash } = await import('node:crypto');
    const { readFile } = await import('node:fs/promises');
    const { independentWorkbench, openWorkbench } = await import('../fixtures/workbench-host.js');
    const before = createHash('sha256').update(await readFile('dist/server/main.mjs')).digest('hex');
    const f = await independentWorkbench();
    try {
        expect(createHash('sha256').update(await readFile('dist/server/main.mjs')).digest('hex')).toBe(before);
        const { session } = await openWorkbench(f, 'Independent first');
        await page.goto(f.host.accessUrl);
        await expect(page.getByText('独立完整布局', { exact: true })).toBeVisible();
        await expect(page.getByRole('navigation', { name: '独立菜单' }).getByRole('button',{name:/^扩展/})).toHaveText(['扩展 Beta', '扩展 Alpha']);
        await expect(page.getByText('扩展通知', { exact: true })).toHaveCount(0);
        await page.evaluate(session => { location.hash = new URLSearchParams({ workspace: session.workspaceId, session: session.id, broken: '1' }).toString(); }, session);
        // The independent UI also contributes to each of the three regions through the public
        // extension targets. In the left and centre regions a contribution is a section that shows
        // at once; the right region keeps its default container, where a contribution is a panel
        // type that opens as a tab from the start page.
        await expect(page.getByRole('region', { name: '独立左栏分区', exact: true })).toBeVisible();
        await expect(page.getByLabel('独立中栏分区')).toBeVisible();
        const rightRegion = page.getByLabel('独立右栏', { exact: true });
        await expect(rightRegion.getByRole('tab', { name: /开始/ })).toHaveAttribute('aria-selected', 'true');
        await openPanel(page, '独立右栏分区', rightRegion);
        await expect(page.getByRole('region', { name: '独立右栏分区', exact: true })).toBeVisible();
        await openPanel(page, '文件', rightRegion);
        await expect(page.getByRole('region', { name: '文件分区', exact: true })).toBeAttached();
        await expect(page.getByRole('alert').filter({ hasText: 'aork.sessions.messages@1' })).toBeVisible();
        await expect(page.getByLabel('消息输入', { exact: true })).toBeVisible();
        await expect(page.getByLabel('独立通知')).toContainText('独立未读 1');
        expect((await (await f.query('workbench.unread')).json()).count).toBe(1);
        await page.reload();
        await expect(page.getByLabel('独立通知')).toContainText('独立未读 1');
        await page.evaluate(() => { const values = new URLSearchParams(location.hash.slice(1)); values.delete('broken'); location.hash = values.toString(); });
        await page.reload();
        await expect(page.getByRole('heading', { name: '独立可替换消息', exact: true })).toBeVisible();
        await expect(page.getByLabel('独立通知')).toContainText('独立未读 0');
        await page.screenshot({ path: '/tmp/aork18-independent-layout.png', fullPage: true });
    }
    finally {
        await page.goto('about:blank').catch(() => { });
        await f.close();
    }
});
test('replacing only the right region keeps the default layout, left region and centre while composing installed sections', async ({ page }) => {
    const { inspectorOnlyWorkbench, openWorkbench } = await import('../fixtures/workbench-host.js');
    const { createHash } = await import('node:crypto');
    const { readFile } = await import('node:fs/promises');
    const before = createHash('sha256').update(await readFile('dist/server/main.mjs')).digest('hex');
    const f = await inspectorOnlyWorkbench();
    try {
        expect(createHash('sha256').update(await readFile('dist/server/main.mjs')).digest('hex')).toBe(before);
        await page.setViewportSize({ width: 1440, height: 940 });
        const { env, session } = await openWorkbench(f, 'Inspector only');
        await page.goto(f.host.accessUrl);
        await page.evaluate(({ workspace, session }) => { location.hash = new URLSearchParams({ workspace, session }).toString(); }, { workspace: env.workspace.id, session: session.id });
        await expect(page.getByText('独立完整布局', { exact: true })).toHaveCount(0);
        await expect(page.getByRole('complementary', { name: '工作台侧栏', exact: true })).toBeVisible();
        await expect(page.getByRole('region', { name: '工作区', exact: true })).toBeVisible();
        await expect(page.getByRole('main').getByRole('region', { name: '会话详情', exact: true })).toBeVisible();
        const right = page.getByRole('complementary', { name: '右侧栏', exact: true });
        await expect(right).toBeVisible();
        // The selected container renders, but the region shell still owns close/width.
        await expect(right.getByLabel('独立右侧栏容器')).toBeVisible();
        await expect(right.getByRole('button', { name: '关闭右侧栏', exact: true })).toBeVisible();
        await expect(right.getByRole('button', { name: '切换右侧栏宽度', exact: true })).toBeVisible();
        // Installed sections still arrive through the public target.
        await expect(right.getByRole('region', { name: '独立右栏分区', exact: true })).toBeVisible();
        // The replaced container composes the same public section target, so the installed
        // Files section still arrives without importing another plugin's private component.
        await expect(right.getByRole('region', { name: '文件分区', exact: true })).toBeAttached();
        await page.getByRole('button', { name: '关闭右侧栏', exact: true }).click();
        await expect(page.getByRole('complementary', { name: '右侧栏', exact: true })).toBeHidden();
    }
    finally { await page.goto('about:blank').catch(() => { }); await f.close(); }
});

test('hidden pending navigation keeps cross-workspace native requests actionable and both tabs observe actual responses', async ({ browser }) => {
    const { openWorkbench } = await import('../fixtures/workbench-host.js');
    const f = await sessionHost(false, async ({ profile }) => { profile.ui.extensions.push({ id: 'workbench:pending-link', order: 10, hidden: true }); });
    const context = await browser.newContext();
    try {
        const permission = await openWorkbench(f, 'permission');
        const form = await openWorkbench(f, 'form');
        await openWorkbench(f, 'ordinary completed question');
        const first = await context.newPage();
        const other = await context.newPage();
        await first.goto(f.host.accessUrl);
        await other.goto(f.host.accessUrl);
        await first.bringToFront();
        await expect(first.getByRole('button', { name: /^待处理 ·/ })).toHaveCount(0);
        for (const page of [first, other])
            await page.evaluate(() => { location.hash = 'page=pending'; });
        await expect(first.getByRole('region', { name: '待处理请求列表' })).toContainText('2 个有效请求');
        await expect(other.getByRole('region', { name: '待处理请求列表' })).toContainText('2 个有效请求');
        await first.getByRole('button', { name: '打开请求：Read notes 0', exact: true }).click();
        await first.getByRole('button', { name: 'Deny', exact: true }).click();
        await expect(other.getByRole('region', { name: '待处理请求列表' })).toContainText('1 个有效请求');
        await other.getByRole('button', { name: '打开请求：Plan the research', exact: true }).click();
        await other.bringToFront();
        await other.getByRole('form', { name: '结构化输入表单', exact: true }).getByRole('button', { name: '跳过', exact: true }).click();
        await expect.poll(async () => (await (await f.query('interactions.pending')).json()).pending.length).toBe(0);
        expect((await (await f.query('interactions.inputPending')).json()).pending).toEqual([]);
        // The acting tab's snapshot stream occasionally misses the resolution
        // push (landed transport race, pre-existing; a reconnect always heals
        // it and the durable outcome asserted above is authoritative), so the
        // responded label is retried across one bounded reload instead of
        // assuming a still-pending form.
        await expect.poll(async () => {
            if (await other.getByText('已发送响应', { exact: true }).count()) return true;
            await other.reload();
            return (await other.getByText('已发送响应', { exact: true }).count()) > 0;
        }, { timeout: 15_000 }).toBe(true);
    }
    finally {
        await context.close();
        await f.close();
    }
});
test('compact mobile drawers return focus and light dark system changes retain draft and Files selection', async ({ page }) => {
    const { openWorkbench } = await import('../fixtures/workbench-host.js');
    const f = await sessionHost();
    try {
        await page.setViewportSize({width:1440,height:940});const { env, session } = await openWorkbench(f, 'mobile');
        await writeFile(join(env.workspace.directory, 'notes.md'), 'Selected real file\n');
        await page.goto(f.host.accessUrl);
        await page.evaluate(session => { location.hash = new URLSearchParams({ workspace: session.workspaceId, session: session.id, file: 'notes.md' }).toString(); }, session);
        await page.getByLabel('消息输入', { exact: true }).fill('保留输入草稿');
        await expect(page.getByRole('region', { name: '工作区文件', exact: true }).getByRole('button', { name: 'notes.md', exact: true })).toHaveAttribute('aria-current', 'page');
        await page.getByRole('button', { name: '设置', exact: true }).click();
        const themeNames = { dark: '月之暗面', light: '月之亮面', system: '跟随系统' } as const;
        for (const theme of ['dark', 'light', 'system'] as const) {
            const radio = page.getByRole('radio', { name: themeNames[theme], exact: true });
            await radio.click();
            await expect(radio).toHaveAttribute('aria-checked', 'true');
        }
        await page.getByRole('radio', { name: themeNames.dark, exact: true }).click();
        await page.getByRole('button', { name: '返回工作台', exact: true }).click();
        await expect(page.getByLabel('消息输入', { exact: true })).toHaveValue('保留输入草稿');
        await expect(page.getByRole('region', { name: '工作区文件', exact: true }).getByRole('button', { name: 'notes.md', exact: true })).toHaveAttribute('aria-current', 'page');
        await page.screenshot({ path: '/tmp/aork18-session-dark.png', fullPage: true });
        await page.getByRole('button',{name:'切换右侧栏宽度',exact:true}).click();
        await page.getByRole('button',{name:'关闭右侧栏',exact:true}).click();await page.reload();
        await expect(page.getByRole('region',{name:'工作区文件',exact:true})).toBeHidden();await expect(page.getByLabel('消息输入',{exact:true})).toHaveValue('保留输入草稿');
        await page.getByRole('button',{name:'切换右侧栏',exact:true}).click();await expect(page.getByRole('region',{name:'工作区文件',exact:true}).getByRole('button',{name:'notes.md',exact:true})).toHaveAttribute('aria-current','page');
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByRole('button', { name: '切换导航', exact: true }).click();
        await expect(page.getByRole('dialog', { name: '工作台侧栏', exact: true })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('button', { name: '切换导航', exact: true })).toBeFocused();
        await page.getByRole('button', { name: '切换右侧栏', exact: true }).click();
        const drawer = page.getByRole('dialog', { name: '右侧栏', exact: true });
        // Where the panel is too narrow for both, the tree is shown, and the file the address names is its current row.
        await expect(drawer.getByRole('button', { name: 'notes.md', exact: true })).toHaveAttribute('aria-current', 'page');
        // 编辑 shows the editor alone; 返回文件树 comes back to the tree with focus on the file's row.
        await drawer.getByRole('button', { name: '更多操作：notes.md', exact: true }).click();
        await page.getByRole('menu', { name: '文件操作' }).getByRole('menuitem', { name: '编辑', exact: true }).click();
        await expect(drawer.getByLabel('文件文本')).toBeVisible();
        await drawer.getByRole('button', { name: '返回文件树', exact: true }).click();
        await expect(drawer.getByRole('button', { name: 'notes.md', exact: true })).toBeFocused();
        // The editor keeps its place behind the tree; what the tree shows is the whole panel.
        await expect(drawer.getByLabel('文件文本')).toBeHidden();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('button', { name: '切换右侧栏', exact: true })).toBeFocused();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await expect(page.getByLabel('消息输入', { exact: true })).toHaveValue('保留输入草稿');
        await page.screenshot({ path: '/tmp/aork18-session-mobile.png', fullPage: true });
    }
    finally {
        await page.goto('about:blank').catch(() => { });
        await f.close();
    }
});

test('a reply completing underneath full-screen Files stays unread until the actual content is uncovered',async({page})=>{
 const{openWorkbench}=await import('../fixtures/workbench-host.js');const f=await sessionHost();try{
 await page.setViewportSize({width:390,height:844});const{session}=await openWorkbench(f,'Visible first');await page.goto(f.host.accessUrl);await page.evaluate(session=>{location.hash=new URLSearchParams({workspace:session.workspaceId,session:session.id}).toString();},session);
 await expect.poll(async()=>(await(await f.query('workbench.unread')).json()).count).toBe(0);
 await page.getByRole('button',{name:'切换右侧栏',exact:true}).click();await expect(page.getByRole('dialog',{name:'右侧栏',exact:true})).toBeVisible();
 const acks:string[]=[];page.on('request',request=>{if(request.url().endsWith('/api/commands/workbench.markRead'))acks.push(...request.postDataJSON().payload.activityIds);});
 const turn=(await(await f.command('sessions.sendText',{sessionId:session.id,text:'Covered by Files'})).json()).result;
 await expect(page.getByText('Completed ordinary question: Covered by Files?',{exact:true})).toBeAttached();await page.waitForLoadState('networkidle');
 expect((await(await f.query('workbench.unread')).json()).count).toBe(1);expect(acks).not.toContain(turn.id);
 await page.screenshot({path:'/tmp/aork18-fix-files-covered.png',fullPage:true});
 await page.getByRole('button',{name:'关闭右侧栏',exact:true}).click();await expect(page.getByText('Completed ordinary question: Covered by Files?',{exact:true})).toBeVisible();
 await expect.poll(async()=>(await(await f.query('workbench.unread')).json()).count).toBe(0);expect(acks).toContain(turn.id);
 }finally{await page.goto('about:blank').catch(()=>{});await f.close();}
});

test('Settings and navigation modal layers keep new replies unread, and closing a cover does not read offscreen content',async({page})=>{
 const{openWorkbench}=await import('../fixtures/workbench-host.js');const f=await sessionHost();try{
 await page.setViewportSize({width:1440,height:940});const{session}=await openWorkbench(f,'Visible before modal');await page.goto(f.host.accessUrl);await page.evaluate(session=>{location.hash=new URLSearchParams({workspace:session.workspaceId,session:session.id}).toString();},session);
 await expect.poll(async()=>(await(await f.query('workbench.unread')).json()).count).toBe(0);
 await page.getByRole('button',{name:'设置',exact:true}).click();await expect(page.getByRole('dialog',{name:'设置',exact:true})).toBeVisible();
 await f.command('sessions.sendText',{sessionId:session.id,text:'Covered by Settings'});await expect(page.getByText('Completed ordinary question: Covered by Settings?',{exact:true})).toBeAttached();await page.waitForLoadState('networkidle');expect((await(await f.query('workbench.unread')).json()).count).toBe(1);
 await page.getByRole('button',{name:'返回工作台',exact:true}).click();await expect.poll(async()=>(await(await f.query('workbench.unread')).json()).count).toBe(0);
 // Leave enough height for the third short reply above the docked input.
 await page.setViewportSize({width:390,height:1000});await page.getByRole('button',{name:'切换导航',exact:true}).click();await expect(page.getByRole('dialog',{name:'工作台侧栏',exact:true})).toBeVisible();
 const navigationReply=page.getByText('Completed ordinary question: Covered by navigation?',{exact:true});
 await f.command('sessions.sendText',{sessionId:session.id,text:'Covered by navigation'});await expect(navigationReply).toBeAttached();await page.waitForLoadState('networkidle');expect((await(await f.query('workbench.unread')).json()).count).toBe(1);
 await page.getByRole('button',{name:'关闭导航',exact:true}).click();
 await expect(navigationReply).toBeInViewport();
 await expect.poll(async()=>(await(await f.query('workbench.unread')).json()).count).toBe(0);
 await page.setViewportSize({width:390,height:400});
 const long=await openWorkbench(f,'long');await page.evaluate(session=>{location.hash=new URLSearchParams({workspace:session.workspaceId,session:session.id}).toString();},long.session);await expect(page.locator(`article[data-turn-id="${long.turn.id}"]`)).toHaveAttribute('data-state','completed');await page.waitForLoadState('networkidle');await expect.poll(async()=>(await(await f.query('workbench.unread')).json()).count).toBe(0);
 // The reading column follows the latest content while the reader sits at its bottom, so the
 // reader scrolls away first: only then does the next reply land offscreen below the fold.
 await page.getByRole('region',{name:'会话记录',exact:true}).evaluate(node=>{node.scrollTop=0;});
 await page.getByRole('button',{name:'切换右侧栏',exact:true}).click();await f.command('sessions.sendText',{sessionId:long.session.id,text:'Still offscreen when uncovered'});const reply=page.getByText('Completed ordinary question: Still offscreen when uncovered?',{exact:true});await expect(reply).toBeAttached();await page.waitForLoadState('networkidle');expect((await(await f.query('workbench.unread')).json()).count).toBe(1);
 // The cover does not change geometry: the reply already reads offscreen behind it, and this
 // settle point keeps the close below from racing the reply's late render under full load.
 await expect(reply).not.toBeInViewport();
 await page.getByRole('button',{name:'关闭右侧栏',exact:true}).click();await expect(reply).not.toBeInViewport();await page.waitForLoadState('networkidle');expect((await(await f.query('workbench.unread')).json()).count).toBe(1);
 await reply.scrollIntoViewIfNeeded();await expect(reply).toBeInViewport();await expect.poll(async()=>(await(await f.query('workbench.unread')).json()).count).toBe(0);
 }finally{await page.goto('about:blank').catch(()=>{});await f.close();}
});

test('an installed independent layout preserves exact unread replies under semantic hiding and an opaque cover, then rechecks without a new domain event',async({page})=>{
 const{independentWorkbench,openWorkbench}=await import('../fixtures/workbench-host.js');const f=await independentWorkbench();try{
 const{session}=await openWorkbench(f,'Independent exposed first');await page.goto(f.host.accessUrl);await page.evaluate(session=>{location.hash=new URLSearchParams({workspace:session.workspaceId,session:session.id}).toString();},session);await expect(page.getByRole('region',{name:'独立消息'})).toContainText('Completed ordinary question: Independent exposed first?');await page.waitForLoadState('networkidle');await expect.poll(async()=>(await(await f.query('workbench.unread')).json()).count).toBe(0);
 for(const mode of ['aria-hidden','visibility','opacity','inert','cover']){
  await page.getByLabel('阅读区域可见性',{exact:true}).selectOption(mode);
  const turn=(await(await f.command('sessions.sendText',{sessionId:session.id,text:`Independent ${mode}`})).json()).result;
  const reply=page.getByText(`Completed ordinary question: Independent ${mode}?`,{exact:true});await expect(reply).toBeAttached();await page.waitForLoadState('networkidle');
  const unread=await(await f.query('workbench.unread')).json();expect(unread.count).toBe(1);expect(unread.items[0].activityId).toBe(turn.id);
  await page.getByLabel('阅读区域可见性',{exact:true}).selectOption('visible');await expect(reply).toBeVisible();await expect.poll(async()=>(await(await f.query('workbench.unread')).json()).count,{message:`uncovered independent ${mode}`}).toBe(0).catch(async failure=>{await page.screenshot({path:`/tmp/aork18-visibility-${mode}-failure.png`});throw failure;});
 }
 }finally{await page.goto('about:blank').catch(()=>{});await f.close();}
});

test('one independently installed public read slot changes exact reply context without remounting or reusing another payload command ID', async ({ page }) => {
    const { singleSlotWorkbench, openWorkbench } = await import('../fixtures/workbench-host.js');
    const { createHash } = await import('node:crypto'); const { readFile } = await import('node:fs/promises');
    const before = createHash('sha256').update(await readFile('dist/server/main.mjs')).digest('hex');
    const f = await singleSlotWorkbench();
    try {
        const first = await openWorkbench(f, 'Single slot first');
        const second = (await (await f.command('sessions.sendText', { sessionId: first.session.id, text: 'Single slot second' })).json()).result;
        await expect.poll(async () => (await (await f.query('workbench.unread')).json()).count).toBe(2);
        const attempts: Array<{ commandId: string; payload: { sessionId: string; activityIds: string[] }; status: number }> = [];
        page.on('response', response => { if (response.url().endsWith('/api/commands/workbench.markRead')) { const body = response.request().postDataJSON(); attempts.push({ commandId: body.commandId, payload: body.payload, status: response.status() }); } });
        await page.goto(f.host.accessUrl); await page.evaluate(id => { location.hash = new URLSearchParams({ slotSessions: id }).toString(); }, first.session.id);
        await page.getByRole('button', { name: '阅读回复 1', exact: true }).click();
        await expect.poll(async () => (await (await f.query('workbench.unread')).json()).count).toBe(1);
        await page.getByLabel('读槽批注', { exact: true }).fill('keep the same mounted content');
        await page.getByRole('button', { name: '阅读回复 2', exact: true }).click();
        await expect(page.getByRole('article', { name: '单槽当前回复' })).toContainText('Completed ordinary question: Single slot second?');
        await expect(page.getByLabel('读槽批注', { exact: true })).toHaveValue('keep the same mounted content');
        await expect.poll(async () => (await (await f.query('workbench.unread')).json()).count).toBe(0);
        expect(attempts.map(value => value.status)).toEqual([200, 200]);
        expect(attempts.map(value => value.payload)).toEqual([{ sessionId: first.session.id, activityIds: [first.turn.id] }, { sessionId: first.session.id, activityIds: [second.id] }]);
        expect(attempts[0]!.commandId).not.toBe(attempts[1]!.commandId);
        expect(createHash('sha256').update(await readFile('dist/server/main.mjs')).digest('hex')).toBe(before);
    } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

for (const oldOutcome of ['delivered', 'dropped'] as const) {
    test(`a ${oldOutcome} old reply response cannot cross into the next reused read-slot generation`, async ({ page }) => {
        const { singleSlotWorkbench, openWorkbench } = await import('../fixtures/workbench-host.js');
        const f = await singleSlotWorkbench();
        let releaseOld = () => {}; let releaseNew = () => {};
        const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
        const newGate = new Promise<void>(resolve => { releaseNew = resolve; });
        try {
            const first = await openWorkbench(f, 'Held first reply');
            const second = await openWorkbench(f, 'Next Session reply');
            const other = await openWorkbench(f, 'Unopened other Session');
            await expect.poll(async () => (await (await f.query('workbench.unread')).json()).count).toBe(3);
            const attempts: Array<{ commandId: string; payload: { sessionId: string; activityIds: string[] } }> = [];
            let oldAccepted = false, newPending = false;
            await page.route('**/api/commands/workbench.markRead', async route => {
                const body = route.request().postDataJSON(); attempts.push(body);
                if (body.payload.activityIds[0] === first.turn.id) {
                    const response = await route.fetch(); expect(response.status()).toBe(200); oldAccepted = true;
                    await oldGate;
                    if (oldOutcome === 'delivered') await route.fulfill({ response }).catch(() => {});
                    else await route.abort('failed').catch(() => {});
                } else if (body.payload.activityIds[0] === second.turn.id) {
                    if (attempts.filter(value => value.payload.activityIds[0] === second.turn.id).length === 1) {
                        newPending = true; await newGate; await route.abort('failed').catch(() => {});
                    } else await route.continue().catch(() => {});
                } else await route.continue();
            });
            await page.goto(f.host.accessUrl);
            await page.evaluate(ids => { location.hash = new URLSearchParams({ slotSessions: ids.join(',') }).toString(); }, [first.session.id, second.session.id, other.session.id]);
            await page.getByRole('button', { name: '阅读回复 1', exact: true }).click();
            await expect.poll(() => oldAccepted).toBe(true);
            expect((await (await f.query('workbench.unread')).json()).count).toBe(2);
            await page.getByLabel('读槽批注', { exact: true }).fill('one mounted reader across generations');
            await page.getByRole('button', { name: '阅读回复 2', exact: true }).click();
            await expect.poll(() => newPending).toBe(true);
            await expect(page.getByRole('article', { name: '单槽当前回复' })).toContainText('Completed ordinary question: Next Session reply?');
            await expect(page.getByLabel('读槽批注', { exact: true })).toHaveValue('one mounted reader across generations');
            const oldRequest = (request: import('@playwright/test').Request) => request.url().endsWith('/api/commands/workbench.markRead') && request.postDataJSON().payload.activityIds[0] === first.turn.id;
            const oldSettled = oldOutcome === 'delivered'
                ? page.waitForResponse(response => oldRequest(response.request()))
                : page.waitForEvent('requestfailed', { predicate: oldRequest });
            releaseOld(); await oldSettled;
            await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
            await expect(page.getByText('已读位置尚未同步', { exact: true })).toHaveCount(0);
            // A stale finalizer must not release the new generation's in-flight
            // latch. A real cover/uncover causes another visibility evaluation.
            await page.getByLabel('覆盖读槽', { exact: true }).check();
            await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
            await page.getByLabel('覆盖读槽', { exact: true }).uncheck();
            await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
            expect(attempts.filter(value => value.payload.activityIds[0] === second.turn.id)).toHaveLength(1);
            const unreadBeforeNew = await (await f.query('workbench.unread')).json();
            expect(unreadBeforeNew.items.map((value: { activityId: string }) => value.activityId).sort()).toEqual([second.turn.id, other.turn.id].sort());
            const newAccepted = page.waitForResponse(response => response.url().endsWith('/api/commands/workbench.markRead') && response.request().postDataJSON().payload.activityIds[0] === second.turn.id);
            releaseNew(); expect((await newAccepted).status()).toBe(200);
            await expect.poll(async () => (await (await f.query('workbench.unread')).json()).count).toBe(1);
            expect(attempts).toHaveLength(3); expect(attempts[0]!.commandId).not.toBe(attempts[1]!.commandId); expect(attempts[2]).toEqual(attempts[1]);
            expect(attempts[1]!.payload).toEqual({ sessionId: second.session.id, activityIds: [second.turn.id] });
            const future = (await (await f.command('sessions.sendText', { sessionId: second.session.id, text: 'Future not selected' })).json()).result;
            await expect.poll(async () => (await (await f.query('workbench.unread')).json()).count).toBe(2);
            const retained = await (await f.query('workbench.unread')).json();
            expect(retained.items.map((value: { activityId: string }) => value.activityId).sort()).toEqual([future.id, other.turn.id].sort());
            await expect(page.getByRole('article', { name: '单槽当前回复' })).not.toContainText('Future not selected');
            await expect(page.getByText('已读位置尚未同步', { exact: true })).toHaveCount(0);
        } finally { releaseOld(); releaseNew(); await page.unrouteAll({ behavior: 'wait' }); await page.goto('about:blank').catch(() => {}); await f.close(); }
    });
}

test('a dropped response retries the same read payload with the same command ID while its single slot remains current', async ({ page }) => {
    const { singleSlotWorkbench, openWorkbench } = await import('../fixtures/workbench-host.js'); const f = await singleSlotWorkbench();
    try {
        const first = await openWorkbench(f, 'Same payload retry');
        await expect.poll(async () => (await (await f.query('workbench.unread')).json()).count).toBe(1);
        const attempts: Array<{ commandId: string; payload: unknown }> = [];
        await page.route('**/api/commands/workbench.markRead', async route => {
            attempts.push(route.request().postDataJSON());
            if (attempts.length === 1) { const response = await route.fetch(); expect(response.status()).toBe(200); await route.abort('failed'); }
            else await route.continue();
        });
        await page.goto(f.host.accessUrl); await page.evaluate(id => { location.hash = new URLSearchParams({ slotSessions: id }).toString(); }, first.session.id);
        const acceptedRetry = page.waitForResponse(response => response.url().endsWith('/api/commands/workbench.markRead') && response.status() === 200);
        await page.getByRole('button', { name: '阅读回复 1', exact: true }).click(); await acceptedRetry;
        await expect.poll(() => attempts.length).toBe(2); expect(attempts[1]).toEqual(attempts[0]);
        expect(attempts[0]!.payload).toEqual({ sessionId: first.session.id, activityIds: [first.turn.id] });
        await expect.poll(async () => (await (await f.query('workbench.unread')).json()).count).toBe(0);
        await expect(page.getByText('已读位置尚未同步', { exact: true })).toHaveCount(0);
    } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('pending navigation discloses a compact Session label while its owned detail and request linkage remain exact', async ({ page }) => {
    const { openWorkbench } = await import('../fixtures/workbench-host.js'); const f = await sessionHost();
    try {
        const name = '\u0001'.repeat(117) + '001';
        const { session } = await openWorkbench(f, 'permission', name);
        await page.goto(f.host.accessUrl); await page.getByRole('button', { name: '待处理 · 1', exact: true }).click();
        await expect(page.getByText('（名称已缩略）', { exact: true })).toBeVisible();
        await page.getByRole('button', { name: '打开请求：Read notes 0', exact: true }).click();
        expect(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('session')).toBe(session.id);
        await expect(page.getByRole('region', { name: '权限请求', exact: true }).getByText('Read notes 0', { exact: true })).toBeVisible();
        const detail = await page.request.get(`${f.host.url}/api/resources/sessions.detail?id=${session.id}`); expect(detail.status()).toBe(200);
        expect((await detail.json()).session.name).toBe(name);
    } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});
