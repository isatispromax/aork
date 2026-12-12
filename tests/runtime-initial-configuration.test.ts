import { expect, test, vi } from 'vitest';
import { applyInitialConfiguration } from '../plugins/runtime-acp/src/initial-configuration.ts';

type Agent = Parameters<typeof applyInitialConfiguration>[0];
type NativeSession = Parameters<typeof applyInitialConfiguration>[1];

function nativeSession(includeRequestedModel: boolean): NativeSession {
  return {
    sessionId: 'native-session',
    configOptions: [
      {
        type: 'select', id: 'engine', name: 'Model', category: 'model', currentValue: 'fallback',
        options: [{ value: 'fallback', name: 'Fallback' }, ...(includeRequestedModel ? [{ value: 'requested', name: 'Requested' }] : [])],
      },
      {
        type: 'select', id: 'effort', name: 'Effort', category: 'thought_level', currentValue: 'low',
        options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
      },
      { type: 'boolean', id: 'trace', name: 'Trace', category: 'thought_level', currentValue: false },
    ],
  };
}

test.each([
  { requestedModel: 'absent', modelRequests: [], unavailable: 2 },
  { requestedModel: 'ignored', modelRequests: ['engine'], unavailable: 2 },
  { requestedModel: 'confirmed', modelRequests: ['engine', 'effort'], unavailable: 0 },
])('restores thought levels only when the saved model is active ($requestedModel)', async ({ requestedModel, modelRequests, unavailable }) => {
  const session = nativeSession(requestedModel !== 'absent');
  let configOptions = session.configOptions!;
  const request = vi.fn(async (_method: unknown, { configId, value }: { configId: string; value: string | boolean }) => {
    if (configId !== 'engine' || requestedModel === 'confirmed') {
      configOptions = configOptions.map(option => {
        if (option.id !== configId) return option;
        if (option.type === 'select' && typeof value === 'string') return { ...option, currentValue: value };
        if (option.type === 'boolean' && typeof value === 'boolean') return { ...option, currentValue: value };
        throw new Error(`Unexpected value for ${configId}`);
      });
    }
    return { configOptions };
  });
  const result = await applyInitialConfiguration({ request } as unknown as Agent, session, [
    { kind: 'option', configId: 'engine', value: 'requested' },
    { kind: 'option', configId: 'effort', value: 'high' },
    { kind: 'option', configId: 'trace', value: true },
  ], operation => operation);
  expect(request.mock.calls.map(([, { configId }]) => configId)).toEqual([...modelRequests, 'trace']);
  expect(result.unavailable).toBe(unavailable);
  expect(result.session.configOptions?.find(option => option.id === 'effort')?.currentValue).toBe(requestedModel === 'confirmed' ? 'high' : 'low');
  expect(result.session.configOptions?.find(option => option.id === 'trace')?.currentValue).toBe(true);
});
