import type { ToolDisplay } from '@aork/contracts/session';
import { clipToBytes, toolInputPreview } from './tool-output.js';

type ShellDetail = Extract<ToolDisplay['detail'], { kind: 'bash' }>;

const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const descriptionOf = (value: unknown) => typeof value === 'string' && value.trim()
  ? clipToBytes(value.trim(), 1000, 500) : undefined;
const taskIdOf = (value: unknown) => typeof value === 'string' && value.trim() && value.length <= 200 ? value : undefined;

export function shellCommand(rawInput: unknown): string | undefined {
  const command = record(rawInput)?.command;
  return typeof command === 'string' && command.trim() ? toolInputPreview(command) : undefined;
}

/** Never infer a background process from command syntax, arbitrary output text, or a terminal ID.
 * The AIR adapter can complete a tool call just to acknowledge the handoff to an async task. */
export function backgroundShellDetail(
  name: string | undefined, kind: string | undefined, input: unknown, output: unknown,
  meta: unknown, status: ToolDisplay['status'], prior?: ToolDisplay['detail'],
): ShellDetail | undefined {
  const previous = prior?.kind === 'bash' ? prior : undefined;
  const raw = record(input);
  const claude = record(record(meta)?.claudeCode);
  const air = record(record(record(meta)?.jetbrains)?.air);
  const backgrounded = air?.version === 1 && record(air.asyncTasks)?.backgrounded === true;
  const result = record(output);
  const response = record(claude?.toolResponse);
  const taskId = previous?.taskId ?? taskIdOf(response?.backgroundTaskId ?? result?.backgroundTaskId ?? result?.background_task_id);
  if (!previous) {
    if (!backgrounded && !taskId && raw?.run_in_background !== true && raw?.runInBackground !== true) return;
    const toolName = name ?? claude?.toolName;
    if (kind !== 'execute' && !(typeof toolName === 'string' && /^(bash|powershell|shell)$/i.test(toolName))) return;
  }
  const description = previous?.description ?? descriptionOf(raw?.description ?? raw?.command_description);
  // An existing task's own state takes precedence over a delayed tool acknowledgement.
  const state = previous?.taskId && previous.status !== 'pending' ? previous.status
    : taskId || backgrounded ? 'in_progress' : status;
  return {
    kind: 'bash', background: true, status: state,
    startedAt: previous?.startedAt ?? new Date().toISOString(),
    ...(taskId ? { taskId } : {}), ...(description ? { description } : {}),
  };
}

/** AIR sends an async lifecycle on the owning Session, including after its Turn has ended. */
export function shellTaskPatch(update: Record<string, unknown>, taskId: string, previous?: ShellDetail) {
  const spawned = update.sessionUpdate === 'async_task_spawned';
  const state = update.state;
  const status = state === 'completed' || state === 'failed' ? state
    : state === 'stopped' || state === 'cancelled' || state === 'killed' ? 'cancelled'
    : spawned || state === 'running' || update.sessionUpdate === 'async_task_progress' ? 'in_progress' : undefined;
  if (!status || (previous?.taskId && previous.taskId !== taskId)) return;
  // A stale progress update cannot revive the task. An explicit result may correct a
  // best-effort "stopped" notification when the adapter receives the final exit later.
  if (previous?.taskId && (previous.status === 'completed' || previous.status === 'failed' ||
      (previous.status === 'cancelled' && status === 'in_progress'))) return;
  const description = previous?.description ?? descriptionOf(update.description ?? update.name);
  const detail: ShellDetail = {
    kind: 'bash', background: true, taskId, status, startedAt: previous?.startedAt ?? new Date().toISOString(),
    ...(description ? { description } : {}),
  };
  const summary = update.summary ?? (spawned ? undefined : update.description);
  return { detail, ...(typeof summary === 'string' && summary.trim() ? { text: clipToBytes(summary, 8000, 4000) } : {}) };
}
