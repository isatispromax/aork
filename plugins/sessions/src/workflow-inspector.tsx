import { useEffect, useMemo, useState } from 'react';
import {
  SESSION_BACKGROUND_TASKS, backgroundTasksSchema, isTurnRunning,
  type BackgroundTasks,
} from '@aork/contracts/session';
import type { ConversationDisplayMode, InspectorTabContext } from '@aork/contracts/workbench';
import type { UiRuntime, ViewProps } from '@aork/sdk/client';
import { useSessionsProjection, useTimeline } from './data.js';
import { renderToolCopy } from './turn.js';
import { workflowConnectionLost } from './timeline-model.js';
import { WorkDisclosures } from './work-disclosure.js';
import {
  readWorkflowAddress, workflowPresentation, WorkflowAgentOutput, WorkflowDetails, WorkflowStatus,
  type WorkflowAddress,
} from './workflow.js';
import css from './workflow-inspector.module.css';

type WorkflowTab = InspectorTabContext['tab'];

function WorkflowPanel({ runtime, tab, sessionId, address, mode }: {
  runtime: UiRuntime;
  tab: WorkflowTab;
  sessionId: string;
  address: WorkflowAddress;
  mode?: ConversationDisplayMode | undefined;
}) {
  const { timeline } = useTimeline(runtime, sessionId);
  const { projection } = useSessionsProjection(runtime, sessionId);
  const execution = projection?.sessions.find(entry => entry.session.id === sessionId)?.execution;
  const timelineTool = timeline?.tools.find(record => record.turnId === address.turnId && record.toolCallId === address.toolCallId);
  const useBackgroundReport = timeline !== undefined && timelineTool === undefined;
  const [backgroundReport, setBackgroundReport] = useState<BackgroundTasks['tasks'][number]>();
  useEffect(() => {
    if (!useBackgroundReport) return;
    let active = true;
    const stop = runtime.observeSnapshot(SESSION_BACKGROUND_TASKS, { sessionId }, {
      next(value) {
        const snapshot = backgroundTasksSchema.parse(value);
        if (active && snapshot.sessionId === sessionId) {
          setBackgroundReport(snapshot.tasks.find(({ tool }) => tool.turnId === address.turnId && tool.toolCallId === address.toolCallId));
        }
      },
    }, { owners: ['sessions'], eventTypes: ['sessions.toolChanged', 'sessions.turnChanged', 'sessions.runChanged'] });
    return () => { active = false; void stop(); };
  }, [runtime, sessionId, address.turnId, address.toolCallId, useBackgroundReport]);
  const turn = timeline?.turns.find(record => record.id === address.turnId) ?? backgroundReport?.turn;
  const tool = timelineTool ?? backgroundReport?.tool;
  const presentation = tool && workflowPresentation(tool, !!turn && isTurnRunning(turn), workflowConnectionLost(turn, execution));
  const phaseTitle = presentation?.detail.phases?.find(phase => phase.index === address.phaseIndex)?.title;
  const runTitle = !address.agent && (phaseTitle ?? presentation?.title);
  useEffect(() => { if (runTitle) tab.setTitle(runTitle); }, [tab, runTitle]);
  if (!tool || !presentation) return <p className={css.message} role="status">{timeline ? '暂无工作流记录。' : '正在读取工作流…'}</p>;

  return <WorkDisclosures identity={runtime.bootstrap.access.identity ?? ''} sessionId={sessionId}>
    {address.agent ? <WorkflowAgentOutput runtime={runtime} sessionId={sessionId} tool={tool} presentation={presentation}
      target={address.agent} tab={tab} mode={mode} />
      : <section className={css.panel} aria-label="工作流运行详情">
        <header className={css.header}>
          <h2>{presentation.title}</h2>
          <WorkflowStatus state={presentation.state} />
        </header>
        <div className={css.details}>
          <WorkflowDetails tool={tool} presentation={presentation} renderCopy={renderToolCopy} phaseIndex={address.phaseIndex} />
        </div>
      </section>}
  </WorkDisclosures>;
}

export function WorkflowAgentInspector({ runtime, context }: ViewProps) {
  const inspector = context as InspectorTabContext | undefined;
  const tab = inspector?.tab;
  const address = useMemo(() => readWorkflowAddress(tab?.content), [tab?.content]);
  if (!tab?.sessionId || !address) {
    return <section className={css.panel} aria-label="工作流 Agent 输出">
      <p className={css.message}>从工作流关系图中选择一个 Agent。</p>
    </section>;
  }
  return <WorkflowPanel key={`${runtime.bootstrap.access.identity}:${tab.sessionId}:${tab.content}`} runtime={runtime} tab={tab}
    sessionId={tab.sessionId} address={address} mode={inspector?.preferences?.conversationDisplay} />;
}
