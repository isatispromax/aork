import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { applyBotItemAction, botItemAction, botItemsContext } from '../plugins/bots/src/items-server.js';
import { isSnoozed, isStale, isUnread, nextItemChange, waitingCheckDue, needsYouCount, type BotItem } from '../plugins/bots/src/items-types.js';
import type { Bot, BotsOverview } from '../plugins/bots/src/types.js';
import { botHost } from './fixtures/bot-host.js';

let fixture: Awaited<ReturnType<typeof botHost>> | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });

async function setup() {
  const host = fixture = await botHost();
  const { command, snapshot, workspaceId, profileId, directory } = host;
  const overview = () => snapshot<BotsOverview>('bots.overview');
  const spec = { workspaceId, profileId, avatar: 'A1', purpose: '核对代码改动' };
  const bot = await command<Bot>('bots.create', { ...spec, name: '开发' });
  const other = await command<Bot>('bots.create', { ...spec, name: '测试' });
  const item = () => overview().items![0]!;
  const target = () => ({ id: item().id, version: item().version });
  const wire = () => readFile(join(directory, 'wire.jsonl'), 'utf8');
  return { ...host, overview, wire, item, target, bot, other };
}

test('items are scoped, versioned and durable, waiting and closed states honor their guards', async () => {
  const { command, snapshot, overview, restart, bot, other, item, target } = await setup();
  const create = { botId: bot.id, title: '跟进', status: 'waiting', note: '等待 CI' };
  await expect(command('bots.createItem', { ...create, sessionId: other.homeSessionId })).rejects.toMatchObject({ code: 'BOT_ITEM_INVALID' });
  for (const bad of ['javascript:alert(1)', 'https://me:password@foo.test', '../outside', '/etc/hosts']) {
    await expect(command('bots.createItem', { ...create, links: [bad] })).rejects.toMatchObject({ code: 'BOT_ITEM_INVALID' });
  }
  await expect(command('bots.createItem', { ...create, note: '' })).rejects.toMatchObject({ code: 'BOT_ITEM_INVALID' });
  const made = await command('bots.createItem', create);
  expect(made).toMatchObject({ number: 1, version: 1, sessionId: bot.homeSessionId });
  expect(snapshot('bots.overview', {}, 'someone').items).toBeUndefined();
  await expect(command('bots.commentItem', { ...target(), text: '失效' }, undefined, 'someone')).rejects.toMatchObject({ code: 'BOT_ITEM_NOT_FOUND' });
  const old = target();
  await command('bots.commentItem', { ...old, text: '已联系 CI 团队' });
  await expect(command('bots.updateItem', { ...old, status: 'done' })).rejects.toMatchObject({ code: 'BOT_ITEM_CHANGED' });
  expect(item().status).toBe('waiting');
  await command('bots.snoozeItem', { ...target(), until: new Date(Date.now() + 3600000).toISOString() });
  await restart();
  expect(isSnoozed(item())).toBe(true);
  expect(isSnoozed(item(), Date.now() + 4000000)).toBe(false);
  expect(item().events[1]?.text).toBe('已联系 CI 团队');
  await expect(command('bots.updateItem', { ...target(), status: 'canceled' })).rejects.toMatchObject({ code: 'BOT_ITEM_INVALID' });
  await command('bots.updateItem', { ...target(), status: 'canceled', note: '无需处理' });
  expect(isSnoozed(item())).toBe(false);
  await expect(command('bots.updateItem', { ...target(), title: '改名' })).rejects.toMatchObject({ code: 'BOT_ITEM_INVALID' });
  await command('bots.updateItem', { ...target(), title: '复查', status: 'working' });
  await command('bots.updateItem', { ...target(), status: 'done' });
  await command('bots.deleteItem', target());
  expect(overview().items).toEqual([]);
  expect(await command('bots.createItem', create)).toMatchObject({ number: 2 });
  await command('bots.delete', { id: bot.id });
  expect(overview().items).toEqual([]);
});

test('owner assignment does not start work, reassignment dispatches once and keeps status, comments and links', async () => {
  const { command, overview, item, target, bot, other, wire } = await setup();
  await command('bots.memory', { id: bot.id, memory: '只给开发' });
  await command('bots.createItem', {
    botId: bot.id, title: '修复重试', description: '测试三个分支', doneMeans: '新增回归测试', status: 'waiting', note: '等待 CI',
    links: ['org/repo#12', 'https://github.com/org/repo/pull/12', 'src/main.c'],
  });
  await command('bots.commentItem', { ...target(), text: '优先检查空指针' });
  await command('bots.assignItem', { ...target(), assignee: 'owner' });
  expect(overview().jobs).toHaveLength(0);
  expect(item()).toMatchObject({ botId: bot.id, status: 'waiting', assignee: 'owner' });
  await command('bots.pause', { id: other.id, paused: true });
  await expect(command('bots.assignItem', { ...target(), assignee: other.id })).rejects.toMatchObject({ code: 'BOT_PAUSED' });
  expect(item().assignee).toBe('owner');
  await command('bots.pause', { id: other.id, paused: false });
  const payload = { ...target(), assignee: other.id, note: '请接手' };
  const receipt = crypto.randomUUID();
  await command('bots.assignItem', payload, receipt);
  await command('bots.assignItem', payload, receipt);
  expect(item()).toMatchObject({ botId: other.id, assignee: other.id, status: 'waiting', note: '等待 CI',
    links: [{ ref: 'https://github.com/org/repo/pull/12' }, { ref: 'src/main.c', workspaceId: bot.workspaceId }] });
  await expect.poll(() => overview().jobs, { timeout: 15_000 }).toMatchObject([{ botId: other.id, status: 'completed' }]);
  expect(item().events.at(-1)).toMatchObject({ kind: 'reply', text: 'hello from agent' });
  const prompt = await wire();
  for (const value of ['请接手', '新增回归测试', '优先检查空指针', 'src/main.c']) expect(prompt).toContain(value);
  expect(prompt).not.toContain('只给开发');
});

test('answers are atomic and only valid for the pending decisions, with one job for all answers', async () => {
  const { bot, command, target, overview, item, wire } = await setup();
  await command('bots.createItem', {
    botId: bot.id, title: '决定发布范围', status: 'needs_you', questions: [
      { prompt: '发布哪些平台？', options: ['Linux', 'Mac'], multi: true }, { prompt: '分支？', options: [] },
    ],
  });
  expect(needsYouCount(overview().items, bot.id)).toBe(1);
  await expect(command('bots.answerItem', { ...target(), answers: ['Mac'] })).rejects.toMatchObject({ code: 'BOT_ITEM_INVALID' });
  await command('bots.answerItem', { ...target(), answers: ['Mac、Linux', 'release-candidate'] });
  expect(item().status).toBe('working');
  expect(item().questions).toBeUndefined();
  expect(needsYouCount(overview().items, bot.id)).toBe(0);
  await expect(command('bots.answerItem', { ...target(), answers: ['Mac'] })).rejects.toMatchObject({ code: 'BOT_ITEM_INVALID' });
  await expect.poll(() => overview().jobs, { timeout: 15_000 }).toMatchObject([{ status: 'completed' }]);
  expect(await wire()).toContain('release-candidate');
  expect(await wire()).toContain('Mac、Linux');
});

test('the item tool can only act for its own bot and cannot change assignees or submit owner replies', async () => {
  const { overview, bot, other } = await setup();
  const roster = overview();
  const call = (who: Bot, raw: unknown) => applyBotItemAction({ roster }, who.id, who.homeSessionId, botItemAction.parse(raw));
  expect(JSON.stringify(z.toJSONSchema(botItemAction)).length).toBeLessThan(16000);
  expect(call(bot, { action: 'create', title: '检查打包' })).toMatchObject({ number: 1, version: 1 });
  expect(call(other, { action: 'list' })).toEqual({ items: [] });
  expect(() => call(other, { action: 'show', number: 1 })).toThrow();
  expect(() => call(bot, { action: 'update', number: 1, version: 1, assignee: other.id })).toThrow();
  expect(() => call(bot, { action: 'answer', number: 1, version: 1, answers: ['是'] })).toThrow();
  expect(call(bot, { action: 'update', number: 1, version: 1, status: 'needs_you',
    questions: [{ prompt: '允许打包吗？', options: ['是', '否'], recommended: 1 }] })).toMatchObject({ version: 2 });
  expect(() => call(bot, { action: 'comment', number: 1, version: 1, comment: '旧版本' })).toThrow();
  const item = call(bot, { action: 'show', number: 1 }) as BotItem;
  expect(item.status).toBe('needs_you');
  expect(botItemsContext(roster, bot.id, bot.homeSessionId)).toContain('检查打包');
  expect(botItemsContext(roster, other.id, bot.homeSessionId)).toBeUndefined();
});

test('only owner-linked work can block item closure and archived sessions cannot be spoofed as workers', async () => {
  const { bot, command, target, item, other } = await setup();
  const recipe = { name: '检查发布', enabled: true, prompt: '核对', schedule: { kind: 'daily', time: '10:00' } };
  const auto = await command('bots.saveAutomation', { ...recipe, botId: bot.id });
  const unrelated = await command('bots.saveAutomation', { ...recipe, botId: other.id });
  const payload = { botId: bot.id, title: '发布前检查' };
  await expect(command('bots.createItem', { ...payload, automationIds: [unrelated.id] })).rejects.toMatchObject({ code: 'BOT_ITEM_INVALID' });
  await expect(command('bots.createItem', { ...payload, workerSessions: [bot.homeSessionId] })).rejects.toMatchObject({ code: 'BOT_ITEM_INVALID' });
  await command('bots.createItem', { ...payload, automationIds: [auto.id] });
  await expect(command('bots.updateItem', { ...target(), status: 'done' })).rejects.toMatchObject({ code: 'BOT_ITEM_OPEN_WORK' });
  expect(item().status).toBe('planned');
  await command('bots.toggleAutomation', { id: auto.id, enabled: false });
  await command('bots.updateItem', { ...target(), status: 'done' });
  expect(item().status).toBe('done');
});

test('read markers and clearing a reminder never change the item version and expire on new activity', async () => {
  const { bot, command, item, target, restart } = await setup();
  await command('bots.createItem', { botId: bot.id, title: '确认发布', status: 'needs_you' });
  const version = target();
  const updatedAt = item().updatedAt;
  await command('bots.markItem', { ...version, mark: 'unread' });
  expect(isUnread(item())).toBe(true);
  await command('bots.markItem', { ...version, mark: 'read' });
  expect(isUnread(item())).toBe(false);
  expect(needsYouCount([item()], bot.id)).toBe(1);
  await command('bots.markItem', { ...version, mark: 'clear' });
  await restart();
  expect(target()).toEqual(version);
  expect(item().updatedAt).toBe(updatedAt);
  expect(needsYouCount([item()], bot.id)).toBe(0);
  await command('bots.commentItem', { ...version, text: '有进展了吗' });
  await expect(command('bots.markItem', { ...version, mark: 'clear' })).rejects.toMatchObject({ code: 'BOT_ITEM_CHANGED' });
  expect(needsYouCount([item()], bot.id)).toBe(1);
});

test('stale status excludes snoozed and active work, waiting reminders apply once per waiting episode', async () => {
  const { bot, command, item, target, overview } = await setup();
  await command('bots.createItem', { botId: bot.id, title: '确认发布', status: 'waiting', note: '等通知' });
  const waiting = item();
  const day = 86_400_000;
  const since = Date.parse(waiting.updatedAt);
  expect(nextItemChange([waiting], undefined, since)).toBe(since + 5 * day);
  expect(nextItemChange([waiting], 'never', since)).toBe(Infinity);
  expect(isStale(waiting, undefined, overview(), since + 5 * day - 1)).toBe(false);
  expect(isStale(waiting, undefined, overview(), since + 5 * day)).toBe(true);
  expect(isStale(waiting, 'never', overview(), since + 100 * day)).toBe(false);
  expect(isStale({ ...waiting, status: 'needs_you' }, 3, overview(), since + 5 * day)).toBe(false);
  expect(isStale({ ...waiting, snoozedUntil: new Date(since + 4 * day).toISOString() }, 3, overview(), since + 5 * day)).toBe(false);
  expect(waitingCheckDue(waiting, since + 3 * day - 1)).toBe(false);
  expect(waitingCheckDue(waiting, since + 3 * day)).toBe(true);
  expect(waitingCheckDue({ ...waiting, assignee: 'owner' }, since + 4 * day)).toBe(false);
  waiting.events.push({ kind: 'checkBack', at: new Date(since + 3 * day).toISOString(), actor: 'Aork' });
  expect(waitingCheckDue(waiting, since + 10 * day)).toBe(false);
  waiting.events.push({ kind: 'status', status: 'waiting', at: new Date(since + 5 * day).toISOString(), actor: '我' });
  expect(waitingCheckDue(waiting, since + 10 * day)).toBe(true);

  const plan = await command('bots.saveAutomation', { botId: bot.id, name: '检查发布', enabled: true, prompt: '核对',
    schedule: { kind: 'daily', time: '10:00' } });
  await command('bots.updateItem', { ...target(), automationIds: [plan.id] });
  expect(isStale(item(), 3, overview(), since + 5 * day)).toBe(false);
  expect(() => botItemAction.parse({ action: 'update', number: 1, status: 'done', forceReason: '忽略' })).toThrow();
  await command('bots.updateItem', { ...target(), status: 'done', forceReason: '后续定期检查单独处理' });
  expect(item().status).toBe('done');
  expect(item().events.at(-1)?.text).toContain('后续定期检查');
  expect(overview().automations[0]?.enabled).toBe(true);
});

test('a due waiting item is checked once across restarts without making decisions for the owner', async () => {
  const { bot, command, item, overview, restart } = await setup();
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(Date.now() - 4 * 86_400_000));
    await command('bots.createItem', { botId: bot.id, title: '等待发布', status: 'waiting', note: '等团队确认' });
  } finally { vi.useRealTimers(); }
  await restart();
  await expect.poll(() => overview().jobs, { timeout: 12_000 }).toMatchObject([{ botId: bot.id, status: 'completed' }]);
  expect(item().status).toBe('waiting');
  expect(item().events.map(e => e.kind)).toEqual(['created', 'checkBack', 'dispatch', 'reply']);
  await restart();
  expect(overview().jobs).toHaveLength(1);
});
