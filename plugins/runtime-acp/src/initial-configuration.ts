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
