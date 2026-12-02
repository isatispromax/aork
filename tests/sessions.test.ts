import { afterEach, expect, test } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionEnvironment, sessionHost } from './fixtures/session-host.js';
import { controlledAgent } from './fixtures/acp-agent.js';
import { waitUntil } from './fixtures/wait-until.js';
const cleanup: Array<() => Promise<void>> = [];
async function ready(f: Awaited<ReturnType<typeof sessionHost>>, state: string, sessionId?: string) {
  const value = await waitUntil(async () => await (await f.query()).json(), value => value.sessions?.find((candidate: { session: { id: string } }) => !sessionId || candidate.session.id === sessionId)?.execution?.state === state);
  return value.sessions.find((candidate: { session: { id: string } }) => !sessionId || candidate.session.id === sessionId);
}

afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

test('Session creation persists its own stable identity and environment without starting a Run', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close()); const environment = await sessionEnvironment(f);
  const response = await f.command('sessions.create', environment.input); expect(response.status).toBe(200);
  const receipt = await response.json();
  expect(JSON.stringify(receipt)).not.toContain('stateDirectory');
  expect(receipt.result).toMatchObject({ name: 'Research conversation', status: 'open', workspaceId: environment.workspace.id, profileId: environment.profile.id, profile: { revision: 1, providerId: 'session.test', parameters: { model: 'controlled-model' } }, workspace: { directory: environment.workspace.directory } });
  expect([environment.workspace.id, environment.profile.id]).not.toContain(receipt.result.id);
  const overview = await f.query(); expect(overview.status).toBe(200);
  expect(await overview.json()).toMatchObject({ sessions: [{ session: receipt.result, environment: { status: 'open', directory: { status: 'available' } }, execution: { state: 'not-started' }, nativeHistory: { restorable: false, reason: 'never-started' } }] });
  await f.restart(); expect(await (await f.query()).json()).toMatchObject({ sessions: [{ session: receipt.result }] });
});

test('identical concurrent Session commands keep one receipt and configuration selection across Profile edits and restart', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close()); const environment = await sessionEnvironment(f); const commandId = crypto.randomUUID();
  const responses = await Promise.all([f.command('sessions.create', environment.input, commandId), f.command('sessions.create', environment.input, commandId)]);
  expect(responses.map(response => response.status)).toEqual([200, 200]); const receipt = await responses[0]!.json(); expect(await responses[1]!.json()).toEqual(receipt);
  const changed = await f.command('sessions.create', { ...environment.input, name: 'Different' }, commandId); expect(changed.status).toBe(409); expect(await changed.json()).toMatchObject({ error: { code: 'COMMAND_ID_CONFLICT' } });
  const { id, revision, stateDirectory: _directory, ...input } = environment.profile;
  expect((await f.command('agents.editProfile', { ...input, id, expectedRevision: revision, parameters: { model: 'changed-model' } })).status).toBe(200);
  expect((await (await f.query()).json()).sessions).toHaveLength(1);
  expect(await (await f.query()).json()).toMatchObject({ sessions: [{ session: { profile: { parameters: { model: 'controlled-model' }, revision: 1 } } }] });
  await rm(environment.workspace.directory, { recursive: true }); await f.restart();
  expect(await (await f.command('sessions.create', environment.input, commandId)).json()).toEqual(receipt);
  expect(await (await fetch(`${f.host.url}/api/receipts/${commandId}`, { headers: { Cookie: f.cookie } })).json()).toEqual(receipt);
});

test('invalid cross references and removed registrations cannot create Sessions or leave accepted receipts', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close()); const environment = await sessionEnvironment(f); const commandId = crypto.randomUUID();
  for (const input of [
    { ...environment.input, name: '   ' },
    { ...environment.input, workspaceId: crypto.randomUUID() },
    { ...environment.input, profileId: crypto.randomUUID() },
    { ...environment.input, launch: { executable: '/private/command' } },
    { ...environment.input, profile: environment.profile },
  ]) expect((await f.command('sessions.create', input, commandId)).status).toBeGreaterThanOrEqual(400);
  expect(await (await f.query()).json()).toEqual({ sessions: [] });
  expect((await fetch(`${f.host.url}/api/receipts/${commandId}`, { headers: { Cookie: f.cookie } })).status).toBe(404);
  // Removing the registration is the only way a Workspace becomes unavailable.
  expect((await f.command('workspace.delete', { id: environment.workspace.id })).status).toBe(200);
  expect(await (await f.command('sessions.create', environment.input, commandId)).json()).toMatchObject({ error: { code: 'WORKSPACE_UNAVAILABLE' } });
  const otherDirectory = join(f.directory, 'more-notes'); await mkdir(otherDirectory, { recursive: true });
  const extra = await (await f.command('workspace.create', { workspace: { name: 'More notes', directory: otherDirectory } })).json();
  expect((await f.command('workspace.delete', { id: extra.result.id })).status).toBe(200);
  expect(await (await f.command('sessions.create', { ...environment.input, workspaceId: extra.result.id }, commandId)).json()).toMatchObject({ error: { code: 'WORKSPACE_UNAVAILABLE' } });
});

test('archiving a Session retains its history and associations even after its directory disappears', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close()); const environment = await sessionEnvironment(f);
  const created = await (await f.command('sessions.create', environment.input)).json(); const commandId = crypto.randomUUID();
  const archivedResponse = await f.command('sessions.archive', { id: created.result.id }, commandId); expect(archivedResponse.status).toBe(200); const archived = await archivedResponse.json();
  expect(archived.result).toEqual({ ...created.result, status: 'archived' });
  expect(await (await f.command('sessions.archive', { id: created.result.id }, commandId)).json()).toEqual(archived);
  expect(await (await f.query('workspace.overview')).json()).toMatchObject({ workspaces: [{ id: environment.workspace.id }] });
  await rm(environment.workspace.directory, { recursive: true }); await f.restart();
  expect(await (await f.query()).json()).toMatchObject({ sessions: [{ session: archived.result, environment: { directory: { status: 'unavailable', reason: 'directory-unavailable' } }, nativeHistory: { restorable: false, reason: 'never-started' } }] });
  const events = await (await fetch(`${f.host.url}/api/events?after=0&limit=100`, { headers: { Cookie: f.cookie } })).json();
  expect(events.events.filter((event: { owner: string }) => event.owner === 'sessions').map((event: { type: string }) => event.type)).toEqual(['sessions.created', 'sessions.archived']);
  expect(JSON.stringify(events.events.filter((event: { owner: string }) => event.owner === 'sessions'))).not.toContain('stateDirectory');
  expect((await fetch(`${f.host.url}/api/queries/sessions.overview`)).status).toBe(401);
  const detailUrl = `${f.host.url}/api/resources/sessions.detail?id=${created.result.id}`;
  const detail = await fetch(detailUrl, { headers: { Cookie: f.cookie } }); expect(detail.status).toBe(200); expect(await detail.json()).toMatchObject({ session: archived.result });
  expect((await fetch(detailUrl)).status).toBe(401);
  expect((await fetch(`${f.host.url}/api/resources/sessions.detail?id=${crypto.randomUUID()}`, { headers: { Cookie: f.cookie } })).status).toBe(404);
  expect((await fetch(`${f.host.url}/api/resources/sessions.detail?id=invalid`, { headers: { Cookie: f.cookie } })).status).toBe(400);
});

test('a public lifecycle archive participant can refuse archival without changing Session history', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close()); const environment = await sessionEnvironment(f);
  const created = await (await f.command('sessions.create', environment.input)).json(); const commandId = crypto.randomUUID();
  expect((await f.command('test.archivePolicy', { blocked: true })).status).toBe(200);
  const refused = await f.command('sessions.archive', { id: created.result.id }, commandId); expect(refused.status).toBe(409); expect(await refused.json()).toMatchObject({ error: { code: 'ARCHIVE_EXECUTION_BLOCKED' } });
  expect(await (await f.query()).json()).toMatchObject({ sessions: [{ session: { id: created.result.id, status: 'open' } }] });
  expect((await fetch(`${f.host.url}/api/receipts/${commandId}`, { headers: { Cookie: f.cookie } })).status).toBe(404);
  expect((await f.command('test.archivePolicy', { enabled: false })).status).toBe(200);
  expect(await (await f.command('sessions.archive', { id: created.result.id }, commandId)).json()).toMatchObject({ error: { code: 'SESSION_ARCHIVE_POLICY_UNAVAILABLE' } });
  expect((await f.command('test.archivePolicy', { enabled: true })).status).toBe(200);
  expect((await f.command('test.archivePolicy', { blocked: false })).status).toBe(200);
  expect((await f.command('sessions.archive', { id: created.result.id }, commandId)).status).toBe(200);
});

test('a Session created without a name is titled by its first accepted input and keeps that title', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  await writeFile(join(f.directory, 'controlled-agent.mjs'), controlledAgent());
  const environment = await sessionEnvironment(f);
  const created = await (await f.command('sessions.create', { workspaceId: environment.workspace.id, profileId: environment.profile.id })).json();
  // Without a name the Session waits for its first input to name it.
  expect(created.result).toMatchObject({ autoTitle: true, status: 'open' });
  expect(created.result.name).toBeUndefined();
  expect((await f.command('sessions.startRun', { sessionId: created.result.id })).status).toBe(200);
  await ready(f, 'ready', created.result.id);
  expect((await f.command('sessions.sendText', { sessionId: created.result.id, text: '# 梳理契约\n正文' })).status).toBe(200);
  const titled = (await (await f.query()).json()).sessions.find((entry: { session: { id: string } }) => entry.session.id === created.result.id)!.session;
  expect(titled.name).toBe('梳理契约');
  expect(titled.autoTitle).toBeUndefined();
  // A later input does not rename it.
  expect((await f.command('sessions.sendText', { sessionId: created.result.id, text: '继续' })).status).toBe(200);
  const again = (await (await f.query()).json()).sessions.find((entry: { session: { id: string } }) => entry.session.id === created.result.id)!.session;
  expect(again.name).toBe('梳理契约');
}, 30_000);

test('a manual rename keeps its name through the first accepted input and clears the provisional title flag', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  await writeFile(join(f.directory, 'controlled-agent.mjs'), controlledAgent());
  const environment = await sessionEnvironment(f);
  const created = await (await f.command('sessions.create', { workspaceId: environment.workspace.id, profileId: environment.profile.id })).json();
  expect((await f.command('sessions.rename', { id: created.result.id, name: '手改的名称' })).status).toBe(200);
  const renamed = (await (await f.query()).json()).sessions.find((entry: { session: { id: string } }) => entry.session.id === created.result.id)!.session;
  expect(renamed.name).toBe('手改的名称');
  expect(renamed.autoTitle).toBeUndefined();
  expect((await f.command('sessions.startRun', { sessionId: created.result.id })).status).toBe(200);
  await ready(f, 'ready', created.result.id);
  expect((await f.command('sessions.sendText', { sessionId: created.result.id, text: '# 梳理契约\n正文' })).status).toBe(200);
  const kept = (await (await f.query()).json()).sessions.find((entry: { session: { id: string } }) => entry.session.id === created.result.id)!.session;
  expect(kept.name).toBe('手改的名称');
  expect(kept.autoTitle).toBeUndefined();
}, 30_000);

test('an input that yields no title leaves the Session untitled until a later input names it', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  await writeFile(join(f.directory, 'controlled-agent.mjs'), controlledAgent());
  const environment = await sessionEnvironment(f);
  const created = await (await f.command('sessions.create', { workspaceId: environment.workspace.id, profileId: environment.profile.id })).json();
  expect((await f.command('sessions.startRun', { sessionId: created.result.id })).status).toBe(200);
  await ready(f, 'ready', created.result.id);
  // A heading that strips to nothing yields no title, so the Session stays untitled.
  expect((await f.command('sessions.sendText', { sessionId: created.result.id, text: '# \n正文' })).status).toBe(200);
  const untitled = (await (await f.query()).json()).sessions.find((entry: { session: { id: string } }) => entry.session.id === created.result.id)!.session;
  expect(untitled.name).toBeUndefined();
  expect(untitled.autoTitle).toBe(true);
  // The next accepted input that yields a title names it.
  expect((await f.command('sessions.sendText', { sessionId: created.result.id, text: '继续' })).status).toBe(200);
  const titled = (await (await f.query()).json()).sessions.find((entry: { session: { id: string } }) => entry.session.id === created.result.id)!.session;
  expect(titled.name).toBe('继续');
  expect(titled.autoTitle).toBeUndefined();
}, 30_000);

test('a Session created with a name keeps it through its first accepted input', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  await writeFile(join(f.directory, 'controlled-agent.mjs'), controlledAgent());
  const environment = await sessionEnvironment(f);
  const created = await (await f.command('sessions.create', environment.input)).json();
  expect(created.result.name).toBe('Research conversation');
  expect((await f.command('sessions.startRun', { sessionId: created.result.id })).status).toBe(200);
  await ready(f, 'ready', created.result.id);
  expect((await f.command('sessions.sendText', { sessionId: created.result.id, text: '# 另一个名字\n正文' })).status).toBe(200);
  const kept = (await (await f.query()).json()).sessions.find((entry: { session: { id: string } }) => entry.session.id === created.result.id)!.session;
  expect(kept.name).toBe('Research conversation');
  expect(kept.autoTitle).toBeUndefined();
}, 30_000);

test('a Session created from an Agent type alone takes that type default Profile, created once and reused', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  const environment = await sessionEnvironment(f);
  const created = await f.command('sessions.create', { workspaceId: environment.workspace.id, providerId: 'session.test' });
  expect(created.status).toBe(200);
  const session = (await created.json()).result;
  expect(session.profile).toMatchObject({ providerId: 'session.test', origin: 'default', authentication: 'none', credentialRef: null });
  // The second Session of the same type reuses the Profile the first one created.
  const other = await (await f.command('sessions.create', { workspaceId: environment.workspace.id, providerId: 'session.test' })).json();
  expect(other.result.profile.id).toBe(session.profile.id);
  const overview = await (await f.query('agents.overview')).json();
  const defaults = overview.profiles.filter((entry: { profile: { providerId: string; origin?: string } }) => entry.profile.providerId === 'session.test' && entry.profile.origin === 'default');
  expect(defaults).toHaveLength(1);
  expect(defaults[0]!.profile.id).toBe(session.profile.id);
}, 30_000);
