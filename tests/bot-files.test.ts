import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, onTestFinished, test } from 'vitest';
import type { DurableCommandRegistration, OwnerDescriptor, RequestContext, ResourceRegistration, ServerPluginContext } from '@aork/sdk/server';
import { WORKSPACE_SERVICE, type Workspace, type WorkspaceService } from '@aork/contracts/workspace';
import { createDurableStorage } from '../packages/storage/src/durable.js';
import { activate, persistence } from '../plugins/workspace/src/server.js';

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), 'aork-home-'));
  const root = join(parent, 'workspaces');
  const db = new Database(':memory:');
  onTestFinished(async () => { db.close(); await rm(parent, { recursive: true, force: true }); });
  const durable = createDurableStorage(db);
  const resources = new Map<string, ResourceRegistration>();
  const commands = new Map<string, DurableCommandRegistration>();
  const owner = { pluginId: 'runtime-acp', hostEpoch: randomUUID() } as OwnerDescriptor;
  const request = { identity: 'owner' } as RequestContext;
  let workspace!: WorkspaceService;
  activate({
    owner,
    repository: durable.bind('workspace', persistence),
    directories: { managedWorkspaces: root },
    transactions: { run: durable.transaction },
    publishEvents: durable.publishEvents.bind(durable, 'workspace'),
    provide(key: string, value: WorkspaceService) { if (key === WORKSPACE_SERVICE) workspace = value; },
    resource(key: string, value: ResourceRegistration) { resources.set(key, value); },
    durableCommand(key: string, value: DurableCommandRegistration) { commands.set(key, value); },
    provideScoped() {}, lifecycleGuard() {}, query() {}, verifyOwner() {},
  } as unknown as ServerPluginContext);
  const home = async () => {
    const prepared = await workspace.prepareBotHome!(randomUUID());
    return durable.transaction(tx => prepared.register(tx, 'owner', '记录员'));
  };
  const release = (id: string) => durable.transaction(tx => workspace.releaseManaged!(tx, 'owner', id));
  const command = async (name: string, payload: unknown) =>
    (await durable.execute('workspace', 'workspace.' + name, commands.get('workspace.' + name)!,
      { version: 1, commandId: randomUUID(), payload }, request)).result as Workspace;
  const write = async (name: string, fields: Record<string, string>, bytes = '') => {
    const result = await resources.get('workspace.' + name)!.write!(fields, Buffer.from(bytes), request);
    return JSON.parse(Buffer.from(result.bytes).toString('utf8'));
  };
  const change = (workspaceId: string, path: string, action: string, fields: Record<string, string> = {}) =>
    write('entry', { workspaceId, path, action, ...fields });
  const browse = async (path: string) => {
    const listing = await resources.get('workspace.browseDirectory')!.read!({ path }, request);
    return JSON.parse(Buffer.from(listing.bytes).toString('utf8'));
  };
  return { root, parent, workspace, durable, owner, home, release, command, write, change, browse };
}

test('homes are exclusive, cannot be adopted via a parent directory and survive unregistration', async () => {
  const { parent, home, workspace, release, command, browse } = await fixture();
  const broad = await command('create', { workspace: { directory: parent } });
  const a = await home(), b = await home();
  expect(a.managedBy).toBe('bots');
  expect(a.directory).not.toEqual(b.directory);
  expect((await browse(parent)).entries).toEqual([]);
  await expect(browse(a.directory)).rejects.toMatchObject({ code: 'WORKSPACE_BROWSE_DIRECTORY_DENIED' });
  await workspace.files.writeText(a.id, 'SOUL.md', 'original');
  await expect(workspace.files.download(b.id, 'SOUL.md')).rejects.toThrow();
  await expect(workspace.files.writeText(broad.id, 'workspaces/bots/' + a.id + '/SOUL.md', 'other')).rejects.toMatchObject({ code: 'WORKSPACE_MANAGED' });
  await expect(command('create', { workspace: { directory: a.directory } })).rejects.toMatchObject({ code: 'WORKSPACE_MANAGED' });
  await expect(command('rename', { id: a.id, name: 'other' })).rejects.toMatchObject({ code: 'WORKSPACE_MANAGED' });
  await expect(command('delete', { id: a.id })).rejects.toMatchObject({ code: 'WORKSPACE_MANAGED' });
  expect(() => release(broad.id)).toThrow();
  release(a.id);
  expect(workspace.getWorkspace(a.id)).toBeUndefined();
  expect(await readFile(join(a.directory, 'SOUL.md'), 'utf8')).toBe('original');
  await expect(workspace.prepareBotHome!(a.id)).rejects.toMatchObject({ code: 'BOT_HOME_EXISTS' });
});

test('registration fails closed if a home, a parent, or a reservation is replaced', async () => {
  const { parent, root, workspace, durable } = await fixture();
  await expect(workspace.prepareBotHome!('../outside')).rejects.toThrow();
  const home = await workspace.prepareBotHome!(randomUUID());
  await rename(home.directory, home.directory + '-saved');
  await mkdir(home.directory);
  expect(() => durable.transaction(tx => home.register(tx, 'owner', '换目录'))).toThrow();
  await rename(join(root, 'bots'), join(root, 'old'));
  await symlink(parent, join(root, 'bots'));
  await expect(workspace.prepareBotHome!(randomUUID())).rejects.toMatchObject({ code: 'BOT_HOME_CHANGED' });
  expect(await readdir(parent)).toEqual(['workspaces']);
});

test('Bot tree mutations, conditional saves, generated files and owner event payloads', async () => {
  const { home, workspace, write, change, durable } = await fixture();
  const { id, directory } = await home();
  const path = 'notes/log.md';
  await change(id, 'notes', 'mkdir');
  await write('file', { workspaceId: id, path }, 'first');
  const preview = await workspace.files.preview(id, path);
  await write('text', { workspaceId: id, path, expectedRevision: preview.revision }, 'updated content');
  await expect(write('text', { workspaceId: id, path, expectedRevision: preview.revision }, 'stale')).rejects.toMatchObject({ code: 'WORKSPACE_FILE_CHANGED' });
  await change(id, path, 'copy', { destination: 'copy.md' });
  await expect(change(id, path, 'rename', { destination: 'copy.md' })).rejects.toThrow();
  await change(id, 'copy.md', 'rename', { destination: 'saved.md' });
  await expect(change(id, 'notes', 'delete')).rejects.toThrow();
  await change(id, 'notes', 'delete', { recursive: '1' });
  expect(await readFile(join(directory, 'saved.md'), 'utf8')).toBe('updated content');
  const events = durable.events('owner').filter(event => event.type === 'workspace.filesChanged');
  expect(events).toHaveLength(6);
  for (const event of events) expect(event.payload).toEqual({ workspaceId: id });
  for (const generated of ['AGENTS.md', 'CLAUDE.md', 'bot.json']) {
    await writeFile(join(directory, generated), 'system');
    expect((await workspace.files.preview(id, generated)).editable).toBe(false);
    await expect(workspace.files.writeText(id, generated.toLowerCase(), 'edit')).rejects.toThrow();
    await expect(change(id, generated, 'rename', { destination: 'else' })).rejects.toThrow();
    await expect(change(id, generated, 'delete')).rejects.toThrow();
    expect(await readFile(join(directory, generated), 'utf8')).toBe('system');
  }
  await writeFile(join(directory, 'MEMORY.md'), 'notes');
  await expect(change(id, 'MEMORY.md', 'delete')).rejects.toThrow();
});

test('both tree and content writes respect Claims and refuse aliases and escapes', async () => {
  const { home, parent, workspace, change, durable, owner, release } = await fixture();
  const { id, directory } = await home();
  await writeFile(join(parent, 'outside'), 'private');
  await symlink(parent, join(directory, 'escaped'));
  await link(join(parent, 'outside'), join(directory, 'link'));
  await expect(workspace.files.download(id, 'link')).rejects.toThrow();
  await workspace.files.upload(id, 'ok', Buffer.from('ok'));
  for (const path of ['..', '', '/tmp', 'a/../outside', 'escaped/outside', 'a\\b']) {
    await expect(change(id, path, 'delete')).rejects.toThrow();
    await expect(change(id, 'ok', 'rename', { destination: path })).rejects.toThrow();
    await expect(change(id, 'ok', 'copy', { destination: path })).rejects.toThrow();
  }
  expect(await readFile(join(parent, 'outside'), 'utf8')).toBe('private');
  const run = randomUUID();
  await workspace.withRunAdmission!(id, () => {
    expect(() => release(id)).toThrow();
    durable.transaction(tx => workspace.reserveClaim(tx, owner, run, id, []));
  });
  await expect(change(id, 'ok', 'delete')).rejects.toMatchObject({ code: 'WORKSPACE_WRITE_BUSY' });
  await expect(workspace.files.writeText(id, 'ok', 'changed')).rejects.toMatchObject({ code: 'WORKSPACE_WRITE_BUSY' });
  expect(() => release(id)).toThrow();
  durable.transaction(tx => workspace.releaseClaim(tx, owner, run));
  await change(id, 'ok', 'delete');
  release(id);
});
