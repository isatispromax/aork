import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionsOverviewSchema, turnSchema } from '@aork/contracts/session';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';

const agent = `import { createInterface } from 'node:readline';
const sessionId = 'fork-test-' + process.pid;
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
let heldPrompt;
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.method === 'initialize') send({ id: request.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } }, authMethods: [] } });
  if (request.method === 'session/new') send({ id: request.id, result: { sessionId } });
  if (request.method === 'session/fork') send({ id: request.id, result: { sessionId } });
  if (request.method === 'session/prompt') {
    const text = request.params.prompt.filter(block => block.type === 'text').map(block => block.text).join(' ');
    const hold = text === 'hold source work';
    const inherited = text.includes('shared starting prompt') && text.includes('source reply') && !text.includes('hold source work');
    const reply = hold ? 'hold acknowledged' : text.includes('child continues') && inherited ? 'child reply' : 'source reply';
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
    if (hold) heldPrompt = request.id;
    else send({ id: request.id, result: { stopReason: 'end_turn' } });
  }
  if (request.method === 'session/cancel' && heldPrompt !== undefined) {
    send({ id: heldPrompt, result: { stopReason: 'cancelled' } });
    heldPrompt = undefined;
  }
}`;

test('a fork inherits its reply and sends while its source is still processing a later turn', async ({ page }) => {
  test.setTimeout(90_000);
  const host = await sessionHost();
  try {
    await writeFile(join(host.directory, 'controlled-agent.mjs'), agent);
    const { workspace, input } = await sessionEnvironment(host);
    const getEntry = async (id: string) => {
      const { sessions } = sessionsOverviewSchema.parse(await (await host.query()).json());
      return sessions.find(item => item.session.id === id);
    };
    const create = await host.command('sessions.create', input);
    expect(create.status).toBe(200);
    const sourceId: string = (await create.json()).result.id;
    const start = await host.command('sessions.startRun', { sessionId: sourceId });
    expect(start.status).toBe(200);
    await expect.poll(async () => (await getEntry(sourceId))?.execution.state).toBe('ready');

    async function sendSource(text: string) {
      const send = await host.command('sessions.sendText', { sessionId: sourceId, text });
      expect(send.status).toBe(200);
      return turnSchema.parse((await send.json()).result);
    }
    const completed = await sendSource('shared starting prompt');
    await expect.poll(async () => (await getEntry(sourceId))?.currentTurn?.state).toBe('completed');
    const fork = await host.command('sessions.fork', { sourceSessionId: sourceId, sourceTurnId: completed.id });
    expect(fork.status).toBe(200);
    const childId: string = (await fork.json()).result.id;
    const activeTurn = await sendSource('hold source work');
    await expect.poll(async () => (await getEntry(sourceId))?.currentTurn).toMatchObject({ id: activeTurn.id, state: 'running' });

    await page.goto(host.host.accessUrl);
    await page.evaluate(({ workspaceId, sessionId }) => {
      location.hash = new URLSearchParams({ workspace: workspaceId, session: sessionId }).toString();
    }, { workspaceId: workspace.id, sessionId: childId });
    await expect(page.getByRole('button', { name: '启动运行', exact: true })).toBeEnabled();
    const inputBox = page.getByRole('textbox', { name: '消息输入', exact: true });
    await inputBox.fill('child continues');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(page.getByText('child reply', { exact: true })).toBeVisible({ timeout: 20_000 });
    expect((await getEntry(childId))?.execution.state).toBe('ready');
    expect((await getEntry(sourceId))?.execution.state).toBe('ready');
    expect((await getEntry(sourceId))?.currentTurn).toMatchObject({ id: activeTurn.id, state: 'running' });
    expect((await host.command('sessions.cancelTurn', { turnId: activeTurn.id })).status).toBe(200);
    await expect.poll(async () => (await getEntry(sourceId))?.currentTurn?.state).toBe('cancelled');
  } finally {
    await page.goto('about:blank').catch(() => {});
    await host.close();
  }
});
