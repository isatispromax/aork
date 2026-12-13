import { useEffect, useState } from 'react';
import { isSessionWorking, type SessionsProjection } from '@aork/contracts/session';
import { openWorkbenchItem, type InspectorTabContext } from '@aork/contracts/workbench';
import type { UiRuntime, ViewProps } from '@aork/sdk/client';
import { command, newChat, openBot, useBots, useSessionId } from './data.js';
import { Automations, type Editing } from './panel-automation.js';
import { Fold, Icon, IconButton, stamp, useAction, usePending } from './panel-parts.js';
import { describeSchedule } from './schedule.js';
import { BotForm } from './setup.js';
import { BotAvatar } from './setup-avatar.js';
import type { Bot, BotsOverview, Chat, Job } from './types.js';
import css from './panel.module.css';

type Entry = SessionsProjection['sessions'][number];
const sections = { home: '主页', chat: '会话', clock: '自动化', memory: '记忆' } as const;
type Page = keyof typeof sections;

function useActivity(runtime: UiRuntime) {
  const [sessions, setSessions] = useState(() => new Map<string, Entry>());
  const { requests, pendingError } = usePending(runtime);
  const [sessionError, setSessionError] = useState(false);
  useEffect(() => {
    let live = true;
    const stop = runtime.observeSnapshot<SessionsProjection>('sessions.overview', {}, {
      next(value) {
        if (!live) return;
        setSessions(new Map(value.sessions.map(item => [item.session.id, item])));
        setSessionError(false);
      },
      error() { if (live) setSessionError(true); },
    }, { eventTypes: [
      'sessions.created', 'sessions.sessionChanged', 'sessions.deleted', 'sessions.archived',
      'sessions.runChanged', 'sessions.turnChanged', 'sessions.queueChanged',
    ] });
    return () => { live = false; void stop(); };
  }, [runtime]);
  return { sessions, requests, sessionError, pendingError };
}

const labels = {
  working: '进行中', planned: '计划中', completed: '已完成', archived: '已归档', failed: '执行异常',
  cancelled: '已取消', idle: '未开始', waiting: '待处理',
};
type Status = keyof typeof labels;

function chatStatus(entry: Entry | undefined, job: Job | undefined): Status {
  if (entry?.session.status === 'archived') return 'archived';
  if (entry && isSessionWorking(entry)) return 'working';
  if (job?.status === 'starting' || job?.status === 'running') return 'working';
  if (job?.status === 'pending') return 'planned';
  switch (entry?.currentTurn?.state) {
    case 'accepted': case 'queued': return 'planned';
    case 'cancelled': return 'cancelled';
    case 'completed': return 'completed';
    case 'delivery_unknown': case 'failed': case 'interrupted': return 'failed';
  }
  if (job) return job.status;
  return entry?.execution.state === 'unknown' ? 'failed' : 'idle';
}

type Row = { chat: Chat; status: Status; title: string; at: string; error?: string | undefined };
function ChatRows({ items, selected, open, limit = 8 }: {
  items: Row[]; selected: string | null; open(chat: Chat): void; limit?: number;
}) {
  const [all, setAll] = useState(false);
  return <>
    {(all ? items : items.slice(0, limit)).map(({ chat, title, status, at, error }) =>
      <button key={chat.sessionId} type="button" className={css.row} aria-current={selected === chat.sessionId || undefined}
        onClick={() => open(chat)} title={title + ' · ' + labels[status]}>
        <span className={css.indicator} data-state={status} aria-label={labels[status]} role="img">
          {status === 'completed' && <Icon name="check" size={9} />}
        </span>
        <span className={css.title}>{title}{error && <span className={css.issue}>{error}</span>}</span>
        <small>{stamp(at)}</small>
      </button>)}
    {!all && items.length > limit && <button className={css.more} onClick={() => setAll(true)}>显示其余 {items.length - limit} 条</button>}
  </>;
}

function Memory({ bot, runtime }: { bot: Bot; runtime: UiRuntime }) {
  const [draft, setDraft] = useState<{ base: string; text: string }>();
  const [saved, setSaved] = useState<string>();
  const { busy, run, error } = useAction();
  // A receipt can precede the matching snapshot. Keep the saved text visible during that gap.
  useEffect(() => {
    if (saved === bot.memory) setDraft(undefined);
  }, [bot.memory, saved]);
  const text = draft?.text ?? bot.memory;
  const conflict = draft && draft.base !== bot.memory && draft.text !== bot.memory;
  return <form className={css.editor} onSubmit={event => {
    event.preventDefault();
    void run(async () => {
      await command(runtime, 'bots.memory', { id: bot.id, memory: text, expectedMemory: draft?.base ?? bot.memory });
      setSaved(text);
    });
  }}>
    <h3>长期记忆</h3>
    <p className={css.hint}>记录这个 Bot 需要长期遵守的约定和偏好。后续消息和自动化任务都会带上这些内容，请勿填写密钥。</p>
    <textarea aria-label="长期记忆" rows={12} value={text} disabled={busy} maxLength={8000} placeholder="例如，使用中文撰写代码审查报告，优先指出可能导致崩溃的问题。"
      onChange={event => { setSaved(undefined); setDraft({ text: event.target.value, base: draft?.base ?? bot.memory }); }} />
    {error && <p className={css.error} role="alert">{error}</p>}
    {conflict && <p className={css.error} role="alert">记忆已在其他窗口更新。请先复制要保留的内容，再重新加载。</p>}
    <div className={css.actions}>
      <span className={css.hint} role="status">{saved === text ? '已保存' : text.length + ' / 8000'}</span>
      {draft && (saved !== text || conflict) && <button type="button" disabled={busy} onClick={() => setDraft(undefined)}>{conflict ? '重新加载' : '撤销更改'}</button>}
      <button className={css.primary} disabled={busy || conflict || saved === text || text === bot.memory}>保存记忆</button>
    </div>
  </form>;
}

function Home({ runtime, bot, data, inspector }: {
  runtime: UiRuntime; bot: Bot; data: BotsOverview; inspector: InspectorTabContext;
}) {
  const [page, setPage] = useState<Page>('home');
  const [settings, setSettings] = useState(false);
  const [editing, setEditing] = useState<Editing>(null);
  const { sessions, requests, sessionError, pendingError } = useActivity(runtime);
  const { busy, run, error } = useAction();
  const { tab } = inspector;
  useEffect(() => { tab.setTitle(bot.name); }, [tab, bot.name]);
  const chats = data.chats.filter(chat => chat.botId === bot.id);
  const links = new Map(chats.map(chat => [chat.sessionId, chat]));
  const needs = requests.filter(request => links.has(request.sessionId));
  const pending = new Set(needs.map(request => request.sessionId));
  const jobs = data.jobs.filter(job => job.botId === bot.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const bySession = new Map(jobs.toReversed().map(job => [job.sessionId, job]));
  const automations = data.automations.filter(item => item.botId === bot.id);
  const next = automations.filter(item => item.enabled && item.nextAt).map(item => item.nextAt!).sort()[0];

  const rows = chats.map(chat => {
    const entry = sessions.get(chat.sessionId);
    const job = bySession.get(chat.sessionId);
    const status = pending.has(chat.sessionId) ? 'waiting' : chatStatus(entry, job);
    return {
      chat, status, at: entry?.session.updatedAt ?? chat.createdAt,
      title: chat.sessionId === bot.homeSessionId ? '主会话' : entry?.session.name || chat.name,
      error: status === 'failed' ? job?.error || entry?.currentTurn?.reason || '执行异常，请打开会话检查。' : undefined,
    } satisfies Row;
  }).sort((a, b) => b.at.localeCompare(a.at));
  const working = rows.filter(item => item.status === 'working');
  const planned = rows.filter(item => item.status === 'planned');
  const closed = rows.filter(item => ['completed', 'archived', 'failed', 'cancelled'].includes(item.status));
  const summary = [
    bot.paused && '已暂停', needs.length && needs.length + ' 项待处理', working.length && working.length + ' 项进行中',
  ].filter(Boolean).join(' · ') || (next ? '空闲 · 下次 ' + stamp(next) : '空闲');

  function closeDrawer() {
    if (inspector.inspectorOverlay) inspector.save({ inspectorOpen: false });
  }
  function open(chat: Chat) {
    openBot(bot, chat, !inspector.inspectorOverlay);
    closeDrawer();
  }
  function edit(value: Editing) {
    setEditing(value);
    setPage('clock');
  }
  const rowProps = { selected: tab.sessionId, open };
  const create = () => void run(() => newChat(runtime, bot));
  return <section className={css.panel} aria-label="Bot 主页">
    <nav className={css.nav} aria-label="Bot 视图">
      {(Object.keys(sections) as Page[]).map(key =>
        <button key={key} type="button" aria-current={key === page ? 'page' : undefined} onClick={() => setPage(key)}>
          <Icon name={key} /><span>{sections[key]}</span>
          {key === 'home' && needs.length > 0 && <b>{needs.length}</b>}
        </button>)}
    </nav>
    <header className={css.header}>
      <button className={css.identity} type="button" title="打开主会话" disabled={busy || (!links.has(bot.homeSessionId) && bot.paused)} onClick={() => {
        if (!links.has(bot.homeSessionId)) return create();
        openBot(bot, undefined, !inspector.inspectorOverlay);
        closeDrawer();
      }}>
        <span className={css.avatar} data-status={bot.paused ? 'paused' : needs.length ? 'waiting' : working.length ? 'working' : 'idle'}>
          <BotAvatar avatar={bot.avatar} size={38} />
        </span>
        <span className={css.title}><strong>{bot.name}</strong><small>{summary}</small></span>
      </button>
      <IconButton icon="plus" label="新建会话" disabled={busy || bot.paused} onClick={create} />
      <IconButton icon={bot.paused ? 'run' : 'pause'} label={bot.paused ? '恢复 Bot' : '暂停 Bot'} disabled={busy}
        onClick={() => void run(() => command(runtime, 'bots.pause', { id: bot.id, paused: !bot.paused }))} />
      <IconButton icon="settings" label="Bot 设置" onClick={() => setSettings(true)} />
    </header>
    {error && <p role="alert" className={css.error}>{error}</p>}
    {(sessionError || pendingError) && <p className={css.error} role="status">部分会话或待处理请求暂时无法刷新。</p>}
    <div hidden={page !== 'home'} className={css.body}>
      {needs.length > 0 && <Fold title="需要你处理" count={needs.length}>
        {needs.map(item => <button key={item.id} className={css.row} disabled={pendingError}
          onClick={() => {
            openWorkbenchItem(links.get(item.sessionId)!, item.kind === 'form' ? 'input' : 'interaction', item.id);
            closeDrawer();
          }}>
          <span className={css.indicator} data-state="waiting" />
          <span className={css.title} title={item.title}>{item.title}</span>
          <small>{item.kind === 'form' ? '补充信息' : '权限确认'}</small>
        </button>)}
      </Fold>}
      {working.length > 0 && <Fold title="进行中" count={working.length}><ChatRows {...rowProps} items={working} /></Fold>}
      {planned.length > 0 && <Fold title="计划中" count={planned.length}><ChatRows {...rowProps} items={planned} /></Fold>}
      {closed.length > 0 && <Fold title="已结束" count={closed.length}><ChatRows {...rowProps} items={closed} limit={3} /></Fold>}
      {!needs.length && !working.length && !planned.length && !closed.length && <div className={css.intro}>
        <strong>{bot.purpose ? '职责' : '开始工作'}</strong>
        <p>{bot.purpose || '在主会话中描述第一项任务，或为这个 Bot 设置定时任务。'}</p>
      </div>}
      <Fold title="自动化" count={automations.length}
        action={<IconButton icon="plus" label="新建自动化" onClick={() => edit('new')} />}>
        {automations.map(item => <button key={item.id} className={css.row} onClick={() => edit(item)}>
          <Icon name="clock" size={15} /><span className={css.title} title={item.lastError || item.name}>{item.name}
            {item.lastError && <span className={css.issue}>{item.lastError}</span>}</span>
          <small>{item.enabled && !bot.paused ? describeSchedule(item.schedule) : '已暂停'}</small>
        </button>)}
        {!automations.length && <button type="button" className={css.empty} onClick={() => edit('new')}><Icon name="clock" />添加定时任务</button>}
      </Fold>
    </div>
    <div hidden={page !== 'chat'} className={css.body}>
      <Fold title="全部会话" count={rows.length}><ChatRows {...rowProps} items={rows} limit={20} /></Fold>
    </div>
    <div hidden={page !== 'clock'} className={css.body}>
      <Automations runtime={runtime} bot={bot} automations={automations} editing={editing}
        edit={edit} jobs={jobs} chats={links} open={open} timeZone={data.timeZone} />
    </div>
    <div hidden={page !== 'memory'} className={css.body}><Memory runtime={runtime} bot={bot} /></div>
    {settings && <BotForm runtime={runtime} bot={bot} close={() => setSettings(false)} />}
  </section>;
}

export function BotPanel({ runtime, context }: ViewProps) {
  const { data, error } = useBots(runtime);
  const inspector = context as InspectorTabContext | undefined;
  const bot = data?.bots.find(item => item.id === inspector?.tab?.content);
  if (!inspector?.tab || !bot || !data?.enabled) return <p className={css.message} role="status">
    {error || (!data ? '正在读取 Bot…' : !data.enabled ? 'Bot 功能已关闭。' : '这个 Bot 已被移除。')}
  </p>;
  return <Home key={bot.id} runtime={runtime} bot={bot} data={data} inspector={inspector} />;
}

export function BotBar({ runtime }: ViewProps) {
  const { data } = useBots(runtime);
  const id = useSessionId();
  const { busy, run, error } = useAction();
  const chat = data?.chats.find(item => item.sessionId === id);
  const bot = data?.bots.find(item => item.id === chat?.botId);
  if (!data?.enabled || !chat || !bot) return null;
  return <div className={css.bar}>
    <button className={css.barName} type="button" title="打开 Bot 主页" aria-label="打开 Bot 主页" onClick={() => openBot(bot, chat, true)}>
      <BotAvatar avatar={bot.avatar} size={20} /><strong className={css.title}>{bot.name}</strong>
      <Icon name="chevron" size={13} />
    </button>
    {bot.paused ? <>
      <span className={css.hint}>已暂停</span>
      <button type="button" disabled={busy} onClick={() => void run(() => command(runtime, 'bots.pause', { id: bot.id, paused: false }))}>恢复</button>
    </> : <>
      <span className={css.title} title={bot.purpose}>{bot.purpose || bot.providerId}</span>
      <IconButton label="新建 Bot 会话" icon="plus" disabled={busy} onClick={() => void run(() => newChat(runtime, bot))} />
    </>}
    {error && <span className={css.error} role="alert">{error}</span>}
  </div>;
}
