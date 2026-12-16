import { expect, test, type Page } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionHost, sessionEnvironment } from '../fixtures/session-host.js';
import { negotiatedAgent } from '../fixtures/negotiated-agent.js';
import { chooseRunOption, completedTurn, heroRegion, openAgentTypeMenu, pickAgentType, pickWorkspace, toggleRunOption } from '../fixtures/session-ui.js';
import type { SessionsProjection } from '@aork/contracts/session';

/** The hero's mode and model chips in a tab that has sent nothing. They are the type's latest
 * negotiation as the Sessions owner kept it (`sessions.agentOptions`), not a cache of this tab:
 * the tab's own `aork.agentOptions:*` entries stay empty while the chips are offered. */

type Host = Awaited<ReturnType<typeof sessionHost>>;

/** What this tab kept for itself about Agent types. */
function ownOptionCaches(page: Page): Promise<string[]> {
  return page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('aork.agentOptions:')));
}

/** Starts one Session's Run out of the browser and waits until the Agent is ready, so the Sessions
 * owner keeps what the type negotiated. Nothing is ever sent to the Agent. */
async function readyRun(f: Host) {
  const session = (await (await f.command('sessions.create', (await sessionEnvironment(f)).input)).json()).result;
  expect((await f.command('sessions.startRun', { sessionId: session.id })).status).toBe(200);
  await expect.poll(async () => (await (await f.query()).json()).sessions[0]?.execution.state, { timeout: 25_000 }).toBe('ready');
  const projection: SessionsProjection = await (await f.query()).json();
  const execution = projection.sessions.find(item => item.session.id === session.id)?.execution;
  if (execution?.state !== 'ready') throw new Error('The option catalog requires a ready Agent');
  return execution.runId;
}

/** A fresh tab on the new-Session surface with a Workspace chosen. */
async function openHero(page: Page, f: Host) {
  await page.goto(f.host.accessUrl!);
  await page.evaluate(() => { location.hash = new URLSearchParams({ createSession: '1' }).toString(); });
  await expect(heroRegion(page)).toBeVisible();
  await pickWorkspace(page, 'Notes');
}

test('a tab that sent nothing is offered the type\'s choices from what the Sessions owner kept of the type\'s latest Run', async ({ page }) => {
  test.setTimeout(60_000);
  const f = await sessionHost();
  try {
    await writeFile(join(f.directory, 'controlled-agent.mjs'), negotiatedAgent());
    const warmRunId = await readyRun(f);
    expect((await f.command('sessions.endRun', { runId: warmRunId, requireIdle: true })).status).toBe(200);
    await expect.poll(async () => (await (await f.query()).json()).sessions[0]?.execution.state).toBe('stopped');
    await openHero(page, f);
    await pickAgentType(page, 'Controlled Agent');
    expect(await ownOptionCaches(page)).toEqual([]);
    const model = page.getByRole('button', { name: 'Research model', exact: true });
    await expect(model).toHaveText('Research Small');
    const mode = page.getByRole('button', { name: '运行模式', exact: true });
    await expect(mode).toHaveText('Agent 默认');
    await mode.click();
    await expect(page.getByRole('menuitemradio', { name: 'Inspect', exact: true })).toHaveAttribute('aria-checked', 'false');
    await page.keyboard.press('Escape');
    const agentMenu = await openAgentTypeMenu(page);
    await expect(page.getByRole('searchbox', { name: '搜索 Agent', exact: true })).toBeVisible();
    await expect(agentMenu.getByText('Research Small', { exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(agentMenu).toHaveCount(0);
    await model.click();
    const modelMenu = page.getByRole('menu', { name: 'Research model', exact: true });
    await page.getByRole('searchbox', { name: '搜索模型', exact: true }).fill('research large');
    await expect(modelMenu.getByRole('menuitemradio', { name: 'Research Small', exact: true })).toHaveCount(0);
    await modelMenu.getByRole('menuitemradio', { name: 'Research Large', exact: true }).click();
    await expect(model).toHaveText('Research Large');
    expect(await ownOptionCaches(page)).toEqual([]);
    await toggleRunOption(page, 'Careful reasoning');

    // A competing tab changes the model after setup but before the first send reaches the Host.
    let raced = false;
    await page.route('**/api/commands/sessions.sendText', async route => {
      if (!raced) {
        raced = true;
        const { runId, revision } = route.request().postDataJSON().payload.expectedConfiguration;
        const projection: SessionsProjection = await (await f.query()).json();
        const execution = projection.sessions.find(item => item.execution.state === 'ready')?.execution;
        if (execution?.state !== 'ready') throw new Error('The first prompt requires a ready Agent');
        expect(execution.runId).toBe(runId);
        const change = await f.command('sessions.configureRun', {
          runId, generation: execution.generation, expectedRevision: revision,
          change: { kind: 'option', configId: 'engine', value: 'research-small' },
        });
        expect(change.status).toBe(200);
        await expect.poll(async () => {
          const current: SessionsProjection = await (await f.query()).json();
          const live = current.sessions.find(item => item.execution.state === 'ready')?.execution;
          return live?.state === 'ready' ? live.negotiated?.revision : 0;
        }).toBeGreaterThan(revision);
      }
      await route.continue();
    });
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('Start with the model and reasoning I chose');
    await input.press('Enter');
    const retry = page.getByRole('button', { name: '重试启动', exact: true });
    await expect(retry).toBeVisible();
    await expect(completedTurn(page, 1)).toHaveCount(0);
    await retry.click();
    await expect(completedTurn(page, 1)).toContainText('Negotiated answer', { timeout: 25_000 });
    const projection: SessionsProjection = await (await f.query()).json();
    const execution = projection.sessions.find(item => item.session.name === 'Start with the model and reasoning I chose')?.execution;
    expect(execution?.state).toBe('ready');
    const config = execution?.state === 'ready' ? execution.negotiated?.configOptions : undefined;
    expect(config).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'engine', currentValue: 'research-large' }),
      expect.objectContaining({ id: 'careful', currentValue: true }),
    ]));
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('a fresh draft offers the previous permission but only applies an explicit choice to its first Turn', async ({ page }) => {
  test.setTimeout(60_000);
  const f = await sessionHost();
  const adapter = (currentValue: string) => negotiatedAgent(true, [{
    id: 'mode', name: 'Mode', type: 'select', category: 'mode', currentValue,
    options: [{ value: 'auto', name: 'Auto' }, { value: 'bypassPermissions', name: 'Bypass permissions' }],
  }]);
  try {
    const file = join(f.directory, 'controlled-agent.mjs');
    await writeFile(file, adapter('bypassPermissions'));
    const warmRunId = await readyRun(f);
    expect((await f.command('sessions.endRun', { runId: warmRunId, requireIdle: true })).status).toBe(200);
    await expect.poll(async () => (await (await f.query()).json()).sessions[0]?.execution.state).toBe('stopped');
    await writeFile(file, adapter('auto'));
    await openHero(page, f);
    await pickAgentType(page, 'Controlled Agent');
    const mode = page.getByRole('button', { name: '运行模式', exact: true });
    await expect(mode).toHaveText('Agent 默认');
    await chooseRunOption(page, '运行模式', 'Bypass permissions');
    await chooseRunOption(page, 'Research model', 'Research Large');
    await page.keyboard.press('Escape');
    await expect(mode).toHaveText('Bypass permissions');
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('Start in the chosen permission mode');
    await input.press('Enter');
    await expect(completedTurn(page, 1)).toContainText('Negotiated answer', { timeout: 25_000 });
    await expect(mode).toHaveText('Bypass permissions');
    const projection: SessionsProjection = await (await f.query()).json();
    const turn = projection.sessions.find(item => item.execution.state === 'ready')?.currentTurn;
    expect(turn?.configuration?.configOptions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'engine', currentValue: 'research-large' }),
      expect.objectContaining({ id: 'mode', currentValue: 'bypassPermissions' }),
    ]));
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('a type whose Run never became ready offers no choices', async ({ page }) => {
  const f = await sessionHost();
  try {
    await writeFile(join(f.directory, 'controlled-agent.mjs'), negotiatedAgent());
    await sessionEnvironment(f);
    await openHero(page, f);
    await pickAgentType(page, 'Controlled Agent');
    await expect(page.getByRole('button', { name: '选择 Agent 类型', exact: true })).toBeAttached();
    await expect(page.getByRole('button', { name: 'Research model', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '运行模式', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Careful reasoning', exact: true })).toHaveCount(0);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});
