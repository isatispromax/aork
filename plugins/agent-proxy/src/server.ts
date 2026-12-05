/**
 * agent-proxy 服务端总装入口（总装规格的最终重写；骨架门面已废弃）。
 *
 * 装配顺序（activate 全程不抛错——kernel:340-341 任一插件 activate 抛错会中止整个
 * Host 启动；唯一的 provide 必须同步完成，kernel:330 要求 provides 全部在激活期注册）：
 * ① 持久化仓库（module.persistence 经 kernel persistence.bind 装载）
 * ② store/绑定/凭据/健康/日志（pkg-store）+ 8 条 durable 命令 + 3 条探测命令
 * ③ proxyControl（引擎生命周期；activate 期尽力启动，监听失败降级为未监听告警，
 *    绝不抛出）——把 pkg-protocol 的 getAdapter 以 resolveAdapter 注入 startProxyServer
 *    （闭合 contracts.ts 锁定的注入缝）
 * ④ queries agentProxy.overview/status/requestLogs + snapshot agentProxy.overviewIndex
 *    （SnapshotRegistration，供 observeSnapshot eventTypes 刷新）
 * ⑤ 命令 agentProxy.proxyControl（start/stop/restart）
 * ⑥ context.provide(LAUNCH_OVERRIDES, createOverrides(...))——绑定感知实现
 * ⑦ context.effect 登关停（proxyControl 内部已登记：停接受 → 10s 有界 drain → 强销）
 *
 * 引擎 ↔ 各包的运行时对接（全部经本文件闭包，跨包不直接 import 实现）：
 * - onRequestLog：健康记账（recordSuccess/recordFailure，阈值 = proxy_config）+
 *   loggingEnabled 开关下的 RequestLogRecord 落库 + requestLogged 事件（账本自动剪枝）
 * - onFailoverSwitch：内存指针由引擎自管；这里发 agentProxy.providerSwitched 事件
 * - resolveBinding：/b/<bindingId>/ 反解回 (workspaceId, agent)——遍历 workspace_bindings
 *   行做 bindingIdForSync 匹配后走 store.resolveEffective（route 态 provider 投影 =
 *   queueHead；直连态携带 apiKeyRef 供引擎原位替换鉴权头）
 * - proxyControl 命令 restart 不受 stopBlocked 限制（监听参数「保存并重启」需要）
 */
import { AorkError } from '@aork/sdk';
import type { ReadSnapshot, ServerPluginContext } from '@aork/sdk/server';
import { CREDENTIAL_BROKER, LAUNCH_OVERRIDES } from '@aork/contracts/agent';
import type { CredentialBroker } from '@aork/contracts/agent';
import { z } from 'zod';
import { AGENT_IDS, AGENT_PROXY, PROXY_ENGINE_SETTINGS_DEFAULTS, isAgentId } from './contracts.js';
import type {
  AgentId,
  GlobalBinding,
  ProxyOverview,
  ProxyRoutingEntry,
  ProxyStatusView,
  RequestLogRecord,
} from './contracts.js';
import type { Provider } from './shared/types.js';
import { defaultProxySettings } from './persistence/repository.js';
/** kernel 在导入服务入口后按 module.persistence 绑定仓库并执行迁移（kernel index.ts:268）。 */
export { persistence } from './persistence/repository.js';
import { createAgentProxyStore, registerAgentProxyStoreCommands, agentProxyEventContracts } from './server/store.js';
import { createOverrides, bindingIdForSync } from './server/overrides.js';
import { createProxyControl, type ProxyControl, type ProxyServerHandle, type StartProxyServer } from './server/proxyControl.js';
import { LOOPBACK_PROBE_HEADER, startProxyServer } from './server/proxy/server.js';
import type { ResolvedBinding } from './server/proxy/server.js';
import { getAdapter } from './server/proxy/transform/types.js';
import { UpstreamDispatcher, parseUpstreamProxyUrl } from './server/proxy/upstream.js';
import { MAX_LIST_LOGS_LIMIT } from './server/logs.js';
import { noteTakeoverStateDirectory } from './server/takeover.js';

/** 概览/状态投影共享的排序口径（与 ui/useDragSort 一致：sortIndex → createdAt → 中文名）。 */
const providerCollator = new Intl.Collator(['zh-Hans-u-co-pinyin', 'en'], { sensitivity: 'base', numeric: true });

function sortProviders(providers: readonly Provider[]): Provider[] {
  return [...providers].sort((a, b) => {
    if (a.sortIndex !== undefined && b.sortIndex !== undefined) return a.sortIndex - b.sortIndex;
    if (a.sortIndex !== undefined) return -1;
    if (b.sortIndex !== undefined) return 1;
    const timeA = a.createdAt ?? 0;
    const timeB = b.createdAt ?? 0;
    if (timeA !== timeB) return timeA - timeB;
    return providerCollator.compare(a.name, b.name);
  });
}

export function activate(context: ServerPluginContext): void {
  // ① 领域服务（持久化绑定在 kernel 侧完成后 repository 语句已可用）。
  const store = createAgentProxyStore(context);

  // manifest configSchema 的监听种子：仅在 proxy_config 首次缺行时落一次默认行，
  // 之后 UI 经 updateProxyConfig 拥有全部权威（配置不再反向覆盖持久行）。
  if (store.repository.proxyConfig() === undefined) {
    const listenAddress = typeof context.config['listenAddress'] === 'string' ? context.config['listenAddress'] : PROXY_ENGINE_SETTINGS_DEFAULTS.listenAddress;
    const listenPort = typeof context.config['listenPort'] === 'number' ? context.config['listenPort'] : PROXY_ENGINE_SETTINGS_DEFAULTS.listenPort;
    store.saveProxySettings({ ...defaultProxySettings(), listenAddress, listenPort });
  }

  // 二期接管的前置登记：maintenance（无激活上下文）据此定位 live-state.json；
  // MVP 无接管写入，登记本身没有副作用。
  noteTakeoverStateDirectory(context.state, context.directories.pluginState);

  // —— 后台事件发布（引擎回呼/生命周期回呼的统一出口；账本自动剪枝到 2048 行）。 ——
  const publishBackground = (type: keyof typeof agentProxyEventContracts, entityId: string, payload: unknown): void => {
    try {
      store.transactions.run(tx => {
        context.publishEvents(tx, context.pluginId, [{ type, version: 1, entityId, payload }], { [type]: agentProxyEventContracts[type] });
      });
    } catch { /* 事件通道失败不反噬请求/生命周期路径 */ }
  };

  // ③ 引擎生命周期（先建 control，引擎装配闭包引用它）。
  const countRouteBindings = (): number =>
    store.repository.bindings().filter(row => row.mode === 'route' && isAgentId(row.agent)).length;

  /** /b/<bindingId>/ 反解：workspace_bindings 全行做同步 hash 匹配（行数 = 工作区×3 级，
   * 每请求一次 sha256 × N，微秒级）。直连官方（无 provider 行）与空队列 route 不产生路由。 */
  const resolveBinding = (bindingId: string): ResolvedBinding | undefined => {
    for (const row of store.repository.bindings()) {
      if (!isAgentId(row.agent)) continue;
      if (bindingIdForSync(row.workspaceId, row.agent) !== bindingId) continue;
      const effective = store.resolveEffective(row.workspaceId, row.agent);
      const provider = effective.provider;
      if (provider === undefined) return undefined;
      const binding: ResolvedBinding = {
        agent: row.agent,
        provider,
        bindingId,
        mode: effective.mode,
        ...(provider.apiKeyRef !== undefined ? { apiKeyRef: provider.apiKeyRef } : {}),
      };
      return binding;
    }
    return undefined;
  };

  const onRequestLog = (record: RequestLogRecord): void => {
    const settings = store.proxySettings();
    // 客户端主动取消（499，forwarder.ts 499 路径）不是供应商故障：熔断器对该情形
    // 不记账（forwarder 499 分支不调 recordResult），健康记账必须与熔断器一致——
    // 否则用户连按几次取消就能把健康供应商标记为不健康。既不计成功也不计失败
    // （cc-switch：客户端断开会中止整个 forward 任务，根本不写健康行）。
    if (record.statusCode === 499) return;
    // 健康记账（dao/proxy.rs 阈值语义）：2xx/3xx 记成功，其余按失败计数（缺行视为健康）。
    const succeeded = record.errorMessage === undefined && typeof record.statusCode === 'number' && record.statusCode < 400;
    try {
      if (succeeded) store.health.recordSuccess(record.agent, record.providerId);
      else store.health.recordFailure(record.agent, record.providerId, {
        ...(record.errorMessage !== undefined ? { errorMessage: record.errorMessage } : {}),
        failureThreshold: settings.failureThreshold,
      });
    } catch { /* 健康记账失败不影响请求 */ }
    if (!settings.loggingEnabled) return;
    try {
      store.logs.appendLog(record);
      publishBackground(AGENT_PROXY.events.requestLogged, record.providerId, record);
    } catch { /* 落库失败不影响请求 */ }
  };

  const onFailoverSwitch = (agent: AgentId, _fromProviderId: string, toProviderId: string): void => {
    publishBackground(AGENT_PROXY.events.providerSwitched, agent, { agent, mode: 'route', providerId: toProviderId });
  };

  // 引擎凭据解析：契约签名是 (providerId, apiKeyRef)，但凭据托管的归属粒度是
  // Agent id（agents.storeCredential 只对 ACP Provider 注册表发凭据，凭据行绑定
  // 'claude'|'codex'|'gemini'）——按 apiKeyRef 反查其所属供应商的 Agent 再解密。
  const agentOfCredential = (apiKeyRef: string): AgentId | undefined => {
    for (const agent of AGENT_IDS) {
      for (const provider of store.providers(agent)) {
        if (provider.apiKeyRef === apiKeyRef) return agent;
      }
    }
    return undefined;
  };
  const engineCredentials = {
    resolveApiKey: (providerId: string, apiKeyRef: string): string =>
      store.credentials.resolveKey(apiKeyRef, agentOfCredential(apiKeyRef) ?? providerId),
  };

  const startServer: StartProxyServer = async options => {
    const settings = store.proxySettings();
    const running = await startProxyServer({
      config: { ...settings, listenAddress: options.address, listenPort: options.port },
      resolveBinding,
      resolveAdapter: upstream => getAdapter(upstream),
      onRequestLog,
      onFailoverSwitch,
      credentials: engineCredentials,
      resolveFailoverQueue: agent => store.failoverQueue(agent),
    });
    const handle: ProxyServerHandle = {
      address: running.boundAddress(),
      port: running.port,
      async close({ drainMs } = {}) { await running.close(drainMs ?? 10_000); },
      async healthCheck(nonce) {
        const response = await fetch(`${running.url}/health`, { headers: { [LOOPBACK_PROBE_HEADER]: nonce }, signal: AbortSignal.timeout(3_000) });
        return response.headers.get(LOOPBACK_PROBE_HEADER) === nonce;
      },
      stats: () => {
        const engine = running.status();
        return { totalRequests: engine.totalRequests, successRequests: engine.successRequests, failedRequests: engine.failedRequests, activeConnections: engine.activeConnections };
      },
      hotUpdate: config => running.hotUpdate(config),
    };
    return handle;
  };

  const control: ProxyControl = createProxyControl({
    context,
    startServer,
    listenConfig: () => {
      const settings = store.proxySettings();
      return { address: settings.listenAddress, port: settings.listenPort };
    },
    readSettings: () => store.proxySettings(),
    routeBindingCount: countRouteBindings,
    persistPort: port => {
      const settings = store.proxySettings();
      store.saveProxySettings({ ...settings, listenPort: port });
      try { context.state.set('proxy.listenPort', port); } catch { /* 状态键不可用时持久行仍已回写 */ }
    },
    onStateChange: () => publishBackground(AGENT_PROXY.events.proxyStateChanged, 'proxy', store.proxySettings()),
    drainMs: 10_000,
  });

  // ② durable + 探测命令（updateProxyConfig 提交后推引擎热更新；上游出站代理的
  //    target 探测注入到 checkConnectivity）。
  registerAgentProxyStoreCommands(context, store, { onProxyConfigCommitted: () => control.hotUpdate() }, { upstreamProxyProbe });

  // ⑤ proxyControl 即时命令（RoutingSection/SwitchModePanel 的启停入口）。
  const proxyControlPayloadSchema = z.object({ action: z.enum(['start', 'stop', 'restart']) }).strict();
  context.command(AGENT_PROXY.commands.proxyControl, { access: 'authenticated', async execute(payload) {
    const { action } = proxyControlPayloadSchema.parse(payload);
    if (action === 'stop') await control.stop();
    else if (action === 'restart') await control.restart();
    else await control.start();
    return statusView();
  } });

  // ④ 读通道：queries + snapshot（客户端 observeSnapshot eventTypes 刷新 + 2s 轮询兜底）。
  context.query(AGENT_PROXY.queries.overview, { access: 'authenticated', execute: () => overviewView() });
  context.query(AGENT_PROXY.queries.status, { access: 'authenticated', execute: () => statusView() });
  context.query(AGENT_PROXY.queries.requestLogs, { access: 'authenticated', execute: () => ({ logs: store.logs.listLogs({ limit: MAX_LIST_LOGS_LIMIT }) }) });
  context.snapshot(AGENT_PROXY.snapshot, { maxBytes: 1024 * 1024, read: (_parameters, _request, tx) => ({ status: statusView(), overview: overviewView(tx) }) });

  // ⑥ 绑定感知的 LaunchOverrides（骨架门面的替换物；provide 必须同步完成）。
  context.provide(LAUNCH_OVERRIDES, createOverrides({
    bindings: { resolveEffective: (workspaceId, agent) => store.resolveEffective(workspaceId, agent) },
    // 每次解析现取 broker（graph-hash 重取的轻量替代）：避免跨图缓存陈旧服务实例。
    credentials: {
      resolveApiKey(reference: string, providerId: string): string {
        return context.service<CredentialBroker>(CREDENTIAL_BROKER).resolveApiKey(reference, providerId);
      },
    } satisfies Pick<CredentialBroker, 'resolveApiKey'>,
    listenState: () => {
      const port = control.listenPort();
      return port === undefined ? undefined : { port };
    },
  }));

  // ⑦ activate 期尽力启动引擎（任何失败都已在 control.start 内降级为未监听告警，
  // route 绑定由 overrides 的 AGENT_PROXY_UNAVAILABLE(503) fail-closed 兜底）；插件
  // 停用的有界 drain 停机由 createProxyControl 内部的 context.effect 登记。
  // silent:true = 内部装配不发布 proxyStateChanged durable 事件：全新数据目录的
  // 全局事件序列必须从用户操作开始计数，插件自动监听不得推进它；UI 感知运行状态
  // 靠 observeSnapshot 首读与轮询兜底，用户显式启停命令的回调照常发布。
  void control.start({ silent: true }).catch(() => undefined);

  // —— 查询/快照投影（ProxyStatusView / ProxyOverview，contracts.ts 契约面）——

  function statusView(): ProxyStatusView {
    const current = control.status();
    const routing: ProxyRoutingEntry[] = [];
    for (const agent of AGENT_IDS) {
      const global = store.bindings.globalBinding(agent);
      if (global?.mode !== 'route') continue;
      const head = store.queueHead(agent);
      routing.push({ source: 'global', workspaceId: '', agent, ...(head !== undefined ? { providerId: head.id, providerName: head.name } : {}) });
    }
    for (const binding of store.bindings.listWorkspaceBindings()) {
      if (binding.mode !== 'route') continue;
      const head = store.queueHead(binding.agent);
      routing.push({ source: 'workspace', workspaceId: binding.workspaceId, agent: binding.agent, ...(head !== undefined ? { providerId: head.id, providerName: head.name } : {}) });
    }
    const totalRequests = current.totalRequests ?? 0;
    const successRate = totalRequests === 0 ? (current.running ? 100 : 0) : current.successRate ?? 0;
    return {
      running: current.running,
      listenPort: current.running ? current.port ?? 0 : 0,
      uptimeSeconds: current.startedAt !== undefined ? Math.max(0, Math.floor((Date.now() - current.startedAt) / 1000)) : 0,
      totalRequests,
      successRate,
      activeConnections: current.activeConnections ?? 0,
      routing,
      ...(current.listenError !== undefined && current.listenError !== '' ? { lastError: current.listenError } : {}),
      ...(current.selfTestOk !== undefined ? { selfTestOk: current.selfTestOk } : {}),
      stopBlocked: current.stopBlocked,
      configRevision: current.configRevision,
    };
  }

  function overviewView(tx?: ReadSnapshot): ProxyOverview {
    const agents = Object.fromEntries(AGENT_IDS.map(agent => {
      const global = store.bindings.globalBinding(agent, tx);
      const globalBinding: GlobalBinding = global ?? { agent, mode: 'provider', updatedAt: 0 };
      const health = store.health.list(tx).filter(row => row.agent === agent);
      return [agent, { providers: sortProviders(store.providers(agent, tx)), globalBinding, health }];
    })) as ProxyOverview['agents'];
    return {
      config: store.proxySettings(tx),
      agents,
      workspaceBindings: store.bindings.listWorkspaceBindings(tx),
    };
  }
}

// ---------------------------------------------------------------------------
// 上游出站代理探测（checkConnectivity 的 target 载荷；GlobalProxySettings 消费）
// ---------------------------------------------------------------------------

const UPSTREAM_PROBE_TARGET = 'https://www.gstatic.com/generate_204';
const UPSTREAM_PROBE_TIMEOUT_MS = 8_000;

/** 经指定上游代理发起一次真实 HTTPS 请求（引擎同款分发器：HTTP CONNECT / SOCKS5 隧道）。
 * 任意 HTTP 应答即视为连通；连接/超时/隧道失败如实带回中文错误。纯探测：不落库、不触熔断。 */
async function probeUpstreamProxy(url: string): Promise<{ ok: boolean; latencyMs?: number; message: string }> {
  if (parseUpstreamProxyUrl(url) === null) {
    throw new AorkError('PROXY_SETTINGS_INVALID', '上游代理 URL 无效：支持 http/https/socks5/socks5h（可含凭据）', 400);
  }
  const dispatcher = new UpstreamDispatcher(url);
  const startedAt = Date.now();
  try {
    const response = await dispatcher.dispatch(UPSTREAM_PROBE_TARGET, {
      method: 'GET',
      headers: [['host', 'www.gstatic.com'], ['user-agent', 'aork-agent-proxy-probe'], ['accept', '*/*'], ['connection', 'close']],
      firstByteTimeoutMs: UPSTREAM_PROBE_TIMEOUT_MS,
    });
    void response.stream.cancel().catch(() => undefined);
    const latencyMs = Date.now() - startedAt;
    return response.status < 500
      ? { ok: true, latencyMs, message: `HTTP ${response.status}` }
      : { ok: false, latencyMs, message: `经上游代理收到 HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  } finally {
    dispatcher.destroy();
  }
}

/** 本机常见代理端口 + 代理环境变量的候选扫描（cc-switch scan_proxies 语义裁剪）。
 * 端口候选只做 TCP 握手探测（400ms 封顶），绝不发业务请求。 */
async function scanUpstreamProxies(): Promise<{ proxies: Array<{ url: string; source: string }> }> {
  const { connect } = await import('node:net');
  const proxies: Array<{ url: string; source: string }> = [];
  const seen = new Set<string>();
  for (const name of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
    const value = process.env[name];
    if (typeof value === 'string' && value.trim() && !seen.has(value.trim())) {
      seen.add(value.trim());
      proxies.push({ url: value.trim(), source: `env:${name}` });
    }
  }
  const COMMON_PORTS = [7890, 7897, 1080, 8080, 8118, 8888, 10808, 10809, 2080, 3128, 9050];
  await Promise.all(COMMON_PORTS.map(async port => {
    const url = `http://127.0.0.1:${port}`;
    if (seen.has(url)) return;
    const reachable = await new Promise<boolean>(resolve => {
      const socket = connect({ host: '127.0.0.1', port });
      const settle = (result: boolean): void => {
        socket.destroy();
        resolve(result);
      };
      socket.setTimeout(400);
      socket.once('connect', () => settle(true));
      socket.once('timeout', () => settle(false));
      socket.once('error', () => settle(false));
    });
    if (reachable) {
      seen.add(url);
      proxies.push({ url, source: 'port' });
    }
  }));
  return { proxies };
}

/** checkConnectivity 的 target 分派（store 层注入点；纯探测零持久化副作用）。 */
async function upstreamProxyProbe(input: { target: 'upstream-proxy' | 'upstream-proxy-scan'; url?: string }): Promise<unknown> {
  if (input.target === 'upstream-proxy-scan') return scanUpstreamProxies();
  if (input.url === undefined || !input.url.trim()) {
    throw new AorkError('PROBE_INPUT_INVALID', '上游代理测连需要提供代理 URL', 400);
  }
  return probeUpstreamProxy(input.url.trim());
}
