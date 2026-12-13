import { expect, test, type Page } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { agentRequests, controlledAgent } from '../fixtures/acp-agent.js';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { expectNoHorizontalOverflow } from '../fixtures/session-ui.js';

// Keep the prompt open after a real progress update, or exit without a response.
const agent = controlledAgent({ loadSession: true, reply: 'Partial response' }).replace(
  "send({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn' } });",
  "if (request.params.prompt[0].text === 'exit') process.exit(1);",
);

async function openSession(page: Page, host: Awaited<ReturnType<typeof sessionHost>>) {
  await writeFile(join(host.directory, 'controlled-agent.mjs'), agent);
  const { workspace, input } = await sessionEnvironment(host);
  const session = (await (await host.command('sessions.create', input)).json()).result;
  await page.goto(host.host.accessUrl);
  await page.evaluate(selection => { location.hash = new URLSearchParams(selection).toString(); },
    { workspace: workspace.id, session: session.id });
  const header = page.locator('[data-session-header]');
  const button = (name: string) => header.getByRole('button', { name, exact: true });
  return {
    header, directory: workspace.directory,
    start: button('启动 Agent'), stop: button('停止 Agent 进程'), reconnect: button('重新连接 Agent'),
    input: page.getByRole('textbox', { name: '消息输入', exact: true }),
  };
}

test('the header stops a busy Agent and reconnects without replaying the interrupted turn or sending the draft', async ({ page }) => {
  const host = await sessionHost();
  try {
    const { header, start, stop, reconnect, input, directory } = await openSession(page, host);
    await expect(header.locator('[data-run-state="not-started"]')).toBeVisible();
    await start.click();
    const ready = header.locator('[data-run-state="ready"]');
    await expect(ready).toContainText('运行已就绪');
    await expect(stop).toBeEnabled();
    await expect(header.locator('[data-activity-indicator]')).toHaveCount(0);
    await expect(page.getByRole('region', { name: '会话详情', exact: true })).toBeVisible();
    await ready.getByRole('button', { name: /查看会话与运行详情/ }).click();
    const details = page.getByRole('dialog', { name: '会话与运行详情' });
    const run = (await (await host.query()).json()).sessions[0].execution;
    await expect(details.getByText(String(run.processIdentity.pid), { exact: true })).toBeVisible();
    await details.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.locator('[data-composer="docked"] [data-run-state="ready"]')).toBeVisible();
    await input.fill('hold');
    await input.press('Enter');
    const turn = page.getByRole('article', { name: '轮次 1', exact: true });
    await expect(turn).toHaveAttribute('data-state', 'running');
    await expect(header.locator('[data-activity-indicator]')).toBeVisible();
    await expect(ready).toContainText('进程运行中');
    await expect(turn).toContainText('Partial response');
    await input.fill('unsent draft');
    await stop.click();
    await expect(header.locator('[data-run-state="stopped"]')).toBeVisible();
    await expect(turn).toHaveAttribute('data-state', 'interrupted');
    await expect(input).toHaveValue('unsent draft');
    await reconnect.click();
    await expect(ready).toBeVisible();
    await expect(stop).toBeEnabled();
    await expect(turn).toContainText('Partial response');
    await expect(input).toHaveValue('unsent draft');
    expect((await (await host.query()).json()).sessions[0].execution).toMatchObject({ generation: 2, state: 'ready' });
    const methods = await agentRequests(directory);
    expect(methods.filter(method => method === 'session/prompt')).toHaveLength(1);
    expect(methods).toContain('session/load');
  } finally {
    await page.goto('about:blank').catch(() => {});
    await host.close();
  }
});

test('the narrow header recovers from an unexpected Agent exit and can stop the idle replacement', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const host = await sessionHost();
  try {
    const { header, start, stop, reconnect, input } = await openSession(page, host);
    await expect(start).toBeInViewport({ ratio: 0.95 });
    await start.click();
    await expect(page.locator('[data-composer="docked"] [data-run-state="ready"]')).toBeVisible();
    await input.fill('exit');
    await input.press('Enter');
    await expect(header.locator('[data-run-state="stopped"]')).toBeVisible();
    await expect(reconnect).toBeInViewport({ ratio: 0.95 });
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
    await reconnect.click();
    await expect(header.locator('[data-run-state="ready"]')).toBeVisible();
    await expect(stop).toBeInViewport({ ratio: 0.95 });
    await stop.click();
    await expect(reconnect).toBeEnabled();
    expect((await (await host.query()).json()).sessions[0].execution).toMatchObject({ generation: 2, state: 'stopped' });
  } finally {
    await page.goto('about:blank').catch(() => {});
    await host.close();
  }
});

test('stopping during startup keeps the first unsent message paused across a reload and reconnect', async ({ page }) => {
  const host = await sessionHost();
  try {
    const { header, stop, reconnect, input, directory } = await openSession(page, host);
    const executable = join(host.directory, 'controlled-agent.mjs');
    await writeFile(executable, agent.replace("if (request.method === 'initialize') {", "if (request.method === 'initialize') { continue;"));
    await input.fill('Wait for me');
    await input.press('Enter');
    await expect.poll(() => agentRequests(directory)).toContain('initialize');
    await expect(header.locator('[data-run-state="starting"]')).toBeVisible();
    await stop.click();
    await expect(reconnect).toBeEnabled({ timeout: 20_000 });
    await writeFile(executable, controlledAgent());
    await page.reload();
    await reconnect.click();
    await expect(header.locator('[data-run-state="ready"]')).toBeVisible();
    await expect(page.getByRole('article', { name: '等待发送的消息' })).toContainText('Wait for me');
    expect(await agentRequests(directory)).not.toContain('session/prompt');
    await page.getByRole('button', { name: '发送这条消息', exact: true }).click();
    await expect(page.getByRole('article', { name: '轮次 1' })).toHaveAttribute('data-state', 'completed');
    expect((await agentRequests(directory)).filter(method => method === 'session/prompt')).toHaveLength(1);
  } finally {
    await page.goto('about:blank').catch(() => {});
    await host.close();
  }
});
