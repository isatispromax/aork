/** Aork's timeline, using ZCode's conversation bubble and work summary layout (Apache-2.0)
 * with the existing deepseek-harness reasoning, tool and question disclosures (MIT). */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ToolDisplay, Turn } from '@aork/contracts/session';
import type { ConversationDisplayMode } from '@aork/contracts/workbench';
import { AGENT_SETTINGS_SECTIONS, type UiRuntime } from '@aork/sdk/client';
import { formatPromptAuthenticationError, isCodeBuddyProvider, type AgentProfile } from '@aork/contracts/agent';
import { DisclosureRow, Markdown, TextShimmer } from './kit/index.js';
import { AgentIcon, CheckIcon, ChecklistIcon, ChevronDownIcon, ChevronRightIcon, ChevronUpIcon, CopyIcon, EditIcon, GlobeIcon, QuestionIcon, ReadIcon, SearchIcon, SlidersIcon, SparkleIcon, TaijiIcon, TerminalIcon } from './kit/index.js';
import { AttachmentList } from './attachments.js';
import { SubagentRow, type SubagentContext } from './subagent.js';
import { ToolOutputContent } from './tool-output.js';
import { TurnFileSummary } from './turn-file-summary.js';
import type { Block, ProcessItem, TurnNode } from './timeline-model.js';
import { planProgress, streamingThoughtLine } from './timeline-model.js';
import { TaskList } from './dock.js';
import { ForkReplyButton } from './fork-reply.js';
import { useWorkDisclosure } from './work-disclosure.js';
import { WorkflowRow } from './workflow.js';
import css from './turn.module.css';

export const turnLabels: Record<TurnNode['turn']['state'], string> = { accepted: '排队中', queued: '排队中', removed: '已移除', dispatching: '正在发送', running: '执行中', cancelling: '取消中', completed: '已完成', cancelled: '已取消', failed: '执行失败', delivery_unknown: '交付结果未知', interrupted: '执行已中断' };
const unsettled = new Set<TurnNode['turn']['state']>(['failed', 'interrupted', 'delivery_unknown', 'cancelled']);
const contextNumber = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const userPreviewHeight = 120;
const groupedToolKinds = new Set(['read', 'search', 'edit', 'delete', 'move', 'execute', 'fetch', 'think']);

function formatContextTokens(tokens: number): string {
  return contextNumber.format(tokens).replace('K', 'k');
}

function previewLine(text: string, limit: number): string {
  const line = text.split(/\r\n?|\n/u).find(line => line.trim() !== '');
  return Array.from(line?.trim() ?? '').slice(0, limit).join('');
}

/** Follow the newest characters without scrolling the surrounding transcript. The inner
 * span grows with the stream, the viewport changes when the reader resizes a panel. */
function StreamingThoughtLine({ text }: { text: string }) {
  const viewport = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const node = viewport.current!;
    const follow = () => {
      const width = node.scrollWidth;
      node.toggleAttribute('data-overflow', width > node.clientWidth + 1);
      node.scrollLeft = width;
    };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(node);
    observer.observe(node.firstElementChild!);
    return () => observer.disconnect();
  }, []);
  return <span ref={viewport} className={css.streamingLine} data-reasoning-streaming-line aria-hidden="true">
    <span>{text}</span>
  </span>;
}
/** The glyph of one process row: by what it is, then by the tool's kind. */
function iconFor(item: ProcessItem, active = false): ReactNode {
  if (item.kind === 'thought' || (item.kind === 'tool' && item.tool.kind === 'think')) return <TaijiIcon active={active} />;
  if (item.kind === 'plan') return <ChecklistIcon size={14} />;
  if (item.kind === 'subagent') return <AgentIcon size={14} />;
  if (item.kind === 'question') return <QuestionIcon size={14} />;
  const icons: Record<string, ReactNode> = { read: <ReadIcon size={14} />, search: <SearchIcon size={14} />, edit: <EditIcon size={14} />, delete: <EditIcon size={14} />, move: <EditIcon size={14} />, execute: <TerminalIcon size={14} />, fetch: <GlobeIcon size={14} />, switch_mode: <SlidersIcon size={14} /> };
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
  return { label: verbs[last.tool.kind ?? ''] ?? '正在调用工具', detail: previewLine(last.tool.title, 160) };
}

interface RowDisclosure {
  open: boolean;
  onToggle(): void;
  streamingPreview?: ReactNode;
}

function ReasoningRow({ item, compact, condensed, open, onToggle, streamingPreview }: RowDisclosure & { item: Extract<ProcessItem, { kind: 'thought' }>; compact: boolean; condensed: boolean }) {
  const preview = item.running || condensed || compact ? '' : previewLine(item.text.replaceAll('**', ''), 140);
  return <div className={css.thought} data-thought data-state={item.running ? 'running' : 'ok'} data-expanded={open || undefined} data-preview={!!(preview || streamingPreview) || undefined}>
    {item.running && <span className={css.hidden} role="status">思考中</span>}
    <DisclosureRow rowClassName={css.row} leadingClassName={css.leading} titleClassName={css.weakTitle} icon={<TaijiIcon active={item.running} />} title="思考" running={item.running} open={open && !!item.text} expandable={!!item.text} expandOnRowClick keepLeadingIcon={item.running} onToggle={onToggle}
      collapsedPreview={streamingPreview}
      collapsedContent={preview && <><span className={css.dot} data-shimmer-decoration aria-hidden /><span className={css.summary}><TextShimmer>{preview}</TextShimmer></span></>}>
      <div className={css.thoughtBody}><Markdown text={item.text} streaming={item.running} /></div>
    </DisclosureRow>
  </div>;
}

function PlanRow({ item, open, onToggle }: RowDisclosure & { item: Extract<ProcessItem, { kind: 'plan' }> }) {
  const detail = item.tool.detail;
  if (detail?.kind !== 'plan') return null;
  const progress = planProgress(detail.entries);
  return <div className={css.report} data-tool="plan" data-state={item.running ? 'running' : 'ok'} data-expanded={open || undefined}>
    <DisclosureRow rowClassName={css.row} leadingClassName={css.leading} titleClassName={css.weakTitle} icon={<ChecklistIcon size={14} />} title="任务" running={item.running} open={open} expandable={detail.entries.length > 0} expandOnRowClick onToggle={onToggle}
      collapsedContent={<><span className={css.dot} data-shimmer-decoration aria-hidden /><span className={css.summary}><TextShimmer>{progress.done}/{detail.entries.length} 已完成{progress.active ? ` · ${previewLine(progress.active, 80)}` : ''}</TextShimmer></span></>}>
      <TaskList entries={detail.entries} />
    </DisclosureRow>
  </div>;
}

/** The record of a question the Agent put to the user and what it was answered (dsh AskQuestionCard). */
function QuestionRow({ item, open, onToggle }: RowDisclosure & { item: Extract<ProcessItem, { kind: 'question' }> }) {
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
    <DisclosureRow rowClassName={css.row} leadingClassName={css.leading} titleClassName={css.weakTitle} icon={<QuestionIcon size={14} />} title="向你提问" running={running} open={open} expandable expandOnRowClick onToggle={onToggle}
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

const toolStatusLabels: Record<ToolDisplay['status'], string> = {
  pending: '等待中',
  in_progress: '执行中',
  completed: '已完成',
  failed: '失败',
};

export function ToolReportStatus({ status, active }: { status: ToolDisplay['status']; active: boolean }) {
  const unsettled = status === 'pending' || status === 'in_progress';
  return <span className={css.toolStatus}
    role={active && unsettled ? 'status' : undefined}
    data-status={active || !unsettled ? status : undefined}>
    {unsettled && !active ? '未完成' : toolStatusLabels[status]}
  </span>;
}

export function ToolReportContent({ tool, active = false }: { tool: ToolDisplay; active?: boolean }) {
  return <div className={css.toolContent}><ToolOutputContent tool={tool} active={active} renderCopy={renderToolCopy} /></div>;
}

function ToolLink({ link }: { link: Extract<ToolDisplay['detail'], { kind: 'link' }> }) {
  return <a className={css.link} href={link.url} target="_blank" rel="noreferrer noopener" data-tool-link>{link.label}</a>;
}

function ToolReportRow({ item, open, onToggle, condensed, streamingPreview }: RowDisclosure & { item: Extract<ProcessItem, { kind: 'tool' }>; condensed: boolean }) {
  const tool = item.tool;
  const failed = tool.status === 'failed';
  const thinking = item.running && tool.kind === 'think';
  // A link the reader has to open: the row's title becomes the link itself.
  const link = tool.detail?.kind === 'link' ? tool.detail : undefined;
  const fileCount = new Set(tool.output?.flatMap(block => block.type === 'diff' ? [block.path] : [])).size;
  const outputCount = tool.output?.length ?? 0;
  const expandable = Boolean(tool.text || outputCount || tool.outputTruncated || (!link && tool.input));
  const summary = fileCount > 0 ? `${fileCount} 个文件`
    : !thinking && tool.text && (!condensed || failed) ? previewLine(tool.text, 160)
    : outputCount > 0 ? `${outputCount} 项输出`
    : tool.outputTruncated ? '部分输出' : '';
  return <div className={css.report} data-tool-kind={tool.kind ?? 'other'} data-tool={tool.name} data-state={item.statusUnknown ? undefined : failed ? 'error' : item.running ? 'running' : 'ok'}>
    <DisclosureRow rowClassName={css.row} leadingClassName={css.leading} titleClassName={css.toolTitle} icon={iconFor(item, thinking)} title={link ? link.label : tool.title} running={item.running} open={open && expandable} expandable={expandable} expandOnRowClick keepLeadingIcon={thinking} keepContentWhenOpen onToggle={onToggle}
      collapsedPreview={streamingPreview}
      collapsedContent={!streamingPreview && summary && <><span className={css.dot} data-shimmer-decoration aria-hidden /><span className={`${css.summary} ${css.toolSummary}${failed ? ` ${css.errorSummary}` : ''}`}><TextShimmer>{summary}</TextShimmer></span></>}
      headerAccessory={!item.statusUnknown && (!condensed || failed || open) && <ToolReportStatus status={tool.status} active={item.running} />}>
      {link && item.running && <p className={css.linkNote}>这个链接需要你在浏览器里打开，Agent 才能继续。</p>}
      {expandable && <ToolReportContent tool={tool} active={item.running} />}
    </DisclosureRow>
    {link && <ToolLink link={link} />}
  </div>;
}

export function ConversationProcessRow({ turnId, item, compact, subagents, condensed = false, visible = true }: {
  turnId: string; item: ProcessItem; compact: boolean; subagents?: SubagentContext | undefined; condensed?: boolean; visible?: boolean;
}) {
  const [choice, save] = useWorkDisclosure(turnId, `row:${item.key}`);
  const open = choice ?? false;
  const line = visible && !open ? streamingThoughtLine(item) : undefined;
  const disclosure = { open, onToggle: () => save(!open), streamingPreview: line && <StreamingThoughtLine key={line.key} text={line.text} /> };
  if (item.kind === 'thought') return <ReasoningRow item={item} compact={compact} condensed={condensed} {...disclosure} />;
  if (item.kind === 'plan') return <PlanRow item={item} {...disclosure} />;
  if (item.kind === 'subagent') return subagents && <SubagentRow item={item} {...subagents} {...disclosure} />;
  if (item.kind === 'question') return <QuestionRow item={item} {...disclosure} />;
  return <ToolReportRow item={item} condensed={condensed} {...disclosure} />;
}

function UserBubble({ text, messageLabel }: { text: string; messageLabel: string }) {
  const contentId = useId();
  const content = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(userPreviewHeight);
  const [expanded, setExpanded] = useState(false);
  const overflow = height > userPreviewHeight + 1;
  const label = expanded ? '收起消息' : '展开消息';

  useEffect(() => {
    const target = content.current;
    if (!target) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setHeight(Math.ceil(entry.contentRect.height));
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, []);

  return <div className={css.userBubble} aria-label={messageLabel}>
    <div className={css.userBody} data-expanded={expanded || undefined}>
      <div id={contentId} className={css.userPreview} data-faded={overflow && !expanded || undefined}
        style={{ maxHeight: expanded ? height : userPreviewHeight }}>
        <div ref={content} className={css.userText}>{text}</div>
      </div>
      {overflow && <div className={css.userToggle}>
        <button type="button" aria-controls={contentId} aria-expanded={expanded} aria-label={label} title={label}
          onClick={() => setExpanded(current => !current)}>
          {expanded ? <ChevronUpIcon size={16} /> : <ChevronDownIcon size={16} />}
        </button>
      </div>}
    </div>
  </div>;
}

const guideLabels = {
  pending: '等待引导当前任务…',
  injected: '已引导对话',
  failed: '引导失败',
  delivery_unknown: '引导结果未知，未自动重发',
};

export function ConversationUserMessage({ text, attachments, truncated, status, label = '你的消息', copyLabel = '复制你的消息' }: {
  text?: string | undefined;
  attachments?: Turn['attachments'];
  truncated?: boolean | undefined;
  status?: ReactNode;
  label?: string;
  copyLabel?: string;
}) {
  return <div className={css.userRow}><div className={css.userStack}>
    {attachments?.length ? <AttachmentList attachments={attachments} /> : null}
    {text?.trim() && <UserBubble key={text} text={text} messageLabel={label} />}
    {status && <div role="status" className={css.inputStatus}>{status}</div>}
    {!truncated && text?.trim() && <div className={css.userActions}><CopyButton label={copyLabel} text={text} /></div>}
  </div></div>;
}

export function formatWorkDuration(durationMs: number, running = false): string {
  const duration = durationMs / 1000;
  const seconds = running ? Math.max(0, Math.floor(duration)) : Math.max(1, Math.round(duration));
  const units = [
    [Math.floor(seconds / 86400), '天'],
    [Math.floor(seconds % 86400 / 3600), '小时'],
    [Math.floor(seconds % 3600 / 60), '分'],
    [seconds % 60, '秒'],
  ] as const;
  return units.filter(([value]) => value > 0).slice(0, 2).map(([value, unit]) => `${value} ${unit}`).join(' ') || '0 秒';
}

export function RunningStatus({ turn }: { turn?: Turn }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!turn) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [turn?.id]);
  const dispatchLabel = turn?.rateLimited ? '供应商限流，Agent 正在重试'
    : turn?.promptSentAt ? '等待 Agent 响应' : turnLabels.dispatching;
  const label = !turn || turn.state === 'running' ? '工作中'
    : turn.state === 'dispatching' ? dispatchLabel : turnLabels[turn.state];
  return <div className={css.running} data-chat-running>
    <span className={css.runningLabel} role="status">
      <TaijiIcon size={16} active activityIndicator />
      <TextShimmer active>{label}</TextShimmer>
      {turn && <span className={css.runningDuration} aria-hidden="true">{formatWorkDuration(now - Date.parse(turn.createdAt), true)}</span>}
    </span>
    <ContextUsage usage={turn?.usage} />
  </div>;
}

function ContextUsage({ usage }: { usage: Turn['usage'] }) {
  if (!usage) return null;
  return <span className={css.contextUsage}>上下文 {formatContextTokens(usage.used)} / {formatContextTokens(usage.size)}</span>;
}

function summarizeTools(items: readonly ProcessItem[]) {
  let inspected = 0;
  let commands = 0;
  let changesWithoutPath = 0;
  let active = 0;
  let failed = 0;
  let unfinished = 0;
  const files = new Set<string>();
  const otherSteps = new Set<string>();
  let recordedCalls = 0;
  let edit: ProcessItem | undefined;
  let command: ProcessItem | undefined;
  let inspection: ProcessItem | undefined;
  for (const item of items) {
    if (item.kind !== 'tool') {
      otherSteps.add({ thought: '思考', plan: '更新任务', question: '向你提问', subagent: '子代理' }[item.kind]);
      continue;
    }
    if (item.statusUnknown) {
      recordedCalls++;
      continue;
    }
    if (item.tool.status === 'failed') {
      failed++;
      continue;
    }
    if (item.tool.status !== 'completed') {
      if (item.running) active++;
      else unfinished++;
      continue;
    }
    switch (item.tool.kind) {
      case 'read': case 'search': case 'fetch':
        inspected++;
        inspection = item;
        break;
      case 'execute':
        commands++;
        command = item;
        break;
      case 'edit': case 'delete': case 'move': {
        edit = item;
        const diffs = item.tool.output?.filter(block => block.type === 'diff') ?? [];
        if (diffs.length === 0) changesWithoutPath++;
        for (const diff of diffs) files.add(diff.path);
        break;
      }
      default:
        otherSteps.add(item.tool.kind === 'think' ? '思考' : '调用工具');
    }
  }
  const parts: string[] = [];
  if (inspected) parts.push(`已查阅 ${inspected} 项`);
  if (commands) parts.push(`已执行 ${commands} 条命令`);
  if (files.size) parts.push(`已修改 ${files.size} 个文件`);
  if (changesWithoutPath) parts.push(`已执行 ${changesWithoutPath} 次文件操作`);
  if (recordedCalls) parts.push(`调用 ${recordedCalls} 个工具`);
  parts.push(...otherSteps);
  if (active) parts.push(`${active} 项执行中`);
  if (failed) parts.push(`${failed} 项失败`);
  if (unfinished) parts.push(`${unfinished} 项未完成`);
  return { title: parts.join('，') || '工作步骤', icon: edit ?? command ?? inspection ?? items[0] };
}

function ProcessGroup({ turnId, block, mode, showSteps, subagents, bundled = false }: {
  turnId: string;
  block: Extract<Block, { kind: 'process' }>;
  mode: ConversationDisplayMode;
  showSteps: boolean;
  subagents?: SubagentContext | undefined;
  bundled?: boolean;
}) {
  const running = block.running;
  const flat = mode === 'verbose' || (mode === 'detailed' && showSteps);
  const compact = mode === 'compact';
  const bodyId = useId();
  const [expanded, setExpanded] = useWorkDisclosure(turnId, block.key);
  const [focusInside, setFocusInside] = useState(false);
  const open = flat || focusInside || (expanded ?? showSteps);
  const live = useMemo(() => liveTitle(block.items), [block.items]);
  const bundle = useMemo(() => bundled ? summarizeTools(block.items) : undefined, [block.items, bundled]);
  const current = block.items.findLast(item => item.running) ?? block.items.at(-1);
  const showLiveDetail = running && (!bundled || !open);
  const labelIcon = showLiveDetail ? current : bundle?.icon;
  const thinking = showLiveDetail && !open && current?.running && (current.kind === 'thought' || (current.kind === 'tool' && current.tool.kind === 'think'));
  const line = thinking ? streamingThoughtLine(current) : undefined;
  const singleTool = bundled && block.items.length === 1 && current?.kind === 'tool' ? current.tool : undefined;
  const singleTitle = open && current?.kind === 'tool' && current.statusUnknown ? undefined : singleTool?.title;
  const title = showLiveDetail ? live.label : singleTitle ?? bundle?.title ?? block.summary;
  const knownSingleStatus = current?.kind === 'tool' && !current.statusUnknown;
  const singleFailure = knownSingleStatus && !showLiveDetail && singleTool?.status === 'failed';
  const singleUnfinished = knownSingleStatus && !running && singleTool && singleTool.status !== 'failed' && singleTool.status !== 'completed';
  return <div className={css.group} data-chat-group data-group-open={open || undefined} data-running={running || undefined} data-flat={flat || undefined} data-bundled={bundled || undefined}>
    {running && !flat && <span className={css.hidden} role="status">{live.label}</span>}
    <button type="button" className={css.groupTitle} hidden={flat} aria-expanded={open} aria-controls={bodyId} onClick={event => {
      event.currentTarget.focus({ preventScroll: true });
      setExpanded(!open);
    }}>
      {(bundled || thinking) && labelIcon && <span className={css.groupIcon}>{iconFor(labelIcon, thinking)}</span>}
      <TextShimmer active={running && !open}><span className={css.groupLabel} data-failed={singleFailure || undefined}>{title}
        {singleFailure && ' · 失败'}{singleUnfinished && (current?.running ? ' · 执行中' : ' · 未完成')}{showLiveDetail && !line && !compact && live.detail && <span className={css.groupDetail}> · {previewLine(live.detail, 120)}</span>}</span></TextShimmer>
      {line && <StreamingThoughtLine key={line.key} text={line.text} />}
      <ChevronRightIcon size={16} className={css.groupChevron} />
    </button>
    <div id={bodyId} className={css.groupBody} data-open={open || undefined} inert={!open || undefined}
      onFocusCapture={() => setFocusInside(true)} onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocusInside(false); }}>
      <div className={css.groupItem}><div className={css.groupContent}>{block.items.map(item => <ConversationProcessRow key={item.key} turnId={turnId} item={item} compact={compact} subagents={subagents} condensed={bundled} visible={open} />)}</div></div>
    </div>
    {!open && bundled && block.items.map(item => item.kind === 'tool' && item.tool.detail?.kind === 'link'
      ? <ToolLink key={item.key} link={item.tool.detail} /> : null)}
  </div>;
}

function canBundle(item: ProcessItem, index: number) {
  return (item.kind === 'thought' && index > 0) || (item.kind === 'tool'
    && (item.statusUnknown || groupedToolKinds.has(item.tool.kind ?? '')) && item.tool.detail?.kind !== 'link');
}

export function ConversationProcessBlock({ turnId, block, mode, live, subagents }: {
  turnId: string;
  block: Extract<Block, { kind: 'process' }>;
  mode: ConversationDisplayMode;
  live: boolean;
  subagents?: SubagentContext | undefined;
}) {
  const initialGrouping = useRef(new Map<string, boolean>());
  // An Agent can classify a tool or attach an authorization URL in a later update. Keep its
  // group boundary stable so a following row that's already on screen does not remount.
  useLayoutEffect(() => {
    for (const [index, item] of block.items.entries()) {
      if (!initialGrouping.current.has(item.key)) initialGrouping.current.set(item.key, canBundle(item, index));
    }
  }, [block.items]);
  if (mode !== 'standard') return <ProcessGroup turnId={turnId} block={block} mode={mode} showSteps subagents={subagents} />;
  const sections: { items: ProcessItem[]; canGroup: boolean }[] = [];
  for (const [index, item] of block.items.entries()) {
    const canGroup = initialGrouping.current.get(item.key) ?? canBundle(item, index);
    const previous = sections.at(-1);
    if (canGroup && previous?.canGroup) previous.items.push(item);
    else sections.push({ items: [item], canGroup });
  }
  return <div className={css.processBlock} data-process-block>
    {sections.map(({ items, canGroup }, index) => {
      const first = items[0]!;
      if (!canGroup) return <ConversationProcessRow key={first.key} turnId={turnId} item={first} compact={false} subagents={subagents} condensed />;
      const key = `${block.key}:${first.key}`;
      const running = live && index === sections.length - 1;
      return <ProcessGroup key={first.key} turnId={turnId} mode={mode} showSteps={false} subagents={subagents} bundled
        block={{ kind: 'process', key, items, running, summary: '' }} />;
    })}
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
  async function copy() {
    try { await navigator.clipboard.writeText(text); }
    catch { confirm('failed'); return; }
    confirm('copied');
  }
  const title = state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : label;
  return <button type="button" className={css.copy} aria-label={label} title={title} onClick={() => void copy()}>{state === 'copied' ? <CheckIcon size={14} className={css.copiedMark} /> : <CopyIcon size={14} className={state === 'failed' ? css.failedMark : undefined} />}</button>;
}

export function ConversationAgentReply({ text, streaming = false, final = false, revealOnMount }: {
  text: string;
  streaming?: boolean;
  final?: boolean;
  revealOnMount?: boolean;
}) {
  return <div className={css.agent} data-streaming={streaming || undefined} data-final-reply={final || undefined} aria-label="Agent 回复">
    <Markdown text={text} streaming={streaming} reveal revealOnMount={revealOnMount} />
  </div>;
}

export function ConversationReplyActions({ text, children }: { text: string; children?: ReactNode }) {
  return <span className={css.replyActions}><CopyButton text={text} />{children}</span>;
}

interface TurnViewProps {
  recoveryProfile?: Pick<AgentProfile, 'providerId' | 'authentication'> | undefined;
  runtime: UiRuntime;
  turn: TurnNode;
  mode: ConversationDisplayMode;
  trackFinalReply(content: ReactNode, final: boolean): ReactNode;
  savedReply?: ReactNode;
  revealNewBlocks: boolean;
  workflowConnectionLost: boolean;
  forkSessionId?: string | undefined;
  workspaceDirectory?: string | undefined;
}

type ConversationBlock = Exclude<Block, { kind: 'workflow' }>;

/** Both the main conversation and child transcripts keep the final answer visible. The same
 * keyed seats stay mounted when live work becomes history, including any focused controls. */
export function ConversationBlocks({ blocks, turnId, mode, completed, workLabel, workKey = 'work',
  revealNewBlocks, subagents, savedReply, trackFinalReply, formatFinal }: {
  blocks: readonly ConversationBlock[];
  turnId: string;
  mode: ConversationDisplayMode;
  completed: boolean;
  workLabel?: string | undefined;
  workKey?: string;
  revealNewBlocks: boolean;
  subagents?: SubagentContext;
  savedReply?: ReactNode;
  trackFinalReply?: TurnViewProps['trackFinalReply'];
  formatFinal?: (text: string) => string;
}) {
  const workId = useId();
  const [workChoice, setWorkOpen] = useWorkDisclosure(turnId, workKey);
  const [focusedBlock, setFocusedBlock] = useState<string>();
  const finalReplyIndex = blocks.findLastIndex(block => block.kind === 'assistant' && block.text.trim());
  const finalReply = blocks[finalReplyIndex];
  // A user instruction is always visible, even when the Agent's completed work is folded.
  const history = blocks.slice(0, finalReply ? finalReplyIndex : undefined)
    .filter(block => block.kind !== 'guide' && !(savedReply && block.kind === 'assistant'));
  const historyKeys = new Set(history.map(block => block.key));
  const canFoldWork = completed && !!workLabel && finalReply !== undefined && history.length > 0 && mode !== 'verbose';
  const focusedWork = focusedBlock !== undefined && historyKeys.has(focusedBlock);
  const hideWork = canFoldWork && workChoice !== true && !focusedWork;
  const workBlockId = (block: Block) => `${workId}-${block.key}`;

  useLayoutEffect(() => {
    if (focusedBlock === undefined) return;
    // A mode change can hide the focused subgroup header without dispatching a blur event.
    const active = document.activeElement;
    const seat = document.getElementById(`${workId}-${focusedBlock}`);
    if (!active || !seat?.contains(active) || !active.getClientRects().length) setFocusedBlock(undefined);
  }, [canFoldWork, focusedBlock, mode, workId]);

  return <>
    {workLabel && <div className={css.workHeader}>{canFoldWork ? <button type="button" className={css.groupTitle} data-turn-work aria-expanded={!hideWork}
      aria-controls={history.map(workBlockId).join(' ')}
      onMouseDown={event => {
        // The click moves focus after reading the current fold state.
        if (event.button === 0) event.preventDefault();
      }} onClick={event => {
        event.currentTarget.focus({ preventScroll: true });
        setWorkOpen(hideWork);
      }}>
      {workLabel}<ChevronRightIcon size={16} className={css.groupChevron} />
    </button> : <p className={css.workDuration}>{workLabel}</p>}</div>}
    {blocks.map(block => {
      if (block.kind === 'guide') {
        const { message, status } = block;
        return <ConversationUserMessage key={block.key} text={message.text} attachments={message.attachments}
          truncated={message.truncated} status={<span data-guide-status={status}>
            {guideLabels[status]}{message.truncated && ' · 输入预览已缩略'}
          </span>} />;
      }
      const final = block === finalReply;
      if (savedReply && block.kind === 'assistant' && !final) return null;
      const historical = historyKeys.has(block.key);
      const assistant = block.kind === 'assistant' && <ConversationAgentReply
        text={final && formatFinal ? formatFinal(block.text) : block.text} streaming={block.streaming} final={final} revealOnMount={revealNewBlocks} />;
      return <div key={block.key} className={css.blockSeat} id={workBlockId(block)} data-work-block={historical || undefined} hidden={hideWork && historical}
        onFocusCapture={() => setFocusedBlock(block.key)} onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocusedBlock(undefined); }}>
        {block.kind === 'process' ? <ConversationProcessBlock turnId={turnId} block={block} mode={mode} live={block.running && block === blocks.at(-1)} subagents={subagents} />
          : savedReply ?? (trackFinalReply ? trackFinalReply(assistant, final) : assistant)}
      </div>;
    })}
    {!finalReply && savedReply}
  </>;
}

function TurnFailure({ runtime, turn, recoveryProfile }: Pick<TurnViewProps, 'runtime' | 'recoveryProfile'> & { turn: Turn }) {
  if (!turn.reason || !unsettled.has(turn.state)) return null;
  const codeBuddy = turn.state === 'failed' && recoveryProfile !== undefined && isCodeBuddyProvider(recoveryProfile.providerId);
  // Only match the exact message written by older runtimes. Never execute an Agent-provided command.
  const authenticationFailure = codeBuddy && (turn.authenticationRequired || turn.reason === 'Agent returned a definitive prompt error (code -32000).');
  const offerLogin = authenticationFailure && recoveryProfile.authentication === 'host-login'
    && runtime.listExtensions(AGENT_SETTINGS_SECTIONS).some(extension => extension.id === 'agent-profiles:profiles');
  return <div className={css.turnError}>
    <span role="status">{authenticationFailure ? formatPromptAuthenticationError(recoveryProfile) : turn.reason}</span>
    {offerLogin && runtime.renderExtension(AGENT_SETTINGS_SECTIONS, 'agent-profiles:profiles', {
      providerId: recoveryProfile.providerId, reauthenticateOnly: true,
    })}
  </div>;
}

export function TurnView({ runtime, turn, recoveryProfile, mode, trackFinalReply, savedReply, revealNewBlocks, workflowConnectionLost, forkSessionId, workspaceDirectory }: TurnViewProps) {
  const blocks = turn.blocks.filter(block => block.kind !== 'workflow');
  const workflows = turn.blocks.filter(block => block.kind === 'workflow');
  const reply = savedReply ? '' : blocks.flatMap(block => block.kind === 'assistant' ? [block.text] : []).join('\n\n');
  const state = turn.turn.state;
  const completedNormally = state === 'completed' && (!turn.turn.stopReason || turn.turn.stopReason === 'end_turn');
  const abnormal = unsettled.has(state);
  const showWorkHeader = !turn.running && (state === 'cancelled' || blocks.length > 0 && (state === 'completed' || abnormal));
  const workLabel = abnormal ? turnLabels[state]
    : turn.turn.endedAt ? `已工作 ${formatWorkDuration(Date.parse(turn.turn.endedAt) - Date.parse(turn.turn.createdAt))}` : '工作过程';
  const sendingNow = turn.turn.sendNow && (state === 'accepted' || state === 'queued');
  const tailStatus = state !== 'completed' && !showWorkHeader && !sendingNow ? turnLabels[state] : undefined;
  const showTail = !turn.running && Boolean(turn.turn.usage || reply || tailStatus);
  return <article className={css.turn} data-turn-id={turn.turn.id} data-state={turn.turn.state} aria-label={`轮次 ${turn.turn.acceptanceOrder}`}>
    {turn.user && <ConversationUserMessage text={turn.user.text} attachments={turn.turn.attachments} truncated={turn.user.truncated}
      status={sendingNow && '等待发送…'} />}
    <div className={css.agentColumn}>
    <ConversationBlocks turnId={turn.turn.id} blocks={blocks} mode={mode} completed={completedNormally}
      workLabel={showWorkHeader ? workLabel : undefined} revealNewBlocks={revealNewBlocks} savedReply={savedReply}
      trackFinalReply={trackFinalReply} subagents={{ runtime, sessionId: turn.turn.sessionId, mode }} />
    {turn.running && <RunningStatus turn={turn.turn} />}
    <TurnFileSummary turn={turn} workspaceDirectory={workspaceDirectory} />
    {showTail && <footer className={css.tail}>
      {tailStatus && <span>{tailStatus}</span>}
      {reply && <ConversationReplyActions text={reply}>
        {forkSessionId && turn.turn.state === 'completed' && reply.trim() &&
          <ForkReplyButton runtime={runtime} sessionId={forkSessionId} turnId={turn.turn.id} />}
      </ConversationReplyActions>}
      <ContextUsage usage={turn.turn.usage} />
    </footer>}
    {/* The digest stays at the end of the Turn even while its background Agents keep working. */}
    {workflows.map(block => <WorkflowRow key={block.key} runtime={runtime} tool={block.tool} turnRunning={block.turnRunning}
      connectionLost={workflowConnectionLost} renderCopy={renderToolCopy} mode={mode} sessionId={turn.turn.sessionId} />)}
    <TurnFailure runtime={runtime} turn={turn.turn} recoveryProfile={recoveryProfile} />
    {turn.turn.state === 'delivery_unknown' && <p className={css.turnNote}>无法确认 Agent 是否收到输入。此输入不会自动重发。</p>}
    {turn.turn.state === 'interrupted' && <p className={css.turnNote}>执行连接已中断，已保存的内容仍保留。此输入不会自动重发。</p>}
    {turn.user?.truncated && <p className={css.turnNote}>输入预览已缩略。</p>}
    </div>
  </article>;
}

export function renderToolCopy(value: string, label: string) {
  return <CopyButton text={value} label={label} />;
}

/** The reader's first message while its Agent starts: shown at once, sent once the Agent is ready. */
export function PendingTurn({ text, status, error, actions }: { text: string; status: string; error?: string | undefined; actions?: ReactNode }) {
  return <article className={`${css.turn} ${css.pending}`} data-turn-pending aria-label="等待发送的消息">
    <div className={css.userRow}><div className={css.userStack}><UserBubble key={text} text={text} messageLabel="你的消息" /></div></div>
    <p className={css.pendingStatus} role={error ? 'alert' : 'status'}>{error ? <span className={css.errorSummary}>{error}</span> : status}</p>
    {actions && <div className={css.pendingActions}>{actions}</div>}
  </article>;
}
