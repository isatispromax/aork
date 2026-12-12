/**
 * 上游 HTTP 分发器，移植自 cc-switch proxy/http_client.rs:13-260（reqwest 语义）。
 *
 * 出处（/home/isatis/gh/cc-switch）：
 * - 全局上游代理 URL（http/https/socks5/socks5h，http_client.rs:113-114）：配置了
 *   上游代理时所有非本机目标走代理；本机目标强制直连（http_client.rs:185-208
 *   get_for_url / upstream_for_url——reqwest 不自动绕开本机地址）。
 * - 回环判定（http_client.rs:222-246）：localhost、*.localhost、127.0.0.0/8、::1、
 *   IPv4-mapped IPv6。
 * - 活跃监听注册防回打（http_client.rs:36-82）：代理自身监听的 (address, port)
 *   注册在案；上游 URL 指向自己时拒绝转发，防止内部请求回打代理形成环。
 * - 客户端参数（base_builder，http_client.rs:258-270）：连接超时 30s、keep-alive
 *   池每主机 10 个空闲连接；不自动解压（响应解压由 responseProcessor 手动按
 *   content-encoding 处理，这里原样交回字节流）。
 *
 * 本文件是引擎里唯一直接碰 socket 的地方：直连 / HTTP 代理（绝对 URI 或 CONNECT
 * 隧道）/ SOCKS5 隧道全部收敛到 dispatch()；destroy() 关闭 keep-alive 池。
 */
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { connect as netConnect, isIP, type Socket } from 'node:net';
import { Agent as HttpAgent, request as httpRequest, type RequestOptions, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';

/** 直连 keep-alive 池（每主机 10 空闲，同 reqwest base_builder）。明文直连专用；
 * https 与隧道连接按需建连、用毕即关（agent:false），避免跨池悬挂 socket。 */
const directHttpAgent = new HttpAgent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 10 });

/** 连接建立超时（http_client.rs:262 connect_timeout 30s）。 */
const CONNECT_TIMEOUT_MS = 30_000;

export interface UpstreamResponse {
  status: number;
  /** 保序响应头（同名头多行保留为多条）。 */
  headers: Array<readonly [string, string]>;
  httpVersion: string;
  /** 响应体字节流（未解压）。 */
  stream: ReadableStream<Uint8Array>;
}

export type UpstreamErrorKind = 'connect' | 'timeout' | 'proxy' | 'response' | 'self_loop';

export class UpstreamError extends Error {
  constructor(readonly kind: UpstreamErrorKind, message: string) {
    super(message);
    this.name = 'UpstreamError';
  }
}

// ---------------------------------------------------------------------------
// 回环判定与防回打（http_client.rs:222-246 / 36-82）
// ---------------------------------------------------------------------------

/** 地址的主机是不是本机：localhost、*.localhost、127.0.0.0/8、::1。 */
export function isLoopbackUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  return hostIsLoopback(parsed.hostname);
}

export function hostIsLoopback(host: string): boolean {
  const trimmed = host.trim().replace(/\.$/, '').replace(/^\[/, '').replace(/\]$/, '');
  if (trimmed.toLowerCase() === 'localhost' || trimmed.toLowerCase().endsWith('.localhost')) return true;
  if (trimmed.includes(':')) {
    const unmapped = trimmed.toLowerCase().replace(/^::ffff:/, '');
    return unmapped === '::1' || unmapped === '127.0.0.1';
  }
  const parts = trimmed.split('.');
  return parts.length === 4 && parts.every(part => /^\d+$/.test(part) && Number(part) <= 255) && Number(parts[0] ?? 0) === 127;
}

const activeListeners = new Set<string>();

/** 注册引擎自身监听地址（防内部请求回打；http_client.rs:63-73）。返回反注册函数。 */
export function registerActiveProxyListener(address: string, port: number): () => void {
  const key = `${address}:${port}`;
  activeListeners.add(key);
  return () => {
    activeListeners.delete(key);
  };
}

/** 目标是否指向引擎自身监听（http_client.rs 防回打语义）。 */
export function isOwnProxyTarget(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  const port = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port);
  const hostname = parsed.hostname.replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '').toLowerCase();
  for (const key of activeListeners) {
    const separator = key.lastIndexOf(':');
    const listenAddress = key.slice(0, separator).toLowerCase();
    const listenPort = Number(key.slice(separator + 1));
    if (listenPort !== port) continue;
    if (listenAddress === hostname) return true;
    if ((listenAddress === '127.0.0.1' || listenAddress === 'localhost') && hostIsLoopback(hostname)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 上游代理解析（http/https/socks5/socks5h）
// ---------------------------------------------------------------------------

interface ProxyEndpoint {
  readonly host: string;
  readonly port: number;
  readonly username?: string;
  readonly password?: string;
}

export type UpstreamProxy =
  | ({ readonly kind: 'http' | 'https' } & ProxyEndpoint)
  | ({ readonly kind: 'socks5'; readonly resolveRemotely: boolean } & ProxyEndpoint);

export function parseUpstreamProxyUrl(rawUrl: string): UpstreamProxy | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new UpstreamError('proxy', `上游代理地址无效：${rawUrl}`);
  }
  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (scheme === 'http' || scheme === 'https') {
    const proxy: UpstreamProxy = { kind: scheme, host: unbracket(parsed.hostname), port: defaultPort(parsed, scheme === 'https' ? 443 : 80) };
    return withProxyCredentials(proxy, parsed);
  }
  if (scheme === 'socks5' || scheme === 'socks5h' || scheme === 'socks4a') {
    const proxy: UpstreamProxy = { kind: 'socks5', host: unbracket(parsed.hostname), port: defaultPort(parsed, 1080), resolveRemotely: scheme !== 'socks5' };
    return withProxyCredentials(proxy, parsed);
  }
  throw new UpstreamError('proxy', `不支持的上游代理协议：${scheme}（支持 http/https/socks5/socks5h）`);
}

function unbracket(host: string): string {
  return host.replace(/^\[/, '').replace(/\]$/, '');
}

function defaultPort(parsed: URL, fallback: number): number {
  return parsed.port === '' ? fallback : Number(parsed.port);
}

function withProxyCredentials<T extends UpstreamProxy>(proxy: T, parsed: URL): T {
  if (!parsed.username && !parsed.password) return proxy;
  return {
    ...proxy,
    username: decodeURIComponent(parsed.username),
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
  };
}

// ---------------------------------------------------------------------------
// 分发器
// ---------------------------------------------------------------------------

export interface DispatchOptions {
  method: string;
  /** 保序请求头（host 已替换为上游 host，content-length 已按 body 重算）。 */
  headers: ReadonlyArray<readonly [string, string]>;
  body?: Uint8Array | undefined;
  /** 首字节（响应头）超时毫秒；0 = 不限（故障转移关闭）。 */
  firstByteTimeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export class UpstreamDispatcher {
  private proxy: UpstreamProxy | null;
  private destroyed = false;

  constructor(upstreamProxyUrl?: string) {
    this.proxy = upstreamProxyUrl ? parseUpstreamProxyUrl(upstreamProxyUrl) : null;
  }

  /** 热更新上游出站代理（cc-switch apply_proxy 语义）。 */
  applyProxyUrl(upstreamProxyUrl?: string): void {
    this.proxy = upstreamProxyUrl ? parseUpstreamProxyUrl(upstreamProxyUrl) : null;
  }

  /** 本机目标强制直连（upstream_for_url：回环目标不吃全局代理）。 */
  async dispatch(targetUrl: string, options: DispatchOptions): Promise<UpstreamResponse> {
    if (this.destroyed) throw new UpstreamError('connect', '上游分发器已关闭');
    if (isOwnProxyTarget(targetUrl)) {
      throw new UpstreamError('self_loop', '上游地址指向本地代理自身，已拒绝转发以避免形成回环');
    }
    const parsed = new URL(targetUrl);
    const proxy = isLoopbackUrl(targetUrl) ? null : this.proxy;
    const firstByteTimeoutMs = options.firstByteTimeoutMs && options.firstByteTimeoutMs > 0 ? options.firstByteTimeoutMs : 0;

    if (parsed.protocol === 'https:') {
      // https 目标：一律 CONNECT/SOCKS5 隧道后在其上做 TLS。
      let socket: Socket;
      if (proxy === null) socket = await connectWithTimeout(unbracket(parsed.hostname), defaultPort(parsed, 443), options.signal);
      else if (proxy.kind === 'socks5') socket = await socks5Connect(unbracket(parsed.hostname), defaultPort(parsed, 443), proxy, options.signal);
      else socket = await establishConnectTunnel(unbracket(parsed.hostname), defaultPort(parsed, 443), proxy, options.signal);
      try {
        const tlsSocket = await wrapTls(socket, unbracket(parsed.hostname));
        return await this.runRequest(httpsRequest, {
          method: options.method,
          host: unbracket(parsed.hostname),
          port: defaultPort(parsed, 443),
          path: `${parsed.pathname}${parsed.search}`,
          headers: headerRecord(options.headers),
          socket: tlsSocket,
          agent: false,
          // node 运行时支持 options.socket（在既有 socket 上发请求）；@types/node 未收录该键。
        } as RequestOptions, options, firstByteTimeoutMs);
      } catch (error) {
        socket.destroy();
        throw error;
      }
    }

    if (proxy !== null && proxy.kind === 'socks5') {
      // 明文目标经 SOCKS5：隧道直连目标后发 origin-form 请求。
      const targetHost = unbracket(parsed.hostname);
      const targetPort = defaultPort(parsed, 80);
      const tunnel = await socks5Connect(targetHost, targetPort, proxy, options.signal);
      try {
        return await this.runRequest(httpRequest, {
          method: options.method,
          host: targetHost,
          port: targetPort,
          path: `${parsed.pathname}${parsed.search}`,
          headers: headerRecord(options.headers),
          socket: tunnel,
          agent: false,
        } as RequestOptions, options, firstByteTimeoutMs);
      } catch (error) {
        tunnel.destroy();
        throw error;
      }
    }

    if (proxy !== null) {
      // 明文目标经 HTTP 代理：请求行带绝对 URI（RFC 7230 5.3.2）。
      const headers = headerRecord(options.headers);
      headers['host'] = parsed.host;
      if (proxy.username !== undefined) {
        const credentials = Buffer.from(`${proxy.username}:${proxy.password ?? ''}`).toString('base64');
        headers['proxy-authorization'] = `Basic ${credentials}`;
      }
      return this.runRequest(httpRequest, {
        method: options.method,
        host: proxy.host,
        port: proxy.port,
        path: `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}`,
        headers,
        agent: false,
      }, options, firstByteTimeoutMs);
    }

    // 直连明文目标：keep-alive 池。
    return this.runRequest(httpRequest, {
      method: options.method,
      host: unbracket(parsed.hostname),
      port: defaultPort(parsed, 80),
      path: `${parsed.pathname}${parsed.search}`,
      headers: headerRecord(options.headers),
      agent: directHttpAgent,
    }, options, firstByteTimeoutMs);
  }

  /** 关闭 keep-alive 池并断开全部空闲连接（质量红线：干净的 close()）。 */
  destroy(): void {
    this.destroyed = true;
    directHttpAgent.destroy();
  }

  private runRequest(
    factory: typeof httpRequest | typeof httpsRequest,
    requestOptions: RequestOptions,
    options: DispatchOptions,
    firstByteTimeoutMs: number,
  ): Promise<UpstreamResponse> {
    return new Promise<UpstreamResponse>((resolve, reject) => {
      const cleanup: Array<() => void> = [];
      const fail = (error: unknown): void => {
        for (const fn of cleanup.splice(0)) fn();
        if (error instanceof UpstreamError) reject(error);
        else if (isAbort(error)) reject(new UpstreamError('timeout', '请求已取消'));
        else reject(new UpstreamError('connect', error instanceof Error ? error.message : String(error)));
      };
      const onAbort = (): void => {
        request.destroy(new Error('aborted'));
      };
      // 响应头到达后由 incoming 生命周期解除 abort 监听（end/close 覆盖正常读完、
      // 下游 cancel 触发的 destroy 与错误销毁三种终局）。
      const detachAbortOnStreamEnd = (incoming: IncomingMessage): void => {
        const detach = (): void => {
          incoming.removeListener('end', detach);
          incoming.removeListener('close', detach);
          options.signal?.removeEventListener('abort', onAbort);
        };
        incoming.once('end', detach);
        incoming.once('close', detach);
      };
      const request = factory(requestOptions, incoming => {
        // 响应头已到达：首字节超时解除（它只管响应头）。abort 监听保留（见下）：
        // 客户端中途断开必须中止上游请求，而不是让上游连接跑到自然结束
        // （cc-switch 语义：客户端断开即 drop 响应 future 并关闭上游连接）。
        for (const fn of cleanup.splice(0)) fn();
        if (options.signal) detachAbortOnStreamEnd(incoming);
        const rawHeaders = incoming.rawHeaders;
        const headers: Array<readonly [string, string]> = [];
        for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
          const name = rawHeaders[index];
          const value = rawHeaders[index + 1];
          if (name !== undefined && value !== undefined) headers.push([name, value]);
        }
        resolve({
          status: incoming.statusCode ?? 502,
          headers,
          httpVersion: incoming.httpVersion,
          stream: incomingToStream(incoming),
        });
      });
      request.on('error', fail);
      if (options.signal) {
        const signal = options.signal;
        // 响应头到达前由 cleanup（fail 路径）解除；到达后 cleanup 已被消费，
        // 监听继续生效到流终结——两个窗口都不丢取消能力。
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
        cleanup.push(() => signal.removeEventListener('abort', onAbort));
      }
      if (firstByteTimeoutMs > 0) {
        const timer = setTimeout(() => {
          request.destroy(new Error('first-byte-timeout'));
        }, firstByteTimeoutMs);
        cleanup.push(() => clearTimeout(timer));
      }
      if (options.body && options.body.length > 0) {
        request.write(Buffer.from(options.body));
      }
      request.end();
    });
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.message === 'aborted' || error.message === 'first-byte-timeout' || error.message === 'connect-timeout');
}

// ---------------------------------------------------------------------------
// 全局出站代理的统一出口（global-proxy-scope）：拉模型 / 端点测速 / 流检测 /
// 上游测连等插件内出站请求都经这里发出——配置了 upstreamProxyUrl 时非回环目标
// 走代理（http_client.rs get_for_url 的分发语义），回环目标一律直连。
// ---------------------------------------------------------------------------

/** 代理路径的重定向上限，直连沿用 fetch 的 20 次上限。 */
const UPSTREAM_REDIRECT_LIMIT = 5;

/** UpstreamResponse → 标准 Response（204/304 不允许带体）。 */
function toFetchResponse(response: UpstreamResponse): Response {
  const headers = new Headers();
  for (const [name, value] of response.headers) headers.append(name, value);
  const bodyless = response.status === 204 || response.status === 304;
  return new Response(bodyless ? null : response.stream, { status: response.status, headers });
}

async function dispatchOnce(upstreamProxyUrl: string, url: string, init: { method: string; headers: Record<string, string>; signal: AbortSignal | undefined }): Promise<Response> {
  const dispatcher = new UpstreamDispatcher(upstreamProxyUrl);
  try {
    const response = await dispatcher.dispatch(url, {
      method: init.method,
      headers: Object.entries(init.headers).map(([name, value]) => [name, value] as const),
      ...(init.signal !== undefined ? { signal: init.signal } : {}),
    });
    return toFetchResponse(response);
  } finally {
    dispatcher.destroy();
  }
}

/**
 * 插件出站请求的统一入口：未配置代理或目标为回环地址时用 fetch，其余使用 UpstreamDispatcher。
 * 跨源重定向不携带请求头，因为供应商的自定义请求头也可能包含凭据。
 * 错误统一为 fetch 形态的异常，调用方按原有错误路径处理。
 */
export async function fetchViaUpstream(
  upstreamProxyUrl: string | undefined,
  url: string,
  init: { method?: string; headers?: Record<string, string>; redirect?: 'follow' | 'manual'; signal?: AbortSignal } = {},
): Promise<Response> {
  const method = init.method ?? 'GET';
  let headers = Object.fromEntries(new Headers(init.headers));
  const follow = (init.redirect ?? 'follow') === 'follow';
  const proxy = upstreamProxyUrl?.trim();
  const maxRedirects = proxy && !isLoopbackUrl(url) ? UPSTREAM_REDIRECT_LIMIT : 20;
  let target = new URL(url);
  for (let redirects = 0; ; redirects++) {
    if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.username || target.password) {
      throw new TypeError('Invalid upstream URL');
    }
    const response = proxy && !isLoopbackUrl(target.href)
      ? await dispatchOnce(proxy, target.href, { method, headers, signal: init.signal })
      : await fetch(target, { method, headers, redirect: 'manual', ...(init.signal !== undefined ? { signal: init.signal } : {}) });
    const location = follow && redirects < maxRedirects && (response.status === 301 || response.status === 302 || response.status === 303 || response.status === 307 || response.status === 308)
      ? response.headers.get('location')
      : null;
    if (!location) return response;
    void response.body?.cancel().catch(() => undefined);
    const next = new URL(location, target);
    if (next.origin !== target.origin) headers = {};
    target = next;
  }
}

/** 保序头 → node 请求头记录（同名头多值保留为数组）。 */
function headerRecord(headers: ReadonlyArray<readonly [string, string]>): Record<string, string | string[]> {
  const record: Record<string, string | string[]> = {};
  for (const [name, value] of headers) {
    const existing = record[name];
    if (existing === undefined) record[name] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else record[name] = [existing, value];
  }
  return record;
}

function wrapTls(socket: Socket, host: string): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const tls = tlsConnect(
      {
        socket,
        servername: isIP(host) !== 0 ? undefined : host,
      },
      () => resolve(tls),
    );
    tls.once('error', reject);
  });
}

/** IncomingMessage → Web ReadableStream（不解压；pull 时恢复底层流，保持背压）。 */
function incomingToStream(incoming: IncomingMessage): ReadableStream<Uint8Array> {
  let sourceOpen = true;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      incoming.on('data', (chunk: Buffer) => {
        controller.enqueue(new Uint8Array(chunk));
        if (controller.desiredSize !== null && controller.desiredSize <= 0) incoming.pause();
      });
      incoming.on('end', () => {
        sourceOpen = false;
        try {
          controller.close();
        } catch {
          // 已被下游取消。
        }
      });
      incoming.on('error', error => {
        sourceOpen = false;
        controller.error(error instanceof Error ? error : new Error(String(error)));
      });
    },
    pull() {
      if (sourceOpen) incoming.resume();
    },
    cancel() {
      incoming.destroy();
    },
  });
}

function connectWithTimeout(host: string, port: number, signal?: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new UpstreamError('timeout', `连接上游超时（${host}:${port}）`));
    }, CONNECT_TIMEOUT_MS);
    const onAbort = (): void => {
      clearTimeout(timer);
      socket.destroy();
      reject(new UpstreamError('timeout', '请求已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.once('connect', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(socket);
    });
    socket.once('error', error => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new UpstreamError('connect', `连接上游失败（${host}:${port}）：${error.message}`));
    });
  });
}

/** HTTP(S) 代理的 CONNECT 隧道。 */
async function establishConnectTunnel(host: string, port: number, proxy: Extract<UpstreamProxy, { kind: 'http' | 'https' }>, signal?: AbortSignal): Promise<Socket> {
  const proxySocket = await connectWithTimeout(proxy.host, proxy.port, signal);
  const headers = [`CONNECT ${host}:${port} HTTP/1.1`, `Host: ${host}:${port}`];
  if (proxy.username !== undefined) {
    const credentials = Buffer.from(`${proxy.username}:${proxy.password ?? ''}`).toString('base64');
    headers.push(`Proxy-Authorization: Basic ${credentials}`);
  }
  headers.push('', '');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      proxySocket.destroy();
      reject(new UpstreamError('timeout', '代理 CONNECT 握手超时'));
    }, CONNECT_TIMEOUT_MS);
    const onAbort = (): void => {
      clearTimeout(timer);
      proxySocket.destroy();
      reject(new UpstreamError('timeout', '请求已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    let buffered = '';
    const onData = (chunk: Buffer): void => {
      buffered += chunk.toString('latin1');
      const separator = buffered.indexOf('\r\n\r\n');
      if (separator === -1) return;
      proxySocket.removeListener('data', onData);
      proxySocket.removeListener('error', onError);
      cleanup();
      const statusLine = buffered.slice(0, buffered.indexOf('\r\n'));
      const statusCode = Number(statusLine.split(' ')[1]);
      if (!Number.isFinite(statusCode) || statusCode < 200 || statusCode >= 300) {
        proxySocket.destroy();
        reject(new UpstreamError('proxy', `代理 CONNECT 失败：${statusLine}`));
        return;
      }
      resolve(proxySocket);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(new UpstreamError('proxy', `代理 CONNECT 失败：${error.message}`));
    };
    proxySocket.on('data', onData);
    proxySocket.once('error', onError);
    proxySocket.write(headers.join('\r\n'));
  });
}

/** SOCKS5 握手 + CONNECT（RFC 1928；用户名/密码子协商 RFC 1929）。 */
async function socks5Connect(host: string, port: number, proxy: Extract<UpstreamProxy, { kind: 'socks5' }>, signal?: AbortSignal): Promise<Socket> {
  const socket = await connectWithTimeout(proxy.host, proxy.port, signal);
  try {
    const hasCredentials = proxy.username !== undefined;
    socket.write(hasCredentials ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const choice = await readExactly(socket, 2, signal);
    if (choice[0] !== 0x05) throw new UpstreamError('proxy', 'SOCKS5 握手失败：协议版本不匹配');
    if (choice[1] === 0x02) {
      if (!hasCredentials) throw new UpstreamError('proxy', 'SOCKS5 代理要求用户名/密码认证，但配置里没有提供');
      const username = Buffer.from(proxy.username ?? '', 'utf8');
      const password = Buffer.from(proxy.password ?? '', 'utf8');
      socket.write(Buffer.concat([Buffer.from([0x01, username.length]), username, Buffer.from([password.length]), password]));
      const auth = await readExactly(socket, 2, signal);
      if (auth[1] !== 0x00) throw new UpstreamError('proxy', 'SOCKS5 用户名/密码认证被拒绝');
    } else if (choice[1] !== 0x00) {
      throw new UpstreamError('proxy', 'SOCKS5 代理要求的认证方式不受支持');
    }
    const addressType = isIP(host) === 4 ? 0x01 : isIP(host) === 6 ? 0x04 : 0x03;
    const address = encodeSocks5Address(host, addressType);
    const request = Buffer.alloc(4 + address.length + 2);
    request.writeUInt8(0x05, 0);
    request.writeUInt8(0x01, 1);
    request.writeUInt8(0x00, 2);
    request.writeUInt8(addressType, 3);
    address.copy(request, 4);
    request.writeUInt16BE(port, 4 + address.length);
    socket.write(request);
    const head = await readExactly(socket, 4, signal);
    if (head[1] !== 0x00) throw new UpstreamError('proxy', `SOCKS5 CONNECT 失败（应答码 ${head[1]}）`);
    const boundType = head[3];
    if (boundType === 0x01) await readExactly(socket, 4 + 2, signal);
    else if (boundType === 0x04) await readExactly(socket, 16 + 2, signal);
    else {
      const lengthBytes = await readExactly(socket, 1, signal);
      await readExactly(socket, (lengthBytes[0] ?? 0) + 2, signal);
    }
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

function encodeSocks5Address(host: string, addressType: 0x01 | 0x03 | 0x04): Buffer {
  if (addressType === 0x01 || addressType === 0x04) {
    // 展开压缩形式 IPv6（::1 → 0:0:0:0:0:0:0:1）。
    const groups = host.includes(':') ? expandIpv6(host) : host.split('.').map(part => Number(part));
    const buffer = Buffer.alloc(addressType === 0x01 ? 4 : 16);
    if (groups.length !== buffer.length) throw new UpstreamError('proxy', `SOCKS5 目标地址无效：${host}`);
    groups.forEach((value, index) => {
      if (addressType === 0x01) buffer.writeUInt8(value, index);
      else buffer.writeUInt16BE(value, index * 2);
    });
    return buffer;
  }
  const encoded = Buffer.from(host, 'latin1');
  if (encoded.length > 255) throw new UpstreamError('proxy', `SOCKS5 目标主机名过长：${host}`);
  return Buffer.concat([Buffer.from([encoded.length]), encoded]);
}

function expandIpv6(host: string): number[] {
  const segments = host.split('::');
  if (segments.length > 2) throw new UpstreamError('proxy', `SOCKS5 目标 IPv6 地址无效：${host}`);
  const headPart = segments[0] ?? '';
  const tailPart = segments[1];
  const head = headPart === '' ? [] : headPart.split(':');
  const tail = tailPart === undefined || tailPart === '' ? [] : tailPart.split(':');
  const compressed = segments.length === 2;
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (!compressed && missing !== 0)) throw new UpstreamError('proxy', `SOCKS5 目标 IPv6 地址无效：${host}`);
  const groups = [...head, ...Array.from({ length: compressed ? missing : 0 }, () => '0'), ...tail];
  return groups.map(group => Number.parseInt(group || '0', 16));
}

async function readExactly(socket: Socket, length: number, signal?: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let remaining = length;
  return new Promise<Buffer>((resolve, reject) => {
    const cleanup = (): void => {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new UpstreamError('timeout', 'SOCKS5 握手超时'));
    }, CONNECT_TIMEOUT_MS);
    const onAbort = (): void => {
      cleanup();
      reject(new UpstreamError('timeout', '请求已取消'));
    };
    const onData = (chunk: Buffer): void => {
      let rest = chunk;
      while (remaining > 0 && rest.length > 0) {
        const take = Math.min(remaining, rest.length);
        chunks.push(Buffer.from(rest.subarray(0, take)));
        rest = rest.subarray(take);
        remaining -= take;
      }
      if (remaining === 0) {
        cleanup();
        resolve(Buffer.concat(chunks));
      }
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(new UpstreamError('proxy', `SOCKS5 握手失败：${error.message}`));
    };
    const onClose = (): void => {
      cleanup();
      reject(new UpstreamError('proxy', 'SOCKS5 代理在握手期间断开连接'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}
