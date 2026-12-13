import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { expect, test, vi } from 'vitest';
import { runtimeTurnFactSchema, type RuntimeTurnFact } from '@aork/contracts/runtime';
import type { SyncTransaction } from '@aork/sdk/server';
import type { Operation, PromptOperation } from '../plugins/runtime-acp/src/persistence/repository.ts';
import { turnEngine } from '../plugins/runtime-acp/src/turns.ts';

// The runtime checks instanceof against its own SDK, which is local to the plugin.
const resolveRuntime = createRequire(new URL('../plugins/runtime-acp/package.json', import.meta.url));
const { RequestError } = await import(pathToFileURL(resolveRuntime.resolve('@agentclientprotocol/sdk')).href);

test.each([
  { providerId: 'codebuddy', authentication: 'host-login', code: -32000, hints: ['CodeBuddy', '重新登录', '/login'] },
  { providerId: 'cc-switch.codebuddy', authentication: 'host-login', code: -32000, hints: ['CodeBuddy', '重新登录', '/login'] },
  { providerId: 'codebuddy', authentication: 'api-key', code: -32000, hints: ['API Key'] },
  { providerId: 'codebuddy', authentication: 'host-login', code: -32603, hints: [] },
  { providerId: 'cc-switch.codebuddy', authentication: 'host-login', code: -32603, hints: [] },
  { providerId: 'custom.codebuddy', authentication: 'host-login', code: -32000, hints: [] },
])('$providerId prompt rejection ($authentication, $code) is private and never replayed', async ({ providerId, authentication, code, hints }) => {
  const run = { runId: crypto.randomUUID(), sessionId: crypto.randomUUID(), hostEpoch: crypto.randomUUID(), generation: 1 };
  const op = {
    state: 'ready', stopRequested: false,
    launch: { run, owner: { pluginId: 'sessions' }, agent: { profile: { providerId, authentication } } },
  } as Operation;
  const tx = {} as SyncTransaction;
  const facts: RuntimeTurnFact[] = [];
  const prompts = new Map<string, PromptOperation>();
  const save = (_tx: SyncTransaction, prompt: PromptOperation) => prompts.set(prompt.turnId, prompt);
  const engine = turnEngine({
    owner: { hostEpoch: run.hostEpoch }, verifyOwner() {},
    transactions: { run: (fn: (tx: SyncTransaction) => unknown) => fn(tx) },
    factStream: () => ({ append: (_tx: SyncTransaction, _id: string, value: unknown) => facts.push(runtimeTurnFactSchema.parse(value)) }),
  } as unknown as Parameters<typeof turnEngine>[0], {
    get: () => op, responses: () => [], prompts: () => [...prompts.values()], prompt: (id: string) => prompts.get(id),
    insertPrompt: save, updatePrompt: save,
  } as unknown as Parameters<typeof turnEngine>[1], () => true);
  const request = vi.fn().mockRejectedValueOnce(new RequestError(code, 'private-message', { secret: 'private-data' }))
    .mockResolvedValue({ stopReason: 'end_turn' });
  const stop = vi.fn(async () => {});
  engine.ready(op, { request } as unknown as Parameters<typeof engine.ready>[1], 'native', stop);
  const send = async (text: string) => {
    const turnId = crypto.randomUUID();
    engine.accept(tx, op.launch.owner, { turnId, runId: run.runId, generation: run.generation, text, content: [{ type: 'text', text }] });
    engine.tick();
    await Promise.resolve(); // Let the prompt handler enqueue its terminal fact.
    await engine.drain();
    return turnId;
  };

  const first = await send('first');
  const outcome = facts.at(-1);
  expect(outcome).toMatchObject({ kind: 'state', turnId: first, state: 'failed', reason: expect.stringContaining(String(code)) });
  expect(outcome?.kind === 'state' && outcome.authenticationRequired).toBe(code === -32000 ? true : undefined);
  expect(JSON.stringify(facts)).not.toContain('private-');
  const reason = outcome?.kind === 'state' ? outcome.reason : undefined;
  for (const hint of hints) expect(reason).toContain(hint);
  if (!hints.includes('/login')) expect(reason).not.toContain('/login');
  engine.tick();
  expect(request).toHaveBeenCalledTimes(1);
  const second = await send('manual follow-up');
  expect(facts.at(-1)).toMatchObject({ turnId: second, state: 'completed', stopReason: 'end_turn' });
  expect(request.mock.calls).toEqual(['first', 'manual follow-up'].map(text =>
    ['session/prompt', { sessionId: 'native', prompt: [{ type: 'text', text }] }],
  ));
  expect(stop).not.toHaveBeenCalled();
});
