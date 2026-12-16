import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { botHost } from './fixtures/bot-host.js';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { createServer, type Server } from 'node:https';
import { afterEach, expect, test, vi } from 'vitest';
import type { Bootstrap } from '@aork/sdk';
import { AUTHORIZATION_SERVICE, type AuthorizationService, type CommandRegistration, type QueryRegistration,
  type RequestContext, type ServerPluginContext } from '@aork/sdk/server';
import { activate as activateAuth } from '../plugins/auth-single-user/src/server.js';
import { createHttpTransport } from '../packages/transport-http/src/index.js';
import { claimPeer } from '../plugins/bots/src/remote-transport.js';
import { pairHttps } from './fixtures/tls-pair.js';

const origin = 'https://192.168.42.5:6688';
const token = () => randomBytes(32).toString('base64url');

// Ephemeral fixture key and certificate stay in memory. All TCP is replaced by a duplex pair.
function identity() {
  const pem = execFileSync('openssl', [
    'req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=Aork', '-addext', 'subjectAltName=IP:192.168.42.5',
    '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth',
    '-keyout', '-', '-out', '-',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const cert = pem.slice(pem.indexOf('-----BEGIN CERTIFICATE-----'));
  const key = pem.slice(0, pem.indexOf('-----BEGIN CERTIFICATE-----'));
  return { key, cert };
}
const tls = identity();
const pin = createHash('sha256').update(new X509Certificate(tls.cert).raw).digest('base64url');
const link = origin + '/#pair=' + token() + '&pin=' + pin;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) await close();
});

// Exercise the actual authorization plugin and HTTP routing, with memory-only state
// and fixtures for just the peer query, durable dispatch, and result snapshot.
async function fixture(destination?: Awaited<ReturnType<typeof botHost>>) {
  const bot = { id: randomUUID(), name: '舟', avatar: 'A1', paused: false };
  const jobId = randomUUID();
  const commands = new Map<string, { pluginId: string; registration: CommandRegistration }>();
  const queries = new Map<string, { pluginId: string; registration: QueryRegistration }>();
  const state = new Map<string, unknown>();
  let auth!: AuthorizationService;
  activateAuth({
    state: { get: (name: string) => state.get(name), set: (name: string, value: unknown) => state.set(name, value) },
    provide: (_: string, service: AuthorizationService) => { auth = service; },
    command: (name: string, registration: CommandRegistration) => commands.set(name, { pluginId: 'auth', registration }),
    query: (name: string, registration: QueryRegistration) => queries.set(name, { pluginId: 'auth', registration }),
  } as unknown as ServerPluginContext);
  const admin: RequestContext = {
    clientAddress: '127.0.0.1', headers: {},
    session: { audience: origin, issue(value) { this.token = value; } },
    mobileListener: { primaryPin: pin, current: () => null, addresses: () => [], async listen() {} },
  };
  await auth.exchangeToken(admin, new URL(auth.accessUrl(origin)).searchParams.get('token')!);
  const manage = (payload: object) => commands.get('auth.mobile')!.registration.execute(payload, admin);
  const devices = async () => await queries.get('auth.devices')!.registration.execute(admin) as {
    pending: { id: string; code: string }; devices: unknown[];
  };
  const invite = await manage({ action: 'invite', origin }) as { url: string };
  queries.set('bots.peerList', { pluginId: 'bots', registration: {
    access: 'authenticated', execute: () => destination?.query('bots.peerList') ?? { bots: [{ ...bot, hidden: true }] },
  } });
  const snapshots = new Map([['bots.peerResult', { pluginId: 'bots', registration: {
    maxBytes: 64 * 1024, read: (params: { jobId: string }) =>
      destination ? destination.snapshot('bots.peerResult', params) : params.jobId === jobId ? { status: 'completed', reply: '已完成' } : { status: 'running' },
  } }]]);
  const execute = vi.fn(async (_pluginId: string, name: string, _registration: unknown, input: unknown) => {
    const { payload, commandId } = input as { payload: unknown; commandId: string };
    return { result: destination ? await destination.command(name, payload, commandId) : { jobId } };
  });
  type Options = Parameters<typeof createHttpTransport>[0];
  const app = createHttpTransport({
    active: {
      queries, snapshots, commands: new Map<string, unknown>(commands).set('bots.peerAsk', { pluginId: 'bots', durable: true, registration: {} }),
      service: () => auth, lease: () => () => {},
    } as unknown as Options['active'],
    assets: new Map(), html: '', origin: () => origin, mobileTls: tls, insecureLoopback: false,
    bootstrap: access => ({ profile: { services: { [AUTHORIZATION_SERVICE]: 'auth' } },
      pluginGraphHash: 'a'.repeat(64), access }) as unknown as Bootstrap,
    durable: {
      execute: (pluginId: string, name: string, registration: unknown, command: unknown) => execute(pluginId, name, registration, command),
      readSnapshot: (read: () => unknown) => ({ snapshot: read() }),
    } as unknown as Options['durable'],
  });
  await app.ready();
  cleanup.push(() => app.close());
  pairHttps(app.server as unknown as Server);
  return { devices, manage, bot, jobId, invite, execute };
}

test('Host claims, approves, authenticates the peer commands and revokes on close', async () => {
  const f = await fixture();
  const controller = new AbortController();
  const claim = await claimPeer(f.invite.url, controller.signal);
  const { pending } = await f.devices();
  expect(JSON.parse(JSON.stringify(claim))).toEqual({ origin, code: pending.code, expiresAt: expect.any(Number) });
  expect(await claim.poll()).toBeUndefined();
  await f.manage({ action: 'approve', id: pending.id });
  const first = claim.poll();
  expect(await claim.poll()).toBeUndefined();
  const peer = (await first)!;
  expect(JSON.parse(JSON.stringify(peer))).toEqual({ origin });
  expect((await f.devices()).devices).toHaveLength(1);
  expect(await peer.list()).toEqual([f.bot]);
  const requestId = randomUUID();
  expect(await peer.ask(f.bot.id, '早安', requestId)).toEqual({ jobId: f.jobId });
  expect(f.execute).toHaveBeenCalledWith('bots', 'bots.peerAsk', {}, {
    commandId: requestId, version: 1, payload: { botId: f.bot.id, text: '早安' },
  });
  expect(await peer.read(randomUUID())).toEqual({ status: 'running' });
  expect(await peer.read(f.jobId)).toEqual({ status: 'completed', reply: '已完成' });
  await expect(peer.ask(f.bot.id, 'x'.repeat(4001), requestId)).rejects.toMatchObject({ code: 'BOT_PEER_INPUT' });
  await expect(peer.read('../other')).rejects.toMatchObject({ code: 'BOT_PEER_JOB' });
  await expect(claim.poll()).rejects.toMatchObject({ code: 'BOT_PEER_EXPIRED' });
  controller.abort();
  await peer.close();
  expect((await f.devices()).devices).toHaveLength(0);
  await expect(peer.list()).rejects.toMatchObject({ code: 'BOT_PEER_UNAVAILABLE' });
});

test('a remote device revocation takes effect before the next peer request', async () => {
  const f = await fixture();
  const claim = await claimPeer(f.invite.url, new AbortController().signal);
  const { pending } = await f.devices();
  await f.manage({ action: 'approve', id: pending.id });
  const peer = (await claim.poll())!;
  await f.manage({ action: 'revoke', id: pending.id });
  await expect(peer.ask(f.bot.id, '早安', randomUUID())).rejects.toMatchObject({ code: 'BOT_PEER_REVOKED' });
  expect(f.execute).not.toHaveBeenCalled();
  await peer.close();
});

test('cancelling an in-flight pairing does not return the response or any private details', async () => {
  const controller = new AbortController();
  pairHttps(createServer(tls, () => controller.abort()));
  await expect(claimPeer(link, controller.signal)).rejects.toMatchObject({ code: 'BOT_PEER_UNAVAILABLE' });
});

test('rejects unsafe invitations, pin and hostname mismatches and untrusted unpinned TLS before sending HTTP', async () => {
  let requests = 0;
  pairHttps(createServer(tls, (_req, res) => { requests++; res.end(); }));
  const signal = new AbortController().signal;
  for (const bad of [link.replace('https:', 'http:'), link.replace('://', '://me@'), link.replace('/#', '/path#'),
    link.replace('/#', '/?query#'), link + '&other=1', link + '#other', link.replace('pin=', 'pin=bad')]) {
    await expect(claimPeer(bad, signal)).rejects.toMatchObject({ code: 'BOT_PEER_LINK' });
  }
  for (const bad of [link.replace(pin, token()), link.replace('.5:', '.6:')]) {
    await expect(claimPeer(bad, signal)).rejects.toMatchObject({ code: 'BOT_PEER_CERTIFICATE' });
  }
  await expect(claimPeer(link.split('&')[0]!, signal)).rejects.toMatchObject({ code: 'BOT_PEER_UNAVAILABLE' });
  expect(requests).toBe(0);
});

test('a replaced certificate cannot receive a poll secret after the initial claim', async () => {
  const server = createServer(tls, (_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: randomUUID(), code: '123456', secret: token(), expiresAt: Date.now() + 30000 }));
  });
  const restore = pairHttps(server);
  const claim = await claimPeer(link, new AbortController().signal);
  restore();
  let requests = 0;
  pairHttps(createServer(identity(), (_req, res) => { requests++; res.end(); }));
  await expect(claim.poll()).rejects.toMatchObject({ code: 'BOT_PEER_UNAVAILABLE' });
  expect(requests).toBe(0);
});

test('does not follow redirects, forward error data or accept oversized JSON', async () => {
  let requests = 0;
  pairHttps(createServer(tls, (_req, res) => {
    requests++;
    res.setHeader('content-type', 'application/json');
    if (requests === 1) {
      res.writeHead(307, { location: origin + '/other' });
      res.end(JSON.stringify({ error: 'private' }));
    } else res.end(JSON.stringify({ excess: 'X'.repeat(65536) }));
  }));
  for (let attempt = 1; attempt <= 2; attempt++) {
    await expect(claimPeer(link, new AbortController().signal)).rejects.toMatchObject({
      code: 'BOT_PEER_RESPONSE', message: expect.not.stringContaining('private'),
    });
    expect(requests).toBe(attempt);
  }
});

test('two bundled Hosts exchange a single addressed message over a paired TLS connection', async () => {
  const local = await botHost();
  const destination = await botHost(20);
  try {
    const input = { name: '文档', purpose: '撰写', avatar: 'E1' };
    const a = await local.command('bots.create', { ...input, workspaceId: local.workspaceId, profileId: local.profileId });
    const b = await destination.command('bots.create', { ...input, workspaceId: destination.workspaceId, profileId: destination.profileId,
      memory: 'PRIVATE_MEMO', toolsEnabled: true });
    const f = await fixture(destination);
    const pairing = await local.invoke('bots.pairRemote', { link: f.invite.url });
    const { pending } = await f.devices();
    expect(pairing).toMatchObject({ host: origin, code: pending.code });
    await expect(local.invoke('bots.confirmRemote', { code: pending.code }, 'other')).rejects.toMatchObject({ code: 'BOT_PAIRING_EXPIRED' });
    expect(await local.invoke('bots.confirmRemote', { code: pending.code })).toEqual({ pending: true });
    await f.manage({ action: 'approve', id: pending.id });
    expect(await local.invoke('bots.confirmRemote', { code: pending.code })).toEqual({ pending: false, host: origin });
    expect(await local.query('bots.connectedPeers', 'other')).toEqual({ hosts: [] });
    expect(await local.query('bots.connectedPeers')).toEqual({ hosts: [origin] });
    expect(await local.invoke('bots.remoteList', { host: origin })).toEqual({
      bots: [{ name: b.name, id: b.id, paused: false, avatar: b.avatar }],
    });
    const remote = { name: '远程文档', host: origin, targetId: b.id };
    await expect(local.command('bots.addRemote', { ...remote, name: a.name })).rejects.toMatchObject({ code: 'BOT_NAME_TAKEN' });
    const member = await local.command('bots.addRemote', remote);
    const room = await local.command('bots.saveGroup', { name: '编辑部', memberIds: [a.id, member.id] });
    const groupId = room.id;
    const post = { groupId, recipientIds: [member.id], text: '@远程文档 早安' };
    await expect(local.command('bots.post', { ...post, text: '@所有人 早安' })).rejects.toMatchObject({ code: 'BOT_REMOTE_MENTION' });
    await expect(local.command('bots.post', { ...post, text: '早安' })).rejects.toMatchObject({ code: 'BOT_REMOTE_MENTION' });
    await expect(local.command('bots.post', post)).rejects.toMatchObject({ code: 'BOT_REMOTE_PREVIEW' });
    const direct = { ...post, revision: room.revision, includeHistory: false };
    await expect(local.command('bots.post', direct)).rejects.toMatchObject({ code: 'BOT_REMOTE_PREVIEW' });
    const reviewed = await local.invoke('bots.previewGroupPost', direct);
    expect(reviewed.deliveries).toMatchObject([{ host: origin, name: remote.name, text: '早安', historyCount: 0 }]);
    const requestId = randomUUID();
    const approved = { ...direct, remoteDigest: reviewed.digest };
    await local.command('bots.post', approved, requestId);
    await local.command('bots.post', approved, requestId);
    await expect(local.command('bots.post', approved)).rejects.toMatchObject({ code: 'BOT_REMOTE_PREVIEW' });
    const ask = () => local.snapshot('bots.posts', { groupId }).posts[0].remoteAsks[0];
    await expect.poll(() => ask().status, { interval: 100, timeout: 14_000 }).toBe('completed');
    expect(ask().reply).toBe('hello from agent');
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(destination.snapshot('bots.overview').jobs).toHaveLength(1);
    const job = destination.snapshot('bots.overview').jobs[0];
    expect(() => destination.snapshot('bots.peerResult', { jobId: job.id }, 'other')).toThrow();
    expect(destination.snapshot('bots.overview').chats).toContainEqual(expect.objectContaining({ sessionId: job.sessionId, external: true }));
    await expect(destination.command('bots.createItem', { title: '不应关联', botId: b.id, sessionId: job.sessionId }))
      .rejects.toMatchObject({ code: 'BOT_ITEM_INVALID' });
    expect(destination.snapshot('bots.workerProposal', { botId: b.id, sourceSessionId: job.sessionId })).toEqual({});
    await expect(destination.command('bots.startWorker', { botId: b.id, sourceSessionId: job.sessionId, task: 'draft' }))
      .rejects.toMatchObject({ code: 'BOT_WORKER_SOURCE' });
    const wire = await readFile(join(destination.directory, 'wire.jsonl'), 'utf8');
    expect(wire).toContain('早安');
    expect(wire).not.toContain('@远程文档');
    expect(wire).not.toMatch(/PRIVATE_MEMO|Bot 事项工具|aork-worker/);

    const draft = { ...post, revision: room.revision, text: '@远程文档 请复核\n/Users/owner/secret.md' };
    const firstPreview = await local.invoke('bots.previewGroupPost', draft);
    expect(firstPreview.deliveries[0]).toMatchObject({ host: origin, historyCount: 0 });
    await local.command('bots.post', { groupId, recipientIds: [a.id], text: '公开结论\nfile:///private/hidden.txt' });
    await expect.poll(() => local.snapshot('bots.posts', { groupId }).posts[1].jobs[0].status,
      { interval: 100, timeout: 10_000 }).toBe('completed');
    await expect(local.command('bots.post', { ...draft, remoteDigest: firstPreview.digest }))
      .rejects.toMatchObject({ code: 'BOT_REMOTE_PREVIEW' });
    const preview = await local.invoke('bots.previewGroupPost', draft);
    expect(preview.deliveries[0]).toMatchObject({ historyCount: 1, name: remote.name });
    const confirmed = { ...draft, remoteDigest: preview.digest };
    const messageId = randomUUID();
    await local.command('bots.post', confirmed, messageId);
    await local.command('bots.post', confirmed, messageId);
    const latest = () => local.snapshot('bots.posts', { groupId }).posts[2];
    expect(latest()).not.toHaveProperty('outgoing');
    await expect.poll(() => latest().remoteAsks[0]?.status, { interval: 100, timeout: 14_000 }).toBe('completed');
    expect(f.execute).toHaveBeenCalledTimes(2);
    const last = (await readFile(join(destination.directory, 'wire.jsonl'), 'utf8')).trim().split('\n').at(-1)!;
    expect(last).toContain('请复核');
    expect(last).toContain('公开结论');
    expect(last).not.toMatch(/secret|hidden|PRIVATE_MEMO|早安|file:\/\//);
    await local.invoke('bots.disconnectRemote', { host: origin });
    expect((await f.devices()).devices).toHaveLength(0);
    await expect(local.command('bots.post', post)).rejects.toMatchObject({ code: 'BOT_REMOTE_UNAVAILABLE' });
    await local.restart();
    expect(local.snapshot('bots.overview').remotes).toMatchObject([{ ...remote, paused: true }]);
    expect(ask().reply).toBe('hello from agent');
    await local.command('bots.removeRemote', { id: member.id });
    expect(local.snapshot('bots.overview').groups[0].memberIds).toEqual([a.id]);
  } finally { await local.close(); await destination.close(); }
}, 30_000);
