import { sessionArchivePolicySchema } from '@aork/contracts/session';
import type { SessionArchivePolicy } from '@aork/contracts/session';
import type { ScopedState } from '@aork/sdk/server';

const DAY_MS = 86_400_000;
/** Turn states in which a Session still has work in progress or waiting to be dispatched. */
const BUSY_TURN_STATES = new Set(['accepted', 'queued', 'dispatching', 'running', 'cancelling']);

/** Automatic archival as an identity starts out: a Session idle for a week. Nothing has been
 * archived automatically until a check says so. */
export const DEFAULT_ARCHIVE_POLICY: SessionArchivePolicy = { inactiveDays: 7, lastAutoArchiveAt: null };

/** Where the Sessions owner keeps an identity's automatic archival rule: in this Plugin's own state
 * as the rule's JSON text. */
export const archivePolicyKey = (identity: string) => `archive-policy:${identity}`;
/** The rule kept for an identity, or the default: absent, unreadable or malformed reads as the default. */
export function keptArchivePolicy(state: ScopedState, identity: string): SessionArchivePolicy {
  const raw = state.get(archivePolicyKey(identity));
  if (typeof raw !== 'string') return DEFAULT_ARCHIVE_POLICY;
  try { const policy = sessionArchivePolicySchema.safeParse(JSON.parse(raw)); return policy.success ? policy.data : DEFAULT_ARCHIVE_POLICY; } catch { return DEFAULT_ARCHIVE_POLICY; }
}

/** What the rule reads of a Session; a full Session record has all of it. */
export interface ArchiveCandidateSession {
  readonly id: string;
  readonly status: 'open' | 'archived';
  readonly pinned?: boolean | undefined;
  readonly createdAt: string;
  readonly updatedAt?: string | undefined;
}

/** What one check reads of an identity's Sessions. A Session missing from `runs` or `turns` has none. */
export interface ArchiveCandidatesInput<S extends ArchiveCandidateSession = ArchiveCandidateSession> {
  sessions: readonly S[];
  runs: readonly { readonly sessionId: string; readonly state: string }[];
  turns: readonly { readonly sessionId: string; readonly state: string }[];
}

/** When a Session was last active: its last change, or its creation for a record that has none. */
export function lastActivity(session: ArchiveCandidateSession): number { return Date.parse(session.updatedAt ?? session.createdAt); }

/** The Sessions one check archives, as it read them: open and unpinned, with nothing in progress,
 * and idle for the rule's whole period. A Run that never started or that ended is idle; one whose
 * stop is unverified is not. A rule of 0 days archives nothing. */
export function autoArchiveCandidates<S extends ArchiveCandidateSession>(input: ArchiveCandidatesInput<S>, policy: Pick<SessionArchivePolicy, 'inactiveDays'>, now: number): S[] {
  if (policy.inactiveDays === 0) return [];
  const period = policy.inactiveDays * DAY_MS;
  const busy = new Set([
    ...input.runs.filter(run => run.state !== 'stopped').map(run => run.sessionId),
    ...input.turns.filter(turn => BUSY_TURN_STATES.has(turn.state)).map(turn => turn.sessionId),
  ]);
  return input.sessions.filter(session => {
    if (session.status !== 'open' || session.pinned || busy.has(session.id)) return false;
    const last = lastActivity(session);
    return !Number.isNaN(last) && now - last >= period;
  });
}
