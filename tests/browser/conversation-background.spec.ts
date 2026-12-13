import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { completedTurn, expectNoHorizontalOverflow } from '../fixtures/session-ui.js';

const agent = `import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const sessionId = 'terminal-native';
const send = data => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\\n');
const update = data => send({ method: 'session/update', params: { sessionId, update: data } });
const step = async file => { while (!existsSync(new URL(file, import.meta.url))) await delay(25); };
createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  if (method === 'session/new') send({ id, result: { sessionId } });
  if (method !== 'session/prompt') return;
  update({ sessionUpdate: 'tool_call', toolCallId: 'foreground', name: 'Bash', title: 'pwd', kind: 'execute', status: 'in_progress', rawInput: { command: 'pwd' } });
  update({ sessionUpdate: 'tool_call', toolCallId: 'shell', name: 'Bash', title: 'Bash', kind: 'execute', status: 'in_progress',
    rawInput: { command: 'pnpm run dev', description: '启动预览服务', run_in_background: true } });
  await step('ready');
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'shell', status: 'in_progress',
    content: [{ type: 'content', content: { type: 'text', text: 'preview ready' } }] });
  update({ sessionUpdate: 'tool_call', toolCallId: 'check', name: 'Task', kind: 'other', title: '检查服务', status: 'in_progress', rawInput: { subagent_type: 'reviewer' } });
  await step('finish-shell');
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'shell', status: 'completed' });
  await step('finish');
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'check', status: 'completed' });
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'foreground', status: 'completed' });
  send({ id, result: { stopReason: 'end_turn' } });
});`;

test('composer shows only background terminals, streams output and groups live activities on narrow screens', async ({ page }) => {
  test.setTimeout(60_000);
  const host = await sessionHost();
  const advance = (name: string) => writeFile(join(host.directory, name), '');
  try {
    await writeFile(join(host.directory, 'controlled-agent.mjs'), agent);
    const env = await sessionEnvironment(host);
    const sessionId = (await (await host.command('sessions.create', env.input)).json()).result.id;
    await host.command('sessions.startRun', { sessionId });
    await expect.poll(async () => (await (await host.query()).json()).sessions[0]?.execution.state, { timeout: 20_000 }).toBe('ready');
    expect((await host.command('sessions.sendText', { sessionId, text: '预览服务' })).status).toBe(200);
    await page.goto(host.host.accessUrl);
    await page.evaluate(params => { location.hash = new URLSearchParams(params).toString(); }, { workspace: env.workspace.id, session: sessionId });
    const button = page.locator('[data-composer="docked"] button[data-background-total-count]');
    await expect(button).toHaveAttribute('data-background-bash-count', '1');
    await expect(button).toHaveAttribute('data-background-total-count', '1');
    await button.click();
    const panel = page.getByRole('dialog', { name: '后台任务' });
    const shell = panel.locator('[data-background-task-kind="bash"]');
    await expect(shell).toHaveCount(1);
    await expect(shell.locator('time')).toContainText('秒');
    await shell.getByText('启动预览服务', { exact: true }).click();
    await expect(shell.locator('pre').filter({ hasText: 'pnpm run dev' })).toBeVisible();
    await advance('ready');
    await expect(shell.getByRole('region', { name: '命令输出' })).toHaveText('preview ready');
    await expect(button).toHaveAttribute('data-background-total-count', '2');
    await expect(button.locator('[data-composer-background-layout="typed"] svg')).toHaveCount(2);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(button.locator('[data-composer-background-layout="compact"]')).toHaveText('2');
    await expect(panel.getByRole('button', { name: /reviewer/ })).toBeVisible();
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
    await advance('finish-shell');
    await expect(button).toHaveAttribute('data-background-bash-count', '0');
    await expect(shell).toHaveCount(0);
    await expect(panel).toBeVisible();
    await advance('finish');
    await expect(completedTurn(page, 1)).toBeVisible();
    await expect(panel).toBeHidden();
    await expect(button).toHaveCount(0);
  } finally {
    await page.goto('about:blank').catch(() => {});
    await host.close();
  }
});
