/** One Turn as it reads (deepseek-harness's ui-chat — MessageItem, ChatGroupSeat, ReasoningRow —
 * its ui-tool ToolRow and AskQuestionCard, MIT; and ZCode's todo and agent tool blocks,
 * Apache-2.0): the reader's message on the right, then the Agent's process — reasoning, tools,
 * the task list, subagents, questions — grouped under one line, then its reply. A running Turn
 * shows its process expanded; once it settles the group folds to 「工作了 N 秒」. */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Turn } from '@aork/contracts/session';
import type { UiRuntime } from '@aork/sdk/client';
import { DisclosureRow, Markdown, Tag, TextShimmer } from './kit/index.js';
import { AgentIcon, ArrowRightIcon, CheckIcon, ChecklistIcon, ChevronDownIcon, ChevronUpIcon, CircleCheckIcon, CircleIcon, CopyIcon, EditIcon, GlobeIcon, QuestionIcon, ReadIcon, SearchIcon, SlidersIcon, SparkleIcon, TerminalIcon, ThinkIcon } from './kit/index.js';
import { AttachmentList } from './attachments.js';
import { TurnDetails } from './turn-detail.js';
import type { Block, ProcessItem, TurnNode } from './timeline-model.js';
import { planProgress } from './timeline-model.js';
import { TaskList } from './dock.js';
import css from './turn.module.css';

export const turnLabels: Record<TurnNode['turn']['state'], string> = { accepted: '排队中', queued: '排队中', removed: '已移除', dispatching: '正在发送', running: '执行中', cancelling: '取消中', completed: '已完成', cancelled: '已取消', failed: '执行失败', delivery_unknown: '交付结果未知', interrupted: '执行已中断' };
const unsettled = new Set<TurnNode['turn']['state']>(['failed', 'interrupted', 'delivery_unknown', 'cancelled']);

function firstLine(text: string, limit: number): string {
  const line = text.split('\n').find(value => value.trim() !== '')?.trim() ?? '';
  return Array.from(line).slice(0, limit).join('');
}
/** The glyph of one process row: by what it is, then by the tool's kind. */
function iconFor(item: ProcessItem): ReactNode {
  if (item.kind === 'thought') return <ThinkIcon size={14} />;
  if (item.kind === 'plan') return <ChecklistIcon size={14} />;
  if (item.kind === 'subagent') return <AgentIcon size={14} />;
  if (item.kind === 'question') return <QuestionIcon size={14} />;
  const icons: Record<string, ReactNode> = { read: <ReadIcon size={14} />, search: <SearchIcon size={14} />, edit: <EditIcon size={14} />, delete: <EditIcon size={14} />, move: <EditIcon size={14} />, execute: <TerminalIcon size={14} />, fetch: <GlobeIcon size={14} />, think: <ThinkIcon size={14} />, switch_mode: <SlidersIcon size={14} /> };
  return icons[item.tool.kind ?? ''] ?? <SparkleIcon size={14} />;
}
/** What a running group is doing right now, in dsh's "Reading files" form, and the one detail under it.
 * Rows run with their own records now, so between the last tool's completion and the reply's first
 * chunk no row runs: the live line falls back to the last non-thought item instead of flashing
 * 「思考中」 over a finished call (its in-progress wording reads better than a rewind). */
function liveTitle(items: readonly ProcessItem[]): { label: string; detail: string } {
  const last = items.findLast(item => item.running) ?? items.findLast(item => item.kind !== 'thought');
  if (!last || last.kind === 'thought') return { label: '思考中', detail: '' };
  if (last.kind === 'plan') return { label: '执行任务', detail: '' };
  if (last.kind === 'question') return { label: '等待你的回答', detail: last.tool.title };
  if (last.kind === 'subagent') return { label: '子代理正在工作', detail: last.tool.detail?.kind === 'subagent' ? last.tool.detail.name : '' };
  const verbs: Record<string, string> = { read: '正在读取', search: '正在搜索', edit: '正在修改', delete: '正在删除', move: '正在移动', execute: '正在运行命令', fetch: '正在访问网页', think: '思考中', switch_mode: '正在切换模式' };
  return { label: verbs[last.tool.kind ?? ''] ?? '正在调用工具', detail: firstLine(last.tool.title, 160) };
}

function ReasoningRow({ item }: { item: Extract<ProcessItem, { kind: 'thought' }> }) {
  const [open, setOpen] = useState(false);
  const preview = firstLine(item.text.replaceAll('**', ''), 140);
  return <div className={css.thought} data-state={item.running ? 'running' : 'ok'} data-expanded={open || undefined} data-preview={preview !== '' || undefined}>
    {item.running && <span className={css.hidden} role="status">思考中</span>}
    <DisclosureRow rowClassName={css.row} leadingClassName={css.leading} titleClassName={css.weakTitle} icon={<ThinkIcon size={14} />} title="思考" running={item.running} open={open} expandable expandOnRowClick onToggle={() => setOpen(value => !value)}
      collapsedContent={<><span className={css.dot} data-shimmer-decoration aria-hidden /><span className={css.summary} data-streaming={item.running || undefined}><TextShimmer>{preview}</TextShimmer></span></>}>
      <div className={css.thoughtBody}><Markdown text={item.text} streaming={item.running} /></div>
    </DisclosureRow>
  </div>;
}

function PlanRow({ item }: { item: Extract<ProcessItem, { kind: 'plan' }> }) {
  const [open, setOpen] = useState(false);
  const detail = item.tool.detail;
  if (detail?.kind !== 'plan') return null;
  const progress = planProgress(detail.entries);
  return <div className={css.report} data-tool="plan" data-state={item.running ? 'running' : 'ok'} data-expanded={open || undefined}>
    <DisclosureRow rowClassName={css.row} leadingClassName={css.leading} titleClassName={css.weakTitle} icon={<ChecklistIcon size={14} />} title="任务" running={item.running} open={open} expandable={detail.entries.length > 0} expandOnRowClick onToggle={() => setOpen(value => !value)}
      collapsedContent={<><span className={css.dot} data-shimmer-decoration aria-hidden /><span className={css.summary}><TextShimmer>{progress.done}/{detail.entries.length} 已完成{progress.active ? ` · ${firstLine(progress.active, 80)}` : ''}</TextShimmer></span></>}>
      <TaskList entries={detail.entries} />
    </DisclosureRow>
  </div>;
}

function SubagentRow({ item }: { item: Extract<ProcessItem, { kind: 'subagent' }> }) {
  const [open, setOpen] = useState(false);
  const tool = item.tool; const detail = tool.detail;
  if (detail?.kind !== 'subagent') return null;
  const expandable = Boolean(detail.prompt || detail.result);
  // The subagent's own lifecycle is its parent tool's: done when the call completed, failed when it failed.
  const state = tool.status === 'failed' ? 'error' : item.running ? 'running' : 'ok';
  return <div className={`${css.report} ${css.subagent}`} data-tool="subagent" data-state={state} data-background={detail.background || undefined}>
    <DisclosureRow rowClassName={css.row} leadingClassName={css.leading} titleClassName={css.subagentTitle} icon={<span className={css.avatar} aria-hidden="true"><AgentIcon size={14} /></span>} title={detail.name} running={item.running} open={open} expandable={expandable} expandOnRowClick onToggle={() => setOpen(value => !value)}
      collapsedContent={<><span className={css.dot} data-shimmer-decoration aria-hidden /><span className={css.summary}><TextShimmer>{detail.description ?? firstLine(detail.prompt ?? '', 140)}</TextShimmer></span></>}
      headerAccessory={(detail.background || state === 'ok') ? <>{detail.background && <Tag tone="info">后台</Tag>}{state === 'ok' && <CheckIcon size={14} className={css.done} label="已完成" />}</> : undefined}>
      {expandable && <div className={css.subagentBody}>{detail.prompt && <section className={css.card}><h4>交给子代理的任务</h4><Markdown text={detail.prompt} /></section>}{detail.result && <section className={css.card}><h4>子代理的报告</h4><Markdown text={detail.result} /></section>}</div>}
    </DisclosureRow>
  </div>;
}

/** The record of a question the Agent put to the user and what it was answered (dsh AskQuestionCard). */
function QuestionRow({ item }: { item: Extract<ProcessItem, { kind: 'question' }> }) {
  const [open, setOpen] = useState(false);
  const tool = item.tool; const detail = tool.detail;
  if (detail?.kind !== 'question') return null;
  const answers = detail.outcome === 'answered' && detail.answers ? detail.answers : undefined;
  const text = (value: string | number | boolean | string[] | undefined) => value === undefined ? '' : Array.isArray(value) ? value.join('、') : String(value);
  const first = answers ? Object.values(answers).map(text).find(value => value.trim() !== '') : undefined;
  // The question itself is the thing that runs: once the reader has answered it (or skipped it),
  // the row reads as settled even while its Turn carries on without the answer.
  const running = item.running && detail.outcome === undefined;
  const summary = running ? '等待你的回答…' : detail.outcome === 'answered' ? first ?? '已回答' : detail.outcome === 'declined' ? '已跳过' : '未作答';
  return <div className={`${css.report} ${css.question}`} data-tool="question" data-state={running ? 'running' : 'ok'} data-expanded={open || undefined}>
    <DisclosureRow rowClassName={css.row} leadingClassName={css.leading} titleClassName={css.weakTitle} icon={<QuestionIcon size={14} />} title="向你提问" running={running} open={open} expandable expandOnRowClick onToggle={() => setOpen(value => !value)}
      collapsedContent={<><span className={css.dot} data-shimmer-decoration aria-hidden /><span className={css.summary}><TextShimmer>{summary}</TextShimmer></span></>}>
      <dl className={css.transcript}>
        {Object.entries(detail.schema.properties).map(([name, field]) => <div className={css.transcriptItem} key={name}>
          <dt className={css.transcriptQuestion}>{field.description ?? detail.message}</dt>
          <dd className={css.transcriptAnswer}>{!answers || answers[name] === undefined || text(answers[name]) === '' ? <span className={css.skipped}>{detail.outcome === 'declined' ? '已跳过' : '未回答'}</span> : text(answers[name])}</dd>
        </div>)}
      </dl>
    </DisclosureRow>
  </div>;
}

function ToolReportRow({ item }: { item: Extract<ProcessItem, { kind: 'tool' }> }) {
  const [open, setOpen] = useState(false);
  const tool = item.tool;
  const failed = tool.status === 'failed';
  // A link the reader has to open: the row's title becomes the link itself.
  const link = tool.detail?.kind === 'link' ? tool.detail : undefined;
  const expandable = (Boolean(tool.input) || Boolean(tool.text)) && !link;
  return <div className={css.report} data-tool-kind={tool.kind ?? 'other'} data-tool={tool.name} data-state={failed ? 'error' : item.running ? 'running' : 'ok'}>
    {item.running && <span className={css.hidden} role="status">执行中</span>}
    <DisclosureRow rowClassName={css.row} leadingClassName={css.leading} titleClassName={css.weakTitle} icon={iconFor(item)} title={link ? link.label : tool.title} running={item.running} open={open} expandable={expandable} expandOnRowClick keepContentWhenOpen onToggle={() => setOpen(value => !value)}
      collapsedContent={<>{tool.text && !link && <><span className={css.dot} data-shimmer-decoration aria-hidden /><span className={`${css.summary}${failed ? ` ${css.errorSummary}` : ''}`}><TextShimmer>{firstLine(tool.text, 160)}</TextShimmer></span></>}</>}>
      {link && <p className={css.linkNote}>这个链接需要你在浏览器里打开，Agent 才能继续。</p>}
      {expandable && <>
        {tool.input && <section className={css.card}><h4>输入</h4><pre className={css.io}>{tool.input}</pre></section>}
        {tool.text && <section className={css.card}><h4>输出</h4><pre className={css.io} data-error={failed || undefined}>{tool.text}</pre></section>}
      </>}
    </DisclosureRow>
    {link && <a className={css.link} href={link.url} target="_blank" rel="noreferrer noopener" data-tool-link>{link.label}</a>}
  </div>;
}

function Row({ item }: { item: ProcessItem }) {
  if (item.kind === 'thought') return <ReasoningRow item={item} />;
  if (item.kind === 'plan') return <PlanRow item={item} />;
  if (item.kind === 'subagent') return <SubagentRow item={item} />;
  if (item.kind === 'question') return <QuestionRow item={item} />;
  return <ToolReportRow item={item} />;
}

/** 「工作了 N 秒」: the Turn's own start-to-end span, in the live line's seconds form. Without a
 * recorded end (a Host restart backfilled the state) the group keeps its summary — never the
 * current clock. */
function workedFor(turn: Pick<Turn, 'createdAt' | 'endedAt'>): string | undefined {
  if (!turn.endedAt) return undefined;
  const seconds = Math.max(0, Math.round((Date.parse(turn.endedAt) - Date.parse(turn.createdAt)) / 1000));
  const duration = seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `工作了 ${duration}`;
}

/** A group of process rows under one line (dsh ChatGroupSeat): the activity glyph, which becomes a
 * chevron under the pointer; what is happening now, or how long the Turn worked; the rows when open. */
export function ProcessGroup({ block, turn }: { block: Extract<Block, { kind: 'process' }>; turn: Turn }) {
  // A running group stays open; on its Turn's running→settled transition it folds, and the
  // reader's own expand and collapse keep working from there.
  const [open, setOpen] = useState(block.running);
  const wasRunning = useRef(block.running);
  useEffect(() => {
    if (block.running) { wasRunning.current = true; setOpen(true); return; }
    if (wasRunning.current) { wasRunning.current = false; setOpen(false); }
  }, [block.running]);
  const running = block.running;
  const lastRunning = block.items.findLast(item => item.running);
  const live = useMemo(() => liveTitle(block.items), [block.items]);
  const title = running ? live.label : workedFor(turn) ?? block.summary;
  return <div className={css.group} data-chat-group data-group-open={open || undefined}>
    {running && <span className={css.hidden} role="status">{live.label}</span>}
    <button type="button" className={css.groupTitle} aria-expanded={open} onClick={event => { event.currentTarget.focus(); setOpen(value => !value); }}>
      <span className={css.groupLeading} aria-hidden="true"><span className={css.groupIcon}>{lastRunning ? iconFor(lastRunning) : iconFor(block.items.at(-1)!)}</span><span className={css.groupChevron}>{open ? <ChevronUpIcon size={14} /> : <ChevronDownIcon size={14} />}</span></span>
      <TextShimmer active={running}><span className={css.groupLabel}>{title}{running && live.detail && <span className={css.groupDetail}> · {firstLine(live.detail, 120)}</span>}</span></TextShimmer>
      {!running && block.items.length > 1 && <span className={css.groupCount}>{block.items.length} 项</span>}
    </button>
    {/* The body stays mounted and folds on the stylesheet's grid track, so the running→settled
       auto-collapse and the reader's own toggles both animate instead of jumping. Folded rows
       leave focus order and the accessibility tree with the group (inert). */}
    <div className={css.groupBody} data-open={open || undefined} inert={!open || undefined}><div className={css.groupItem}><div className={css.groupContent}>{block.items.map(item => <Row key={item.key} item={item} />)}</div></div></div>
  </div>;
}

export function CopyButton({ text, label = '复制' }: { text: string; label?: string | undefined }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  if (!text.trim()) return null;
  // The button stays its 24px icon seat: a check confirms in place instead of the old 「已复制」 text
  // squeezing into it, a red glyph reports a refused copy, and either returns to rest on its own.
  // Each click restarts the one confirmation timer, so rapid clicks never snap back early.
  const confirm = (outcome: 'copied' | 'failed') => { setState(outcome); window.clearTimeout(timer.current); timer.current = window.setTimeout(() => setState('idle'), 1500); };
  return <button type="button" className={css.copy} aria-label={label} title={state === 'failed' ? '复制失败' : label} onClick={() => void navigator.clipboard.writeText(text).then(() => confirm('copied'), () => confirm('failed'))}>{state === 'copied' ? <CheckIcon size={14} className={css.copiedMark} /> : <CopyIcon size={14} className={state === 'failed' ? css.failedMark : undefined} />}</button>;
}

export function TurnView({ runtime, turn, readTracker }: { runtime: UiRuntime; turn: TurnNode; readTracker?: ((content: ReactNode) => ReactNode) | undefined }) {
  const reply = turn.blocks.some(block => block.kind === 'assistant');
  const content = <>{turn.blocks.map(block => block.kind === 'process' ? <ProcessGroup key={block.key} block={block} turn={turn.turn} /> : <div key={block.key} className={css.agent} data-streaming={block.streaming || undefined} aria-label="Agent 回复"><Markdown text={block.text} streaming={block.streaming} /></div>)}</>;
  // A finished reply counts as read only while it is on screen: the workbench's tracker watches it.
  return <article className={css.turn} data-turn-id={turn.turn.id} data-state={turn.turn.state} aria-label={`轮次 ${turn.turn.acceptanceOrder}`}>
    {turn.user && <div className={css.userRow}><div className={css.userStack}>
      {turn.turn.attachments?.length ? <AttachmentList attachments={turn.turn.attachments} /> : null}
      <div className={css.userBubble} aria-label="你的消息"><div className={css.userText}>{turn.user.text}</div></div>
    </div></div>}
    <div className={css.agentColumn}>{turn.turn.state === 'completed' && reply && readTracker ? readTracker(content) : content}</div>
    <footer className={css.tail} data-reveal={turn.turn.state === 'completed' ? 'hover' : undefined}>
      {turn.turn.state !== 'completed' && <span>{turnLabels[turn.turn.state]}</span>}
      {turn.turn.usage && <span>上下文 {turn.turn.usage.used.toLocaleString()} / {turn.turn.usage.size.toLocaleString()}</span>}
      <TurnDetails runtime={runtime} turnId={turn.turn.id} label={`查看完整输入 ${turn.turn.acceptanceOrder}`} />
      {reply && <CopyButton text={turn.blocks.flatMap(block => block.kind === 'assistant' ? [block.text] : []).join('\n\n')} />}
    </footer>
    {turn.turn.reason && unsettled.has(turn.turn.state) && <p className={css.turnError} role="status">{turn.turn.reason}</p>}
    {turn.turn.state === 'delivery_unknown' && <p className={css.turnNote}>无法确认 Agent 是否收到输入。此输入不会自动重发。</p>}
    {turn.turn.state === 'interrupted' && <p className={css.turnNote}>执行连接已中断，已保存的内容仍保留。此输入不会自动重发。</p>}
    {turn.user?.truncated && <p className={css.turnNote}>输入预览已缩略，完整输入见上方「查看完整输入」。</p>}
  </article>;
}

/** The reader's first message while its Agent starts: shown at once, sent once the Agent is ready. */
export function PendingTurn({ text, status, error, actions }: { text: string; status: string; error?: string | undefined; actions?: ReactNode }) {
  return <article className={`${css.turn} ${css.pending}`} data-turn-pending aria-label="等待发送的消息">
    <div className={css.userRow}><div className={css.userStack}><div className={`${css.userBubble} ${css.pendingBubble}`} aria-label="你的消息"><div className={css.userText}>{text}</div></div></div></div>
    <p className={css.pendingStatus} role={error ? 'alert' : 'status'}>{error ? <span className={css.errorSummary}>{error}</span> : status}</p>
    {actions && <div className={css.pendingActions}>{actions}</div>}
  </article>;
}
