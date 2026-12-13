import { setImmediate } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { runtimeTurnFactSchema, type RuntimeTurnFact, type SteerInput } from '@aork/contracts/runtime';
import type { SyncTransaction } from '@aork/sdk/server';
import { negotiatedInput } from '../plugins/runtime-acp/src/negotiated.ts';
import type { Operation, PromptOperation } from '../plugins/runtime-acp/src/persistence/repository.ts';
import { steeringProtocol, type SteeringProtocol } from '../plugins/runtime-acp/src/steering.ts';
import { turnEngine } from '../plugins/runtime-acp/src/turns.ts';

test('only advertised steering and known CodeBuddy versions opt in, including after reconfiguration', () => {
  expect(steeringProtocol('codex', '2.13.0')).toBeUndefined();
  expect(steeringProtocol('claude', '0.116.0', { steering: { supported: 'true' } })).toBeUndefined();
  expect(steeringProtocol('custom', '1.0.0', { steering: { supported: true } })).toBe('standard');
  expect(steeringProtocol('custom.codebuddy', '2.134.0')).toBeUndefined();
  for (const id of ['codebuddy', 'cc-switch.codebuddy']) {
    expect(steeringProtocol(id, '2.133.9')).toBeUndefined();
    expect(steeringProtocol(id, '2.134.0')).toBe('codebuddy');
    expect(steeringProtocol(id, '2.191.0', { steering: { supported: true } })).toBe('standard');
  }
  const first = negotiatedInput({ steering: true }, {});
  expect(negotiatedInput(first.prompt, {}, 2).prompt.steering).toBe(true);
  expect(negotiatedInput(undefined, {}).prompt).not.toHaveProperty('steering');
});

function deferredReply() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function setup(protocol: SteeringProtocol | null = 'standard') {
  const run = { runId: crypto.randomUUID(), sessionId: crypto.randomUUID(), hostEpoch: crypto.randomUUID(), generation: 1,
    negotiated: negotiatedInput({ steering: !!protocol }, {}) };
  const op = {
    state: 'ready', stopRequested: false,
    launch: { run, owner: { pluginId: 'sessions' }, agent: { profile: { providerId: 'codex' } } },
  } as Operation;
  const tx = {} as SyncTransaction;
  const facts: RuntimeTurnFact[] = [];
  const prompts = new Map<string, PromptOperation>();
  const save = (_tx: SyncTransaction, prompt: PromptOperation) => prompts.set(prompt.turnId, prompt);
  const open = (hostEpoch: string) => turnEngine({
    owner: { hostEpoch }, verifyOwner() {},
    transactions: { run: (fn: (tx: SyncTransaction) => unknown) => fn(tx) },
    factStream: () => ({ append: (_tx: SyncTransaction, _id: string, value: unknown) => facts.push(runtimeTurnFactSchema.parse(value)) }),
  } as unknown as Parameters<typeof turnEngine>[0], {
    get: () => op, responses: () => [], prompts: () => [...prompts.values()], prompt: (id: string) => prompts.get(id),
    insertPrompt: save, updatePrompt: save,
  } as unknown as Parameters<typeof turnEngine>[1], () => true);
  const engine = open(run.hostEpoch);
  const main = deferredReply();
  const reply = deferredReply();
  const request = vi.fn().mockReturnValueOnce(main.promise).mockReturnValue(reply.promise);
  const notify = vi.fn();
  engine.ready(op, { request, notify } as unknown as Parameters<typeof engine.ready>[1], 'native', async () => {}, undefined, protocol ?? undefined);
  const target = { turnId: crypto.randomUUID(), runId: run.runId, generation: 1 };
  const guide: SteerInput = { ...target, guideId: crypto.randomUUID(), content: [{ type: 'text', text: 'focus on tests' }] };
  engine.accept(tx, op.launch.owner, { ...target, text: 'hold', content: [{ type: 'text', text: 'hold' }],
    configuration: run.negotiated, configurationRevision: 1 });
  return {
    engine, main, reply, guide, request, notify, facts,
    steer: (changes: Partial<SteerInput> = {}) => engine.steer(tx, op.launch.owner, { ...guide, ...changes }),
    cancel: () => engine.cancel(tx, op.launch.owner, target.turnId),
    prompt: () => prompts.get(target.turnId)!,
    restart: () => open(crypto.randomUUID()),
  };
}

test('a durable guide adds input without interrupting or issuing another prompt, even on duplicate ticks', async () => {
  const f = setup();
  f.steer();
  expect(f.prompt().steer?.state).toBe('pending');
  expect(f.request).not.toHaveBeenCalled();
  f.engine.tick();
  expect(f.prompt().steer?.state).toBe('attempting');
  expect(() => f.steer({ guideId: crypto.randomUUID() })).toThrow(expect.objectContaining({ code: 'STEER_BUSY' }));
  f.engine.tick();
  expect(f.request.mock.calls.map(([method]) => method)).toEqual(['session/prompt', '_session/steering']);
  expect(f.request.mock.calls[1]?.[1]).toEqual({
    sessionId: 'native', prompt: f.guide.content, _meta: { steering: { idleBehavior: 'promptRequired' } },
  });
  f.reply.resolve({ outcome: 'injected' });
  await setImmediate();
  expect(f.prompt().steer).toBeUndefined();
  expect(f.facts.at(-1)).toMatchObject({ kind: 'steer', outcome: 'injected', guideId: f.guide.guideId, turnId: f.guide.turnId });
  expect(() => f.steer()).toThrow(expect.objectContaining({ code: 'STEER_BUSY' }));
  f.steer({ guideId: crypto.randomUUID() });
  f.engine.tick();
  f.main.resolve({ stopReason: 'end_turn' });
  await setImmediate();
  expect(f.facts.filter(fact => fact.kind === 'steer')).toHaveLength(2);
  expect(f.facts.at(-1)).toMatchObject({ kind: 'state', state: 'completed' });
  expect(f.notify).not.toHaveBeenCalled();
});

test.each([
  ['standard', { outcome: 'promptRequired', reason: 'noRunningTurn' }, 'promptRequired'],
  ['standard', { outcome: 'startedNewTurn' }, 'delivery_unknown'],
  ['standard', { outcome: 'promptRequired', reason: 'unexpected' }, 'delivery_unknown'],
  ['standard', new Error('private data'), 'delivery_unknown'],
  ['codebuddy', { steered: true }, 'injected'],
  ['codebuddy', { steered: false, reason: 'idle' }, 'promptRequired'],
  ['codebuddy', { steered: false, reason: 'stale' }, 'failed'],
] as const)('settles a %s guide before end_turn on a delayed %j', async (protocol, response, outcome) => {
  const f = setup(protocol);
  f.engine.tick();
  f.steer();
  f.engine.tick();
  if (protocol === 'codebuddy') {
    expect(f.request.mock.calls[1]?.slice(0, 2)).toEqual(['session/steer', {
      sessionId: 'native', contentBlocks: f.guide.content, clientUserMessageId: f.guide.guideId,
    }]);
  }
  f.main.resolve({ stopReason: 'end_turn' });
  await setImmediate();
  expect(f.prompt().state).not.toBe('terminal');
  if (response instanceof Error) f.reply.reject(response);
  else f.reply.resolve(response);
  await setImmediate();
  expect(f.facts.at(-2)).toMatchObject({ kind: 'steer', outcome, guideId: f.guide.guideId, turnId: f.guide.turnId });
  expect(f.facts.at(-1)).toMatchObject({ kind: 'state', state: 'completed' });
  expect(JSON.stringify(f.facts)).not.toContain('private data');
  f.engine.tick();
  expect(f.request).toHaveBeenCalledTimes(2);
});

test('the original prompt can settle before the guide leaves the Host', async () => {
  const f = setup();
  f.engine.tick();
  f.steer();
  f.main.resolve({ stopReason: 'end_turn' });
  await setImmediate();
  expect(f.facts.at(-2)).toMatchObject({ kind: 'steer', outcome: 'promptRequired' });
  expect(() => f.steer()).toThrow(expect.objectContaining({ code: 'STEER_TURN_ENDED' }));
  f.engine.tick();
  expect(f.request).toHaveBeenCalledTimes(1);
});

test.each(['pending', 'attempting'])('restart settles a %s guide once and never sends it', state => {
  const f = setup();
  f.engine.tick();
  f.steer();
  if (state === 'attempting') f.engine.tick();
  f.restart().tick();
  f.restart().tick();
  expect(f.facts.filter(fact => fact.kind === 'steer')).toEqual([
    expect.objectContaining({ outcome: state === 'pending' ? 'promptRequired' : 'delivery_unknown' }),
  ]);
  expect(f.facts.at(-1)).toMatchObject({ kind: 'state', dispatchPaused: true });
  expect(f.prompt().steer).toBeUndefined();
});

test('a cancel before the next dispatch tick prevents an unsent guide from re-entering the queue after restart', () => {
  const f = setup();
  f.engine.tick();
  f.steer();
  f.cancel();
  f.restart().tick();
  expect(f.facts.at(-2)).toMatchObject({ kind: 'steer', outcome: 'failed' });
  expect(f.request).toHaveBeenCalledTimes(1);
});

test('unsupported adapters, stale targets and unnegotiated content cannot create a steering operation', () => {
  expect(() => setup(null).steer()).toThrow(expect.objectContaining({ code: 'STEER_UNSUPPORTED' }));
  const f = setup();
  expect(() => f.steer({ turnId: crypto.randomUUID() })).toThrow(expect.objectContaining({ code: 'STEER_TURN_ENDED' }));
  expect(() => f.steer({ generation: 2 })).toThrow(expect.objectContaining({ code: 'RUN_NOT_READY' }));
  expect(() => f.steer({ content: [{ type: 'image', data: 'aaa', mimeType: 'image/png' }] })).toThrow(expect.objectContaining({ code: 'STEER_INVALID' }));
  expect(f.prompt().steer).toBeUndefined();
});
