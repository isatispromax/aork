/** The Workspace chip above the composer of a new Session, in the shape of deepseek-harness's
 * WorkspaceChip and WorkspacePicker (ui-conversation EmptyHero and ui-workspace, MIT): folder,
 * name and a chevron; the menu lists the Workspaces under a search box once there are two, with
 * 添加工作区… pinned below a rule. It is the same picker the old creation form had, as a chip. */
import { useEffect, useRef, useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { CommandReceipt } from '@aork/sdk/durable';
import { WORKSPACE_DIRECTORY_PICKER } from '@aork/contracts/workspace';
import type { Workspace } from '@aork/contracts/workspace';
import { ChipMenu } from './kit/index.js';
import { FolderCloseIcon, FolderOpenIcon, PlusIcon } from './kit/index.js';
import { distinguishingPathSuffixes } from './path-suffix.js';
import css from './chips.module.css';

/** Name prefix first, then name substring, then directory substring; anything else is no match. */
function searchRank(workspace: { name: string; directory: string }, needle: string): number {
  const name = workspace.name.toLocaleLowerCase();
  const directory = workspace.directory.toLocaleLowerCase();
  if (name.startsWith(needle)) return 0;
  if (name.includes(needle)) return 1;
  if (directory.includes(needle)) return 2;
  return -1;
}

export function WorkspaceChip({ runtime, workspaces, value, onChange, disabled, forceOpen = false, onForceConsumed }: {
  runtime: UiRuntime;
  /** The Workspaces a new Session may start in. */
  workspaces: readonly Workspace[];
  value: string;
  onChange(id: string): void;
  disabled?: boolean;
  /** Opens the menu from outside (the card acted as the picker trigger). */
  forceOpen?: boolean;
  onForceConsumed?(): void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');
  // One command identity per attempted directory: retrying it replays the receipt instead of a second write.
  const addAttempt = useRef<{ directory: string; commandId: string } | undefined>(undefined);
  useEffect(() => { if (forceOpen) { setOpen(true); onForceConsumed?.(); } }, [forceOpen, onForceConsumed]);
  const selected = workspaces.find(item => item.id === value);
  const needle = query.trim().toLocaleLowerCase();
  const suffixes = distinguishingPathSuffixes(workspaces.map(item => ({ id: item.id, name: item.name, directory: item.directory })));
  const candidates = workspaces
    .map(workspace => ({ workspace, rank: needle ? searchRank(workspace, needle) : 0 }))
    .filter(item => item.rank >= 0)
    .sort((left, right) => left.rank - right.rank || left.workspace.name.localeCompare(right.workspace.name));
  const canAdd = runtime.bootstrap.ui.providers[WORKSPACE_DIRECTORY_PICKER] !== undefined;
  const close = (next: boolean) => { setOpen(next); if (!next) setQuery(''); };
  async function addWorkspace(directory: string) {
    if (addAttempt.current?.directory !== directory) addAttempt.current = { directory, commandId: crypto.randomUUID() };
    const receipt = await runtime.command<CommandReceipt<Workspace>>('workspace.create', { workspace: { directory } }, addAttempt.current.commandId, { version: 1 });
    setAdding(false);
    onChange(receipt.result.id);
    close(false);
  }
  return <>
    <ChipMenu label="选择工作区" side="top" align="start" open={open} onOpenChange={close} disabled={disabled}
      icon={selected ? <FolderOpenIcon size={16} /> : <FolderCloseIcon size={16} />}
      trigger={<span className={css.label}>{selected?.name ?? '选择工作区'}</span>}
      selectedId={value}
      sections={[{ items: candidates.map(({ workspace }) => ({ id: workspace.id, icon: <FolderCloseIcon size={14} />, label: <span className={css.label}>{workspace.name}</span>, description: suffixes.get(workspace.id), onSelect: () => { onChange(workspace.id); close(false); } })) }]}
      search={workspaces.length >= 2 ? { value: query, onChange: setQuery, placeholder: '搜索工作区', label: '搜索工作区' } : undefined}
      emptyText={workspaces.length ? '没有匹配的工作区。' : '还没有工作区。'}
      footer={canAdd ? [{ id: 'add', icon: <PlusIcon size={14} />, label: '添加工作区…', onSelect: () => setAdding(true) }] : undefined}
    />
    {/* The picker is the Workspace plugin's; a refused registration stays in it, in place. */}
    {adding && runtime.renderView(WORKSPACE_DIRECTORY_PICKER, {
      onConfirm: async (directory: string) => { try { await addWorkspace(directory); } catch (failure) { setError(failure instanceof Error ? failure.message : '工作区登记失败'); throw failure; } },
      onCancel: () => setAdding(false),
    })}
    {error && <p role="alert" className={css.label}>{error}</p>}
  </>;
}
