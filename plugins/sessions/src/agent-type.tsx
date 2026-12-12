import { useEffect, useMemo, useRef, useState } from 'react';
import { AGENT_SETTINGS_SECTIONS, type UiRuntime } from '@aork/sdk/client';
import { withWorkbenchSelection } from '@aork/contracts/workspace';
import { BotIcon, ChipMenu } from './kit/index.js';
import type { ChipMenuItem, ChipMenuSection } from './kit/index.js';
import { useAgents } from './data.js';
import type { AgentChoice } from './first-send.js';
import { agentTypeEntries, chosenEntry } from './agent-types.js';
import type { AgentProfileEntry, AgentTypeEntry } from './agent-types.js';
import chip from './chips.module.css';

export const AGENT_OPTIONS_MENU_LABEL = '管理 Agent 选项…';

export function useSessionAgents(runtime: UiRuntime) {
  const { overview, error } = useAgents(runtime);
  const followsProxyConnection = runtime.listExtensions('aork.settings.sections@1').some(extension => extension.id === 'agent-proxy:agent-proxy')
    || runtime.listExtensions(AGENT_SETTINGS_SECTIONS).some(extension => extension.id === 'agent-proxy:agent-proxy');
  const entries = useMemo(() => overview && agentTypeEntries(overview, followsProxyConnection), [overview, followsProxyConnection]);
  const hasDetectedAgents = overview?.providers.some(provider => provider.detection.status === 'available');
  const emptyText = hasDetectedAgents ? '尚未启用 Agent 选项' : '未检测到可用的 Agent';
  return { overview, error, followsProxyConnection, entries, hasDetectedAgents, emptyText };
}

interface AgentTypeChipProps {
  runtime: UiRuntime;
  entries: AgentTypeEntry[] | undefined;
  error: string;
  emptyText: string;
  choice: AgentChoice | undefined;
  onChange(choice: AgentChoice): void;
  disabled?: boolean;
  forceOpen?: boolean;
  onForceConsumed?(): void;
  side?: 'top' | 'bottom';
  session?: { label: string; profileName?: string; canFork: boolean } | undefined;
}

export function AgentTypeChip({ runtime, entries, error, emptyText, choice, onChange, disabled, forceOpen = false, onForceConsumed, side = 'bottom', session }: AgentTypeChipProps) {
  const [open, setOpen] = useState(false);
  const [drilled, setDrilled] = useState<string>();
  const [switching, setSwitching] = useState(false);
  const [search, setSearch] = useState('');
  const picker = useRef<HTMLSpanElement>(null);
  const moveFocus = useRef(false);
  useEffect(() => { if (forceOpen) { setOpen(true); onForceConsumed?.(); } }, [forceOpen, onForceConsumed]);
  const menuLabel = session ? '会话 Agent' : '选择 Agent 类型';
  const chosen = chosenEntry(entries, choice);
  const selectedProfile = chosen?.children?.find(item => item.profileId === choice?.profileId);
  const needle = search.trim().toLocaleLowerCase();
  const matches = (...words: Array<string | undefined>) => !needle || words.some(word => word?.toLocaleLowerCase().includes(needle));
  const agentSettings = runtime.listExtensions('aork.settings.sections@1').find(extension => extension.id === 'agent-profiles:agents');
  const drilledEntry = drilled ? entries?.find(entry => entry.id === drilled) : undefined;
  const sections: ChipMenuSection[] = [];

  function openPage(next: string | undefined, fork = switching) {
    moveFocus.current = document.activeElement?.getAttribute('role')?.startsWith('menuitem') ?? false;
    setDrilled(next);
    setSwitching(fork);
    setSearch('');
  }
  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    const menuId = picker.current?.querySelector('button')?.getAttribute('aria-controls');
    if (!menuId) return;
    document.getElementById(menuId)?.parentElement?.querySelector<HTMLInputElement>('[role="searchbox"]')?.focus({ preventScroll: true });
  }, [drilled, switching]);

  const currentTarget = (providerId: string, profileId: string | undefined) =>
    choice?.providerId === providerId && choice.profileId === profileId;
  const profileRow = (item: AgentProfileEntry, providerId: string): ChipMenuItem => ({
    id: item.id, label: item.label, icon: <BotIcon size={14} />,
    description: item.description,
    disabled: !item.usable || (switching && currentTarget(providerId, item.profileId)),
    ...(item.signIn ? { disabledReason: item.signIn } : {}),
    onSelect() { onChange(item.profileId === undefined ? { providerId } : { providerId, profileId: item.profileId }); },
  });

  if (drilledEntry) {
    const items = (drilledEntry.children ?? []).filter(item => matches(item.label, item.description)).map(item => profileRow(item, drilledEntry.providerId));
    sections.push({ heading: drilledEntry.label, items });
  } else if (!session || switching) {
    const items = (entries ?? []).filter(entry => matches(entry.label, entry.providerId, entry.description) || entry.children?.some(item => matches(item.label, item.description))).map(entry => {
      const drill = Boolean(entry.children?.length);
      return {
        ...profileRow(entry, entry.providerId),
        disabled: !drill && (!entry.usable || Boolean(switching && currentTarget(entry.providerId, entry.profileId))),
        keepOpen: drill,
        onSelect() {
          if (drill) openPage(entry.id);
          else onChange(entry.profileId !== undefined ? { providerId: entry.providerId, profileId: entry.profileId } : { providerId: entry.providerId });
        },
      };
    });
    if (items.length) sections.push({ heading: switching ? '在最近一条已完成的回复处分叉' : 'Agent', items });
  }

  const agentLabel = session?.label ?? chosen?.label ?? (entries ? '选择 Agent' : 'Agent…');
  const profileName = session?.profileName ?? selectedProfile?.label;
  const identityLabel = [agentLabel, profileName].filter(Boolean).join(' · ');
  const selectedId = drilledEntry ? selectedProfile?.id
    : !session && chosen && currentTarget(chosen.providerId, chosen.profileId) ? chosen.id
    : undefined;
  return <span ref={picker} className={chip.agentPicker}><ChipMenu
    label={menuLabel} side={side} align="end"
    open={open} onOpenChange={value => {
      setOpen(value);
      if (!value) {
        setDrilled(undefined);
        setSwitching(false);
        setSearch('');
      }
    }}
    disabled={disabled || (!session && !entries)}
    icon={<BotIcon size={16} />}
    trigger={<span className={chip.label} title={identityLabel}>{agentLabel}</span>}
    selectedId={selectedId}
    search={session && !switching ? undefined : { value: search, onChange: setSearch, placeholder: '搜索 Agent', label: '搜索 Agent' }}
    sections={sections}
    footer={[
      ...(drilledEntry || switching ? [{ id: 'back', label: '‹ 返回', keepOpen: true, onSelect: () => openPage(undefined, Boolean(drilledEntry && switching)) }] : []),
      ...(session && !switching && session.canFork ? [{ id: 'fork-agent', label: '分叉并切换 Agent…', keepOpen: true, onSelect: () => openPage(undefined, true) }] : []),
      ...(agentSettings ? [{ id: 'manage', label: AGENT_OPTIONS_MENU_LABEL, onSelect() { location.hash = withWorkbenchSelection(location.hash, { settings: agentSettings.id }); } }] : []),
    ]}
    emptyText={needle ? '没有匹配的结果' : error ? 'Agent 列表读取失败' : switching || !session ? emptyText : agentLabel}
    triggerAttributes={{ 'data-agent-type': choice?.providerId ?? '', 'aria-description': identityLabel }}
  /></span>;
}
