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
import { AGENT_PROXY_PROVIDER_IDS, isAgentProxyProvider } from '@aork/contracts/agent';

/** aork 三个被驱动的 Agent 类型（cc-switch AppId 的 claude/codex/gemini 子集）。 */
export type AgentId = typeof AGENT_PROXY_PROVIDER_IDS[number];
export const AGENT_IDS = AGENT_PROXY_PROVIDER_IDS;
export const isAgentId = isAgentProxyProvider;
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

/**
 * 绑定模式。'stack'（聚合）为一期类型预留（cc-switch AppMode 第三格；界面叫「聚合」）：
 * 界面层不渲染入口，服务端存储/命令 schema 也不接受（parseBindingRow 与 payload
 * schema 的白名单不含 stack，写入 fail closed）——聚合引擎落地后再放开。
 */
export type BindingMode = 'inherit' | 'provider' | 'route' | 'stack';

/** 工作区级绑定行（workspace_bindings，(workspaceId, agent) 复合唯一）。 */
export interface WorkspaceBinding {
  workspaceId: string;
  agent: AgentId;
  mode: BindingMode;
  /** 生效那枚的镜像：mode='provider' → directProviderId；mode='route' → routeProviderId。 */
  providerId?: string;
  /** 直连那家（cc-switch AppModeView.directProviderId）：路由时仍记得回到直连用哪家。 */
  directProviderId?: string;
  /** 路由目标（cc-switch AppModeView.routeProviderId）：直连时记得上次路由到哪家。 */
  routeProviderId?: string;
  updatedAt: number;
}

/** 全局默认绑定（每 Agent 一份；无 inherit——inherit 只属于工作区层）。 */
export interface GlobalBinding {
  agent: AgentId;
  mode: 'provider' | 'route';
  /** 生效那枚的镜像（mode='provider' → direct；mode='route' → route）。 */
  providerId?: string;
  /** 直连那家：路由模式下也保留，供「回到直连」落到它。 */
  directProviderId?: string;
  /** 路由目标：直连模式下也保留，供「开始路由」预选。 */
  routeProviderId?: string;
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
// circuit_breaker.rs 默认；九项可调参数范围 = AutoFailoverConfigPanel 校验。
// cc-switch 每应用一行独立存取；aork 单行 + 按 Agent 的覆盖键承载同一语义）
// ---------------------------------------------------------------------------

/** 故障转移九项可调参数（重试三项 + 超时三项 + 熔断三项；范围见 PROXY_SETTING_BOUNDS）。 */
export interface ProxyTuningParams {
  maxRetries: number;
  firstByteTimeoutSeconds: number;
  streamIdleTimeoutSeconds: number;
  nonStreamingTimeoutSeconds: number;
  failureThreshold: number;
  successThreshold: number;
  breakerRecoverySeconds: number;
  errorRatePercent: number;
  minSamples: number;
}

export interface ProxyEngineSettings {
  listenAddress: string;
  /** 0 = 动态分配（激活期回写实际端口）。 */
  listenPort: number;
  loggingEnabled: boolean;
  /** 全局故障转移开关（旧行缺省回落；按 Agent 的开关见 failoverEnabledByAgent）。 */
  failoverEnabled: boolean;
  /** 按 Agent 的故障转移开关（cc-switch 按应用存取语义；缺键回落 failoverEnabled）。 */
  failoverEnabledByAgent?: Partial<Record<AgentId, boolean>>;
  /** 全局九项可调参数（= 各 Agent 未单独覆盖时的取值；范围校验见 PROXY_SETTING_BOUNDS）。 */
  maxRetries: number;
  firstByteTimeoutSeconds: number;
  streamIdleTimeoutSeconds: number;
  nonStreamingTimeoutSeconds: number;
  failureThreshold: number;
  successThreshold: number;
  breakerRecoverySeconds: number;
  errorRatePercent: number;
  minSamples: number;
  /** 按 Agent 的九项覆盖（cc-switch 每 appType 独立参数的等价物；缺键逐项回落
   * PROXY_TUNING_DEFAULTS_BY_AGENT[agent] 的各应用默认值）。 */
  tuningByAgent?: Partial<Record<AgentId, ProxyTuningParams>>;
  /** 写给客户端的代理主机（proxy-client-host；空 = 按监听地址推导，0.0.0.0 → 127.0.0.1）。 */
  clientHost?: string;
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

/**
 * 各应用默认九项（failover-per-agent-config；cc-switch dao/proxy.rs:317-330 ensure_proxy_config_row_exists
 * 的 per-app seed：Claude 6/90/180/8/3/90/0.7/15，Codex 3/60/120/4/2/60/0.6/10，Gemini 5/…）。
 * errorRatePercent 按 aork 契约存 0-100 整数（0.7/0.6 → 70/60）。
 */
export const PROXY_TUNING_DEFAULTS_BY_AGENT: Readonly<Record<AgentId, ProxyTuningParams>> = {
  // schema.rs:203/212/221 的三行 seed（non_streaming_timeout 三应用同为 600）。
  claude: { maxRetries: 6, firstByteTimeoutSeconds: 90, streamIdleTimeoutSeconds: 180, nonStreamingTimeoutSeconds: 600, failureThreshold: 8, successThreshold: 3, breakerRecoverySeconds: 90, errorRatePercent: 70, minSamples: 15 },
  codex: { maxRetries: 3, firstByteTimeoutSeconds: 60, streamIdleTimeoutSeconds: 120, nonStreamingTimeoutSeconds: 600, failureThreshold: 4, successThreshold: 2, breakerRecoverySeconds: 60, errorRatePercent: 60, minSamples: 10 },
  gemini: { maxRetries: 5, firstByteTimeoutSeconds: 60, streamIdleTimeoutSeconds: 120, nonStreamingTimeoutSeconds: 600, failureThreshold: 4, successThreshold: 2, breakerRecoverySeconds: 60, errorRatePercent: 60, minSamples: 10 },
};

/** 校验九项可调参数落在固定范围内（全局九项 + tuningByAgent 的每个覆盖键）；
 * 返回第一条中文错误，合法返回 null。 */
export function proxySettingRangeError(settings: ProxyEngineSettings): string | null {
  const check = (tuning: ProxyTuningParams, label: string): string | null => {
    for (const [key, [min, max]] of Object.entries(PROXY_SETTING_BOUNDS) as [keyof typeof PROXY_SETTING_BOUNDS, readonly [number, number]][]) {
      const value = tuning[key];
      if (!Number.isFinite(value) || value < min || value > max) return `「${label}」的${key}需在 ${min} 到 ${max} 之间`;
    }
    return null;
  };
  const globalError = check(settings, '全局');
  if (globalError) return globalError;
  for (const [agent, tuning] of Object.entries(settings.tuningByAgent ?? {}) as [AgentId, ProxyTuningParams][]) {
    const error = tuning === undefined ? null : check({ ...tuning }, AGENT_LABELS[agent]);
    if (error) return error;
  }
  return null;
}

/** 该 Agent 的故障转移开关：按 Agent 的记录优先，缺键回落全局 failoverEnabled。 */
export function failoverEnabledFor(settings: ProxyEngineSettings, agent: AgentId): boolean {
  return settings.failoverEnabledByAgent?.[agent] ?? settings.failoverEnabled;
}

/** 该 Agent 的九项可调参数：tuningByAgent[agent] 覆盖，未覆盖的键逐项回落全局九项。
 * 各应用的默认值（PROXY_TUNING_DEFAULTS_BY_AGENT）在激活期整组回填进 tuningByAgent
 * （见 server.ts 的 backfill），因此实际取值面按 Agent 各自独立、默认值互不相同。 */
export function tuningFor(settings: ProxyEngineSettings, agent: AgentId): ProxyTuningParams {
  const override = settings.tuningByAgent?.[agent];
  return {
    maxRetries: override?.maxRetries ?? settings.maxRetries,
    firstByteTimeoutSeconds: override?.firstByteTimeoutSeconds ?? settings.firstByteTimeoutSeconds,
    streamIdleTimeoutSeconds: override?.streamIdleTimeoutSeconds ?? settings.streamIdleTimeoutSeconds,
    nonStreamingTimeoutSeconds: override?.nonStreamingTimeoutSeconds ?? settings.nonStreamingTimeoutSeconds,
    failureThreshold: override?.failureThreshold ?? settings.failureThreshold,
    successThreshold: override?.successThreshold ?? settings.successThreshold,
    breakerRecoverySeconds: override?.breakerRecoverySeconds ?? settings.breakerRecoverySeconds,
    errorRatePercent: override?.errorRatePercent ?? settings.errorRatePercent,
    minSamples: override?.minSamples ?? settings.minSamples,
  };
}

// ---------------------------------------------------------------------------
// 请求日志 / 健康（六表中的两表的共享投影；列语义见 schema.rs + usage/logger.rs）
// ---------------------------------------------------------------------------

/** request_logs 行投影；error_message 落库前按 logger.rs:17 截断 4096。
 * model = 客户端请求的模型名，outboundModel = 实际发往上游的模型名（forwarder.ts:538-539；
 * cc-switch 的 request_model/model 在本表按此命名对调）。 */
export interface RequestLogRecord {
  requestId: string;
  agent: AgentId;
  providerId: string;
  /** 落库时随行的供应商展示名（usage/request-log-provider-column）：列表按名显示，
   * 空名回落「未知供应商」，不再依赖前端按当前 Agent 池反查。 */
  providerName?: string;
  bindingId?: string;
  model?: string;
  outboundModel?: string;
  statusCode?: number;
  latencyMs?: number;
  firstTokenMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  isStreaming: boolean;
  errorMessage?: string;
  createdAt: number;
}

/** agentProxy.requestLogsIndex 快照的查询参数（全部字符串形态，snapshot parameters）。
 * 全部可选：缺省 = 全部。start/end 为 epoch 秒（usageRange 语义）。 */
export interface RequestLogsQueryParams {
  agent?: AgentId;
  provider?: string;
  model?: string;
  statusCode?: number;
  /** epoch 秒（含）；0/缺省 = 不限。 */
  start?: number;
  /** epoch 秒（含）；缺省 = 现在。 */
  end?: number;
  /** 从 1 开始；缺省 1。 */
  page?: number;
  /** 缺省 20，上限 100。 */
  pageSize?: number;
}

/** agentProxy.requestLogsIndex 快照载荷：一页日志 + 同筛选的 total（页签计数徽标用）。 */
export interface RequestLogsPage {
  logs: RequestLogRecord[];
  total: number;
  page: number;
  pageSize: number;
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
    /** 测速面板编辑模式的端点增删差量落库（EndpointSpeedTest handleSave，cc-switch
     * add/removeCustomEndpoint 的合并语义：add 并入 meta.custom_endpoints、remove 删键）。 */
    updateCustomEndpoints: 'agentProxy.updateCustomEndpoints',
  },
  /** 即时 commands（探测/测速/拉模型等外部 I/O）。 */
  commands: {
    proxyControl: 'agentProxy.proxyControl',
    /** 原子「全部回到直连」（proxy-exit-all-to-direct）：所有 route 绑定写回直连/
     * 继承后停掉路由服务（cc-switch stopWithRestore 单后端命令语义）。 */
    exitAllToDirect: 'agentProxy.exitAllToDirect',
    speedtestEndpoints: 'agentProxy.speedtestEndpoints',
    checkConnectivity: 'agentProxy.checkConnectivity',
    fetchModels: 'agentProxy.fetchModels',
    /** models.dev 全量数据（服务端 1 小时缓存；模型参数自动补全的数据源）。 */
    modelsDev: 'agentProxy.modelsDev',
  },
  /** 带参快照（request-log-server-side-query）：snapshot/observeSnapshot 的 parameters
   * 承载筛选与分页（UiRuntime.query 无参数）。 */
  snapshots: {
    overviewIndex: 'agentProxy.overviewIndex',
    requestLogsIndex: 'agentProxy.requestLogsIndex',
    /** 筛选下拉的选项池：供应商（按请求数降序+计数）与其名下模型（级联二级）。 */
    requestLogScopes: 'agentProxy.requestLogScopes',
    /** 请求详情按 requestId 单独查询（request-log-detail-drawer）。 */
    requestLogDetail: 'agentProxy.requestLogDetail',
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
  /** 路由当前命中的供应商：引擎内存指针优先（故障转移换家后随之更新），无则路由目标/队列头。 */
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
  /** 最近一次引擎热更新失败的原因（状态视图据此展示「配置热更新失败」；
   * 存在时 configRevision 不推进、引擎沿用旧运行配置。成功热更新后清除。 */
  hotUpdateError?: string;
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

/** 库里解析不出的供应商行（cc-switch unreadable 语义）：不进正常列表，只可删除。 */
export interface ProxyUnreadableEntry {
  agent: AgentId;
  /** providers 表的 id 列；record 本体解析失败时它是唯一的身份来源。 */
  id: string;
  /** 服务端解析错误原文（JSON 损坏或结构校验失败）。 */
  error: string;
}

/** agentProxy.overview 投影（proxy_config 单行 + 六表中的 providers/bindings/health）。 */
export interface ProxyOverview {
  config: ProxyEngineSettings;
  /** 三个 Agent 键恒齐备（未配置的 Agent 为空池 + 官方直连默认）。 */
  agents: Record<AgentId, ProxyAgentOverview>;
  workspaceBindings: WorkspaceBinding[];
  /** 解析不出的供应商行（正常列表不含它们；非空时通知槽逐条列出，仅给删除）。 */
  unreadable?: ProxyUnreadableEntry[];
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

/** route 绑定注入的 base URL（与 proxyRoutePrefix 一致）。host 缺省 127.0.0.1；
 * 配置了 clientHost（proxy-client-host）时注入的主机用它（cc-switch proxy_origin 同语义）。 */
export function proxyRouteUrl(port: number, bindingId: string, agent: AgentId, host?: string): string {
  return `http://${host || '127.0.0.1'}:${port}${proxyRoutePrefix(bindingId, agent)}`;
}

/** 没设连接地址时写给客户端的主机（cc-switch RoutingSection defaultClientHost）：
 * 通配监听地址回落在客户端能访问的回环名上。 */
export function defaultClientHost(listenAddress: string): string {
  if (listenAddress === '0.0.0.0') return '127.0.0.1';
  if (listenAddress === '::') return '::1';
  return listenAddress;
}

/** 监听地址校验（cc-switch RoutingSection isValidListenAddress）：
 * localhost / 0.0.0.0 / IPv4 各段 ≤255 / IPv6 字面量。 */
export function isValidListenAddress(address: string): boolean {
  if (address === 'localhost' || address === '0.0.0.0') return true;
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(address)) {
    return address.split('.').every(part => Number(part) <= 255);
  }
  if (!address.includes(':')) return false;
  try {
    new URL(`http://[${address}]/`);
    return true;
  } catch {
    return false;
  }
}

/** 校验连接地址（cc-switch isValidClientHost）：空 = 按监听地址推导；0.0.0.0 / :: 客户端连不上。 */
export function isValidClientHost(host: string): boolean {
  if (host === '') return true;
  if (host === '0.0.0.0' || host === '::') return false;
  if (/^[\d.]+$/.test(host) || host.includes(':')) return isValidListenAddress(host);
  return /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(host);
}
