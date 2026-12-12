import { expect, test } from 'vitest';
import { snapshotHost as fixture } from './fixtures/snapshot-host.js';
import { createEventStreamClient } from '../apps/desktop/src/event-stream.js';
import { createShellLog, readShellLog } from '../apps/desktop/src/log.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

/** The shell's own subscription to the Host's public event stream, against a real Host: the
 * cursor comes from a public snapshot, the pages are acknowledged, and a stale stream is
 * resynchronized with a fresh snapshot. */

test('the shell subscribes to the public event stream with a legal cursor and acknowledges its pages', async () => {
  const f = await fixture();
  const directory = await mkdtemp(join(tmpdir(), 'aork-events-'));
  const log = createShellLog(join(directory, 'desktop-shell.log'));
  const events: Array<{ type: string; entityId: string }> = [];
  const subscribed: Array<{ cursor: string; streamId: string }> = [];
  const client = createEventStreamClient({
    origin: f.host.url,
    cookie: f.cookie,
    snapshot: 'sessions.overview',
    log,
    onEvent: event => { events.push({ type: event.type, entityId: event.entityId }); },
    onSubscribed: (cursor, streamId) => { subscribed.push({ cursor, streamId }); },
  });
  try {
    client.start();
    // The cursor is the Host's own: it comes from a snapshot and names the Host's stream.
    await expect.poll(() => subscribed.length, { timeout: 20_000 }).toBeGreaterThan(0);
    expect(subscribed[0]?.cursor).toMatch(/^(0|[1-9][0-9]{0,18})$/);
    expect(subscribed[0]?.streamId).toBe(f.bootstrap.hostEpoch);

    // The Host publishes an event; the shell reads it and acknowledges the page.
    expect((await f.command('fixture.add', { id: 'edge' })).status).toBe(200);
    await expect.poll(() => events.length, { timeout: 20_000 }).toBe(1);
    expect(events[0]).toEqual({ type: 'fixture.changed', entityId: 'edge' });

    // The Host holds the next page back until the previous one is acknowledged: a second event
    // only arrives because the shell acknowledged the first.
    expect((await f.command('fixture.add', { id: 'second' })).status).toBe(200);
    await expect.poll(() => events.length, { timeout: 20_000 }).toBe(2);
    expect(events.map(event => event.entityId)).toEqual(['edge', 'second']);

    // The shell's own log records the subscription it holds.
    const records = readShellLog(log.file);
    expect(records.find(record => record.event === 'shell.events.subscribed')).toMatchObject({ cursor: subscribed[0]?.cursor });
  } finally {
    client.stop();
    await f.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

test('the shell resumes after all handled pages, including pages filtered by the Host', async () => {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.url === '/api/bootstrap'
      ? { pluginGraphHash: 'graph' }
      : { streamId: 'host-epoch', cursor: '10' }));
  });
  const sockets = new WebSocketServer({ server, path: '/api/events' });
  const cursors: Array<string | null> = [];
  const acknowledgements: unknown[] = [];
  const entities: string[] = [];
  const event = (entityId: string, seq: string) => ({
    id: entityId, seq, owner: 'fixture', type: 'fixture.changed', version: 1, entityId, payload: {},
  });
  sockets.on('connection', (socket, request) => {
    const cursor = new URL(request.url!, 'http://127.0.0.1').searchParams.get('cursor');
    cursors.push(cursor);
    const first = cursors.length === 1;
    socket.send(JSON.stringify({ kind: 'ready', streamId: 'host-epoch', cursor }));
    socket.send(JSON.stringify(first
      ? { kind: 'events', events: [event('first', '11')], cursor: '11' }
      : { kind: 'events', events: [event('second', '13')], cursor: '13' }));
    socket.on('message', data => {
      const ack = JSON.parse(String(data));
      acknowledgements.push(ack);
      if (first && ack.cursor === '11') socket.send(JSON.stringify({ kind: 'events', events: [], cursor: '12' }));
      if (first && ack.cursor === '12') socket.terminate();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The event fixture is not listening');
  const client = createEventStreamClient({
    origin: `http://127.0.0.1:${address.port}`,
    cookie: 'fixture=token',
    snapshot: 'sessions.overview',
    log: { file: 'unused', write() {} },
    onEvent: received => { entities.push(received.entityId); },
  });
  try {
    client.start();
    await expect.poll(() => acknowledgements).toEqual([
      { kind: 'ack', cursor: '11' },
      { kind: 'ack', cursor: '12' },
      { kind: 'ack', cursor: '13' },
    ]);
    expect(cursors).toEqual(['10', '12']);
    expect(entities).toEqual(['first', 'second']);
  } finally {
    client.stop();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    await new Promise<void>(resolve => { server.close(() => resolve()); });
  }
});

test('a Host that started again resynchronizes the shell with a fresh snapshot', async () => {
  const f = await fixture();
  const directory = await mkdtemp(join(tmpdir(), 'aork-events-'));
  const log = createShellLog(join(directory, 'desktop-shell.log'));
  const subscribed: Array<{ cursor: string; streamId: string }> = [];
  const resyncs: string[] = [];
  const client = createEventStreamClient({
    origin: f.host.url,
    cookie: f.cookie,
    snapshot: 'sessions.overview',
    log,
    onEvent: () => {},
    onSubscribed: (cursor, streamId) => { subscribed.push({ cursor, streamId }); },
    onResync: reason => { resyncs.push(reason); },
  });
  try {
    client.start();
    await expect.poll(() => subscribed.length, { timeout: 20_000 }).toBeGreaterThan(0);
    const before = subscribed[0]!;

    // The Host starts again: its stream has a new identity and the shell's cursor is stale.
    await f.restart();
    await expect.poll(() => resyncs.length, { timeout: 20_000 }).toBeGreaterThan(0);
    expect(resyncs[0]).toBe('stream-changed');
    // The shell takes a fresh snapshot and subscribes again.
    await expect.poll(() => subscribed.length, { timeout: 20_000 }).toBeGreaterThan(1);
    expect(subscribed[1]?.streamId).toBe(f.bootstrap.hostEpoch);
    expect(subscribed[1]?.streamId).not.toBe(before.streamId);

    // The new subscription reads the Host's events again.
    const events: Array<{ entityId: string }> = [];
    const second = createEventStreamClient({
      origin: f.host.url,
      cookie: f.cookie,
      snapshot: 'sessions.overview',
      log,
      onEvent: event => { events.push({ entityId: event.entityId }); },
    });
    try {
      second.start();
      await expect.poll(() => second.subscribed, { timeout: 20_000 }).toBe(true);
      expect((await f.command('fixture.add', { id: 'after-restart' })).status).toBe(200);
      await expect.poll(() => events.length, { timeout: 20_000 }).toBeGreaterThan(0);
      expect(events.map(event => event.entityId)).toContain('after-restart');
    } finally { second.stop(); }
  } finally {
    client.stop();
    await f.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 90_000);
