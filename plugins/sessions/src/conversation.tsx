/** The Session view: deepseek-harness's conversation (ui-conversation ConversationRoot and
 * ui-chat ChatView, MIT) — the reading column with every Turn, the composer seated at its foot,
 * and between them what takes the composer over or stands above it. The centre follows the latest
 * content while the reader is at the bottom, and offers to take them back when they scroll up. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ViewProps } from '@aork/sdk/client';
import { readWorkbenchSelection, withWorkbenchSelection } from '@aork/contracts/workspace';
import { SESSION_COMPOSER, SESSION_CREATE, SESSION_MESSAGES, SESSION_TOOLS, replyPageSchema } from '@aork/contracts/session';
import type { SessionEntry, ReplyPage } from '@aork/contracts/session';
import { SESSION_RECOVERY, SESSION_NATIVE_HISTORY } from '@aork/contracts/recovery';
import { INTERACTION_CARDS } from '@aork/contracts/interaction';
import { INPUT_CARDS } from '@aork/contracts/structured-input';
import { TOOL_SELECTION } from '@aork/contracts/tools';
import { ChevronDownIcon, TextShimmer, Markdown } from './kit/index.js';
import { PendingTurn, TurnView } from './turn.js';
import { buildTimeline } from './timeline-model.js';
import { Linkage, HandoffModalHost } from './handoff.js';
import { ReconciliationPanel } from './reconciliation.js';
import { useFirstSendState } from './first-send.js';
import { retryFirstSend, takeBackFirstSend } from './first-send.js';
import { sessionTitle, useSelection, useSessions, useTimeline } from './data.js';
import css from './conversation.module.css';

/** Whether the reading column is at its bottom, and a way back: it sticks to new content while the
 * reader is at the end and lets go once they scroll up. The release band follows dsh's follow
 * threshold (24px), and any position the reader takes inside the band becomes the new anchor:
 * without that refresh, a few pixels scrolled within the band would leave the anchor behind and
 * every later bottom write would see a mismatched pinned position and skip forever. */
function useFollow() {
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  // Our own bottom writes fire scroll events too, and under load a late chunk can grow the
  // column between the write and that event. Reading the grown distance as the reader's scroll
  // would release the stick for good, so a landing event whose scrollTop still sits exactly at
  // the written position re-pins instead of letting go.
  const pinnedAt = useRef(0);
  // The scroll body mounts only after the overview has arrived — the loading branch renders none —
  // so the node reaches this hook through the ref callback, and the follow measures from then on.
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!body) return;
    const measure = () => {
      const distance = body.scrollHeight - body.scrollTop - body.clientHeight;
      if (stick.current && distance >= 24 && body.scrollTop === pinnedAt.current) { body.scrollTop = body.scrollHeight; pinnedAt.current = body.scrollTop; setAway(false); return; }
      stick.current = distance < 24; setAway(distance >= 24);
      // Any position inside the band becomes the anchor the next bottom write compares against —
      // including a manual return to the bottom after having left it, whose stale anchor would
      // otherwise make every later write see a mismatch and never follow again.
      if (stick.current) pinnedAt.current = body.scrollTop;
    };
    body.addEventListener('scroll', measure, { passive: true });
    measure();
    return () => body.removeEventListener('scroll', measure);
  }, [body]);
  // After every render: new content keeps the bottom in view for a reader who is already there.
  // A scroll whose measuring event has not fired yet (scrollTop off the pinned position) is the
  // reader's, so it is not over-written: the imminent scroll event reads it and lets go.
  useLayoutEffect(() => { if (body && stick.current && body.scrollTop === pinnedAt.current) { body.scrollTop = body.scrollHeight; pinnedAt.current = body.scrollTop; } });
  const jump = () => { if (body) { stick.current = true; body.scrollTop = body.scrollHeight; pinnedAt.current = body.scrollTop; setAway(false); } };
  return { body: setBody, away, jump };
}

/** The composer seat's live height, written onto the detail root as `--aork-composer-height`
 * before the first paint and on every seat resize: the queue panel, the task dock and takeover
 * cards all render above the input card and change the seat, so the seat element itself is what
 * gets observed — measuring only the card would drop those. The floating 回到底部 button reads
 * the variable to keep its 16px clearance above the stack. */
function useComposerHeight() {
  const observer = useRef<ResizeObserver | null>(null);
  const watchSeat = useCallback((node: HTMLDivElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    // Child refs attach before their ancestors', so the detail root is reached through the DOM
    // rather than a ref that is not set yet.
    const detail = node?.closest(`.${css.detail}`);
    if (!node || !(detail instanceof HTMLElement)) return;
    const apply = () => { detail.style.setProperty('--aork-composer-height', `${node.getBoundingClientRect().height}px`); };
    apply();
    const measure = new ResizeObserver(apply);
    measure.observe(node);
    observer.current = measure;
  }, []);
  useEffect(() => () => observer.current?.disconnect(), []);
  return watchSeat;
}

const stateLabels = { 'not-started': '尚未启动', starting: '正在启动', ready: '运行已就绪', stopping: '正在结束', stopped: '运行已结束', unknown: '运行状态未知' } as const;

/** The reading column: every Turn in order, the first message while it waits, and the Agent's live line.
 * The address naming a reply (`reply=<activityId>`) lands on that reply alone, opened whole. */
export function Messages({ runtime }: ViewProps) {
  const { sessionId, replyId } = useSelection();
  const identity = runtime.bootstrap.access.identity ?? '';
  const { timeline, error } = useTimeline(runtime, sessionId);
  const { overview } = useSessions(runtime, sessionId);
  const pending = useFirstSendState(identity, sessionId ?? '');
  const turns = timeline ? buildTimeline(timeline) : [];
  const last = turns.at(-1);
  const running = Boolean(last?.running);
  const execution = overview?.sessions.find(item => item.session.id === sessionId)?.execution;
  const first = pending.first;
  if (replyId && sessionId) return <SelectedReply key={replyId} runtime={runtime} sessionId={sessionId} activityId={replyId} />;
  return <section className={css.flow} aria-label="会话消息" aria-live="polite">
    {error && <p role="alert" className={css.error}>{error}</p>}
    {!timeline && !error && <p role="status" className={css.note}>正在读取对话…</p>}
    {timeline && !turns.length && !first && <div className={css.empty} data-session-empty><h3>从一个任务开始</h3><p>在下方描述你想完成的工作，Agent 会在这里回复。</p></div>}
    {turns.map(turn => {
      const reply = timeline?.completedReplies.find(item => item.turnId === turn.turn.id);
      const readTracker = reply ? (content: ReactNode) => runtime.renderView('aork.workbench.read-tracker@1', { sessionId, activityId: reply.activityId, content }) : undefined;
      return <TurnView key={turn.turn.id} runtime={runtime} turn={turn} readTracker={readTracker} />;
    })}
    {first && <PendingTurn text={first.text} status={({ starting: '正在启动 Agent…', configuring: '正在应用所选的模式与选项…', sending: '正在发送…' } as Record<string, string>)[pending.stage] ?? '等待发送…'} error={pending.error || undefined}
      actions={pending.error ? <>
        {execution?.state === 'unknown'
          ? <button type="button" onClick={() => dispatchEvent(new CustomEvent('aork:session-details', { detail: { sessionId } }))}>核对运行</button>
          : <button type="button" onClick={() => retryFirstSend(identity, sessionId!)}>重试启动</button>}
        <button type="button" onClick={() => takeBackFirstSend(identity, sessionId!)}>编辑消息</button>
      </> : undefined} />}
    {running && <RunningStatus since={last!.turn.createdAt} />}
    {runtime.renderView(SESSION_NATIVE_HISTORY)}
  </section>;
}

/** One completed reply opened whole from its unread entry: the pages the Agent asked for arrive on
 * demand, and only a reply whose every page has been expanded is handed to the read tracker —
 * reading half of it must not clear the unread badge. */
function SelectedReply({ runtime, sessionId, activityId }: ViewProps & { sessionId: string; activityId: string }) {
  const [after, setAfter] = useState('0');
  const [page, setPage] = useState<ReplyPage>();
  const [messages, setMessages] = useState<ReplyPage['messages']>([]);
  const [error, setError] = useState('');
  useEffect(() => { let live = true; const stop = runtime.observeSnapshot('sessions.reply', { turnId: activityId, after }, {
    next(value) { const parsed = replyPageSchema.parse(value); if (parsed.sessionId !== sessionId) throw Error('Reply belongs to another Session');
      if (live) { setPage(parsed); setMessages(current => [...new Map([...current, ...parsed.messages].map(message => [message.id, message])).values()].sort((a, b) => a.sequence - b.sequence)); setError(''); } },
    error(failure) { if (live) setError(failure.message); },
  }, { owners: ['sessions'] }); return () => { live = false; void stop(); }; }, [runtime, sessionId, activityId, after]);
  const content = <article aria-label="选中的完成回复" className={css.replyPage}><Markdown text={messages.map(message => message.text).join('')} /></article>;
  return <section className={css.replyView} aria-label="会话消息" aria-live="polite">
    <button type="button" onClick={() => { const values = new URLSearchParams(location.hash.slice(1)); values.delete('reply'); location.hash = values.toString(); }}>返回会话时间线</button>
    {error && <p role="alert" className={css.error}>{error}</p>}
    {page && !page.next && !error ? runtime.renderView('aork.workbench.read-tracker@1', { sessionId, activityId, content }) : content}
    {page?.next && <button type="button" onClick={() => setAfter(page.next!)}>展开后续回复内容</button>}
  </section>;
}

/** The Agent's live line (dsh RunningStatus): a shimmer and the Turn's running time. */
function RunningStatus({ since }: { since: string }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const seconds = Math.max(0, Math.round((now - Date.parse(since)) / 1000));
  const duration = seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return <div className={css.running} data-chat-running><span className={css.runningDivider} aria-hidden="true" /><span className={css.runningContent}><span className={css.runningDot} aria-hidden="true" /><TextShimmer active>思考中 · {duration}</TextShimmer></span></div>;
}

/** The reports of a Session as one list, for a messages view that does not draw them itself. */
export function Tools({ runtime }: ViewProps) {
  const { sessionId } = useSelection(); const { timeline, error } = useTimeline(runtime, sessionId);
  if (!error && !timeline?.tools.length) return null;
  return <section className={css.tools} aria-label="工具报告"><h3>工具报告</h3>{error && <p role="alert">{error}</p>}{timeline?.tools.map(tool => <div key={`${tool.turnId}:${tool.toolCallId}`} className={css.toolLine} data-tool-status={tool.status}><span>{tool.title}</span><small>{({ pending: '等待中', in_progress: '执行中', completed: '已完成', failed: '失败' })[tool.status]}</small>{tool.input && <pre>{tool.input}</pre>}{tool.text && <pre>{tool.text}</pre>}</div>)}</section>;
}

export function Detail(props: ViewProps) {
  const chosen = useSelection();
  return <SessionDetail key={`${chosen.workspaceId}:${chosen.sessionId}`} {...props} chosen={chosen} />;
}

function SessionDetail({ runtime, context, chosen }: ViewProps & { chosen: ReturnType<typeof readWorkbenchSelection> }) {
  const [revision, setRevision] = useState(0); const { overview, error, projectionError, environmentError } = useSessions(runtime, revision);
  const [busy, setBusy] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [runError, setRunError] = useState('');
  const follow = useFollow();
  const watchSeat = useComposerHeight();
  const { sessionId } = chosen;
  useEffect(() => {
    const open = (event: Event) => { if ((event as CustomEvent<{ sessionId?: string }>).detail?.sessionId === sessionId) setDetailsOpen(true); };
    addEventListener('aork:session-details', open); return () => removeEventListener('aork:session-details', open);
  }, [sessionId]);
  const entry = overview?.sessions.find(item => item.session.id === sessionId); const session = entry?.session;
  if (context === 'menu' && (!overview || !session || !entry)) return null;
  if (context === 'header' && (!overview || !session || !entry)) return <span>会话</span>;
  if (error && !overview) return <div className={css.detail}><p role="alert">{error}</p></div>;
  if (!overview) return <div className={css.detail}><p role="status">正在加载会话…</p></div>;
  if (!session || !entry) return <div className={css.detail}><h2>会话不可用</h2><p>此身份无法访问所选会话，或会话不存在。</p></div>;
  if (context === 'header' && (session.workspaceId !== chosen.workspaceId)) return <span>会话环境待确认</span>;
  if (session.workspaceId !== chosen.workspaceId) return <div className={css.detail}><h2>会话与所选环境不匹配</h2><button onClick={() => { location.hash = withWorkbenchSelection(location.hash, { workspaceId: session.workspaceId }); }}>打开会话所属工作区</button></div>;
  async function changeRun(action: 'start' | 'end') {
    if (!session || !entry || busy) return;
    setBusy(true); setRunError('');
    try { await runtime.command(action === 'start' ? 'sessions.startRun' : 'sessions.endRun', action === 'start' ? { sessionId: session.id } : { runId: entry.execution.state === 'not-started' ? '' : entry.execution.runId }, crypto.randomUUID(), { version: 1 }); setRevision(value => value + 1); }
    catch (failure) { setRunError(failure instanceof Error ? failure.message : '运行操作失败'); }
    finally { setBusy(false); }
  }
  const state = entry.execution.state;
  const header = <header className={css.header}>
    <span className={css.crumb} title={session.workspace.name}>{session.workspace.name}</span>
    <span aria-hidden="true">/</span>
    <h2 title={sessionTitle(session)}>{sessionTitle(session)}</h2>
    <span data-run-state={state}>{stateLabels[state]}</span>
  </header>;
  if (context === 'header') return header;
  if (context === 'menu') return <>
    {state === 'not-started' && <button disabled={busy} onClick={() => void changeRun('start')}>启动运行</button>}
    {['starting', 'ready'].includes(state) && <button disabled={busy} onClick={() => void changeRun('end')}>结束运行</button>}
    <button onClick={() => setHandoffOpen(true)}>交接到新会话…</button>
    {/* The menu items belong to their own actions instance: it asks the mounted detail over the
      same aork:session-details channel the 核对运行 control uses, since its own state renders nowhere. */}
    <button onClick={() => dispatchEvent(new CustomEvent('aork:session-details', { detail: { sessionId: session.id } }))}>会话与运行详情…</button>
    {runError && <p role="alert">{runError}</p>}
    {handoffOpen && <HandoffModalHost runtime={runtime} sourceSessionId={session.id} close={() => setHandoffOpen(false)} busy={false} />}
  </>;
  const embedded = Boolean(context && typeof context === 'object' && 'embedded' in context);
  // The built-in messages view draws reports where they happened; any other one gets the list beside it.
  const inlineTools = runtime.bootstrap.ui.providers[SESSION_MESSAGES] === 'sessions:messages';
  const lostDirectory = entry.environment.directory.status !== 'available';
  return <section className={`${css.detail}${embedded ? ` ${css.embedded}` : ''}`} aria-label="会话详情">
    <div className={css.scrollBody} ref={follow.body} tabIndex={embedded ? 0 : undefined} aria-label={embedded ? '会话记录' : undefined} role={embedded ? 'region' : undefined}>
      <div className={css.column} data-conversation-column>
        <div className={css.notices}>
          {projectionError && <p role="alert" className={css.error}>会话状态更新失败，已保存历史仍可查看；等待重新同步。{projectionError}</p>}
          {environmentError && <p role="alert" className={css.error}>工作区状态检查失败，保留上次观察结果；启动和发送暂不可用。{environmentError}</p>}
          {entry.environment.status !== 'open' && <p role="status" className={css.notice}>工作区不可用。</p>}
          {lostDirectory && <p role="status" className={css.notice}>目录不可用；历史仍保留，启动前须重新验证工作区。</p>}
          {(session.linkedFrom || entry.linkedTo.length > 0) && <Linkage runtime={runtime} session={session} ready={state === 'ready'} workspaceOpen={entry.environment.status === 'open'} linkedTo={entry.linkedTo} />}
        </div>
        {runtime.renderView(SESSION_MESSAGES)}
        {!inlineTools && runtime.renderView(SESSION_TOOLS)}
        <div className={css.notices}>
          {/* An uncertain Run blocks the Workspace: its check is the one thing to do here. */}
          {/* The reconciliation outcome stays readable after the check stops the Run: the panel
              hides itself when no check record exists, so ordinary stopped Sessions show nothing. */}
          {(state === 'unknown' || state === 'stopped') && <ReconciliationPanel key={entry.execution.runId} runtime={runtime} runId={entry.execution.runId} state={state} />}
          {state === 'stopped' && runtime.renderView(SESSION_RECOVERY)}
        </div>
      </div>
      <div className={css.composerSeat} ref={watchSeat} role="region" aria-label="会话输入">
        {/* What waits for the reader's own answer takes the composer over from above it (dsh's approval takeover). */}
        {runtime.renderView(INTERACTION_CARDS)}
        {runtime.renderView(INPUT_CARDS)}
        {runtime.renderView(SESSION_COMPOSER)}
      </div>
    </div>
    {follow.away && <button type="button" className={css.jump} aria-label="回到底部" title="回到底部" onClick={follow.jump}><ChevronDownIcon size={16} /></button>}
    {detailsOpen && <DetailsDialog runtime={runtime} entry={entry} close={() => setDetailsOpen(false)} />}
  </section>;
}

/** The Session's facts (its Run, its identity, what it was created with) and the controls that
 * belong with them: the tools of its next Run, its saved configuration. */
function DetailsDialog({ runtime, entry, close }: { runtime: ViewProps['runtime']; entry: SessionEntry; close(): void }) {
  const session = entry.session;
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { const before = document.activeElement as HTMLElement | null; dialog.current?.showModal(); return () => { dialog.current?.close(); if (before?.isConnected) before.focus(); }; }, []);
  const execution = entry.execution;
  return <dialog ref={dialog} className={css.dialog} aria-label="会话与运行详情" onCancel={event => { event.preventDefault(); close(); }}>
    <h2>会话与运行详情</h2>
    <section aria-label="下次运行的工具">{runtime.renderView(TOOL_SELECTION)}</section>
    {execution.state !== 'not-started' && <section aria-label="运行信息">
      <dl>
        <dt>运行身份</dt><dd>{execution.runId}</dd>
        <dt>连接代次</dt><dd>{execution.generation}</dd>
        <dt>检测版本</dt><dd>{execution.detectedVersion}</dd>
        <dt>Node / ACP SDK</dt><dd>{execution.runtime.nodeVersion} / {execution.runtime.acpSdkVersion}</dd>
        <dt>ACP 协议</dt><dd>{execution.protocolVersion ?? '尚未协商'}</dd>
        <dt>Agent 版本</dt><dd>{execution.agentVersion ?? (execution.state === 'starting' ? '尚未返回' : '未报告')}</dd>
        <dt>原生恢复能力</dt><dd>{execution.loadSession === undefined ? '尚未协商' : execution.loadSession ? 'Agent 声明支持；恢复时再次验证' : '不支持'}</dd>
        <dt>子进程环境</dt><dd>仅 {execution.environment.names.join('、')}，不继承 Host 环境</dd>
      </dl>
      {execution.reason && <p role="status">{execution.reason}</p>}
      {['starting', 'ready', 'stopping'].includes(execution.state) && <p>当前 Run 持有工作区写入权。关闭浏览器不会结束运行。</p>}
      {execution.state === 'unknown' && <p>工作区保持阻塞；请通过本地维护核查，不能根据旧 PID 或超时解除。</p>}
      <p>结束运行将停止受管进程与登记任务后释放占用；下次启动会创建新的原生会话。此处不自动休眠。</p>
    </section>}
    <section aria-label="会话信息"><dl>
      <dt>Agent</dt><dd>{session.providerLabel} <small>({session.profile.providerId})</small></dd>
      <dt>配置</dt><dd>{session.profile.name} · 版本 {session.profile.revision}</dd>
      <dt>真实目录</dt><dd className={css.path}>{session.workspace.directory}</dd>
      <dt>会话身份</dt><dd className={css.path}>{session.id}</dd>
    </dl>
    <p>工作区占用用于协调可信 Agent 和插件，不构成操作系统安全沙箱。</p></section>
    <details><summary>创建时的配置选择</summary><dl><dt>Provider 定义</dt><dd>{session.profile.providerDefinitionVersion}</dd><dt>版本要求</dt><dd>{session.profile.versionRequirement}</dd><dt>参数</dt><dd><pre>{JSON.stringify(session.profile.parameters, null, 2)}</pre></dd><dt>认证方式</dt><dd>{session.profile.authentication}</dd></dl></details>
    <footer><button type="button" onClick={close}>关闭</button></footer>
  </dialog>;
}

export function SessionMenuActions({ runtime }: ViewProps) {
  const { sessionId, creatingSession } = useSelection();
  if (!sessionId || (creatingSession && runtime.bootstrap.ui.providers[SESSION_CREATE] === 'sessions:create')) return null;
  return <>{runtime.renderView('aork.sessions.actions@1')}</>;
}
