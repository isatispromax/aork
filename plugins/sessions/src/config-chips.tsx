/** The mode and option chips of the composer toolbar (deepseek-harness's PermissionSelect and
 * ModelSelect, ui-permission-presets and ui-model-selection, MIT): one chip per setting, its menu
 * listing what the Agent advertised. What an Agent offers is negotiated when its Run starts, so a
 * new Session offers what the type last negotiated and the first Run applies the choice. */
import { useState } from 'react';
import type { ReactNode } from 'react';
import type { ConfigurationChange, NegotiatedInput } from '@aork/contracts/input';
import { ChipMenu } from './kit/index.js';
import type { ChipMenuItem, ChipMenuSection } from './kit/index.js';
import css from './chips.module.css';

export interface CurrentConfiguration { modeId?: string | undefined; options: Record<string, string> }
type SelectOption = Extract<NegotiatedInput['configOptions'][number], { type: 'select' }>;
type BooleanOption = Extract<NegotiatedInput['configOptions'][number], { type: 'boolean' }>;
/** Select settings shown as their own chips (the model one fixed first); the rest sit behind one further chip. */
const CHIPS_SHOWN = 2;
const optionName = (option: SelectOption | undefined, value: string) => option?.options.find(choice => choice.value === value)?.name ?? value;

export function ConfigChips({ negotiated, current, pending = false, disabled = false, onChange, side = 'top' }: {
  negotiated: NegotiatedInput;
  current: CurrentConfiguration;
  /** A change is on its way to the Agent: nothing else can be chosen until it lands. */
  pending?: boolean | undefined;
  disabled?: boolean | undefined;
  onChange(change: ConfigurationChange): void;
  side?: 'top' | 'bottom' | undefined;
}) {
  // One menu is open at a time; the "more" chip shows one option's choices once picked.
  const [open, setOpen] = useState<string>();
  const [drilled, setDrilled] = useState<string>();
  const locked = disabled || pending;
  const selects = negotiated.configOptions.filter((option): option is SelectOption => option.type === 'select');
  const booleans = negotiated.configOptions.filter((option): option is BooleanOption => option.type === 'boolean');
  // The model setting is fixed into the first chips right after the mode; the rest keep the count.
  const shown = [...selects.filter(option => option.category === 'model'), ...selects.filter(option => option.category !== 'model')].slice(0, CHIPS_SHOWN);
  const rest = selects.filter(option => !shown.includes(option));
  const valueOf = (option: SelectOption) => current.options[option.id] ?? option.currentValue;
  const choose = (configId: string, value: string | boolean) => { setOpen(undefined); onChange({ kind: 'option', configId, value }); };
  const sectionsOf = (option: SelectOption): ChipMenuSection[] => {
    const groups = new Map<string, ChipMenuItem[]>();
    for (const choice of option.options) { const group = choice.group ?? ''; groups.set(group, [...groups.get(group) ?? [], { id: choice.value, label: choice.name, onSelect: () => choose(option.id, choice.value) }]); }
    return [...groups].map(([heading, items]) => ({ heading: heading || undefined, items }));
  };
  const chip = (key: string, label: string, text: string, selectedId: string, sections: readonly ChipMenuSection[], footer?: readonly ChipMenuItem[]) => <ChipMenu key={key} label={label} side={side} align="end"
    open={open === key} onOpenChange={value => setOpen(value ? key : undefined)} disabled={locked} aria-busy={pending}
    selectedId={selectedId} sections={sections} footer={footer} trigger={<span className={css.label}>{text}</span>} />;
  const drilledOption = rest.find(option => option.id === drilled);
  const chips: ReactNode[] = [];
  if (negotiated.modes) {
    const modeId = current.modeId ?? negotiated.modes.currentModeId;
    chips.push(chip('mode', '运行模式', negotiated.modes.availableModes.find(mode => mode.id === modeId)?.name ?? modeId, modeId,
      [{ items: negotiated.modes.availableModes.map(mode => ({ id: mode.id, label: mode.name, onSelect: () => { setOpen(undefined); onChange({ kind: 'mode', modeId: mode.id }); } })) }]));
  }
  for (const option of shown) chips.push(chip(option.id, option.name, optionName(option, valueOf(option)), valueOf(option), sectionsOf(option)));
  for (const option of booleans) {
    const value = current.options[option.id] === undefined ? option.currentValue : current.options[option.id] === 'true';
    chips.push(<button key={option.id} type="button" className={css.toggle} aria-pressed={value} aria-label={option.name} title={option.name} disabled={locked} onClick={() => choose(option.id, !value)}>{option.name}</button>);
  }
  if (rest.length) chips.push(chip('more', '更多运行选项', '选项', drilled && drilledOption ? valueOf(drilledOption) : '',
    drilled && drilledOption ? sectionsOf(drilledOption) : [{ items: rest.map(option => ({ id: option.id, label: option.name, description: optionName(option, valueOf(option)), onSelect: () => setDrilled(option.id) })) }],
    drilled ? [{ id: 'back', label: '‹ 返回', onSelect: () => setDrilled(undefined) }] : undefined));
  if (!chips.length) return null;
  return <>{chips}</>;
}
