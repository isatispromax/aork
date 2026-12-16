/** The composer shows options advertised by the Agent. A draft can use the latest negotiation
 * for its Agent type, and its first Run applies those choices before sending the message. */
import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ConfigurationChange, NegotiatedInput } from '@aork/contracts/input';
import { ChipMenu, SlidersIcon, TaijiIcon } from './kit/index.js';
import type { ChipMenuItem, ChipMenuSection } from './kit/index.js';
import { ReasoningSlider } from './reasoning-slider.js';
import { permissionModeOption, permissionName, primaryModel, reasoningOption, selectedValue } from './model-options.js';
import type { ConfigOption as Option, SelectOption } from './model-options.js';
import css from './chips.module.css';

export interface CurrentConfiguration { options: Record<string, string> }
interface ConfigurationProps {
  negotiated: NegotiatedInput;
  current: CurrentConfiguration;
  pending?: boolean;
  disabled?: boolean;
  onChange(change: ConfigurationChange): void;
}

const optionName = (option: SelectOption, value: string) => option.options.find(choice => choice.value === value)?.name ?? value;
const label = (text: string) => <span className={css.label} title={text}>{text}</span>;

function selectSections(option: SelectOption, choose: (value: string) => void, search = '', defaultHeading = '', itemState?: Pick<ChipMenuItem, 'disabled' | 'keepOpen'>): ChipMenuSection[] {
  const needle = search.trim().toLocaleLowerCase();
  const groups = new Map<string, ChipMenuItem[]>();
  for (const choice of option.options) {
    if (needle && ![choice.name, choice.value, choice.group].some(value => value?.toLocaleLowerCase().includes(needle))) continue;
    const heading = choice.group ?? defaultHeading;
    const items = groups.get(heading) ?? [];
    items.push({ ...itemState, id: choice.value, label: choice.name, onSelect: () => choose(choice.value) });
    groups.set(heading, items);
  }
  return [...groups].map(([heading, items]) => ({ heading: heading || undefined, items }));
}

interface PermissionProps extends Pick<ConfigurationProps, 'disabled' | 'pending'> {
  negotiated: NegotiatedInput | undefined;
  requestedMode?: string | undefined;
  onChange(modeId: string): void;
  onUseDefault?(): void;
}

export function PermissionChip({ negotiated, requestedMode, pending = false, disabled = false, onChange, onUseDefault }: PermissionProps) {
  const [open, setOpen] = useState(false);
  const option = negotiated && permissionModeOption(negotiated);
  const modes = negotiated?.modes?.availableModes ?? [];
  // A different Session's current mode is a catalog entry, never a grant for this draft.
  const actual = option?.currentValue ?? negotiated?.modes?.currentModeId;
  if (!actual && !requestedMode) return null;
  const value = requestedMode ?? (onUseDefault ? '' : actual);
  const text = value ? permissionName(negotiated, value) : 'Agent 默认';
  const sections = option ? selectSections(option, onChange)
    : [{ items: modes.map(mode => ({ id: mode.id, label: mode.name, onSelect: () => onChange(mode.id) })) }];
  return <ChipMenu label="运行模式" side="top" className={css.optionChip} icon={<SlidersIcon size={14} />}
    open={open} onOpenChange={setOpen} disabled={disabled || pending} aria-busy={pending}
    selectedId={value} sections={sections} trigger={label(text)} triggerAttributes={{ 'aria-description': text }}
    footer={onUseDefault ? [{ id: '', label: 'Agent 默认', onSelect: onUseDefault }] : undefined} />;
}

export function ConfigChips({ negotiated, current, pending = false, disabled = false, reasoningUnconfirmed = false, onChange }: ConfigurationProps & { reasoningUnconfirmed?: boolean }) {
  const [open, setOpen] = useState<'model' | 'setting' | 'more'>();
  const [drilled, setDrilled] = useState<string>();
  const [modelSearch, setModelSearch] = useState('');
  const moreTriggerId = useId();
  const focusMorePage = useRef(false);
  useLayoutEffect(() => {
    if (!focusMorePage.current) return;
    focusMorePage.current = false;
    const menuId = document.getElementById(moreTriggerId)?.getAttribute('aria-controls');
    if (menuId) document.getElementById(menuId)?.querySelector<HTMLButtonElement>('[role^="menuitem"]')?.focus();
  }, [drilled, moreTriggerId]);
  const locked = disabled || pending;
  const model = primaryModel(negotiated);
  const thought = reasoningOption(negotiated);
  const permissions = permissionModeOption(negotiated);
  const other = negotiated.configOptions.filter(option => option.id !== model?.id && option.id !== thought?.id && option.id !== permissions?.id);
  const setting = thought ? undefined : other.find(option => option.type === 'select') ?? other[0];
  const rest = other.filter(option => option !== setting);
  const drilledOption = rest.find((option): option is SelectOption => option.id === drilled && option.type === 'select');
  const valueOf = (option: SelectOption) => selectedValue(option, current.options[option.id]);
  const boolValue = (option: Extract<Option, { type: 'boolean' }>) => current.options[option.id] === undefined
    ? option.currentValue : current.options[option.id] === 'true';
  const choose = (option: Option, value: string | boolean) => onChange({ kind: 'option', configId: option.id, value });
  const onOpenChange = (key: NonNullable<typeof open>, value: boolean) => {
    setOpen(value ? key : undefined);
    if (!value && key === 'model') setModelSearch('');
    if (!value && key === 'more') setDrilled(undefined);
  };
  const morePage = (next: string | undefined) => {
    focusMorePage.current = document.activeElement?.matches('[role^="menuitem"]') ?? false;
    setDrilled(next);
  };
  const overflow = rest.map((option): ChipMenuItem => option.type === 'select'
    ? { id: option.id, label: option.name, description: optionName(option, valueOf(option)), keepOpen: true, onSelect: () => morePage(option.id) }
    : { id: option.id, label: option.name, description: boolValue(option) ? '已开启' : '已关闭', onSelect: () => choose(option, !boolValue(option)) });
  const modelValue = model && valueOf(model);
  const thoughtValue = thought && valueOf(thought);
  const settingValue = setting?.type === 'select' ? valueOf(setting) : undefined;
  const modelName = model && modelValue !== undefined ? optionName(model, modelValue) : '';
  const thoughtName = thought && thoughtValue !== undefined ? optionName(thought, thoughtValue) : '';
  const modelText = [modelName, thoughtName].filter(Boolean).join(' · ');
  const modelLabel = model?.name ?? thought?.name;
  const settingName = setting?.type === 'select' && settingValue !== undefined ? optionName(setting, settingValue) : '';

  return <>
    {rest.length > 0 && <ChipMenu label="更多运行选项" side="top" align="end" className={css.optionChip}
      open={open === 'more'} onOpenChange={value => onOpenChange('more', value)} disabled={locked} aria-busy={pending}
      selectedId={drilledOption && valueOf(drilledOption)}
      sections={drilledOption ? selectSections(drilledOption, value => choose(drilledOption, value)) : [{ items: overflow }]}
      footer={drilledOption ? [{ id: 'back', label: '‹ 返回', keepOpen: true, onSelect: () => morePage(undefined) }] : undefined}
      trigger={label('选项')} triggerAttributes={{ id: moreTriggerId }} />}
    {modelLabel && <ChipMenu label={modelLabel} side="top" align="end" className={css.optionChip} listClassName={css.modelPopup} icon={model ? undefined : <TaijiIcon size={14} />}
      open={open === 'model'} onOpenChange={value => onOpenChange('model', value)}
      disabled={locked && open !== 'model'} aria-busy={pending}
      selectedId={modelValue}
      sections={model ? selectSections(model, value => { if (value !== modelValue) choose(model, value); }, modelSearch, model.name,
        { disabled: locked, keepOpen: true }) : []}
      search={model ? { value: modelSearch, onChange: setModelSearch, placeholder: '搜索模型', label: '搜索模型' } : undefined}
      emptyText={model ? '没有匹配的模型' : undefined}
      afterRows={thought && thoughtValue !== undefined ? <ReasoningSlider key={JSON.stringify([modelValue, thought.id])} name={thought.name} choices={thought.options}
        value={thoughtValue} disabled={locked} onChange={value => choose(thought, value)} />
        : reasoningUnconfirmed ? <p className={css.reasoningStatus} role="status">启动 Agent 后读取思考等级</p> : undefined}
      trigger={<span className={css.label} title={modelText}>{modelName || thoughtName}{modelName && thoughtName && <span className={css.thoughtValue}>{thoughtName}</span>}</span>}
      triggerAttributes={{ 'aria-description': modelText, 'aria-disabled': String(locked) }} />}
    {setting?.type === 'select' && settingValue !== undefined && <ChipMenu label={setting.name} side="top" align="end" className={css.optionChip}
      open={open === 'setting'} onOpenChange={value => onOpenChange('setting', value)} disabled={locked} aria-busy={pending}
      selectedId={settingValue} sections={selectSections(setting, value => choose(setting, value))} trigger={label(settingName)} triggerAttributes={{ 'aria-description': settingName }} />}
    {setting?.type === 'boolean' && <button type="button" className={css.toggle} aria-pressed={boolValue(setting)} aria-label={setting.name}
      title={setting.name} disabled={locked} onClick={() => choose(setting, !boolValue(setting))}>{label(setting.name)}</button>}
  </>;
}
