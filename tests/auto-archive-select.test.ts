import { expect, test } from 'vitest';
import type { ScopedState } from '@aork/sdk/server';
import { autoArchiveCandidates, archivePolicyKey, DEFAULT_ARCHIVE_POLICY, type ArchiveCandidateSession, keptArchivePolicy } from '../plugins/sessions/src/archive-policy.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-12T08:00:00.000Z');
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
const session = (id: string, patch: Partial<ArchiveCandidateSession> = {}): ArchiveCandidateSession => ({ id, status: 'open', createdAt: ago(30), ...patch });
const seven = { inactiveDays: 7 };
const idle = (value: ArchiveCandidateSession, days: number) => ({ ...value, updatedAt: ago(days) });

// A Session whose last change lies exactly a period ago is due; one millisecond less is not.
test('a Session is due once it has been idle for the whole period, to the millisecond', () => {
  const exact = idle(session('exact'), 7);
  const justShort = { ...session('short'), updatedAt: new Date(NOW - 7 * DAY + 1).toISOString() };
  expect(autoArchiveCandidates({ sessions: [exact, justShort], runs: [], turns: [] }, seven, NOW)).toEqual([exact]);
  expect(autoArchiveCandidates({ sessions: [exact], runs: [], turns: [] }, { inactiveDays: 30 }, NOW)).toEqual([]);
});

test('pinned and already archived Sessions are left alone', () => {
  const due = idle(session('due'), 9);
  expect(autoArchiveCandidates({ sessions: [due, idle(session('pinned', { pinned: true }), 9), idle(session('archived', { status: 'archived' }), 9)], runs: [], turns: [] }, seven, NOW)).toEqual([due]);
});

test('a Session whose Run has not verifiably ended, or whose Turn is in progress or waiting, is left alone', () => {
  const due = idle(session('due'), 9);
  const candidates = (runs: { sessionId: string; state: string }[], turns: { sessionId: string; state: string }[] = []) => autoArchiveCandidates({ sessions: [due, idle(session('busy'), 9)], runs, turns }, seven, NOW);
  // Never started is idle, and so is a Run that ended; every other Run state holds the Session.
  expect(candidates([]).map(item => item.id)).toEqual(['due', 'busy']);
  expect(candidates([{ sessionId: 'busy', state: 'stopped' }]).map(item => item.id)).toEqual(['due', 'busy']);
  for (const state of ['starting', 'ready', 'stopping', 'unknown']) expect(candidates([{ sessionId: 'busy', state }]).map(item => item.id)).toEqual(['due']);
  for (const state of ['accepted', 'queued', 'dispatching', 'running', 'cancelling']) expect(candidates([], [{ sessionId: 'busy', state }]).map(item => item.id)).toEqual(['due']);
  // A Turn that settled does not hold the Session, whichever Run it belonged to.
  for (const state of ['completed', 'cancelled', 'failed', 'interrupted', 'removed']) expect(candidates([], [{ sessionId: 'busy', state }]).map(item => item.id)).toEqual(['due', 'busy']);
});

test('a Session that ended its Run and settled its Turn a period ago is due', () => {
  const done = idle(session('done'), 8);
  expect(autoArchiveCandidates({ sessions: [done], runs: [{ sessionId: 'done', state: 'stopped' }], turns: [{ sessionId: 'done', state: 'completed' }] }, seven, NOW)).toEqual([done]);
});

test('Turns a fork inherited are settled copies and do not hold the new Session back', () => {
  const fork = idle(session('fork'), 7);
  expect(autoArchiveCandidates({ sessions: [fork], runs: [], turns: [{ sessionId: 'fork', state: 'completed' }, { sessionId: 'fork', state: 'cancelled' }] }, seven, NOW)).toEqual([fork]);
});

test('a rule of 0 days archives nothing', () => {
  expect(autoArchiveCandidates({ sessions: [idle(session('old'), 400)], runs: [], turns: [] }, { inactiveDays: 0 }, NOW)).toEqual([]);
});

test('a record without a last change counts from its creation', () => {
  const created = session('created', { createdAt: ago(7) });
  const fresh = session('fresh', { createdAt: ago(2) });
  expect(autoArchiveCandidates({ sessions: [created, fresh], runs: [], turns: [] }, seven, NOW)).toEqual([created]);
});

test('the default rule is seven days, and a rule that cannot be read is the default', () => {
  const stateWith = (raw: unknown): ScopedState => ({ get: () => raw, set: () => {} }) as unknown as ScopedState;
  expect(DEFAULT_ARCHIVE_POLICY).toEqual({ inactiveDays: 7, lastAutoArchiveAt: null });
  expect(archivePolicyKey('identity')).toBe('archive-policy:identity');
  for (const raw of [undefined, 7, '"not this"', JSON.stringify('{'), JSON.stringify({ inactiveDays: -1, lastAutoArchiveAt: null }), JSON.stringify({ inactiveDays: 3 })]) expect(keptArchivePolicy(stateWith(raw), 'identity')).toEqual(DEFAULT_ARCHIVE_POLICY);
  // The owner keeps a rule as its JSON text, under the identity's own key.
  const kept = { inactiveDays: 3, lastAutoArchiveAt: '2026-12-01T00:00:00.000Z' };
  const values = new Map<string, unknown>();
  const state = { get: (key: string) => values.get(key), set: (key: string, value: unknown) => { values.set(key, value); } } as unknown as ScopedState;
  state.set(archivePolicyKey('identity'), JSON.stringify(kept));
  expect(keptArchivePolicy(state, 'identity')).toEqual(kept);
  expect(keptArchivePolicy(state, 'other')).toEqual(DEFAULT_ARCHIVE_POLICY);
});
