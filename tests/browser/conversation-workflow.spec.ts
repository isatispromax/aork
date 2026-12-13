import { expect, test, type Locator } from '@playwright/test';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionHost } from '../fixtures/session-host.js';
import { completedTurn, expectNoHorizontalOverflow, revealProcessGroups, startRun } from '../fixtures/session-ui.js';

const workflowName = '汇总调研记录';
const launch = `Workflow launched in background. Task ID: workflow-task-1\nSummary: ${workflowName}\nRun ID: wf_research`;
const activity = '正在读取调研目录';
const phase = '汇总各项发现';
const actor = '检查记录完整性';
const nextActor = '汇编检查结果';
const actorResult = '确认三份调研记录齐全。';
const result = '已汇总三份调研记录。';
const nativeSession = '084053be-4604-492a-be77-3e7935edc7a6';
const nativeSubagentId = 'a18b60e3f380a43d1';
const nativeSubagentName = '独立核对记录';
const nativeSubagentOutput = '已核对本地执行记录的时间。';
const journalPhase = '读取原始记录';
const declaredOnlyPhase = '输出验收结果';
const script = `export const meta = { phases: [ { title: '${journalPhase}' }, { title: '${phase}' }, { title: '编写汇总' }, { title: '${declaredOnlyPhase}' } ] };
return await agent('统计调研记录', { label: '统计记录' });`;
const journalAgent = '整理输入';
const journalLiveOutput = '正在提取记录中的发现。';
const journalResult = '已提取原始记录。';
const journalResultBody = `{"report":"${journalResult}","source":"**输入清单**","count":9007199254740993}`;
const journalAgentId = createHash('sha256').update(JSON.stringify(['journal-step', 'reader'])).digest('hex').slice(0, 24);
const backgroundSubagent = '核对调研来源';
const backgroundPrompt = '从汇总稿中逐项核对调研来源。';
const backgroundResult = '已核对三份原始记录的来源。';
const foregroundSubagent = '检查调研标题';
const filePath = 'reports/notes.md';
const command = `wc -l ${filePath}`;
const tools = [
  { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: filePath, extra: '不可显示的工具参数' } },
  { type: 'tool_use', id: 'shell', name: 'Bash', input: { command } },
];
const results = { type: 'user', message: { content: [
  { type: 'tool_result', tool_use_id: 'shell', content: `3 ${filePath}` },
  { type: 'tool_result', tool_use_id: 'read', content: '调研记录正文' },
] } };

async function checkToolDetails(panel: Locator, appendResults?: () => Promise<void>) {
  const read = panel.locator('[data-tool="Read"]');
  const bash = panel.locator('[data-tool="Bash"]');
  await expect(read.getByText('Read', { exact: true })).toBeVisible();
  await read.locator('[data-disclosure-row]').click();
  await expect(read.getByText(`file_path: ${filePath}`, { exact: true })).toBeVisible();
  await expect(read).not.toContainText('不可显示的工具参数');
  await expect(bash.locator('[data-disclosure-row]')).toHaveText(`Bash · ${command}`);
  await bash.locator('[data-disclosure-row]').click();
  await expect(bash.getByText(command, { exact: true })).toBeVisible();
  // Live tool results should appear without reopening the two expanded rows.
  await appendResults?.();
  await expect(read.locator('pre').filter({ hasText: '调研记录正文' })).toBeVisible();
  await expect(bash.getByRole('region', { name: '命令输出' })).toHaveText(`3 ${filePath}`);
}

const agent = `import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
const sessionId = ${JSON.stringify(nativeSession)};
const toolCallId = 'workflow-tool-1';
const asyncTaskId = 'workflow-task-1';
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
const update = data => send({ method: 'session/update', params: { sessionId, update: data } });
async function waitForStep(step) {
  const gate = new URL('./workflow-' + step, import.meta.url);
  while (!existsSync(gate)) await delay(25);
}
createInterface({ input: process.stdin }).on('line', async line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    if (!request.params.clientCapabilities._meta?.jetbrains?.air?.capabilities.includes('asyncTasks')) throw new Error('Expected Claude background task capability');
    send({ id: request.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  }
  if (request.method === 'session/new') send({ id: request.id, result: { sessionId } });
  if (request.method !== 'session/prompt') return;
  update({ sessionUpdate: 'tool_call', toolCallId, title: 'Workflow', kind: 'other', status: 'in_progress', _meta: { claudeCode: { toolName: 'Workflow' } }, rawInput: { description: ${JSON.stringify(workflowName)}, script: ${JSON.stringify(script)} } });
  update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: ${JSON.stringify(launch)} } }] });
  update({ sessionUpdate: 'async_task_spawned', asyncTaskId, toolCallId, taskType: 'workflow', name: ${JSON.stringify(workflowName)}, description: ${JSON.stringify(workflowName)}, showInTranscript: true, canStop: true });
  update({ sessionUpdate: 'subagent_spawned', subagentSessionId: ${JSON.stringify(`${nativeSubagentId}:generation:2`)}, name: ${JSON.stringify(nativeSubagentName)}, task: '核对执行记录', prompt: '核对记录的时间。', capabilities: {} });
  update({ sessionUpdate: 'subagent_state_update', subagentSessionId: ${JSON.stringify(`${nativeSubagentId}:generation:2`)}, state: 'completed' });
  update({ sessionUpdate: 'tool_call', toolCallId: 'background-review', title: ${JSON.stringify(backgroundSubagent)}, name: 'Task', kind: 'other', status: 'in_progress', rawInput: { description: ${JSON.stringify(backgroundSubagent)}, prompt: ${JSON.stringify(backgroundPrompt)}, run_in_background: true } });
  update({ sessionUpdate: 'tool_call', toolCallId: 'foreground-review', title: ${JSON.stringify(foregroundSubagent)}, name: 'Task', kind: 'other', status: 'completed', rawInput: { description: ${JSON.stringify(foregroundSubagent)} } });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已启动调研工作流。' } });
  send({ id: request.id, result: { stopReason: 'end_turn' } });
  await waitForStep('activity');
  update({ sessionUpdate: 'async_task_progress', asyncTaskId, description: ${JSON.stringify(activity)}, lastToolName: 'Read', usage: { totalTokens: 1200, toolUses: 2, durationMs: 1800 } });
  await waitForStep('detail');
  update({ sessionUpdate: 'async_task_progress', asyncTaskId, workflow_progress: ${JSON.stringify([
    { type: 'workflow_phase', index: 0, title: phase },
    { type: 'workflow_phase', index: 1, title: '编写汇总', alongside: [0] },
    { type: 'workflow_phase', index: 2, title: journalPhase },
    { type: 'workflow_agent', id: 'check', label: actor, state: 'done', phaseIndex: 0, result: actorResult },
    { type: 'workflow_agent', id: 'compile', label: nextActor, state: 'done', phaseIndex: 1 },
    { type: 'workflow_agent', id: journalAgentId, label: journalAgent, state: 'done', phaseIndex: 2 },
    ...Array.from({ length: 6 }, (_, index) => ({
      type: 'workflow_agent', id: `extra-${index}`, label: `复核分项 ${index + 1}`, state: 'done', phaseIndex: 1, result: `第 ${index + 1} 项复核通过。`,
    })),
    { type: 'workflow_edge', from: 'check', to: journalAgentId },
    { type: 'workflow_edge', from: journalAgentId, to: 'compile' },
  ])} });
  await waitForStep('finish-review');
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'background-review', status: 'completed', rawOutput: { result: ${JSON.stringify(backgroundResult)} } });
  await waitForStep('finish');
  update({ sessionUpdate: 'async_task_state_update', asyncTaskId, state: 'completed', summary: ${JSON.stringify(result)} });
  update({ sessionUpdate: 'async_task_progress', asyncTaskId, summary: '迟到的运行中报告' });
});`;

test('the phase graph opens a live Agent transcript in the inspector and retains history', async ({ page }) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(10_000);
  const host = await sessionHost(false, async ({ directory, distributionDir, profile }) => {
    for (const plugin of profile.plugins) if (plugin.id === 'cc-switch') plugin.enabled = false;
    const provider = join(distributionDir, 'plugins/session-test-agent/0.1.0/server.js');
    const config = join(directory, 'claude-config');
    await mkdir(config);
    const source = await readFile(provider, 'utf8');
    await writeFile(provider, source.replace("id: 'session.test', label: 'Controlled Agent', version: '1.2.0', authentication: ['none']", `id: 'claude', label: 'Controlled Claude', version: '1.2.0', authentication: ['host-login'], observeHostLogin: () => 'observed', launchEnvironment: { 'host-login': { fixed: { CLAUDE_CONFIG_DIR: ${JSON.stringify(config)} } } }`));
  });
  const advance = (step: string) => writeFile(join(host.directory, `workflow-${step}`), '');
  try {
    await writeFile(join(host.directory, 'controlled-agent.mjs'), agent);
    const workspaceDirectory = join(host.directory, 'notes');
    await mkdir(workspaceDirectory);
    const workspaceResponse = await host.command('workspace.create', { workspace: { name: 'Notes', directory: workspaceDirectory } });
    expect(workspaceResponse.status, await workspaceResponse.clone().text()).toBe(200);
    const workspace = (await workspaceResponse.json()).result;
    const profileResponse = await host.command('agents.createProfile', { name: 'Research Agent', providerId: 'claude', parameters: {}, versionRequirement: '^1.0.0', authentication: 'host-login' });
    expect(profileResponse.status, await profileResponse.clone().text()).toBe(200);
    const profile = (await profileResponse.json()).result;
    const sessionResponse = await host.command('sessions.create', { name: 'Research conversation', workspaceId: workspace.id, profileId: profile.id });
    expect(sessionResponse.status, await sessionResponse.clone().text()).toBe(200);
    const session = (await sessionResponse.json()).result;
    await page.goto(host.host.accessUrl);
    await page.evaluate(({ workspaceId, sessionId }) => {
      location.hash = new URLSearchParams({ workspace: workspaceId, session: sessionId }).toString();
    }, { workspaceId: workspace.id, sessionId: session.id });
    await startRun(page);
    const openMenu = page.locator('details[class*="workbench_menu"][open]');
    if (await openMenu.count()) await openMenu.getByLabel('更多菜单', { exact: true }).click();
    await expect(openMenu).toHaveCount(0);
    await expect(page.getByText('Enter 发送 · Shift+Enter 换行', { exact: true })).toBeVisible({ timeout: 30_000 });
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('并行汇总已有的调研记录');
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeEnabled();
    await input.press('Enter');

    const turn = completedTurn(page, 1);
    await expect(turn).toBeVisible({ timeout: 30_000 });
    await expect(turn.getByText('已启动调研工作流。', { exact: true })).toBeVisible();
    const backgroundTasks = page.getByRole('region', { name: '后台任务', exact: true });
    await expect(backgroundTasks).toHaveCount(0);
    const backgroundButton = page.locator('[data-composer="docked"] button[data-background-total-count]');
    const panel = page.getByRole('dialog', { name: '后台任务', exact: true });
    await expect(backgroundButton).toHaveAttribute('data-background-total-count', '2');
    await expect(backgroundButton).toHaveAttribute('data-background-workflow-count', '1');
    await expect(backgroundButton).toHaveAttribute('data-background-subagent-count', '1');
    const typed = backgroundButton.locator('[data-composer-background-layout="typed"]');
    const compact = backgroundButton.locator('[data-composer-background-layout="compact"]');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(typed).toBeHidden();
    await expect(compact).toBeVisible();
    await expect(compact).toHaveText('2');
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(typed).toBeVisible();
    await expect(typed.locator('svg')).toHaveCount(2);
    await expect(compact).toBeHidden();

    const workflow = turn.locator('[data-tool="workflow"]');
    const toggle = workflow.locator('[data-workflow-run-digest]');
    const inspectRun = workflow.locator('[data-workflow-details]');
    const right = page.locator('aside[aria-label="右侧栏"]');
    const run = right.getByRole('region', { name: '工作流运行详情', exact: true });
    const graph = workflow.getByRole('region', { name: '工作流关系图' });
    await expect(workflow).toHaveCount(1);
    await expect(workflow.getByText('工作流运行中', { exact: true })).toBeVisible();
    await expect(graph.getByText(declaredOnlyPhase, { exact: true })).toBeVisible();
    await expect(graph.locator('[data-workflow-agent-pill]')).toHaveCount(0);
    await expect(workflow.locator('summary').filter({ hasText: '关系图' })).toHaveCount(0);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(workflow.locator('[data-workflow-name]')).toHaveText(workflowName);
    await expect(workflow.locator('[data-workflow-counts]')).toHaveText('4 个阶段 · 0 个子代理工作中');
    await expect(workflow.locator('[data-workflow-header] > svg')).toHaveCount(1);
    await expect(workflow.getByText(phase, { exact: true })).toHaveCount(1);
    await expect(workflow.locator('ol')).toHaveCount(0);
    await expect(workflow.getByText(/Workflow launched in background/)).toHaveCount(0);
    await expect(right.getByRole('button', { name: /工作流 Agent/ })).toHaveCount(0);
    await backgroundButton.click();
    await expect(panel.getByRole('button', { name: new RegExp(backgroundSubagent) })).toBeVisible();
    await expect(panel.getByText(foregroundSubagent)).toHaveCount(0);
    await panel.getByRole('button', { name: new RegExp(workflowName) }).click();
    await expect(panel).toBeHidden();
    await expect(run.getByRole('heading', { name: workflowName })).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');

    await advance('activity');
    await expect(run.getByText(activity, { exact: true })).toBeVisible();
    await expect(run.getByText(/2 次工具调用/)).toBeVisible();
    await expect(graph.getByText(phase, { exact: true })).toBeVisible();
    await inspectRun.click();
    await expect(run.getByText(activity, { exact: true })).toBeVisible();
    await expect(right.getByRole('tab', { name: new RegExp(workflowName) })).toHaveCount(1);

    const journalDirectory = join(host.directory, 'claude-config', 'projects', workspace.directory.replace(/[^A-Za-z0-9]/g, '-'), nativeSession, 'subagents', 'workflows', 'wf_research');
    await mkdir(journalDirectory, { recursive: true });
    const journal = join(journalDirectory, 'journal.jsonl');
    const nativeReader = { agentId: 'reader', sessionId: nativeSession };
    const textBlock = (type: string, value: string) => ({ type, text: value });
    const transcript = join(journalDirectory, 'agent-reader.jsonl');
    const firstEntry = { ...nativeReader, type: 'assistant', uuid: 'first', message: { content: [
      textBlock('text', journalLiveOutput),
      ...tools,
      { type: 'thinking', thinking: '核对文件。\n检查行数。' },
      textBlock('thinking', '不可显示的内部内容'),
    ] } };
    await writeFile(transcript, `${JSON.stringify(firstEntry)}\n`);
    await writeFile(journal, `${JSON.stringify({ type: 'started', key: 'journal-step', agentId: 'reader', label: journalAgent, phase: journalPhase })}\n`);
    await expect(graph.getByText(journalPhase, { exact: true })).toBeVisible();
    await expect(workflow.locator('[data-workflow-counts]')).toHaveText(/1 个子代理工作中/);
    await expect(workflow.getByText(journalAgent, { exact: true })).toHaveCount(1);
    await workflow.locator('[data-workflow-header]').click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(graph.locator('[data-workflow-agent-pill]')).toHaveCount(0);
    await expect(graph.locator('[data-workflow-station-fraction]')).toHaveText('0/1');
    await expect(graph.getByText(journalPhase, { exact: true })).toBeVisible();
    await toggle.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const subagentsDirectory = join(journalDirectory, '..', '..');
    const subagentEntries = [
      { type: 'assistant', uuid: 'subagent-first', message: { content: [
        textBlock('text', '开始核对记录。'),
        { type: 'thinking', thinking: '先检查记录时间。', signature: '子代理私有内容' },
        { type: 'redacted_thinking', data: '隐藏的思考' }, ...tools,
      ] } },
      results,
      { type: 'assistant', uuid: 'subagent-final', message: { content: [textBlock('text', nativeSubagentOutput)] } },
    ];
    await writeFile(join(subagentsDirectory, `agent-${nativeSubagentId}.jsonl`), subagentEntries
      .map(entry => JSON.stringify({ ...entry, agentId: nativeSubagentId, sessionId: nativeSession })).join('\n') + '\n');
    await expect(page.getByRole('button', { name: '子代理目录', exact: true })).toHaveCount(0);
    await revealProcessGroups(turn);
    const backgroundReview = turn.locator('[data-tool="subagent"][data-background]').filter({ hasText: backgroundSubagent });
    await expect(backgroundReview).toContainText('执行中');
    const childRow = turn.locator('[data-tool="subagent"]').filter({ hasText: nativeSubagentName });
    await childRow.getByRole('button', { name: /在右侧栏查看/ }).click();
    const child = right.getByRole('region', { name: '子代理详情', exact: true });
    await expect(child.locator('[data-final-reply]')).toContainText(nativeSubagentOutput);
    const childWork = child.locator('[data-turn-work]');
    await expect(childWork).toHaveAttribute('aria-expanded', 'false');
    await expect(child.getByText('开始核对记录。')).toBeHidden();
    await childWork.click();
    await expect(child.getByText('开始核对记录。')).toBeVisible();
    const childThought = child.locator('[data-thought]');
    await childThought.getByRole('button', { name: '思考' }).click();
    await expect(childThought.getByText('先检查记录时间。', { exact: true })).toBeVisible();
    await expect(child).not.toContainText(/子代理私有内容|隐藏的思考/);
    await expect(child.locator('[data-final-reply]')).not.toContainText('先检查记录时间。');
    await child.locator('[data-chat-group] > button').click();
    await checkToolDetails(child);
    await childWork.click();
    await expect(child.locator('[data-final-reply]')).toBeVisible();
    const output = right.getByRole('region', { name: '工作流 Agent 输出' });
    await graph.getByRole('button', { name: new RegExp(journalAgent) }).click();
    await expect(output.getByRole('heading', { name: journalAgent, exact: true })).toBeVisible();
    const agentReply = output.getByLabel('Agent 回复', { exact: true }).filter({ hasText: journalLiveOutput });
    await expect(agentReply.getByText(journalLiveOutput, { exact: true })).toBeVisible();
    const conversationReply = turn.getByLabel('Agent 回复', { exact: true }).filter({ hasText: '已启动调研工作流。' });
    await expect(agentReply).toHaveClass((await conversationReply.getAttribute('class'))!);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(output.locator('[data-chat-running]')).toBeVisible();
    await expect(output.locator('[data-chat-group] > button [data-reasoning-streaming-line]')).toHaveText('检查行数。');
    await output.locator('[data-chat-group] > button').click();
    await checkToolDetails(output, () => appendFile(transcript, `${JSON.stringify({ ...nativeReader, ...results })}\n`));
    await expect(output.locator('[data-thought] [data-reasoning-streaming-line]')).toHaveText('检查行数。');
    await output.getByRole('heading', { name: journalAgent }).click();
    await expect(output.getByText('不可显示的内部内容', { exact: true })).toHaveCount(0);
    await appendFile(transcript, `${JSON.stringify({ ...nativeReader, type: 'assistant', uuid: 'second', message: { content: [textBlock('text', `${'a'.repeat(2600)}\n进一步核对了记录。`)] } })}\n`);
    await expect(output).toContainText('进一步核对了记录。');
    await expect(output.getByText(journalLiveOutput, { exact: true })).toBeVisible();
    await appendFile(journal, `${JSON.stringify({ type: 'result', key: 'journal-step', agentId: 'reader', result: journalResultBody })}\n`);
    const journalCode = output.locator('code').filter({ hasText: journalResult });
    await expect(journalCode).toBeVisible();
    await expect(journalCode).toContainText('**输入清单**');
    await expect(journalCode).toContainText('9007199254740993');
    const work = output.locator('[data-turn-work]');
    await expect(work).toHaveAttribute('aria-expanded', 'false');
    await expect(output.locator('[data-chat-running]')).toHaveCount(0);
    await expect(agentReply).toBeHidden();
    await expect(workflow.locator('[data-workflow-kind]')).toHaveText('工作流运行中');
    await work.click();
    await expect(agentReply).toBeVisible();
    await expect(journalCode).toBeVisible();

    await advance('detail');
    await expect(graph.getByText(phase, { exact: true })).toBeVisible();
    await expect(graph.locator('[data-workflow-link]')).toHaveCount(2);
    await expect(graph.locator('[data-workflow-station][data-workflow-track="1"]')).toBeVisible();
    const more = graph.locator('[data-workflow-more]');
    await expect(more).toContainText('还有 2 个');
    await more.click();
    const roster = run.locator('[data-workflow-phase-roster]');
    await expect(roster.locator('[data-workflow-agent-pill]')).toHaveCount(7);
    await expect(graph.locator('[data-workflow-agent-pill]')).toHaveCount(7);
    await roster.getByRole('button', { name: /复核分项 6/ }).click();
    await expect(output.locator('[data-final-reply]')).toContainText('第 6 项复核通过。');
    await graph.getByRole('button', { name: new RegExp(actor) }).click();
    await expect(output.getByRole('heading', { name: actor, exact: true })).toBeVisible();
    await expect(output.getByText(actorResult, { exact: true })).toBeVisible();

    // When the last child finishes, the same control opens the sole workflow directly.
    await advance('finish-review');
    await expect(backgroundButton).toHaveAttribute('data-background-total-count', '1');
    await expect(backgroundButton).toHaveAttribute('data-background-subagent-count', '0');
    await backgroundButton.click();
    await expect(run.getByRole('heading', { name: workflowName })).toBeVisible();
    await expect(panel).toBeHidden();
    await advance('finish');
    await expect(workflow.getByText('工作流已完成', { exact: true })).toBeVisible();
    await expect(workflow.locator('[data-workflow-counts]')).toHaveText(/9 个子代理$/);
    await inspectRun.click();
    await expect(run.getByRole('heading', { name: '运行结果', exact: true })).toBeVisible();
    await expect(run.getByText(result, { exact: true })).toBeVisible();
    await expect(run.getByText('迟到的运行中报告', { exact: true })).toHaveCount(0);
    await expect(backgroundTasks).toHaveCount(0);
    await expect(backgroundButton).toHaveCount(0);
    await expect(backgroundReview).toContainText('已完成');
    await backgroundReview.locator('button[aria-expanded="false"]').click();
    await expect(backgroundReview.getByText(backgroundResult, { exact: true })).toBeVisible();
    await run.getByRole('button', { name: '工作流脚本', exact: true }).click();
    await expect(run.locator('pre').filter({ hasText: 'return await agent' })).toBeVisible();

    await right.getByRole('button', { name: '关闭右侧栏' }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await host.restart();
    await page.reload();
    await expect(turn).toBeVisible({ timeout: 30_000 });
    await expect(backgroundTasks).toHaveCount(0);
    await expect(backgroundButton).toHaveCount(0);
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
    await expect(workflow).toHaveCount(1);
    await expect(workflow.getByText('工作流已完成', { exact: true })).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(graph.getByText(phase, { exact: true })).toBeVisible();
    await expect(workflow.getByText(phase, { exact: true })).toHaveCount(1);
    expect(await graph.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
    const nextStation = graph.locator('[data-workflow-ledge="end"] button').first();
    await expect(nextStation).toBeVisible();
    await nextStation.click();
    await expect(graph.locator('[data-workflow-ledge="start"]')).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await graph.getByRole('button', { name: new RegExp(journalAgent) }).click();
    await expect(journalCode).toBeVisible();
    await expect(output.getByText(journalLiveOutput, { exact: true })).toBeVisible();
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
  } finally {
    await page.goto('about:blank').catch(() => {});
    await host.close();
  }
});
