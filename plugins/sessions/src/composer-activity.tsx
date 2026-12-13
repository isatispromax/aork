// Adapted from ZCode's ConversationBackgroundWorkTrigger (Apache-2.0, Copyright 2026 Z.AI Co., Ltd).
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { isTurnRunning, type SessionEntry, type SessionTimeline, type ToolDisplay } from '@aork/contracts/session';
import type { UiRuntime } from '@aork/sdk/client';
import { useTaskReports } from './data.js';
import { ChevronDownIcon, ChevronRightIcon, TerminalIcon } from './kit/index.js';
import { Popover } from './popover.js';
import { subagentActivities } from './subagent.js';
import { distinctWorkflowRuns, workflowConnectionLost, type TaskReports } from './timeline-model.js';
import { ToolOutputContent } from './tool-output.js';
import { formatWorkDuration } from './turn.js';
import { hasWorkflowAgentInspector, openWorkflowInspector, WorkflowIcon, workflowPresentation, WorkflowStatus } from './workflow.js';
import css from './composer-activity.module.css';

interface Activity {
  key: string;
  inspect: (() => boolean) | undefined;
  content: ReactNode;
}

type Terminal = ToolDisplay & { detail: Extract<NonNullable<ToolDisplay['detail']>, { kind: 'bash' }> };

function runningTerminals({ tools, turns }: TaskReports, execution: SessionEntry['execution'] | undefined): Terminal[] {
  if (execution?.state !== 'ready') return [];
  return tools.filter((tool): tool is Terminal => {
    const turn = turns.get(tool.turnId);
    // Completing a background launch need not finish the command it started.
    return !!turn && !workflowConnectionLost(turn, execution) && tool.detail?.kind === 'bash'
      && (tool.detail.status === 'pending' || tool.detail.status === 'in_progress');
  }).sort((a, b) => (a.detail.startedAt ?? '').localeCompare(b.detail.startedAt ?? ''));
}

function TerminalGroup({ terminals }: { terminals: Terminal[] }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <ActivitySection title="终端" count={terminals.length}>
    {terminals.map(tool => {
      const { description, taskId, startedAt, status } = tool.detail;
      const title = description || tool.input || tool.title;
      return <li key={`${tool.turnId}:${tool.toolCallId}`} data-background-task-kind="bash" data-work-id={taskId ?? tool.toolCallId} data-work-status={status}>
        <details className={css.terminal}>
          <summary className={css.row} tabIndex={0}>
            <TerminalIcon size={16} />
            <span className={css.terminalInfo}>
              <span className={css.terminalTitle} title={title}>{title}</span>
              <span className={css.terminalMeta}>
                <WorkflowStatus state={status === 'pending' ? 'waiting' : 'running'} />
                {startedAt && <time dateTime={startedAt}>{formatWorkDuration(now - Date.parse(startedAt), true)}</time>}
              </span>
            </span>
            <ChevronRightIcon size={14} />
          </summary>
          <ToolOutputContent tool={tool} active />
          {!tool.text && !tool.output?.length && <p className={css.waiting}>等待终端输出…</p>}
        </details>
      </li>;
    })}
  </ActivitySection>;
}

function workflowActivities(runtime: UiRuntime, { tools, turns }: TaskReports, execution: SessionEntry['execution'] | undefined): Activity[] {
  const canInspect = hasWorkflowAgentInspector(runtime);
  const background = tools.filter(tool => tool.detail?.kind === 'workflow' && tool.detail.taskId);
  return distinctWorkflowRuns(background).reverse().flatMap(tool => {
    const turn = turns.get(tool.turnId);
    if (!turn || !execution || workflowConnectionLost(turn, execution)) return [];
    const { state, title } = workflowPresentation(tool, isTurnRunning(turn), false);
    if (state !== 'running' && state !== 'waiting') return [];
    return [{
      key: `${tool.turnId}:${tool.toolCallId}`,
      inspect: canInspect ? () => openWorkflowInspector(tool) : undefined,
      content: <>
        <span className={css.workflowIcon}><WorkflowIcon /></span>
        <span className={css.name} title={title}>{title}</span>
        <WorkflowStatus state={state} />
      </>,
    }];
  });
}

function ActivitySection({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  if (!count) return null;
  return <details className={css.group} open>
    <summary tabIndex={0}>{title}<span>{count} 个后台运行</span><ChevronDownIcon size={13} /></summary>
    <ul>{children}</ul>
  </details>;
}

function ActivityGroup({ title, items, close }: { title: string; items: Activity[]; close(): void }) {
  return <ActivitySection title={title} count={items.length}>
    {items.map(({ key, content, inspect }) => <li key={key}>
      {inspect ? <button className={css.row} type="button" onClick={() => { if (inspect()) close(); }}>
        {content}<ChevronRightIcon size={14} />
      </button> : <div className={css.row}>{content}</div>}
    </li>)}
  </ActivitySection>;
}

function ActivityTrigger({ terminals, workflows, agents }: { terminals: Terminal[]; workflows: Activity[]; agents: Activity[] }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const total = terminals.length + workflows.length + agents.length;
  const direct = total === 1 && !open ? workflows[0]?.inspect : undefined;
  const counts = [terminals.length && `终端 ${terminals.length}`, workflows.length && `工作流 ${workflows.length}`, agents.length && `子代理 ${agents.length}`].filter(Boolean);
  const label = `后台任务，${counts.join('，')}，共 ${total} 个`;
  const title = direct ? '打开工作流详情' : counts.length > 1 ? '打开运行中的后台任务'
    : terminals.length ? '运行中的终端' : workflows.length ? '打开运行中的工作流' : '打开运行中的子代理';
  function toggle() {
    if (direct?.()) return;
    setOpen(value => !value);
  }
  return <div className={css.bar}>
    <button ref={anchor} type="button" className={css.trigger} onClick={toggle}
      aria-label={label} title={title}
      aria-haspopup={direct ? undefined : 'dialog'} aria-expanded={direct ? undefined : open}
      data-background-open-target={direct ? 'workflow-run' : 'panel'} data-background-bash-count={terminals.length}
      data-background-total-count={total} data-background-workflow-count={workflows.length} data-background-subagent-count={agents.length}>
      <span className={css.typed} data-composer-background-layout="typed" aria-hidden="true">
        {terminals.length > 0 && <span><TerminalIcon size={14} />{terminals.length}</span>}
        {workflows.length > 0 && <span><WorkflowIcon size={14} />{workflows.length}</span>}
        {agents.length > 0 && <span>
          <svg width="14" height="14" viewBox="0 0 20 20" fill="currentColor">
            <rect width="20" height="20" rx="7" />
            <path d="M8 8v3m6-3v3" stroke="var(--aork-surface)" strokeWidth="3" strokeLinecap="round" />
          </svg>
          {agents.length}
        </span>}
      </span>
      <span className={css.compact} data-composer-background-layout="compact" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round">
          <path d="M2 12h5l3-9 4 18 3-9h5" />
        </svg>
        {total}
      </span>
    </button>
    <Popover anchor={anchor} open={open} onOpenChange={setOpen} label="后台任务" className={css.panel}>
      {terminals.length > 0 && <TerminalGroup terminals={terminals} />}
      <ActivityGroup title="工作流" items={workflows} close={() => setOpen(false)} />
      <ActivityGroup title="子代理" items={agents} close={() => setOpen(false)} />
    </Popover>
  </div>;
}

export function ComposerActivity({ runtime, timeline, execution }: {
  runtime: UiRuntime;
  timeline: SessionTimeline | undefined;
  execution: SessionEntry['execution'] | undefined;
}) {
  const reports = useTaskReports(runtime, timeline);
  const terminals = useMemo(() => runningTerminals(reports, execution), [reports, execution]);
  const workflows = useMemo(() => workflowActivities(runtime, reports, execution), [runtime, reports, execution]);
  const agents = useMemo(() => subagentActivities(runtime, reports, execution), [runtime, reports, execution]);
  if (!agents.length && !workflows.length && !terminals.length) return null;
  return <ActivityTrigger key={timeline?.sessionId} terminals={terminals} workflows={workflows} agents={agents} />;
}
