import { execFileSync } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import type { Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { startHost } from '../apps/server/src/host.js';
import { verifyDeployment } from '../apps/desktop/src/deployment-tls.js';
import { hostSessionCookieNames } from '../apps/desktop/src/host-source.js';
import * as http from '../packages/transport-http/src/index.js';
import { pairHttps } from './fixtures/tls-pair.js';

const ip = '192.168.42.5';
const origin = 'https://' + ip + ':6688';
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

function identity(directory: string, name: string) {
  const key = join(directory, name + '.key');
  const cert = join(directory, name + '.pem');
  execFileSync('openssl', [
    'req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=Aork Host', '-addext', 'subjectAltName=IP:' + ip,
    '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth',
    '-keyout', key, '-out', cert,
  ], { stdio: 'ignore' });
  return { key, cert };
}

async function fixture(updating = false) {
  const { grant }: {
    grant(origin: string, cert: string, log: string, kind: string): Promise<[string, string]>;
  } = await import(join(process.cwd(), 'deploy/ssh/grant.mjs'));
  const directory = await mkdtemp(join(tmpdir(), 'aork-ssh-grant-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const dataDir = join(directory, 'data');
  const tls = identity(directory, 'host');
  const leaf = new X509Certificate(await readFile(tls.cert));
  const pin = createHash('sha256').update(leaf.raw).digest('base64url');
  const log = join(directory, 'startup.log');
  const approvals: string[] = [];
  const create = http.createHttpTransport;
  let app!: ReturnType<typeof create>;
  vi.spyOn(http, 'createHttpTransport').mockImplementation(options => {
    app = create(options);
    vi.spyOn(app, 'listen').mockImplementation((async () => {
      await app.ready();
      const server = app.server as unknown as Server;
      // In-memory sockets have no remote address. Supply the IP the real
      // socket exposes to the Host's per-client launch token rate limiter.
      server.prependListener('secureConnection', socket => {
        Object.defineProperty(socket, 'remoteAddress', { value: ip });
      });
      server.on('request', request => {
        if (request.url === '/api/queries/auth.devices' && request.headers.cookie)
          approvals.push(request.headers.cookie.split('=')[1]!);
      });
      pairHttps(server);
      return origin;
    }) as typeof app.listen);
    return app;
  });
  const pendingUpdate = join(directory, '.update-pending');
  if (updating) await writeFile(pendingUpdate, '');
  const host = await startHost({ dataDir, host: ip, port: 6688, publicOrigin: origin, tls, pendingUpdate });
  cleanup.push(() => host.close());
  await writeFile(log, JSON.stringify({ event: 'host.listening', url: host.url, accessUrl: host.accessUrl }) + '\n');

  async function client(token: string) {
    const headers = { host: new URL(origin).host, origin, cookie: hostSessionCookieNames(origin)[1] + '=' + token };
    const boot = (await app.inject({ method: 'GET', url: '/api/bootstrap', headers })).json();
    return {
      access: boot.access,
      devices: async () => (await app.inject({ method: 'GET', url: '/api/queries/auth.devices', headers })).json(),
      manage: (payload: object) => app.inject({
        method: 'POST', url: '/api/commands/auth.mobile', headers: { ...headers, 'x-aork-csrf': boot.access.csrfToken },
        payload: { apiVersion: 1, commandVersion: 1, commandId: randomUUID(), pluginGraphHash: boot.pluginGraphHash, payload },
      }),
    };
  }
  return { grant, directory, dataDir, tls, leaf, pin, log, host, client, approvals, app, pendingUpdate };
}

test('SSH provisions distinct desktop and revocable mobile sessions on the pinned HTTPS Host', async () => {
  const { grant, tls, leaf, pin, log, client, approvals } = await fixture();
  const [certificate, desktop] = await grant(origin, tls.cert, log, 'desktop');
  expect(certificate).toBe(leaf.raw.toString('base64url'));
  await verifyDeployment(origin, leaf.toString(), desktop);
  const [mobilePin, mobile] = await grant(origin, tls.cert, log, 'mobile');
  expect(approvals).toHaveLength(1);
  expect((await client(approvals[0]!)).access.state).toBe('unauthenticated');
  expect(mobilePin).toBe(pin);
  expect(mobile).not.toBe(desktop);
  await verifyDeployment(origin, leaf.toString(), mobile);
  const admin = await client(desktop);
  const phone = await client(mobile);
  expect(phone.access.identity).toBe(admin.access.identity);
  expect(await phone.devices()).toEqual({ canManage: false });
  const { devices } = await admin.devices();
  expect(devices).toHaveLength(1);
  expect((await admin.manage({ action: 'revoke', id: devices[0].id })).statusCode).toBe(200);
  expect((await client(mobile)).access.state).toBe('unauthenticated');
  expect((await client(desktop)).access.state).toBe('authenticated');
});

test('SSH enrollment leaves an existing desktop invitation usable with its exact certificate pin', async () => {
  const { grant, tls, log, pin, client, approvals, app } = await fixture();
  const [, desktop] = await grant(origin, tls.cert, log, 'desktop');
  const admin = await client(desktop);
  const invite = (await admin.manage({ action: 'invite', origin })).json();
  await expect(grant(origin, tls.cert, log, 'probe')).resolves.toEqual([pin]);
  expect((await admin.devices()).invitation.id).toBe(invite.id);
  const fragment = new URLSearchParams(new URL(invite.url).hash.slice(1));
  expect(fragment.get('pin')).toBe(pin);
  expect((await admin.manage({ action: 'invite', origin, preserveExisting: true })).statusCode).toBe(409);
  await expect(grant(origin, tls.cert, log, 'mobile')).rejects.toThrow();
  expect(approvals).toHaveLength(1);
  expect((await client(approvals[0]!)).access.state).toBe('unauthenticated');
  expect((await admin.devices()).invitation.id).toBe(invite.id);
  const claimed = await app.inject({
    method: 'POST', url: '/api/pairing', headers: { origin, host: new URL(origin).host },
    payload: { action: 'claim', invite: fragment.get('pair'), name: 'Existing phone' },
  });
  expect(claimed.statusCode).toBe(200);
});

test('SSH grants reject another address, a different leaf for the same IP, and foreign launch links', async () => {
  const { grant, directory, tls, log } = await fixture();
  const other = identity(directory, 'other');
  await expect(grant('https://192.168.42.6:6688', tls.cert, log, 'desktop')).rejects.toThrow();
  await expect(grant(origin, other.cert, log, 'desktop')).rejects.toThrow();
  await writeFile(log, JSON.stringify({ event: 'host.listening', accessUrl: 'https://other.example/?token=x' }));
  await expect(grant(origin, tls.cert, log, 'desktop')).rejects.toThrow();
});

test('an SSH Host restart fails closed if its saved TLS key is missing', async () => {
  const { host, tls, dataDir } = await fixture();
  await host.close();
  await unlink(tls.key);
  await expect(startHost({ dataDir })).rejects.toMatchObject({ code: 'ENOENT' });
  expect(http.createHttpTransport).toHaveBeenCalledTimes(1);
});

test('only the anonymous health probe is admitted until the updater commits', async () => {
  const { grant, tls, pin, log, app, pendingUpdate, leaf } = await fixture(true);
  await expect(grant(origin, tls.cert, log, 'probe')).resolves.toEqual([pin]);
  const headers = { host: new URL(origin).host, origin, cookie: 'old=1' };
  const boot = () => app.inject({ method: 'GET', url: '/api/bootstrap', headers });
  expect((await boot()).statusCode).toBe(503);
  expect((await app.inject({ method: 'POST', url: '/api/pairing', headers })).statusCode).toBe(503);
  await expect(grant(origin, tls.cert, log, 'desktop')).rejects.toThrow();
  await unlink(pendingUpdate);
  expect((await boot()).statusCode).toBe(200);
  const [, desktop] = await grant(origin, tls.cert, log, 'desktop');
  await verifyDeployment(origin, leaf.toString(), desktop);
});

test('the default SSH profile is recognized as idle and paired devices survive a guarded restart', async () => {
  const { grant, tls, log, host, client, dataDir, pendingUpdate, pin } = await fixture();
  const [, desktop] = await grant(origin, tls.cert, log, 'desktop');
  const [, mobile] = await grant(origin, tls.cert, log, 'mobile');
  // Exercise the compatibility check against the actual plugin tables, not
  // just the minimal database in the isolated legacy process tests.
  const busy = execFileSync('python3', ['-B', '-c', `
import sqlite3, sys
sys.path.insert(0, 'deploy/ssh')
import legacy_stop
db = sqlite3.connect(sys.argv[1], timeout=0)
db.execute('PRAGMA trusted_schema = OFF')
db.execute('BEGIN IMMEDIATE')
print(legacy_stop._busy(db))
db.close()
`, join(dataDir, 'aork.sqlite')], { encoding: 'utf8' });
  expect(busy.trim()).toBe('False');
  expect(await host.prepareForUpdate()).toBe(true);
  await host.close();
  await writeFile(pendingUpdate, '');
  const replacement = await startHost({ dataDir, requireHealthyGraph: true, pendingUpdate });
  cleanup.push(() => replacement.close());
  await writeFile(log, JSON.stringify({ event: 'host.listening', url: replacement.url, accessUrl: replacement.accessUrl }) + '\n');
  await expect(grant(origin, tls.cert, log, 'probe')).resolves.toEqual([pin]);
  await unlink(pendingUpdate);
  expect((await client(desktop)).access.state).toBe('authenticated');
  expect((await client(mobile)).access.state).toBe('authenticated');
  expect((await (await client(desktop)).devices()).devices).toHaveLength(1);
});
