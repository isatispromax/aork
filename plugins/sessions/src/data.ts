import { useEffect, useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { readWorkbenchSelection, workspaceOverviewSchema } from '@aork/contracts/workspace';
import type { Workspace, WorkspaceOverview } from '@aork/contracts/workspace';
import { overviewSchema } from '@aork/contracts/agent';
import type { AgentsOverview } from '@aork/contracts/agent';
import { sessionsProjectionSchema, sessionEnvironmentsSchema, sessionsOverviewSchema, sessionTimelineSchema, agentOptionsSchema } from '@aork/contracts/session';
import type { SessionsProjection, SessionsOverview, SessionTimeline, AgentOptions } from '@aork/contracts/session';

/** What an untitled Session is called until its first accepted input titles it. */
export const UNTITLED_SESSION = '未命名会话';
/** A Session's title; an untitled one has none yet. */
export function sessionTitle(session: { readonly name?: string | undefined }): string { return session.name ?? UNTITLED_SESSION; }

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
export function useWorkspaces(runtime: UiRuntime) {
  const polled = usePolled<WorkspaceOverview>(runtime, 'workspace.overview', workspaceOverviewSchema.parse, 1000);
  return { workspaces: polled.value?.workspaces as readonly Workspace[] | undefined, error: polled.error };
}
/** Every Session of this identity with its environment; a Session is listed once both readings landed. */
export function useSessions(runtime: UiRuntime, refresh: string | number | null) {
  const [projection, setProjection] = useState<SessionsProjection>();
  const [environments, setEnvironments] = useState<Map<string, SessionsOverview['sessions'][number]['environment']>>();
  const [projectionError, setProjectionError] = useState(''); const [environmentError, setEnvironmentError] = useState('');
  useEffect(() => { let active = true; const stop = runtime.observeSnapshot<SessionsProjection>('sessions.overview', {}, {
    next(value) { const parsed = sessionsProjectionSchema.parse(value); if (active) { setProjection(parsed); setProjectionError(''); } }, error(failure) { if (active) setProjectionError(failure.message); },
  }, { owners: ['sessions'] }); return () => { active = false; void stop(); }; }, [runtime, refresh]);
  useEffect(() => { let active = true; const stop = runtime.subscribe('sessions.environments', {
    next(value) { const parsed = sessionEnvironmentsSchema.parse(value); if (active) { setEnvironments(new Map(parsed.environments.map(item => [item.sessionId, item.environment]))); setEnvironmentError(''); } }, error(failure) { if (active) setEnvironmentError(failure.message); },
  }, { intervalMs: 1000 }); return () => { active = false; void stop(); }; }, [runtime, refresh]);
  const overview = projection && environments ? sessionsOverviewSchema.parse({ sessions: projection.sessions.flatMap(item => { const environment = environments.get(item.session.id); return environment ? [{ ...item, environment }] : []; }) }) : undefined;
  return { overview, error: projectionError || environmentError, projectionError, environmentError };
}
/** One Session's timeline: turns, reports, messages and the plan, as the Sessions owner projects them. */
export function useTimeline(runtime: UiRuntime, sessionId: string | null) {
  const [timeline, setTimeline] = useState<SessionTimeline>(); const [error, setError] = useState('');
  useEffect(() => { setTimeline(undefined); setError(''); if (!sessionId) return; let active = true;
    const stop = runtime.observeSnapshot<SessionTimeline>('sessions.timeline', { sessionId }, { next(value) { const parsed = sessionTimelineSchema.parse(value); if (active) { setTimeline(parsed); setError(''); } }, error(failure) { if (active) setError(failure.message); } }, { owners: ['sessions'] });
    return () => { active = false; void stop(); };
  }, [runtime, sessionId]);
  return { timeline: timeline?.sessionId === sessionId ? timeline : undefined, error };
}
