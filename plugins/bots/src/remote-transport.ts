import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { Agent, request, type RequestOptions } from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity, TLSSocket } from 'node:tls';
import { AorkError } from '@aork/sdk';
import { z } from 'zod';

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('base64url');
const uuid = z.uuid();
const access = z.object({
  access: z.object({ state: z.literal('authenticated'), csrfToken: z.string().regex(/^[a-f0-9]{64}$/) }),
  pluginGraphHash: z.string().regex(/^[a-f0-9]{64}$/),
});
const claimed = z.strictObject({
  id: uuid, secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/), code: z.string().regex(/^\d{6}$/), expiresAt: z.int().positive(),
});
const polled = z.strictObject({ state: z.enum(['pending', 'authorized']) });
const bot = z.object({
  id: uuid, name: z.string().min(1).max(60).regex(/^[^\p{Cc}\p{Cf}]+$/u), paused: z.boolean(),
  avatar: z.string().max(32),
});
const list = z.object({ bots: z.array(bot).max(512) });
const receipt = z.object({ result: z.object({ jobId: uuid }) });
const snapshot = z.object({ snapshot: z.object({
  status: z.enum(['running', 'completed', 'failed']), reply: z.string().max(8000).optional(), error: z.string().max(500).optional(),
}) });
const loggedOut = z.object({ signedOut: z.literal(true) });
const unavailable = () => new AorkError('BOT_PEER_UNAVAILABLE', '远程工作台无法连接，请检查地址、网络和证书。', 502);
const expired = () => new AorkError('BOT_PEER_EXPIRED', '邀请已失效、已被使用或配对被拒绝，请重新配对。', 410);
const revoked = () => new AorkError('BOT_PEER_REVOKED', '远程配对已失效，请重新配对。', 403);
const invalid = () => new AorkError('BOT_PEER_RESPONSE', '远程工作台响应无效，请检查对端版本。', 502);

export interface PeerConnection {
  readonly origin: string;
  list(): Promise<Array<z.infer<typeof bot>>>;
  ask(botId: string, text: string, requestId: string): Promise<{ jobId: string }>;
  read(jobId: string): Promise<{ status: 'running' | 'failed' | 'completed'; reply?: string; error?: string }>;
  close(): Promise<void>;
}

function decode<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) throw invalid();
  return result.data;
}

function invitation(link: string) {
  const match = link.length <= 640 && /^https:\/\/([^/?#@%\\\s]+)\/?#pair=([A-Za-z0-9_-]{43})(?:&pin=([A-Za-z0-9_-]{43}))?$/.exec(link);
  const target = match && URL.parse('https://' + match[1]);
  if (!match || !target || target.host !== match[1] || target.port === '0')
    throw new AorkError('BOT_PEER_LINK', '请粘贴远程工作台生成的 HTTPS 配对邀请。');
  return { origin: target.origin, invite: match[2]!, pin: match[3] };
}

/** A LAN invitation supplies the digest only. Obtain the matching leaf on a
 * dedicated, TLS-only socket with no URL path, headers or application writes.
 * Every HTTP connection then requires TLS chain validation AND the same leaf. */
async function pinnedLeaf(origin: string, pin: string, signal: AbortSignal) {
  const url = new URL(origin);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  try {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    const leaf = await new Promise<X509Certificate>((resolve, reject) => {
      const probe = new Agent({ maxCachedSessions: 0 }).createConnection({
        host, port: Number(url.port || 443), servername: isIP(host) ? '' : host,
        minVersion: 'TLSv1.2', rejectUnauthorized: false, signal: timeout,
      });
      if (!(probe instanceof TLSSocket)) { probe?.destroy(); reject(); return; }
      probe.once('error', reject);
      const abort = () => { probe.destroy(); reject(); };
      timeout.addEventListener('abort', abort, { once: true });
      probe.once('close', () => { timeout.removeEventListener('abort', abort); reject(); });
      probe.once('secureConnect', () => {
        try {
          const cert = probe.getPeerCertificate();
          if (!cert.raw || digest(cert.raw) !== pin || checkServerIdentity(host, cert)) return reject();
          const leaf = new X509Certificate(cert.raw);
          if (leaf.validFromDate.getTime() > Date.now() || leaf.validToDate.getTime() <= Date.now()) return reject();
          resolve(leaf);
        } catch { reject(); }
        finally { probe.destroy(); }
      });
    });
    return leaf;
  } catch {
    throw new AorkError('BOT_PEER_CERTIFICATE', '无法核对远程工作台证书，请在对端重新生成邀请。', 502);
  }
}

type Endpoint = '/api/pairing' | '/api/bootstrap' | '/api/queries/bots.peerList'
  | '/api/commands/bots.peerAsk' | '/api/commands/auth.logout' | `/api/snapshots/bots.peerResult?jobId=${string}`;
interface Authorization { cookie: string; graph?: string; csrf?: string }

function transport(origin: string, leaf?: X509Certificate) {
  const tls: RequestOptions = {
    agent: false, rejectUnauthorized: true, minVersion: 'TLSv1.2', maxHeaderSize: 16_384,
    ...(leaf && {
      ca: leaf.toString(), allowPartialTrustChain: true,
      checkServerIdentity: (host, peer) => leaf.raw.equals(peer.raw) ? checkServerIdentity(host, peer) : unavailable(),
    }),
  };
  return async (path: Endpoint, signal: AbortSignal, payload?: object, auth?: Authorization) => {
    if (signal.aborted) throw unavailable();
    const bound = path === '/api/bootstrap' || path === '/api/queries/bots.peerList' ? 2 * 1024 * 1024 : 64 * 1024;
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const headers: Record<string, string> = { Origin: origin, Accept: 'application/json' };
    if (payload) headers['Content-Type'] = 'application/json';
    if (auth) headers.Cookie = auth.cookie;
    if (auth?.graph) headers['X-Aork-Graph'] = auth.graph;
    if (payload && auth?.csrf) headers['X-Aork-CSRF'] = auth.csrf;
    return new Promise<{ data: unknown; cookies: string[] }>((resolve, reject) => {
      try {
        const req = request(origin, { ...tls, signal: timeout, path, headers, method: payload ? 'POST' : 'GET' }, async res => {
          const status = res.statusCode ?? 0;
          if (status !== 200 || !/^application\/json(?:;|$)/i.test(res.headers['content-type'] ?? '')) {
            res.destroy();
            if (path === '/api/pairing' && (status === 409 || status === 410)) return reject(expired());
            if (status === 401) return reject(revoked());
            if (status === 404) return reject(new AorkError('BOT_PEER_VERSION', '远程工作台未启用 Bots 或版本不支持群聊。', 502));
            return reject(invalid());
          }
          try {
            const chunks: Buffer[] = [];
            let size = 0;
            for await (const chunk of res) {
              size += chunk.length;
              if (size > bound) throw invalid();
              chunks.push(chunk);
            }
            resolve({ data: JSON.parse(Buffer.concat(chunks).toString('utf8')), cookies: res.headers['set-cookie'] ?? [] });
          } catch { res.destroy(); reject(invalid()); }
        });
        req.once('error', () => reject(unavailable()));
        req.end(payload ? JSON.stringify(payload) : undefined);
      } catch { reject(unavailable()); }
    });
  };
}
type Transport = ReturnType<typeof transport>;

function sessionCookie(origin: string, cookies: string[]) {
  const prefix = '__Host-aork_session-' + digest(origin) + '=';
  const matches = cookies.filter(cookie => cookie.startsWith(prefix));
  if (matches.length !== 1) throw invalid();
  const [cookie, ...attributes] = matches[0]!.split(';').map(part => part.trim());
  const fields = attributes.map(attr => attr.toLowerCase());
  if (!cookie || !/^[A-Za-z0-9_.-]{1,2048}$/.test(cookie.slice(prefix.length))
    || !fields.includes('httponly') || !fields.includes('secure') || !fields.includes('path=/')
    || fields.some(attr => attr.startsWith('domain='))) throw invalid();
  return cookie;
}

async function connection(origin: string, call: Transport, cookie: string, signal: AbortSignal): Promise<PeerConnection> {
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  async function bootstrap(signal: AbortSignal) {
    const { data } = await call('/api/bootstrap', signal, undefined, { cookie });
    if (z.object({ access: z.object({ state: z.literal('unauthenticated') }) }).safeParse(data).success) throw revoked();
    const parsed = decode(access, data);
    return { graph: parsed.pluginGraphHash, csrf: parsed.access.csrfToken };
  }
  const login = await bootstrap(active);
  const auth = () => ({ cookie, ...login });
  function envelope(graph: string, requestId: string, payload: object) {
    return { apiVersion: 1, commandVersion: 1, commandId: requestId, pluginGraphHash: graph, payload };
  }
  return {
    origin,
    async list() {
      const { data } = await call('/api/queries/bots.peerList', active, undefined, auth());
      return decode(list, data).bots;
    },
    async ask(botId, text, requestId) {
      if (!uuid.safeParse(botId).success || !text.trim() || text.length > 4000 || !/^[a-zA-Z0-9_.:-]{8,128}$/.test(requestId))
        throw new AorkError('BOT_PEER_INPUT', '请检查远程成员、任务内容和请求标识。');
      const body = envelope(login.graph, requestId, { botId, text });
      const { data } = await call('/api/commands/bots.peerAsk', active, body, auth());
      return decode(receipt, data).result;
    },
    async read(jobId) {
      if (!uuid.safeParse(jobId).success) throw new AorkError('BOT_PEER_JOB', '远程任务标识无效。');
      const { data } = await call(`/api/snapshots/bots.peerResult?jobId=${jobId}`, active, undefined, auth());
      const { status, reply, error } = decode(snapshot, data).snapshot;
      return { status, ...(reply !== undefined && { reply }), ...(error !== undefined && { error }) };
    },
    async close() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      const timeout = AbortSignal.timeout(5000);
      try {
        const latest = await bootstrap(timeout);
        const { data } = await call('/api/commands/auth.logout', timeout, envelope(latest.graph, randomUUID(), {}), { cookie, ...latest });
        decode(loggedOut, data);
      } catch (error) {
        if (!(error instanceof AorkError && error.code === 'BOT_PEER_REVOKED')) throw error;
      } finally { cookie = ''; login.csrf = ''; }
    },
  };
}

/** Only the confirmation code leaves this closure. Invitation, poll secret, and
 * the paired device's full session stay in memory and out of durable receipts. */
export async function claimPeer(link: string, signal: AbortSignal) {
  const { origin, invite, pin } = invitation(link);
  if (signal.aborted) throw unavailable();
  const call = transport(origin, pin ? await pinnedLeaf(origin, pin, signal) : undefined);
  const { data } = await call('/api/pairing', signal, { action: 'claim', invite, name: 'Aork · Bots 群聊' });
  const claim = decode(claimed, data);
  const expiresAt = Math.min(claim.expiresAt, Date.now() + 300_000);
  let polling = false;
  async function poll(): Promise<PeerConnection | undefined> {
    // Two confirmation clicks must never hand out the same live session twice.
    if (polling) return;
    if (!claim.secret || Date.now() >= expiresAt) throw expired();
    polling = true;
    try {
      const result = await call('/api/pairing', signal, { action: 'poll', secret: claim.secret, id: claim.id });
      if (decode(polled, result.data).state === 'pending') return;
      claim.secret = '';
      return await connection(origin, call, sessionCookie(origin, result.cookies), signal);
    } finally { polling = false; }
  }
  return { origin, code: claim.code, expiresAt, poll };
}
