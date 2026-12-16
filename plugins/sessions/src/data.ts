import { useEffect, useMemo, useRef, useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { readWorkbenchSelection, workspaceOverviewSchema } from '@aork/contracts/workspace';
import type { Workspace, WorkspaceOverview } from '@aork/contracts/workspace';
import { overviewSchema } from '@aork/contracts/agent';
import type { AgentsOverview } from '@aork/contracts/agent';
import { SESSION_BACKGROUND_TASKS, backgroundTasksSchema, sessionsProjectionSchema, sessionEnvironmentsSchema, sessionsOverviewSchema, sessionTimelineSchema, agentOptionsSchema, sessionArchivePolicySchema } from '@aork/contracts/session';
import type { BackgroundTasks, SessionsProjection, SessionsOverview, SessionTimeline, AgentOptions, SessionArchivePolicy } from '@aork/contracts/session';
import { taskReports } from './timeline-model.js';

/** What an untitled Session is called until its first accepted input titles it. */
export const UNTITLED_SESSION = '未命名会话';
/** A Session's title; an untitled one has none yet. */
export function sessionTitle(session: { readonly name?: string | undefined }): string { return session.name ?? UNTITLED_SESSION; }

/** Present persisted Agent setup errors without exposing how the connection was opened. */
export function runStatusText(reason: string): string {
  if (reason === 'Host shutdown stopped managed execution.') return '主机服务关闭时，Agent 进程已停止。';
  if (reason === 'Cancellation grace expired; managed execution was stopped.') return '取消任务超时，Agent 进程已停止。';
  if (reason === 'process launch failed or was interrupted; managed execution was stopped.') return 'Agent 进程启动失败或被中断。';
  if (reason === 'ACP initialization failed or was interrupted; managed execution was stopped.') return 'Agent 初始化失败或被中断，进程已停止。';
  if (reason === 'Critical Turn persistence failed; managed execution was stopped.') {
    return '当前轮次保存失败，Agent 进程已停止。';
  }
  if (reason === 'Agent connection or managed process exited; managed execution was stopped.') {
    return 'Agent 连接已断开，进程已停止。';
  }
  if (/^native Session (resume|fork|creation) failed or was interrupted; managed execution was stopped\.$/.test(reason)) {
    return 'Agent 连接失败，运行已停止。';
  }
  if (reason === 'Native resume needs a stopped Run of the same Session with a saved native session') {
    return '无法重新连接 Agent。请刷新会话后重试。';
  }
  return reason;
}

/** The address names the Workspace, the Session and whether the new-Session surface is up. */
export function useSelection() {
  const [selection, setSelection] = useState(() => readWorkbenchSelection(location.hash));
  useEffect(() => { const change = () => setSelection(readWorkbenchSelection(location.hash)); addEventListener('hashchange', change); return () => removeEventListener('hashchange', change); }, []);
  return selection;
}
/** A polling subscription to one query; absent until its first value, with its own failure kept
 * apart. `parse` must be a stable function (a schema's own `parse`): a new one every render would
 * resubscribe after every render and never keep a value. */
function usePolled<T>(runtime: UiRuntime, name: string, parse: (value: unknown) => T, intervalMs?: number) {
  const [value, setValue] = useState<T>();
  const [error, setError] = useState('');
  useEffect(() => { let active = true; const stop = runtime.subscribe(name, {
    next(raw) { const parsed = parse(raw); if (active) { setValue(parsed); setError(''); } },
    error(failure) { if (active) setError(failure.message); },
  }, intervalMs === undefined ? {} : { intervalMs }); return () => { active = false; void stop(); }; }, [runtime, name, parse, intervalMs]);
  return { value, error };
}
/** The Agent types and their saved Profiles, as the Agent settings owner reports them. */
export function useAgents(runtime: UiRuntime) {
  const polled = usePolled<AgentsOverview>(runtime, 'agents.overview', overviewSchema.parse);
  return { overview: polled.value, error: polled.error };
}
/** What each Agent type last negotiated, as the Sessions owner kept it; absent until the first reading. */
export function useAgentOptions(runtime: UiRuntime) {
  return usePolled<AgentOptions>(runtime, 'sessions.agentOptions', agentOptionsSchema.parse).value;
}
/** The identity's automatic archival rule as the Sessions owner keeps it, and the way to change it.
 * A saved rule shows at once from the command's own answer: saving publishes no event, so the
 * subscription alone would keep the previous reading until the next automatic archival. */
export function useArchivePolicy(runtime: UiRuntime) {
  const [policy, setPolicy] = useState<SessionArchivePolicy>();
  const [readError, setReadError] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  useEffect(() => { let active = true; const stop = runtime.observeSnapshot<SessionArchivePolicy>('sessions.archivePolicy', {}, {
    next(value) { const parsed = sessionArchivePolicySchema.parse(value); if (active) { setPolicy(parsed); setReadError(''); } }, error(failure) { if (active) setReadError(failure.message); },
  }, { owners: ['sessions'], eventTypes: ['sessions.archived'] }); return () => { active = false; void stop(); }; }, [runtime]);
  /** Resolves to whether the rule was saved. */
  async function save(inactiveDays: number): Promise<boolean> {
    if (inFlight.current) return false;
    inFlight.current = true;
    setSaving(true); setError(''); setStatus('');
    try { setPolicy(sessionArchivePolicySchema.parse(await runtime.command('sessions.setArchivePolicy', { inactiveDays }, crypto.randomUUID(), { version: 1 }))); setStatus('已保存'); return true; }
    catch (failure) { setError(failure instanceof Error ? failure.message : '自动归档设置未保存，请重试'); return false; }
    finally { inFlight.current = false; setSaving(false); }
  }
  return { policy, error: readError || error, status, saving, save };
}
export function useWorkspaces(runtime: UiRuntime) {
  const polled = usePolled<WorkspaceOverview>(runtime, 'workspace.overview', workspaceOverviewSchema.parse, 1000);
  return { workspaces: polled.value?.workspaces.filter(item => !item.managedBy) as readonly Workspace[] | undefined, error: polled.error };
}
export function useSessionsProjection(runtime: UiRuntime, refresh: string | number | null) {
  const [projection, setProjection] = useState<SessionsProjection>();
  const [projectionError, setProjectionError] = useState('');
  useEffect(() => { let active = true; const stop = runtime.observeSnapshot<SessionsProjection>('sessions.overview', {}, {
    next(value) { const parsed = sessionsProjectionSchema.parse(value); if (active) { setProjection(parsed); setProjectionError(''); } }, error(failure) { if (active) setProjectionError(failure.message); },
  }, { owners: ['sessions'] }); return () => { active = false; void stop(); }; }, [runtime, refresh]);
  return { projection, projectionError };
}
/** Every Session of this identity with its environment; a Session is listed once both readings landed. */
export function useSessions(runtime: UiRuntime, refresh: string | number | null) {
  const { projection, projectionError } = useSessionsProjection(runtime, refresh);
  const [environments, setEnvironments] = useState<Map<string, SessionsOverview['sessions'][number]['environment']>>();
  const [environmentError, setEnvironmentError] = useState('');
  useEffect(() => { let active = true; const stop = runtime.subscribe('sessions.environments', {
    next(value) { const parsed = sessionEnvironmentsSchema.parse(value); if (active) { setEnvironments(new Map(parsed.environments.map(item => [item.sessionId, item.environment]))); setEnvironmentError(''); } }, error(failure) { if (active) setEnvironmentError(failure.message); },
  }, { intervalMs: 1000 }); return () => { active = false; void stop(); }; }, [runtime, refresh]);
  const overview = projection && environments ? sessionsOverviewSchema.parse({ sessions: projection.sessions.flatMap(item => { const environment = environments.get(item.session.id); return environment ? [{ ...item, environment }] : []; }) }) : undefined;
  return { overview, projection, error: projectionError || environmentError, projectionError, environmentError };
}
/** One Session's timeline: turns, reports, messages and the plan, as the Sessions owner projects them. */
export function useTimeline(runtime: UiRuntime, sessionId: string | null, eventTypes?: readonly string[],
  merge?: (previous: SessionTimeline | undefined, next: SessionTimeline) => SessionTimeline) {
  const identity = runtime.bootstrap.access.identity;
  const [snapshot, setSnapshot] = useState<{ runtime: UiRuntime; identity: typeof identity; timeline: SessionTimeline }>();
  const [error, setError] = useState('');
  useEffect(() => {
    setSnapshot(undefined);
    setError('');
    if (!sessionId) return;
    let active = true;
    const stop = runtime.observeSnapshot<SessionTimeline>('sessions.timeline', { sessionId }, {
      next(value) {
        const parsed = sessionTimelineSchema.parse(value);
        if (!active || parsed.sessionId !== sessionId) return;
        setSnapshot(previous => {
          const current = previous?.runtime === runtime && previous.identity === identity ? previous.timeline : undefined;
          return { runtime, identity, timeline: merge ? merge(current, parsed) : parsed };
        });
        setError('');
      },
      error(failure) { if (active) setError(failure.message); },
    }, { owners: ['sessions'], ...(eventTypes ? { eventTypes } : {}) });
    return () => { active = false; void stop(); };
  }, [runtime, identity, sessionId, eventTypes, merge]);
  const belongsToSelection = snapshot?.runtime === runtime && snapshot.identity === identity && snapshot.timeline.sessionId === sessionId;
  return { timeline: belongsToSelection ? snapshot.timeline : undefined, error };
}

/** A long conversation can push a still-running task out of the timeline. Only then
 * subscribe to the Session's background reports, keeping visible calls authoritative. */
export function useTaskReports(runtime: UiRuntime, timeline: SessionTimeline | undefined) {
  const sessionId = timeline?.truncated ? timeline.sessionId : undefined;
  const identity = runtime.bootstrap.access.identity;
  const [snapshot, setSnapshot] = useState<{ runtime: UiRuntime; identity: typeof identity; value: BackgroundTasks }>();
  useEffect(() => {
    setSnapshot(undefined);
    if (!sessionId) return;
    let active = true;
    const stop = runtime.observeSnapshot(SESSION_BACKGROUND_TASKS, { sessionId }, {
      next(raw) {
        const value = backgroundTasksSchema.parse(raw);
        if (active && value.sessionId === sessionId) setSnapshot({ runtime, identity, value });
      },
    }, { owners: ['sessions'], eventTypes: ['sessions.toolChanged', 'sessions.turnChanged', 'sessions.runChanged'] });
    return () => { active = false; void stop(); };
  }, [runtime, identity, sessionId]);
  const extra = snapshot?.runtime === runtime && snapshot.identity === identity ? snapshot.value : undefined;
  return useMemo(() => taskReports(timeline, extra), [timeline, extra]);
}
