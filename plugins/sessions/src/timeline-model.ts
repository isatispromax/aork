import type { PlanEntry, SessionTimeline, ToolDisplay, Turn } from '@aork/contracts/session';

/** The conversation as it reads: every Turn is the reader's message, then what the Agent did and
 * said in the order it happened — process (reasoning, tools, plans, subagents, questions) grouped
 * between spans of reply. deepseek-harness's ChatFlow and process groups (ui-chat, MIT), derived
 * from the Sessions owner's timeline instead of its own event journal. */
export type ProcessItem =
  | { kind: 'thought'; key: string; text: string; running: boolean }
  | { kind: 'plan'; key: string; tool: ToolDisplay; running: boolean }
  | { kind: 'subagent'; key: string; tool: ToolDisplay; running: boolean }
  | { kind: 'question'; key: string; tool: ToolDisplay; running: boolean }
  | { kind: 'tool'; key: string; tool: ToolDisplay; running: boolean };
export type Block =
  | { kind: 'assistant'; key: string; text: string; streaming: boolean; activityId?: string }
  | { kind: 'process'; key: string; items: ProcessItem[]; running: boolean; summary: string };
export interface TurnNode {
  turn: Turn;
  /** The reader's message; absent only when the bounded view dropped it (the full input stays reachable). */
  user?: { text: string; truncated: boolean };
  blocks: Block[];
  /** Dispatching, running or being cancelled. */
  running: boolean;
}

const active = (turn: Turn) => ['dispatching', 'running', 'cancelling'].includes(turn.state);
type Entry = { order: number; sort: number; value: { kind: 'message'; role: 'agent' | 'thought'; sequence: number; text: string; messageId?: string } | { kind: 'tool'; tool: ToolDisplay } };

/** Reports and messages interleave by arrival order; records from before that was kept fall back
 * to their own order, reports first. */
function entriesOf(timeline: SessionTimeline, turn: Turn): Entry[] {
  const messages = timeline.messages.filter(message => message.turnId === turn.id && (message.role === 'agent' || message.role === 'thought'));
  const tools = timeline.tools.filter(tool => tool.turnId === turn.id);
  return [
    ...messages.map(message => ({ order: message.order ?? message.sequence, sort: message.sequence, value: { kind: 'message' as const, role: message.role as 'agent' | 'thought', sequence: message.sequence, text: message.text, ...(message.messageId !== undefined ? { messageId: message.messageId } : {}) } })),
    ...tools.map((tool, index) => ({ order: tool.order ?? -1000 + index, sort: -1000 + index, value: { kind: 'tool' as const, tool } })),
  ].sort((left, right) => left.order - right.order || left.sort - right.sort);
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

/** Which detail a report carries, as the Runtime read it from the Agent. A row runs with its own
 * record, not with its Turn: the caller passes the record's queued-or-executing state (a settled
 * Turn never streams a row on, and a running Turn streams only the rows still owed — dsh and
 * ZCode animate the active rows, not every row of the Turn). */
export function itemOf(tool: ToolDisplay, running: boolean): ProcessItem {
  const kind = tool.detail?.kind;
  const base = { key: `${tool.turnId}:${tool.toolCallId}`, tool, running };
  if (kind === 'plan') return { kind: 'plan', ...base };
  if (kind === 'subagent') return { kind: 'subagent', ...base };
  if (kind === 'question') return { kind: 'question', ...base };
  return { kind: 'tool', ...base };
}

export function buildTimeline(timeline: SessionTimeline): TurnNode[] {
  return timeline.turns.map(turn => {
    const running = active(turn);
    const user = timeline.messages.find(message => message.id === `${turn.id}:user`);
    const blocks: Block[] = [];
    let process: Extract<Block, { kind: 'process' }> | undefined;
    const openProcess = (): Extract<Block, { kind: 'process' }> => {
      if (!process) { process = { kind: 'process', key: `process:${blocks.length}:${turn.id}`, items: [], running, summary: '' }; blocks.push(process); }
      return process;
    };
    const entries = entriesOf(timeline, turn);
    const lastEntry = entries.length - 1;
    for (const [index, entry] of entries.entries()) {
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
      // A tool row runs while its record is queued or executing (a question is created `pending`
      // and only settles when answered; a subagent pending its first report): settled or failed
      // records never run, and nothing runs once the Turn has settled.
      if (entry.value.kind === 'tool') { openProcess().items.push(itemOf(entry.value.tool, running && (entry.value.tool.status === 'pending' || entry.value.tool.status === 'in_progress'))); continue; }
      process = undefined;
      const last = blocks.at(-1);
      if (last?.kind === 'assistant') last.text += entry.value.text;
      else blocks.push({ kind: 'assistant', key: `assistant:${entry.value.sequence}`, text: entry.value.text, streaming: false });
    }
    // The reply is still streaming while the Turn runs and nothing came after its last span.
    const tail = blocks.at(-1);
    if (running && tail?.kind === 'assistant') tail.streaming = true;
    for (const block of blocks) if (block.kind === 'process') { block.summary = groupSummary(block.items); block.running = running; }
    return { turn, ...(user ? { user: { text: user.text, truncated: user.truncated === true } } : {}), blocks, running };
  });
}
export type { PlanEntry };
