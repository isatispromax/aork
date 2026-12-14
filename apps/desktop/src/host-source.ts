import { createHash, X509Certificate } from 'node:crypto';
import { Agent, request } from 'node:https';
import { isIPv4 } from 'node:net';
import { Readable } from 'node:stream';

export interface HostAddress {
  origin: string;
  /** Exact public TLS leaf received over the verified SSH channel. */
  certificate?: string | undefined;
}

export interface HostSource extends HostAddress {
  /** The session cookie the Host issued to the shell. */
  cookie: string;
}

/** The name binds the cookie to its full origin, including its port. */
export function hostSessionCookieNames(origin: string): [string, string] {
  const digest = createHash('sha256').update(origin).digest('base64url');
  return [`aork_dev_session-${digest}`, `__Host-aork_session-${digest}`];
}

/** Reading a damaged pin must never turn a deployed Host into an ordinary HTTPS Host. */
export function deploymentCertificate(origin: string, pem: string): X509Certificate {
  const url = new URL(origin);
  const leaf = new X509Certificate(pem);
  if (url.protocol !== 'https:' || origin !== url.origin || !isIPv4(url.hostname) ||
      !leaf.checkIP(url.hostname) || leaf.toString().trim() !== pem.trim()) {
    throw new Error('工作台证书与接入地址不匹配。');
  }
  return leaf;
}

/** One connection, one trust anchor. Keep the platform chain and expiry checks and
 * additionally require the precise leaf, even if it could sign other certificates. */
export function deploymentAgent(host: HostAddress): Agent | undefined {
  if (host.certificate === undefined) return undefined;
  const leaf = deploymentCertificate(host.origin, host.certificate);
  const { hostname } = new URL(host.origin);
  return new Agent({
    ca: leaf.toString(), rejectUnauthorized: true, maxCachedSessions: 0,
    checkServerIdentity: (address, peer) => address === hostname && leaf.raw.equals(peer.raw)
      ? undefined : new Error('工作台证书已更改，请通过 SSH 重新核对。'),
  });
}

/** The shell's own HTTP reads and sign-out. Node fetch has no per-request CA option.
 * A pinned request never follows a redirect or uses another connection's TLS state. */
export async function fetchHost(host: HostAddress, path: string, options: {
  signal: AbortSignal; method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string;
}): Promise<Response> {
  const url = new URL(path, host.origin);
  if (url.origin !== host.origin) throw new Error('工作台请求地址不匹配。');
  const agent = deploymentAgent(host);
  if (!agent) return fetch(url, options);
  const { body, ...init } = options;
  return new Promise((resolve, reject) => {
    const req = request(url, { ...init, agent }, response => {
      const status = response.statusCode ?? 500;
      if (status < 200 || status > 599) {
        response.destroy();
        reject(new Error('工作台响应无效。'));
      } else if (status === 204 || status === 205 || status === 304) {
        response.resume();
        resolve(new Response(null, { status }));
      } else {
        resolve(new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, { status }));
      }
    });
    req.once('error', reject);
    req.end(body);
  });
}
