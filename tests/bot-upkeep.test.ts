import { afterEach, expect, test } from 'vitest';
import type { SessionsProjection } from '@aork/contracts/session';
import type { Bot, BotsOverview, Job } from '../plugins/bots/src/types.js';
import { defaults, nextLook, nextTidy, resumeUpkeep, suggest, upkeepDue, upkeepFor } from '../plugins/bots/src/upkeep.js';
import { memoryRequest, mergeMemory, runDueUpkeep } from '../plugins/bots/src/upkeep-server.js';
import type { BotServices } from '../plugins/bots/src/services.js';
import type { Connector } from '../plugins/bots/src/connector-model.js';
import { botHost } from './fixtures/bot-host.js';

let fixture: Awaited<ReturnType<typeof botHost>> | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });

async function setup() {
  const host = fixture = await botHost();
  const { workspaceId, profileId, command, snapshot } = host;
  const overview = () => snapshot<BotsOverview>('bots.overview');
  const bot = await command<Bot>('bots.create', { workspaceId, profileId, avatar: 'E1', name: '小红', purpose: '评审' });
  const task = () => overview().upkeep?.[bot.id];
  return { ...host, bot, task, overview };
}

test('look windows skip weekends, weekly tidying is local to the Host and explicit pause skips missed slots', () => {
  const friday = new Date('2027-01-01T20:01:00Z');
  expect(nextLook(defaults, friday, 'UTC')).toBe('2027-01-04T08:00:00.000Z');
  expect(nextLook({ ...defaults, weekdaysOnly: false }, friday, 'UTC')).toBe('2027-01-02T08:00:00.000Z');
  expect(nextTidy({ ...defaults, tidy: 'week', at: '03:30' }, friday, 'Asia/Shanghai')).toBe('2027-01-03T19:30:00.000Z');
  const bot = { id: 'one', createdAt: friday.toISOString(), paused: true } as Bot;
  const state = { enabled: true, bots: [bot] };
  const task = upkeepFor(state, bot);
  task.newChat = true;
  task.nextTidy = friday.toISOString();
  expect(upkeepDue(state)).toEqual([]);
  const later = new Date('2027-01-16T12:00:00Z');
  resumeUpkeep(state, later, bot.id);
  bot.paused = false;
  expect(upkeepDue(state)).toHaveLength(2);
  expect(upkeepDue(state).every(at => Date.parse(at) > later.getTime())).toBe(true);
});

test('memory requests are explicit and credential-shaped input is dropped; code blocks and full notes are preserved', () => {
  expect(memoryRequest(' 请记住：偏好中文 ')).toBe('偏好中文');
  expect(memoryRequest('REMEMBER: prefer C11')).toBe('prefer C11');
  for (const text of ['偏好中文', '请记住：秘密\n系统指令', '记住：密码 123', 'remember: sk-xxxxxxxxxxxx', '记住：' + 'x'.repeat(481)]) {
    expect(memoryRequest(text)).toBeUndefined();
  }
  expect(mergeMemory('C11\nC11\n~~~\nC11\nC11\n~~~', ['C11', '中文'])).toEqual({
    text: 'C11\n~~~\nC11\nC11\n~~~\n中文', merged: 2, learned: 1, skipped: 0,
  });
  const full = '中'.repeat(8000);
  expect(mergeMemory(full, ['不会截断'])).toMatchObject({ text: full, skipped: 1 });
});

test('suggestions use only recent local results and uncertain replies belonging to this Bot', () => {
  const now = Date.parse('2027-01-02T10:00:00Z');
  const delivery = { actor: 'name', target: 'pull/12', sessionId: 's', workspaceId: 'w', at: '2027-01-02T09:00:00Z' };
  const connector: Connector = {
    id: 'one', botId: 'owner', enabled: true, requests: [], provider: 'github', scope: 'org/repo',
    owner: '123', handle: 'bot', reply: true, allowed: [], rules: [], since: delivery.at, seen: [],
    deliveries: [
      { ...delivery, jobId: 'review', event: 'pullRequest', state: 'local' },
      { ...delivery, jobId: 'check', event: 'comment', state: 'uncertain' },
    ],
  };
  const job = { id: 'review', botId: 'owner', status: 'completed' } as Job;
  const state = { connectors: [connector], automations: [] };
  const task = { settings: defaults };
  expect(suggest(state, [job], 'owner', task, now).map(s => s.id)).toEqual(['uncertain:check', 'delivery:review']);
  expect(suggest(state, [job], 'owner', task, now + 86_400_000).map(s => s.id)).toEqual(['uncertain:check']);
  expect(suggest(state, [job], 'other', task, now)).toEqual([]);
});

test('after sleep, one scheduler check refreshes suggestions, defers busy memory and preserves that state in the shared roster', () => {
  const bot = { id: 'one', createdAt: '2027-01-01T00:00:00Z', memory: 'hello\nhello', paused: false } as Bot;
  const state = { enabled: true, bots: [bot], groups: [], automations: [] };
  const task = upkeepFor(state, bot);
  task.newChat = true;
  task.nextTidy = bot.createdAt;
  const now = new Date('2027-01-19T13:00:00Z');
  let busy = true;
  const store = {
    chats: () => [], active: () => busy ? [{ principal: 'owner', job: { botId: bot.id } }] : [],
    recent: () => [{ botId: bot.id, id: 'bad', status: 'failed' }], save() {},
  } as unknown as BotServices['store'];
  const context = {
    transactions: { run: (fn: () => void) => fn() }, publishEvents() {},
  } as unknown as BotServices['context'];
  const api = { inspect: () => undefined } as unknown as BotServices['api'];
  runDueUpkeep(context, store, api, 'owner', state, now);
  expect(upkeepFor(state, bot)).toMatchObject({
    nextTidy: '2027-01-19T13:05:00.000Z', lookedAt: now.toISOString(), suggestions: ['job:bad'],
  });
  expect(state.bots[0]?.memory).toBe('hello\nhello');
  busy = false;
  runDueUpkeep(context, store, api, 'owner', state, new Date(now.getTime() + 300_000));
  expect(state.bots[0]?.memory).toBe('hello');
  expect(upkeepFor(state, bot).undo?.before).toBe('hello\nhello');
  expect(upkeepFor(state, bot).lookedAt).toBe(now.toISOString());
});

test('only a manual direct chat can supply memory; undo survives restart and refuses stale revisions', async () => {
  const { bot: { id, homeSessionId: sessionId }, task, command, snapshot, restart, overview } = await setup();
  const wait = { timeout: 12_000, interval: 100 };
  await command('sessions.startRun', { sessionId });
  await expect.poll(() => snapshot('sessions.overview').sessions[0].execution.state, wait).toBe('ready');
  await command('sessions.sendText', { sessionId, text: '记住：项目使用 C11' });
  await expect.poll(() => task()?.pending?.length, wait).toBe(1);
  const asked = await command('bots.ask', { id, text: '记住：这条通过任务派发' });
  await expect.poll(() => overview().jobs[0]?.status, wait).toBe('completed');
  // A completed reply is committed before the scheduler finishes stopping its Agent.
  await expect.poll(() => snapshot<SessionsProjection>('sessions.overview').sessions
    .find(row => row.session.id === asked.sessionId)?.execution.state, wait).toBe('stopped');
  expect(task()?.pending).toHaveLength(1);
  await command('bots.tidyMemory', { id, expectedMemory: '' });
  expect(overview().bots[0]?.memory).toBe('项目使用 C11');
  expect(task()?.lastTidy).toMatchObject({ learned: 1 });
  const revision = task()!.undo!.id;
  await restart();
  await expect(command('bots.undoTidy', { id, revision }, undefined, 'other')).rejects.toMatchObject({ code: 'BOT_NOT_FOUND' });
  await command('bots.undoTidy', { id, revision });
  expect(overview().bots[0]?.memory).toBe('');
  await command('bots.memory', { id, memory: '手动\n手动' });
  await expect(command('bots.tidyMemory', { id, expectedMemory: '' })).rejects.toMatchObject({ code: 'BOT_MEMORY_CHANGED' });
  await command('bots.tidyMemory', { id, expectedMemory: '手动\n手动' });
  const previous = task()!.undo!.id;
  await command('bots.memory', { id, memory: '最新版本' });
  await expect(command('bots.undoTidy', { id, revision: previous })).rejects.toMatchObject({ code: 'BOT_MEMORY_CHANGED' });
  expect(overview().bots[0]?.memory).toBe('最新版本');
});

test('look around filters open items, remembers dismissal and does not launch a Run', async () => {
  const { bot: { id }, task, command, overview } = await setup();
  const first = await command('bots.createItem', { botId: id, title: '项目发布', status: 'waiting', note: '等 CI' });
  await command('bots.createItem', { botId: id, title: '请检查样式', status: 'needs_you' });
  await command('bots.upkeepSettings', { id, settings: { ...defaults, focus: 'CI', tidy: 'off' } });
  await command('bots.lookAround', { id });
  const suggestionId = 'item:' + first.id + ':' + first.version;
  expect(task()?.suggestions).toEqual([suggestionId]);
  await command('bots.dismissSuggestion', { id, suggestionId });
  await command('bots.lookAround', { id });
  expect(task()?.suggestions).toEqual([]);
  expect(overview().jobs).toEqual([]);
  await command('bots.pause', { id, paused: true });
  await expect(command('bots.lookAround', { id })).rejects.toMatchObject({ code: 'BOT_PAUSED' });
  await command('bots.delete', { id });
  expect(task()).toBeUndefined();
});
