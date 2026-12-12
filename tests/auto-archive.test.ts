import { afterEach, expect, test } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { SessionArchivePolicy } from '@aork/contracts/session';
import { controlledAgent } from './fixtures/acp-agent.js';
import { sessionEnvironment, sessionHost } from './fixtures/session-host.js';
import { waitUntil } from './fixtures/wait-until.js';

type Host = Awaited<ReturnType<typeof sessionHost>>;
type Entry = { session: { id: string; name?: string; status: string; updatedAt?: string; pinned?: boolean }; execution: { state: string; runId?: string } };
const DAY = 86_400_000;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function overview(f: Host): Promise<Entry[]> { return (await (await f.query()).json()).sessions; }
async function execution(f: Host, sessionId: string, state: string): Promise<Entry> {
  return waitUntil(() => overview(f), value => value.find(entry => entry.session.id === sessionId)?.execution.state === state, 25_000).then(value => value.find(entry => entry.session.id === sessionId)!);
}
async function create(f: Host, input: { workspaceId: string; profileId: string }, name: string) {
  const response = await f.command('sessions.create', { ...input, name });
  expect(response.status).toBe(200);
  return (await response.json()).result as { id: string };
}
/** Moves a Session's last activity back, as waiting would not: a second connection on the Host's
 * own data directory, writing between its transactions. The Host reads each record when it is asked. */
function backdate(f: Host, sessionId: string, days: number) {
  const database = new Database(join(f.options.dataDir, 'aork.sqlite'), { timeout: 5000 });
  try {
    const row = database.prepare('SELECT record FROM plugin_sessions__sessions WHERE id = ?').get(sessionId) as { record: string };
    database.prepare('UPDATE plugin_sessions__sessions SET record = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(row.record), updatedAt: new Date(Date.now() - days * DAY).toISOString() }), sessionId);
  } finally { database.close(); }
}
async function policy(f: Host) { return await (await f.query('sessions.archivePolicy')).json() as SessionArchivePolicy; }
async function save(f: Host, inactiveDays: unknown) { const response = await f.command('sessions.setArchivePolicy', { inactiveDays }); return { status: response.status, body: await response.json() as unknown }; }
async function sessionEvents(f: Host) {
  const value = await (await fetch(`${f.host.url}/api/events?after=0&limit=100`, { headers: { Cookie: f.cookie } })).json();
  return (value.events as { owner: string; type: string; entityId: string }[]).filter(event => event.owner === 'sessions' && event.type === 'sessions.archived').map(event => event.entityId);
}

test('the automatic archival rule starts at seven days, refuses what it cannot keep, and survives a restart', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  const env = await sessionEnvironment(f);
  const recent = await create(f, env.input, 'Recent');
  expect(await policy(f)).toEqual({ inactiveDays: 7, lastAutoArchiveAt: null });
  const snapshot = await fetch(`${f.host.url}/api/snapshots/sessions.archivePolicy`, { headers: { Cookie: f.cookie, 'X-Aork-Graph': f.bootstrap.pluginGraphHash } });
  expect(await snapshot.json()).toMatchObject({ snapshot: { inactiveDays: 7, lastAutoArchiveAt: null } });
  expect((await fetch(`${f.host.url}/api/queries/sessions.archivePolicy`)).status).toBe(401);
  expect((await fetch(`${f.host.url}/api/snapshots/sessions.archivePolicy`)).status).toBe(401);

  // Whole days from 0 (off) to ten years; nothing else is a rule.
  for (const inactiveDays of [-1, 3651, 1.5, '7', null, '']) expect((await save(f, inactiveDays)).status, String(inactiveDays)).toBe(400);
  expect(await (await f.command('sessions.setArchivePolicy', { inactiveDays: 7, lastAutoArchiveAt: '2026-01-01T00:00:00.000Z' })).json()).toMatchObject({ error: { code: 'SESSION_ARCHIVE_POLICY_INVALID' } });
  expect(await policy(f)).toEqual({ inactiveDays: 7, lastAutoArchiveAt: null });

  // A plain command answers with its result itself; it has no durable receipt to wrap it in.
  expect((await save(f, 3650)).body).toEqual({ inactiveDays: 3650, lastAutoArchiveAt: null });
  expect((await save(f, 30)).body).toEqual({ inactiveDays: 30, lastAutoArchiveAt: null });
  await f.restart();
  expect(await policy(f)).toEqual({ inactiveDays: 30, lastAutoArchiveAt: null });

  // A rule of 0 days is off: a Session idle for months stays.
  const stale = await create(f, env.input, 'Long idle'); backdate(f, stale.id, 400);
  expect((await save(f, 0)).body).toEqual({ inactiveDays: 0, lastAutoArchiveAt: null });
  expect((await overview(f)).map(entry => entry.session.status)).toEqual(['open', 'open']);
  await f.restart();
  expect(await policy(f)).toEqual({ inactiveDays: 0, lastAutoArchiveAt: null });
  expect((await overview(f)).map(entry => entry.session.id)).toEqual([recent.id, stale.id]);
  expect((await overview(f)).map(entry => entry.session.status)).toEqual(['open', 'open']);
});

test('the start-up check archives a Session idle for the whole period, publishes it, and leaves pinned and recent Sessions', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  const env = await sessionEnvironment(f);
  const old = await create(f, env.input, 'Old'); const pinned = await create(f, env.input, 'Pinned'); const recent = await create(f, env.input, 'Recent');
  expect((await f.command('sessions.setPin', { id: pinned.id, pinned: true })).status).toBe(200);
  backdate(f, old.id, 8); backdate(f, pinned.id, 8);
  // Nothing is archived while the rule is only read.
  expect((await overview(f)).map(entry => entry.session.status)).toEqual(['open', 'open', 'open']);
  const before = new Date().toISOString();
  await f.restart();
  const after = new Date().toISOString();
  const sessions = await overview(f);
  expect(sessions.map(entry => [entry.session.name, entry.session.status])).toEqual([['Old', 'archived'], ['Pinned', 'open'], ['Recent', 'open']]);
  expect(await sessionEvents(f)).toEqual([old.id]);
  const kept = await policy(f);
  expect(kept.inactiveDays).toBe(7);
  expect(Date.parse(kept.lastAutoArchiveAt!)).toBeGreaterThanOrEqual(Date.parse(before) - 1000);
  expect(Date.parse(kept.lastAutoArchiveAt!)).toBeLessThanOrEqual(Date.parse(after) + 1000);
  // Archived history stays readable, and a later start finds nothing left to archive.
  await f.restart();
  expect((await overview(f)).map(entry => entry.session.status)).toEqual(['archived', 'open', 'open']);
  expect(await policy(f)).toEqual(kept);
  expect(await sessionEvents(f)).toEqual([old.id]);
});

test('a running Session is archived only once its Run has verifiably ended', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  await writeFile(join(f.directory, 'controlled-agent.mjs'), controlledAgent());
  const env = await sessionEnvironment(f);
  const session = await create(f, env.input, 'In progress');
  const run = (await (await f.command('sessions.startRun', { sessionId: session.id })).json()).result;
  await execution(f, session.id, 'ready');
  backdate(f, session.id, 8);
  // Saving a rule checks at once; an active Run holds its Session back whatever its age.
  expect((await save(f, 1)).status).toBe(200);
  expect((await overview(f)).map(entry => entry.session.status)).toEqual(['open']);
  expect(await policy(f)).toMatchObject({ inactiveDays: 1, lastAutoArchiveAt: null });
  expect(await sessionEvents(f)).toEqual([]);
  expect((await f.command('sessions.endRun', { runId: run.runId })).status).toBe(200);
  await execution(f, session.id, 'stopped');
  // Ending a Run is not itself activity: the Session is still due on the next check.
  expect((await overview(f)).map(entry => entry.session.status)).toEqual(['open']);
  expect((await save(f, 1)).status).toBe(200);
  expect((await overview(f)).map(entry => entry.session.status)).toEqual(['archived']);
  expect(await sessionEvents(f)).toEqual([session.id]);
  expect(await policy(f)).toMatchObject({ inactiveDays: 1 });
});

test('a Session whose Run was cut off by a Host crash is archived at the next start, after that start has verified the Run stopped', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  await writeFile(join(f.directory, 'controlled-agent.mjs'), controlledAgent());
  const env = await sessionEnvironment(f);
  const session = await create(f, env.input, 'Interrupted');
  expect((await f.command('sessions.startRun', { sessionId: session.id })).status).toBe(200);
  await execution(f, session.id, 'ready');
  backdate(f, session.id, 8);
  await f.crashAndRestart();
  // The start checks the unverified Run before it checks archival, so what it archives is a Session
  // whose Run it has itself seen stopped, never one that may still be writing.
  await execution(f, session.id, 'stopped');
  expect((await overview(f)).map(entry => [entry.session.status, entry.execution.state])).toEqual([['archived', 'stopped']]);
  expect(await sessionEvents(f)).toEqual([session.id]);
});

test('restoring a Session counts as activity, so the next check keeps it', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  const env = await sessionEnvironment(f);
  const session = await create(f, env.input, 'Restored');
  backdate(f, session.id, 8);
  await save(f, 1);
  expect((await overview(f)).map(entry => entry.session.status)).toEqual(['archived']);
  const first = await policy(f);
  const before = new Date().toISOString();
  expect((await f.command('sessions.unarchive', { id: session.id })).status).toBe(200);
  const restored = (await overview(f))[0]!.session;
  expect(restored.status).toBe('open');
  expect(Date.parse(restored.updatedAt!)).toBeGreaterThanOrEqual(Date.parse(before) - 1000);
  // Without that activity the Session would still be eight days idle, and archived again at once.
  expect((await save(f, 1)).status).toBe(200);
  expect((await overview(f)).map(entry => entry.session.status)).toEqual(['open']);
  expect(await policy(f)).toEqual(first);
  expect(await sessionEvents(f)).toEqual([session.id]);
  await f.restart();
  expect((await overview(f)).map(entry => entry.session.status)).toEqual(['open']);
});

test('a Session an archive participant refuses is skipped alone, and one nobody vouches for is skipped too', async () => {
  const f = await sessionHost(false, async ({ distributionDir, profile }) => {
    const directory = join(distributionDir, 'plugins/selective-archive-policy/0.1.0'); await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'aork.plugin.json'), JSON.stringify({ manifestVersion: 1, id: 'selective-archive-policy', version: '0.1.0', sdkRange: '^0.1.0', server: 'server.js', requires: ['aork.sessions@1'], ui: { providers: [] } }));
    await writeFile(join(directory, 'server.js'), `export function activate(context) {
      let refuses = true;
      context.command('test.selectiveArchivePolicy', { access: 'authenticated', execute(payload) { if (payload.refuses !== undefined) refuses = payload.refuses === true; return { refuses }; } });
      context.effect(() => context.service('aork.sessions@1').registerArchiveParticipant({ id: 'selective-archive-policy', assertCanArchive(session) {
        if (!refuses || session.name !== 'Keep me') return;
        const error = new Error('This Session is still exporting'); Object.assign(error, { name: 'AorkError', code: 'ARCHIVE_EXPORT_ACTIVE', status: 409 }); throw error;
      } }));
    }`);
    profile.plugins.push({ id: 'selective-archive-policy', version: '0.1.0', enabled: true });
  }); cleanup.push(() => f.close());
  const env = await sessionEnvironment(f);
  const kept = await create(f, env.input, 'Keep me'); const taken = await create(f, env.input, 'Free to archive');
  backdate(f, kept.id, 8); backdate(f, taken.id, 8);
  // A refusal is that Session's alone: the command succeeds, and the other Session is archived.
  expect((await save(f, 1)).status).toBe(200);
  expect((await overview(f)).map(entry => [entry.session.name, entry.session.status])).toEqual([['Keep me', 'open'], ['Free to archive', 'archived']]);
  expect(await sessionEvents(f)).toEqual([taken.id]);
  // With no participant able to vouch for execution, automatic archival claims nothing.
  expect((await f.command('test.archivePolicy', { enabled: false })).status).toBe(200);
  expect((await save(f, 1)).status).toBe(200);
  expect((await overview(f)).map(entry => entry.session.status)).toEqual(['open', 'archived']);
  expect((await f.command('test.archivePolicy', { enabled: true })).status).toBe(200);
  expect((await f.command('test.archivePolicy', { blocked: true })).status).toBe(200);
  expect((await save(f, 1)).status).toBe(200);
  expect((await overview(f)).map(entry => entry.session.status)).toEqual(['open', 'archived']);
  expect((await f.command('test.archivePolicy', { blocked: false })).status).toBe(200);
  expect((await save(f, 1)).status).toBe(200);
  expect((await overview(f)).map(entry => entry.session.status)).toEqual(['open', 'archived']);
  // Once the participant lets go of it, the same check takes it.
  expect((await f.command('test.selectiveArchivePolicy', { refuses: false })).status).toBe(200);
  expect((await save(f, 1)).status).toBe(200);
  expect((await overview(f)).map(entry => entry.session.status)).toEqual(['archived', 'archived']);
  expect(await sessionEvents(f)).toEqual([taken.id, kept.id]);
});
