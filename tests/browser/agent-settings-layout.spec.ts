import { expect, test } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openSettings } from '../fixtures/settings.js';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { openAgentTypeMenu } from '../fixtures/session-ui.js';

test('Agent settings keep the breadcrumb and return button below the desktop window controls', async ({ page }) => {
    const host = await sessionHost();
    try {
        await page.setViewportSize({ width: 1331, height: 674 });
        await page.goto(host.host.accessUrl!);
        const settings = await openSettings(page, 'Agent 选项');
        const available = settings.getByRole('region', { name: '可用 Agent', exact: true });
        const selected = settings.getByRole('region', { name: '会话 Agent 选项', exact: true });
        await expect(available).toBeVisible();
        await expect(selected).toBeVisible();
        const leftColumn = (await available.boundingBox())!;
        const rightColumn = (await selected.boundingBox())!;
        expect(leftColumn.x).toBeLessThan(rightColumn.x);
        expect(leftColumn.y).toBe(rightColumn.y);

        const back = settings.getByRole('button', { name: '返回工作台', exact: true });
        const breadcrumb = settings.getByRole('region', { name: '设置内容' }).locator('header').first();
        const webBack = (await back.boundingBox())!.y;
        const webBreadcrumb = (await breadcrumb.boundingBox())!.y;
        const inset = 40;
        await page.evaluate(value => document.documentElement.style.setProperty('--aork-window-inset-top', `${value}px`), inset);

        expect((await back.boundingBox())!.y).toBeGreaterThanOrEqual(webBack + inset);
        expect((await breadcrumb.boundingBox())!.y).toBeGreaterThanOrEqual(webBreadcrumb + inset);
        await back.click();
        await expect(settings).toBeHidden();
    } finally {
        await host.close();
    }
});

test('only detected Agent options from the system and CC Switch appear in the conversation chooser', async ({ page }) => {
    const installedFlag = 'missing-agent-installed';
    const host = await sessionHost(false, async ({ directory, distributionDir, hostArguments, profile }) => {
        const preload = join(directory, 'agent-options-env.cjs');
        await writeFile(preload, `process.env.AORK_CC_SWITCH_DEPENDENCY = ${JSON.stringify(join(directory, 'no-native-dependency'))};\n`);
        hostArguments.push('--require', preload);
        const packagePath = join(distributionDir, 'plugins/agent-options-fixture/0.1.0');
        await mkdir(packagePath, { recursive: true });
        await writeFile(join(packagePath, 'aork.plugin.json'), JSON.stringify({
            manifestVersion: 1, id: 'agent-options-fixture', version: '0.1.0', sdkRange: '^0.1.0', server: 'server.js',
            requires: ['aork.agent.providers@1'], ui: { providers: [] },
        }));
        await writeFile(join(packagePath, 'server.js'), `import { existsSync } from 'node:fs';
        export function activate(context) {
            const registry = context.service('aork.agent.providers@1');
            for (const [id, label] of [['codex', 'Codex'], ['cc-switch.codex', 'Codex · cc-switch'], ['session.missing', 'Missing Agent']]) {
                registry.register({ id, label, version: '1.0.0', parameters: [], authentication: ['host-login'],
                    defaultAuthentication: 'host-login', observeHostLogin: () => 'observed',
                    launch: { executable: process.execPath, arguments: [], protocol: 'acp-stdio' },
                    parseParameters: value => value, detect: () => id === 'session.missing' && !existsSync(${JSON.stringify(join(directory, installedFlag))})
                        ? { status: 'unavailable', reason: 'binary-missing' } : { status: 'available', version: '1.0.0' } });
            }
        }`);
        profile.plugins.push({ id: 'agent-options-fixture', version: '0.1.0', enabled: true });
    });
    try {
        const { workspace } = await sessionEnvironment(host);
        const previouslyHidden = await host.command('agents.setSelectionOption', { providerId: 'cc-switch.codex', visible: false });
        expect(previouslyHidden.status).toBe(200);
        await page.route('**/api/queries/cc-switch.status', route => route.fulfill({
            json: { state: 'unconfigured', message: '执行主机尚未准备 CC Switch。' },
        }));
        await page.goto(host.host.accessUrl);
        await page.evaluate(id => { location.hash = new URLSearchParams({ workspace: id, createSession: '1' }).toString(); }, workspace.id);
        let menu = await openAgentTypeMenu(page);
        await expect(menu.getByText('Codex', { exact: true })).toBeVisible();
        await expect(menu.getByText('Codex · cc-switch', { exact: true })).toHaveCount(0);
        await expect(menu.getByText('Missing Agent', { exact: true })).toHaveCount(0);
        await page.keyboard.press('Escape');

        const settings = await openSettings(page, 'Agent 选项');
        const agentNavigation = settings.getByRole('navigation', { name: 'Agent 选项导航' });
        const settingsNavigation = settings.getByRole('complementary', { name: '设置导航' });
        await expect(settingsNavigation.getByRole('button', { name: 'Aork 连接与代理', exact: true })).toBeVisible();
        const selected = agentNavigation.getByRole('region', { name: '会话 Agent 选项', exact: true });
        const available = agentNavigation.getByRole('region', { name: '可用 Agent', exact: true });
        const system = available.getByRole('region', { name: '系统 Agent', exact: true });
        const ccSwitch = available.getByRole('region', { name: 'CC Switch', exact: true });
        const removeSystem = selected.getByRole('button', { name: '移除 Codex', exact: true });
        const addSystem = system.getByRole('button', { name: '添加 Codex', exact: true });
        const removeCcSwitch = selected.getByRole('button', { name: '移除 Codex · cc-switch', exact: true });
        const addCcSwitch = ccSwitch.getByRole('button', { name: '添加 Codex · cc-switch', exact: true });
        const missing = available.getByRole('button', { name: 'Missing Agent', exact: true });
        const login = settings.getByRole('region', { name: '登录', exact: true });
        await expect(selected.getByRole('button', { name: 'Controlled Agent', exact: true })).toBeVisible();
        await expect(selected.getByRole('button', { name: 'Missing Agent', exact: true })).toHaveCount(0);
        await expect(login).toHaveCount(0);
        await expect(system.getByRole('button', { name: '已添加 Codex', exact: true })).toBeDisabled();
        await expect(removeSystem).toBeEnabled();

        await expect(missing).toHaveCount(0);
        await available.getByText('未就绪的 Agent', { exact: true }).click();
        await expect(missing).toBeVisible();
        await expect(available.getByRole('button', { name: '添加 Missing Agent', exact: true })).toHaveCount(0);
        await missing.click();
        await expect(settings.getByRole('heading', { name: 'Missing Agent', exact: true })).toBeFocused();
        await settings.getByRole('button', { name: '关闭详情', exact: true }).click();
        await expect(login).toHaveCount(0);

        const codexDetails = settings.getByRole('heading', { name: 'Codex', exact: true });
        await system.getByRole('button', { name: 'Codex', exact: true }).click();
        await expect(codexDetails).toBeFocused();
        await removeSystem.press('Enter');
        await expect(addSystem).toBeFocused();
        await expect(codexDetails).toBeVisible();
        await expect(removeSystem).toHaveCount(0);
        await addCcSwitch.press('Enter');
        await expect(removeCcSwitch).toBeFocused();
        await expect(addSystem).toBeEnabled();
        await expect(ccSwitch.getByRole('button', { name: '已添加 Codex · cc-switch', exact: true })).toBeDisabled();
        await page.setViewportSize({ width: 390, height: 844 });
        expect((await available.boundingBox())!.y).toBeLessThan((await selected.boundingBox())!.y);
        await selected.getByRole('button', { name: 'Codex · cc-switch', exact: true }).click();
        await expect(settings.getByRole('heading', { name: 'Codex · cc-switch', exact: true })).toBeFocused();
        await expect(login).toBeVisible();
        await page.setViewportSize({ width: 1280, height: 900 });

        await ccSwitch.getByRole('link', { name: '管理 CC Switch', exact: true }).click();
        await expect(settings.getByText('执行主机尚未准备 CC Switch。')).toBeVisible();
        await expect(agentNavigation).toHaveCount(0);
        const native = settings.getByRole('region', { name: 'CC Switch', exact: true });
        await expect(native.getByRole('button', { name: '重试', exact: true })).toBeVisible();
        await native.getByRole('link', { name: 'Aork 连接与代理' }).click();
        await expect(settingsNavigation.getByRole('button', { name: 'Aork 连接与代理' })).toHaveAttribute('aria-current', 'page');
        await expect(settings.getByRole('navigation', { name: 'Agent 配置导航' })).toBeVisible();
        expect(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('workspace')).toBe(workspace.id);
        await openSettings(page, 'Agent 选项');
        await expect(addSystem).toBeEnabled();
        await expect(removeCcSwitch).toBeEnabled();
        await settings.getByRole('button', { name: '返回工作台', exact: true }).click();

        menu = await openAgentTypeMenu(page);
        await expect(menu.getByText('Codex · cc-switch', { exact: true })).toBeVisible();
        await expect(menu.getByText('Codex', { exact: true })).toHaveCount(0);
        await page.keyboard.press('Escape');

        await page.reload();
        await openSettings(page, 'Agent 选项');
        await expect(addSystem).toBeEnabled();
        await expect(removeCcSwitch).toBeEnabled();
        await addSystem.click();
        await removeCcSwitch.click();
        await expect(removeSystem).toBeEnabled();
        await expect(addCcSwitch).toBeEnabled();
        await settings.getByRole('button', { name: '返回工作台', exact: true }).click();
        menu = await openAgentTypeMenu(page);
        await expect(menu.getByText('Codex', { exact: true })).toBeVisible();
        await expect(menu.getByText('Codex · cc-switch', { exact: true })).toHaveCount(0);
        await page.keyboard.press('Escape');

        await openSettings(page, 'Agent 选项');
        await removeSystem.click();
        await selected.getByRole('button', { name: '移除 Controlled Agent', exact: true }).click();
        await expect(system.getByRole('button', { name: '添加 Controlled Agent', exact: true })).toBeEnabled();
        await settings.getByRole('button', { name: '返回工作台', exact: true }).click();
        menu = await openAgentTypeMenu(page);
        await expect(menu.getByText('尚未启用 Agent 选项', { exact: true })).toBeVisible();
        await expect(menu.getByText('管理 Agent 选项…', { exact: true })).toBeVisible();

        await writeFile(join(host.directory, installedFlag), '');
        await page.reload();
        menu = await openAgentTypeMenu(page);
        await expect(menu.getByText('Missing Agent', { exact: true })).toBeVisible();
        await page.keyboard.press('Escape');
        await openSettings(page, 'Agent 选项');
        await expect(selected.getByRole('button', { name: '移除 Missing Agent', exact: true })).toBeEnabled();
    } finally {
        await page.goto('about:blank').catch(() => undefined);
        await host.close();
    }
});
