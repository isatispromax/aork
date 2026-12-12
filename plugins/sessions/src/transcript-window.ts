import { isTurnRunning } from '@aork/contracts/session';
import type { SessionTimeline } from '@aork/contracts/session';
import type { UiRuntime } from '@aork/sdk/client';
import { useTimeline } from './data.js';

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
  // The accepted input is immutable. It can be projected as a shorter prefix under byte pressure.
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
    .sort((left, right) => left.acceptanceOrder - right.acceptanceOrder);
  const visible = new Set(turns.map(turn => turn.id));
  const completed = new Set(turns.filter(turn => turn.state === 'completed' && !turn.inherited).map(turn => turn.id));
  return {
    ...next,
    turns,
    messages: mergeRecords(previous.messages, next.messages, message => message.id, restoreInputPreview)
      .filter(message => visible.has(message.turnId)),
    tools: mergeRecords(previous.tools, next.tools, tool => `${tool.turnId}:${tool.toolCallId}`)
      .filter(tool => visible.has(tool.turnId)),
    completedReplies: mergeRecords(previous.completedReplies, next.completedReplies, reply => reply.turnId)
      .filter(reply => completed.has(reply.turnId)),
  };
}

export function useTranscriptWindow(runtime: UiRuntime, sessionId: string | null) {
  return useTimeline(runtime, sessionId, undefined, mergeTranscriptWindow);
}
