import { useId, useRef, useState } from 'react';
import type { UiRuntime, ViewProps } from '@aork/sdk/client';
import { command, newChat, openBot, useBots, useSessionId } from './data.js';
import { GroupDialog } from './group.js';
import { Icon, useAction } from './panel-parts.js';
import { BotAvatar } from './setup-avatar.js';
import { BotForm } from './setup-form.js';
import type { Bot, BotsOverview } from './types.js';
import css from './setup.module.css';

export { BotForm };

type Dialog =
  | { kind: 'new' | 'templates' }
  | { kind: 'edit'; bot: Bot }
  | { kind: 'group'; groupId?: string };

function NewMenu({ canGroup, show }: { canGroup: boolean; show(dialog: Dialog): void }) {
  const id = useId();
  const popover = useRef<HTMLDivElement>(null);
  function choose(kind: 'new' | 'templates' | 'group') {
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
        node.style.top = `${rect.bottom + 118 < innerHeight ? rect.bottom + 4 : Math.max(8, rect.top - 118)}px`;
      }}><Icon name="plus" /></button>
    <div className={css.menu} id={id} ref={popover} popover="auto">
      <button type="button" onClick={() => choose('new')}><Icon name="plus" />新建 Bot</button>
      <button type="button" onClick={() => choose('templates')}><Icon name="memory" />浏览模板</button>
      <button type="button" disabled={!canGroup} title={canGroup ? undefined : '至少需要两个 Bot'} onClick={() => choose('group')}><Icon name="chat" />新建群组</button>
    </div>
  </>;
}

function BotRow({ runtime, bot, data, sessionId, edit }: {
  runtime: UiRuntime; bot: Bot; data: BotsOverview; sessionId: string | null; edit(): void;
}) {
  const action = useAction();
  const [unfolded, setUnfolded] = useState<boolean>();
  const chats = data.chats.filter(chat => chat.botId === bot.id);
  const threads = chats.filter(chat => chat.sessionId !== bot.homeSessionId);
  const hasHome = chats.some(chat => chat.sessionId === bot.homeSessionId);
  const selectedThread = threads.some(chat => chat.sessionId === sessionId);
  const expanded = unfolded ?? selectedThread;
  const running = data.jobs.some(job => job.botId === bot.id && ['pending', 'starting', 'running'].includes(job.status));
  const addChat = () => void action.run(() => newChat(runtime, bot));

  return <>
    <div className={css.row} data-selected={sessionId === bot.homeSessionId || (selectedThread && !expanded)}>
      <button type="button" className={css.fold} aria-expanded={expanded} disabled={!threads.length}
        aria-label={`${expanded ? '折叠' : '展开'} ${bot.name} 的会话`} onClick={() => setUnfolded(!expanded)}><Icon name="chevron" size={13} /></button>
      <button type="button" className={css.name} aria-current={sessionId === bot.homeSessionId || undefined}
        aria-label={bot.name} title={bot.purpose || bot.name} disabled={action.busy || (!hasHome && bot.paused)}
        onClick={() => hasHome ? openBot(bot) : addChat()}>
        <BotAvatar avatar={bot.avatar} /><span className={css.ellipsis}>{bot.name}</span>
        {bot.paused ? <small>已暂停</small> : running ? <span className={css.busy} title="进行中" /> : null}
      </button>
      <button type="button" className={css.icon} aria-label={`为 ${bot.name} 新建会话`} title="新建会话" onClick={addChat} disabled={bot.paused || action.busy}><Icon name="plus" /></button>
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
  const sessionId = useSessionId();
  const [dialog, show] = useState<Dialog>();
  const [open, setOpen] = useState(true);
  const [search, setSearch] = useState<string>();
  const action = useAction();
  const close = () => show(undefined);
  if (!data) return error ? <div role="alert" className={css.error}>{error}</div> : null;
  if (!data.enabled) return null;
  const needle = search?.trim().toLowerCase() ?? '';
  const bots = data.bots.filter(bot => !needle || [bot.name, bot.purpose].some(s => s.toLowerCase().includes(needle)));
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
      <NewMenu canGroup={data.bots.length >= 2} show={next => { setOpen(true); setSearch(undefined); show(next); }} />
    </div>
    {open && <div className={css.list}>
      {data.bots.length > 0 && search !== undefined && <input autoFocus type="search" aria-label="搜索 Bot 和群组" placeholder="搜索 Bot 和群组" value={search}
        onChange={event => setSearch(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); setSearch(undefined); } }} />}
      {!data.bots.length && <div className={css.welcome}>
        <div><span className={css.faces}>{['A1', 'E1', 'M1'].map(id => <BotAvatar key={id} avatar={id} size={21} />)}</span>你的 AI 队友</div>
        <div>
          <button type="button" className={css.primary} onClick={() => show({ kind: 'new' })}><Icon name="plus" size={14} />新建 Bot</button>
          <button type="button" className={css.ghost} disabled={action.busy} title="可在设置中重新启用" onClick={() => void action.run(() => command(runtime, 'bots.setEnabled', { enabled: false }))}>跳过</button>
        </div>
      </div>}
      {groups.map(group => <div className={css.row} key={group.id}>
        <button type="button" className={css.name} onClick={() => show({ kind: 'group', groupId: group.id })}>
          <span className={css.faces}>{group.memberIds.slice(0, 3).map(id => <BotAvatar key={id} avatar={data.bots.find(item => item.id === id)?.avatar ?? ''} size={18} />)}</span>
          <span className={css.ellipsis}>{group.name}</span>
          <small>{group.memberIds.length} 人</small>
        </button>
      </div>)}
      {bots.map(bot => <BotRow key={bot.id} runtime={runtime} bot={bot} data={data} sessionId={sessionId} edit={() => show({ kind: 'edit', bot })} />)}
      {needle && !groups.length && !bots.length && <p className={css.hint}>没有匹配的 Bot 或群组</p>}
    </div>}
    {(error || action.error) && <div className={css.error} role="alert">{error || action.error}</div>}
    {dialog && (dialog.kind === 'group'
      ? <GroupDialog runtime={runtime} groupId={dialog.groupId} close={close} />
      : <BotForm runtime={runtime} bot={dialog.kind === 'edit' ? dialog.bot : undefined} browse={dialog.kind === 'templates'} close={close} />)}
  </section>;
}

export function BotsSettings({ runtime }: ViewProps) {
  const { data, error } = useBots(runtime);
  const action = useAction();
  const [editing, setEditing] = useState<Bot>();
  if (!data) return <p>{error || '正在读取 Bot 设置…'}</p>;
  return <div className={css.settings}>
    <div className={css.card}>
      <div>
        <span><strong>{runtime.renderIcon?.('bots')}启用 Bots</strong><small>关闭后隐藏侧栏中的 Bots，暂停接收新消息和触发自动化。已有配置、记忆和会话会保留。</small></span>
        <button type="button" role="switch" aria-label="启用 Bots" aria-checked={data.enabled} className={css.toggle} disabled={action.busy}
          onClick={() => void action.run(() => command(runtime, 'bots.setEnabled', { enabled: !data.enabled }))} />
      </div>
    </div>
    {(error || action.error) && <div className={css.error} role="alert">{error || action.error}</div>}
    {data.enabled && data.bots.length > 0 && <div className={css.card}>
      {data.bots.map(bot => <div key={bot.id}>
        <BotAvatar avatar={bot.avatar} size={32} />
        <span><strong>{bot.name}</strong><small>{bot.providerId} · {bot.paused ? '已暂停' : '已启用'}</small></span>
        <button type="button" aria-label={`编辑 ${bot.name}`} onClick={() => setEditing(bot)}>编辑</button>
      </div>)}
    </div>}
    {editing && <BotForm runtime={runtime} bot={editing} close={() => setEditing(undefined)} />}
  </div>;
}
