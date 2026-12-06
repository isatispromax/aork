/**
 * 本地代理引擎入口：node:http 监听、路由、安全守卫与生命周期。
 *
 * 语义出处（/home/isatis/gh/cc-switch）：
 * - 路由表（proxy/server.rs:313-448）：GET /health（含回环探测 nonce 原样回写，
 *   loopback_probe.rs:12）、GET /status（types.rs:25-58 ProxyStatus）、业务路由
 *   /b/<bindingId>/<agent>/…（aork 的确定性绑定命名空间，contracts.proxyRoutePrefix）。
 * - 端口 0 动态分配回写（server.rs listen 后 address().port）。
 * - 运行时配置热更新（server.rs:451-453 apply_runtime_config）：不重启、不重置熔断。
 * - 停机（ask 规格）：停接受 → 有界 drain（默认 10s）→ 强制销毁 sockets。
 * - 健康自检回执（handlers.rs:88-104）与守卫（browser_guard.rs）分别由
 *   responseProcessor 不涉及的 guard.ts / 本文件承担。
 *
 * 本文件可以使用 node:* 内建；除本插件 contracts/shared/server/proxy 兄弟模块外
 * 不依赖任何宿主实现。
 */
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  isAgentId,
  proxySettingRangeError,
  type AgentId,
  type ProviderHealthRecord,
  type ProtocolAdapter,
  type ProxyEngineSettings,
  type RequestLogRecord,
  type UpstreamFormat,
} from '../../shared/../contracts.js';
import type { Provider } from '../../shared/types.js';
import { checkBrowserGuard } from './guard.js';
import { Forwarder, type ForwardOutcome, type InboundRequest } from './forwarder.js';
import { ProviderRouter } from './router.js';
import { registerActiveProxyListener } from './upstream.js';
import { UpstreamDispatcher } from './upstream.js';
import { MAX_REQUEST_BODY_BYTES } from './forwarder.js';

/** 绑定解析产物（总装注入 resolveBinding 的返回形状）。 */
export interface ResolvedBinding {
  agent: AgentId;
  provider: Provider;
  bindingId: string;
  /** 凭据引用（agents.storeCredential 的 id）；缺失 = 无需凭据（官方登录态卡）。 */
  apiKeyRef?: string;
  mode: 'provider' | 'route';
}

export interface StartProxyServerOptions {
  config: ProxyEngineSettings;
  resolveBinding(bindingId: string): ResolvedBinding | undefined;
  /** pkg-protocol 适配器注册表（contracts.ts 锁定注入缝）。 */
  resolveAdapter(upstream: UpstreamFormat): ProtocolAdapter | undefined;
  onRequestLog(record: RequestLogRecord): void;
  onFailoverSwitch(agent: AgentId, fromProviderId: string, toProviderId: string): void;
  credentials: { resolveApiKey(providerId: string, apiKeyRef: string): string };
  /** 故障转移队列（inFailoverQueue 按 sort_index；不注入则链退化为绑定供应商单候选）。 */
  resolveFailoverQueue?(agent: AgentId): Provider[];
}

/** 引擎状态投影（types.rs ProxyStatus 的 aork 子集）。 */
export interface ProxyEngineStatus {
  running: boolean;
  address: string;
  port: number;
  activeConnections: number;
  totalRequests: number;
  successRequests: number;
  failedRequests: number;
  successRate: number;
  uptimeSeconds: number;
  lastRequestAt: number | null;
  lastError: string | null;
  failoverCount: number;
  health: ProviderHealthRecord[];
}

export interface RunningProxyServer {
  /** 实际监听端口（listenPort=0 时为动态分配值，调用方据此回写 proxy_config）。 */
  port: number;
  url: string;
  /** 热更新运行时设置（监听地址/端口变更需重启引擎，见 hotUpdate 注释）。 */
  hotUpdate(config: ProxyEngineSettings): void;
  /** 有界 drain 停机：停接受 → timeoutMs 内排空 → 强制销毁 sockets。 */
  close(timeoutMs?: number): Promise<void>;
  status(): ProxyEngineStatus;
  /** 实际绑定地址（监听地址/端口的热更新需要重启后生效）。 */
  boundAddress(): string;
  /** 全部内存路由指针（bindingId → providerId；current-route-provider 的状态投影源）。 */
  routePointers(): Array<{ bindingId: string; providerId: string }>;
}

/** 回环自检探针头（cc-switch loopback_probe.rs:12 的 aork 命名）。 */
export const LOOPBACK_PROBE_HEADER = 'x-aork-agent-proxy-loopback-probe';

const ROUTE_PATTERN = /^\/b\/([0-9a-zA-Z]+)\/(claude|codex|gemini)(\/.*)?$/;

interface EngineState {
  settings: ProxyEngineSettings;
  shuttingDown: boolean;
  boundAddress: string;
  port: number;
  startedAt: number;
  activeConnections: number;
  totalRequests: number;
  successRequests: number;
  failedRequests: number;
  lastRequestAt: number | null;
  lastError: string | null;
  failoverCount: number;
}

/**
 * 启动本地代理引擎（127.0.0.1 / listenAddress 监听；listenPort=0 动态分配）。
 * 启动失败（如固定端口被占用）会抛错——activate 期语义（降级为未监听状态）由
 * 总装层负责捕获；本函数只保证监听成功后返回可停机的句柄。
 */
export async function startProxyServer(options: StartProxyServerOptions): Promise<RunningProxyServer> {
  const rangeError = proxySettingRangeError(options.config);
  if (rangeError !== null) throw new Error(`本地代理配置越界：${rangeError}`);

  const state: EngineState = {
    settings: { ...options.config },
    shuttingDown: false,
    boundAddress: options.config.listenAddress,
    port: 0,
    startedAt: Date.now(),
    activeConnections: 0,
    totalRequests: 0,
    successRequests: 0,
    failedRequests: 0,
    lastRequestAt: null,
    lastError: null,
    failoverCount: 0,
  };

  const router = new ProviderRouter(state.settings);
  const dispatcher = new UpstreamDispatcher(state.settings.upstreamProxyUrl);
  const forwarder = new Forwarder({
    settings: () => state.settings,
    resolveAdapter: options.resolveAdapter,
    onRequestLog: options.onRequestLog,
    onFailoverSwitch: (agent, from, to) => {
      state.failoverCount += 1;
      options.onFailoverSwitch(agent, from, to);
    },
    credentials: options.credentials,
    router,
    dispatcher,
    ...(options.resolveFailoverQueue !== undefined ? { resolveFailoverQueue: options.resolveFailoverQueue } : {}),
  });

  const sockets = new Set<import('node:net').Socket>();
  const server: HttpServer = createServer((req, res) => {
    void handleRequest(state, forwarder, options, req, res);
  });
  server.keepAliveTimeout = 5_000;
  server.headersTimeout = 30_000;
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.listen(state.settings.listenPort, state.settings.listenAddress, onListening);
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    await closeServer(server, sockets, dispatcher, 1_000);
    throw new Error('本地代理监听地址异常：无法读取实际端口');
  }
  state.port = address.port;
  state.boundAddress = typeof address.address === 'string' ? address.address : state.settings.listenAddress;
  const unregisterListener = registerActiveProxyListener(state.boundAddress, state.port);

  return {
    port: state.port,
    url: `http://127.0.0.1:${state.port}`,
    hotUpdate(config: ProxyEngineSettings): void {
      const error = proxySettingRangeError(config);
      if (error !== null) throw new Error(`本地代理配置越界：${error}`);
      state.settings = { ...config };
      router.updateSettings(state.settings);
      dispatcher.applyProxyUrl(state.settings.upstreamProxyUrl);
      // listenAddress / listenPort 的变更需要重启引擎（stop + start）后生效。
    },
    async close(timeoutMs = 10_000): Promise<void> {
      state.shuttingDown = true;
      unregisterListener();
      await closeServer(server, sockets, dispatcher, timeoutMs);
    },
    status(): ProxyEngineStatus {
      const total = state.totalRequests;
      return {
        running: !state.shuttingDown,
        address: state.boundAddress,
        port: state.port,
        activeConnections: state.activeConnections,
        totalRequests: total,
        successRequests: state.successRequests,
        failedRequests: state.failedRequests,
        successRate: total === 0 ? 100 : Math.round((state.successRequests / total) * 1000) / 10,
        uptimeSeconds: Math.floor((Date.now() - state.startedAt) / 1000),
        lastRequestAt: state.lastRequestAt,
        lastError: state.lastError,
        failoverCount: state.failoverCount,
        health: [],
      };
    },
    boundAddress: () => state.boundAddress,
    routePointers: () => router.routePointers(),
  };
}

async function closeServer(server: HttpServer, sockets: Set<import('node:net').Socket>, dispatcher: UpstreamDispatcher, timeoutMs: number): Promise<void> {
  await new Promise<void>(resolve => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
      // 强销后 close 回调随之触发；再兜底一次直接 resolve。
      setTimeout(finish, 1_000).unref?.();
    }, timeoutMs);
    server.close(() => finish());
    if (!server.listening) finish();
  });
  dispatcher.destroy();
}

// ---------------------------------------------------------------------------
// 请求处理
// ---------------------------------------------------------------------------

async function handleRequest(state: EngineState, forwarder: Forwarder, options: StartProxyServerOptions, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = req.method ?? 'GET';
  const path = req.url ?? '/';
  if (state.shuttingDown) {
    sendJson(res, 503, { error: { type: 'unavailable', message: '本地代理正在停止，不再接受新请求' } });
    return;
  }

  const guardVerdict = checkBrowserGuard({
    path,
    originHeader: typeof req.headers['origin'] === 'string' ? req.headers['origin'] : undefined,
    hostHeader: typeof req.headers['host'] === 'string' ? req.headers['host'] : undefined,
    listenAddress: state.boundAddress,
    remoteAddress: req.socket.remoteAddress ?? undefined,
    localAddress: req.socket.localAddress ?? undefined,
  });
  if (!guardVerdict.ok) {
    sendJson(res, 403, { error: { type: 'forbidden', message: `本地代理已拦截该请求：${guardVerdict.reason}` } });
    return;
  }

  if (path === '/health') {
    // 回环自检：探针 nonce 原样回写（handlers.rs:88-104 + loopback_probe.rs:12）。
    const nonce = req.headers[LOOPBACK_PROBE_HEADER];
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (typeof nonce === 'string' && nonce !== '') headers[LOOPBACK_PROBE_HEADER] = nonce;
    res.writeHead(200, headers);
    res.end(JSON.stringify({ status: 'healthy', timestamp: new Date().toISOString() }));
    return;
  }
  if (path === '/status') {
    sendJson(res, 200, engineStatusPayload(state));
    return;
  }

  const match = ROUTE_PATTERN.exec(path);
  if (match === null) {
    sendJson(res, 404, { error: { type: 'not_found', message: '本地代理没有该路由；绑定路由形如 /b/<bindingId>/<agent>/…' } });
    return;
  }
  const bindingId = match[1] ?? '';
  const agentSegment = match[2] ?? '';
  const pathWithQuery = match[3] ?? '/';
  if (!isAgentId(agentSegment)) {
    sendJson(res, 404, { error: { type: 'not_found', message: `未知的 Agent 类型：${agentSegment}` } });
    return;
  }
  const agent: AgentId = agentSegment;
  const binding = options.resolveBinding(bindingId);
  if (binding === undefined) {
    sendJson(res, 404, { error: { type: 'not_found', message: `未找到绑定 ${bindingId}：该工作区尚未配置此 Agent 的代理绑定` } });
    return;
  }
  if (binding.agent !== agent) {
    sendJson(res, 404, { error: { type: 'not_found', message: `绑定 ${bindingId} 属于 ${binding.agent}，与路由 ${agent} 不匹配` } });
    return;
  }

  state.totalRequests += 1;
  state.lastRequestAt = Date.now();
  state.activeConnections += 1;
  const abortController = new AbortController();
  let closed = false;
  // 客户端提前断开（响应尚未写完）时中止上游。注意挂 res 的 close：node 16+ 里
  // req 的 close 在消息体读完时也会触发，不能当断连信号。
  res.on('close', () => {
    if (!closed) {
      closed = true;
      state.activeConnections = Math.max(0, state.activeConnections - 1);
    }
    if (!res.writableEnded) abortController.abort();
  });

  let bodyResult: { ok: true; body: Uint8Array } | { ok: false };
  try {
    bodyResult = await readRequestBody(req);
  } catch {
    sendJson(res, 413, { error: { type: 'request_too_large', message: `请求体超过 ${MAX_REQUEST_BODY_BYTES} 字节上限` } });
    return;
  }
  if (!bodyResult.ok || abortController.signal.aborted) {
    sendJson(res, 400, { error: { type: 'invalid_request_error', message: '请求体读取失败' } });
    return;
  }

  const request: InboundRequest = {
    requestId: randomUUID(),
    agent,
    bindingId,
    binding,
    method,
    pathWithQuery,
    rawHeaders: pairsFromRawHeaders(req.rawHeaders),
    body: bodyResult.body,
    abortSignal: abortController.signal,
  };

  let outcome: ForwardOutcome;
  try {
    outcome = await forwarder.forward(request);
  } catch (error) {
    outcome = {
      providerId: binding.provider.id,
      status: 502,
      headers: [['content-type', 'application/json']],
      isStreaming: false,
      errorMessage: error instanceof Error ? error.message : String(error),
      usagePromise: Promise.resolve(undefined),
      body: Buffer.from(JSON.stringify({ error: { type: 'api_error', message: error instanceof Error ? error.message : String(error) } }), 'utf8'),
    };
  }

  if (outcome.status >= 400) state.lastError = outcome.errorMessage ?? `上游返回 ${outcome.status}`;
  if (outcome.status < 400 && outcome.status !== 499) state.successRequests += 1;
  else if (outcome.status !== 499) state.failedRequests += 1;

  if (abortController.signal.aborted) {
    // 客户端已走：不再写响应。
    res.destroy();
    return;
  }
  await respond(res, outcome);
}

async function readRequestBody(req: IncomingMessage): Promise<{ ok: true; body: Uint8Array }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      if (error !== undefined) reject(error);
      else resolve({ ok: true, body: Buffer.concat(chunks) });
    };
    const onData = (chunk: Buffer): void => {
      total += chunk.length;
      if (total > MAX_REQUEST_BODY_BYTES) {
        req.destroy();
        finish(new Error('payload too large'));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => finish();
    const onError = (error: Error): void => finish(error);
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
  });
}

function pairsFromRawHeaders(rawHeaders: string[]): Array<readonly [string, string]> {
  const pairs: Array<readonly [string, string]> = [];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const value = rawHeaders[index + 1];
    if (name !== undefined && value !== undefined) pairs.push([name, value]);
  }
  return pairs;
}

async function respond(res: ServerResponse, outcome: ForwardOutcome): Promise<void> {
  const headers = sanitizeClientHeaders(outcome.headers, outcome.body !== undefined, outcome.stream !== undefined);
  if (outcome.body !== undefined) headers['content-length'] = String(outcome.body.length);
  res.writeHead(outcome.status, headers);
  if (outcome.stream !== undefined) {
    const reader = outcome.stream.getReader();
    let failed = false;
    res.on('close', () => {
      failed = true;
      void reader.cancel().catch(() => undefined);
    });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (failed || res.destroyed) break;
        if (!res.write(Buffer.from(value))) {
          await new Promise<void>(resolve => res.once('drain', resolve));
        }
      }
      if (!failed) res.end();
      else res.destroy();
    } catch {
      res.destroy();
    }
    return;
  }
  if (outcome.body !== undefined) {
    res.end(Buffer.from(outcome.body));
    return;
  }
  res.end();
}

/** 客户端响应头的防失真过滤（重建 body 后的实体头；node 自动管理逐跳头）。 */
function sanitizeClientHeaders(headers: ReadonlyArray<readonly [string, string]>, hasBody: boolean, hasStream: boolean): Record<string, string | string[]> {
  const record: Record<string, string | string[]> = {};
  const skip = new Set<string>(hasStream ? ['content-length', 'transfer-encoding'] : []);
  if (hasBody) {
    // 整包已按明文重建/转发：实体头一律重算。
    skip.add('content-length');
    skip.add('transfer-encoding');
    skip.add('content-encoding');
  }
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (lower === 'connection' || lower === 'keep-alive' || lower === 'transfer-encoding' || lower === 'upgrade' || skip.has(lower)) continue;
    const existing = record[name];
    if (existing === undefined) record[name] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else record[name] = [existing, value];
  }
  return record;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function engineStatusPayload(state: EngineState): Record<string, unknown> {
  const total = state.totalRequests;
  return {
    running: !state.shuttingDown,
    address: state.boundAddress,
    port: state.port,
    activeConnections: state.activeConnections,
    totalRequests: total,
    successRequests: state.successRequests,
    failedRequests: state.failedRequests,
    successRate: total === 0 ? 100 : Math.round((state.successRequests / total) * 1000) / 10,
    uptimeSeconds: Math.floor((Date.now() - state.startedAt) / 1000),
    lastRequestAt: state.lastRequestAt === null ? null : new Date(state.lastRequestAt).toISOString(),
    lastError: state.lastError,
    failoverCount: state.failoverCount,
    activeTargets: [],
  };
}
