import { afterEach, expect, test } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionsProjection } from '@aork/contracts/session';
import type { Automation, Bot, BotsOverview, Chat, Group, Job, Post } from '../plugins/bots/src/types.js';
import { botHost } from './fixtures/bot-host.js';

let fixture: Awaited<ReturnType<typeof botHost>> | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });

async function setup(delayMs = 0) {
  const host = fixture = await botHost(delayMs);
  const { command, snapshot, workspaceId, profileId, directory } = host;
  const overview = () => snapshot<BotsOverview>('bots.overview');
  const wire = async () => (await readFile(join(directory, 'wire.jsonl'), 'utf8')).trim().split('\n');
  const runState = (id: string) => snapshot<SessionsProjection>('sessions.overview').sessions.find(row => row.session.id === id)?.execution.state;
  const spec = { workspaceId, profileId, avatar: 'A1', name: '小蓝', purpose: '核对代码改动' };
  const bot = await command<Bot>('bots.create', spec);
  return { ...host, overview, wire, runState, spec, bot };
}
const wait = { timeout: 12_000, interval: 100 };

test('Bot Home and new chats keep identity and memory off the user transcript, scoped to the owner', async () => {
  const f = await setup();
  const { bot, command, overview, snapshot, spec } = f;
  expect(overview().chats).toMatchObject([{ kind: 'home', sessionId: bot.homeSessionId }]);
  expect(f.runState(bot.homeSessionId)).toBe('not-started');
  expect(snapshot('bots.overview', {}, 'other').bots).toEqual([]);
  await expect(command('bots.memory', { id: bot.id, memory: 'x' }, undefined, 'other')).rejects.toMatchObject({ code: 'BOT_NOT_FOUND' });
  await expect(command('bots.create', spec)).rejects.toMatchObject({ code: 'BOT_NAME_TAKEN' });
  await command('bots.memory', { id: bot.id, memory: '团队使用 C11' });
  await expect(command('bots.memory', { id: bot.id, memory: '旧窗口的改动', expectedMemory: '' }))
    .rejects.toMatchObject({ code: 'BOT_MEMORY_CHANGED' });
  await f.restart();
  expect(overview().bots[0]?.memory).toBe('团队使用 C11');
  const chat = await command<Chat>('bots.newChat', { id: bot.id });
  for (const sessionId of [bot.homeSessionId, chat.sessionId]) {
    await command('sessions.startRun', { sessionId });
    await expect.poll(() => f.runState(sessionId), wait).toBe('ready');
    await command('sessions.sendText', { sessionId, text: '检查模块' });
    const read = () => snapshot('sessions.timeline', { sessionId });
    await expect.poll(() => read().turns[0]?.state, wait).toBe('completed');
    expect(read().messages.map((m: { text: string }) => m.text)).toEqual(['检查模块', 'hello from agent']);
  }
  expect(overview().chats.find(c => c.sessionId === chat.sessionId)?.name).toBe('检查模块');
  const lines = await f.wire();
  expect(lines).toHaveLength(2);
  for (const line of lines) {
    expect(line).toContain(spec.purpose);
    expect(line).toContain('团队使用 C11');
    expect(line).toContain('检查模块');
  }
  await command('bots.pause', { id: bot.id, paused: true });
  await expect(command('sessions.sendText', { sessionId: chat.sessionId, text: '暂停中' })).rejects.toMatchObject({ code: 'SESSION_CONTEXT_UNAVAILABLE', message: expect.stringContaining('恢复') });
  await expect(command('bots.newChat', { id: bot.id })).rejects.toMatchObject({ code: 'BOT_PAUSED' });
  await command('bots.delete', { id: bot.id });
  expect(overview().bots).toEqual([]);
  expect(overview().chats).toEqual([]);
  expect(snapshot('sessions.timeline', { sessionId: chat.sessionId }).messages).toHaveLength(2);
});

test('scheduled and manual delivery use real Runs, survive restart, and accept a given job once', async () => {
  const f = await setup();
  const { command, overview, bot } = f;
  const manual = await command<Automation>('bots.saveAutomation', {
    botId: bot.id, name: '日报', prompt: '汇总今天的进度', enabled: false, schedule: { kind: 'daily', time: '10:00' },
  });
  const commandId = crypto.randomUUID();
  const run = () => command<Job>('bots.runAutomation', { id: manual.id }, commandId);
  const job = await run();
  expect(await run()).toEqual(job);
  await expect(command('bots.runAutomation', { id: manual.id })).rejects.toMatchObject({ code: 'BOT_BUSY' });
  const done = () => overview().jobs.filter(j => j.status === 'completed');
  await expect.poll(() => overview().jobs[0], wait).toMatchObject({ id: job.id, status: 'completed' });
  await expect.poll(() => f.runState(job.sessionId), wait).toBe('stopped');
  const event = await command<Automation>('bots.saveAutomation', {
    botId: bot.id, name: '提醒', prompt: '检查对话', enabled: true,
    schedule: { kind: 'once', at: new Date(Date.now() + 1200).toISOString() },
  });
  await f.restart();
  await expect.poll(() => done().length, wait).toBe(2);
  expect(overview().automations.find(a => a.id === event.id)).toMatchObject({ enabled: false });
  await f.restart();
  expect(await run()).toEqual(job);
  expect(overview().jobs).toHaveLength(2);
  expect(await f.wire()).toHaveLength(2);
  await command('bots.setEnabled', { enabled: false });
  await expect(command('bots.runAutomation', { id: manual.id })).rejects.toMatchObject({ code: 'BOT_PAUSED' });
});

test('a group shows public output while its Bots are running and only hands off completed replies', async () => {
  const { bot, command, snapshot, spec, wire } = await setup(2000);
  const other = await command<Bot>('bots.create', { ...spec, name: '小青' });
  const memberIds = [bot.id, other.id];
  const { id: groupId } = await command<Group>('bots.saveGroup', { name: '评审组', memberIds });
  const first = () => snapshot<{ posts: Post[] }>('bots.posts', { groupId }).posts[0]?.jobs;
  await command('bots.post', { groupId, text: '一起检查', recipientIds: memberIds });
  await expect.poll(() => first()?.map(job => [job.status, job.preview, job.reply]), wait)
    .toEqual([['running', 'hello from agent', ''], ['running', 'hello from agent', '']]);
  await command('bots.post', { groupId, text: '还有什么？', recipientIds: [other.id] });
  await expect.poll(() => first()?.map(job => job.status), wait).toEqual(['completed', 'completed']);
  await expect.poll(async () => (await wire()).length, wait).toBe(3);
  expect((await wire())[2]).not.toMatch(/hello from agent|private notes/);
  expect(first()?.map(job => job.reply)).toEqual(['hello from agent', 'hello from agent']);
  expect(first()?.some(job => job.preview !== undefined)).toBe(false);
});

test('group fanout validates all recipients, captures agent replies, and routes only selected members', async () => {
  const f = await setup();
  const { bot, command, snapshot, overview, workspaceId } = f;
  const other = await command<Bot>('bots.create', {
    providerId: 'session.plain', workspaceId, name: '小青', avatar: 'H2', purpose: '检查测试覆盖率',
    automations: [{ name: '早报', prompt: '总结测试', schedule: { kind: 'weekdays', time: '08:00' } }],
  });
  expect(overview().automations).toMatchObject([{ botId: other.id, enabled: false }]);
  const memberIds = [bot.id, other.id];
  const { id: groupId } = await command<Group>('bots.saveGroup', { name: '评审组', memberIds });
  const post = (text: string, recipientIds = memberIds) => command('bots.post', { groupId, text, recipientIds });
  const posts = () => snapshot<{posts: Post[]}>('bots.posts', { groupId }).posts;
  await expect(post('无权访问', [bot.id, crypto.randomUUID()])).rejects.toMatchObject({ code: 'BOT_NOT_MEMBER' });
  expect(posts()).toEqual([]);
  expect(overview().chats).toHaveLength(2);
  await post('请各自检查');
  await expect.poll(() => posts()[0]?.jobs.map(j => j.reply), wait).toEqual(['hello from agent', 'hello from agent']);
  await post('@小青 请总结', [other.id]);
  await expect.poll(() => posts()[1]?.jobs, wait).toMatchObject([{ botId: other.id, status: 'completed' }]);
  const lines = await f.wire();
  expect(lines).toHaveLength(3);
  expect(lines[2]).toContain('hello from agent');
  expect(lines[2]).toContain('检查测试覆盖率');
  expect(lines[2]).not.toContain(bot.purpose);
  const [first, followUp] = posts();
  const responder = first!.jobs.find(job => job.botId === other.id)!;
  expect(followUp!.jobs[0]?.sessionId).toBe(responder.sessionId);
  expect(responder.sessionId).not.toBe(other.homeSessionId);
  await command('bots.deleteGroup', { id: groupId });
  expect(overview().groups).toEqual([]);
  expect(() => posts()).toThrow();
  expect(overview().chats).toHaveLength(4);
  expect(overview().chats.filter(chat => chat.kind === 'group').map(chat => chat.sessionId).sort())
    .toEqual(first!.jobs.map(job => job.sessionId).sort());
});

test('a direct mention starts a separate chat, and a disabled Bot cannot be woken from other entry points', async () => {
  const { bot, command, overview, wire, runState } = await setup();
  const id = bot.id;
  const chat = await command<Chat>('bots.ask', { id, text: '打开测试报告' });
  expect(chat.sessionId).not.toBe(bot.homeSessionId);
  expect(runState(bot.homeSessionId)).toBe('not-started');
  await expect.poll(() => overview().jobs[0], wait).toMatchObject({ status: 'completed', sessionId: chat.sessionId });
  expect((await wire())[0]).toContain('打开测试报告');
  await command('bots.setEnabled', { enabled: false });
  await expect(command('bots.ask', { id, text: '不能送达' })).rejects.toMatchObject({ code: 'BOT_PAUSED' });
  await expect(command('sessions.startRun', { sessionId: bot.homeSessionId })).rejects.toMatchObject({ code: 'BOT_PAUSED' });
  expect(await wire()).toHaveLength(1);
});

test('automations reuse only their own idle chats, opt out and skip occurrences while paused', async () => {
  const { bot, command, overview, runState, wire } = await setup();
  const recipe = { botId: bot.id, name: '日'.repeat(95), prompt: '总结', schedule: { kind: 'daily', time: '10:00' }, enabled: false };
  const { id } = await command<Automation>('bots.saveAutomation', recipe);
  const run = async () => {
    const job = await command<Job>('bots.runAutomation', { id });
    await expect.poll(() => overview().jobs[0], wait).toMatchObject({ status: 'completed', id: job.id });
    await expect.poll(() => runState(job.sessionId), wait).toBe('stopped');
    return job.sessionId;
  };
  const first = await run();
  expect(await run()).toBe(first);
  await command('bots.saveAutomation', { ...recipe, id, reuseSession: false });
  expect(await run()).not.toBe(first);
  await command('bots.pause', { id: bot.id, paused: true });
  await command('bots.saveAutomation', { ...recipe, id, enabled: true, schedule: { kind: 'once', at: new Date(Date.now() + 500).toISOString() } });
  await new Promise(resolve => setTimeout(resolve, 750));
  await command('bots.pause', { id: bot.id, paused: false });
  expect(overview().automations[0]).toMatchObject({ enabled: false, lastError: expect.stringContaining('错过') });
  expect(await wire()).toHaveLength(3);
});

test('pausing after admission cancels a waiting job and recovers an archived Home without deleting the original', async () => {
  const { command, bot, overview, snapshot, spec } = await setup();
  const { id, homeSessionId } = bot;
  await command('bots.ask', { id, text: '延迟任务' });
  await command('bots.pause', { id, paused: true });
  expect(overview().jobs[0]?.status).toBe('cancelled');
  await command('bots.pause', { id, paused: false });
  await command('sessions.archive', { id: homeSessionId });
  expect(overview().chats.some(c => c.sessionId === homeSessionId)).toBe(false);
  const home = await command<Chat>('bots.newChat', { id });
  expect(overview().bots[0]?.homeSessionId).toBe(home.sessionId);
  expect(home.kind).toBe('home');
  const next = await command<Bot>('bots.update', { id, ...spec, name: '小蓝 2' });
  expect(next.homeSessionId).toBe(home.sessionId);
  expect(snapshot('sessions.overview').sessions).toContainEqual(expect.objectContaining({
    session: expect.objectContaining({ id: homeSessionId, status: 'archived' }),
  }));
});

test('pending tasks never reuse or stop a manually connected Agent, and a profile switch withdraws pending work', async () => {
  const { bot, command, overview, runState, spec, wire } = await setup();
  const chat = await command<Chat>('bots.ask', { id: bot.id, text: '不应发给手动连接的 Agent' });
  await command('sessions.startRun', { sessionId: chat.sessionId });
  await expect.poll(() => overview().jobs[0]?.status, wait).toBe('failed');
  await expect.poll(() => runState(chat.sessionId), wait).toBe('ready');
  await command('sessions.sendText', { sessionId: chat.sessionId, text: '用户的消息' });
  await expect.poll(async () => (await wire().catch(() => [])).length, wait).toBe(1);
  expect((await wire())[0]).toContain('用户的消息');
  const profile = await command('agents.createProfile', {
    name: 'Other Agent', providerId: 'session.plain', parameters: {}, versionRequirement: '^1.0.0', authentication: 'none',
  });
  const queued = await command<Chat>('bots.ask', { id: bot.id, text: '旧任务' });
  const changed = await command<Bot>('bots.update', { id: bot.id, ...spec, profileId: profile.id });
  expect(changed.homeSessionId).not.toBe(bot.homeSessionId);
  expect(overview().jobs.find(job => job.sessionId === queued.sessionId)?.status).toBe('cancelled');
  expect(runState(chat.sessionId)).toBe('ready');
});

test('a revised Agent profile forces a new automation chat and a fresh Home on save', async () => {
  const { bot, command, overview, runState, spec } = await setup();
  const { id } = await command<Automation>('bots.saveAutomation', {
    botId: bot.id, name: '变更摘要', prompt: '生成摘要', schedule: { kind: 'daily', time: '10:00' }, enabled: false,
  });
  const first = await command<Job>('bots.runAutomation', { id });
  await expect.poll(() => overview().jobs[0]?.status, wait).toBe('completed');
  await expect.poll(() => runState(first.sessionId), wait).toBe('stopped');
  await command('agents.editProfile', {
    id: bot.profileId, expectedRevision: 1, name: 'Edited Agent', providerId: 'session.plain',
    parameters: {}, versionRequirement: '^1.0.0', authentication: 'none',
  });
  const second = await command<Job>('bots.runAutomation', { id });
  expect(second.sessionId).not.toBe(first.sessionId);
  await expect.poll(() => overview().jobs[0]?.status, wait).toBe('completed');
  const refreshed = await command<Bot>('bots.update', { ...spec, id: bot.id });
  expect(refreshed.homeSessionId).not.toBe(bot.homeSessionId);
});
