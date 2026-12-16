import { useEffect, useState } from 'react';
import { type AgentOptionRecord, type AgentOptions } from '@aork/contracts/session';
import type { UiRuntime } from '@aork/sdk/client';
import css from './setup.module.css';

export interface AgentChoice {
  id: string;
  label: string;
  disabled: boolean;
  providerId: string;
  adapterVersion: string;
  revision?: number;
}

type Fields = Record<string, string>;
type Picker = { id: string; label: string; choices: { value: string; name: string }[]; category?: string | undefined };

function launchPickers(record: AgentOptionRecord, agent: AgentChoice, workspaceId: string, value: Fields) {
  const { configOptions, modes } = record.negotiated;
  const model = configOptions.find(item => item.category === 'model' && item.type === 'select');
  const modelId = model && value[model.id];
  const options = configOptions.filter(item => !model || item.category !== 'thought_level');
  // Model-dependent reasoning choices must come from an observation for this Profile and Workspace.
  if (modelId) {
    const observation = record.modelReasoning?.find(entry => entry.modelId === modelId && (agent.revision !== undefined
      ? 'profile:' + entry.profileId === agent.id && entry.profileRevision === agent.revision && (!entry.workspaceId || entry.workspaceId === workspaceId)
      : entry.workspaceId === workspaceId));
    if (observation?.thought) options.push(observation.thought);
  }
  const pickers: Picker[] = [];
  for (const option of options) {
    const id = option.category === 'mode' ? '$mode' : option.id;
    if (pickers.some(item => item.id === id) || (id === '$mode' && option.category !== 'mode')) continue;
    const label = option.category === 'model' ? '模型' : option.category === 'thought_level' ? '推理强度'
      : option.category === 'mode' ? '权限' : option.name;
    const choices = option.type === 'select' ? option.options : [{ value: 'true', name: '开启' }, { value: 'false', name: '关闭' }];
    pickers.push({ id, label, choices, category: option.category });
  }
  if (modes && !pickers.some(item => item.id === '$mode')) {
    pickers.push({ id: '$mode', label: '权限', choices: modes.availableModes.map(mode => ({ value: mode.id, name: mode.name })) });
  }
  return pickers;
}

export function LaunchOptions({ runtime, agent, workspaceId, value, onChange }: {
  runtime: UiRuntime; agent: AgentChoice | undefined; workspaceId: string; value: Fields; onChange(next: Fields): void;
}) {
  const [records, setRecords] = useState<AgentOptions['options']>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    void runtime.query<AgentOptions>('sessions.agentOptions', { cache: 'reload' }).then(
      result => { if (live) setRecords(result.options); },
      () => { if (live) setError(true); },
    );
    return () => { live = false; };
  }, [runtime]);
  const record = agent && records?.find(item => item.providerId === agent.providerId && item.adapterVersion === agent.adapterVersion);
  const fields = record && agent ? launchPickers(record, agent, workspaceId, value) : [];
  const missing = Object.entries(value).filter(([id]) => !fields.some(field => field.id === id));
  function pick(id: string, key: string) {
    const next = { ...value, [id]: key };
    if (!key) delete next[id];
    if (fields.find(field => field.id === id)?.category === 'model') {
      for (const field of fields) if (field.category === 'thought_level') delete next[field.id];
      for (const item of record?.modelReasoning ?? []) if (item.thought) delete next[item.thought.id];
    }
    onChange(next);
  }
  return <>
    {fields.map(({ id, label, choices }) => <label key={id}>{label}
      <select aria-label={label} value={Object.hasOwn(value, id) ? value[id] : ''} onChange={event => pick(id, event.target.value)}>
        <option value="">Agent 默认</option>
        {Object.hasOwn(value, id) && !choices.some(item => item.value === value[id]) &&
          <option value={value[id]} disabled>{value[id]}（不可用）</option>}
        {choices.map(option => <option key={option.value} value={option.value}>{option.name}</option>)}
      </select>
    </label>)}
    {Object.keys(value).length > 0 && <button type="button" className={css.resetOptions} onClick={() => onChange({})}>恢复 Agent 默认选项</button>}
    {missing.map(([id, selected]) => <div key={id} className={css.stale}>
      <span>{id === '$mode' ? '权限' : id} · {selected}（待验证）</span>
      <button type="button" onClick={() => pick(id, '')}>恢复默认</button>
    </div>)}
    <p className={css.hint}>{error ? '无法获取启动选项，已有选择会保留。'
      : fields.length ? '选项来自最近一次运行。推理强度取决于所选模型。模型与选项在下次运行时应用。'
        : '可使用 Agent 默认设置。运行过该 Agent 后，这里会显示它支持的启动选项。'}</p>
  </>;
}
