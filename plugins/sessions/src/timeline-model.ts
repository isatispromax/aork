import { isTurnRunning } from '@aork/contracts/session';
import type { BackgroundTasks, PlanEntry, SessionEntry, SessionTimeline, ToolDisplay, Turn, WorkflowDetail } from '@aork/contracts/session';

/** The conversation as it reads: every Turn is the reader's message, then what the Agent did and
 * said in the order it happened — process (reasoning, tools, plans, subagents, questions) grouped
 * between spans of reply. deepseek-harness's ChatFlow and process groups (ui-chat, MIT), derived
 * from the Sessions owner's timeline instead of its own event journal. */
export type ProcessItem =
  | { kind: 'thought'; key: string; text: string; running: boolean }
  | { kind: 'plan'; key: string; tool: ToolDisplay; running: boolean }
  | { kind: 'subagent'; key: string; tool: ToolDisplay; running: boolean }
  | { kind: 'question'; key: string; tool: ToolDisplay; running: boolean }
  | { kind: 'tool'; key: string; tool: ToolDisplay; running: boolean; statusUnknown?: boolean };
export type Block =
  | { kind: 'assistant'; key: string; text: string; streaming: boolean; activityId?: string }
  | { kind: 'guide'; key: string; status: NonNullable<TimelineMessage['guide']>; message: TimelineMessage }
  | { kind: 'workflow'; key: string; tool: ToolDisplay; turnRunning: boolean }
  | { kind: 'process'; key: string; items: ProcessItem[]; running: boolean; summary: string };
export interface TurnNode {
  turn: Turn;
  /** The reader's message; absent only when the bounded view dropped it (the full input stays reachable). */
  user?: { text: string; truncated: boolean };
  blocks: Block[];
  /** Dispatching, running or being cancelled. */
  running: boolean;
}

type TimelineMessage = SessionTimeline['messages'][number];
type Entry = {
  order: number;
  sort: number;
  value: Extract<Block, { kind: 'guide' }>
    | { kind: 'message'; role: 'agent' | 'thought'; sequence: number; text: string }
    | { kind: 'tool'; tool: ToolDisplay };
};

/** Only use visible reasoning or the public output of a think tool. A blank marker
 * has no preview. Appending another chunk to the same line keeps its animation key. */
export function streamingThoughtLine(item: ProcessItem | undefined) {
  if (!item?.running) return;
  const text = item.kind === 'thought' ? item.text : item.kind === 'tool' && item.tool.kind === 'think' ? item.tool.text : undefined;
  const end = text?.trimEnd();
  if (!end) return;
  const start = Math.max(end.lastIndexOf('\n'), end.lastIndexOf('\r')) + 1;
  return { key: `${item.key}:${start}`, text: end.slice(start).trimStart() };
}

function indexByTurn<T extends { turnId: string }>(records: readonly T[]): Map<string, T[]> {
  const index = new Map<string, T[]>();
  for (const record of records) {
    const entries = index.get(record.turnId);
    if (entries) entries.push(record);
    else index.set(record.turnId, [record]);
  }
  return index;
}

/** Reports and messages interleave by arrival order; records from before that was kept fall back
 * to their own order, reports first. */
function entriesOf(messages: readonly TimelineMessage[], tools: readonly ToolDisplay[]): Entry[] {
  const entries: Entry[] = [];
  for (const message of messages) {
    const position = { order: message.order ?? message.sequence, sort: message.sequence };
    if (message.role === 'user') {
      // Only the original input belongs above the Turn. A guide separates work at its actual arrival.
      if (message.guide) entries.push({ ...position, value: {
        kind: 'guide', key: `guide:${message.id}`, status: message.guide, message,
      } });
    } else entries.push({ ...position, value: { kind: 'message', role: message.role, sequence: message.sequence, text: message.text } });
  }
  for (const [index, tool] of tools.entries()) entries.push({
    order: tool.order ?? -1000 + index, sort: -1000 + index, value: { kind: 'tool', tool },
  });
  return entries.sort((left, right) => left.order - right.order || left.sort - right.sort);
}

const kindLabels: Record<string, [string, string]> = {
  read: ['读取', '个文件'], search: ['搜索', '次'], edit: ['修改', '个文件'], delete: ['删除', '个文件'], move: ['移动', '个文件'],
  execute: ['运行', '条命令'], fetch: ['访问', '个页面'], think: ['思考', '段'], switch_mode: ['切换模式', '次'],
};
/** One line naming what a group did, in dsh's processTitle form ("Read 3 files and Ran 2 commands"). */
export function groupSummary(items: readonly ProcessItem[]): string {
  const counts = new Map<string, number>();
  let thought = false; let subagents = 0; let plan = false; let question = false;
  for (const item of items) {
    if (item.kind === 'thought') thought = true;
    else if (item.kind === 'plan') plan = true;
    else if (item.kind === 'question') question = true;
    else if (item.kind === 'subagent') subagents++;
    else { const kind = item.tool.kind && kindLabels[item.tool.kind] ? item.tool.kind : 'other'; counts.set(kind, (counts.get(kind) ?? 0) + 1); }
  }
  const parts: string[] = [];
  if (thought) parts.push('思考');
  for (const [kind, count] of counts) { const [verb, unit] = kind === 'other' ? ['调用', '个工具'] : kindLabels[kind]!; parts.push(count > 1 ? `${verb} ${count} ${unit}` : verb); }
  if (plan) parts.push('更新任务');
  if (question) parts.push(questionText(items));
  if (subagents) parts.push(subagents > 1 ? `派出 ${subagents} 个子代理` : '派出子代理');
  return parts.join(' · ') || '执行过程';
}
function questionText(items: readonly ProcessItem[]): string {
  for (const item of items) if (item.kind === 'question') return item.tool.detail?.kind === 'question' && item.tool.detail.outcome !== undefined && item.tool.detail.outcome !== 'cancelled' ? '向你提问并得到回答' : '向你提问';
  return '向你提问';
}

/** "2/5 已完成", and the task in progress: a plan row's one line (ZCode's todo row). */
export function planProgress(entries: ReadonlyArray<{ content: string; status: string }>): { done: number; active: string | undefined; pending: number } {
  const done = entries.filter(entry => entry.status === 'completed').length;
  const activeEntry = entries.find(entry => entry.status === 'in_progress');
  return { done, active: activeEntry?.content, pending: entries.length - done - entries.filter(entry => entry.status === 'in_progress').length };
}

/** Which detail a report carries, as the Runtime read it from the Agent. The caller passes whether
 * the record is still queued or executing. */
export function itemOf(tool: ToolDisplay, running: boolean): ProcessItem {
  const kind = tool.detail?.kind;
  const base = { key: `${tool.turnId}:${tool.toolCallId}`, tool, running };
  if (kind === 'plan') return { kind: 'plan', ...base };
  if (kind === 'subagent') return { kind: 'subagent', ...base };
  if (kind === 'question') return { kind: 'question', ...base };
  return { kind: 'tool', ...base };
}

export function isWorkflowReport(tool: ToolDisplay): boolean {
  return tool.detail?.kind === 'workflow' || (!tool.detail && /^workflow$/i.test(tool.name ?? tool.title));
}

/** Old turns only retain the string Claude used to describe a successful launch. */
export function legacyLaunch(text: string | undefined): WorkflowDetail | undefined {
  if (!text?.startsWith('Workflow launched in background. Task ID: ')) return undefined;
  const lines = text.split(/\r?\n/);
  function field(prefix: string): string | undefined {
    return lines.find(line => line.startsWith(prefix))?.slice(prefix.length).trim() || undefined;
  }
  const taskId = field('Workflow launched in background. Task ID: ');
  const summary = field('Summary: ');
  const runId = field('Run ID: ');
  const scriptPath = field('Script file: ');
  return { kind: 'workflow', taskId, summary, runId, scriptPath };
}

/** A launch and its async report can carry different tool IDs. Only coalesce known runs
 * in the same Turn. Keep the original order, and prefer the report with the actual graph. */
export function distinctWorkflowRuns(tools: readonly ToolDisplay[]): ToolDisplay[] {
  type Match = { index: number; runId?: string | undefined; rank: number };
  const seen = new Map<string, Match>();
  const result: ToolDisplay[] = [];
  for (const tool of tools) {
    if (!isWorkflowReport(tool)) {
      result.push(tool);
      continue;
    }
    const detail = tool.detail?.kind === 'workflow' ? tool.detail : undefined;
    const launch = legacyLaunch(tool.text);
    const runId = detail?.runId || launch?.runId;
    const taskId = detail?.taskId || launch?.taskId;
    const runKey = runId && `${tool.turnId}:run:${runId}`;
    const taskKey = taskId && `${tool.turnId}:task:${taskId}`;
    // A launch may carry both IDs while a later update only carries the task ID.
    // Never collapse two explicitly different runs, even if they share a task.
    const prior = (runKey && seen.get(runKey)) || (taskKey && seen.get(taskKey));
    const rank = detail?.agents?.length ? 3 : detail?.phases?.length ? 2 : detail ? 1 : 0;
    let match: Match;
    if (prior && (!runId || !prior.runId || prior.runId === runId)) {
      match = prior;
      match.runId ||= runId;
      if (rank > match.rank) {
        result[match.index] = tool;
        match.rank = rank;
      }
    } else {
      match = { index: result.length, runId, rank };
      result.push(tool);
    }
    if (runKey) seen.set(runKey, match);
    if (taskKey) seen.set(taskKey, match);
  }
  return result;
}

type TaskTurn = BackgroundTasks['tasks'][number]['turn'];
export interface TaskReports {
  turns: ReadonlyMap<string, TaskTurn>;
  tools: readonly ToolDisplay[];
}

/** Supplement the bounded timeline with older calls. An overlapping snapshot may
 * still say "running" after the timeline has already received the result. */
export function taskReports(timeline: SessionTimeline | undefined, extra?: BackgroundTasks): TaskReports {
  const turns = new Map<string, TaskTurn>(timeline?.turns.map(turn => [turn.id, turn]));
  const tools = timeline?.tools ?? [];
  if (!timeline?.truncated || !extra?.tasks.length || extra.sessionId !== timeline.sessionId) return { turns, tools };
  const visible = new Set(tools.map(tool => `${tool.turnId}:${tool.toolCallId}`));
  const older: ToolDisplay[] = [];
  for (const { turn, tool } of extra.tasks) {
    if (!turns.has(turn.id)) turns.set(turn.id, turn);
    if (!visible.has(`${tool.turnId}:${tool.toolCallId}`)) older.push(tool);
  }
  return { turns, tools: [...older.reverse(), ...tools] };
}

export function workflowConnectionLost(turn: Pick<Turn, 'inherited' | 'runId' | 'generation'> | undefined, execution: SessionEntry['execution'] | undefined): boolean {
  if (!turn) return false;
  if (turn.inherited) return true;
  if (!execution) return false;
  return execution.state === 'not-started' || execution.state === 'stopped' || execution.state === 'unknown'
    || execution.runId !== turn.runId || execution.generation !== turn.generation;
}

export function subagentIsActive(tool: ToolDisplay, turn: Pick<Turn, 'state' | 'inherited' | 'runId' | 'generation'> | undefined, execution: SessionEntry['execution'] | undefined): boolean {
  if (!turn || tool.detail?.kind !== 'subagent' || (tool.status !== 'pending' && tool.status !== 'in_progress')) return false;
  return isTurnRunning(turn) || (tool.detail.background === true && !tool.detail.trackingUnavailable
    && execution?.state === 'ready' && !workflowConnectionLost(turn, execution));
}

/** Ordinary queued inputs have one home in the composer. An immediate send moves to the
 * transcript as soon as the Host accepts it, unless a pause returns it to the queue. */
export function visibleInTranscript(turn: Turn, paused: boolean): boolean {
  if (turn.state === 'accepted' || turn.state === 'queued') return turn.sendNow === true && !paused;
  return turn.state !== 'removed';
}

export function buildTimeline(timeline: SessionTimeline, execution?: SessionEntry['execution']): TurnNode[] {
  const messagesByTurn = indexByTurn(timeline.messages);
  const toolsByTurn = indexByTurn(distinctWorkflowRuns(timeline.tools));
  return timeline.turns.filter(turn => visibleInTranscript(turn, timeline.dispatchPaused)).map(turn => {
    const running = isTurnRunning(turn);
    const messages = messagesByTurn.get(turn.id) ?? [];
    const user = messages.find(message => message.id === `${turn.id}:user`);
    const blocks: Block[] = [];
    let process: Extract<Block, { kind: 'process' }> | undefined;
    let precedingBoundary = 'initial';
    const openProcess = (): Extract<Block, { kind: 'process' }> => {
      if (!process) {
        // A preceding reply's last chunk or a workflow's tool id anchors the next group.
        process = { kind: 'process', key: `process:${precedingBoundary}`, items: [], running: false, summary: '' };
        blocks.push(process);
      }
      return process;
    };
    const entries = entriesOf(messages, toolsByTurn.get(turn.id) ?? []);
    const lastEntry = entries.length - 1;
    for (const [index, entry] of entries.entries()) {
      if (entry.value.kind === 'guide') {
        blocks.push(entry.value);
        precedingBoundary = entry.value.key;
        process = undefined;
        continue;
      }
      if (entry.value.kind === 'message' && entry.value.role === 'thought') {
        const group = openProcess();
        const last = group.items.at(-1);
        // A thought row runs only while it is the Turn's newest entry: a later tool (or reply)
        // settles it even though the Turn carries on. Reasoning that streams without a tool
        // between its chunks is one row.
        const rowRunning = running && index === lastEntry;
        if (last?.kind === 'thought') { last.text += entry.value.text; last.running = rowRunning; }
        else group.items.push({ kind: 'thought', key: `thought:${entry.value.sequence}`, text: entry.value.text, running: rowRunning });
        continue;
      }
      if (entry.value.kind === 'tool') {
        const { tool } = entry.value;
        if (isWorkflowReport(tool)) {
          const key = `workflow:${tool.toolCallId}`;
          blocks.push({ kind: 'workflow', key, tool, turnRunning: running });
          precedingBoundary = key;
          process = undefined;
        } else {
          const rowRunning = tool.detail?.kind === 'subagent' ? subagentIsActive(tool, turn, execution)
            : running && (tool.status === 'pending' || tool.status === 'in_progress');
          openProcess().items.push(itemOf(tool, rowRunning));
        }
        continue;
      }
      process = undefined;
      precedingBoundary = String(entry.value.sequence);
      const last = blocks.at(-1);
      if (last?.kind === 'assistant') last.text += entry.value.text;
      else blocks.push({ kind: 'assistant', key: `assistant:${entry.value.sequence}`, text: entry.value.text, streaming: false });
    }
    // The reply is still streaming while the Turn runs and nothing came after its last span.
    const tail = blocks.at(-1);
    if (running && tail?.kind === 'assistant') tail.streaming = true;
    for (const block of blocks) {
      if (block.kind !== 'process') continue;
      block.summary = groupSummary(block.items);
      // The tail stays open while awaiting the next chunk. Earlier groups stay active only for outstanding work.
      block.running = running && (block === tail || block.items.some(item => item.running));
    }
    return { turn, ...(user ? { user: { text: user.text, truncated: user.truncated === true } } : {}), blocks, running };
  });
}
export type { PlanEntry };
