import { expect, test } from 'vitest';
import { buildTimeline, groupSummary, itemOf, planProgress } from '../plugins/sessions/src/timeline-model.ts';
import type { Block, ProcessItem, TurnNode } from '../plugins/sessions/src/timeline-model.ts';
import type { SessionTimeline, ToolDisplay, Turn } from '@aork/contracts/session';

type TimelineMessage = SessionTimeline['messages'][number];

let counter = 0;
const turn = (state: Turn['state']): Turn => {
  counter += 1;
  return { id: `turn-${counter}`, sessionId: 'session-1', runId: 'run-1', generation: 1, state, acceptanceOrder: 1, createdAt: '2026-01-01T00:00:00.000Z' };
};

const message = (turnId: string, role: 'user' | 'agent' | 'thought', sequence: number, text: string, order?: number): TimelineMessage => {
  counter += 1;
  const base = { id: role === 'user' ? `${turnId}:user` : `m-${counter}`, turnId, role, sequence, text };
  return order === undefined ? base : { ...base, order };
};
const truncatedUser = (turnId: string, text: string): TimelineMessage =>
  ({ id: `${turnId}:user`, turnId, role: 'user', sequence: 0, text, truncated: true });

type ToolOptions = { order?: number; kind?: string; text?: string; detail?: ToolDisplay['detail'] };
const tool = (turnId: string, toolCallId: string, title: string, status: ToolDisplay['status'], options: ToolOptions = {}): ToolDisplay => {
  const base = { turnId, toolCallId, title, status };
  const withText = options.text === undefined ? base : { ...base, text: options.text };
  const withKind = options.kind === undefined ? withText : { ...withText, kind: options.kind };
  const withDetail = options.detail === undefined ? withKind : { ...withKind, detail: options.detail };
  return options.order === undefined ? withDetail : { ...withDetail, order: options.order };
};

const timeline = (turns: Turn[], messages: TimelineMessage[], tools: ToolDisplay[]): SessionTimeline =>
  ({ sessionId: 'session-1', completedReplies: [], dispatchPaused: false, turns, messages, tools, truncated: false });

const planDetail = (entries: Array<{ content: string; priority: 'high' | 'medium' | 'low'; status: 'pending' | 'in_progress' | 'completed' }>): ToolDisplay['detail'] =>
  ({ kind: 'plan', entries });
const questionDetail = (outcome?: 'answered' | 'declined' | 'cancelled'): ToolDisplay['detail'] => {
  const base = { kind: 'question' as const, message: '继续吗？', schema: { type: 'object' as const, properties: { go: { type: 'string' as const, enum: ['继续'] } } } };
  return outcome === undefined ? base : { ...base, outcome };
};

const only = (nodes: TurnNode[]): TurnNode => { expect(nodes).toHaveLength(1); return nodes[0]!; };
const processes = (node: TurnNode) => node.blocks.filter((block): block is Extract<Block, { kind: 'process' }> => block.kind === 'process');
const replies = (node: TurnNode) => node.blocks.filter((block): block is Extract<Block, { kind: 'assistant' }> => block.kind === 'assistant');
const itemKeys = (node: TurnNode): string[] => processes(node).flatMap(group => group.items.map(item => item.key));
const thoughtItem = (text = '想。'): ProcessItem => { counter += 1; return { kind: 'thought', key: `thought:${counter}`, text, running: false }; };

test('thoughts, reports, plans, subagents, questions and replies interleave by arrival order', () => {
  const t = turn('completed');
  const node = only(buildTimeline(timeline([t], [
    message(t.id, 'user', 0, '帮我查一下'),
    message(t.id, 'thought', 0, '先读文件。', 0),
    message(t.id, 'agent', 1, '读完了，找到了答案。', 3),
    message(t.id, 'thought', 2, '再核对一遍。', 5),
    message(t.id, 'agent', 3, '结论如下。', 7),
  ], [
    tool(t.id, 'call-read', '读取 src/a.ts', 'completed', { order: 1, kind: 'read' }),
    tool(t.id, 'call-plan', '更新任务', 'completed', { order: 2, detail: planDetail([{ content: '读文件', priority: 'high', status: 'completed' }]) }),
    tool(t.id, 'call-agent', '派出子代理', 'completed', { order: 4, detail: { kind: 'subagent', name: 'searcher' } }),
    tool(t.id, 'call-ask', '向读者提问', 'completed', { order: 6, detail: questionDetail('answered') }),
  ])));
  expect(node.user).toEqual({ text: '帮我查一下', truncated: false });
  // Process items before the reply and after it are two groups; the reply spans sit between them.
  expect(node.blocks.map(block => block.kind)).toEqual(['process', 'assistant', 'process', 'assistant']);
  expect(processes(node).map(group => group.items.map(item => item.kind))).toEqual([['thought', 'tool', 'plan'], ['subagent', 'thought', 'question']]);
  expect(replies(node).map(reply => reply.text)).toEqual(['读完了，找到了答案。', '结论如下。']);
  expect(node.running).toBe(false);
});

test('adjacent thoughts merge into one row and adjacent replies merge into one block', () => {
  const t = turn('completed');
  const node = only(buildTimeline(timeline([t], [
    message(t.id, 'thought', 0, '第一步', 0),
    message(t.id, 'thought', 1, '、第二步', 1),
    message(t.id, 'agent', 2, '第一段', 2),
    message(t.id, 'agent', 3, '第二段', 3),
  ], [])));
  expect(node.blocks.map(block => block.kind)).toEqual(['process', 'assistant']);
  expect(processes(node)[0]!.items).toHaveLength(1);
  expect(itemKeys(node)).toEqual(['thought:0']); // the merged row keeps the first chunk's key
  const row = processes(node)[0]!.items[0]!;
  expect(row.kind === 'thought' && row.text).toBe('第一步、第二步');
  const reply = replies(node)[0]!;
  expect(reply.text).toBe('第一段第二段');
  expect(reply.key).toBe('assistant:2');
});

test('reasoning chunks split by a report stay separate rows', () => {
  const t = turn('completed');
  const node = only(buildTimeline(timeline([t], [
    message(t.id, 'thought', 0, '前一半。', 0),
    message(t.id, 'thought', 1, '后一半。', 2),
  ], [
    tool(t.id, 'call-1', '读取 src/a.ts', 'completed', { order: 1, kind: 'read' }),
  ])));
  expect(itemKeys(node)).toEqual([`thought:0`, `${t.id}:call-1`, `thought:1`]);
  expect(processes(node)[0]!.items.filter(item => item.kind === 'thought').map(item => item.kind === 'thought' && item.text)).toEqual(['前一半。', '后一半。']);
});

test('a tool update at the same order keeps its position, and a report outranks a message at that order', () => {
  const t = turn('completed');
  const build = (status: ToolDisplay['status'], text?: string) => only(buildTimeline(timeline([t], [
    message(t.id, 'thought', 0, '想到。', 2), // same order as both reports
  ], [
    tool(t.id, 'call-1', '搜索 tests', status, { order: 2, kind: 'search', ...(text === undefined ? {} : { text }) }),
    tool(t.id, 'call-2', '读取 src/a.ts', 'completed', { order: 2, kind: 'read' }),
  ])));
  const before = build('in_progress');
  const after = build('completed', '找到 3 个文件');
  // The update rewrites the record without changing its order: no row moves, no key changes.
  expect(processes(after).map(group => group.key)).toEqual(processes(before).map(group => group.key));
  expect(itemKeys(after)).toEqual(itemKeys(before));
  // Reports tie-break ahead of the message (sort −1000+index vs its sequence), array order decides among them.
  expect(itemKeys(before)).toEqual([`${t.id}:call-1`, `${t.id}:call-2`, 'thought:0']);
  expect(replies(before)).toHaveLength(0);
});

test('records kept before arrival order existed fall back: reports first, then messages by sequence', () => {
  const t = turn('completed');
  const node = only(buildTimeline(timeline([t], [
    message(t.id, 'agent', 1, '答。'),
    message(t.id, 'thought', 0, '想一。'),
    message(t.id, 'thought', 2, '想二。'),
  ], [
    tool(t.id, 'call-second', '读取 src/a.ts', 'completed', { kind: 'read' }),
    tool(t.id, 'call-first', '搜索 tests', 'completed', { kind: 'search' }),
  ])));
  // Reports take −1000+index in timeline array order; messages take their sequence (0, then 1, then 2).
  expect(node.blocks.map(block => block.kind)).toEqual(['process', 'assistant', 'process']);
  expect(itemKeys(node)).toEqual([`${t.id}:call-second`, `${t.id}:call-first`, 'thought:0', 'thought:2']);
  expect(replies(node).map(reply => reply.key)).toEqual(['assistant:1']);
  expect(replies(node).map(reply => reply.text)).toEqual(['答。']);
});

test('itemOf classifies the detail kind and a row runs with its own record, not with its Turn', () => {
  const t = turn('completed');
  const planTool = tool(t.id, 'call-plan', '更新任务', 'in_progress', { detail: planDetail([{ content: '读文件', priority: 'high', status: 'completed' }]) });
  expect(itemOf(planTool, false)).toEqual({ kind: 'plan', key: `${t.id}:call-plan`, tool: planTool, running: false });
  expect(itemOf(tool(t.id, 'call-agent', '派出子代理', 'pending', { detail: { kind: 'subagent', name: 'searcher' } }), true).kind).toBe('subagent');
  expect(itemOf(tool(t.id, 'call-ask', '向读者提问', 'completed', { detail: questionDetail('answered') }), true).kind).toBe('question');
  expect(itemOf(tool(t.id, 'call-read', '读取 src/a.ts', 'completed', { kind: 'read' }), false).kind).toBe('tool');
  expect(itemOf(tool(t.id, 'call-x', '未知调用', 'failed'), false).kind).toBe('tool');

  // A settled Turn never runs a row, whatever its records say.
  const settledNode = only(buildTimeline(timeline([t], [], [
    tool(t.id, 'call-1', '读取 src/a.ts', 'in_progress', { kind: 'read' }),
  ])));
  const settledGroup = processes(settledNode)[0]!;
  expect(settledGroup.items[0]!.running).toBe(false);
  expect(settledGroup.running).toBe(false);

  // In a running Turn a row runs with its own record: a completed call has settled even though
  // the Turn carries on, a pending or in-progress one is still owed (a question is created
  // pending and only settles when answered; a subagent pends its first report).
  const liveTurn = turn('running');
  const liveNode = only(buildTimeline(timeline([liveTurn], [], [
    tool(liveTurn.id, 'call-1', '读取 src/a.ts', 'completed', { kind: 'read' }),
    tool(liveTurn.id, 'call-2', '搜索 tests', 'in_progress', { kind: 'search' }),
    tool(liveTurn.id, 'call-3', '向读者提问', 'pending', { detail: questionDetail() }),
  ])));
  const liveGroup = processes(liveNode)[0]!;
  expect(liveGroup.items.map(item => item.running)).toEqual([false, true, true]);
  expect(liveGroup.running).toBe(true);

  // A thought row runs only while it is the Turn's newest entry.
  const thoughtNode = only(buildTimeline(timeline([liveTurn], [
    message(liveTurn.id, 'thought', 0, '前一句。', 0),
    message(liveTurn.id, 'thought', 1, '后一句。', 2),
  ], [
    tool(liveTurn.id, 'call-1', '读取 src/a.ts', 'completed', { order: 1, kind: 'read' }),
  ])));
  expect(processes(thoughtNode)[0]!.items.map(item => item.kind === 'thought' && item.running)).toEqual([false, false, true]);
});

test('groupSummary names what a group did', () => {
  const t = turn('completed');
  let call = 0;
  const read = (id: string) => itemOf(tool(t.id, id, '读取', 'completed', { kind: 'read' }), false);
  const search = () => itemOf(tool(t.id, `call-${++call}`, '搜索', 'completed', { kind: 'search' }), false);
  const execute = () => itemOf(tool(t.id, `call-${++call}`, '运行', 'completed', { kind: 'execute' }), false);
  const unknown = () => itemOf(tool(t.id, `call-${++call}`, '神秘调用', 'completed'), false);
  const plan = () => itemOf(tool(t.id, `call-${++call}`, '更新任务', 'completed', { detail: planDetail([]) }), false);
  const asking = (outcome?: 'answered' | 'declined' | 'cancelled') => itemOf(tool(t.id, `call-${++call}`, '向读者提问', 'completed', { detail: questionDetail(outcome) }), false);
  const subagent = () => itemOf(tool(t.id, `call-${++call}`, '派出子代理', 'completed', { detail: { kind: 'subagent', name: 'searcher' } }), false);

  expect(groupSummary([])).toBe('执行过程');
  expect(groupSummary([thoughtItem()])).toBe('思考');
  expect(groupSummary([read('r1')])).toBe('读取');
  expect(groupSummary([read('r1'), read('r2')])).toBe('读取 2 个文件');
  expect(groupSummary([read('r1'), read('r2'), search()])).toBe('读取 2 个文件 · 搜索');
  expect(groupSummary([execute(), execute()])).toBe('运行 2 条命令');
  expect(groupSummary([unknown()])).toBe('调用');
  expect(groupSummary([unknown(), unknown()])).toBe('调用 2 个工具');
  expect(groupSummary([plan()])).toBe('更新任务');
  expect(groupSummary([asking()])).toBe('向你提问');
  expect(groupSummary([asking('answered')])).toBe('向你提问并得到回答');
  expect(groupSummary([asking('declined')])).toBe('向你提问并得到回答');
  expect(groupSummary([asking('cancelled')])).toBe('向你提问');
  expect(groupSummary([subagent()])).toBe('派出子代理');
  expect(groupSummary([subagent(), subagent()])).toBe('派出 2 个子代理');
  expect(groupSummary([thoughtItem(), read('r1'), read('r2'), plan(), asking('answered'), subagent()]))
    .toBe('思考 · 读取 2 个文件 · 更新任务 · 向你提问并得到回答 · 派出子代理');
});

test('planProgress counts finished tasks and names the one in progress', () => {
  expect(planProgress([
    { content: '读文件', status: 'completed' },
    { content: '改代码', status: 'in_progress' },
    { content: '跑测试', status: 'pending' },
    { content: '写文档', status: 'pending' },
  ])).toEqual({ done: 1, active: '改代码', pending: 2 });
  expect(planProgress([])).toEqual({ done: 0, active: undefined, pending: 0 });
  expect(planProgress([{ content: '唯一任务', status: 'completed' }])).toEqual({ done: 1, active: undefined, pending: 0 });
});

test('each Turn reads only its own messages and reports', () => {
  const first = turn('completed');
  const second = turn('running');
  const nodes = buildTimeline(timeline([first, second], [
    message(first.id, 'user', 0, '第一条'),
    message(first.id, 'agent', 1, '第一答。', 5),
    message(second.id, 'user', 2, '第二条'),
    message(second.id, 'thought', 3, '第二条的思考。', 0),
  ], [
    tool(second.id, 'call-2', '读取 src/b.ts', 'in_progress', { order: 1, kind: 'read' }),
    tool(first.id, 'call-1', '搜索 tests', 'completed', { order: 2, kind: 'search' }),
  ]));
  expect(nodes).toHaveLength(2);
  const firstNode = nodes[0]!;
  const secondNode = nodes[1]!;
  expect(firstNode.user?.text).toBe('第一条');
  expect(replies(firstNode).map(reply => reply.text)).toEqual(['第一答。']);
  expect(itemKeys(firstNode)).toEqual([`${first.id}:call-1`]);
  expect(secondNode.running).toBe(true);
  expect(secondNode.user?.text).toBe('第二条');
  expect(itemKeys(secondNode)).toEqual(['thought:3', `${second.id}:call-2`]);
  expect(processes(secondNode)[0]!.running).toBe(true);
});

test('the reader message keeps text and truncation, and only a running tail reply streams', () => {
  const settled = turn('completed');
  const settledNode = only(buildTimeline(timeline([settled], [
    message(settled.id, 'user', 0, '看看这个'),
    message(settled.id, 'agent', 1, '完成。', 1),
  ], [])));
  expect(settledNode.user).toEqual({ text: '看看这个', truncated: false });
  expect(replies(settledNode).map(reply => reply.streaming)).toEqual([false]);

  const clipped = turn('completed');
  const clippedNode = only(buildTimeline(timeline([clipped], [
    truncatedUser(clipped.id, '很长…'),
    message(clipped.id, 'agent', 1, '好。', 1),
  ], [])));
  expect(clippedNode.user).toEqual({ text: '很长…', truncated: true });

  const anonymous = turn('completed');
  const anonymousNode = only(buildTimeline(timeline([anonymous], [message(anonymous.id, 'agent', 0, '只有回复。')], [])));
  expect(anonymousNode.user).toBeUndefined();

  for (const state of ['dispatching', 'running', 'cancelling'] as const) {
    const live = turn(state);
    const node = only(buildTimeline(timeline([live], [message(live.id, 'agent', 0, '还在写。')], [])));
    expect(node.running).toBe(true);
    expect(replies(node).map(reply => reply.streaming)).toEqual([true]);
  }

  const liveTail = turn('running');
  const liveTailNode = only(buildTimeline(timeline([liveTail], [
    message(liveTail.id, 'agent', 0, '前半。', 0),
    message(liveTail.id, 'thought', 1, '继续想。', 1),
  ], [])));
  expect(liveTailNode.running).toBe(true);
  expect(replies(liveTailNode).map(reply => reply.streaming)).toEqual([false]); // the tail is a process group

  const empty = turn('completed');
  const emptyNode = only(buildTimeline(timeline([empty], [], [])));
  expect(emptyNode.blocks).toEqual([]);
  expect(emptyNode.running).toBe(false);
});

test('block and item keys are stable across rebuilds and distinct per position', () => {
  const t = turn('completed');
  const build = () => buildTimeline(timeline([t], [
    message(t.id, 'user', 0, '开始'),
    message(t.id, 'thought', 0, '想。', 0),
    message(t.id, 'agent', 1, '前半。', 1),
    message(t.id, 'thought', 2, '再想。', 2),
    message(t.id, 'agent', 3, '后半。', 3),
    message(t.id, 'thought', 4, '收尾想。', 4),
  ], [
    tool(t.id, 'call-1', '读取 src/a.ts', 'completed', { order: 5, kind: 'read' }),
  ]));
  expect(build()).toEqual(build());
  const node = only(build());
  // Process keys embed the block index at creation: 0 before the first reply, 2 between the replies, 4 at the tail.
  expect(processes(node).map(group => group.key)).toEqual([`process:0:${t.id}`, `process:2:${t.id}`, `process:4:${t.id}`]);
  expect(replies(node).map(reply => reply.key)).toEqual(['assistant:1', 'assistant:3']);
  expect(itemKeys(node)).toEqual(['thought:0', 'thought:2', 'thought:4', `${t.id}:call-1`]);
});
