import { execFile } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { AorkError } from '@aork/sdk';
import type { MobileListener, ScopedState } from '@aork/sdk/server';
import { createHttpTransport } from '@aork/transport-http';

const run = promisify(execFile);
const savedSchema = z.object({
  address: z.ipv4(), port: z.number().int().min(1).max(65535),
  key: z.string(), cert: z.string(), enabled: z.boolean(),
}).strict();

function addresses() {
  const values = Object.values(networkInterfaces()).flat().flatMap(item =>
    item && !item.internal && item.family === 'IPv4' ? [item.address] : []);
  // Only bind to the selected private interface. Include shared VPN address space.
  return [...new Set(values.filter(ip =>
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip)))];
}

/** No system CA is installed. The APK gets the leaf digest in the invitation. */
async function createCertificate(address: string) {
  const dir = await mkdtemp(join(tmpdir(), 'aork-mobile-'));
  try {
    const key = join(dir, 'key.pem');
    const cert = join(dir, 'cert.pem');
    await run('/usr/bin/openssl', [
      'req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256',
      '-days', '365', '-subj', '/CN=Aork Mobile', '-addext', 'subjectAltName=IP:' + address,
      '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth',
      '-keyout', key, '-out', cert,
    ], { timeout: 15_000, env: { PATH: '/usr/bin:/bin' } });
    return { key: await readFile(key, 'utf8'), cert: await readFile(cert, 'utf8') };
  } catch {
    throw new AorkError('MOBILE_CERTIFICATE_FAILED', '无法生成局域网证书，请检查主机上的 /usr/bin/openssl。', 503);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

type SharedTransport = Omit<Parameters<typeof createHttpTransport>[0],
  'mobileListener' | 'mobileTls' | 'origin' | 'insecureLoopback'>;

export function createMobileListener(state: ScopedState, shared: SharedTransport) {
  const parsed = savedSchema.safeParse(state.get('listener'));
  let saved = parsed.success ? parsed.data : undefined;
  let running: { app: ReturnType<typeof createHttpTransport>; origin: string; pin: string } | undefined;
  let changing: Promise<void> | undefined;
  let closed = false;

  async function change(address: string | null) {
    if (address === null) {
      if (saved) {
        saved = { ...saved, enabled: false };
        state.set('listener', saved);
      }
      const previous = running;
      running = undefined;
      await previous?.app.close();
      return;
    }
    if (!addresses().includes(address)) throw new AorkError('MOBILE_ADDRESS_INVALID', '请选择主机当前可用的局域网地址。');
    if (running && saved?.address === address) return;
    const cached = saved?.address === address ? saved : undefined;
    const tls = cached && Date.parse(new X509Certificate(cached.cert).validTo) > Date.now()
      ? { key: cached.key, cert: cached.cert } : await createCertificate(address);
    const pin = createHash('sha256').update(new X509Certificate(tls.cert).raw).digest('base64url');
    let origin = '';
    const app = createHttpTransport({ ...shared, insecureLoopback: false, mobileTls: tls, origin: () => origin });
    try {
      await app.listen({ host: address, port: cached?.port ?? 0 });
      const binding = app.server.address();
      if (!binding || typeof binding === 'string') throw new Error('Missing mobile listener address');
      origin = 'https://' + address + ':' + binding.port;
      const next = { ...tls, address, port: binding.port, enabled: true };
      state.set('listener', next);
      saved = next;
    } catch {
      await app.close().catch(() => undefined);
      throw new AorkError('MOBILE_LISTEN_FAILED', '无法开启手机接入，请检查主机网络和端口。', 503);
    }
    const previous = running;
    running = { app, origin, pin };
    await previous?.app.close();
  }

  const listener: MobileListener = {
    addresses,
    current: () => running ? { origin: running.origin, pin: running.pin } : null,
    async listen(address) {
      if (closed || changing) throw new AorkError('MOBILE_LISTENER_BUSY', '正在切换手机接入，请稍后重试。', 409);
      changing = change(address);
      try { await changing; } finally { changing = undefined; }
    },
  };
  return {
    listener,
    async restore() {
      if (!saved?.enabled) return;
      // A missing Wi-Fi interface must never prevent the primary Host from starting.
      try { await listener.listen(saved.address); }
      catch { console.warn('未能恢复手机接入，请在工作台中重新选择局域网地址。'); }
    },
    async close() {
      closed = true;
      await changing?.catch(() => undefined);
      await running?.app.close();
      running = undefined;
    },
  };
}
