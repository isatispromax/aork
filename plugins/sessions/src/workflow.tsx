// Workflow digest structure adapted from ZCode's WorkflowRunDigest and WorkflowCardChrome.
// Copyright 2026 Z.AI Co., Ltd. Licensed under Apache-2.0. Aork owns the data and controls.

import { useEffect, useId, useState, type ReactNode } from 'react';
import { SESSION_WORKFLOW_AGENT_DETAIL, type ToolDisplay, type WorkflowDetail } from '@aork/contracts/session';
import { WORKBENCH_INSPECTOR, WORKBENCH_INSPECTOR_TABS, WORKBENCH_OPEN_INSPECTOR, type ConversationDisplayMode, type InspectorTabContext, type OpenInspectorRequest } from '@aork/contracts/workbench';
import type { UiRuntime } from '@aork/sdk/client';
import { StateDot, TextShimmer, type StateDotState } from './kit/index.js';
import { ToolOutputContent } from './tool-output.js';
import { useWorkDisclosure } from './work-disclosure.js';
import { AgentPill, WorkflowGraph } from './workflow-graph.js';
import { legacyLaunch } from './timeline-model.js';
import { InspectorTranscript, InspectorTranscriptViewport, useInspectorTranscript } from './inspector-transcript.js';
import css from './workflow.module.css';
import inspectorCss from './workflow-inspector.module.css';

type WorkflowAgent = NonNullable<WorkflowDetail['agents']>[number];
type WorkflowState = NonNullable<WorkflowDetail['status']> | 'waiting' | 'launched' | 'disconnected' | 'unknown';
type AgentState = WorkflowState | 'skipped';
const workflowAgentTrigger = 'workflow-agent';
type WorkflowAgentTarget = { id: string } | { index: number; label: string; phaseIndex: number | undefined };
export type WorkflowAddress = { turnId: string; toolCallId: string; phaseIndex?: number; agent?: WorkflowAgentTarget };

export function readWorkflowAddress(content: string | undefined): WorkflowAddress | undefined {
  if (!content?.startsWith('agent:') && !content?.startsWith('run:')) return undefined;
  try {
    const value: unknown = JSON.parse(content.slice(content.indexOf(':') + 1));
    if (!Array.isArray(value) || typeof value[0] !== 'string' || typeof value[1] !== 'string') return undefined;
    const [turnId, toolCallId, target, label, phase] = value;
    if (content.startsWith('run:')) {
      if (value.length === 2) return { turnId, toolCallId };
      return value.length === 3 && typeof target === 'number' && Number.isSafeInteger(target) && target >= -1
        ? { turnId, toolCallId, phaseIndex: target } : undefined;
    }
    if (typeof target === 'string' && target.length > 0) return { turnId, toolCallId, agent: { id: target } };
    if (typeof target === 'number' && Number.isSafeInteger(target) && target >= 0 && typeof label === 'string') {
      return { turnId, toolCallId, agent: { index: target, label, phaseIndex: typeof phase === 'number' ? phase : undefined } };
    }
  } catch { /* Hand-written links and stale tab contents can be ignored. */ }
  return undefined;
}

export function hasWorkflowAgentInspector(runtime: UiRuntime): boolean {
  return runtime.bootstrap.ui.providers[WORKBENCH_INSPECTOR] === 'workbench:inspector'
    && runtime.listExtensions(WORKBENCH_INSPECTOR_TABS).some(extension => extension.opensWith === workflowAgentTrigger);
}

function workflowTarget(agent: WorkflowAgent, index: number): WorkflowAgentTarget {
  return agent.id ? { id: agent.id } : { index, label: agent.label, phaseIndex: agent.phaseIndex };
}

export function openWorkflowInspector({ turnId, toolCallId, agent, phaseIndex }: WorkflowAddress) {
  const identity = agent ? ('id' in agent ? [agent.id] : [agent.index, agent.label, agent.phaseIndex])
    : phaseIndex === undefined ? [] : [phaseIndex];
  const content = `${agent ? 'agent' : 'run'}:${JSON.stringify([turnId, toolCallId, ...identity])}`;
  const request = new CustomEvent<OpenInspectorRequest>(WORKBENCH_OPEN_INSPECTOR, {
    cancelable: true, detail: { trigger: workflowAgentTrigger, content },
  });
  return !window.dispatchEvent(request);
}

const states: Record<AgentState, { label: string; tone: StateDotState }> = {
  waiting: { label: '等待中', tone: 'idle' },
  running: { label: '运行中', tone: 'ongoing' },
  paused: { label: '已暂停', tone: 'warning' },
  completed: { label: '已完成', tone: 'done' },
  failed: { label: '失败', tone: 'error' },
  cancelled: { label: '已取消', tone: 'warning' },
  skipped: { label: '已跳过', tone: 'idle' },
  launched: { label: '已在后台启动', tone: 'idle' },
  disconnected: { label: '跟踪已中断', tone: 'warning' },
  unknown: { label: '状态未报告', tone: 'idle' },
};

const workflowKinds: Record<WorkflowState, string> = {
  waiting: '工作流已启动', running: '工作流运行中', paused: '工作流已暂停', completed: '工作流已完成',
  failed: '工作流出错', cancelled: '工作流已停止', launched: '工作流已启动', disconnected: '工作流跟踪已中断', unknown: '工作流已结束',
};

const agentStates = new Map<string, AgentState>([
  ['pending', 'waiting'], ['queued', 'waiting'], ['waiting', 'waiting'],
  ['start', 'running'], ['running', 'running'], ['in_progress', 'running'], ['paused', 'paused'],
  ['done', 'completed'], ['completed', 'completed'], ['success', 'completed'], ['cached', 'completed'],
  ['failed', 'failed'], ['error', 'failed'], ['cancelled', 'cancelled'], ['canceled', 'cancelled'],
  ['stopped', 'cancelled'], ['aborted', 'cancelled'], ['skipped', 'skipped'],
]);

const terminal = new Set<AgentState>(['completed', 'failed', 'cancelled', 'skipped']);
const number = new Intl.NumberFormat('zh-CN');

function workflowAgentState(agent: WorkflowAgent, workflowState: WorkflowState): AgentState | undefined {
  const state = agentStates.get(agent.state);
  return (terminal.has(workflowState) || workflowState === 'disconnected') && state === 'running' ? 'unknown' : state;
}

function workflowStateOf(tool: ToolDisplay, status: WorkflowDetail['status'], turnRunning: boolean, launched: boolean, connectionLost: boolean): WorkflowState {
  if (connectionLost && (status === 'running' || status === 'paused')) return 'disconnected';
  if (status) return status;
  if (tool.status === 'failed') return 'failed';
  if (launched) return 'launched';
  if (tool.status === 'completed') return 'completed';
  if (turnRunning) return tool.status === 'in_progress' ? 'running' : 'waiting';
  return 'unknown';
}

function phaseGroups(detail: WorkflowDetail, state: WorkflowState) {
  const agentsByPhase = new Map<number | undefined, { agent: WorkflowAgent; state: AgentState | undefined; index: number }[]>();
  const declared = new Set(detail.phases?.map(phase => phase.index));
  for (const [index, agent] of (detail.agents ?? []).entries()) {
    const phase = agent.phaseIndex !== undefined && declared.has(agent.phaseIndex) ? agent.phaseIndex : undefined;
    const displayState = workflowAgentState(agent, state);
    const item = { agent, state: displayState, index };
    const group = agentsByPhase.get(phase);
    if (group) group.push(item);
    else agentsByPhase.set(phase, [item]);
  }
  const groups = (detail.phases ?? []).map(phase => ({ ...phase, agents: agentsByPhase.get(phase.index) ?? [] }));
  const unphased = agentsByPhase.get(undefined);
  if (unphased?.length) groups.push({ index: -1, title: '未分阶段', agents: unphased });
  return groups.map(phase => ({
    index: phase.index,
    title: phase.title,
    alongside: 'alongside' in phase ? phase.alongside : undefined,
    nodes: phase.agents.map(item => ({
      id: item.agent.id,
      index: item.index,
      label: item.agent.label,
      state: item.state ? states[item.state].label : item.agent.state,
      tone: states[item.state ?? 'unknown'].tone,
      settled: item.state !== undefined && terminal.has(item.state),
    })),
  }));
}

export function WorkflowIcon({ size = 16 }: { size?: number }) {
  return <svg className={css.glyph} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="3" width="8" height="8" rx="2" /><rect x="13" y="13" width="8" height="8" rx="2" />
    <path d="M7 11v4a2 2 0 0 0 2 2h4" />
  </svg>;
}

export function WorkflowStatus({ state, fallback }: { state: AgentState | undefined; fallback?: string }) {
  const presentation = states[state ?? 'unknown'];
  return <span className={css.status} data-state={state ?? 'unknown'}>
    <StateDot state={presentation.tone} size={10} />
    {state ? presentation.label : fallback ?? presentation.label}
  </span>;
}

function workflowActivityParts(tokens?: number, calls?: number, durationMs?: number): string {
  return [
    tokens !== undefined ? `${number.format(tokens)} tokens` : undefined,
    calls !== undefined ? `${number.format(calls)} 次工具调用` : undefined,
    durationMs !== undefined ? `${number.format(Math.floor(durationMs / 1000))} 秒` : undefined,
  ].filter(Boolean).join(' · ');
}

export function workflowPresentation(tool: ToolDisplay, turnRunning: boolean, connectionLost: boolean) {
  const launch = legacyLaunch(tool.text);
  const detail: WorkflowDetail = tool.detail?.kind === 'workflow' ? tool.detail : launch ?? { kind: 'workflow' };
  const state = workflowStateOf(tool, detail.status, turnRunning, !!launch, connectionLost);
  const name = tool.title.replace(/^workflow(?:\s*:\s*|$)/iu, '').trim();
  const title = detail.name?.trim() || name || detail.description?.split('\n', 1)[0]?.trim() || launch?.summary || '工作流脚本';
  return { detail, state, title };
}

type CopyRenderer = (value: string, label: string) => ReactNode;
type Presentation = ReturnType<typeof workflowPresentation>;

export function WorkflowDetails({ tool, presentation, renderCopy, phaseIndex }: {
  tool: ToolDisplay; presentation: Presentation; renderCopy: CopyRenderer; phaseIndex?: number | undefined;
}) {
  const { title, detail, state } = presentation;
  const phase = phaseIndex === undefined ? undefined : phaseGroups(detail, state).find(group => group.index === phaseIndex);
  function reveal(index: number) {
    const agent = detail.agents?.[index];
    if (agent) openWorkflowInspector({ turnId: tool.turnId, toolCallId: tool.toolCallId, agent: workflowTarget(agent, index) });
  }
  const sourceId = useId();
  const [sourceOpen, setSourceOpen] = useWorkDisclosure(tool.turnId, `workflow-source:${tool.toolCallId}`);
  const usage = workflowActivityParts(detail.usage?.totalTokens, detail.usage?.toolUses, detail.usage?.durationMs);
  const summary = detail.summary?.trim();
  const description = detail.description?.trim();
  const { text, input } = tool;
  const shown = new Set([title, summary, description, detail.script?.trim(), detail.scriptPath?.trim()]);
  const output = {
    ...tool,
    text: text && !legacyLaunch(text) && !shown.has(text.trim()) ? text : undefined,
    input: input && !shown.has(input.trim()) && input.trim() !== text?.trim() ? input : undefined,
  };
  const hasDetails = (description && description !== title) || (summary && summary !== title) || usage || detail.lastToolName
    || detail.script || detail.scriptPath || detail.runId || detail.truncated || output.text || output.input || output.output?.length || output.outputTruncated;
  return <div className={css.body}>
    {phase && <section className={css.result} data-workflow-phase-roster>
      <h3>{phase.title}</h3>
      <ul className={css.phaseRoster}>{phase.nodes.map(node => <li key={node.id ?? node.index}>
        <AgentPill node={node} reveal={reveal} />
      </li>)}</ul>
    </section>}
    {!phase && !hasDetails && <p className={css.note}>暂无运行详情。</p>}
    {description && description !== title && description !== summary && <p className={css.description}>{description}</p>}
    {(detail.lastToolName || usage) && <div className={css.activity}>
      {detail.lastToolName && <span><span className={css.muted}>最近活动</span> {detail.lastToolName}</span>}
      {usage && <span className={css.muted}>{usage}</span>}
    </div>}
    {summary && summary !== title && <section className={css.result}>
      <h3>{terminal.has(state) ? '运行结果' : state === 'launched' ? '启动摘要' : '运行更新'}</h3>
      <div>{summary}</div>
    </section>}
    <ToolOutputContent tool={output} active={state === 'running'} renderCopy={renderCopy} />
    {(detail.script || detail.scriptPath) && <section className={css.source}>
      <button className={css.headerButton} type="button" aria-expanded={sourceOpen ?? false}
        aria-controls={sourceId} onClick={() => setSourceOpen(!sourceOpen)}>工作流脚本</button>
      <div id={sourceId} hidden={!sourceOpen}>
        {detail.scriptPath && <code className={css.path}>{detail.scriptPath}</code>}
        {detail.script && <pre tabIndex={0} aria-label="工作流脚本内容"><code>{detail.script}</code></pre>}
      </div>
    </section>}
    {detail.runId && <p className={css.runId}><span>运行 ID</span><code>{detail.runId}</code></p>}
    {detail.truncated && <p className={css.note}>仅显示部分工作流详情。</p>}
  </div>;
}

export function WorkflowRow({ runtime, sessionId, tool, turnRunning, connectionLost, renderCopy, mode }: {
  runtime: UiRuntime;
  sessionId: string;
  tool: ToolDisplay;
  turnRunning: boolean;
  connectionLost: boolean;
  renderCopy: CopyRenderer;
  mode?: ConversationDisplayMode;
}) {
  const [choice, save] = useWorkDisclosure(tool.turnId, `workflow-graph:${tool.toolCallId}`);
  const [fallback, setFallback] = useState<WorkflowAddress>();
  const presentation = workflowPresentation(tool, turnRunning, connectionLost);
  const { detail, state, title } = presentation;
  const groups = phaseGroups(detail, state);
  const hasRail = groups.length > 0;
  const expanded = choice ?? true;
  const active = state === 'running' || state === 'waiting';
  const agents = detail.agents ?? [];
  const count = active ? groups.reduce((sum, group) => sum + group.nodes.filter(node => node.tone === 'ongoing').length, 0) : agents.length;
  const progress = `${groups.length} 个阶段 · ${count} 个子代理${active ? '工作中' : ''}`;
  const canInspect = hasWorkflowAgentInspector(runtime);

  function reveal(index?: number) {
    // A distribution with no inspector still exposes the selected output, never a second phase list.
    const agent = index === undefined ? undefined : agents[index];
    const address: WorkflowAddress = { turnId: tool.turnId, toolCallId: tool.toolCallId };
    if (agent && index !== undefined) address.agent = workflowTarget(agent, index);
    if (!canInspect || !openWorkflowInspector(address)) setFallback(address);
  }

  return <section className={css.card} aria-label={title} data-tool="workflow" data-workflow-status={state}>
    <div className={css.digest} data-workflow-run-digest data-expanded={hasRail ? expanded : undefined}
      role={hasRail ? 'button' : undefined} tabIndex={hasRail ? 0 : undefined}
      aria-label={hasRail ? `${workflowKinds[state]} ${title}` : undefined} aria-expanded={hasRail ? expanded : undefined}
      onClick={event => {
        if (hasRail && !(event.target as Element).closest('button, a')) save(!expanded);
      }}
      onKeyDown={event => {
        if (hasRail && event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          save(!expanded);
        }
      }}>
      <header className={css.header} data-workflow-header>
        <WorkflowIcon />
        <span className={css.runKind} data-workflow-kind key={state}><TextShimmer active={state === 'running'}>{workflowKinds[state]}</TextShimmer></span>
        <span className={css.runName} data-workflow-name title={title}>{title}</span>
        <span className={css.headerEnd}>
          {hasRail && <span className={css.progress} data-workflow-counts title={progress}>{progress}</span>}
          <button className={css.headerButton} type="button" data-workflow-details
            aria-label={`查看 ${title} 运行详情`} title="打开运行详情" onClick={() => reveal()}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M10 2h4v4M6 14H2v-4m12-8-4 4M2 14l4-4" />
            </svg>
          </button>
        </span>
      </header>
      {hasRail && <WorkflowGraph expanded={expanded} edges={detail.edges} reveal={reveal} phases={groups}
        openPhase={canInspect ? phaseIndex => openWorkflowInspector({ turnId: tool.turnId, toolCallId: tool.toolCallId, phaseIndex }) : undefined} />}
    </div>
    {fallback && <div className={css.fallback}>
      <button type="button" className={css.headerButton} onClick={() => setFallback(undefined)}>收起详情</button>
      {fallback.agent ? <WorkflowAgentOutput key={JSON.stringify(fallback.agent)} tool={tool} target={fallback.agent}
        presentation={presentation} runtime={runtime} sessionId={sessionId} mode={mode} inline />
        : <WorkflowDetails tool={tool} presentation={presentation} renderCopy={renderCopy} />}
    </div>}
  </section>;
}

export function WorkflowAgentOutput({ runtime, sessionId, tool, presentation, target, tab, mode, inline }: {
  runtime: UiRuntime;
  sessionId: string;
  tool: ToolDisplay;
  presentation: Presentation;
  target: WorkflowAgentTarget;
  tab?: InspectorTabContext['tab'];
  mode?: ConversationDisplayMode | undefined;
  inline?: boolean;
}) {
  const { detail: workflow, state: workflowState, title: workflowName } = presentation;
  const agents = workflow.agents;
  const legacy = 'index' in target ? agents?.[target.index] : undefined;
  const agent = 'id' in target ? agents?.find(item => item.id === target.id)
    : legacy?.id === undefined && legacy?.label === target.label && legacy.phaseIndex === target.phaseIndex ? legacy : undefined;
  const state = agent && workflowAgentState(agent, workflowState);
  const following = (workflowState === 'running' || workflowState === 'waiting') && !terminal.has(state ?? 'unknown');
  const agentId = 'id' in target ? target.id : undefined;
  const { detail, failed, loading } = useInspectorTranscript(runtime, SESSION_WORKFLOW_AGENT_DETAIL, sessionId,
    tool.turnId, agentId ? tool.toolCallId : undefined, agentId, following);
  const hasResult = detail?.entries.some(entry => entry.kind === 'result') === true;
  const running = following && !hasResult;
  const completed = state === 'completed' || (state === 'running' && hasResult);
  const title = agent?.label ?? detail?.label ?? ('label' in target ? target.label : '工作流 Agent');
  const phase = workflow.phases?.find(item => item.index === agent?.phaseIndex)?.title;
  const usage = workflowActivityParts(agent?.tokens, agent?.toolCalls, completed ? undefined : agent?.durationMs);
  const activity = agent?.lastToolSummary || (!detail?.entries.some(entry => entry.kind === 'tool') && agent?.lastToolName);
  useEffect(() => { tab?.setTitle(title); }, [tab, title]);

  const transcript = <InspectorTranscript turnId={tool.turnId} recordKey={`workflow-agent:${tool.toolCallId}:${JSON.stringify(target)}`}
    entries={detail?.entries} report={agent?.result} reportTruncated={agent?.resultTruncated} running={running} mode={mode} failed={failed}
    durationMs={agent?.durationMs} completed={completed}
    truncated={detail?.truncated === true || (!detail?.entries.length && agent?.resultTruncated === true)}
    empty={loading ? '正在读取执行记录…' : failed ? '读取执行记录失败。' : running ? '等待 Agent 输出…' : '暂无执行记录。'} />;
  return <section className={inline ? undefined : inspectorCss.panel} aria-label="工作流 Agent 输出">
    <header className={inspectorCss.header}>
      {!inline && workflowName !== title && <p className={inspectorCss.workflow}>{workflowName}{phase && phase !== title && <span> / {phase}</span>}</p>}
      <h2>{title}</h2>
      {agent && <div className={inspectorCss.meta}>
        <WorkflowStatus state={state} fallback={agent.state} />
        {agent.attempt !== undefined && agent.attempt > 1 && <span>第 {agent.attempt} 次</span>}
        {usage && <span>{usage}</span>}
      </div>}
      {activity && activity !== title && activity !== agent?.result && <p className={inspectorCss.workflow}>{activity}</p>}
    </header>
    {inline ? transcript : <InspectorTranscriptViewport running={running}>{transcript}</InspectorTranscriptViewport>}
  </section>;
}
