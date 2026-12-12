import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { completedTurn } from '../fixtures/session-ui.js';
import { openWorkbench } from '../fixtures/workbench-host.js';
import { resource } from '../fixtures/context-handoff.js';

const taskName = '核对调研来源';
const foregroundName = '检查调研标题';
const reply = '已启动后台核对。';
const backgroundAgent = `import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
const sessionId = 'background-notice-native';
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
const update = data => send({ method: 'session/update', params: { sessionId, update: data } });
createInterface({ input: process.stdin }).on('line', async line => {
    const request = JSON.parse(line);
    if (request.method === 'initialize') send({ id: request.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
    if (request.method === 'session/new') send({ id: request.id, result: { sessionId } });
    if (request.method !== 'session/prompt') return;
    const name = ${JSON.stringify(taskName)};
    update({ sessionUpdate: 'tool_call', toolCallId: 'review', name: 'Task', title: name, status: 'in_progress', rawInput: { description: name, subagent_type: name, run_in_background: true } });
    const foreground = ${JSON.stringify(foregroundName)};
    update({ sessionUpdate: 'tool_call', toolCallId: 'check-title', name: 'Task', title: foreground, status: 'completed', rawInput: { description: foreground, subagent_type: foreground } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ${JSON.stringify(reply)} } });
    send({ id: request.id, result: { stopReason: 'end_turn' } });
    while (!existsSync('finish-background-task')) await delay(25);
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'review', status: 'completed', rawOutput: { result: '调研来源已核对。' } });
});`;

test('notification center follows a background task from another workspace and opens its session', async ({ page }) => {
    const host = await sessionHost();
    try {
        const ownerName = '来源核对会话';
        const { session, env, turn } = await openWorkbench(host, '汇总调研记录', ownerName, backgroundAgent);
        const other = await sessionEnvironment(host);
        const response = await host.command('sessions.create', { ...other.input, name: '当前打开的会话' });
        expect(response.status).toBe(200);
        const { result: otherSession } = await response.json();
        await expect.poll(async () => {
            const timeline = await (await resource(host, 'sessions.timeline', `sessionId=${session.id}`)).json();
            return timeline.turns.find((record: { id: string }) => record.id === turn.id)?.state;
        }).toBe('completed');

        await page.goto(host.host.accessUrl);
        await page.evaluate(({ workspaceId, sessionId }) => {
            location.hash = new URLSearchParams({ workspace: workspaceId, session: sessionId }).toString();
        }, { workspaceId: other.workspace.id, sessionId: otherSession.id });
        await expect(page.getByRole('textbox', { name: '消息输入', exact: true })).toBeVisible();
        const bell = page.getByRole('button', { name: /^通知中心/ });
        await expect(bell).toHaveAccessibleName('通知中心 · 1');
        await bell.click();

        const center = page.getByRole('dialog', { name: '通知中心', exact: true });
        const tasks = center.getByRole('region', { name: '后台任务', exact: true });
        const task = tasks.getByRole('button', { name: new RegExp(`^打开后台任务.*${taskName}`) });
        await expect(task).toHaveCount(1);
        await expect(task).toContainText(ownerName);
        await expect(task).toContainText(/运行中|执行中/);
        await expect(tasks.getByText(foregroundName, { exact: true })).toHaveCount(0);

        await writeFile(join(env.workspace.directory, 'finish-background-task'), '');
        await expect(task).toContainText('已完成');
        await expect(task).toHaveCount(1);
        await expect(bell).toHaveAccessibleName('通知中心 · 1');
        await task.click();
        await expect(center).toBeHidden();
        await expect(completedTurn(page, 1).getByText(reply, { exact: true })).toBeVisible();
        const selected = new URLSearchParams(new URL(page.url()).hash.slice(1));
        expect(selected.get('workspace')).toBe(session.workspaceId);
        expect(selected.get('session')).toBe(session.id);
    } finally {
        await page.goto('about:blank').catch(() => {});
        await host.close();
    }
});
