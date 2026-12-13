/** The Session view: deepseek-harness's conversation (ui-conversation ConversationRoot and
 * ui-chat ChatView, MIT) — the reading column with every Turn, the composer seated at its foot,
 * and between them what takes the composer over or stands above it. The centre follows the latest
 * content while the reader is at the bottom, and offers to take them back when they scroll up. */
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ViewProps } from '@aork/sdk/client';
import { readWorkbenchSelection, withWorkbenchSelection } from '@aork/contracts/workspace';
import { SESSION_COMPOSER, SESSION_CREATE, SESSION_MESSAGES, SESSION_TOOLS, isTurnRunning, replyPageSchema } from '@aork/contracts/session';
import type { SessionEntry, ReplyPage } from '@aork/contracts/session';
import { INTERACTION_CARDS } from '@aork/contracts/interaction';
import { INPUT_CARDS } from '@aork/contracts/structured-input';
import { TOOL_SELECTION } from '@aork/contracts/tools';
import { conversationDisplaySchema, defaultConversationDisplay, WORKBENCH_REOPEN_REPLY, WORKBENCH_REOPEN_SESSION, type ReopenSessionRequest } from '@aork/contracts/workbench';
import { AgentProcess } from './agent-process.js';
import { ArrowDownIcon, Markdown } from './kit/index.js';
import { PendingTurn, renderToolCopy, ToolReportContent, ToolReportStatus, TurnView } from './turn.js';
import { WorkDisclosures } from './work-disclosure.js';
import { buildTimeline, distinctWorkflowRuns, isWorkflowReport, workflowConnectionLost } from './timeline-model.js';
import { WorkflowRow } from './workflow.js';
import { useTranscriptWindow } from './transcript-window.js';
import { scrollToReply, useTranscriptFollow } from './transcript-follow.js';
import { Linkage, HandoffModalHost } from './handoff.js';
import { ReconciliationPanel } from './reconciliation.js';
import { processLabel, useRunControl } from './run-control.js';
import { retryFirstSend, takeBackFirstSend } from './first-send.js';
import { runStatusText, sessionTitle, useSelection, useSessions, useTimeline } from './data.js';
import { ForkReplyButton } from './fork-reply.js';
import { ForkIcon } from './icons.js';
import { SessionAgent } from './session-agent.js';
import { selectSession, useSessionManagement } from './session-management.js';
import css from './conversation.module.css';

/** The composer seat's live height, written onto the detail root as `--aork-composer-height`
 * before the first paint and on every seat resize: the queue panel and takeover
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

const readTrackerContract = 'aork.workbench.read-tracker@1';
type ReadCheck = { activityId: string; attempt: number };

/** The reading column: every Turn in order, the first message while it waits, and the Agent's live line. */
export function Messages({ runtime, context }: ViewProps) {
  const { sessionId, replyId } = useSelection();
  const identity = runtime.bootstrap.access.identity ?? '';
  const messageContext = context as { mode?: unknown; revealReply?: (target: HTMLElement) => void; readCheck?: ReadCheck } | undefined;
  const { timeline, error } = useTranscriptWindow(runtime, sessionId, replyId, messageContext?.readCheck?.attempt);
  const visibleTimelineId = timeline?.sessionId;
  const [openedTimelineId, setOpenedTimelineId] = useState<string>();
  const [replyNavigation, setReplyNavigation] = useState({ id: replyId, landed: false });
  if (replyNavigation.id !== replyId) setReplyNavigation({ id: replyId, landed: false });
  useLayoutEffect(() => { setOpenedTimelineId(visibleTimelineId); }, [visibleTimelineId]);
  const landReply = useCallback((id: string) => {
    setReplyNavigation(current => current.id === id && !current.landed ? { id, landed: true } : current);
  }, []);
  const { overview, projection, error: queryError } = useSessions(runtime, sessionId);
  const entry = overview?.sessions.find(item => item.session.id === sessionId);
  const execution = projection?.sessions.find(item => item.session.id === sessionId)?.execution;
  const { pending, state, canStart, sessionOpen } = useRunControl(runtime, sessionId ?? '', entry, queryError);
  const { turns, completedReplies } = useMemo(() => ({
    turns: timeline ? buildTimeline(timeline, execution) : [],
    completedReplies: new Map(timeline?.completedReplies.map(reply => [reply.turnId, reply])),
  }), [timeline, execution]);
  const forkSessionId = entry?.environment.directory.status === 'available' ? entry.session.id : undefined;
  const first = pending.first;
  const selectedTurn = turns.find(turn => turn.turn.id === replyId);
  const usesBuiltinReadTracker = runtime.bootstrap.ui.providers[readTrackerContract] === 'workbench:read-tracker';
  const canRevealFinalBlock = usesBuiltinReadTracker && replyId && completedReplies.has(replyId) &&
    selectedTurn?.blocks.some(block => block.kind === 'assistant' && block.text.trim());
  const revealReply = typeof messageContext?.revealReply === 'function' ? messageContext.revealReply : scrollToReply;
  // The transcript can initially be at the tail while a linked reply is still loading.
  const canTrackTimeline = !replyId || replyNavigation.landed;
  const savedReply = replyId && sessionId && (timeline || error) && !canRevealFinalBlock
    ? <SelectedReply key={replyId} runtime={runtime} sessionId={sessionId} activityId={replyId}
      canFork={Boolean(forkSessionId)} revealReply={revealReply} onLand={landReply} /> : undefined;
  const display = conversationDisplaySchema.safeParse(messageContext?.mode);
  const mode = display.success ? display.data : defaultConversationDisplay;
  const transcript = <section className={css.flow} aria-label="会话消息" aria-live="polite">
    {error && <p role="alert" className={css.error}>{error}</p>}
    {!timeline && !error && <p role="status" className={css.note}>正在读取对话…</p>}
    {timeline && !turns.length && !first && <div className={css.empty} data-session-empty><h3>从一个任务开始</h3><p>在下方描述你想完成的工作，Agent 会在这里回复。</p></div>}
    {!selectedTurn && savedReply}
    {turns.map(turn => {
      const reply = turn.turn.sessionId === sessionId && turn.turn.state === 'completed'
        ? completedReplies.get(turn.turn.id)
        : undefined;
      // Keep assistant spans mounted through completion. The built-in tracker watches the final
      // answer itself so seeing only the work summary cannot clear its unread state.
      const trackFinalReply = (content: ReactNode, final: boolean) => {
        if (canRevealFinalBlock && final && reply && turn === selectedTurn) {
          return <ReplyAnchor key={reply.activityId} activityId={reply.activityId} ready revealReply={revealReply} onLand={landReply}>
            {runtime.renderView(readTrackerContract, {
              sessionId: turn.turn.sessionId,
              activityId: reply.activityId,
              content: <article aria-label="选中的完成回复">{content}</article>,
            })}
          </ReplyAnchor>;
        }
        if (!usesBuiltinReadTracker && (!final || !reply || !canTrackTimeline)) return content;
        const tracked = runtime.renderView(readTrackerContract, {
          sessionId: turn.turn.sessionId,
          activityId: reply?.activityId ?? turn.turn.id,
          content,
          ...(usesBuiltinReadTracker ? { enabled: final && reply !== undefined && canTrackTimeline } : {}),
        });
        // A manually unread reply may already have a completed tracker in this view.
        const check = messageContext?.readCheck;
        return final && check && check.activityId === reply?.activityId
          ? <Fragment key={check.attempt}>{tracked}</Fragment> : tracked;
      };
      return <TurnView key={turn.turn.id} runtime={runtime} turn={turn} mode={mode} trackFinalReply={trackFinalReply}
        recoveryProfile={turn === turns.at(-1) && !turn.turn.inherited && entry?.session.status === 'open'
          && turn.turn.sessionId === entry.session.id ? entry.session.profile : undefined}
        savedReply={turn === selectedTurn ? savedReply : undefined}
        revealNewBlocks={visibleTimelineId !== undefined && visibleTimelineId === openedTimelineId}
        workflowConnectionLost={workflowConnectionLost(turn.turn, execution)}
        forkSessionId={forkSessionId} workspaceDirectory={entry?.session.workspace.directory} />;
    })}
    {first && <PendingTurn text={first.text} status={({ starting: '正在启动 Agent…', configuring: '正在应用所选的模式与选项…', sending: '正在发送…' } as Record<string, string>)[pending.stage] ?? '等待发送…'} error={pending.error || undefined}
      actions={pending.error ? <>
        {execution?.state === 'unknown'
          ? <button type="button" onClick={() => dispatchEvent(new CustomEvent('aork:session-details', { detail: { sessionId } }))}>核对运行</button>
          : <button type="button" disabled={state === 'ready' ? !sessionOpen : !canStart}
            onClick={() => { if (navigator.onLine) retryFirstSend(identity, sessionId!, state === 'stopped'); }}>
            {first.paused && execution?.state === 'ready' ? '发送这条消息' : '重试启动'}
          </button>}
        <button type="button" onClick={() => takeBackFirstSend(identity, sessionId!)}>编辑消息</button>
      </> : undefined} />}
  </section>;
  return <WorkDisclosures key={`${identity}:${sessionId}`} identity={identity} sessionId={sessionId}>{transcript}</WorkDisclosures>;
}

function ReplyAnchor({ activityId, ready, revealReply, onLand, children }: {
  activityId: string; ready: boolean; revealReply(target: HTMLElement): void; onLand(id: string): void; children: ReactNode;
}) {
  const [openCount, setOpenCount] = useState(0);
  const replyView = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!ready || !replyView.current) return;
    revealReply(replyView.current);
    onLand(activityId);
  }, [activityId, onLand, openCount, ready, revealReply]);
  useEffect(() => {
    const reopen = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== activityId) return;
      setOpenCount(count => count + 1);
    };
    addEventListener(WORKBENCH_REOPEN_REPLY, reopen);
    return () => removeEventListener(WORKBENCH_REOPEN_REPLY, reopen);
  }, [activityId]);
  return <div ref={replyView} className={css.linkedReply}><Fragment key={openCount}>{children}</Fragment></div>;
}

/** A linked reply may have been compacted out of the timeline snapshot. Load its saved pages in place. */
function SelectedReply({ runtime, sessionId, activityId, canFork, revealReply, onLand }: ViewProps & {
  sessionId: string; activityId: string; canFork: boolean; revealReply(target: HTMLElement): void; onLand(id: string): void;
}) {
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
  // The built-in tracker can acknowledge an explicitly opened reply as soon as its first page is visible.
  // Independent tracker providers still receive the complete content promised by their contract.
  const usesBuiltinReadTracker = runtime.bootstrap.ui.providers[readTrackerContract] === 'workbench:read-tracker';
  const canTrack = page && !error && (usesBuiltinReadTracker || !page.next);
  return <ReplyAnchor activityId={activityId} ready={Boolean(page || error)} revealReply={revealReply} onLand={onLand}>
    {error && <p role="alert" className={css.error}>{error}</p>}
    {!page && !error && <p role="status" className={css.note}>正在读取回复…</p>}
    {canTrack ? runtime.renderView(readTrackerContract, { sessionId, activityId, content }) : content}
    {page?.next && <button type="button" onClick={() => setAfter(page.next!)}>展开后续回复内容</button>}
    {canFork && !error && page && messages.some(message => message.text.trim()) &&
      <ForkReplyButton runtime={runtime} sessionId={sessionId} turnId={page.turnId} />}
  </ReplyAnchor>;
}

/** The reports of a Session as one list, for a messages view that does not draw them itself. */
export function Tools({ runtime, context }: ViewProps) {
  const { sessionId } = useSelection(); const { timeline, error } = useTimeline(runtime, sessionId);
  const { overview } = useSessions(runtime, sessionId);
  if (!error && !timeline?.tools.length) return null;
  const execution = overview?.sessions.find(entry => entry.session.id === sessionId)?.execution;
  const turns = new Map(timeline?.turns.map(turn => [turn.id, turn]));
  const identity = runtime.bootstrap.access.identity ?? '';
  const display = conversationDisplaySchema.safeParse((context as { mode?: unknown } | undefined)?.mode);
  return <WorkDisclosures key={`${identity}:${sessionId}`} identity={identity} sessionId={sessionId}><section className={css.tools} aria-label="工具报告">
    <h3>工具报告</h3>
    {error && <p role="alert">{error}</p>}
    {timeline && distinctWorkflowRuns(timeline.tools).map(tool => {
      const key = `${tool.turnId}:${tool.toolCallId}`;
      const turn = turns.get(tool.turnId);
      const turnRunning = turn !== undefined && isTurnRunning(turn);
      return isWorkflowReport(tool) ? <WorkflowRow key={key} runtime={runtime} sessionId={timeline.sessionId} tool={tool}
        mode={display.success ? display.data : defaultConversationDisplay} turnRunning={turnRunning}
        connectionLost={workflowConnectionLost(turn, execution)} renderCopy={renderToolCopy} /> :
        <div key={key} className={css.toolLine} data-tool-status={tool.status}>
          <span>{tool.title}</span><ToolReportStatus status={tool.status} active={turnRunning} />
          {(tool.input || tool.text || tool.output?.length || tool.outputTruncated) && <div className={css.toolLineBody}><ToolReportContent tool={tool} /></div>}
        </div>;
    })}
  </section></WorkDisclosures>;
}

export function Detail(props: ViewProps) {
  const chosen = useSelection();
  return <SessionDetail key={`${chosen.workspaceId}:${chosen.sessionId}`} {...props} chosen={chosen} />;
}

function SessionDetail({ runtime, context, chosen }: ViewProps & { chosen: ReturnType<typeof readWorkbenchSelection> }) {
  const { overview, error, projectionError, environmentError } = useSessions(runtime, chosen.sessionId);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const management = useSessionManagement(runtime);
  const follow = useTranscriptFollow();
  const [readCheck, setReadCheck] = useState<ReadCheck>();
  const watchSeat = useComposerHeight();
  const { sessionId } = chosen;
  const { jump } = follow;
  const showsTranscript = context !== 'header' && context !== 'menu';
  useEffect(() => {
    if (!showsTranscript) return;
    const reopen = (event: Event) => {
      const request = (event as CustomEvent<ReopenSessionRequest>).detail;
      if (request?.sessionId !== sessionId) return;
      const { activityId } = request;
      jump();
      if (activityId) setReadCheck(previous => ({ activityId, attempt: (previous?.attempt ?? 0) + 1 }));
    };
    addEventListener(WORKBENCH_REOPEN_SESSION, reopen);
    return () => removeEventListener(WORKBENCH_REOPEN_SESSION, reopen);
  }, [sessionId, jump, showsTranscript]);
  useEffect(() => {
    if (!showsTranscript) return;
    const open = (event: Event) => { if ((event as CustomEvent<{ sessionId?: string }>).detail?.sessionId === sessionId) setDetailsOpen(true); };
    addEventListener('aork:session-details', open); return () => removeEventListener('aork:session-details', open);
  }, [sessionId, showsTranscript]);
  const entry = overview?.sessions.find(item => item.session.id === sessionId); const session = entry?.session;
  if (context === 'menu' && (!overview || !session || !entry)) return null;
  if (context === 'header' && (!overview || !session || !entry)) return <span>会话</span>;
  if (error && !overview) return <div className={css.detail}><p role="alert">{error}</p></div>;
  if (!overview) return <div className={css.detail}><p role="status">正在加载会话…</p></div>;
  if (!session || !entry) return <div className={css.detail}><h2>会话不可用</h2><p>此身份无法访问所选会话，或会话不存在。</p></div>;
  if (context === 'header' && (session.workspaceId !== chosen.workspaceId)) return <span>会话环境待确认</span>;
  if (session.workspaceId !== chosen.workspaceId) return <div className={css.detail}><h2>会话与所选环境不匹配</h2><button onClick={() => { location.hash = withWorkbenchSelection(location.hash, { workspaceId: session.workspaceId }); }}>打开会话所属工作区</button></div>;
  const state = entry.execution.state;
  const archived = session.status === 'archived';
  const processControls = <AgentProcess runtime={runtime} entry={entry} queryError={error} stale={Boolean(projectionError)} menu={context === 'menu'} />;
  const header = <div className={css.header} data-session-header>
    <span className={css.crumb} title={session.workspace.name}>{session.workspace.name}</span>
    <span aria-hidden="true">/</span>
    <h2 title={sessionTitle(session)}>{sessionTitle(session)}</h2>
    <SessionAgent runtime={runtime} session={session}
      sessionOpen={session.status === 'open' && entry.environment.status === 'open' && entry.environment.directory.status === 'available' && !error} />
    {processControls}
  </div>;
  if (context === 'header') return header;
  if (context === 'menu') return <>
    {processControls}
    {!archived && <button onClick={() => setHandoffOpen(true)}>交接到新会话…</button>}
    {management.items(entry).map(item => <button key={item.id} type="button" disabled={item.disabled} title={item.title}
      onClick={item.run}>{item.label}</button>)}
    {/* The menu items belong to their own actions instance: it asks the mounted detail over the
      same aork:session-details channel the 核对运行 control uses, since its own state renders nowhere. */}
    <button onClick={() => dispatchEvent(new CustomEvent('aork:session-details', { detail: { sessionId: session.id } }))}>会话与运行详情…</button>
    {management.feedback}
    {management.dialog}
    {handoffOpen && <HandoffModalHost runtime={runtime} sourceSessionId={session.id} close={() => setHandoffOpen(false)} busy={false} />}
  </>;
  const embedded = Boolean(context && typeof context === 'object' && 'embedded' in context);
  const mode = (context as { mode?: unknown } | undefined)?.mode;
  // The built-in messages view draws reports where they happened; any other one gets the list beside it.
  const inlineTools = runtime.bootstrap.ui.providers[SESSION_MESSAGES] === 'sessions:messages';
  const lostDirectory = entry.environment.directory.status !== 'available';
  const forkSource = overview.sessions.find(item => item.session.id === session.forkedFrom?.sessionId)?.session;
  const forkChildren = overview.sessions.filter(item => item.session.forkedFrom?.sessionId === session.id);
  return <section className={`${css.detail}${embedded ? ` ${css.embedded}` : ''}`} aria-label="会话详情">
    {!embedded && <div className={css.localHeader}>{header}</div>}
    <div className={css.scrollBody} ref={follow.body} data-following-tail={!follow.away || undefined} tabIndex={embedded ? 0 : undefined} aria-label={embedded ? '会话记录' : undefined} role={embedded ? 'region' : undefined}>
      <div className={css.column} data-conversation-column>
        <div className={css.notices}>
          {projectionError && <p role="alert" className={css.error}>会话状态更新失败，已保存历史仍可查看；等待重新同步。{projectionError}</p>}
          {environmentError && <p role="alert" className={css.error}>工作区状态检查失败，保留上次观察结果；启动和发送暂不可用。{environmentError}</p>}
          {entry.environment.status !== 'open' && <p role="status" className={css.notice}>工作区不可用。</p>}
          {lostDirectory && <p role="status" className={css.notice}>目录不可用；历史仍保留，启动前须重新验证工作区。</p>}
          {archived && <div className={`${css.notice} ${css.sessionNotice}`}>
            <button type="button" disabled={management.busy} onClick={() => void management.restore(session)}>恢复会话</button>
            <button type="button" disabled={management.busy} onClick={() => management.requestDelete(session)}>删除会话…</button>
            {management.feedback}
          </div>}
          {session.forkedFrom && <div className={`${css.notice} ${css.sessionNotice}`}>
            <ForkIcon /><span>分叉自</span>
            {forkSource ? <button type="button" onClick={() => selectSession(forkSource)}>{sessionTitle(forkSource)}</button>
              : <span>{session.forkedFrom.sessionId.slice(0, 8)}</span>}
            {session.forkedFrom.contextTruncated && <span>继续对话时会带入最近的上下文</span>}
          </div>}
          {forkChildren.length > 0 && <div className={`${css.notice} ${css.sessionNotice}`}>
            <ForkIcon /><span>分叉会话</span>
            {forkChildren.map(item => <button key={item.session.id} type="button" onClick={() => selectSession(item.session)}>{sessionTitle(item.session)}</button>)}
          </div>}
          {(session.linkedFrom || entry.linkedTo.length > 0) && <Linkage runtime={runtime} session={session} ready={state === 'ready'} workspaceOpen={entry.environment.status === 'open'} linkedTo={entry.linkedTo} />}
        </div>
        {runtime.renderView(SESSION_MESSAGES, inlineTools ? { mode, revealReply: follow.revealReply, readCheck } : undefined)}
        {!inlineTools && runtime.renderView(SESSION_TOOLS, runtime.bootstrap.ui.providers[SESSION_TOOLS] === 'sessions:tools' ? { mode } : undefined)}
        <div className={css.notices}>
          {/* An uncertain Run blocks the Workspace: its check is the one thing to do here. */}
          {/* The reconciliation outcome stays readable after the check stops the Run: the panel
              hides itself when no check record exists, so ordinary stopped Sessions show nothing. */}
          {(state === 'unknown' || state === 'stopped') && <ReconciliationPanel key={entry.execution.runId} runtime={runtime} runId={entry.execution.runId} state={state} />}
        </div>
      </div>
      {!archived && <div className={css.composerSeat} ref={watchSeat} role="region" aria-label="会话输入">
        {/* What waits for the reader's own answer takes the composer over from above it (dsh's approval takeover). */}
        {runtime.renderView(INTERACTION_CARDS)}
        {runtime.renderView(INPUT_CARDS)}
        {runtime.renderView(SESSION_COMPOSER, runtime.bootstrap.ui.providers[SESSION_COMPOSER] === 'sessions:composer' ? { mode } : undefined)}
      </div>}
    </div>
    {follow.away && <button type="button" className={css.jump} aria-label="回到底部" title="回到底部" onClick={follow.jump}><ArrowDownIcon size={16} /></button>}
    {detailsOpen && <DetailsDialog runtime={runtime} entry={entry} close={() => setDetailsOpen(false)} />}
    {management.dialog}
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
        <dt>Agent 进程</dt><dd>{processLabel(entry)}</dd>
        {execution.processIdentity && <><dt>{execution.state === 'ready' ? '进程 PID' : '记录的 PID'}</dt><dd>{execution.processIdentity.pid}</dd></>}
        <dt>运行身份</dt><dd>{execution.runId}</dd>
        <dt>连接代次</dt><dd>{execution.generation}</dd>
        <dt>检测版本</dt><dd>{execution.detectedVersion}</dd>
        <dt>Node / ACP SDK</dt><dd>{execution.runtime.nodeVersion} / {execution.runtime.acpSdkVersion}</dd>
        <dt>ACP 协议</dt><dd>{execution.protocolVersion ?? '尚未协商'}</dd>
        <dt>Agent 版本</dt><dd>{execution.agentVersion ?? (execution.state === 'starting' ? '尚未返回' : '未报告')}</dd>
        <dt>子进程环境</dt><dd>仅 {execution.environment.names.join('、')}，不继承 Host 环境</dd>
      </dl>
      {execution.reason && <p role="status">{runStatusText(execution.reason)}</p>}
      {['starting', 'ready', 'stopping'].includes(execution.state) && <p>关闭浏览器后，当前 Run 会继续运行。</p>}
      {execution.state === 'unknown' && <p>工作区保持阻塞；请通过本地维护核查，不能根据旧 PID 或超时解除。</p>}
      <p>结束运行会停止此 Run 的进程和任务。可以重新连接 Agent，或直接发送下一条消息。</p>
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
