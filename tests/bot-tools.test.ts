import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { expect, onTestFinished, test } from 'vitest';
import { TOOLS_SERVICE, toolDescriptorSchema, toolResultSchema, type ToolContext, type ToolDefinition, type ToolsService } from '@aork/contracts/tools';
import type { DurableCommandRegistration, ServerPluginContext } from '@aork/sdk/server';
import { createDurableStorage } from '../packages/storage/src/durable.js';
import { isolatedSchemaValidators } from '../plugins/tools/src/schema.js';
import { botTools } from '../plugins/bots/src/bot-tool-refs.js';
import { registerBotTools } from '../plugins/bots/src/bot-tools.js';
import { persistence, storeFor } from '../plugins/bots/src/persistence/repository.js';
import { botServices, type BotServices } from '../plugins/bots/src/services.js';
import type { Bot, Chat } from '../plugins/bots/src/types.js';
import { botHost } from './fixtures/bot-host.js';

test('the bundled Tools registry resolves the versioned Bot refs only on opted-in Sessions', async () => {
  const { command, snapshot, workspaceId, profileId, close } = await botHost();
  onTestFinished(close);
  const selection = (sessionId: string) => snapshot('tools.session', { sessionId }).selection.tools;
  const spec = { workspaceId, profileId, name: '记录员', avatar: 'A1', purpose: '整理待办' };
  const { id, homeSessionId } = await command<Bot>('bots.create', spec);
  expect(selection(homeSessionId)).toEqual([]);
  const enabled = await command<Bot>('bots.update', { ...spec, id, toolsEnabled: true });
  expect(enabled.homeSessionId).not.toEqual(homeSessionId);
  expect(selection(enabled.homeSessionId)).toEqual(botTools);
  expect(selection((await command<Chat>('bots.newChat', { id })).sessionId)).toEqual(botTools);
  const disabled = await command<Bot>('bots.update', { ...spec, id, toolsEnabled: false });
  expect(selection(disabled.homeSessionId)).toEqual([]);
  expect(selection(homeSessionId)).toEqual([]);
});

// Capture the registered callbacks instead of opening an MCP socket. All changes and
// owner reviews go through the same DB transactions, commands and events as the Host.
function fixture() {
  const db = new Database(':memory:');
  onTestFinished(() => { db.close(); });
  const durable = createDurableStorage(db);
  const store = storeFor(durable.bind('bots', persistence));
  const commands = new Map<string, DurableCommandRegistration>();
  const tools = new Map<string, { definition: ToolDefinition; handler: Parameters<ToolsService['registerTool']>[1] }>();
  const context = {
    transactions: { run: durable.transaction },
    publishEvents: durable.publishEvents.bind(durable, 'bots'),
    durableCommand(name: string, registration: DurableCommandRegistration) { commands.set(name, registration); },
    effect(start: () => () => void) { onTestFinished(start()); },
    service(id: string) {
      expect(id).toBe(TOOLS_SERVICE);
      return {
        registerTool(...[definition, handler]: Parameters<ToolsService['registerTool']>) {
          toolDescriptorSchema.shape.description.parse(definition.description);
          tools.set(definition.id, { definition, handler });
          return () => { tools.delete(definition.id); };
        },
      };
    },
  } as unknown as ServerPluginContext;
  const now = new Date().toISOString();
  const bot: Bot = {
    id: randomUUID(), toolsEnabled: true, paused: false, name: '记录员', avatar: 'A1', purpose: '整理待办', memory: '原有笔记',
    workspaceId: randomUUID(), profileId: randomUUID(), providerId: 'session.plain', homeSessionId: randomUUID(), createdAt: now, updatedAt: now,
  };
  const unselected = randomUUID();
  const otherChat = randomUUID();
  const seed = (changes: Partial<Bot> = {}, enabled = true) => durable.transaction(tx =>
    store.save(tx, 'owner', { enabled, bots: [{ ...bot, ...changes }], groups: [], automations: [] }));
  seed();
  durable.transaction(tx => {
    const link = { botId: bot.id, workspaceId: bot.workspaceId, name: bot.name, createdAt: now };
    store.link(tx, 'owner', { ...link, kind: 'home', sessionId: bot.homeSessionId, toolsEnabled: true });
    store.link(tx, 'owner', { ...link, kind: 'chat', sessionId: unselected });
    store.link(tx, 'owner', { ...link, kind: 'chat', sessionId: otherChat, toolsEnabled: true });
  });
  const call: ToolContext = {
    sessionId: bot.homeSessionId, turnId: randomUUID(), signal: new AbortController().signal,
    run: { runId: randomUUID(), generation: 1, hostEpoch: randomUUID() }, files: {} as ToolContext['files'],
  };
  const sessions = { getSession: (id: string) => id === bot.homeSessionId ? { status: 'open' } : undefined };
  const api = { readTurn: (principal: string, sessionId: string, turnId: string) =>
    principal === 'owner' && sessionId === bot.homeSessionId && turnId === call.turnId ? {
      turn: { id: turnId, sessionId, state: 'running', ...call.run, createdAt: now }, reply: '',
    } : undefined };
  registerBotTools(botServices(context, sessions as BotServices['sessions'], api as BotServices['api'], store, {} as BotServices['jobs']));
  async function invoke(name: string, input: unknown, scope = call) {
    const { definition, handler } = tools.get(name)!;
    return toolResultSchema.parse(await handler(definition.arguments.parse(input), scope));
  }
  const command = (name: string, payload: unknown, identity = 'owner') =>
    durable.execute('bots', name, commands.get(name)!,
      { commandId: randomUUID(), version: 1, payload },
      { identity, headers: {}, clientAddress: '127.0.0.1', session: { audience: 'test', issue() {} } });
  const review = (id: string, accept: boolean, identity = 'owner') => command('bots.reviewNote', { id, accept }, identity);
  const edit = (changes: Partial<Bot>) => durable.transaction(tx => {
    const roster = store.load('owner', tx);
    Object.assign(roster.bots[0]!, changes);
    store.save(tx, 'owner', roster);
  });
  return { tools, invoke, review, call, bot, otherChat, command, unselected, seed, edit, load: () => store.load('owner'), durable };
}

const create = { action: 'create', title: '更新文档' };
const note = { kind: 'memory', text: '默认使用中文' };

test('both tools require a live Bot turn, its original grant, a matching workspace and current opt-in', async () => {
  const { invoke, call, seed, unselected, load, durable } = fixture();
  const { turnId, ...idle } = call;
  async function denied(scope: ToolContext) {
    expect((await invoke('bots.items', create, scope)).isError).toBe(true);
    expect((await invoke('bots.propose', note, scope)).isError).toBe(true);
    expect(load().items).toBeUndefined();
    expect(load().notes).toBeUndefined();
  }
  await denied({ ...call, sessionId: randomUUID() });
  await denied({ ...call, sessionId: unselected });
  await denied(idle);
  await denied({ ...call, signal: AbortSignal.abort() });
  for (const change of [{ toolsEnabled: false }, { paused: true }, { workspaceId: randomUUID() }]) {
    seed(change);
    await denied(call);
  }
  seed({}, false);
  await denied(call);
  expect(durable.events('owner')).toEqual([]);
});

test('Bot item creation uses the captured Session and owner, and stale updates cannot overwrite it', async () => {
  const { bot, tools, load, invoke, durable } = fixture();
  expect([...tools.values()].map(({ definition }) => definition)).toMatchObject(
    botTools.map(ref => ({ ...ref, access: 'write', writerCoverage: 'invocation' })));
  await expect(invoke('bots.items', { ...create, botId: randomUUID() })).rejects.toThrow();
  const result = await invoke('bots.items', create);
  const created = { number: 1, version: 1, botId: bot.id, sessionId: bot.homeSessionId };
  expect(JSON.parse(result.content[0]!.text)).toMatchObject(created);
  expect(load().items).toMatchObject([{ ...created, title: create.title, assignee: bot.id }]);
  expect(durable.events('owner')).toMatchObject([{ type: 'bots.changed', entityId: bot.id }]);
  expect(durable.events('other')).toEqual([]);
  const edit = { action: 'update', number: 1, version: 1, status: 'working' };
  expect((await invoke('bots.items', edit)).isError).toBeFalsy();
  expect((await invoke('bots.items', { ...edit, title: '过期' })).isError).toBe(true);
  expect(load().items).toMatchObject([{ title: create.title, version: 2, status: 'working' }]);
});

test('memory proposals exclude sensitive text and require a single review by the owner', async () => {
  const { bot, load, invoke, review } = fixture();
  expect((await invoke('bots.propose', { ...note, text: '密码示例' })).isError).toBe(true);
  const result = await invoke('bots.propose', note);
  expect(JSON.parse(result.content[0]!.text)).toEqual({ status: 'pending_review' });
  await invoke('bots.propose', note);
  expect(load().notes).toMatchObject([{ text: note.text, botId: bot.id, sessionId: bot.homeSessionId }]);
  const id = load().notes![0]!.id;
  await expect(review(id, true, 'other')).rejects.toMatchObject({ code: 'BOT_NOTE_MISSING' });
  await review(id, false);
  expect(load().notes).toEqual([]);
  expect(load().bots[0]!.memory).toBe(bot.memory);
  await invoke('bots.propose', note);
  const secondId = load().notes![0]!.id;
  await review(secondId, true);
  await expect(review(secondId, true)).rejects.toMatchObject({ code: 'BOT_NOTE_MISSING' });
  expect(load().notes).toEqual([]);
  expect(load().bots[0]!.memory).toBe(bot.memory + '\n' + note.text);
});

test('automation proposals validate cron and stay paused until the owner explicitly enables them', async () => {
  const { bot, load, invoke } = fixture();
  const proposal = { kind: 'automation', text: '整理本周变更', name: '周报', cron: '0 9 * * 1' };
  await expect(invoke('bots.propose', { ...proposal, enabled: true })).rejects.toThrow();
  expect((await invoke('bots.propose', { ...proposal, cron: 'invalid' })).isError).toBe(true);
  const result = await invoke('bots.propose', proposal);
  const { id, status } = JSON.parse(result.content[0]!.text);
  expect(status).toBe('paused');
  expect((await invoke('bots.propose', proposal)).isError).toBe(true);
  expect(load().automations).toEqual([{
    id, name: proposal.name, prompt: proposal.text, enabled: false, botId: bot.id,
    schedule: { kind: 'cron', expression: proposal.cron },
  }]);
});

const purpose = { kind: 'purpose', text: '维护内部文档，每周检查过期链接。' };

test('only a current opted-in home turn may propose a first purpose, with no silent edits', async () => {
  const { bot, call, otherChat, invoke, seed, load, edit } = fixture();
  expect((await invoke('bots.propose', purpose)).isError).toBe(true);
  seed({ purpose: '' });
  for (const scope of [{ ...call, sessionId: otherChat }, { ...call, turnId: randomUUID() },
    { ...call, run: { ...call.run, generation: 2 } }]) {
    expect((await invoke('bots.propose', purpose, scope)).isError).toBe(true);
  }
  edit({ homeSessionId: otherChat });
  expect((await invoke('bots.propose', purpose)).isError).toBe(true);
  edit({ homeSessionId: bot.homeSessionId });
  expect((await invoke('bots.propose', { ...purpose, text: '密码：ABC' })).isError).toBe(true);
  expect(load().purposes).toBeUndefined();
  const result = await invoke('bots.propose', purpose);
  expect(JSON.parse(result.content[0]!.text)).toEqual({ status: 'pending_review' });
  const first = load().purposes![bot.id]!;
  expect(first).toMatchObject({ text: purpose.text, sessionId: bot.homeSessionId, turnId: call.turnId });
  await invoke('bots.propose', purpose);
  expect((await invoke('bots.propose', { ...purpose, text: '另一项职责' })).isError).toBe(true);
  expect(load().purposes![bot.id]).toEqual(first);
  expect(load().bots[0]!.purpose).toBe('');
});

test('the owner can decline or edit a purpose, but a stale review cannot overwrite settings or another suggestion', async () => {
  const { bot, invoke, seed, edit, load, command } = fixture();
  seed({ purpose: '' });
  const review = 'bots.reviewPurpose';
  await invoke('bots.propose', purpose);
  const old = { botId: bot.id, id: load().purposes![bot.id]!.id, accept: false };
  await expect(command(review, old, 'other')).rejects.toMatchObject({ code: 'BOT_PURPOSE_MISSING' });
  await command(review, old);
  expect(load().purposes![bot.id]).toBeUndefined();
  expect(load().bots[0]!.purpose).toBe('');
  await invoke('bots.propose', purpose);
  await expect(command(review, old)).rejects.toMatchObject({ code: 'BOT_PURPOSE_MISSING' });
  const current = { ...old, id: load().purposes![bot.id]!.id, accept: true, text: '仅维护用户指南', expectedUpdatedAt: bot.updatedAt };
  const changed = { code: 'BOT_PURPOSE_CHANGED' };
  await expect(command(review, { ...current, expectedUpdatedAt: '2021-01-01T00:00:00.000Z' })).rejects.toMatchObject(changed);
  edit({ purpose: '用户已更新' });
  await expect(command(review, current)).rejects.toMatchObject(changed);
  expect(load().bots[0]!.purpose).toBe('用户已更新');
  edit({ purpose: '', toolsEnabled: false });
  await expect(command(review, current)).rejects.toMatchObject(changed);
  edit({ toolsEnabled: true });
  await command(review, current);
  expect(load().bots[0]!.purpose).toBe(current.text);
  await expect(command(review, current)).rejects.toMatchObject({ code: 'BOT_PURPOSE_MISSING' });
});

test('automation proposals support IANA time zones and the full schedule union without arming a run', async () => {
  const { load, invoke, tools } = fixture();
  const schema = tools.get('bots.propose')!.definition.inputSchema;
  expect(JSON.stringify(schema)).not.toContain('"$ref"');
  const validate = isolatedSchemaValidators.getValidator(schema);
  expect(validate(purpose).valid).toBe(true);
  const base = { kind: 'automation', text: '汇总', name: '晨报' };
  const cron = '15 9 * * MON';
  const timeZone = 'Asia/Shanghai';
  for (const bad of [{ cron, timeZone: 'No/Zone' }, { cron, schedule: { kind: 'daily', time: '09:00' } },
    { schedule: { kind: 'once', at: '2021-01-01T00:00:00.000Z' } },
    { timeZone, schedule: { kind: 'daily', time: '09:00', timeZone: 'UTC' } }]) {
    expect((await invoke('bots.propose', { ...base, ...bad })).isError).toBe(true);
  }
  expect(load().automations).toHaveLength(0);
  const expression = 'FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=10';
  const plans = [
    { cron, timeZone }, { timeZone, schedule: { kind: 'rrule', expression } },
    { schedule: { kind: 'once', at: new Date(Date.now() + 86400000).toISOString() } },
    { schedule: { kind: 'hourly', minute: 35, timeZone } },
    { schedule: { kind: 'daily', time: '16:00' } },
    { schedule: { kind: 'weekdays', time: '08:00' } },
    { schedule: { kind: 'weekly', day: 1, time: '07:00' } },
  ];
  for (const [i, plan] of plans.entries()) {
    const input = { ...base, ...plan, name: base.name + i };
    expect(validate(input).valid).toBe(true);
    const result = await invoke('bots.propose', input);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ status: 'paused' });
    const first = load().automations[0]!;
    expect(first.enabled).toBe(false);
    expect(first.nextAt).toBeUndefined();
    expect(first.schedule).toEqual({ ...(plan.schedule ?? { kind: 'cron', expression: cron }),
      ...(plan.timeZone && { timeZone: plan.timeZone }) });
  }
});

test('paused automation suggestions can wait on an owned item and only target the proposing chat', async () => {
  const { load, invoke, call, otherChat } = fixture();
  const proposal = { kind: 'automation', text: '复查结果', name: '复查', runsIn: 'here',
    resultsTo: 'chat', letBotReact: true, waitForItemNumber: 1,
    schedule: { kind: 'once', at: new Date(Date.now() + 3600000).toISOString() } };
  expect((await invoke('bots.propose', proposal)).isError).toBe(true);
  await invoke('bots.items', create);
  const scope = { ...call, sessionId: otherChat };
  await expect(invoke('bots.propose', { ...proposal, targetSessionId: otherChat }, scope)).rejects.toThrow();
  expect((await invoke('bots.propose', proposal, scope)).isError).toBeFalsy();
  expect(load().automations).toMatchObject([{
    enabled: false, runsIn: 'chat', targetSessionId: otherChat, resultsTo: 'chat',
    letBotReact: true, waitFor: { kind: 'item', id: load().items![0]!.id },
  }]);
});
