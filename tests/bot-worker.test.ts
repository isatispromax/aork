import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, test } from 'vitest';
import type { SessionsProjection } from '@aork/contracts/session';
import type { Bot, BotsOverview } from '../plugins/bots/src/types.js';
import { proposedTask } from '../plugins/bots/src/worker-server.js';
import { botHost } from './fixtures/bot-host.js';

const execute = promisify(execFile);
const wait = { timeout: 12_000, interval: 100 };
let host: Awaited<ReturnType<typeof botHost>> | undefined;
afterEach(async () => { await host?.close(); host = undefined; });

async function setup(delayMs = 0) {
  const f = host = await botHost(delayMs);
  const { directory, workspaceId, profileId, command, snapshot } = f;
  const git = async (...args: string[]) => (await execute('git', args, {
    cwd: directory, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })).stdout.trim();
  const spec = { workspaceId, profileId, avatar: 'A1', name: '开发助手', purpose: '完成开发任务' };
  const bot = await command<Bot>('bots.create', spec);
  const payload = { botId: bot.id, sourceSessionId: bot.homeSessionId, task: '修复重连逻辑，然后运行测试。' };
  const overview = () => snapshot<BotsOverview>('bots.overview');
  const session = (sessionId: string) => snapshot<SessionsProjection>('sessions.overview').sessions.find(row => row.session.id === sessionId);
  return { ...f, git, spec, bot, payload, overview, session };
}

test('Agent worker proposals carry only editable task text', () => {
  const block = (value: string) => '建议\n```aork-worker\n' + value + '\n```';
  expect(proposedTask(block('{"task":" 开发一个新功能 "}'))).toBe('开发一个新功能');
  for (const invalid of ['{"task":"修改", "directory":"/tmp"}', '{"task":"修改", "branch":"main"}', '{}', '{']) {
    expect(proposedTask(block(invalid))).toBeUndefined();
  }
  expect(proposedTask('{"task":"do this"}')).toBeUndefined();
});

test('a Worker gets a fresh committed checkout and its own Session, shares only a bounded result with the source, and survives deletion', async () => {
  const { command, directory, git, payload, bot, session, overview, restart } = await setup();
  await git('init', '-q');
  await writeFile(join(directory, 'file.txt'), 'committed');
  await git('add', 'file.txt');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
  const base = await git('rev-parse', 'HEAD');
  const branch = await git('symbolic-ref', 'HEAD');
  await writeFile(join(directory, 'file.txt'), 'uncommitted');
  await writeFile(join(directory, 'local.txt'), 'local only');
  // A chat can still be active while it delegates code work.
  await command('sessions.startRun', { sessionId: bot.homeSessionId });
  await expect.poll(() => session(bot.homeSessionId)?.execution.state, wait).toBe('ready');
  const id = crypto.randomUUID();
  const start = () => command('bots.startWorker', payload, id);
  const [worker, duplicate] = await Promise.all([start(), start()]);
  expect(duplicate).toEqual(worker);
  const link = overview().chats.find(chat => chat.sessionId === worker.sessionId);
  expect(link).toMatchObject({
    kind: 'worker', botId: bot.id, workspaceId: worker.workspaceId,
    worker: { branch: worker.branch, base, providerId: bot.providerId, sourceSessionId: bot.homeSessionId },
  });
  const dir = session(worker.sessionId)!.session.workspace.directory;
  expect(dir).not.toEqual(await realpath(directory));
  expect(await readFile(join(dir, 'file.txt'), 'utf8')).toBe('committed');
  await expect(readFile(join(dir, 'local.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(directory, 'file.txt'), 'utf8')).toBe('uncommitted');
  expect(await git('symbolic-ref', 'HEAD')).toEqual(branch);
  expect(await git('rev-parse', worker.branch)).toEqual(base);
  await expect.poll(() => overview().jobs[0], wait).toMatchObject({
    id: worker.jobId, status: 'completed', workerId: link!.worker!.id, workerSummary: 'hello from agent',
  });
  const workerWire = await readFile(join(dir, 'wire.jsonl'), 'utf8');
  expect(workerWire).toContain(payload.task);
  expect(workerWire).toContain(worker.branch);
  expect(workerWire).not.toContain('aork-worker');
  await command('sessions.sendText', { sessionId: bot.homeSessionId, text: '汇总改动' });
  await expect.poll(() => session(bot.homeSessionId)?.currentTurn?.state, wait).toBe('completed');
  const wire = await readFile(join(directory, 'wire.jsonl'), 'utf8');
  expect(wire).toContain(worker.branch);
  expect(wire).toContain('hello from agent');
  await expect.poll(() => session(worker.sessionId)?.execution.state, wait).toBe('stopped');
  await restart();
  expect(await start()).toEqual(worker);
  expect((await git('worktree', 'list', '--porcelain')).match(/^worktree /gm)).toHaveLength(2);
  await command('bots.delete', { id: bot.id });
  expect(overview().chats).toEqual([]);
  expect(session(worker.sessionId)?.session.workspace.directory).toBe(dir);
  expect(await readFile(join(dir, 'wire.jsonl'), 'utf8')).toBe(workerWire);
});

test('workers refuse unsupported directories, foreign and stale chats, paused bots and client-selected destinations', async () => {
  const { command, git, directory, profileId, spec, payload, overview, bot } = await setup();
  await expect(command('bots.startWorker', payload)).rejects.toMatchObject({ code: 'BOT_WORKTREE_FAILED' });
  await git('init', '-q');
  await expect(command('bots.startWorker', payload)).rejects.toMatchObject({ code: 'BOT_WORKTREE_FAILED' });
  const sub = join(directory, 'sub');
  await mkdir(sub);
  const { id } = await command('workspace.create', { workspace: { directory: sub } });
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial', '--allow-empty');
  const other = await command<Bot>('bots.create', { ...spec, workspaceId: id, profileId, name: '小蓝' });
  await expect(command('bots.startWorker', { ...payload, botId: other.id, sourceSessionId: other.homeSessionId }))
    .rejects.toMatchObject({ code: 'BOT_WORKTREE_FAILED' });
  await expect(command('bots.startWorker', { ...payload, sourceSessionId: other.homeSessionId }))
    .rejects.toMatchObject({ code: 'BOT_WORKER_SOURCE' });
  await expect(command('bots.startWorker', payload, undefined, 'other')).rejects.toMatchObject({ code: 'BOT_NOT_FOUND' });
  await expect(command('bots.startWorker', { ...payload, sourceTurnId: crypto.randomUUID() })).rejects.toMatchObject({ code: 'BOT_WORKER_STALE' });
  await expect(command('bots.startWorker', { ...payload, directory: sub })).rejects.toMatchObject({ code: 'INVALID_PAYLOAD' });
  await command('bots.pause', { id: bot.id, paused: true });
  await expect(command('bots.startWorker', payload)).rejects.toMatchObject({ code: 'BOT_PAUSED' });
  expect(overview().jobs).toEqual([]);
  expect((await git('worktree', 'list', '--porcelain')).match(/^worktree /gm)).toHaveLength(1);
});

test('a development Host may create ignored worktrees and cancel the exact delegated Turn', async () => {
  const { command, directory, git, spec, overview, session } = await setup(5000);
  const root = dirname(directory);
  await git('-C', root, 'init', '-q');
  await git('-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial', '--allow-empty');
  const workspace = await command('workspace.create', { workspace: { directory: root } });
  const bot = await command<Bot>('bots.create', {
    ...spec, workspaceId: workspace.id, name: '开发环境', configuration: { '$mode': 'only-for-original-agent' },
  });
  const payload = { botId: bot.id, sourceSessionId: bot.homeSessionId, task: '检查任务' };
  await expect(command('bots.startWorker', payload)).rejects.toMatchObject({ code: 'BOT_WORKTREE_FAILED' });
  await writeFile(join(root, '.gitignore'), 'data/\n');
  const alternate = await command('agents.createProfile', {
    name: 'Other Agent', providerId: 'session.plain', parameters: {}, versionRequirement: '^1.0.0', authentication: 'none',
  });
  const { sessionId, jobId } = await command('bots.startWorker', { ...payload, profileId: alternate.id });
  expect(session(sessionId)?.session.profile.id).toBe(alternate.id);
  expect(overview().chats.find(row => row.sessionId === sessionId)?.configuration).toBeUndefined();
  expect(overview().chats.find(row => row.sessionId === bot.homeSessionId)?.configuration).toEqual(bot.configuration);
  await expect.poll(() => session(sessionId)?.currentTurn?.state, wait).toBe('running');
  await expect(command('bots.stopWorker', { jobId }, undefined, 'stranger')).rejects.toMatchObject({ code: 'BOT_WORKER_NOT_FOUND' });
  await command('bots.stopWorker', { jobId });
  const current = session(sessionId);
  expect(current?.currentTurn?.state).toMatch(/cancelling|cancelled/);
  expect(current?.session.workspace.directory.startsWith(join(await realpath(root), 'data', 'workspaces', 'worker-'))).toBe(true);
});
