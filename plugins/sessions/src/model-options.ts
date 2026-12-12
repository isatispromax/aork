import type { NegotiatedInput } from '@aork/contracts/input';
import type { AgentOptionRecord } from '@aork/contracts/session';
import type { ModelReasoningChoice, SavedAgentConfiguration } from './first-send.js';

export type ConfigOption = NegotiatedInput['configOptions'][number];
export type SelectOption = Extract<ConfigOption, { type: 'select' }>;
export const isReasoningSelect = (option: ConfigOption) => option.type === 'select' && option.category === 'thought_level';

const selectCategory = (negotiated: NegotiatedInput | undefined, category: string) =>
  negotiated?.configOptions.find((option): option is SelectOption => option.type === 'select' && option.category === category);
export const primaryModel = (negotiated: NegotiatedInput | undefined) => selectCategory(negotiated, 'model');
export const reasoningOption = (negotiated: NegotiatedInput | undefined) => selectCategory(negotiated, 'thought_level');
export const permissionModeOption = (negotiated: NegotiatedInput) => selectCategory(negotiated, 'mode');

export function selectedValue(option: SelectOption, saved: string | undefined) {
  return option.options.find(choice => choice.value === saved)?.value ?? option.currentValue;
}

export function draftModelOptions(negotiated: NegotiatedInput | undefined, saved: SavedAgentConfiguration,
  observations: AgentOptionRecord['modelReasoning'], profile: { id: string; revision: number } | undefined, workspaceId: string | undefined) {
  const model = primaryModel(negotiated);
  if (!negotiated || !model) return { negotiated, configuration: { modeId: saved.modeId, options: saved.options }, modelReasoning: undefined, reasoningUnconfirmed: false };

  const modelId = selectedValue(model, saved.options[model.id]);
  const observation = observations?.find(item => item.modelId === modelId && (profile
    ? item.profileId === profile.id && item.profileRevision === profile.revision && (item.workspaceId === undefined || item.workspaceId === workspaceId)
    : item.workspaceId !== undefined && item.workspaceId === workspaceId));
  const thought = observation?.thought?.type === 'select' ? observation.thought : undefined;
  const otherOptions = negotiated.configOptions.filter(option => !isReasoningSelect(option) && option.id !== thought?.id);
  const options: Record<string, string> = {};
  for (const option of otherOptions) {
    const value = saved.options[option.id];
    if (value !== undefined) options[option.id] = value;
  }
  if (saved.options[model.id] !== modelId) delete options[model.id];
  let modelReasoning: ModelReasoningChoice | undefined;
  if (thought) {
    const preference = saved.modelReasoning?.find(item => item.modelId === modelId && item.optionId === thought.id)?.value;
    // Older drafts kept a flat value. Reuse it only when their explicit model matches this negotiation.
    const value = preference ?? (saved.options[model.id] === model.currentValue && modelId === model.currentValue ? saved.options[thought.id] : undefined);
    if (value !== undefined && thought.options.some(item => item.value === value)) {
      options[model.id] = modelId;
      options[thought.id] = value;
      modelReasoning = { modelId, optionId: thought.id, value };
    }
  }
  return {
    negotiated: { ...negotiated, configOptions: thought ? [...otherOptions, thought] : otherOptions },
    configuration: { modeId: saved.modeId, options },
    modelReasoning,
    reasoningUnconfirmed: observation === undefined,
  };
}
