import { expect, test } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Session, SessionsProjection } from '@aork/contracts/session';
import { negotiatedAgent } from '../fixtures/negotiated-agent.js';
import { extraProvidersFlag, sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { completedTurn } from '../fixtures/session-ui.js';

test('the session header can continue from a completed answer with a different Agent', async ({ page }) => {
  test.setTimeout(60_000);
  const f = await sessionHost(false, async ({ directory }) => { await writeFile(extraProvidersFlag(directory), ''); });
  try {
    await writeFile(join(f.directory, 'controlled-agent.mjs'), negotiatedAgent());
    const environment = await sessionEnvironment(f);
    const source: Session = (await (await f.command('sessions.create', environment.input)).json()).result;
    await page.goto(f.host.accessUrl!);
    await page.evaluate(({ session, workspace }) => { location.hash = new URLSearchParams({ session, workspace }).toString(); }, { session: source.id, workspace: source.workspaceId });
    const composer = page.getByRole('region', { name: '会话输入', exact: true });
    const input = composer.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('This context belongs to the source');
    await input.press('Enter');
    await expect(completedTurn(page, 1)).toBeVisible({ timeout: 25_000 });

    await input.fill('Continue in the new Agent');
    const agent = page.locator('header').getByRole('button', { name: '会话 Agent', exact: true });
    await expect(agent).toContainText('Controlled Agent');
    await expect(composer.getByRole('button', { name: /Agent/ })).toHaveCount(0);
    await agent.click();
    const picker = page.getByRole('menu', { name: '会话 Agent', exact: true });
    await picker.getByText('分叉并切换 Agent…', { exact: true }).click();
    await page.getByRole('searchbox', { name: '搜索 Agent', exact: true }).fill('plain');
    await picker.getByText('Controlled Plain Agent', { exact: true }).click();

    await expect(agent).toContainText('Controlled Plain Agent');
    await expect(completedTurn(page, 1)).toContainText('This context belongs to the source');
    await expect(input).toHaveValue('Continue in the new Agent');
    await page.getByRole('button', { name: '结束原会话运行', exact: true }).click();
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeEnabled();
    await input.press('Enter');
    await expect(completedTurn(page, 2)).toContainText('Continue in the new Agent', { timeout: 25_000 });
    const projection: SessionsProjection = await (await f.query()).json();
    const child = projection.sessions.find(item => item.session.forkedFrom?.sessionId === source.id);
    expect(child?.session.profile.providerId).toBe('session.plain');
    expect(projection.sessions.find(item => item.session.id === source.id)?.session.profile.providerId).toBe('session.test');
    const wire = await readFile(join(environment.workspace.directory, 'negotiated-wire'), 'utf8');
    const prompts = wire.trim().split('\n').map(line => JSON.parse(line)).filter(request => request.method === 'session/prompt');
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1].params.prompt)).toContain('This context belongs to the source');
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});
