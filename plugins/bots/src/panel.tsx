import { ChatHistory, ChatRows } from './chat-history.js';
import { LocalMcp } from './local-mcp.js';
import { SideChatButton } from './setup-side-chat.js';
import { useEffect, useState } from 'react';
import { isSessionWorking, type SessionsProjection } from '@aork/contracts/session';
import { openWorkbenchItem, type InspectorTabContext } from '@aork/contracts/workbench';
import type { UiRuntime, ViewProps } from '@aork/sdk/client';
import { command, newChat, openBot, useBots, useBotShortcut, useSessionId } from './data.js';
import { BotFiles } from './home-files.js';
import { Automations, AutomationReports, type Editing } from './panel-automation.js';
import { Fold, Icon, IconButton, stamp, useAction, usePending } from './panel-parts.js';
import { describeSchedule } from './schedule.js';
import { Items } from './items.js';
import { needsYouCount } from './items-types.js';
import { Workers } from './workers.js';
import { PurposeReview } from './purpose.js';
import { Upkeep } from './upkeep-panel.js';
import { Connectors } from './connectors.js';
import { BotForm } from './setup.js';
import { BotAvatar } from './setup-avatar.js';
import type { Bot, BotsOverview, Chat, Job } from './types.js';
import css from './panel.module.css';

type Entry = SessionsProjection['sessions'][number];
const sections = { home: '主页', chat: '会话', items: '事项', clock: '自动化', files: '文件', connectors: '连接', memory: '记忆' } as const;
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
      await command(runtime, 'bots.memory', { id: bot.id, memory: text, expectedMemory: draft?.base ?? bot.memory })
        .catch(async error => {
          if (bot.homeDirectory) await command(runtime, 'bots.refreshHome', { id: bot.id }).catch(() => undefined);
          throw error;
        });
      setSaved(text);
    });
  }}>
    <h3>长期记忆</h3>
    <p className={css.hint}>记录这个 Bot 需要长期遵守的约定和偏好。后续消息和自动化任务都会带上这些内容，请勿填写密钥。</p>
    <textarea aria-label="长期记忆" rows={12} value={text} disabled={busy} maxLength={8000} placeholder="例如，使用中文撰写代码审查报告，优先指出可能导致崩溃的问题。"
      onChange={event => { setSaved(undefined); setDraft({ text: event.target.value, base: draft?.base ?? bot.memory }); }} />
    {error && <p className={css.error} role="alert">{error}</p>}
    {conflict && <>
      <p className={css.error} role="alert">记忆已在其他窗口更新。请比对最新内容后再保存。</p>
      <details><summary>查看最新记忆</summary><textarea readOnly value={bot.memory} /></details>
      <button type="button" disabled={busy} onClick={() => setDraft({ text, base: bot.memory })}>保留草稿，基于新版编辑</button>
    </>}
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
  useBotShortcut(bot.id, inspector.tab.sessionId, setPage);
  const [search, setSearch] = useState('');
  const [fileRequest, setFileRequest] = useState<{ path: string }>();
  const [confirmReset, setConfirmReset] = useState(false);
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
  const intro = jobs.find(job => job.id === bot.kickoffJobId && job.sessionId === bot.homeSessionId);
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
  const notes = data.notes?.filter(note => note.botId === bot.id) ?? [];
  const access = data.connectors?.filter(c => c.botId === bot.id).reduce((n, c) => n + c.requests.length, 0) ?? 0;
  const counts: Partial<Record<Page, number>> = {
    home: needs.length + Number(!!data.purposes?.[bot.id]), items: needsYouCount(data.items, bot.id), connectors: access, memory: notes.length,
  };
  const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
  const summary = [
    bot.paused && '已暂停', total && total + ' 项待处理', working.length && working.length + ' 项进行中',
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
  const rowProps = { selected: tab.sessionId, open, runtime, bot, sessions, jobs: bySession, labels,
    pending: new Set(requests.map(request => request.sessionId)), sessionError: sessionError || pendingError };
  const create = () => void run(() => newChat(runtime, bot));
  return <section className={css.panel} aria-label="Bot 主页">
    <nav className={css.nav} aria-label="Bot 视图">
      {(Object.keys(sections) as Page[]).map(key =>
        <button key={key} type="button" aria-current={key === page ? 'page' : undefined} onClick={() => setPage(key)}>
          <Icon name={key} /><span>{sections[key]}</span>
          {!!counts[key] && <b>{counts[key]}</b>}
        </button>)}
    </nav>
    <header className={css.header}>
      <button className={css.identity} type="button" title="打开主会话" disabled={busy || (!links.has(bot.homeSessionId) && bot.paused)} onClick={() => {
        if (!links.has(bot.homeSessionId)) return create();
        openBot(bot, undefined, !inspector.inspectorOverlay);
        closeDrawer();
      }}>
        <span className={css.avatar} data-status={bot.paused ? 'paused' : total ? 'waiting' : working.length ? 'working' : 'idle'}>
          <BotAvatar look={bot} avatar={bot.avatar} size={38} />
        </span>
        <span className={css.title}><strong>{bot.name}</strong><small>{summary}</small></span>
      </button>
      <SideChatButton runtime={runtime} bot={bot} label="新建会话" disabled={busy || bot.paused} />
      <IconButton icon={bot.paused ? 'run' : 'pause'} label={bot.paused ? '恢复 Bot' : '暂停 Bot'} disabled={busy}
        onClick={() => void run(() => command(runtime, 'bots.pause', { id: bot.id, paused: !bot.paused }))} />
      <IconButton icon="settings" label="Bot 设置" onClick={() => setSettings(true)} />
    </header>
    {error && <p role="alert" className={css.error}>{error}</p>}
    {(sessionError || pendingError) && <p className={css.error} role="status">部分会话或待处理请求暂时无法刷新。</p>}
    {bot.homeError && <p role="alert" className={css.error}>{bot.homeError}
      <button type="button" disabled={busy} onClick={() => void run(() => command(runtime, 'bots.refreshHome', { id: bot.id }))}>重新检查</button>
    </p>}
    <div hidden={page !== 'home'} className={css.body}>
      {intro?.status === 'failed' && <section className={css.task}>
        <strong>首次对话未完成</strong>
        <p className={css.hint}>{intro.error}</p>
        <div className={css.actions}><button disabled={busy || bot.paused} onClick={() => void run(() =>
          command(runtime, 'bots.retryIntro', { id: bot.id, jobId: intro.id }))}>重新开始引导</button></div>
      </section>}
      <AutomationReports bot={bot} jobs={jobs} chats={links} open={open} />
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
      {access > 0 && <button type="button" className={css.notice} onClick={() => setPage('connectors')}>处理 {access} 项外部访问申请 →</button>}
      {notes.length > 0 && <button type="button" className={css.notice} onClick={() => setPage('memory')}>审核 {notes.length} 条记忆建议 →</button>}
      <PurposeReview runtime={runtime} bot={bot} data={data} open={open} />
      <Upkeep runtime={runtime} bot={bot} data={data} compact onPage={setPage} />
      {working.length > 0 && <Fold title="进行中" count={working.length}><ChatRows {...rowProps} items={working} /></Fold>}
      {planned.length > 0 && <Fold title="计划中" count={planned.length}><ChatRows {...rowProps} items={planned} /></Fold>}
      {closed.length > 0 && <Fold title="已结束" count={closed.length}><ChatRows {...rowProps} items={closed} limit={3} /></Fold>}
      {!needs.length && !working.length && !planned.length && !closed.length && <div className={css.intro}>
        <strong>{bot.purpose ? '职责' : '开始工作'}</strong>
        <p>{bot.purpose || '在主会话中描述第一项任务，或为这个 Bot 设置定时任务。'}</p>
      </div>}
      <Items runtime={runtime} bot={bot} data={data} compact />
      {page === 'home' && <Workers runtime={runtime} bot={bot} data={data} compact />}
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
      {confirmReset ? <div className={css.editor}>
        <p className={css.hint}>新主会话会沿用职责和记忆，当前对话保留在历史中。</p>
        <div className={css.actions}>
          <button type="button" onClick={() => setConfirmReset(false)}>取消</button>
          <button type="button" disabled={busy} className={css.primary} onClick={() => void run(async () => {
            const chat = await command<Chat>(runtime, 'bots.resetHome', { id: bot.id });
            setConfirmReset(false);
            open(chat);
          })}>确认新建</button>
        </div>
      </div> : <button className={css.notice} onClick={() => setConfirmReset(true)}>重新开始主会话</button>}
      {page === 'chat' && <Workers runtime={runtime} bot={bot} data={data} />}
      {page === 'chat' && <ChatHistory search={search} setSearch={setSearch} status={chatStatus} {...rowProps} />}
    </div>
    <div hidden={page !== 'clock'} className={css.body}>
      <Automations groups={data.groups} runtime={runtime} bot={bot} automations={automations} editing={editing}
        edit={edit} jobs={jobs} chats={links} open={open} timeZone={data.timeZone} />
    </div>
    <div hidden={page !== 'items'} className={css.body}><Items runtime={runtime} bot={bot} data={data} /></div>
    <div hidden={page !== 'connectors'} className={css.body}>
      {page === 'connectors' && <LocalMcp runtime={runtime} bot={bot} />}
      <Connectors runtime={runtime} bot={bot} data={data} active={page === 'connectors'} />
    </div>
    <div hidden={page !== 'files'} className={css.body}>
      {bot.homeDirectory ? <BotFiles runtime={runtime} bot={bot} active={page === 'files'} request={fileRequest} /> :
        <section className={css.editor}>
          <h3>启用独立主目录</h3>
          <p className={css.hint}>现有职责、记忆和技能将写入新目录。原工作区保留为关联目标，旧会话保留在历史中。</p>
          <div className={css.actions}><button className={css.primary} disabled={busy} onClick={() => void run(async () => {
            const updated = await command<Bot>(runtime, 'bots.ensureHome', { id: bot.id });
            openBot(updated);
          })}>创建主目录</button></div>
        </section>}
    </div>
    <div hidden={page !== 'memory'} className={css.body}>
      {notes.length > 0 && <Fold title="待审核的记忆" count={notes.length}>
        {notes.map(note => <div key={note.id} className={css.task}>
          <div className={css.note}>{note.text}</div>
          <div className={css.actions}>
            <button disabled={!links.has(note.sessionId)} onClick={() => open(links.get(note.sessionId)!)}>来源会话</button>
            <button disabled={busy} onClick={() => void run(() => command(runtime, 'bots.reviewNote', { id: note.id, accept: false }))}>忽略</button>
            <button disabled={busy} className={css.primary} onClick={() => void run(() => command(runtime, 'bots.reviewNote', { id: note.id, accept: true }))}>添加到记忆</button>
          </div>
        </div>)}
      </Fold>}
      <Memory runtime={runtime} bot={bot} />
      <Upkeep runtime={runtime} bot={bot} data={data} onOpenFile={path => { setFileRequest({ path }); setPage('files'); }} />
    </div>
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
      <BotAvatar look={bot} avatar={bot.avatar} size={20} /><strong className={css.title}>{bot.name}</strong>
      <Icon name="chevron" size={13} />
    </button>
    {bot.paused ? <>
      <span className={css.hint}>已暂停</span>
      <button type="button" disabled={busy} onClick={() => void run(() => command(runtime, 'bots.pause', { id: bot.id, paused: false }))}>恢复</button>
    </> : <>
      <span className={css.title} title={bot.purpose}>{bot.purpose || bot.providerId}</span>
      <SideChatButton runtime={runtime} bot={bot} label="新建 Bot 会话" disabled={busy} />
    </>}
    {error && <span className={css.error} role="alert">{error}</span>}
  </div>;
}
