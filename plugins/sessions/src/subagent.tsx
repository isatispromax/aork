import { useEffect, useId } from 'react';
import type { SessionEntry, ToolDisplay } from '@aork/contracts/session';
import { SESSION_SUBAGENT_DETAIL } from '@aork/contracts/session';
import { WORKBENCH_INSPECTOR, WORKBENCH_INSPECTOR_TABS, WORKBENCH_OPEN_INSPECTOR } from '@aork/contracts/workbench';
import type { ConversationDisplayMode, InspectorTabContext, OpenInspectorRequest } from '@aork/contracts/workbench';
import type { UiRuntime, ViewProps } from '@aork/sdk/client';
import { ArrowRightIcon, BotIcon, CheckIcon, ChevronRightIcon, ClockIcon, StateDot, Tag, WarningIcon } from './kit/index.js';
import { useSessionsProjection, useTaskReports, useTimeline } from './data.js';
import { InspectorTranscript, InspectorTranscriptViewport, useInspectorTranscript } from './inspector-transcript.js';
import { subagentIsActive } from './timeline-model.js';
import type { ProcessItem, TaskReports } from './timeline-model.js';
import { WorkDisclosures } from './work-disclosure.js';
import css from './subagent.module.css';
import inspectorCss from './workflow-inspector.module.css';

const trigger = 'subagent';
const callPrefix = 'call:';
type SubagentTool = ToolDisplay & { detail: Extract<NonNullable<ToolDisplay['detail']>, { kind: 'subagent' }> };
type SubagentState = 'pending' | 'running' | 'ok' | 'error' | 'unknown';
type Subagent = { tool: SubagentTool; state: SubagentState };

const states: Record<SubagentState, string> = {
  pending: '等待中', running: '执行中', ok: '已完成', error: '执行失败', unknown: '状态未知',
};

function isSubagent(tool: ToolDisplay): tool is SubagentTool {
  return tool.detail?.kind === 'subagent';
}

function stateOf(tool: SubagentTool, active: boolean): SubagentState {
  if (tool.status === 'completed') return 'ok';
  if (tool.status === 'failed') return 'error';
  if (!active) return 'unknown';
  return tool.status === 'pending' ? 'pending' : 'running';
}

function subagentsOf({ tools, turns }: TaskReports, execution: SessionEntry['execution'] | undefined): Subagent[] {
  return tools.filter(isSubagent).reverse()
    .map(tool => ({ tool, state: stateOf(tool, subagentIsActive(tool, turns.get(tool.turnId), execution)) }))
    .sort((left, right) => Number(right.state === 'running') - Number(left.state === 'running'));
}

function isActive(state: SubagentState): boolean {
  return state === 'running' || state === 'pending';
}

function callKey(tool: ToolDisplay): string {
  return `${callPrefix}${tool.turnId}:${tool.toolCallId}`;
}

function summary(tool: SubagentTool): string | undefined {
  const text = (tool.detail.description?.trim() || tool.detail.prompt?.trim())?.split(/\r?\n/u, 1)[0];
  return text === tool.detail.name ? undefined : text;
}

export function hasSubagentInspector(runtime: UiRuntime): boolean {
  return runtime.bootstrap.ui.providers[WORKBENCH_INSPECTOR] === 'workbench:inspector'
    && runtime.listExtensions(WORKBENCH_INSPECTOR_TABS).some(extension => extension.opensWith === trigger);
}

function requestInspector(content: string): boolean {
  return !window.dispatchEvent(new CustomEvent<OpenInspectorRequest>(WORKBENCH_OPEN_INSPECTOR, {
    cancelable: true, detail: { trigger, content },
  }));
}

const identityColors = ['var(--aork-primary)', 'var(--aork-route)', 'var(--aork-stack)', 'var(--aork-accent)'];

function Avatar({ name }: { name: string }) {
  let index = 0;
  for (const point of name) index = (index * 31 + point.codePointAt(0)!) % identityColors.length;
  const color = name === '子代理' ? undefined : identityColors[index];
  return <span className={css.avatar} style={{ color }} aria-hidden="true"><BotIcon size={14} /></span>;
}

export interface SubagentContext {
  runtime: UiRuntime;
  sessionId: string;
  mode?: ConversationDisplayMode | undefined;
}

export function SubagentRow({ item, open, onToggle, runtime, sessionId, mode }: SubagentContext & {
  item: Extract<ProcessItem, { kind: 'subagent' }>;
  open: boolean;
  onToggle(): void;
}) {
  const detailsId = useId();
  const { tool } = item;
  if (!isSubagent(tool)) return null;
  const { name, background } = tool.detail;
  const state = stateOf(tool, item.running);
  const inspectLabel = `在右侧栏查看 ${name}`;
  const canInspect = hasSubagentInspector(runtime);
  const inspectOnClick = canInspect && isActive(state) && !open;
  function showAgent() {
    if (inspectOnClick && requestInspector(callKey(tool))) return;
    onToggle();
  }
  const description = distinctDescription(tool);
  return <div className={css.activityCard} data-tool="subagent" data-state={state} data-background={background || undefined}>
    <div className={css.activityHeader}>
      <button type="button" className={css.activity} onClick={showAgent}
        aria-expanded={inspectOnClick ? undefined : open} aria-controls={inspectOnClick ? undefined : detailsId}
        title={inspectOnClick ? inspectLabel : undefined}>
        <Avatar name={name} />
        <SubagentTitle tool={tool} />
        <SubagentStatus state={state} />
        {inspectOnClick ? <ArrowRightIcon className={css.openIndicator} size={15} /> : <ChevronRightIcon className={css.disclosureChevron} size={13} />}
      </button>
      {canInspect && !inspectOnClick && <button type="button" className={css.inspectButton} aria-label={inspectLabel} title={inspectLabel} onClick={() => requestInspector(callKey(tool))}>
        <ArrowRightIcon size={15} />
      </button>}
    </div>
    <div id={detailsId} className={css.inlineDetails} hidden={!open}>
      {open && <>
        {description && <p className={css.description}>{description}</p>}
        <SubagentTranscript runtime={runtime} sessionId={sessionId} mode={mode} tool={tool} state={state} />
      </>}
    </div>
  </div>;
}

export function SubagentInspector({ runtime, context }: ViewProps) {
  const inspector = context as InspectorTabContext | undefined;
  const tab = inspector?.tab;
  const sessionId = tab?.sessionId ?? null;
  const selectedCall = tab?.content?.startsWith(callPrefix) ? tab.content : undefined;
  const { timeline, error } = useTimeline(runtime, sessionId);
  const { projection } = useSessionsProjection(runtime, sessionId);
  const execution = projection?.sessions.find(entry => entry.session.id === sessionId)?.execution;
  const reports = useTaskReports(runtime, timeline);
  const selected = subagentsOf(reports, execution).find(({ tool }) => callKey(tool) === selectedCall);
  const tabTitle = selected ? summary(selected.tool) || selected.tool.detail.name : undefined;
  useEffect(() => { if (tabTitle) tab?.setTitle(tabTitle); }, [tab, tabTitle]);

  if (!selectedCall) return null;
  if (selected && sessionId && !error) {
    return <SubagentOutput key={`${runtime.bootstrap.access.identity}:${sessionId}:${selectedCall}`} runtime={runtime}
      sessionId={sessionId} mode={inspector?.preferences?.conversationDisplay} {...selected} />;
  }
  const message = !sessionId ? '打开一个会话以查看子代理。' : error || (!timeline ? '正在读取子代理…' : '这条子代理记录已不在当前时间线中。');
  return <section className={inspectorCss.panel} aria-label="子代理详情">
    <p className={inspectorCss.message} role={error ? 'alert' : 'status'}>{message}</p>
  </section>;
}

export function subagentActivities(runtime: UiRuntime, reports: TaskReports, execution: SessionEntry['execution'] | undefined) {
  const canInspect = hasSubagentInspector(runtime);
  return subagentsOf(reports, execution).filter(({ state }) => isActive(state)).map(({ tool, state }) => ({
    key: callKey(tool),
    inspect: canInspect ? () => requestInspector(callKey(tool)) : undefined,
    content: <>
      <Avatar name={tool.detail.name} />
      <SubagentTitle tool={tool} />
      <SubagentStatus state={state} />
    </>,
  }));
}

function SubagentTitle({ tool }: { tool: SubagentTool }) {
  const { name, background } = tool.detail;
  const description = summary(tool);
  return <span className={css.agentText}>
    <span className={css.agentHeading}>
      <span className={`${css.agentName} ${css.truncate}`} title={name}>{name}</span>
      {background && <Tag tone="info" className={css.background}>后台</Tag>}
    </span>
    {description && <span className={`${css.preview} ${css.truncate}`} title={description}>{description}</span>}
  </span>;
}

const statusIcons = { pending: ClockIcon, ok: CheckIcon, error: WarningIcon, unknown: WarningIcon };

function SubagentStatus({ state }: { state: SubagentState }) {
  const Icon = state === 'running' ? undefined : statusIcons[state];
  return <span className={css.status} data-state={state}>
    {Icon ? <Icon size={14} /> : <StateDot state="ongoing" size={14} />}
    <span>{states[state]}</span>
  </span>;
}

function distinctDescription({ detail }: SubagentTool): string | undefined {
  return detail.description !== detail.prompt && detail.description !== detail.name ? detail.description : undefined;
}

function SubagentTranscript({ runtime, sessionId, tool, state, mode }: Subagent & SubagentContext) {
  const running = isActive(state);
  const nativeCallId = tool.toolCallId.startsWith('subagent:') ? tool.toolCallId : undefined;
  const { detail, failed, loading } = useInspectorTranscript(runtime, SESSION_SUBAGENT_DETAIL, sessionId,
    tool.turnId, nativeCallId, undefined, running);
  return <InspectorTranscript turnId={tool.turnId} recordKey={`subagent:${tool.toolCallId}`} entries={detail?.entries}
    prompt={tool.detail.prompt} report={tool.detail.result} running={running} completed={state === 'ok'}
    mode={mode} label="子代理的报告" failed={failed} truncated={detail?.truncated === true}
    empty={loading ? '正在读取执行记录…' : failed ? '读取执行记录失败。' : running ? '等待子代理输出…' : '暂无子代理报告。'} />;
}

function SubagentOutput({ runtime, sessionId, tool, state, mode }: Subagent & SubagentContext) {
  const { name, background } = tool.detail;
  const running = isActive(state);
  const description = distinctDescription(tool);
  return <WorkDisclosures identity={runtime.bootstrap.access.identity ?? ''} sessionId={sessionId}>
    <section className={inspectorCss.panel} aria-label="子代理详情">
      <header className={inspectorCss.header}>
        {description && <p className={inspectorCss.workflow}>{description}</p>}
        <h2>{name}</h2>
        <div className={inspectorCss.meta} role="status">
          <SubagentStatus state={state} />
          {background && <Tag tone="info">后台</Tag>}
        </div>
      </header>
      <InspectorTranscriptViewport running={running}>
        <SubagentTranscript runtime={runtime} sessionId={sessionId} mode={mode} tool={tool} state={state} />
      </InspectorTranscriptViewport>
    </section>
  </WorkDisclosures>;
}
