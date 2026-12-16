import { AorkError } from '@aork/sdk';
import * as acp from '@agentclientprotocol/sdk';
import type { ConfigurationChange } from '@aork/contracts/input';
import { negotiatedInput } from './negotiated.js';

/** Restore previously selected values that the new native session offers. */
export async function applyInitialConfiguration(
  agent: acp.ClientContext,
  session: acp.NewSessionResponse,
  changes: readonly ConfigurationChange[],
  bounded: <T>(request: Promise<T>, milliseconds: number) => Promise<T>,
): Promise<{ session: acp.NewSessionResponse; unavailable: number }> {
  const modelId = negotiatedInput(undefined, session).configOptions.find(option => option.type === 'select' && option.category === 'model')?.id;
  const savedModel = changes.findLast(change => change.kind === 'option' && change.configId === modelId);
  const requestedModel = savedModel?.kind === 'option' ? savedModel.value : undefined;
  let current = session;
  let unavailable = 0;
  for (const change of changes) {
    const options = negotiatedInput(undefined, current);
    try {
      if (change.kind === 'mode') {
        if (options.modes?.currentModeId === change.modeId) continue;
        if (!current.modes || !options.modes?.availableModes.some(mode => mode.id === change.modeId)) { unavailable++; continue; }
        await bounded(agent.request(acp.methods.agent.session.setMode, { sessionId: current.sessionId, modeId: change.modeId }), 10000);
        current = { ...current, modes: { ...current.modes, currentModeId: change.modeId } };
        continue;
      }

      const option = options.configOptions.find(option => option.id === change.configId);
      if (option?.type === 'select' && option.category === 'thought_level' && requestedModel !== undefined) {
        const activeModel = options.configOptions.find(option => option.type === 'select' && option.category === 'model');
        if (activeModel?.currentValue !== requestedModel) { unavailable++; continue; }
      }
      if (option?.currentValue === change.value) continue;
      const supported = option?.type === 'boolean' ? typeof change.value === 'boolean' : option?.options.some(item => item.value === change.value);
      if (!supported) { unavailable++; continue; }
      const result = await bounded(agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: current.sessionId,
        configId: change.configId,
        ...(typeof change.value === 'boolean' ? { type: 'boolean' as const, value: change.value } : { value: change.value }),
      }), 10000);
      current = { ...current, configOptions: result.configOptions };
      if (result.configOptions.find(item => item.id === change.configId)?.currentValue !== change.value) unavailable++;
    } catch (error) {
      if (!(error instanceof acp.RequestError)) throw error;
      unavailable++;
    }
  }
  return { session: current, unavailable };
}

/** Apply explicitly requested options against the live Agent, which can replace the
 * entire set of options when switching models. Check all values again before readiness. */
export async function applyRequiredOptions(
  agent: acp.ClientContext, session: acp.NewSessionResponse, choices: Record<string, string>,
  bounded: <T>(request: Promise<T>, milliseconds: number) => Promise<T>,
) {
  const unavailable = () => new AorkError('RUN_REQUIRED_OPTIONS_UNAVAILABLE', 'Agent 无法应用指定的启动选项。', 409);
  const model = negotiatedInput(undefined, session).configOptions.find(option => option.category === 'model');
  function resolve(id: string) {
    const current = negotiatedInput(undefined, session);
    return current.configOptions.find(option => id === '$mode' ? option.category === 'mode' : option.id === id);
  }
  const priority = (key: string) => key === '$mode' ? 2 : key === model?.id ? 0 : 1;
  for (const [key, value] of Object.entries(choices).sort(([a], [b]) => priority(a) - priority(b))) {
    const option = resolve(key);
    if (!option && key !== '$mode') throw unavailable();
    if (option?.type === 'boolean' && value !== 'true' && value !== 'false') throw unavailable();
    const change: ConfigurationChange = option
      ? { kind: 'option', configId: option.id, value: option.type === 'boolean' ? value === 'true' : value }
      : { kind: 'mode', modeId: value };
    const next = await applyInitialConfiguration(agent, session, [change], bounded);
    if (next.unavailable) throw unavailable();
    session = next.session;
  }
  for (const [key, value] of Object.entries(choices)) {
    const actual = resolve(key)?.currentValue ?? (key === '$mode' ? session.modes?.currentModeId : undefined);
    if (actual === undefined || String(actual) !== value) throw unavailable();
  }
  return session;
}
