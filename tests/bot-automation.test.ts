import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionsProjection } from '@aork/contracts/session';
import { expect, onTestFinished, test } from 'vitest';
import { botHost } from './fixtures/bot-host.js';
import type { Automation, Bot, BotsOverview, Group, Job, Post } from '../plugins/bots/src/types.js';

test('a group-targeted recurrence starts a single member, never reuses a private chat, and refuses removed members', async () => {
  const { command, snapshot, profileId, workspaceId, close } = await botHost();
  try {
    const make = (name: string) => command<Bot>('bots.create', { avatar: 'E1', name, purpose: '', profileId, workspaceId });
    const first = await make('一号'), second = await make('二号'), outsider = await make('三号');
    const group = await command<Group>('bots.saveGroup', { name: '站会', memberIds: [first.id, second.id] });
    const plan = {
      name: '进度', prompt: '汇总', groupId: group.id, botId: first.id, enabled: true,
      schedule: { kind: 'rrule', expression: 'FREQ=WEEKLY;BYDAY=MO,TU;BYHOUR=10', timeZone: 'Asia/Shanghai' },
    };
    await expect(command('bots.saveAutomation', { ...plan, botId: outsider.id })).rejects.toMatchObject({ code: 'BOT_NOT_MEMBER' });
    const saved = await command<Automation>('bots.saveAutomation', plan);
    const run = () => command<Job>('bots.runAutomation', { id: saved.id });
    const job = await run();
    expect(job).toMatchObject({ groupId: group.id, botId: first.id, automationId: saved.id });
    expect(job.sessionId).not.toBe(first.homeSessionId);
    const posts = () => snapshot<{ posts: Post[] }>('bots.posts', { groupId: group.id }).posts;
    await expect.poll(() => posts()[0]?.jobs[0]?.status, { timeout: 12_000 }).toBe('completed');
    expect(posts()[0]?.jobs).toHaveLength(1);
    expect(posts()[0]?.jobs[0]?.reply).toBe('hello from agent');
    await command('bots.saveGroup', { id: group.id, name: group.name, memberIds: [second.id, outsider.id] });
    expect(snapshot<BotsOverview>('bots.overview').automations[0]).toMatchObject({ enabled: false });
    await expect(run()).rejects.toMatchObject({ code: 'BOT_NOT_MEMBER' });
    expect(posts()).toHaveLength(1);
  } finally { await close(); }
});

async function automationFixture() {
  const host = await botHost();
  onTestFinished(host.close);
  const { command, snapshot, workspaceId, profileId } = host;
  const create = (name: string) => command<Bot>('bots.create', { avatar: 'E1', name, purpose: '', profileId, workspaceId });
  const bot = await create('执行者');
  const overview = () => snapshot<BotsOverview>('bots.overview');
  const session = (sessionId: string) => snapshot<SessionsProjection>('sessions.overview').sessions.find(s => s.session.id === sessionId)!;
  const plan = { name: '核对', prompt: '核对记录', botId: bot.id, enabled: false, schedule: { kind: 'daily', time: '10:00' } };
  const save = (extra: object) => command<Automation>('bots.saveAutomation', { ...plan, ...extra });
  const run = (id: string) => command<Job>('bots.runAutomation', { id });
  return { ...host, bot, create, overview, session, save, run };
}

test('automation targets scope a scheduled turn to an idle bot chat and preserve an interactive run', async () => {
  const { command, bot, create, save, run, overview, session, directory } = await automationFixture();
  const other = await create('其他');
  const chat = await command('bots.newChat', { id: bot.id });
  const target = { runsIn: 'chat', targetSessionId: chat.sessionId };
  await expect(save({ ...target, targetSessionId: other.homeSessionId })).rejects.toMatchObject({ code: 'BOT_AUTOMATION_TARGET' });
  await expect(save({ ...target, agentSetup: { profileId: bot.profileId } })).rejects.toMatchObject({ code: 'BOT_AUTOMATION_TARGET' });
  await expect(save({ runsIn: 'home', letBotReact: true, resultsTo: 'chat' })).rejects.toMatchObject({ code: 'BOT_AUTOMATION_TARGET' });
  const { id } = await save({ ...target, resultsTo: 'chat', letBotReact: false });
  const { runId } = await command('sessions.startRun', { sessionId: chat.sessionId });
  await expect.poll(() => session(chat.sessionId).execution.state, { timeout: 12_000 }).toBe('ready');
  const job = await run(id);
  expect(job.sessionId).toBe(chat.sessionId);
  await expect(run(id)).rejects.toMatchObject({ code: 'BOT_BUSY' });
  await expect.poll(() => overview().jobs, { timeout: 12_000 }).toMatchObject([
    { id: job.id, status: 'completed', resultHomeId: bot.homeSessionId, resultNote: 'hello from agent', reaction: 'note' },
  ]);
  expect(session(chat.sessionId).execution.state).toBe('ready');
  await command('sessions.endRun', { runId });

  const sessionId = bot.homeSessionId;
  await command('sessions.startRun', { sessionId });
  await expect.poll(() => session(sessionId).execution.state, { timeout: 12_000 }).toBe('ready');
  expect(overview().jobs[0]?.resultReadWith).toBeUndefined();
  const first = await command('sessions.sendText', { sessionId, text: '有进展吗' });
  await expect.poll(() => overview().jobs[0]?.resultReadWith, { timeout: 12_000 }).toBe(first.id);
  const second = await command('sessions.sendText', { sessionId, text: '还有吗' });
  await expect.poll(() => session(sessionId).currentTurn, { timeout: 12_000 }).toMatchObject({ id: second.id, state: 'completed' });
  const prompts = (await readFile(join(directory, 'wire.jsonl'), 'utf8')).trim().split('\n');
  expect(prompts[1]).toContain('最近投递的自动化结果');
  expect(prompts[2]).not.toContain('最近投递的自动化结果');
});

test('a fresh automation can select a different profile and wake the main chat exactly once', async () => {
  const { bot, command, save, run, overview, session } = await automationFixture();
  const { id: profileId } = await command('agents.createProfile', {
    name: 'Alternate Agent', providerId: 'session.plain', parameters: {}, versionRequirement: '^1.0.0', authentication: 'none',
  });
  const { id } = await save({ runsIn: 'new', agentSetup: { profileId }, resultsTo: 'chat', letBotReact: true });
  const job = await run(id);
  expect(job.sessionId).not.toBe(bot.homeSessionId);
  expect(session(job.sessionId).session.profile.id).toBe(profileId);
  await expect.poll(() => overview().jobs, { timeout: 15_000 }).toMatchObject([
    { sessionId: bot.homeSessionId, status: 'completed' },
    { id: job.id, status: 'completed', reaction: 'sent' },
  ]);
  expect(session(bot.homeSessionId).session.profile.id).toBe(bot.profileId);
});

test('one-shot automation waiting on an item fires early only once and cannot block closing that item', async () => {
  const { bot, command, save, overview, restart } = await automationFixture();
  const item = await command('bots.createItem', { botId: bot.id, title: '等待发布' });
  const waitFor = { kind: 'item', id: item.id };
  await expect(save({ waitFor })).rejects.toMatchObject({ code: 'BOT_AUTOMATION_TARGET' });
  const { id } = await save({ runsIn: 'home', enabled: true, waitFor,
    schedule: { kind: 'once', at: new Date(Date.now() + 3600000).toISOString() } });
  await command('bots.updateItem', { id: item.id, version: item.version, automationIds: [id] });
  await command('bots.updateItem', { id: item.id, version: item.version + 1, status: 'done' });
  await restart();
  await expect.poll(() => overview().jobs, { timeout: 12_000 }).toMatchObject([
    { sessionId: bot.homeSessionId, automationId: id, status: 'completed' },
  ]);
  expect(overview().automations[0]).toMatchObject({ id, enabled: false });
  expect(overview().automations[0]?.nextAt).toBeUndefined();
});

test('interactive input arriving before an automation dispatch wins without losing the user turn', async () => {
  const { bot, command, save, run, overview, session, directory } = await automationFixture();
  const { id } = await save({ runsIn: 'home' });
  const sessionId = bot.homeSessionId;
  await command('sessions.startRun', { sessionId });
  await expect.poll(() => session(sessionId).execution.state, { timeout: 12_000 }).toBe('ready');
  await run(id);
  const turn = await command('sessions.sendText', { sessionId, text: '先处理我的问题' });
  await expect.poll(() => overview().jobs[0]?.status, { timeout: 12_000 }).toBe('failed');
  await expect.poll(() => session(sessionId).currentTurn, { timeout: 12_000 }).toMatchObject({ id: turn.id, state: 'completed' });
  expect(session(sessionId).execution.state).toBe('ready');
  const wire = await readFile(join(directory, 'wire.jsonl'), 'utf8');
  expect(wire).toContain('先处理我的问题');
  expect(wire).not.toContain('核对记录');
});
