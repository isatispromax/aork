import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { CommandRegistration, ServerPluginContext } from '@aork/sdk/server';
import type { ToolContext, ToolsService } from '@aork/contracts/tools';
import { createDurableStorage } from '../packages/storage/src/durable.js';
import { registerAppTools } from '../plugins/bots/src/app-server.js';
import { appTool } from '../plugins/bots/src/bot-tool-refs.js';
import { persistence, storeFor } from '../plugins/bots/src/persistence/repository.js';
import type { BotServices } from '../plugins/bots/src/services.js';
import type { Bot } from '../plugins/bots/src/types.js';
import * as google from '../plugins/bots/src/google-api.js';
import * as composio from '../plugins/bots/src/composio-api.js';
import { botHost } from './fixtures/bot-host.js';

test('app tool selection is explicit and grants never survive Host restart or move to the next home', async () => {
  const { command, invoke, snapshot, workspaceId, profileId, restart, close } = await botHost();
  onTestFinished(close);
  const spec = { workspaceId, profileId, name: '日历', avatar: 'A1', purpose: '整理日程', appsEnabled: true };
  const bot = await command<Bot>('bots.create', spec);
  const access = { botId: bot.id };
  const authorize = { ...access, app: 'google', operations: ['calendar.list'], token: 'private-test-token', homeSessionId: bot.homeSessionId };
  const state = () => invoke('bots.appAccess', access);
  expect(snapshot('tools.session', { sessionId: bot.homeSessionId }).selection.tools).toEqual([appTool]);
  await expect(invoke('bots.authorizeApp', authorize, 'someone')).rejects.toThrow();
  await invoke('bots.authorizeApp', authorize);
  expect((await state()).grants).toEqual([{ app: 'google', operations: ['calendar.list'] }]);
  expect(JSON.stringify(await state())).not.toContain(authorize.token);
  expect(JSON.stringify(snapshot('bots.overview'))).not.toContain(authorize.token);
  await restart();
  expect((await state()).grants).toEqual([]);
  await invoke('bots.authorizeApp', authorize);
  const changed = await command('bots.update', { ...spec, id: bot.id, appsEnabled: false });
  expect(snapshot('tools.session', { sessionId: changed.homeSessionId }).selection.tools).toEqual([]);
  expect((await state()).grants).toEqual([]);
  await expect(invoke('bots.authorizeApp', authorize)).rejects.toThrow();
});

function fixture() {
  const db = new Database(':memory:');
  const durable = createDurableStorage(db);
  const store = storeFor(durable.bind('bots', persistence));
  const commands = new Map<string, CommandRegistration>();
  const disposers: (() => void)[] = [];
  let invoke!: Parameters<ToolsService['registerTool']>[1];
  const context = {
    transactions: { run: durable.transaction },
    command(name: string, registration: CommandRegistration) { commands.set(name, registration); },
    effect(start: () => () => void) { disposers.push(start()); },
    service: () => ({
      registerTool(...[, handler]: Parameters<ToolsService['registerTool']>) {
        invoke = handler;
        return () => {};
      },
    }),
  } as unknown as ServerPluginContext;
  onTestFinished(() => { disposers.forEach(close => close()); db.close(); vi.restoreAllMocks(); });
  const now = new Date().toISOString();
  const bot: Bot = {
    id: randomUUID(), homeSessionId: randomUUID(), appsEnabled: true, paused: false, name: '表格', avatar: 'A1', purpose: '', memory: '',
    workspaceId: randomUUID(), profileId: randomUUID(), providerId: 'session.plain', createdAt: now, updatedAt: now,
  };
  const outside = randomUUID();
  const seed = (changes: Partial<Bot>) => durable.transaction(tx =>
    store.save(tx, 'owner', { enabled: true, bots: [{ ...bot, ...changes }], groups: [], automations: [] }));
  seed({});
  durable.transaction(tx => {
    const link = { botId: bot.id, workspaceId: bot.workspaceId, name: bot.name, createdAt: now };
    store.link(tx, 'owner', { ...link, kind: 'home', sessionId: bot.homeSessionId, appHomeId: bot.homeSessionId });
    store.link(tx, 'owner', { ...link, kind: 'chat', sessionId: outside });
  });
  const call: ToolContext = {
    sessionId: bot.homeSessionId, turnId: randomUUID(), signal: new AbortController().signal,
    run: { runId: randomUUID(), generation: 1, hostEpoch: randomUUID() }, files: {} as ToolContext['files'],
  };
  const command = async (method: string, payload: object) => commands.get('bots.' + method)!.execute({ botId: bot.id, ...payload },
    { identity: 'owner', headers: {}, clientAddress: '127.0.0.1', session: { audience: 'test', issue() {} } });
  registerAppTools({ context, store } as BotServices);
  return { invoke, command, call, bot, seed, outside };
}

test('the tool forwards only approved actions from this Bot, never its credentials, and checks revocation in flight', async () => {
  const { command, invoke, call, bot, seed, outside } = fixture();
  const token = 'google-private-sample';
  const fetch = vi.spyOn(google, 'googleCall').mockResolvedValue({ summary: 'weekly meeting' });
  const input = { app: 'google', action: 'call', operation: 'calendar.list', argumentsJson: '{}' };
  const authorize = { app: 'google', operations: [input.operation], token, homeSessionId: bot.homeSessionId };
  expect((await invoke(input, call)).isError).toBe(true);
  await expect(command('authorizeApp', { ...authorize, operations: ['unknown'] })).rejects.toThrow();
  await command('authorizeApp', authorize);
  for (const scope of [{ ...call, sessionId: outside }, { ...call, turnId: '' }])
    expect((await invoke(input, scope)).isError).toBe(true);
  seed({ paused: true });
  expect((await invoke(input, call)).isError).toBe(true);
  seed({});
  expect((await invoke({ ...input, operation: 'calendar.create' }, call)).isError).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
  expect(JSON.stringify(await invoke(input, call))).toContain('weekly meeting');
  fetch.mockResolvedValueOnce({ secret: token });
  expect(JSON.stringify(await invoke(input, call))).not.toContain(token);
  const pending = invoke(input, call);
  await command('revokeApp', { app: 'google' });
  expect((await pending).isError).toBe(true);
  expect((await invoke(input, call)).isError).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(3);
});

test('Composio grants are bound to validated sessions and exact discovered operation names', async () => {
  const { command, invoke, call, bot } = fixture();
  const scope = { app: 'composio', token: 'composio-private-sample', url: 'https://backend.composio.dev/tool_router/test123/mcp' };
  const list = vi.spyOn(composio, 'composioList').mockResolvedValue([{ name: 'LIST_FILES', description: 'List files', inputSchema: {} }]);
  const run = vi.spyOn(composio, 'composioCall').mockRejectedValue(new Error(scope.token));
  await expect(command('previewApp', { ...scope, url: 'https://example.com' })).rejects.toThrow();
  expect(list).not.toHaveBeenCalled();
  await command('previewApp', scope);
  const authorize = { ...scope, homeSessionId: bot.homeSessionId };
  await expect(command('authorizeApp', { ...authorize, operations: ['OTHER'] })).rejects.toThrow();
  await command('authorizeApp', { ...authorize, operations: ['LIST_FILES'] });
  const granted = JSON.stringify(await invoke({ action: 'list' }, call));
  expect(granted).toContain('LIST_FILES');
  expect(granted).not.toContain(scope.url);
  expect(granted).not.toContain(scope.token);
  const result = await invoke({ action: 'call', app: 'composio', operation: 'LIST_FILES' }, call);
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain(scope.token);
  expect(run).toHaveBeenCalledOnce();
});
