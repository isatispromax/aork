import { useSyncExternalStore } from 'react';
import { isSessionWorking, type SessionEntry } from '@aork/contracts/session';
import type { UiRuntime } from '@aork/sdk/client';
import { composerState, type RunRequest } from './composer-draft.js';
import { runStatusText } from './data.js';
import { abortFirstSend, readFirstSendState, updateFirstSendState, useFirstSendState } from './first-send.js';

const labels = {
  'not-started': '尚未启动', starting: '正在启动', ready: '运行已就绪', stopping: '正在停止',
  stopped: '运行已结束', unknown: '运行状态未知', loading: '正在读取',
};

export function processLabel(entry: SessionEntry, state: keyof typeof labels = entry.execution.state) {
  const run = entry.execution;
  if (state === 'ready' && isSessionWorking(entry)) return entry.currentTurn?.state === 'cancelling' ? '正在取消任务' : '进程运行中';
  if (state === 'starting' && run.state !== 'not-started' && (run.state === 'stopped' || run.generation > 1)) return '正在重连';
  if (state === 'stopped' && run.state === 'stopped' && run.reason) return '已断开';
  return labels[state];
}

export function useRunControl(runtime: UiRuntime, sessionId: string, entry: SessionEntry | undefined, queryError: string) {
  const identity = runtime.bootstrap.access.identity ?? '';
  const store = composerState(`aork.composer:${identity}:${sessionId}`);
  // The header and menu do not need to re-render on every keystroke.
  useSyncExternalStore(store.subscribe, () => store.getSnapshot().runRequest);
  useSyncExternalStore(store.subscribe, () => store.getSnapshot().operation !== null);
  const pending = useFirstSendState(identity, sessionId);
  return { ...runControl(runtime, identity, sessionId, entry, queryError), pending };
}

/** The header, menu and composer are separate views with independent snapshots. Share the
 * command lock and retry ID. A successful receipt only advances the UI to starting/stopping
 * until each view observes the new generation or the end of the exact Run it stopped. */
export function runControl(runtime: Pick<UiRuntime, 'command'>, identity: string, sessionId: string, entry: SessionEntry | undefined, queryError: string) {
  const store = composerState(`aork.composer:${identity}:${sessionId}`);
  const { runRequest: request, operation } = store.getSnapshot();
  const pending = readFirstSendState(identity, sessionId);
  const execution = entry?.execution;
  const generation = execution && execution.state !== 'not-started' ? execution.generation : 0;
  const inactive = execution?.state === 'not-started' || execution?.state === 'stopped';
  const live = execution?.state === 'starting' || execution?.state === 'ready';
  const current = request?.generation === generation && (request.action === 'start' ? inactive : live) ? request : undefined;
  const transition = current && !current.error ? current.action : undefined;
  const state = transition === 'start' ? 'starting' : transition === 'stop' ? 'stopping' : execution?.state ?? 'loading';
  const open = entry?.session.status === 'open';
  const sessionOpen = open && entry.environment.status === 'open' && entry.environment.directory.status === 'available' && !queryError;
  const canStart = sessionOpen && inactive && !transition && !operation && (!pending.first || Boolean(pending.error));
  const canStop = open && live && !transition && !operation;

  async function change(action: RunRequest['action']) {
    const latest = store.getSnapshot();
    if (!execution || latest.operation || latest.runRequest !== request || (action === 'start' ? !canStart : !canStop)) return;
    const { first, stage, error: inputError } = readFirstSendState(identity, sessionId);
    if (action === 'start' && first && !inputError) return;
    const attempt = { action, generation, commandId: current?.commandId ?? crypto.randomUUID() };
    // Connecting a process is not permission to retry a failed first input, even after a reload.
    const abort = first && !first.paused && stage !== 'sending';
    if (abort) abortFirstSend(identity, sessionId);
    store.setRunRequest(attempt, true);
    try {
      if (action === 'start') {
        await runtime.command('sessions.startRun', { sessionId }, attempt.commandId, { version: 1 });
      } else if (execution.state === 'starting' || execution.state === 'ready') {
        await runtime.command('sessions.endRun', { runId: execution.runId }, attempt.commandId, { version: 1 });
      }
      store.setRunRequest(attempt, false);
    } catch (failure) {
      const error = failure instanceof Error && failure.message ? runStatusText(failure.message)
        : action === 'start' ? 'Agent 启动结果未确认，可重试' : '停止结果未确认，可重试';
      if (abort && !inputError && readFirstSendState(identity, sessionId).first?.sendCommandId === first.sendCommandId) {
        updateFirstSendState(identity, sessionId, { stage: '', error });
      }
      store.setRunRequest({ ...attempt, error }, false);
    }
  }

  return { state, sessionOpen, canStart, canStop, awaitingStart: transition === 'start', change, error: current?.error } as const;
}
