import { useId, useRef, useState } from 'react';
import type { UiRuntime, ViewProps } from '@aork/sdk/client';
import { command, newChat, openBot, useBots, useSessionId } from './data.js';
import { RemoteSettings } from './remote-settings.js';
import { GroupDialog } from './group.js';
import { WorkerCleanupSwitch } from './worker-cleanup.js';
import { SideChatButton } from './setup-side-chat.js';
import { Batch, RailOptions, railEntries, useBotActivity } from './setup-sidebar.js';
import { defaultPreferences } from './bot-preferences.js';
import { Icon, useAction } from './panel-parts.js';
import { BotAvatar } from './setup-avatar.js';
import { BotForm } from './setup-form.js';
import type { Bot, BotsOverview } from './types.js';
import css from './setup.module.css';

export { BotForm };

type Dialog =
  | { kind: 'new' | 'templates' | 'import' }
  | { kind: 'edit'; bot: Bot }
  | { kind: 'group'; groupId?: string };

function NewMenu({ canGroup, show }: { canGroup: boolean; show(dialog: Dialog): void }) {
  const id = useId();
  const popover = useRef<HTMLDivElement>(null);
  function choose(kind: 'new' | 'templates' | 'import' | 'group') {
    popover.current?.hidePopover();
    show({ kind });
  }
  return <>
    <button className={css.icon} type="button" aria-label="新建 Bot 或群组" title="新建 Bot 或群组" popoverTarget={id}
      onClick={event => {
        const node = popover.current;
        if (!node) return;
        const rect = event.currentTarget.getBoundingClientRect();
        node.style.left = `${Math.max(8, rect.right - 178)}px`;
        const height = matchMedia('(any-pointer: coarse)').matches ? 178 : 150;
        node.style.top = `${rect.bottom + height < innerHeight ? rect.bottom + 4 : Math.max(8, rect.top - height)}px`;
      }}><Icon name="plus" /></button>
    <div className={css.menu} id={id} ref={popover} popover="auto">
      <button type="button" onClick={() => choose('new')}><Icon name="plus" />新建 Bot</button>
      <button type="button" onClick={() => choose('templates')}><Icon name="memory" />浏览模板</button>
      <button type="button" onClick={() => choose('import')}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 14v6h16v-6"/></svg>从其他应用导入</button>
      <button type="button" disabled={!canGroup} title={canGroup ? undefined : '至少需要两个 Bot'} onClick={() => choose('group')}><Icon name="chat" />新建群组</button>
    </div>
  </>;
}

function moveBot(runtime: UiRuntime, bots: Bot[], from: number, to: number) {
  if (from === to || !bots[from] || !bots[to]) return Promise.resolve();
  const ids = bots.map(item => item.id);
  ids.splice(to, 0, ...ids.splice(from, 1));
  return command(runtime, 'bots.reorder', { ids });
}

const dragType = 'application/x-aork-bot';
function BotRow({ runtime, bot, data, sessionId, needle, edit, status, manual }: {
  status: { running: boolean; unread: boolean; waiting: number }; manual: boolean;
  runtime: UiRuntime; bot: Bot; data: BotsOverview; sessionId: string | null; needle: string; edit(): void;
}) {
  const action = useAction();
  const [unfolded, setUnfolded] = useState<boolean>();
  const chats = data.chats.filter(chat => chat.botId === bot.id);
  const threads = chats.filter(chat => chat.sessionId !== bot.homeSessionId && chat.name.toLowerCase().includes(needle));
  const hasHome = chats.some(chat => chat.sessionId === bot.homeSessionId);
  const selectedThread = threads.some(chat => chat.sessionId === sessionId);
  const expanded = needle ? threads.length > 0 : unfolded ?? selectedThread;
  const { running, waiting: count, unread } = status;
  const addChat = () => void action.run(() => newChat(runtime, bot));

  return <>
    <div className={css.row} data-selected={sessionId === bot.homeSessionId || (selectedThread && !expanded)}
      draggable={manual && !needle && data.bots.length > 1}
      onDragStart={event => {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData(dragType, bot.id);
      }}
      onDragOver={event => {
        if (!manual || needle || !event.dataTransfer.types.includes(dragType)) return;
        event.preventDefault();
        event.currentTarget.dataset.drop = 'true';
      }}
      onDragLeave={event => { delete event.currentTarget.dataset.drop; }}
      onDrop={event => {
        delete event.currentTarget.dataset.drop;
        if (!manual || needle || !event.dataTransfer.types.includes(dragType)) return;
        event.preventDefault();
        const id = event.dataTransfer.getData(dragType);
        void action.run(() => moveBot(runtime, data.bots, data.bots.findIndex(item => item.id === id), data.bots.indexOf(bot)));
      }}>
      <button type="button" className={css.fold} aria-expanded={expanded} disabled={!threads.length}
        aria-label={`${expanded ? '折叠' : '展开'} ${bot.name} 的会话`} onClick={() => setUnfolded(!expanded)}><Icon name="chevron" size={13} /></button>
      <button type="button" className={css.name} aria-current={sessionId === bot.homeSessionId || undefined}
        aria-label={bot.name} title={bot.purpose || bot.name} disabled={action.busy || (!hasHome && bot.paused)}
        onClick={() => hasHome ? openBot(bot) : addChat()}>
        <BotAvatar avatar={bot.avatar} look={bot} /><span className={css.ellipsis}>{bot.name}</span>
        {unread && <span className={css.unread} title="有未读回复" />}
        {count > 0 && <span className={css.count} title={`${count} 项需要你处理`}>{count}</span>}
        {bot.paused ? <small>已暂停</small> : running ? <span className={css.busy} title="进行中" /> : null}
      </button>
      <SideChatButton runtime={runtime} bot={bot} label={`为 ${bot.name} 新建会话`} disabled={action.busy} />
      <button type="button" className={css.icon} aria-label={`编辑 ${bot.name}`} title="编辑 Bot" onClick={edit}><Icon name="edit" size={14} /></button>
    </div>
    {action.error && <div role="alert" className={css.error}>{action.error}</div>}
    {expanded && threads.map(chat => <button key={chat.sessionId} type="button" className={css.thread}
      title={chat.name} onClick={() => openBot(bot, chat)} aria-current={sessionId === chat.sessionId || undefined}>
      <Icon name={chat.kind === 'automation' ? 'clock' : 'chat'} size={13} />
      <span className={css.ellipsis}>{chat.name}</span>
    </button>)}
  </>;
}

export function BotsRail({ runtime }: ViewProps) {
  const { data, error } = useBots(runtime);
  if (!data) return error ? <div role="alert" className={css.error}>{error}</div> : null;
  if (!data.enabled) return null;
  return <EnabledRail runtime={runtime} data={data} error={error} />;
}

function EnabledRail({ runtime, data, error }: { runtime: UiRuntime; data: BotsOverview; error: string }) {
  const sessionId = useSessionId();
  const activity = useBotActivity(runtime);
  const [picked, select] = useState<string[]>();
  const preferences = data.preferences ?? defaultPreferences;
  const [dialog, show] = useState<Dialog>();
  const [open, setOpen] = useState(true);
  const [search, setSearch] = useState<string>();
  const action = useAction();
  const close = () => show(undefined);
  const needle = search?.trim().toLowerCase() ?? '';
  const { bots, stats, chats } = railEntries(data, activity, sessionId, needle);
  const shown = { ...data, chats };
  const groups = data.groups.filter(group => group.name.toLowerCase().includes(needle));

  return <section className={css.rail} aria-label="Bots">
    <div className={css.head}>
      <button type="button" className={css.sectionButton} aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="chevron" size={13} />Bots
      </button>
      {data.bots.length > 0 && <button type="button" className={css.icon} aria-label="搜索 Bot" title="搜索 Bot" aria-pressed={search !== undefined}
        onClick={() => { setOpen(true); setSearch(search === undefined ? '' : undefined); }}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><circle cx="10" cy="10" r="6.8"/><path d="m15 15 6 6" /></svg>
      </button>}
      {data.bots.length > 0 && <RailOptions runtime={runtime} value={preferences} manage={() => { setOpen(true); select([]); }} />}
      <NewMenu canGroup={data.bots.length > 0 && data.bots.length + (data.remotes?.length ?? 0) >= 2} show={next => { setOpen(true); setSearch(undefined); show(next); }} />
    </div>
    {open && <div className={css.list}>
      {data.bots.length > 0 && search !== undefined && <input autoFocus type="search" aria-label="搜索 Bot 和群组" placeholder="搜索 Bot、会话和群组" value={search}
        onChange={event => setSearch(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); setSearch(undefined); } }} />}
      {!data.bots.length && <div className={css.welcome}>
        <div><span className={css.faces}>{['A1', 'E1', 'M1'].map(id => <BotAvatar key={id} avatar={id} size={21} />)}</span>你的 AI 队友</div>
        <div>
          <button type="button" className={css.primary} onClick={() => show({ kind: 'new' })}><Icon name="plus" size={14} />新建 Bot</button>
          <button type="button" className={css.ghost} disabled={action.busy} title="可在设置中重新启用" onClick={() => void action.run(() => command(runtime, 'bots.setEnabled', { enabled: false }))}>跳过</button>
        </div>
      </div>}
      {picked && <Batch runtime={runtime} bots={bots} data={data} activity={activity} picked={picked} select={select} close={() => select(undefined)} />}
      {!picked && groups.map((group, index) => <div className={css.row} key={group.id}>
        <button type="button" className={css.name} onClick={() => show({ kind: 'group', groupId: group.id })}>
          <span className={css.faces}>{group.memberIds.slice(0, 3).map(id => <BotAvatar key={id} look={data.bots.find(item => item.id === id)} avatar={data.bots.find(item => item.id === id)?.avatar ?? data.remotes?.find(item => item.id === id)?.avatar ?? ''} size={18} />)}</span>
          <span className={css.ellipsis}>{group.name}</span>
          <small>{group.memberIds.length} 人</small>
        </button>
        {!needle && groups.length > 1 && <div className={css.order}>
          <button type="button" className={css.icon} title="上移群组" aria-label={`上移群组 ${group.name}`} disabled={index === 0 || action.busy}
            onClick={() => void action.run(() => command(runtime, 'bots.reorderGroup', { id: group.id, index: index - 1 }))}><Icon name="chevron" size={14} /></button>
          <button type="button" className={css.icon} title="下移群组" aria-label={`下移群组 ${group.name}`} disabled={index === groups.length - 1 || action.busy}
            onClick={() => void action.run(() => command(runtime, 'bots.reorderGroup', { id: group.id, index: index + 1 }))}><Icon name="chevron" size={14} /></button>
        </div>}
      </div>)}
      {bots.map(bot => picked
        ? <label key={bot.id} className={css.batchRow}>
          <input type="checkbox" aria-label={'选择 ' + bot.name} checked={picked.includes(bot.id)}
            onChange={event => select(event.target.checked ? [...picked, bot.id] : picked.filter(id => id !== bot.id))} />
          <BotAvatar avatar={bot.avatar} look={bot} />
          <span className={css.ellipsis}>{bot.name}</span>{bot.paused && <small>已暂停</small>}
        </label>
        : <BotRow key={bot.id} runtime={runtime} bot={bot} data={shown} status={stats.get(bot.id)!}
          manual={preferences.sortBy === 'manual'} needle={needle} sessionId={sessionId} edit={() => show({ kind: 'edit', bot })} />)}
      {!needle && !bots.length && data.bots.length > 0 && <button type="button" className={css.ghost}
        onClick={() => void action.run(() => command(runtime, 'bots.setPreferences', { hideSleepingBots: false, hidePausedBots: false }))}>
        已隐藏全部 Bot · 取消筛选
      </button>}
      {needle && !groups.length && !bots.length && <p className={css.hint}>没有匹配的 Bot 或群组</p>}
    </div>}
    {(error || action.error) && <div className={css.error} role="alert">{error || action.error}</div>}
    {dialog && (dialog.kind === 'group'
      ? <GroupDialog runtime={runtime} groupId={dialog.groupId} close={close} />
      : <BotForm runtime={runtime} bot={dialog.kind === 'edit' ? dialog.bot : undefined} browse={dialog.kind === 'templates'} importing={dialog.kind === 'import'} close={close} />)}
  </section>;
}

export function BotsSettings({ runtime }: ViewProps) {
  const { data, error } = useBots(runtime);
  const action = useAction();
  const [editing, setEditing] = useState<Bot>();
  if (!data) return <p>{error || '正在读取 Bot 设置…'}</p>;
  const preferences = data.preferences ?? defaultPreferences;
  const managedBots = data.bots.filter(bot => bot.homeDirectory);
  return <div className={css.settings}>
    <div className={css.card}>
      <div>
        <span><strong>{runtime.renderIcon?.('bots')}启用 Bots</strong><small>关闭后隐藏侧栏中的 Bots，暂停接收新消息和触发自动化。已有配置、记忆和会话会保留。</small></span>
        <button type="button" role="switch" aria-label="启用 Bots" aria-checked={data.enabled} className={css.toggle} disabled={action.busy}
          onClick={() => void action.run(() => command(runtime, 'bots.setEnabled', { enabled: !data.enabled }))} />
      </div>
      {data.enabled && <>
      <div>
        <span><strong>切换 Bot 的 Agent 前确认</strong><small>切换会影响主会话、新会话和使用默认配置的自动化。</small></span>
        <button type="button" role="switch" aria-label="切换 Bot 的 Agent 前确认" aria-checked={preferences.confirmAgentSwitch}
          className={css.toggle} disabled={action.busy} onClick={() => void action.run(() =>
            command(runtime, 'bots.setPreferences', { confirmAgentSwitch: !preferences.confirmAgentSwitch }))} />
      </div>
      <div>
        <span><strong>Bot 忙碌时排队发送</strong><small>开启后，追问会等当前任务结束再发送。关闭后，支持即时引导的 Agent 可在工作中收到追问。</small></span>
        <button type="button" role="switch" aria-label="Bot 忙碌时排队发送" aria-checked={!!data.queueFollowUps} className={css.toggle} disabled={action.busy}
          onClick={() => void action.run(() => command(runtime, 'bots.setQueueFollowUps', { enabled: !data.queueFollowUps }))} />
      </div>
      </>}
    </div>
    {(error || action.error) && <div className={css.error} role="alert">{error || action.error}</div>}
    {data.enabled && managedBots.length > 0 && <>
      <h3 className={css.sectionHeading}>自动清理</h3>
      <div className={css.card}>
        {managedBots.map(bot => <div key={bot.id}>
          <span><strong>{bot.name}</strong><small>清理已完成的独立工作区。可在 Bot 主页查看预览和记录。</small></span>
          <WorkerCleanupSwitch runtime={runtime} bot={bot} />
        </div>)}
      </div>
    </>}
    {data.enabled && data.bots.length > 0 && <h3 className={css.sectionHeading}>本工作台 · {location.host}</h3>}
    {data.enabled && data.bots.length > 0 && <div className={css.card}>
      {data.bots.map((bot, index) => <div key={bot.id} className={css.order}>
        <BotAvatar avatar={bot.avatar} look={bot} size={32} />
        <span><strong>{bot.name}</strong><small>{bot.providerId} · {bot.paused ? '已暂停' : '已启用'}</small></span>
        {data.bots.length > 1 && preferences.sortBy === 'manual' && <>
          <button type="button" title="上移" aria-label={`上移 ${bot.name}`} disabled={index === 0 || action.busy}
            onClick={() => void action.run(() => moveBot(runtime, data.bots, index, index - 1))}><Icon name="chevron" /></button>
          <button type="button" title="下移" aria-label={`下移 ${bot.name}`} disabled={index === data.bots.length - 1 || action.busy}
            onClick={() => void action.run(() => moveBot(runtime, data.bots, index, index + 1))}><Icon name="chevron" /></button>
        </>}
        <button type="button" aria-label={`编辑 ${bot.name}`} onClick={() => setEditing(bot)}>编辑</button>
      </div>)}
    </div>}
    {data.enabled && <RemoteSettings runtime={runtime} members={data.remotes ?? []} />}
    {editing && <BotForm runtime={runtime} bot={editing} close={() => setEditing(undefined)} />}
  </div>;
}
