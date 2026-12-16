import type { ConfigurationChange, NegotiatedInput } from '@aork/contracts/input';
import type { FirstSend, SavedAgentConfiguration } from './first-send.js';
import { rememberModelReasoning } from './first-send.js';
import { isReasoningSelect, permissionChange, permissionModeOption, permissionName, permissionSelection, primaryModel, reasoningOption } from './model-options.js';

/** Only a confirmed permission edit can change the next draft's permission preference. */
export function rememberConfiguration(saved: SavedAgentConfiguration, negotiated: NegotiatedInput, change: ConfigurationChange) {
  const model = primaryModel(negotiated);
  const thought = reasoningOption(negotiated);
  const permission = permissionModeOption(negotiated);
  const options = Object.fromEntries(negotiated.configOptions.filter(option => option !== permission && (!model || !isReasoningSelect(option)))
    .map(option => [option.id, String(option.currentValue)]));
  const previous = permissionSelection(negotiated, saved).modeId;
  const requested = change.kind === 'mode' ? change.modeId : change.configId === permission?.id ? change.value : undefined;
  const actual = permission?.currentValue ?? negotiated.modes?.currentModeId;
  const modeId = requested !== undefined && requested === actual ? actual : previous;
  const next = { ...saved, modeId, options };
  return model && thought && change.kind === 'option' && change.configId === thought.id
    ? rememberModelReasoning(next, { modelId: model.currentValue, optionId: thought.id, value: thought.currentValue })
    : next;
}

/** Resolve every setting against the latest Agent reply. The returned revision fences the
 * first message against changes between this check and the Host accepting the Turn. */
export async function applyFirstConfiguration(
  first: Pick<FirstSend, 'configuration' | 'modelReasoning'>,
  initial: NegotiatedInput,
  configure: (change: ConfigurationChange, expectedRevision: number) => Promise<NegotiatedInput>,
) {
  let advertised = initial;
  const selected: ConfigurationChange[] = [];
  function matchesSelection(change: ConfigurationChange) {
    return change.kind === 'mode'
      ? advertised.modes?.currentModeId === change.modeId
      : advertised.configOptions.find(option => option.id === change.configId)?.currentValue === change.value;
  }
  async function apply(change: ConfigurationChange) {
    selected.push(change);
    if (matchesSelection(change)) return;
    advertised = await configure(change, advertised.revision);
    if (!matchesSelection(change)) throw new Error('Agent 未应用所选选项，请重试。');
  }

  const { modeId, options } = permissionSelection(initial, first.configuration);
  const modelId = primaryModel(advertised)?.id;
  const requestedModel = modelId ? options[modelId] : undefined;
  // Changing the model can refresh the settings it supports. Apply it before the other options.
  const optionIds = modelId ? new Set([modelId, ...Object.keys(options)]) : new Set(Object.keys(options));
  for (const id of optionIds) {
    const value = options[id];
    const option = advertised.configOptions.find(item => item.id === id);
    if (option?.category === 'mode' && option.type === 'select') continue;
    if (option && isReasoningSelect(option) && requestedModel !== undefined && primaryModel(advertised)?.currentValue !== requestedModel) continue;
    if (option?.type === 'select' && value !== undefined && option.options.some(choice => choice.value === value)) {
      await apply({ kind: 'option', configId: id, value });
    } else if (option?.type === 'boolean' && (value === 'true' || value === 'false')) {
      await apply({ kind: 'option', configId: id, value: value === 'true' });
    }
  }
  const modelReasoning = first.modelReasoning;
  const thought = reasoningOption(advertised);
  if (modelReasoning && thought && primaryModel(advertised)?.currentValue === modelReasoning.modelId
    && thought.id === modelReasoning.optionId && thought.options.some(choice => choice.value === modelReasoning.value)) {
    await apply({ kind: 'option', configId: thought.id, value: modelReasoning.value });
  }
  // An Agent can reset its mode when another setting changes, or return a different mode.
  // Never send the first message under a fallback permission.
  if (modeId) {
    const change = permissionChange(advertised, modeId);
    const requested = permissionName(change ? advertised : initial, modeId);
    if (change && !matchesSelection(change)) advertised = await configure(change, advertised.revision);
    const actual = permissionModeOption(advertised)?.currentValue ?? advertised.modes?.currentModeId;
    if (!change || actual !== modeId) {
      const current = actual ? `，当前为「${permissionName(advertised, actual)}」` : '';
      throw new Error(`Agent 未应用所选权限「${requested}」${current}。消息未发送，请点击「编辑消息」重新选择权限。`);
    }
  }
  if (selected.some(change => !matchesSelection(change))) {
    throw new Error('Agent 应用新选项时更改了先前选择，请检查选项后重试。');
  }
  return advertised.revision;
}
