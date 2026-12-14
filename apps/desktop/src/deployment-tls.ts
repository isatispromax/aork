import { createHash, X509Certificate } from 'node:crypto';
import type { Session, session } from 'electron';
import { deploymentCertificate, fetchHost, hostSessionCookieNames, type HostAddress } from './host-source.js';

const configured = new WeakSet<Session>();

/** Chromium caches trust decisions and sends host cookies to every port on an IP.
 * Isolate each verified (origin, leaf) and enforce its port before requests, including
 * WSS. Other sites continue to use Chromium's own certificate validation. */
export function deploymentSession(sessions: typeof session, host: HostAddress): Session {
  if (host.certificate === undefined) return sessions.defaultSession;
  const leaf = deploymentCertificate(host.origin, host.certificate);
  const target = new URL(host.origin);
  const key = createHash('sha256').update(host.origin).update(leaf.raw).digest('hex');
  const partition = sessions.fromPartition('persist:aork-ssh-' + key);
  if (!configured.has(partition)) {
    const valid = () => Date.now() >= leaf.validFromDate.getTime() && Date.now() <= leaf.validToDate.getTime();
    partition.webRequest.onBeforeRequest(({ url }, done) => {
      const current = new URL(url);
      const sameAddress = current.hostname === target.hostname;
      const allowed = current.host === target.host && ['https:', 'wss:'].includes(current.protocol);
      done({ cancel: sameAddress && (!allowed || !valid()) });
    });
    partition.setCertificateVerifyProc(({ hostname, certificate }, done) => {
      if (hostname !== target.hostname) return done(-3); // Chromium default
      let trusted = false;
      try { trusted = valid() && new X509Certificate(certificate.data).raw.equals(leaf.raw); }
      catch { /* Missing or malformed leaf. */ }
      done(trusted ? 0 : -2);
    });
    configured.add(partition);
  }
  return partition;
}

/** Probe over the same pinned network path as notifications before persisting a grant. */
export async function verifyDeployment(origin: string, certificate: string, cookie: string, signal?: AbortSignal): Promise<void> {
  if (!/^[A-Za-z0-9_.-]{1,2048}$/.test(cookie)) throw new Error('工作台返回的登录凭据无效。');
  const timeout = AbortSignal.timeout(10_000);
  let result: { access?: { state?: unknown }; pluginGraphHash?: unknown };
  try {
    const response = await fetchHost({ origin, certificate }, '/api/bootstrap', {
      headers: { Cookie: hostSessionCookieNames(origin)[1] + '=' + cookie },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error();
    }
    result = await response.json();
  } catch {
    if (signal?.aborted) throw new Error('已取消连接。');
    throw new Error('已在服务器上部署，但无法验证 HTTPS 连接。请检查工作台地址、端口、证书和防火墙。');
  }
  if (result?.access?.state !== 'authenticated' || typeof result.pluginGraphHash !== 'string')
    throw new Error('工作台未能验证登录状态。');
}
