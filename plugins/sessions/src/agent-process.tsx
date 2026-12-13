import type { UiRuntime } from '@aork/sdk/client';
import { isSessionWorking, type SessionEntry } from '@aork/contracts/session';
import { ActivityIndicator } from '@aork/ui';
import { InspectIcon, RefreshIcon, StateDot, StopIcon } from './kit/index.js';
import { runStatusText } from './data.js';
import { processLabel, useRunControl } from './run-control.js';
import css from './conversation.module.css';

export function AgentProcess({ runtime, entry, queryError, stale, menu = false }: {
  runtime: UiRuntime; entry: SessionEntry; queryError: string; stale: boolean; menu?: boolean;
}) {
  const { session, execution } = entry;
  const { state, canStart, canStop, change, error } = useRunControl(runtime, session.id, entry, queryError);
  const start = () => void change('start');
  const stop = () => void change('stop');
  if (session.status === 'archived') return menu ? null : <span data-run-state="archived">已归档</span>;
  if (menu) {
    if (state === 'not-started') return <button disabled={!canStart} onClick={start}>启动运行</button>;
    if (state === 'starting' || state === 'ready') return <button disabled={!canStop || stale} onClick={stop}>结束运行</button>;
    return null;
  }

  const starting = state === 'starting';
  const active = !stale && (starting || state === 'stopping' || isSessionWorking(entry));
  const status = stale ? '状态待同步' : processLabel(entry, state);
  const pid = !stale && execution.state === 'ready' ? execution.processIdentity?.pid : undefined;
  const reason = execution.state === 'stopped' && execution.reason ? runStatusText(execution.reason) : undefined;
  const summary = state === 'ready' && !stale ? `Agent 进程运行中 · ${active ? '执行任务' : '空闲'}` : `Agent · ${status}`;
  const description = [summary, pid && `PID ${pid}`, reason, '查看会话与运行详情'].filter(Boolean).join(' · ');
  const unavailable = queryError || (entry.environment.status !== 'open' || entry.environment.directory.status !== 'available'
    ? '工作区或目录不可用，请检查后再连接' : '');
  const connect = state === 'stopped' ? '重新连接 Agent' : '启动 Agent';
  const check = () => {
    if (execution.state !== 'unknown') return;
    const panel = document.getElementById(`reconciliation-${execution.runId}`);
    panel?.focus({ preventScroll: true });
    panel?.scrollIntoView({ block: 'center' });
  };

  return <div className={css.process} role="group" aria-label="Agent 进程" data-run-state={state}
    data-run-activity={active || undefined} data-stale={stale || undefined}>
    <button type="button" className={css.processStatus} aria-label={description} title={description}
      onClick={() => dispatchEvent(new CustomEvent('aork:session-details', { detail: { sessionId: session.id } }))}>
      {active ? <ActivityIndicator size={12} /> :
        <StateDot state={stale || state === 'unknown' ? 'warning' : state === 'ready' ? 'done' : reason ? 'error' : 'idle'} />}
      <span aria-live="polite">{status}</span>
    </button>
    {(state === 'not-started' || state === 'stopped') &&
      <button type="button" className={css.processAction} aria-label={connect} title={unavailable || connect} disabled={!canStart} onClick={start}>
        {state === 'stopped' ? <RefreshIcon /> : <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M4 2.5v11L13 8z" /></svg>}
        <span>{connect}</span>
      </button>}
    {(starting || state === 'ready') &&
      <button type="button" className={css.processAction} data-stop-run aria-label="停止 Agent 进程"
        title="停止 Agent 进程并中断当前任务，保留会话和待发队列" disabled={!canStop || stale} onClick={stop}>
        <StopIcon size={15} /><span>停止进程</span>
      </button>}
    {state === 'unknown' && <button type="button" className={css.processAction} onClick={check} aria-label="核对运行" title="查看中断核对">
      <InspectIcon /><span>核对运行</span>
    </button>}
    {error && <p role="alert" className={`${css.error} ${css.agentError}`}>{error}</p>}
  </div>;
}
