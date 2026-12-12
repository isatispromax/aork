import { useEffect, useId, useState } from 'react';
import { backgroundTasksSchema, isTurnRunning, SESSION_BACKGROUND_TASKS } from '@aork/contracts/session';
import type { BackgroundTasks, SessionEntry } from '@aork/contracts/session';
import type { ConversationDisplayMode } from '@aork/contracts/workbench';
import type { UiRuntime } from '@aork/sdk/client';
import { ChevronDownIcon, ClockIcon } from './kit/index.js';
import { SubagentRow } from './subagent.js';
import { distinctWorkflowRuns, subagentIsActive, workflowConnectionLost } from './timeline-model.js';
import { renderToolCopy } from './turn.js';
import { WorkDisclosures, useWorkDisclosure } from './work-disclosure.js';
import { WorkflowRow } from './workflow.js';
import css from './dock.module.css';

type BackgroundTask = BackgroundTasks['tasks'][number];
type Execution = SessionEntry['execution'] | undefined;
const eventTypes = ['sessions.toolChanged', 'sessions.turnChanged', 'sessions.runChanged'];

interface BackgroundTasksProps {
  runtime: UiRuntime;
  sessionId: string;
  execution: Execution;
  mode: ConversationDisplayMode;
}

function BackgroundTaskRow({ task, execution, runtime, sessionId, mode }: BackgroundTasksProps & { task: BackgroundTask }) {
  const { tool, turn } = task;
  const [open, save] = useWorkDisclosure(turn.id, `background:subagent:${tool.toolCallId}`);
  if (tool.detail?.kind === 'subagent') {
    return <SubagentRow runtime={runtime} sessionId={sessionId} mode={mode} item={{ kind: 'subagent', key: tool.toolCallId, tool, running: subagentIsActive(tool, turn, execution) }}
      open={open ?? false} onToggle={() => save(!open)} canInspect={false} />;
  }
  return <WorkflowRow runtime={runtime} sessionId={sessionId} mode={mode} tool={tool} turnRunning={isTurnRunning(turn)}
    connectionLost={workflowConnectionLost(turn, execution)} renderCopy={renderToolCopy} disclosurePrefix="background:" />;
}

export function BackgroundTasksDock(props: BackgroundTasksProps) {
  const { runtime, sessionId, execution } = props;
  const [snapshot, setSnapshot] = useState<{ runtime: UiRuntime; identity: string; value: BackgroundTasks }>();
  const [error, setError] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const identity = runtime.bootstrap.access.identity ?? '';

  useEffect(() => {
    let active = true;
    setError(false);
    const stop = runtime.observeSnapshot<unknown>(SESSION_BACKGROUND_TASKS, { sessionId }, {
      next(value) {
        if (!active) return;
        const parsed = backgroundTasksSchema.parse(value);
        if (parsed.sessionId !== sessionId) return;
        setSnapshot({ runtime, identity, value: parsed });
        setError(false);
      },
      error() { if (active) setError(true); },
    }, { owners: ['sessions'], eventTypes });
    return () => { active = false; void stop(); };
  }, [runtime, identity, sessionId]);

  const current = snapshot?.runtime === runtime && snapshot.identity === identity && snapshot.value.sessionId === sessionId ? snapshot.value : undefined;
  const tasks = distinctWorkflowRuns(current?.tasks ?? []);
  if (!tasks.length && !error) return null;
  const running = tasks.filter(({ tool, turn }) => tool.detail?.kind === 'subagent'
    ? tool.status === 'in_progress' && subagentIsActive(tool, turn, execution)
    : tool.detail?.kind === 'workflow' && tool.detail.status === 'running' && !workflowConnectionLost(turn, execution)
  ).length;
  const progress = [running > 0 && `运行中 ${running}`, current?.truncated ? `显示 ${tasks.length} 项` : `共 ${tasks.length} 项`].filter(Boolean).join(' · ');
  return <section className={css.dock} aria-label="后台任务">
    <button type="button" className={css.dockHeader} aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded(value => !value)}>
      <span className={css.dockIcon} aria-hidden="true"><ClockIcon size={16} /></span>
      <span className={css.dockTitle}>后台任务</span>
      <span className={css.dockProgress}>{error ? '状态刷新失败' : progress}</span>
      <span className={css.dockChevron} aria-hidden="true"><ChevronDownIcon size={14} /></span>
    </button>
    <div id={listId} className={css.dockBody} data-open={expanded || undefined} inert={!expanded || undefined}>
      <div className={css.dockItem}>
        {error && <p className={css.queueNote} role="status">暂时无法刷新后台任务。</p>}
        {current?.truncated && <p className={css.queueNote}>仅显示部分任务，优先显示仍在运行的任务。</p>}
        {expanded && tasks.length > 0 && <WorkDisclosures key={`${identity}:${sessionId}`} identity={identity} sessionId={sessionId}>
          <ul className={`${css.tasks} ${css.backgroundTasks}`}>
            {tasks.map(task => <li key={`${task.turn.id}:${task.tool.toolCallId}`}>
              <BackgroundTaskRow task={task} {...props} />
            </li>)}
          </ul>
        </WorkDisclosures>}
      </div>
    </div>
  </section>;
}
