import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionTimeline } from '@aork/contracts/session';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { completedTurn, startRun } from '../fixtures/session-ui.js';

const opening = '这段内容在流式回复一开始已经显示。';
const ending = '这段内容在历史窗口推进后到达。';

const longReplyAgent = `
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
if (process.argv[2] === '--version') { console.log('1.2.3'); process.exit(0); }
const sessionId = 'transcript-window-native';
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
const chunk = text => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
const padding = '\\n\\n<!-- ' + '.'.repeat(3980) + ' -->';
createInterface({ input: process.stdin }).on('line', async line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') send({ id: request.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  if (request.method === 'session/new') send({ id: request.id, result: { sessionId } });
  if (request.method !== 'session/prompt') return;
  chunk(${JSON.stringify(opening)});
  while (!existsSync(new URL('./continue-transcript', import.meta.url))) await delay(20);
  for (let batch = 0; batch < 16; batch++) {
    for (let index = 0; index < 15; index++) chunk(padding);
    await delay(80);
  }
  chunk(${JSON.stringify('\n\n' + ending)});
  await delay(80);
  send({ id: request.id, result: { stopReason: 'end_turn' } });
});`;

test('a live session keeps text already displayed when the host history window moves', async ({ page }) => {
  test.setTimeout(120_000);
  const host = await sessionHost();
  try {
    await writeFile(join(host.directory, 'controlled-agent.mjs'), longReplyAgent);
    const environment = await sessionEnvironment(host);
    const created = await host.command('sessions.create', environment.input);
    const sessionId: string = (await created.json()).result.id;
    await page.goto(host.host.accessUrl);
    await page.evaluate(({ sessionId, workspaceId }) => {
      location.hash = new URLSearchParams({ session: sessionId, workspace: workspaceId }).toString();
    }, { sessionId, workspaceId: environment.workspace.id });
    await startRun(page);
    await expect(page.getByText('Enter 发送 · Shift+Enter 换行', { exact: true })).toBeVisible({ timeout: 30_000 });
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('生成一段长回复');
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeEnabled();
    await input.press('Enter');

    const early = page.getByText(opening, { exact: true });
    await expect(early).toBeVisible({ timeout: 30_000 });
    await writeFile(join(host.directory, 'continue-transcript'), '');
    await expect(completedTurn(page, 1).getByText(ending, { exact: true })).toBeVisible({ timeout: 60_000 });

    const response = await fetch(`${host.host.url}/api/resources/sessions.timeline?sessionId=${sessionId}`, { headers: { Cookie: host.cookie } });
    expect(response.ok).toBe(true);
    const snapshot: SessionTimeline = await response.json();
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.messages.some(message => message.text.includes(opening))).toBe(false);
    await expect(early).toBeVisible();
  } finally {
    await page.goto('about:blank').catch(() => {});
    await host.close();
  }
});
