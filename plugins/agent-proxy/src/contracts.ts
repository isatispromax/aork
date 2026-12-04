/**
 * agent-proxy 唯一跨包耦合面：本地代理引擎（server/proxy/*）与协议转换层
 * （server/proxy/transform/*、server/proxy/usage/*）、服务装配（server.ts、
 * server/overrides.ts）与设置界面（client.tsx、ui/*）之间只通过本文件对接。
 * 本文件保持零宿主依赖（不 import @aork/sdk、node:* 之外不引入任何运行时），
 * 浏览器端与 Node 端均可直接导入；纯类型 + 常量 + 纯函数。
 *
 * 移植语义的 Rust 出处（/home/isatis/gh/cc-switch）：
 * - UpstreamFormat 分派：src-tauri/src/proxy/forwarder.rs:75-79
 * - PROXY_AUTH_PLACEHOLDER：src-tauri/src/proxy/forwarder.rs:74
 * - CLAUDE_CODE_USER_AGENT：src-tauri/src/proxy/forwarder/headers.rs:68
 * - 两组指纹头剥离规则：src-tauri/src/proxy/forwarder/headers.rs:74-127
 * - 熔断默认参数：src-tauri/src/proxy/circuit_breaker.rs（failure 4 / success 2 /
 *   timeout 60s / error_rate 0.6 / min_requests 10）
 * - 转发/超时默认值：src-tauri/src/database/dao/proxy.rs:242-245
 * - 测速钳制：src-tauri/src/services/speedtest.rs:8-10（DEFAULT 8 / MAX 30 / MIN 2）
 */
import type { Provider } from './shared/types.js';

/** aork 三个被驱动的 Agent 类型（cc-switch AppId 的 claude/codex/gemini 子集）。 */
export type AgentId = 'claude' | 'codex' | 'gemini';
export const AGENT_IDS = ['claude', 'codex', 'gemini'] as const;
export function isAgentId(value: string): value is AgentId {
  return (AGENT_IDS as readonly string[]).includes(value);
}
export const AGENT_LABELS: Readonly<Record<AgentId, string>> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI' };

/**
 * 上游请求线格式；数据源是每个供应商 `Provider.meta.apiFormat`（见 shared/types.ts，
 * 1:1 对应）。`native` 表示「该 Agent 自己的原生格式，透传」——因此与 apiFormat 的
 * 对应是按 Agent 翻译的（codex 的 openai_responses 即其原生透传格式）。
 * MVP 适配器注册表只含 openai_chat 与 anthropic；openai_responses / gemini_native
 * 由二期适配器补齐，取不到适配器时引擎必须 fail closed。
 */
export type UpstreamFormat = 'native' | 'openai_chat' | 'openai_responses' | 'anthropic' | 'gemini_native';
export const UPSTREAM_FORMATS = ['native', 'openai_chat', 'openai_responses', 'anthropic', 'gemini_native'] as const;

/** 按供应商记录派生其上游线格式：apiFormat 缺省时回落到该 Agent 的原生透传。 */
export function upstreamFormatFor(agent: AgentId, provider: Pick<Provider, 'meta'>): UpstreamFormat {
  const format = provider.meta?.apiFormat;
  if (agent === 'codex') return !format || format === 'openai_responses' ? 'native' : format;
  if (agent === 'claude') return !format || format === 'anthropic' ? 'native' : format;
  return !format || format === 'gemini_native' ? 'native' : format;
}

/** cc-switch forwarder.rs:74：本地代为持有真凭据时发往上游的占位符；占位符值本身
 * 绝不允许出站（forwarder 禁发），也用于压制子进程环境里的真 Key。 */
export const PROXY_AUTH_PLACEHOLDER = 'PROXY_MANAGED';
/** cc-switch forwarder/headers.rs:68：impersonateClaudeCode 时使用的客户端 UA。 */
export const CLAUDE_CODE_USER_AGENT = 'claude-cli/1.0.119 (external, cli)';
/** Anthropic 版本头；转发管线原位替换鉴权头时一并设置。 */
export const ANTHROPIC_VERSION = '2023-06-01';

// ---------------------------------------------------------------------------
// 引擎 ↔ 协议层契约（唯一的运行时数据出口：usagePromise）
// ---------------------------------------------------------------------------

/** 一次请求的用量样本；由协议适配器从上游响应（JSON 或 SSE usage chunk）旁路提取。 */
export interface UsageSample {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** 首字节/首 token 延迟（毫秒），由引擎计时后随样本落库。 */
  firstTokenMs?: number;
}

export interface ConversionContext {
  agent: AgentId;
  providerId: string;
  signal?: AbortSignal;
}

/** 引擎交给适配器的上游响应形状：整包 JSON 或已分帧的 SSE 字节流。 */
export interface ConversionResponseInput {
  status: number;
  headers: Readonly<Record<string, string>>;
  json(): Promise<unknown>;
  stream?: ReadableStream<Uint8Array>;
}

/** 适配器产出：回给客户端的响应；usagePromise 是用量的唯一出口——
 * 引擎 await 之后经 onRequestLog 落库（对应 response_processor.rs:213-215
 * create_usage_collector 语义）；native 透传路径由引擎内置收集器提供同形
 * promise（见 server/proxy/responseProcessor.ts）。 */
export interface ConversionResponse {
  status: number;
  headers: Readonly<Record<string, string>>;
  /** 非流式整包响应体（已是客户端线格式）。 */
  body?: unknown;
  /** 流式响应字节流（已是客户端线格式的 SSE 分帧）。 */
  stream?: ReadableStream<Uint8Array>;
  usagePromise: Promise<UsageSample | undefined>;
}

/** 协议适配器：入站请求 → 上游线格式；上游响应 → 客户端线格式 + 用量旁路。 */
export interface ProtocolAdapter {
  convertRequest(body: unknown, context: ConversionContext): unknown;
  convertResponse(response: ConversionResponseInput, context: ConversionContext): ConversionResponse | Promise<ConversionResponse>;
}

// ---------------------------------------------------------------------------
// 指纹头剥离规则（headers.rs:74-127 的忠实常量化）
// ---------------------------------------------------------------------------

/** is_codex_client_fingerprint_header（headers.rs:74-90）：Codex 客户端指纹头。 */
export const CODEX_CLIENT_FINGERPRINT_EXACT_HEADERS = ['originator', 'session_id', 'session-id', 'thread-id', 'conversation_id', 'chatgpt-account-id', 'x-client-request-id', 'openai-beta', 'openai-organization', 'openai-project', 'version'] as const;
export const CODEX_CLIENT_FINGERPRINT_PREFIXES = ['x-stainless-', 'x-codex-', 'x-oai-', 'x-openai-', 'x-responsesapi-'] as const;

/** is_chatgpt_identity_header（headers.rs:120-127）：ChatGPT 账号身份头。 */
export const CHATGPT_IDENTITY_EXACT_HEADERS = ['chatgpt-account-id', 'openai-organization', 'openai-project', 'version'] as const;
export const CHATGPT_IDENTITY_PREFIXES = ['x-oai-', 'x-openai-', 'x-responsesapi-'] as const;

export function isCodexClientFingerprintHeader(key: string): boolean {
  const lower = key.toLowerCase();
  return (CODEX_CLIENT_FINGERPRINT_EXACT_HEADERS as readonly string[]).includes(lower) || CODEX_CLIENT_FINGERPRINT_PREFIXES.some(prefix => lower.startsWith(prefix));
}

export function isChatgptIdentityHeader(key: string): boolean {
  const lower = key.toLowerCase();
  return (CHATGPT_IDENTITY_EXACT_HEADERS as readonly string[]).includes(lower) || CHATGPT_IDENTITY_PREFIXES.some(prefix => lower.startsWith(prefix));
}

export interface FingerprintStripContext {
  /** Responses 入站 → Anthropic 上游：指纹头全剥离（headers.rs:102-117 第一分支）。 */
  codexResponsesToAnthropic: boolean;
  /** 托管/官方直通上游：身份头跟随客户端语义，不剥离。 */
  codexOfficialAuthPassthrough: boolean;
  /** 非托管直通上游：仅剥离身份头（第二分支）。 */
  codexUnmanagedUpstream: boolean;
}

/** should_strip（headers.rs:102-117）：转 Anthropic 全剥离；否则仅非托管非官方
 * 直通上游剥离身份头；托管/官方直通一律不剥。 */
export function shouldStripCodexClientFingerprintHeader(key: string, context: FingerprintStripContext): boolean {
  if (context.codexResponsesToAnthropic) return isCodexClientFingerprintHeader(key);
  if (context.codexUnmanagedUpstream && !context.codexOfficialAuthPassthrough) return isChatgptIdentityHeader(key);
  return false;
}

// ---------------------------------------------------------------------------
// 双层绑定模型：全局默认 + 工作区覆盖
// ---------------------------------------------------------------------------

export type BindingMode = 'inherit' | 'provider' | 'route';

/** 工作区级绑定行（workspace_bindings，(workspaceId, agent) 复合唯一）。 */
export interface WorkspaceBinding {
  workspaceId: string;
  agent: AgentId;
  mode: BindingMode;
  /** mode='provider' 时指向供应商 id；其余为空。 */
  providerId?: string;
  updatedAt: number;
}

/** 全局默认绑定（每 Agent 一份；无 inherit——inherit 只属于工作区层）。 */
export interface GlobalBinding {
  agent: AgentId;
  mode: 'provider' | 'route';
  providerId?: string;
  updatedAt: number;
}

/** 绑定解析产物：工作区未覆盖时回落全局默认。 */
export interface EffectiveBinding {
  mode: 'provider' | 'route';
  provider?: Provider;
}

/** workspace 绑定的确定性派生标识：sha256(workspaceId + ':' + agent) 前 12 个 hex。
 * 无状态、纯派生——代理路由 /b/<bindingId>/ 与注入的 ANTHROPIC_BASE_URL 共用它。 */
export async function bindingIdFor(workspaceId: string, agent: AgentId): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${workspaceId}:${agent}`));
  return [...new Uint8Array(digest).subarray(0, 6)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// 代理引擎设置（proxy_config 单行；默认值 = cc-switch dao/proxy.rs:242-245 与
// circuit_breaker.rs 默认；九项可调参数范围 = AutoFailoverConfigPanel 校验）
// ---------------------------------------------------------------------------

export interface ProxyEngineSettings {
  listenAddress: string;
  /** 0 = 动态分配（激活期回写实际端口）。 */
  listenPort: number;
  loggingEnabled: boolean;
  failoverEnabled: boolean;
  /** 以下九项为故障转移可调参数（范围校验见 PROXY_SETTING_BOUNDS）。 */
  maxRetries: number;
  firstByteTimeoutSeconds: number;
  streamIdleTimeoutSeconds: number;
  nonStreamingTimeoutSeconds: number;
  failureThreshold: number;
  successThreshold: number;
  breakerRecoverySeconds: number;
  errorRatePercent: number;
  minSamples: number;
  /** 上游出站代理（HTTP/SOCKS URL，可含凭据；UI 负责拆分展示）。 */
  upstreamProxyUrl?: string;
}

export const PROXY_SETTING_BOUNDS = {
  maxRetries: [0, 10],
  firstByteTimeoutSeconds: [1, 120],
  streamIdleTimeoutSeconds: [0, 600],
  nonStreamingTimeoutSeconds: [60, 1200],
  failureThreshold: [1, 20],
  successThreshold: [1, 10],
  breakerRecoverySeconds: [0, 300],
  errorRatePercent: [0, 100],
  minSamples: [5, 100],
} as const satisfies Record<string, readonly [number, number]>;

export const PROXY_ENGINE_SETTINGS_DEFAULTS: Readonly<ProxyEngineSettings> = {
  listenAddress: '127.0.0.1',
  listenPort: 0,
  loggingEnabled: true,
  failoverEnabled: false,
  maxRetries: 3,
  firstByteTimeoutSeconds: 60,
  streamIdleTimeoutSeconds: 120,
  nonStreamingTimeoutSeconds: 600,
  failureThreshold: 4,
  successThreshold: 2,
  breakerRecoverySeconds: 60,
  errorRatePercent: 60,
  minSamples: 10,
};

/** 校验九项可调参数落在固定范围内；返回第一条中文错误，合法返回 null。 */
export function proxySettingRangeError(settings: ProxyEngineSettings): string | null {
  for (const [key, [min, max]] of Object.entries(PROXY_SETTING_BOUNDS) as [keyof typeof PROXY_SETTING_BOUNDS, readonly [number, number]][]) {
    const value = settings[key];
    if (!Number.isFinite(value) || value < min || value > max) return `「${key}」需在 ${min} 到 ${max} 之间`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 请求日志 / 健康（六表中的两表的共享投影；列语义见 schema.rs + usage/logger.rs）
// ---------------------------------------------------------------------------

/** request_logs 行投影；error_message 落库前按 logger.rs:17 截断 4096。 */
export interface RequestLogRecord {
  requestId: string;
  agent: AgentId;
  providerId: string;
  bindingId?: string;
  model?: string;
  outboundModel?: string;
  statusCode?: number;
  latencyMs?: number;
  firstTokenMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  isStreaming: boolean;
  errorMessage?: string;
  createdAt: number;
}

/** provider_health 行投影。 */
export interface ProviderHealthRecord {
  agent: AgentId;
  providerId: string;
  isHealthy: boolean;
  consecutiveFailures: number;
  lastSuccessAt?: number;
  lastFailureAt?: number;
  lastError?: string;
}

// ---------------------------------------------------------------------------
// HTTP API / Command 协议常量（queries / snapshot / events / commands）
// ---------------------------------------------------------------------------

export const AGENT_PROXY = {
  queries: {
    overview: 'agentProxy.overview',
    status: 'agentProxy.status',
    requestLogs: 'agentProxy.requestLogs',
  },
  snapshot: 'agentProxy.overviewIndex',
  events: {
    providersChanged: 'agentProxy.providersChanged',
    proxyStateChanged: 'agentProxy.proxyStateChanged',
    providerSwitched: 'agentProxy.providerSwitched',
    bindingsChanged: 'agentProxy.bindingsChanged',
    requestLogged: 'agentProxy.requestLogged',
  },
  /** 幂等 durable commands（写路径，全部走同一 commandId 复用语义）。 */
  durableCommands: {
    saveProvider: 'agentProxy.saveProvider',
    deleteProvider: 'agentProxy.deleteProvider',
    copyProvider: 'agentProxy.copyProvider',
    reorderProviders: 'agentProxy.reorderProviders',
    switchProvider: 'agentProxy.switchProvider',
    setFailoverQueue: 'agentProxy.setFailoverQueue',
    setWorkspaceBinding: 'agentProxy.setWorkspaceBinding',
    updateProxyConfig: 'agentProxy.updateProxyConfig',
  },
  /** 即时 commands（探测/测速/拉模型等外部 I/O）。 */
  commands: {
    proxyControl: 'agentProxy.proxyControl',
    speedtestEndpoints: 'agentProxy.speedtestEndpoints',
    checkConnectivity: 'agentProxy.checkConnectivity',
    fetchModels: 'agentProxy.fetchModels',
  },
} as const;

// ---------------------------------------------------------------------------
// 查询 / 快照投影（agentProxy.status / agentProxy.overview / agentProxy.overviewIndex）。
// 定义在本文件（浏览器与 Node 共用的唯一契约面）；ui/RoutingSection.tsx 只 re-export。
// ---------------------------------------------------------------------------

/** 一条「正在路由」的绑定（全局默认或工作区覆盖）。 */
export interface ProxyRoutingEntry {
  source: 'global' | 'workspace';
  /** source='workspace' 时的 workspaceId；source='global' 为空串。 */
  workspaceId: string;
  agent: AgentId;
  /** 路由当前命中的供应商（故障转移候选首位）；尚无请求时为空。 */
  providerId?: string;
  providerName?: string;
}

/** agentProxy.status 投影（camelCase 对应 cc-switch proxy status 的 snake_case 字段）。 */
export interface ProxyStatusView {
  running: boolean;
  /** 引擎实际监听端口；未监听为 0（listenPort=0 动态分配后引擎回写的真实值）。 */
  listenPort: number;
  uptimeSeconds: number;
  totalRequests: number;
  /** 0-100，一位小数。 */
  successRate: number;
  activeConnections: number;
  /** 当前生效的路由绑定（全局 + 工作区覆盖，跨 Agent 汇总）。 */
  routing: ProxyRoutingEntry[];
  /** 激活期/运行期告警：监听失败原因（如固定端口 EADDRINUSE）或回环自检失败。 */
  lastError?: string;
  /** /health 回环 nonce 自检结果；false = 监听在但回环不可达。 */
  selfTestOk?: boolean;
  /** 存在 mode='route' 的绑定（服务端 stop 命令将被拒）。 */
  stopBlocked?: boolean;
  /** 每次引擎热更新递增；供状态视图展示配置修订。 */
  configRevision?: number;
}

/** 单个 Agent 的供应商池与全局默认绑定投影。 */
export interface ProxyAgentOverview {
  /** 按 sortIndex 升序（sortIndex → createdAt → 中文名，与拖拽排序一致）；可为空数组。 */
  providers: Provider[];
  globalBinding: GlobalBinding;
  health: ProviderHealthRecord[];
}

/** agentProxy.overview 投影（proxy_config 单行 + 六表中的 providers/bindings/health）。 */
export interface ProxyOverview {
  config: ProxyEngineSettings;
  /** 三个 Agent 键恒齐备（未配置的 Agent 为空池 + 官方直连默认）。 */
  agents: Record<AgentId, ProxyAgentOverview>;
  workspaceBindings: WorkspaceBinding[];
}

/** agentProxy.overviewIndex 快照投影：observeSnapshot 增强通道的载荷。 */
export interface AgentProxyOverviewIndex {
  status: ProxyStatusView;
  overview: ProxyOverview;
}

/** 代理路由前缀：/b/<bindingId>/<agent>；其下 claude 挂 /v1/messages，
 * codex 挂 /v1/{chat/completions,responses,responses/compact}，gemini 挂 /v1beta/*。 */
export function proxyRoutePrefix(bindingId: string, agent: AgentId): string {
  return `/b/${bindingId}/${agent}`;
}

/** route 绑定注入的回环 base URL（与 proxyRoutePrefix 一致）。 */
export function proxyRouteUrl(port: number, bindingId: string, agent: AgentId): string {
  return `http://127.0.0.1:${port}${proxyRoutePrefix(bindingId, agent)}`;
}
