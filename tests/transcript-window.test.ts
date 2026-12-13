import { expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { SessionTimeline, ToolDisplay, Turn } from '@aork/contracts/session';
import { buildTimeline } from '../plugins/sessions/src/timeline-model.js';
import { boundedTimeline } from '../plugins/sessions/src/timeline.js';
import { loadCompleteReply, mergeTranscriptWindow } from '../plugins/sessions/src/transcript-window.js';

const sessionId = randomUUID();
const runId = randomUUID();

function turn(acceptanceOrder: number, state: Turn['state']): Turn {
  return { id: randomUUID(), sessionId, runId, generation: 1, acceptanceOrder, state, createdAt: '2026-01-01T00:00:00.000Z' };
}

function reply(turn: Turn, sequence: number, text: string): SessionTimeline['messages'][number] {
  return { id: `${turn.id}:${sequence}`, turnId: turn.id, role: 'agent', sequence, text, order: sequence };
}

function tool(turn: Turn, status: ToolDisplay['status']): ToolDisplay {
  return { turnId: turn.id, toolCallId: 'read-1', title: '读取文件', kind: 'read', status };
}

function snapshot(data: Partial<SessionTimeline> = {}): SessionTimeline {
  return { sessionId, turns: [], messages: [], tools: [], completedReplies: [], dispatchPaused: false, truncated: false, ...data };
}

test('a compacted answer is restored through its last chunk before it becomes readable', async () => {
  const last = turn(1, 'completed');
  const target = { sessionId, turnId: last.id, activityId: last.id };
  const first = reply(last, 1, '开头');
  const final = reply(last, 3, '结尾');
  const read = vi.fn()
    .mockResolvedValueOnce({ snapshot: { ...target, messages: [first], next: '1' } })
    .mockResolvedValueOnce({ snapshot: { ...target, messages: [final] } });

  const answer = await loadCompleteReply({ snapshot: read }, sessionId, last.id, new AbortController().signal);
  expect(read.mock.calls).toEqual([
    ['sessions.reply', { turnId: last.id, after: '0' }],
    ['sessions.reply', { turnId: last.id, after: '1' }],
  ]);
  expect(answer).toEqual({ ...target, messages: [first, final] });
});

test('leaving a conversation stops paging and discards a late answer', async () => {
  const last = turn(1, 'completed');
  const controller = new AbortController();
  const read = vi.fn().mockResolvedValue({ snapshot: {
    sessionId, turnId: last.id, activityId: last.id, messages: [reply(last, 1, '开头')], next: '1',
  } });
  const pending = loadCompleteReply({ snapshot: read }, sessionId, last.id, controller.signal);
  controller.abort();
  await expect(pending).resolves.toBeUndefined();
  expect(read).toHaveBeenCalledTimes(1);
});

test('a late bounded snapshot keeps the beginning and the key of a reply already on screen', () => {
  const active = turn(1, 'running');
  const input = { id: `${active.id}:user`, turnId: active.id, role: 'user' as const, sequence: 0, text: '我要保留完整内容'.repeat(160) };
  const beginning = reply(active, 1, '开头。'.repeat(100));
  const continuation = reply(active, 2, '继续。'.repeat(175));
  const earlier = snapshot({ turns: [active], messages: [input, beginning] });
  const projected = boundedTimeline(snapshot({ turns: [active], messages: [input, beginning, continuation] }), 897000);

  expect(projected.truncated).toBe(true);
  expect(projected.messages.map(message => message.id)).toEqual([input.id, continuation.id]);
  expect(projected.messages[0]?.truncated).toBe(true);

  const accumulated = mergeTranscriptWindow(earlier, projected);
  expect(accumulated.messages).toEqual([input, beginning, continuation]);
  expect(buildTimeline(accumulated)[0]?.blocks).toEqual([
    { kind: 'assistant', key: 'assistant:1', text: beginning.text + continuation.text, streaming: true },
  ]);
});

test('retains settled turns and their replies and reports while updating the current turn', () => {
  const historical = turn(1, 'completed');
  const active = turn(2, 'running');
  const previousTool = tool(historical, 'completed');
  const currentTool = tool(active, 'in_progress');
  const completedReply = { activityId: historical.id, turnId: historical.id };
  const settled = { ...active, state: 'failed' as const, reason: '工具执行失败' };
  const failedTool = { ...currentTool, status: 'failed' as const, text: '命令退出' };
  const previous = snapshot({
    turns: [historical, active], messages: [reply(historical, 1, '已完成。')],
    tools: [previousTool, currentTool], completedReplies: [completedReply],
    plan: [{ content: '上一计划', priority: 'medium', status: 'in_progress' }],
  });
  const next = snapshot({ turns: [settled], tools: [failedTool], dispatchPaused: true, truncated: true });
  const accumulated = mergeTranscriptWindow(previous, next);

  expect(accumulated.turns).toEqual([historical, settled]);
  expect(accumulated.messages).toEqual(previous.messages);
  expect(accumulated.tools).toEqual([previousTool, failedTool]);
  expect(accumulated.completedReplies).toEqual([completedReply]);
  expect(accumulated.dispatchPaused).toBe(true);
  expect(accumulated.plan).toBeUndefined();
});

test('an absent protected turn cannot retain a stale active status', () => {
  const active = turn(1, 'running');
  const upcoming = turn(2, 'queued');
  const previous = snapshot({ turns: [active, upcoming], messages: [reply(active, 1, '运行中。')], tools: [tool(active, 'in_progress')] });
  const next = snapshot({ turns: [upcoming], truncated: true });

  expect(mergeTranscriptWindow(previous, next)).toEqual(next);
});

test('only an immediate send waiting for cancellation appears in the transcript before dispatch', () => {
  const active = turn(1, 'cancelling');
  const ordinary = { ...turn(2, 'queued'), queueOrder: 3 };
  const priority = { ...turn(3, 'queued'), queueOrder: 2, sendNow: true as const };
  const removed = turn(4, 'removed');
  const previous = snapshot({ turns: [active, ordinary, removed] });
  const current = mergeTranscriptWindow(previous, snapshot({
    turns: [active, priority, ordinary, removed], truncated: true,
  }));
  expect(current.turns).toEqual([active, priority, ordinary, removed]);
  expect(buildTimeline(current).map(node => node.turn)).toEqual([active, priority]);
  expect(buildTimeline({ ...current, dispatchPaused: true }).map(node => node.turn)).toEqual([active]);
});

test('a queued edit or a guide returned to the queue cannot leave stale text in a compacted window', () => {
  const active = turn(1, 'running');
  const queued = turn(2, 'queued');
  const guide = { ...reply(active, 1, '新的要求'), role: 'user' as const, guide: 'pending' as const };
  const original = { id: `${queued.id}:user`, turnId: queued.id, role: 'user' as const, sequence: 0, text: '相同开头的旧任务' };
  const preview = { ...original, text: '相同开头', truncated: true as const };
  const previous = snapshot({ turns: [active, queued], messages: [original, guide] });
  const next = snapshot({ turns: [active, queued], messages: [preview], truncated: true });
  expect(mergeTranscriptWindow(previous, next).messages).toEqual([preview]);
});

test('guide bubbles separate replies and work groups at their arrival order and change state in place', () => {
  const active = turn(1, 'running');
  const initial = { id: `${active.id}:user`, turnId: active.id, role: 'user' as const, sequence: 0, text: '原任务' };
  const guide = { ...initial, id: randomUUID(), text: '更新要求', guide: 'pending' as const, order: 2 };
  const pending = snapshot({ turns: [active], messages: [initial, guide, reply(active, 1, '一')] });
  const first = buildTimeline(pending)[0]!;
  expect(first.user?.text).toBe('原任务');
  expect(first.blocks).toMatchObject([{ kind: 'assistant', streaming: false }, { kind: 'guide', status: 'pending' }]);
  const settled = mergeTranscriptWindow(pending, snapshot({
    turns: [active], truncated: true,
    messages: [
      { ...guide, guide: 'injected' },
      { ...guide, id: randomUUID(), order: 5, guide: 'failed' },
      { ...reply(active, 6, '考虑中'), role: 'thought' },
      reply(active, 3, '二'),
      reply(active, 7, '三'),
    ],
    tools: [{ ...tool(active, 'completed'), order: 4 }],
  }));
  const result = buildTimeline(settled)[0]!;
  expect(result.blocks).toMatchObject([
    { kind: 'assistant', text: '一' },
    { kind: 'guide', key: first.blocks[1]!.key, status: 'injected' },
    { kind: 'assistant', text: '二' },
    { kind: 'process', items: [{ kind: 'tool' }] },
    { kind: 'guide', status: 'failed' },
    { kind: 'process', items: [{ kind: 'thought' }] },
    { kind: 'assistant', text: '三', streaming: true },
  ]);
  expect(new Set(result.blocks.map(block => block.key)).size).toBe(result.blocks.length);
});

test('recovering omitted turn details keeps known attachments and respects the latest configuration revision', () => {
  const active = turn(1, 'running');
  const attachments = [{ path: 'example.md', kind: 'text' as const, size: 12, sha256: 'a'.repeat(64) }];
  const configuration = { revision: 1, prompt: { image: false, audio: false, embeddedContext: false }, configOptions: [] };
  const previous = snapshot({ turns: [{ ...active, attachments, configuration }] });
  const preview = { ...active, detailsOmitted: true as const, attachmentCount: 1, configurationRevision: 2 };
  const next = snapshot({ turns: [preview], truncated: true });

  expect(mergeTranscriptWindow(previous, next).turns).toEqual([
    { ...active, attachments, detailsOmitted: true, configurationRevision: 2 },
  ]);
  expect(mergeTranscriptWindow(previous, { ...next, turns: [{ ...preview, configurationRevision: 1 }] }).turns).toEqual([
    { ...active, attachments, configuration },
  ]);
});

test('an uncut projection or selection of another session starts from its own facts', () => {
  const previous = snapshot({ turns: [turn(1, 'completed')] });
  const otherSession = snapshot({ sessionId: randomUUID(), truncated: true });
  const uncut = snapshot();

  expect(mergeTranscriptWindow(previous, otherSession)).toBe(otherSession);
  expect(mergeTranscriptWindow(previous, uncut)).toBe(uncut);
});
