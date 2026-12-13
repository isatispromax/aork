import { afterEach, expect, test, vi } from 'vitest';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import type { Bootstrap } from '@aork/sdk';
import * as http from '../packages/transport-http/src/index.js';
import { startHost } from '../apps/server/src/host.js';

const ip = '192.168.42.5';
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  networkInterfaces: () => ({ wifi: [{ family: 'IPv4', address: '192.168.42.5', internal: false }] }),
}));

type Transport = ReturnType<typeof http.createHttpTransport>;
type Client = { app: Transport; origin: string };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

// Exercise the built authorization plugin, SQLite state and both Fastify transports,
// independent of the test machine's available interfaces and listening ports.
async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-mobile-'));
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const clients = new Map<string, Client>();
  const create = http.createHttpTransport;
  let certificate: X509Certificate | undefined;
  vi.spyOn(http, 'createHttpTransport').mockImplementation(options => {
    const app = create(options);
    const origin = options.mobileTls ? 'https://' + ip + ':7654' : 'https://workbench.test';
    if (options.mobileTls) certificate = new X509Certificate(options.mobileTls.cert);
    vi.spyOn(app, 'listen').mockImplementation((async () => {
      await app.ready();
      clients.set(origin, { app, origin });
      return origin;
    }) as typeof app.listen);
    vi.spyOn(app.server, 'address').mockReturnValue({ family: 'IPv4', address: ip, port: 7654 });
    return app;
  });
  async function start() {
    clients.clear();
    const host = await startHost({ dataDir, port: 0, publicOrigin: 'https://workbench.test' });
    cleanup.push(() => host.close());
    const primary = clients.get('https://workbench.test')!;
    const link = new URL(host.accessUrl!);
    const grant = await primary.app.inject({ method: 'GET', url: '/' + link.search, headers: { host: link.host } });
    expect(grant.statusCode).toBe(303);
    const admin = await connect(primary, cookieOf(grant));
    return { host, primary, admin, clients, certificate: () => certificate };
  }
  return start;
}
function cookieOf(response: { headers: Record<string, unknown> }) {
  return String(response.headers['set-cookie']).split(';')[0]!;
}
async function connect({ app, origin }: Client, cookie: string) {
  const headers = { host: new URL(origin).host, cookie, origin };
  const boot = (await app.inject({ method: 'GET', url: '/api/bootstrap', headers })).json<Bootstrap>();
  const writeHeaders = { ...headers, 'x-aork-csrf': boot.access.csrfToken ?? '' };
  const command = (name: string, payload: object) => app.inject({ method: 'POST', url: '/api/commands/' + name,
    headers: writeHeaders, payload: { apiVersion: 1, commandVersion: 1, commandId: crypto.randomUUID(), pluginGraphHash: boot.pluginGraphHash, payload } });
  return {
    access: boot.access,
    get: (name: string) => app.inject({ method: 'GET', url: '/api/queries/' + name, headers }),
    command, manage: (payload: object) => command('auth.mobile', payload),
    resource: (name: string, parameters: Record<string, string>, bytes?: Buffer) => {
      const url = '/api/resources/' + name + '?' + new URLSearchParams(parameters);
      return bytes
        ? app.inject({ method: 'POST', url, headers: { ...writeHeaders, 'x-aork-graph': boot.pluginGraphHash, 'content-type': 'application/octet-stream' }, payload: bytes })
        : app.inject({ method: 'GET', url, headers });
    },
  };
}
function pair(client: Client, payload: object, origin = client.origin) {
  return client.app.inject({ method: 'POST', url: '/api/pairing', payload,
    headers: { host: new URL(client.origin).host, origin } });
}
async function claim(admin: Awaited<ReturnType<typeof connect>>, client: Client) {
  const response = await admin.manage({ action: 'invite', origin: client.origin });
  expect(response.statusCode).toBe(200);
  const url = new URL(response.json().url);
  const fragment = new URLSearchParams(url.hash.slice(1));
  expect(url.search).toBe('');
  const input = { action: 'claim', invite: fragment.get('pair'), name: 'Android 14' };
  const claimed = await pair(client, input);
  expect(claimed.statusCode).toBe(200);
  expect(claimed.headers['set-cookie']).toBeUndefined();
  const { id, secret, code } = claimed.json();
  expect(code).toMatch(/^\d{6}$/);
  const poll = { action: 'poll', secret, id };
  return { id, code, poll, input, invitationId: response.json().id, pin: fragment.get('pin') };
}

test('one scanner can claim, only a desktop can approve, devices share work but not authority', async () => {
  const start = await fixture();
  const { primary, admin } = await start();
  const first = await claim(admin, primary);
  expect(first.pin).toBeNull();
  expect((await pair(primary, first.input)).statusCode).toBe(410);
  expect((await pair(primary, first.poll, 'https://other.test')).statusCode).toBe(403);
  expect((await pair(primary, first.poll)).json()).toEqual({ state: 'pending' });
  const list = await admin.get('auth.devices');
  expect(list.json().pending).toMatchObject({ id: first.id, code: first.code });
  expect(list.body).not.toContain(first.poll.secret);
  expect(list.body).not.toContain(first.input.invite);
  expect((await admin.manage({ action: 'approve', id: first.id })).statusCode).toBe(200);
  expect((await admin.manage({ action: 'invite', origin: primary.origin })).statusCode).toBe(409);
  expect((await pair(primary, { ...first.poll, secret: 'b'.repeat(43) })).statusCode).toBe(410);
  const accepted = await pair(primary, first.poll);
  expect(accepted.json()).toEqual({ state: 'authorized' });
  expect(String(accepted.headers['set-cookie'])).toContain('HttpOnly; SameSite=Strict; Secure');
  expect((await pair(primary, first.poll)).statusCode).toBe(410);
  const phone = await connect(primary, cookieOf(accepted));
  expect(phone.access.identity).toBe(admin.access.identity);
  expect(phone.access.csrfToken).not.toBe(admin.access.csrfToken);
  expect((await phone.get('auth.devices')).json()).toEqual({ canManage: false });
  expect((await phone.manage({ action: 'invite', origin: primary.origin })).statusCode).toBe(403);
  expect((await phone.get('workbench.overview')).statusCode).toBe(200);
  const other = await claim(admin, primary);
  await admin.manage({ action: 'approve', id: other.id });
  const second = await connect(primary, cookieOf(await pair(primary, other.poll)));
  expect((await admin.get('auth.devices')).json().devices).toHaveLength(2);
  await admin.manage({ action: 'revoke', id: first.id });
  expect((await phone.get('workbench.overview')).statusCode).toBe(401);
  expect((await second.get('workbench.overview')).statusCode).toBe(200);
  expect((await admin.get('auth.devices')).json().devices).toHaveLength(1);
});

test('rejects invalid addresses, foreign destinations, expired, cancelled or denied requests', async () => {
  const start = await fixture();
  const { admin, primary } = await start();
  expect((await admin.manage({ action: 'listen', address: '0.0.0.0' })).statusCode).toBe(400);
  expect((await admin.manage({ action: 'invite', origin: 'https://foreign.test' })).statusCode).toBe(403);
  for (const action of ['deny', 'cancel']) {
    const request = await claim(admin, primary);
    expect((await admin.manage({ action, id: action === 'cancel' ? request.invitationId : request.id })).statusCode).toBe(200);
    expect((await pair(primary, request.poll)).statusCode).toBe(410);
  }
  const last = await claim(admin, primary);
  const future = Date.now() + 300_001;
  vi.spyOn(Date, 'now').mockReturnValue(future);
  expect((await admin.manage({ action: 'approve', id: last.id })).statusCode).toBe(409);
  expect((await pair(primary, last.poll)).statusCode).toBe(410);
});

test('opt-in LAN binds the invitation to the certificate and origin, preserving grants across restarts', async () => {
  const start = await fixture();
  const { primary, admin, clients, certificate, host } = await start();
  expect(clients.size).toBe(1);
  const enabled = await admin.manage({ action: 'listen', address: ip });
  expect(enabled.statusCode, enabled.body).toBe(200);
  const lan = clients.get((await admin.get('auth.devices')).json().lan)!;
  const cert = certificate()!;
  expect(cert.checkIP(ip)).toBe(ip);
  const request = await claim(admin, lan);
  expect(request.pin).toBe(createHash('sha256').update(cert.raw).digest('base64url'));
  expect((await pair(primary, request.poll)).statusCode).toBe(410);
  const token = new URL(host.accessUrl!).search;
  const login = await lan.app.inject({ method: 'GET', url: '/' + token, headers: { host: new URL(lan.origin).host } });
  expect(login.statusCode).toBe(403);
  await admin.manage({ action: 'approve', id: request.id });
  const cookie = cookieOf(await pair(lan, request.poll));
  expect((await connect(lan, cookie)).access.identity).toBe(admin.access.identity);
  expect((await connect(primary, cookie)).access.state).toBe('unauthenticated');
  await host.close();
  const restart = await start();
  expect(restart.certificate()!.raw).toEqual(cert.raw);
  const phone = await connect(restart.clients.get(lan.origin)!, cookie);
  expect(phone.access.identity).toBe(admin.access.identity);
  expect((await phone.manage({ action: 'listen', address: null })).statusCode).toBe(403);
  await restart.admin.manage({ action: 'listen', address: null });
  expect((await restart.admin.get('auth.devices')).json().lan).toBeNull();
  await restart.host.close();
  expect((await start()).clients.size).toBe(1);
});

test('the mobile client can create a Workspace, stage an attachment and exchange files with desktop', async () => {
  const start = await fixture();
  const { primary, admin } = await start();
  const directory = await mkdtemp(join(tmpdir(), 'aork-mobile-files-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const request = await claim(admin, primary);
  await admin.manage({ action: 'approve', id: request.id });
  const phone = await connect(primary, cookieOf(await pair(primary, request.poll)));
  const created = await phone.command('workspace.create', { workspace: { name: '手机工作区', directory } });
  expect(created.statusCode, created.body).toBe(200);
  const workspaceId = created.json().result.id;
  expect((await admin.get('workspace.overview')).body).toContain(workspaceId);
  const attachment = { workspaceId, filename: '附件.txt', kind: 'text' };
  const upload = await phone.resource('sessions.attachment', attachment, Buffer.from('手机附件'));
  expect(upload.statusCode, upload.body).toBe(200);
  expect(upload.json()).toMatchObject({ filename: attachment.filename, uploadedAttachmentId: expect.any(String) });
  expect(await readdir(directory)).toEqual([]);
  const file = { workspaceId, path: '双端测试.txt' };
  const written = await phone.resource('workspace.file', file, Buffer.from('手机保存'));
  expect(written.statusCode, written.body).toBe(200);
  expect((await admin.resource('workspace.file', file)).body).toBe('手机保存');
  await admin.resource('workspace.text', file, Buffer.from('电脑修改'));
  expect((await phone.resource('workspace.file', file)).body).toBe('电脑修改');
  await admin.manage({ action: 'revoke', id: request.id });
  expect((await phone.resource('workspace.file', file)).statusCode).toBe(401);
  expect((await phone.resource('sessions.attachment', attachment, Buffer.from('撤销后'))).statusCode).toBe(401);
});

test('revocation terminates a previously authenticated event stream without waiting for another request', async () => {
  const start = await fixture();
  const { primary, admin } = await start();
  const request = await claim(admin, primary);
  await admin.manage({ action: 'approve', id: request.id });
  const cookie = cookieOf(await pair(primary, request.poll));
  const boot = (await primary.app.inject({ method: 'GET', url: '/api/bootstrap', headers: { cookie } })).json<Bootstrap>();
  const frames: Buffer[] = [];
  const socket = new Duplex({
    read() { /* No client frames are required for an idle stream. */ },
    write(data, _encoding, done) { frames.push(Buffer.from(data)); done(); },
  });
  const headers = {
    host: new URL(primary.origin).host, cookie, origin: primary.origin, upgrade: 'websocket',
    connection: 'Upgrade', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  };
  const query = new URLSearchParams({ streamId: boot.hostEpoch, graph: boot.pluginGraphHash, cursor: '0' });
  try {
    primary.app.server.emit('upgrade', { method: 'GET', url: '/api/events?' + query, headers, socket }, socket, Buffer.alloc(0));
    const received = () => Buffer.concat(frames).toString();
    await expect.poll(received).toContain('"kind":"ready"');
    const revoked = await admin.manage({ action: 'revoke', id: request.id });
    expect(revoked.statusCode).toBe(200);
    await expect.poll(received).toContain('"kind":"access","state":"unauthenticated"');
    await expect.poll(() => socket.destroyed).toBe(true);
  } finally { socket.destroy(); }
});

test('a stale window cannot cancel a replacement invitation and a grant expires after thirty days', async () => {
  const start = await fixture();
  const { primary, admin } = await start();
  const old = (await admin.manage({ action: 'invite', origin: primary.origin })).json();
  const fresh = await claim(admin, primary);
  expect(fresh.invitationId).not.toEqual(old.id);
  await admin.manage({ action: 'cancel', id: old.id });
  const pending = (await admin.get('auth.devices')).json();
  expect(pending.invitation.id).toBe(fresh.invitationId);
  expect(pending.pending.id).toBe(fresh.id);
  expect((await admin.manage({ action: 'approve', id: fresh.id })).statusCode).toBe(200);
  const grant = await pair(primary, fresh.poll);
  const phone = await connect(primary, cookieOf(grant));
  const [device] = (await admin.get('auth.devices')).json().devices;
  expect(device.expiresAt - device.issuedAt).toBeGreaterThanOrEqual(30 * 24 * 60 * 60 * 1000);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(device.expiresAt - 1);
  expect((await phone.get('auth.status')).json().state).toBe('authenticated');
  clock.mockReturnValue(device.expiresAt);
  expect((await phone.get('auth.status')).json().state).toBe('unauthenticated');
});
