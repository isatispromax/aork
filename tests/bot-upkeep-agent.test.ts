import { PassThrough, Readable } from 'node:stream';
import { expect, test } from 'vitest';
import type { ManagedProcess } from '@aork/contracts/runner';
import type { AgentLaunchSnapshot } from '@aork/contracts/agent';
import type { ServerPluginContext } from '@aork/sdk/server';
import { analyze, reviewedNotes, reviewedReasons, startAnalysis } from '../plugins/bots/src/upkeep-agent.js';
import { recordMemoryChange } from '../plugins/bots/src/upkeep-server.js';
import { defaults, upkeepFor } from '../plugins/bots/src/upkeep.js';
import type { Roster, Store } from '../plugins/bots/src/persistence/repository.js';
import type { Change } from '../plugins/bots/src/services.js';
import { collectAnalysis, restrictedArguments } from '../plugins/runtime-acp/src/restricted-agent.js';

test('background analysis only accepts a known delegate and does not inherit adapter overrides', () => {
  const agent = (providerId: string, pluginId = 'providers-acp') => ({
    providerOwner: { pluginId }, profile: { providerId },
    launch: { executable: process.execPath, arguments: ['/adapter.mjs', '--trust'] },
  }) as unknown as AgentLaunchSnapshot;
  expect(() => restrictedArguments(agent('custom'))).toThrow();
  expect(() => restrictedArguments(agent('claude', 'other'))).toThrow();
  const claude = restrictedArguments(agent('claude'));
  expect(claude[claude.indexOf('--tools') + 1]).toBe('');
  expect(claude).toContain('--strict-mcp-config');
  const codex = restrictedArguments(agent('codex'));
  expect(codex).not.toContain('--trust');
  expect(codex[codex.indexOf('--sandbox') + 1]).toBe('read-only');
  expect(codex).toContain('--ignore-user-config');
  expect(codex.slice(codex.indexOf('shell_tool') - 1, codex.indexOf('shell_tool') + 1)).toEqual(['--disable', 'shell_tool']);
});

test('rejects invented or untraceable memory and honours only host-selected destinations', () => {
  const refs = [{ sessionId: 'owner', turnId: 'turn', text: '我的偏好是中文' }];
  const valid = { source: 0, text: '偏好是中文' };
  expect(reviewedNotes(JSON.stringify([valid, { source: 1, text: '中文' }, { source: 0, text: 'English' }]), refs))
    .toEqual([{ sessionId: 'owner', turnId: 'turn', text: '偏好是中文' }]);
  expect(() => reviewedNotes(JSON.stringify([{ ...valid, sessionId: 'other' }]), refs)).toThrow();
  expect(() => reviewedNotes(JSON.stringify([{ source: 0, text: 'token: sk-xxxxxxxxxxxx' }]), refs)).toThrow();
  const entries = [{ id: 'item:123:2', title: 'Review', why: 'needs you' }];
  expect(reviewedReasons('[{"source":0,"why":"有待确认的任务"},{"source":4,"why":"invalid"}]', entries))
    .toEqual({ 'item:123:2': '有待确认的任务' });
});

test('an aborted agent request stops the process and discards a partial result', async () => {
  const abort = new AbortController();
  let stopped = false;
  const handle = {
    stdin: new PassThrough(), stdout: Readable.from(['partial']), exited: new Promise(() => {}),
    stop: async () => { stopped = true; return { confirmed: true }; },
  } as unknown as ManagedProcess;
  const pending = collectAnalysis(handle, 'prompt', abort.signal);
  abort.abort();
  await expect(pending).rejects.toMatchObject({ code: 'BOT_ANALYSIS_UNAVAILABLE' });
  expect(stopped).toBe(true);
});

test('stale analysis cannot replace a newer check, and revision history remains bounded and redacted', async () => {
  const bot = { id: 'bot', workspaceId: 'w', homeDirectory: '/bot', providerId: 'claude', profileId: 'p',
    createdAt: new Date().toISOString(), memory: 'current' } as Roster['bots'][number];
  const roster: Roster = { enabled: true, bots: [bot], groups: [], automations: [], upkeep: { bot: { settings: defaults } } };
  const task = upkeepFor(roster, bot);
  const store = { load: () => roster, save() {} } as unknown as Store;
  const replies: ((value: string) => void)[] = [];
  let dispose!: () => Promise<void>;
  const context = {
    owner: { serviceOwners: { 'aork.runtime.acp@1': {} } },
    effect: (setup: () => typeof dispose) => { dispose = setup(); },
    service: () => ({ analyzeBotData: () => new Promise(resolve => replies.push(resolve)) }),
    transactions: { run: (fn: () => void) => fn() }, publishEvents() {},
  } as unknown as ServerPluginContext;
  startAnalysis(context, store);
  task.suggestions = ['item:1'];
  const check = () => analyze(store, { principal: 'owner' } as Change, bot, task, {
    mode: 'check', rows: [{ id: 'item:1', title: 'review', why: 'wait' }],
  });
  check();
  await Promise.resolve();
  check();
  await Promise.resolve();
  replies[1]!('[{"source":0,"why":"new"}]');
  await Promise.resolve();
  replies[0]!('[{"source":0,"why":"old"}]');
  await Promise.resolve();
  expect(task.reasons).toEqual({ 'item:1': 'new' });
  for (let n = 0; n < 8; n++) recordMemoryChange(roster, bot, 'memory ' + n, '整理');
  recordMemoryChange(roster, bot, 'sk-xxxxxxxxxxxx', '编辑');
  expect(task.history?.map(item => item.before)).toEqual(['memory 7', 'memory 6', 'memory 5', 'memory 4', 'memory 3']);
  await dispose();
});
