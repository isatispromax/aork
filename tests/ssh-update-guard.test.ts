import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { startHost } from '../apps/server/src/host.js';
import { handleUpdateRequest, listenForSshUpdate } from '../apps/server/src/ssh-update.js';
import { activateGraph, inspectGraph } from '../packages/kernel/src/index.js';
import { openStorage } from '../packages/storage/src/index.js';

test('a broken SSH workbench fails before listening and releases its data lock for rollback', async () => {
  const distributionDir = await mkdtemp(join(tmpdir(), 'aork-graph-'));
  const dataDir = join(distributionDir, 'data');
  try {
    await mkdir(join(distributionDir, 'profiles'));
    await writeFile(join(distributionDir, 'profiles/personal-server.json'), JSON.stringify({
      schemaVersion: 1, id: 'test', plugins: [], ui: { providers: {} },
    }));
    await expect(startHost({ dataDir, distributionDir, requireHealthyGraph: true }))
      .rejects.toMatchObject({ code: 'UI_PROVIDER_UNAVAILABLE' });
    await (await openStorage(dataDir)).close();
  } finally { await rm(distributionDir, { recursive: true, force: true }); }
});

async function guardedHost() {
  const root = await mkdtemp(join(tmpdir(), 'aork-guard-'));
  const plugins = ['first', 'second'].map(id => ({ id, version: '0.1.0', enabled: true }));
  for (const { id, version } of plugins) {
    const path = join(root, 'plugins', id, version);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'aork.plugin.json'), JSON.stringify({
      manifestVersion: 1, id, version, sdkRange: '^0.1.0', server: 'server.js', ui: {},
    }));
    await writeFile(join(path, 'server.js'), `export function activate({ state, lifecycleGuard, effect }) {
      lifecycleGuard({ acquireChange(affected) {
        state.set('affected', affected);
        const mode = state.get('mode') ?? 'idle';
        if (mode === 'throw') throw new Error('inaccessible');
        state.set('held', true);
        return { state: mode, release() { state.set('held', false); } };
      } });
      effect(() => () => state.set('heldAtClose', state.get('held') ?? false));
    }`);
  }
  const graph = await inspectGraph({ schemaVersion: 1, id: 'test', plugins, ui: { providers: {}, extensions: [] } }, join(root, 'plugins'));
  const storage = await openStorage(join(root, 'data'));
  const { durable, scope } = storage;
  const active = await activateGraph(graph, scope, {
    ...durable, hostEpoch: randomUUID(), transactions: { run: durable.transaction },
    managedWorkspaces: join(storage.dataDir, 'workspaces'), pluginStateRoot: join(storage.dataDir, 'plugin-state'),
  });
  return { active, scope, graph, async cleanup() {
    try { await active.close(); } finally { await storage.close(); await rm(root, { recursive: true, force: true }); }
  } };
}

test('busy, unknown, failed and missing authorities veto updates and restore admission', async () => {
  const { active, graph, scope, cleanup } = await guardedHost();
  try {
    for (const mode of ['busy', 'unknown', 'throw']) {
      scope('second').set('mode', mode);
      expect(await active.prepareForUpdate()).toBe(false);
      expect(scope('first').get('held')).toBe(false);
      expect(scope('second').get('held')).toBe(false);
      await active.lease('first')();
      await active.reconfigure(graph);
    }
    scope('second').set('mode', 'idle');
    scope('@host/lifecycle').set('authoritiesSeen', ['missing']);
    expect(await active.prepareForUpdate()).toBe(false);
    await active.lease('second')();
  } finally { await cleanup(); }
});

test('the update drains short polls, forbids concurrent work and holds every gate through cleanup', async () => {
  const { active, graph, scope, cleanup } = await guardedHost();
  const finishPoll = active.lease('first');
  try {
    const prepared = active.prepareForUpdate();
    expect(() => active.lease('second')).toThrow();
    expect(await active.prepareForUpdate()).toBe(false);
    await finishPoll();
    expect(await prepared).toBe(true);
    expect(scope('second').get('affected')).toEqual(['first', 'second']);
    expect(() => active.lease('first')).toThrow();
    await expect(active.reconfigure(graph)).rejects.toMatchObject({ code: 'PLUGIN_CHANGING' });
    await active.close();
    for (const id of ['first', 'second']) {
      expect(scope(id).get('heldAtClose')).toBe(true);
      expect(scope(id).get('held')).toBe(false);
    }
  } finally { await finishPoll(); await cleanup(); }
});

test('long operations veto the update without leaving the Host suspended', async () => {
  const { active, cleanup } = await guardedHost();
  const release = active.lease('first');
  try {
    expect(await active.prepareForUpdate()).toBe(false);
    await active.lease('second')();
  } finally { await release(); await cleanup(); }
});

test.each([
  { parts: ['st', 'op\n'], ready: true, reply: 'idle\n' },
  { parts: ['stop\n'], ready: false, reply: 'active\n' },
  { parts: ['stop\n'], ready: null, reply: 'unsafe\n' },
  { parts: ['stop'], ready: true, reply: 'unsafe\n' },
  { parts: ['x'], ready: true, reply: 'unsafe\n' },
  { parts: ['stop\nother'], ready: true, reply: 'unsafe\n' },
])('SSH request $parts with idle=$ready returns $reply', async ({ parts, ready, reply }) => {
  const socket = Object.assign(new EventEmitter(), { setTimeout: vi.fn(), end: vi.fn(), destroy: vi.fn() });
  const prepareForUpdate = vi.fn(async () => { if (ready === null) throw new Error(); return ready; });
  const shutdown = vi.fn();
  handleUpdateRequest(socket as unknown as Socket, { prepareForUpdate }, shutdown);
  for (const part of parts) socket.emit('data', Buffer.from(part));
  socket.emit('end');
  await new Promise(resolve => setImmediate(resolve));
  expect(prepareForUpdate).toHaveBeenCalledTimes(parts.join('') === 'stop\n' ? 1 : 0);
  expect(socket.end).toHaveBeenCalledExactlyOnceWith(reply);
  expect(shutdown).toHaveBeenCalledTimes(reply === 'idle\n' ? 1 : 0);
});

const idle = { prepareForUpdate: async () => true };
test.skipIf(process.platform === 'win32')('unrelated files and symlinks at the socket path remain untouched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aork-socket-'));
  try {
    const path = join(root, 'update.sock');
    await writeFile(path, 'keep');
    await symlink(path, join(root, 'alias'));
    for (const file of [path, join(root, 'alias')]) {
      await expect(listenForSshUpdate(idle, vi.fn(), file)).rejects.toThrow('Invalid SSH update socket');
      expect(await readFile(file, 'utf8')).toBe('keep');
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== 'linux')('the private SSH socket replaces a stale socket but never a live listener', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aork-socket-'));
  const path = join(root, 'update.sock');
  const shutdown = vi.fn();
  // Keep the socket inode after Node unlinks its original pathname on close.
  const original = join(root, 'prior.sock');
  const stale = createServer().listen(original);
  await once(stale, 'listening');
  try { await link(original, path); }
  finally { await new Promise<void>(resolve => stale.close(() => resolve())); }
  const stop = await listenForSshUpdate(idle, shutdown, path);
  try {
    expect((await lstat(path)).mode & 0o777).toBe(0o600);
    await expect(listenForSshUpdate(idle, shutdown, path)).rejects.toThrow('in use');
    const client = createConnection(path);
    client.end('stop\n');
    let response = '';
    for await (const chunk of client) response += chunk;
    expect(response).toBe('idle\n');
    expect(shutdown).toHaveBeenCalledOnce();
  } finally { stop(); await rm(root, { recursive: true, force: true }); }
});
