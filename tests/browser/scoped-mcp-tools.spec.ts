import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { installConformance, installSchemaTools, mcpHost, startMcp } from '../fixtures/mcp-host.js';
import { sessionEnvironment } from '../fixtures/session-host.js';
import { openPanel } from '../fixtures/right-region.js';
import { expectNoHorizontalOverflow, openAddContext, openSessionDetails, refitAddContext } from '../fixtures/session-ui.js';

test('browser chooses Host tools, observes real MCP calls and opens their actual file', async ({ page }) => {
    const f = await mcpHost();
    const env = await sessionEnvironment(f);
    try {
        // The Session is created without a Run: the tools are chosen for its first one through the
        // composer's 添加上下文 panel, which hosts the Host's tool selection until the Run has
        // negotiated; afterwards the same controls live in the 会话与运行详情 dialog.
        const session = (await (await f.command('sessions.create', { ...env.input, name: 'MCP browser work' })).json()).result;
        await page.goto(f.host.accessUrl);
        await page.evaluate(({ workspaceId, sessionId }) => { location.hash = new URLSearchParams({ workspace: workspaceId, session: sessionId }).toString(); }, { workspaceId: env.workspace.id, sessionId: session.id });
        await expect(page.getByRole('heading', { name: 'MCP browser work', exact: true })).toBeVisible();
        const context = await openAddContext(page);
        const tools = context.getByRole('group', { name: '工作台工具' });
        await tools.getByText('选择下次运行工具', { exact: true }).click();
        await refitAddContext(page);
        await tools.getByLabel('Read workspace text', { exact: true }).check();
        await tools.getByLabel('Write workspace text', { exact: true }).check();
        await tools.getByRole('button', { name: '保存下次运行工具', exact: true }).click();
        await expect(tools.getByText('已保存 2 项工具', { exact: true })).toBeVisible();
        await page.reload();
        const reopened = await openAddContext(page);
        await expect(reopened.getByRole('group', { name: '工作台工具' }).getByText('已保存 2 项工具', { exact: true })).toBeVisible();
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: '启动运行', exact: true }).click();
        await expect(page.getByText('运行已就绪', { exact: true })).toBeVisible();
        // The composer's own ready status shares the view of the Run its send reads.
        await expect(page.getByText('Enter 发送 · Shift+Enter 换行', { exact: true })).toBeVisible();
        await page.getByLabel('消息输入', { exact: true }).fill(JSON.stringify({ tool: 'Write workspace text', arguments: { path: 'browser-mcp.md', text: 'Visible real MCP result' } }));
        await page.getByRole('button', { name: '发送消息', exact: true }).click();
        const details = await openSessionDetails(page);
        const reported = details.getByRole('group', { name: '工作台工具' });
        await reported.getByText('选择下次运行工具', { exact: true }).click();
        const records = reported.getByRole('region', { name: '工作台实际工具调用' });
        await expect(records.getByText('已成功', { exact: true })).toBeVisible();
        await records.locator('details summary').first().click();
        await records.getByRole('button', { name: '查看完整工具结果', exact: true }).click();
        await expect(records.locator('pre').first()).toContainText('browser-mcp.md');
        await details.getByRole('button', { name: '关闭', exact: true }).click();
        const files = page.getByRole('region', { name: '工作区文件', exact: true });
        await openPanel(page, '文件');
        await files.getByRole('button', { name: '重新读取', exact: true }).click();
        // A file's row opens it where it is read, the Preview panel.
        await files.getByRole('button', { name: 'browser-mcp.md', exact: true }).click();
        await expect(page.getByRole('region', { name: '文档预览', exact: true })).toContainText('Visible real MCP result');
        await page.setViewportSize({ width: 390, height: 844 });
        expect(await expectNoHorizontalOverflow(page)).toBe(true);
        await page.screenshot({ path: '/tmp/aork24-tools-mobile.png', fullPage: true });
        const closeFiles = page.getByRole('button', { name: '关闭右侧栏', exact: true });
        if (await closeFiles.isVisible()) await closeFiles.click();
        const mobile = await openSessionDetails(page);
        const mobileTools = mobile.getByRole('group', { name: '工作台工具' });
        await mobileTools.getByText('选择下次运行工具', { exact: true }).click();
        await mobileTools.getByRole('button', { name: '撤销本次运行工具', exact: true }).click();
        await expect(mobileTools.getByText(/当前运行工具：.*已撤销/)).toBeVisible();
        await mobile.getByRole('button', { name: '关闭', exact: true }).click();
        await page.setViewportSize({ width: 1280, height: 900 });
        await expect(page.getByText('运行已结束', { exact: true })).toBeVisible();
    }
    finally {
        await page.goto('about:blank').catch(() => { });
        await f.close();
    }
});

test('an independently installed public selector replaces the child without rebuilding the Host', async ({ page }) => {
    const before = createHash('sha256').update(await readFile('dist/server/main.mjs')).digest('hex');
    const f = await mcpHost(options => installConformance(options, true));
    try {
        const { env, session } = await startMcp(f, ['workspace-tools.read_text']);
        await page.goto(f.host.accessUrl);
        await page.evaluate(({ workspaceId, sessionId }) => { location.hash = new URLSearchParams({ workspace: workspaceId, session: sessionId }).toString(); }, { workspaceId: env.workspace.id, sessionId: session.id });
        // The installed selector takes the tool-selection slot in the 会话与运行详情 dialog, where
        // it replaces the default one once the Run has negotiated.
        const details = await openSessionDetails(page);
        const selector = details.getByRole('region', { name: '独立工具选择' });
        await expect(selector.getByText('已选择 1 项', { exact: true })).toBeVisible();
        await selector.getByRole('button', { name: 'Independent conformance tool', exact: true }).click();
        await expect(selector.getByText('已选择 1 项', { exact: true })).toBeVisible();
        await page.reload();
        const reopened = await openSessionDetails(page);
        await expect(reopened.getByRole('region', { name: '独立工具选择' })).toBeVisible();
        const saved = await (await fetch(`${f.host.url}/api/resources/tools.session?sessionId=${session.id}`, { headers: { Cookie: f.cookie } })).json();
        expect(saved.selection.tools[0].id).toBe('tool-conformance.check');
        expect(saved.runs[0].snapshot.tools[0].id).toBe('workspace-tools.read_text');
        expect(createHash('sha256').update(await readFile('dist/server/main.mjs')).digest('hex')).toBe(before);
    }
    finally {
        await page.goto('about:blank').catch(() => { });
        await f.close();
    }
});

test('the default selector explicitly removes an unavailable saved ref and replaces it with a live tool', async ({ page }) => {
  test.setTimeout(120_000);
    const f = await mcpHost(installSchemaTools);
    try {
        const env = await sessionEnvironment(f);
        const session = (await (await f.command('sessions.create', { ...env.input, tools: [{ id: 'workspace-tools.read_text', definitionVersion: '1' }] })).json()).result;
        await page.goto(f.host.accessUrl);
        await page.evaluate(({ workspaceId, sessionId }) => { location.hash = new URLSearchParams({ workspace: workspaceId, session: sessionId }).toString(); }, { workspaceId: env.workspace.id, sessionId: session.id });
        expect((await f.command('plugins.setEnabled', { pluginId: 'workspace-tools', enabled: false })).status).toBe(200);
        await f.refreshBootstrap();
        // Under full-suite load the switch can reset the socket mid-navigation; the retry
        // re-requests the same reload and every assertion below still runs at full strength.
        try { await page.reload(); } catch { await page.reload(); }
        const context = await openAddContext(page);
        const selection = context.getByRole('group', { name: '工作台工具' });
        await selection.getByText('选择下次运行工具', { exact: true }).click();
        await refitAddContext(page);
        const remove = selection.getByRole('button', { name: '移除不可用工具 workspace-tools.read_text 1', exact: true });
        await expect(remove).toBeVisible({ timeout: 1500 });
        await remove.click();
        await selection.getByLabel('Schema first', { exact: true }).check();
        await selection.getByRole('button', { name: '保存下次运行工具', exact: true }).click();
        await expect(selection.getByText('已保存 1 项工具', { exact: true })).toBeVisible();
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: '启动运行', exact: true }).click();
        await expect(page.getByText('运行已就绪', { exact: true })).toBeVisible();
        await expect(page.getByText('Enter 发送 · Shift+Enter 换行', { exact: true })).toBeVisible();
        await page.getByLabel('消息输入', { exact: true }).fill(JSON.stringify({ tool: 'Schema first', arguments: { old: 'repaired through UI' } }));
        await page.getByRole('button', { name: '发送消息', exact: true }).click();
        const details = await openSessionDetails(page);
        const cleared = details.getByRole('group', { name: '工作台工具' });
        await cleared.getByText('选择下次运行工具', { exact: true }).click();
        await expect(cleared.getByRole('region', { name: '工作台实际工具调用' }).getByText('已成功', { exact: true })).toBeVisible();
        await cleared.getByRole('button', { name: '清空工具选择', exact: true }).click();
        await cleared.getByRole('button', { name: '保存下次运行工具', exact: true }).click();
        await expect(cleared.getByText('已保存 0 项工具', { exact: true })).toBeVisible();
        await details.getByRole('button', { name: '关闭', exact: true }).click();
        const state = await (await fetch(`${f.host.url}/api/resources/tools.session?sessionId=${session.id}`, { headers: { Cookie: f.cookie } })).json();
        expect(state.selection.tools).toEqual([]);
        expect(state.runs[0].snapshot.tools[0].id).toBe('schema-tools.first');
    }
    finally {
        await page.goto('about:blank').catch(() => { });
        await f.close();
    }
});
