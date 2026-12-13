import { useEffect, useMemo, useState } from 'react';
import { compareTurnOrder, isTurnRunning, replyPageSchema } from '@aork/contracts/session';
import type { ReplyPage, SessionTimeline } from '@aork/contracts/session';
import type { UiRuntime } from '@aork/sdk/client';
import { useTimeline } from './data.js';
import { visibleInTranscript } from './timeline-model.js';

type TimelineTurn = SessionTimeline['turns'][number];
type TimelineMessage = SessionTimeline['messages'][number];

function mergeRecords<T>(previous: readonly T[], next: readonly T[], keyOf: (record: T) => string,
  refresh: (previous: T, next: T) => T = (_previous, next) => next): T[] {
  const records = new Map(previous.map(record => [keyOf(record), record]));
  for (const record of next) {
    const key = keyOf(record);
    const prior = records.get(key);
    records.set(key, prior === undefined ? record : refresh(prior, record));
  }
  return [...records.values()];
}

function terminal(turn: TimelineTurn): boolean {
  return turn.state !== 'accepted' && turn.state !== 'queued' && !isTurnRunning(turn);
}

function restoreTurnDetails(previous: TimelineTurn, next: TimelineTurn): TimelineTurn {
  if (!next.detailsOmitted) return next;
  const { detailsOmitted, configurationRevision, attachmentCount, ...turn } = next;
  const configuration = previous.configuration?.revision === configurationRevision ? previous.configuration : undefined;
  const attachments = previous.attachments?.length === attachmentCount ? previous.attachments : undefined;
  return {
    ...turn,
    ...(configuration ? { configuration } : configurationRevision !== undefined ? { detailsOmitted, configurationRevision } : {}),
    ...(attachments ? { attachments } : attachmentCount !== undefined ? { detailsOmitted, attachmentCount } : {}),
  };
}

function restoreInputPreview(previous: TimelineMessage, next: TimelineMessage): TimelineMessage {
  // After dispatch a shorter projection of the same immutable input can reuse the known text.
  return next.role === 'user' && next.truncated && previous.text.startsWith(next.text) &&
    (!previous.truncated || previous.text.length > next.text.length) ? previous : next;
}

/** A shortened host projection can omit previously rendered durable facts. Keep those facts for
 * the lifetime of this view, with the newest projection authoritative about mutable state. */
export function mergeTranscriptWindow(previous: SessionTimeline | undefined, next: SessionTimeline): SessionTimeline {
  if (!previous || previous.sessionId !== next.sessionId || !next.truncated) return next;

  const latestTurnIds = new Set(next.turns.map(turn => turn.id));
  // The server protects active and queued turns. An absent one has settled outside the window,
  // so its old status cannot be used to keep showing a running/queued turn.
  const retainedTurns = previous.turns.filter(turn => latestTurnIds.has(turn.id) || terminal(turn));
  const turns = mergeRecords(retainedTurns, next.turns, turn => turn.id, restoreTurnDetails)
    .sort(compareTurnOrder);
  const visible = new Set(turns.map(turn => turn.id));
  const completed = new Set(turns.filter(turn => turn.state === 'completed' && !turn.inherited).map(turn => turn.id));
  // A queued edit can share its old prefix. A pending guide can become a new Turn. Both
  // inputs are protected by the Host while pending, so never restore their previous values.
  const queued = new Set(previous.turns.filter(turn => turn.state === 'queued' || turn.state === 'accepted').map(turn => turn.id));
  const retainedMessages = previous.messages.filter(message => message.guide !== 'pending' && !queued.has(message.turnId));
  return {
    ...next,
    turns,
    messages: mergeRecords(retainedMessages, next.messages, message => message.id, restoreInputPreview)
      .filter(message => visible.has(message.turnId)),
    tools: mergeRecords(previous.tools, next.tools, tool => `${tool.turnId}:${tool.toolCallId}`)
      .filter(tool => visible.has(tool.turnId)),
    completedReplies: mergeRecords(previous.completedReplies, next.completedReplies, reply => reply.turnId)
      .filter(reply => completed.has(reply.turnId)),
  };
}

/** Restore just the last answer if the bounded timeline lost chunks. Keep the normal
 * Turn renderer, including work groups, and only enable tracking after the final page. */
export async function loadCompleteReply(runtime: Pick<UiRuntime, 'snapshot'>, sessionId: string, turnId: string, signal: AbortSignal) {
  const messages: ReplyPage['messages'] = [];
  let after = '0';
  while (!signal.aborted) {
    const { snapshot } = await runtime.snapshot('sessions.reply', { turnId, after });
    if (signal.aborted) return;
    const page = replyPageSchema.parse(snapshot);
    if (page.sessionId !== sessionId || page.turnId !== turnId ||
      page.messages.some(message => message.turnId !== turnId || message.role !== 'agent')) {
      throw new Error('Unexpected reply page');
    }
    messages.push(...page.messages);
    if (!page.next) return { ...page, messages };
    if (!(Number(page.next) > Number(after))) throw new Error('Invalid reply cursor');
    after = page.next;
  }
}

export function useTranscriptWindow(runtime: UiRuntime, sessionId: string | null, replyId: string | null, attempt = 0) {
  const { timeline, error } = useTimeline(runtime, sessionId, undefined, mergeTranscriptWindow);
  const tail = timeline?.truncated && !replyId
    ? timeline.turns.findLast(turn => visibleInTranscript(turn, timeline.dispatchPaused)) : undefined;
  const missing = tail?.state === 'completed' && !tail.inherited &&
    !timeline?.completedReplies.some(reply => reply.turnId === tail.id) ? tail.id : undefined;
  const [answer, setAnswer] = useState<ReplyPage>();
  const [failed, setFailed] = useState<string>();
  useEffect(() => {
    if (!sessionId || !missing || answer?.turnId === missing) return;
    setFailed(undefined);
    const controller = new AbortController();
    void loadCompleteReply(runtime, sessionId, missing, controller.signal).then(result => {
      if (result && !controller.signal.aborted) setAnswer(result);
    }).catch(failure => {
      // A completed tool-only Turn has no saved answer. Keep the available timeline.
      if (!controller.signal.aborted && failure?.code !== 'REPLY_UNAVAILABLE') setFailed(missing);
    });
    return () => controller.abort();
  }, [runtime, sessionId, missing, answer, attempt]);
  const restored = useMemo(() => {
    // Keep the restored answer when a subsequent Turn starts in this view.
    if (!timeline?.truncated || !answer || answer.sessionId !== timeline.sessionId ||
      !timeline.turns.some(turn => turn.id === answer.turnId) ||
      timeline.completedReplies.some(reply => reply.turnId === answer.turnId)) return timeline;
    const { messages, turnId, activityId } = answer;
    return {
      ...timeline,
      messages: mergeRecords(timeline.messages, messages, message => message.id),
      completedReplies: [...timeline.completedReplies, { turnId, activityId }],
    };
  }, [timeline, answer]);
  return { timeline: restored, error: error || (missing && failed === missing ? '最新回复未能完整加载，请重新打开会话。' : '') };
}
