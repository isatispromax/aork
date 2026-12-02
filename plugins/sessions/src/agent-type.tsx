/** The Agent type chip of the composer toolbar: which Agent a Session runs. It replaces
 * deepseek-harness's AgentPresetSeat (ui-agent-preset, MIT) — the same chip-and-menu form, one
 * row per Agent type with the line that says whether it can run now. A type with several saved
 * Profiles drills into them; a type whose adapter is missing installs it from its row, and a
 * Profile that has not signed in shows the command to do it with. */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { AgentsOverview } from '@aork/contracts/agent';
import { withWorkbenchSelection } from '@aork/contracts/workspace';
import { BotIcon, RefreshIcon, ChipMenu } from './kit/index.js';
import type { ChipMenuItem, ChipMenuSection } from './kit/index.js';
import { useAgents } from './data.js';
import type { AgentChoice } from './first-send.js';
import { agentTypeEntries, chosenEntry, installAdapter, providerStatus } from './agent-types.js';
import type { AgentProfileEntry } from './agent-types.js';
import chip from './chips.module.css';

export function AgentTypeChip({ runtime, choice, onChange, disabled, side = 'top', forceOpen = false, onForceConsumed }: { runtime: UiRuntime; choice: AgentChoice | undefined; onChange(choice: AgentChoice): void; disabled?: boolean; side?: 'top' | 'bottom' | undefined; /** Opens the menu from outside (nothing is chosen and the reader tried to send). */ forceOpen?: boolean; onForceConsumed?(): void }) {
  const { overview: polled, error } = useAgents(runtime);
  // An install's own read lands between polls: it stands in until a poll reports the same detection.
  const [installed, setInstalled] = useState<{ providerId: string; overview: AgentsOverview }>();
  const overview = useMemo(() => !installed ? polled : !polled ? installed.overview : {
    ...polled,
    providers: polled.providers.map(provider => installed.overview.providers.find(item => item.id === provider.id) ?? provider),
    profiles: installed.overview.profiles,
  }, [polled, installed]);
  // The install's snapshot retires once the polled overview has caught up with it.
  useEffect(() => {
    if (!installed || !polled) return;
    const fresh = installed.overview.providers.find(item => item.id === installed.providerId);
    const current = polled.providers.find(item => item.id === installed.providerId);
    if (fresh && current && JSON.stringify(fresh.detection) === JSON.stringify(current.detection)) setInstalled(undefined);
  }, [polled, installed]);
  const [open, setOpen] = useState(false);
  const [drilled, setDrilled] = useState<string>();
  const [installing, setInstalling] = useState<string>();
  const [installError, setInstallError] = useState<{ providerId: string; message: string }>();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { if (forceOpen) { setOpen(true); onForceConsumed?.(); } }, [forceOpen, onForceConsumed]);
  const entries = agentTypeEntries(overview);
  const chosen = chosenEntry(entries, choice);
  const providers = overview?.providers ?? [];
  async function installType(providerId: string) {
    if (installing) return;
    const provider = providers.find(item => item.id === providerId);
    setInstalling(providerId); setInstallError(undefined);
    try {
      const fresh = await installAdapter(runtime, providerId);
      if (mounted.current && fresh) setInstalled({ providerId, overview: fresh });
    }
    catch (failure) { if (mounted.current) setInstallError({ providerId, message: failure instanceof Error ? failure.message : `${provider?.label ?? '适配器'}安装失败，请重试` }); }
    finally { if (mounted.current) setInstalling(undefined); }
  }
  const profileRow = (item: AgentProfileEntry, providerId: string): ChipMenuItem => ({
    id: item.id, label: item.label, icon: <BotIcon size={14} />,
    description: item.description,
    disabled: !item.usable,
    ...(item.signIn ? { disabledReason: item.signIn } : {}),
    onSelect() { onChange({ providerId, profileId: item.profileId }); },
  });
  // The manage row walks the public selection contract: the Agent settings section is the
  // qualified extension ID `agent-profiles:agents` (aork.settings.sections@1), never the label.
  const agentSettings = runtime.listExtensions('aork.settings.sections@1').find(extension => extension.id === 'agent-profiles:agents');
  const drilledEntry = drilled ? entries.find(entry => entry.id === drilled) : undefined;
  const sections: ChipMenuSection[] = drilledEntry
    ? [{ heading: drilledEntry.label, items: (drilledEntry.children ?? []).map(item => profileRow(item, drilledEntry.providerId)) }]
    : providers.map(provider => {
      const entry = entries.find(item => item.providerId === provider.id);
      if (!entry) return { items: [] };
      const busy = installing === provider.id;
      const failed = installError?.providerId === provider.id ? installError.message : '';
      const install = entry.installable;
      const drill = !install && Boolean(entry.children?.length);
      const trailing: ReactNode = install ? <span className={chip.rowAction}>{busy ? <><RefreshIcon size={12} className={chip.spinning} />安装中…</> : '安装'}</span> : undefined;
      const row: ChipMenuItem = {
        id: entry.id, label: entry.label, icon: <BotIcon size={14} />, trailing,
        description: busy ? '正在下载适配器，首次安装可能需要一两分钟' : failed || entry.description,
        disabled: !entry.usable && !install && !drill,
        ...(entry.signIn ? { disabledReason: entry.signIn } : {}),
        keepOpen: install || drill,
        onSelect() {
          if (install) { void installType(provider.id); return; }
          if (drill) { setDrilled(entry.id); return; }
          onChange(entry.profileId !== undefined ? { providerId: provider.id, profileId: entry.profileId } : { providerId: provider.id });
        },
      };
      return { items: [row] };
    });
  // The check lands on the row the choice names: the type's own row, or the Profile row while drilled in.
  const selectedId = !chosen ? undefined
    : drilledEntry ? (choice?.profileId !== undefined && drilledEntry.children?.some(item => item.profileId === choice.profileId) ? `profile:${choice.profileId}` : undefined)
      : choice?.profileId === undefined || chosen.profileId === choice.profileId ? chosen.id : undefined;
  const label = chosen?.label ?? '选择 Agent';
  return <ChipMenu
    label="选择 Agent 类型" side={side} align="end"
    open={open} onOpenChange={value => { setOpen(value); setInstallError(undefined); if (!value) setDrilled(undefined); }}
    disabled={disabled || !overview}
    icon={<BotIcon size={16} />}
    trigger={<span className={chip.label} title={chosen ? `${chosen.label} · ${chosen.description}` : undefined}>{overview ? label : 'Agent…'}</span>}
    selectedId={selectedId}
    sections={sections}
    footer={[
      ...(drilledEntry ? [{ id: 'back', label: '‹ 返回', onSelect: () => setDrilled(undefined) }] : []),
      ...(agentSettings ? [{ id: 'manage', label: '管理 Agent 与登录…', onSelect() { location.hash = withWorkbenchSelection(location.hash, { settings: agentSettings.id }); } }] : []),
    ]}
    emptyText={error ? 'Agent 列表读取失败' : '正在读取 Agent…'}
    triggerAttributes={{ 'data-agent-type': choice?.providerId ?? '' }}
  />;
}

export function AgentTypeLabel({ runtime, providerId }: { runtime: UiRuntime; providerId: string | undefined }) {
  const { overview } = useAgents(runtime);
  const provider = overview?.providers.find(item => item.id === providerId);
  if (!provider) return null;
  return <span className={chip.typeLabel} title={`${provider.label} · ${providerStatus(provider)}`}><BotIcon size={14} />{provider.label}</span>;
}
