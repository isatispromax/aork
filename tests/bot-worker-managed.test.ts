import { execFile } from 'node:child_process';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, test } from 'vitest';
import type { SessionsProjection } from '@aork/contracts/session';
import type { Bot, BotsOverview } from '../plugins/bots/src/types.js';
import type { CleanupPreview } from '../plugins/bots/src/worker-types.js';
import { botHost } from './fixtures/bot-host.js';

const execute = promisify(execFile);
const wait = { timeout: 12_000, interval: 100 };
let host: Awaited<ReturnType<typeof botHost>> | undefined;
afterEach(async () => { await host?.close(); host = undefined; });

async function setup(auto: boolean) {
  const instance = host = await botHost();
  const { directory, workspaceId, profileId, command, snapshot } = instance;
  const git = async (cwd: string, ...args: string[]) => (await execute('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args,
  ], { cwd, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })).stdout.trim();
  await git(directory, 'init', '-q', '-b', 'main');
  await git(directory, 'commit', '-qm', 'initial', '--allow-empty');
  const bot = await command<Bot>('bots.create', {
    ...(auto && { targetWorkspaceId: workspaceId }), profileId, avatar: 'A1', name: '开发助手', purpose: '完成开发任务',
  });
  const overview = () => snapshot<BotsOverview>('bots.overview');
  const session = (sessionId: string) => snapshot<SessionsProjection>('sessions.overview').sessions.find(row => row.session.id === sessionId);
  await expect.poll(() => overview().jobs.find(j => j.id === bot.kickoffJobId)?.status, wait).toBe('completed');
  await expect.poll(() => session(bot.homeSessionId)?.execution.state, wait).toBe('stopped');
  return { ...instance, git, bot, session, overview };
}

test('a live private request dispatches only into the authorized target, reports once and follows up in the same Worker', async () => {
  const { command, directory, workspaceId, bot, session, overview, restart, snapshot } = await setup(true);
  expect(bot.workspaceId).not.toBe(workspaceId);
  expect(bot.homeDirectory).toBeTruthy();
  // Teach this test's local ACP fixture to request work only on these exact user messages.
  const agent = join(dirname(directory), 'agent.mjs');
  const original = await readFile(agent, 'utf8');
  const dispatch = '```aork-worker\n{"action":"dispatch","task":"实现断线重试"}\n```';
  const ask = async (text: string, proposal: string) => {
    await writeFile(agent, original.replace("'hello from agent'",
      "JSON.stringify(params.prompt).includes(" + JSON.stringify(text) + ") ? " + JSON.stringify(proposal) + " : 'hello from agent'"));
    await command('sessions.startRun', { sessionId: bot.homeSessionId });
    await expect.poll(() => session(bot.homeSessionId)?.execution.state, wait).toBe('ready');
    await command('sessions.sendText', { sessionId: bot.homeSessionId, text });
  };
  await ask('请安排测试开发', dispatch);
  await expect.poll(() => overview().jobs.find(j => j.workerId)?.status, wait).toBe('completed');
  const worker = overview().chats.find(c => c.worker)!;
  expect(worker.worker?.managed?.targetId).toBe(workspaceId);
  expect(worker.workspaceId).not.toBe(workspaceId);
  await expect(command('bots.startWorker', {
    botId: bot.id, sourceSessionId: bot.homeSessionId, sourceTurnId: worker.worker!.sourceTurnId, task: '重复任务',
  })).rejects.toMatchObject({ code: 'BOT_WORKER_STALE' });
  await expect.poll(() => overview().jobs.find(j => j.workerReportFor)?.status, wait).toBe('completed');
  await restart();
  const follow = '```aork-worker\n' + JSON.stringify({ action: 'followUp', workerId: worker.worker!.id, task: '补充边界用例' }) + '\n```';
  await ask('再安排边界用例', follow);
  await expect.poll(() => overview().jobs.filter(j => j.workerReportFor && j.status === 'completed'), wait).toHaveLength(2);
  expect(overview().jobs.filter(j => j.workerId).map(j => j.sessionId)).toEqual([worker.sessionId, worker.sessionId]);
  expect(overview().chats.filter(chat => chat.worker)).toHaveLength(1);
  await command('bots.setWorkerDelegation', { id: bot.id, enabled: false });
  await restart();
  await ask('请检查一项手工派发', dispatch);
  const source = { botId: bot.id, sourceSessionId: bot.homeSessionId };
  await expect.poll(() => snapshot('bots.workerProposal', source).proposal, wait).toMatchObject({ task: '实现断线重试' });
  expect(overview().jobs.filter(j => j.workerId)).toHaveLength(2);
});

test('unbound bots require explicit permission, takeover is excluded and cleanup revalidates the preview', async () => {
  const { command, directory, workspaceId, bot, session, overview, invoke, git } = await setup(false);
  const payload = { botId: bot.id, sourceSessionId: bot.homeSessionId, task: '完成测试' };
  await expect(command('bots.startWorker', payload)).rejects.toMatchObject({ code: 'BOT_WORKER_TARGET' });
  await expect(command('bots.startWorker', { ...payload, confirmedWorkspaceId: bot.inboxWorkspaceId, takeover: true }))
    .rejects.toMatchObject({ code: 'BOT_WORKER_TARGET' });
  const takeover = await command('bots.startWorker', { ...payload, confirmedWorkspaceId: workspaceId, takeover: true });
  expect(takeover.workspaceId).toBe(workspaceId);
  const { sessionId, jobId, branch } = await command('bots.startWorker', { ...payload, confirmedWorkspaceId: workspaceId });
  const preview = () => invoke<CleanupPreview[]>('bots.previewWorkerCleanup', { id: bot.id });
  await expect.poll(() => overview().jobs.find(j => j.id === jobId)?.status, wait).toBe('completed');
  await expect.poll(() => session(sessionId)?.execution.state, wait).toBe('stopped');
  expect(await preview()).toMatchObject([{ sessionId, eligible: false }]);
  const dir = session(sessionId)!.session.workspace.directory;
  await rm(join(dir, 'wire.jsonl'));
  await git(dir, 'commit', '-qm', 'done', '--allow-empty');
  await git(directory, 'merge', '--ff-only', branch);
  expect(await preview()).toMatchObject([{ sessionId, eligible: true }]);
  await writeFile(join(dir, 'notes'), 'keep');
  const clean = () => invoke('bots.cleanWorker', { id: bot.id, sessionId });
  await expect(clean()).rejects.toMatchObject({ code: 'BOT_WORKER_KEEP' });
  expect(await readFile(join(dir, 'notes'), 'utf8')).toBe('keep');
  await rm(join(dir, 'notes'));
  expect(await clean()).toMatchObject({ state: 'removed', branch });
  expect(overview().workerHistory?.[bot.id]?.[0]).toMatchObject({ sessionId, state: 'removed' });
  expect(await git(directory, 'rev-parse', branch)).toBe(await git(directory, 'rev-parse', 'HEAD'));
  expect(await preview()).toEqual([]);
  expect(session(sessionId)?.session.id).toBe(sessionId);
});

test('another session protects an otherwise clean managed checkout and the cleanup preference survives restart', async () => {
  const { command, workspaceId, profileId, bot, session, overview, invoke, restart } = await setup(false);
  await command('bots.setWorkerCleanup', { id: bot.id, enabled: false });
  const worker = await command('bots.startWorker', {
    botId: bot.id, sourceSessionId: bot.homeSessionId, task: '任务', confirmedWorkspaceId: workspaceId,
  });
  await expect.poll(() => overview().jobs.find(j => j.id === worker.jobId)?.status, wait).toBe('completed');
  await expect.poll(() => session(worker.sessionId)?.execution.state, wait).toBe('stopped');
  await command('sessions.create', { profileId, workspaceId: worker.workspaceId });
  await restart();
  expect(overview().bots[0]?.workerCleanup).toBe(false);
  expect(await invoke('bots.previewWorkerCleanup', { id: bot.id })).toMatchObject([{ eligible: false, reason: '还有其他会话使用此工作区。' }]);
});
