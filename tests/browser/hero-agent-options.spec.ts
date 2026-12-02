import { expect, test, type Page } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionHost, sessionEnvironment } from '../fixtures/session-host.js';
import { negotiatedAgent } from '../fixtures/negotiated-agent.js';
import { heroRegion, pickAgentType, pickWorkspace } from '../fixtures/session-ui.js';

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
  await expect.poll(async () => (await (await f.query()).json()).sessions[0]?.execution.state).toBe('ready');
}

/** A fresh tab on the new-Session surface with a Workspace chosen. */
async function openHero(page: Page, f: Host) {
  await page.goto(f.host.accessUrl!);
  await page.evaluate(() => { location.hash = new URLSearchParams({ createSession: '1' }).toString(); });
  await expect(heroRegion(page)).toBeVisible();
  await pickWorkspace(page, 'Notes');
}

test('a tab that sent nothing is offered the type\'s choices from what the Sessions owner kept of the type\'s latest Run', async ({ page }) => {
  const f = await sessionHost();
  try {
    await writeFile(join(f.directory, 'controlled-agent.mjs'), negotiatedAgent());
    await readyRun(f);
    await openHero(page, f);
    await pickAgentType(page, 'Controlled Agent');
    expect(await ownOptionCaches(page)).toEqual([]);
    await expect(page.getByRole('button', { name: 'Research model', exact: true })).toHaveText('Research Small');
    await expect(page.getByRole('button', { name: '运行模式', exact: true })).toHaveText('Inspect');
    expect(await ownOptionCaches(page)).toEqual([]);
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
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});
