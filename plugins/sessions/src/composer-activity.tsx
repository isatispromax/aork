// Adapted from ZCode's ConversationBackgroundWorkTrigger (Apache-2.0, Copyright 2026 Z.AI Co., Ltd).
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { isTurnRunning, type SessionEntry, type SessionTimeline } from '@aork/contracts/session';
import type { UiRuntime } from '@aork/sdk/client';
import { useTaskReports } from './data.js';
import { ChevronDownIcon, ChevronRightIcon } from './kit/index.js';
import { Popover } from './popover.js';
import { subagentActivities } from './subagent.js';
import { distinctWorkflowRuns, workflowConnectionLost, type TaskReports } from './timeline-model.js';
import { hasWorkflowAgentInspector, openWorkflowInspector, WorkflowIcon, workflowPresentation, WorkflowStatus } from './workflow.js';
import css from './composer-activity.module.css';

interface Activity {
  key: string;
  inspect: (() => boolean) | undefined;
  content: ReactNode;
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

function ActivityGroup({ title, items, close }: { title: string; items: Activity[]; close(): void }) {
  if (!items.length) return null;
  return <details className={css.group} open>
    <summary tabIndex={0}>{title} · {items.length}<ChevronDownIcon size={13} /></summary>
    <ul>{items.map(({ key, content, inspect }) => <li key={key}>
      {inspect ? <button className={css.row} type="button" onClick={() => { if (inspect()) close(); }}>
        {content}<ChevronRightIcon size={14} />
      </button> : <div className={css.row}>{content}</div>}
    </li>)}</ul>
  </details>;
}

function ActivityTrigger({ workflows, agents }: { workflows: Activity[]; agents: Activity[] }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const total = workflows.length + agents.length;
  const direct = total === 1 && !open ? workflows[0]?.inspect : undefined;
  const counts = [workflows.length && `工作流 ${workflows.length}`, agents.length && `子代理 ${agents.length}`].filter(Boolean).join('，');
  const label = `后台任务，${counts}`;
  function toggle() {
    if (direct?.()) return;
    setOpen(value => !value);
  }
  return <div className={css.bar}>
    <button ref={anchor} type="button" className={css.trigger} onClick={toggle}
      aria-label={label} title={direct ? '打开工作流详情' : label}
      aria-haspopup={direct ? undefined : 'dialog'} aria-expanded={direct ? undefined : open}
      data-background-total-count={total} data-background-workflow-count={workflows.length} data-background-subagent-count={agents.length}>
      <span className={css.typed} data-composer-background-layout="typed" aria-hidden="true">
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
  const workflows = useMemo(() => workflowActivities(runtime, reports, execution), [runtime, reports, execution]);
  const agents = useMemo(() => subagentActivities(runtime, reports, execution), [runtime, reports, execution]);
  if (!agents.length && !workflows.length) return null;
  return <ActivityTrigger workflows={workflows} agents={agents} />;
}
