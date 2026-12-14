import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pairHttps } from './fixtures/tls-pair.js';
import { afterAll, expect, test, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { deploymentSession, verifyDeployment } from '../apps/desktop/src/deployment-tls.js';
import { createEventStreamClient } from '../apps/desktop/src/event-stream.js';
import { hostSessionCookieNames, revokeHostSession } from '../apps/desktop/src/host-session.js';
import { createHostStore } from '../apps/desktop/src/hosts.js';

const dir = mkdtempSync(join(tmpdir(), 'aork-deployment-tls-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function identity() {
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=Aork', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth',
    '-keyout', key, '-out', cert,
  ], { stdio: 'ignore' });
  return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
}
const original = identity();
const replacement = identity();

test('only explicit system SSH overrides are saved for a pinned deployment', () => {
  const file = join(dir, 'system-hosts.json');
  const store = createHostStore(file);
  const entry = { origin: 'https://127.0.0.1:8888', kind: 'remote' as const, label: 'work', certificate: original.cert };
  const settings = { host: 'dev_box', user: '', sshPort: 0 };
  const extra = { ...settings, password: 'never-copy', identityFile: '/never-copy', proxycommand: 'never-copy' };
  store.write({ hosts: [{ ...entry, systemSsh: extra }] });
  expect(readFileSync(file, 'utf8')).not.toContain('never-copy');
  expect(store.read().hosts).toEqual([{ ...entry, systemSsh: settings }]);
  const overrides = { ...settings, user: 'deploy', sshPort: 2202 };
  store.write({ hosts: [{ ...entry, systemSsh: overrides }] });
  expect(store.read().hosts).toEqual([{ ...entry, systemSsh: overrides }]);
  store.write({ hosts: [{ ...entry, systemSsh: { ...settings, host: '-v' } }] });
  expect(store.read().hosts).toEqual([entry]);
});

test('the Host store remembers the public leaf, refusing malformed or mismatched pins', () => {
  const entry = { origin: 'https://127.0.0.1:8888', kind: 'remote' as const, label: 'work', certificate: original.cert };
  const store = createHostStore(join(dir, 'hosts.json'));
  store.write({ hosts: [
    entry, { ...entry, certificate: 'broken' }, { ...entry, certificate: '' },
    { ...entry, origin: 'https://127.0.0.2:8888' }, { ...entry, origin: 'http://127.0.0.1:8888' },
  ] });
  expect(store.read().hosts).toEqual([entry]);
});

test('the default partition stays untouched and one deployed Host can never trust another port or leaf', () => {
  type Verify = (request: { hostname: string; certificate: { data: string } }, done: (status: number) => void) => void;
  type Guard = (request: { url: string }, done: (result: { cancel: boolean }) => void) => void;
  let verify!: Verify;
  let guard!: Guard;
  const partitions: string[] = [];
  const sessions = {
    defaultSession: {},
    fromPartition(name: string) {
      partitions.push(name);
      return {
        webRequest: { onBeforeRequest(fn: Guard) { guard = fn; } },
        setCertificateVerifyProc(fn: Verify) { verify = fn; },
      };
    },
  } as unknown as Parameters<typeof deploymentSession>[0];
  const origin = 'https://127.0.0.1:8888';
  const base = { origin, certificate: original.cert };
  expect(deploymentSession(sessions, { origin })).toBe(sessions.defaultSession);
  expect(verify).toBeUndefined();
  deploymentSession(sessions, base);
  const check = (hostname: string, data: string) => {
    let code;
    verify({ hostname, certificate: { data } }, result => { code = result; });
    return code;
  };
  expect(check('127.0.0.1', original.cert)).toBe(0);
  expect(check('127.0.0.1', replacement.cert)).toBe(-2);
  expect(check('127.0.0.1', '')).toBe(-2);
  expect(check('example.org', original.cert)).toBe(-3);
  const blocked = (url: string) => {
    let cancel;
    guard({ url }, result => { cancel = result.cancel; });
    return cancel;
  };
  expect(blocked(origin + '/api/bootstrap')).toBe(false);
  expect(blocked('wss://127.0.0.1:8888/api/events')).toBe(false);
  expect(blocked('https://127.0.0.1:8889')).toBe(true);
  expect(blocked('wss://127.0.0.1:8889/api/events')).toBe(true);
  expect(blocked('http://127.0.0.1:8888')).toBe(true);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 24 * 60 * 60 * 1000);
  try {
    expect(check('127.0.0.1', original.cert)).toBe(-2);
    expect(blocked(origin + '/api/bootstrap')).toBe(true);
  } finally { clock.mockRestore(); }
  deploymentSession(sessions, { ...base, certificate: replacement.cert });
  deploymentSession(sessions, { ...base, origin: 'https://127.0.0.1:8889' });
  expect(new Set(partitions).size).toBe(3);
  deploymentSession(sessions, base);
  expect(partitions.at(-1)).toBe(partitions[0]);
});

test('a pinned bootstrap, event subscription and logout share exact leaf verification', async () => {
  const seen: Array<{ path: string; cookie?: string | undefined }> = [];
  const server = createServer(original, (req, res) => {
    seen.push({ path: req.url!, cookie: req.headers.cookie });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/bootstrap') {
      res.end(JSON.stringify({
        pluginGraphHash: 'graph',
        access: { state: req.headers.cookie?.endsWith('=session') ? 'authenticated' : 'unauthenticated', csrfToken: 'csrf' },
      }));
    } else res.end(JSON.stringify({ streamId: 'epoch', cursor: '1' }));
  });
  const sockets = new WebSocketServer({ server, path: '/api/events' });
  sockets.on('connection', (ws, req) => {
    seen.push({ path: '/api/events', cookie: req.headers.cookie });
    ws.send(JSON.stringify({ kind: 'ready', streamId: 'epoch', cursor: '1' }));
  });
  const restore = pairHttps(server);
  const origin = 'https://127.0.0.1:8888';
  const name = hostSessionCookieNames(origin)[1];
  const cookie = name + '=session';
  const client = createEventStreamClient({
    origin, cookie, certificate: original.cert, log: { file: '', write() {} },
    snapshot: 'sessions.overview', onEvent() {},
  });
  try {
    await expect(verifyDeployment(origin, replacement.cert, 'session')).rejects.toThrow('HTTPS');
    await expect(verifyDeployment(origin, original.cert, 'session', AbortSignal.abort())).rejects.toThrow('取消');
    expect(seen).toHaveLength(0);
    await expect(verifyDeployment(origin, original.cert, 'wrong')).rejects.toThrow();
    seen.length = 0;
    await verifyDeployment(origin, original.cert, 'session');
    client.start();
    await expect.poll(() => client.subscribed).toBe(true);
    client.stop();
    await revokeHostSession({
      origin, certificate: original.cert, session: { name, value: 'session' },
      jar: { get: async () => [], remove: async () => {} },
    });
    expect(seen.map(item => item.path)).toEqual([
      '/api/bootstrap', '/api/bootstrap', '/api/snapshots/sessions.overview',
      '/api/events', '/api/bootstrap', '/api/commands/auth.logout',
    ]);
    expect(seen.every(item => item.cookie === cookie)).toBe(true);
  } finally {
    client.stop();
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
    restore();
    server.close();
    server.closeAllConnections();
  }
});
