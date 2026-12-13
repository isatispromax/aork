import { afterEach, expect, test, vi } from 'vitest';
import { clearFirstSend, offeredAgentOptions, readAgentConfiguration, readAgentOptions, readFirstSend, readFirstSendState, writeAgentConfiguration, writeAgentOptions, writeFirstSend } from '../plugins/sessions/src/first-send.ts';
import type { FirstSend } from '../plugins/sessions/src/first-send.ts';
import type { NegotiatedInput } from '@aork/contracts/input';
import { draftModelOptions, reasoningOption } from '../plugins/sessions/src/model-options.ts';

/** An in-memory sessionStorage stand-in: the module reaches browser storage only through this global. */
function storage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(key) { return map.get(key) ?? null; },
    key(index) { return [...map.keys()][index] ?? null; },
    removeItem(key) { map.delete(key); },
    setItem(key, value) { map.set(key, value); },
  };
}
const identity = 'reader-1';
afterEach(() => vi.unstubAllGlobals());

const negotiated: NegotiatedInput = {
  revision: 3,
  prompt: { image: true, audio: false, embeddedContext: true },
  modes: { currentModeId: 'plan', availableModes: [{ id: 'plan', name: '计划' }, { id: 'default', name: '默认' }] },
  configOptions: [{ id: 'model', name: '模型', category: 'model', type: 'select', currentValue: 'sonnet', options: [{ value: 'sonnet', name: 'Sonnet' }, { value: 'opus', name: 'Opus' }] }],
};
const first: FirstSend = { text: '第一句话', attachments: [{ path: 'notes.md', kind: 'text' }], configuration: { modeId: 'plan', options: { model: 'opus' } }, startCommandId: crypto.randomUUID(), sendCommandId: crypto.randomUUID() };

test('a negotiation is cached per identity and type and read back as offered', () => {
  vi.stubGlobal('sessionStorage', storage());
  expect(readAgentOptions(identity, 'claude')).toBeUndefined();
  writeAgentOptions(identity, 'claude', negotiated);
  expect(readAgentOptions(identity, 'claude')).toEqual(negotiated);
  expect(readAgentOptions(identity, 'codex')).toBeUndefined();
  expect(readAgentOptions('other-identity', 'claude')).toBeUndefined();
});

test('a type is offered what the Sessions owner kept of its latest Run, under the adapter it now shows; otherwise this tab\'s own cache', () => {
  vi.stubGlobal('sessionStorage', storage());
  const own = { ...negotiated, revision: 1 };
  writeAgentOptions(identity, 'claude', own);
  const kept = [{ providerId: 'claude', adapterVersion: '0.113.0', negotiated: { ...negotiated, revision: 7 } }];
  const detected = { status: 'available' as const, version: '0.113.0' };
  expect(offeredAgentOptions(identity, undefined, kept, detected)).toBeUndefined();
  expect(offeredAgentOptions(identity, { providerId: 'claude' }, kept, detected)).toEqual(kept[0]!.negotiated);
  expect(offeredAgentOptions(identity, { providerId: 'codex' }, kept, detected)).toBeUndefined();
  // A kept record of another adapter version is not offered: the choices may have changed with it.
  expect(offeredAgentOptions(identity, { providerId: 'claude' }, kept, { status: 'available', version: '0.114.0' })).toEqual(own);
  expect(offeredAgentOptions(identity, { providerId: 'claude' }, kept, { status: 'unavailable', reason: 'adapter-missing' })).toEqual(own);
  expect(offeredAgentOptions(identity, { providerId: 'claude' }, undefined, undefined)).toEqual(own);
  expect(offeredAgentOptions(identity, { providerId: 'claude' }, [], detected)).toEqual(own);
});

test('corrupt or mistyped caches read back as nothing rather than as an offer or choices', () => {
  const fake = storage(); vi.stubGlobal('sessionStorage', fake);
  fake.setItem(`aork.agentOptions:${identity}:claude`, '{broken');
  expect(readAgentOptions(identity, 'claude')).toBeUndefined();
  fake.setItem(`aork.agentOptions:${identity}:claude`, JSON.stringify({ revision: 'nope' }));
  expect(readAgentOptions(identity, 'claude')).toBeUndefined();
  fake.setItem(`aork.agentConfiguration:${identity}:claude`, '{broken');
  expect(readAgentConfiguration(identity, 'claude')).toEqual({ options: {} });
  fake.setItem(`aork.agentConfiguration:${identity}:claude`, JSON.stringify({ modeId: 7, options: { model: 3, effort: 'high' } }));
  expect(readAgentConfiguration(identity, 'claude')).toEqual({ options: { effort: 'high' } });
});

test('the choices of a type are stored and restored, isolated from other types', () => {
  vi.stubGlobal('sessionStorage', storage());
  writeAgentConfiguration(identity, 'claude', { modeId: 'plan', options: { model: 'opus' } });
  expect(readAgentConfiguration(identity, 'claude')).toEqual({ modeId: 'plan', options: { model: 'opus' } });
  writeAgentConfiguration(identity, 'codex', { options: {} });
  expect(readAgentConfiguration(identity, 'codex')).toEqual({ options: {} });
  expect(readAgentConfiguration(identity, 'claude')).toEqual({ modeId: 'plan', options: { model: 'opus' } });
});

test('a first input is stored for its Session, read back whole, and cleared', () => {
  vi.stubGlobal('sessionStorage', storage());
  expect(readFirstSend(identity, 's1')).toBeUndefined();
  writeFirstSend(identity, 's1', first);
  expect(readFirstSend(identity, 's1')).toEqual(first);
  clearFirstSend(identity, 's1');
  expect(readFirstSend(identity, 's1')).toBeUndefined();
});

test('a queued first input keeps its thinking level bound to the selected model across a reload', () => {
  vi.stubGlobal('sessionStorage', storage());
  const configured: FirstSend = { ...first, modelReasoning: { modelId: 'opus', optionId: 'effort', value: 'high' } };
  writeFirstSend(identity, 's1', configured);
  expect(readFirstSend(identity, 's1')).toEqual(configured);
});

test('draft model observations match the profile revision or the automatic connection workspace', () => {
  const thought = { id: 'effort', name: '思考等级', category: 'thought_level', type: 'select' as const, currentValue: 'low', options: [{ value: 'low', name: '低' }, { value: 'high', name: '高' }] };
  const available = { ...negotiated, configOptions: [...negotiated.configOptions, thought] };
  const saved = { options: { model: 'opus' }, modelReasoning: [{ modelId: 'opus', optionId: thought.id, value: 'high' }] };
  const a = { modelId: 'opus', profileId: 'manual', profileRevision: 1, thought };
  const b = { modelId: 'opus', profileId: 'auto', profileRevision: 1, workspaceId: 'notes', thought: null };
  const matched = draftModelOptions(available, saved, [a, b], { id: 'manual', revision: 1 }, undefined);
  expect(matched.modelReasoning).toEqual(saved.modelReasoning[0]);
  const outdated = draftModelOptions(available, saved, [a, b], { id: 'manual', revision: 2 }, undefined);
  expect(outdated.reasoningUnconfirmed).toBe(true);
  expect(reasoningOption(outdated.negotiated)).toBeUndefined();
  const automatic = draftModelOptions(available, saved, [a, b], undefined, 'notes');
  expect(automatic.reasoningUnconfirmed).toBe(false);
  expect(reasoningOption(automatic.negotiated)).toBeUndefined();
  expect(draftModelOptions(available, saved, [a, b], undefined, 'code').reasoningUnconfirmed).toBe(true);
});

test('a first input whose text or attachments are invalid is dropped on read', () => {
  const fake = storage(); vi.stubGlobal('sessionStorage', fake);
  const key = `aork.firstSend:${identity}:s1`;
  fake.setItem(key, 'not json');
  expect(readFirstSend(identity, 's1')).toBeUndefined();
  fake.setItem(key, JSON.stringify({ ...first, text: '   ' }));
  expect(readFirstSend(identity, 's1')).toBeUndefined();
  fake.setItem(key, JSON.stringify({ ...first, attachments: [{ path: 3, kind: 'text' }] }));
  expect(readFirstSend(identity, 's1')).toBeUndefined();
});

test('storage that throws reads back as empty and drops writes instead of failing', () => {
  vi.stubGlobal('sessionStorage', { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); } });
  expect(readAgentOptions(identity, 'claude')).toBeUndefined();
  expect(readFirstSend(identity, 's1')).toBeUndefined();
  expect(() => writeFirstSend(identity, 's1', first)).not.toThrow();
  expect(readFirstSend(identity, 's1')).toBeUndefined();
});

test('a saved input paused during Agent startup stays unsent when the tab reloads', () => {
  vi.stubGlobal('sessionStorage', storage());
  const sessionId = crypto.randomUUID();
  writeFirstSend(identity, sessionId, { ...first, paused: true });
  const restored = readFirstSendState(identity, sessionId);
  expect(restored.first).toEqual({ ...first, paused: true });
  expect(restored.abort).toBe(true);
  expect(restored.error).toBeTruthy();
});
