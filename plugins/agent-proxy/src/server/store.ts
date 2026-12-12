/**
 * 供应商池领域服务 + durable command 注册（pkg-store 核心）。
 *
 * 编排语义对齐 cc-switch src/App.tsx:1182-1392（复制：`${originalKey}-copy` 基名、
 * -N 计数、64 字符截断、sortIndex+1 插入并后移兄弟）、dao/failover.rs:12-117
 * （队列按 COALESCE(sortIndex,999999),id ASC 排序；移出队列级联清除健康行 :107-111）、
 * schema.rs（provider_endpoints/provider_health 随供应商删除级联清理 :81-91/:245-252）。
 *
 * 写路径全部经 durableCommand（contracts.AGENT_PROXY.durableCommands 的八条）：
 * payload/result 用 zod schema，幂等回执由 kernel 按 commandId 复用；prepare 负责
 * 校验与外部预检（凭据解析），execute 只做同步事务 + 事件草稿。探测类即时命令
 * （speedtestEndpoints / checkConnectivity / fetchModels）走 context.command，
 * 结果不入账本。proxyControl（启停）属引擎模块，由总装注册。
 *
 * 红线：明文 API Key 永不入插件表——saveProvider 对已知 Key 落点（env.ANTHROPIC_*、
 * env.GEMINI/CODEX_API_KEY、auth.OPENAI_API_KEY、顶层 apiKey、Codex TOML
 * experimental_bearer_token）做占位符/模板白名单校验，命中真值即拒绝
 * （PLAINTEXT_KEY_FORBIDDEN）；记录里只允许 apiKeyRef 指向凭据托管。
 */
import { AorkError } from '@aork/sdk';
import type { BackgroundTransactions, BrowserEventDraft, ReadSnapshot, ServerPluginContext, SyncTransaction } from '@aork/sdk/server';
import { z } from 'zod';
import { AGENT_IDS, AGENT_PROXY, PROXY_AUTH_PLACEHOLDER, isAgentId, proxySettingRangeError } from '../contracts.js';
import type { AgentId, EffectiveBinding, ProxyEngineSettings } from '../contracts.js';
import { agentProxyRepository, defaultProxySettings, providerRecordRuntimeSchema, providerRecordSchema } from '../persistence/repository.js';
import type { AgentProxyRepository, EndpointRow, RawBindingRow } from '../persistence/repository.js';
import type { CustomEndpoint, Provider } from '../shared/types.js';
import { generateUUID } from '../shared/providerConfigUtils.js';
import { deepClone } from '../shared/deepClone.js';
import { extractCodexExperimentalBearerToken } from '../shared/codex/toml.js';
import { supportsFailover } from '../shared/providerCapabilities.js';
import { createBindingService, GLOBAL_WORKSPACE_ID, type BindingService, type WorkspaceBindingInput } from './bindings.js';
import { createCredentialResolver, type CredentialResolver } from './credentials.js';
import { createHealthTracker, type HealthTracker } from './health.js';
import { createRequestLogStore, requestLogRecordSchema, type RequestLogStore } from './logs.js';
import { parseUpstreamProxyUrl } from './proxy/upstream.js';
import { runSpeedtest } from './speedtest.js';
import { checkProviderConnectivity } from './streamCheck.js';
import { fetchModels, fetchModelsDev, fetchModelsForProvider } from './modelFetch.js';

export const agentIdSchema = z.enum(AGENT_IDS);

/** 故障转移九项可调参数（contracts.ProxyTuningParams；tuningByAgent 的每个键是它的 partial）。 */
export const proxyTuningParamsSchema = z.object({
  maxRetries: z.number().int(),
  firstByteTimeoutSeconds: z.number().int(),
  streamIdleTimeoutSeconds: z.number().int(),
  nonStreamingTimeoutSeconds: z.number().int(),
  failureThreshold: z.number().int(),
  successThreshold: z.number().int(),
  breakerRecoverySeconds: z.number().int(),
  errorRatePercent: z.number(),
  minSamples: z.number().int(),
}).strict();

// ---------------------------------------------------------------------------
// payload / result / event schemas（总装的 server.ts 与客户端可按需引用）
// ---------------------------------------------------------------------------

/** saveProvider：UI（useProviderActions.SaveProviderPayload）会附带预设来源与原 id，
 * 服务端只消费 agent/provider，其余字段原样接受以保持同一 payload 可幂等重放。 */
export const saveProviderPayloadSchema = z.object({
  agent: agentIdSchema,
  provider: providerRecordSchema,
  originalId: z.string().min(1).max(200).optional(),
  presetId: z.string().min(1).max(200).optional(),
  presetCategory: z.string().max(64).optional(),
}).strict();
/**
 * copyProvider 的两种负载形态（总装统一）：
 * - UI 形态（useProviderActions.copyProvider）：客户端已按 cc-switch 编排算好
 *   `{agent, provider(副本行), sourceId, sortIndexUpdates}`；
 * - 服务端编排形态：只给 `{providerId}`，由 prepare 在服务端派生副本。
 */
export const copyProviderPayloadSchema = z.object({
  providerId: z.string().min(1).max(200).optional(),
  agent: agentIdSchema.optional(),
  provider: providerRecordSchema.optional(),
  sourceId: z.string().min(1).max(200).optional(),
  sortIndexUpdates: z.array(z.object({ id: z.string().min(1).max(200), sortIndex: z.number().int().nonnegative() }).strict()).max(500).optional(),
}).strict().refine(value => value.providerId !== undefined || value.provider !== undefined, { message: 'copyProvider 需要 providerId 或 provider 副本行' });
export const deleteProviderPayloadSchema = z.object({
  providerId: z.string().min(1).max(200),
  /** UI 侧附带 agent 便于幂等重放；服务端以 providerId 为唯一键。 */
  agent: agentIdSchema.optional(),
}).strict();
/** reorderProviders：UI 形态是完整顺序 updates，服务端编排形态是 orderedIds。 */
export const reorderProvidersPayloadSchema = z.object({
  agent: agentIdSchema,
  orderedIds: z.array(z.string().min(1).max(200)).optional(),
  updates: z.array(z.object({ id: z.string().min(1).max(200), sortIndex: z.number().int().nonnegative() }).strict()).optional(),
}).strict().refine(value => value.orderedIds !== undefined || value.updates !== undefined, { message: 'reorderProviders 需要 orderedIds 或 updates' });
export const switchProviderPayloadSchema = z.object({
  agent: agentIdSchema,
  mode: z.enum(['provider', 'route']),
  /** null = 全局默认回到「直连官方」（RoutingSection.exitAllToDirect 语义）。 */
  providerId: z.string().min(1).max(200).nullable().optional(),
}).strict();
export const setFailoverQueuePayloadSchema = z.object({ agent: agentIdSchema, providerIds: z.array(z.string().min(1).max(200)).max(200) }).strict();
/** updateCustomEndpoints：测速面板编辑模式的端点增删差量（cc-switch add/removeCustomEndpoint）。 */
export const updateCustomEndpointsPayloadSchema = z.object({
  agent: agentIdSchema,
  providerId: z.string().min(1).max(200),
  add: z.array(z.string().min(1).max(2048)).max(64),
  remove: z.array(z.string().min(1).max(2048)).max(64),
}).strict();
export const setWorkspaceBindingPayloadSchema = z.object({
  workspaceId: z.uuid().optional(),
  agent: agentIdSchema,
  mode: z.enum(['inherit', 'provider', 'route']),
  providerId: z.string().min(1).max(200).optional(),
}).strict();
export const proxySettingsSchema = z.object({
  listenAddress: z.string().min(1).max(45),
  listenPort: z.number().int().min(0).max(65535),
  loggingEnabled: z.boolean(),
  failoverEnabled: z.boolean(),
  /** 按 Agent 的故障转移开关（contracts.failoverEnabledFor：缺键回落 failoverEnabled）。 */
  failoverEnabledByAgent: z.object({
    claude: z.boolean().optional(),
    codex: z.boolean().optional(),
    gemini: z.boolean().optional(),
  }).strict().optional(),
  /** 按 Agent 的九项覆盖（contracts.tuningFor：缺键逐项回落全局九项）。 */
  tuningByAgent: z.object({
    claude: proxyTuningParamsSchema.partial().optional(),
    codex: proxyTuningParamsSchema.partial().optional(),
    gemini: proxyTuningParamsSchema.partial().optional(),
  }).strict().optional(),
  maxRetries: z.number().int(),
  firstByteTimeoutSeconds: z.number().int(),
  streamIdleTimeoutSeconds: z.number().int(),
  nonStreamingTimeoutSeconds: z.number().int(),
  failureThreshold: z.number().int(),
  successThreshold: z.number().int(),
  breakerRecoverySeconds: z.number().int(),
  errorRatePercent: z.number(),
  minSamples: z.number().int(),
  /** 写给客户端的代理主机（proxy-client-host；空串/null = 按监听地址推导）。 */
  clientHost: z.string().max(253).nullable().optional(),
  upstreamProxyUrl: z.string().max(2048).nullable().optional(),
}).strict();
export const proxySettingsPatchSchema = proxySettingsSchema.partial();
/**
 * updateProxyConfig 的三种负载形态（总装统一，模块 notes 的唯一硬冲突）：
 * - `{settings: partial}` / `{patch: partial}`：补丁，深合并到当前行（useProviderActions）；
 * - 完整 ProxyEngineSettings 行（AgentProxySettings.updateSettings）：整行替换——
 *   upstreamProxyUrl 键缺席 = 清空（UI 删除空串键的清空语义）。
 */
export const updateProxyConfigPayloadSchema = z.union([
  z.object({ settings: proxySettingsPatchSchema }).strict(),
  z.object({ patch: proxySettingsPatchSchema }).strict(),
  proxySettingsSchema,
]);
/** updateProxyConfig 归一后的补丁（payload schema 的 union 各分支归一到 patch 形态）。 */
export type ProxySettingsPatch = z.infer<typeof proxySettingsPatchSchema>;
/** updateProxyConfig 负载的归一产物：patch + 是否整行替换。 */
export interface NormalizedProxyConfigUpdate {
  patch: ProxySettingsPatch;
  replace: boolean;
}
export function normalizeProxyConfigUpdate(payload: unknown): NormalizedProxyConfigUpdate {
  const parsed = updateProxyConfigPayloadSchema.parse(payload);
  if (typeof parsed === 'object' && parsed !== null && 'settings' in parsed) return { patch: parsed.settings, replace: false };
  if (typeof parsed === 'object' && parsed !== null && 'patch' in parsed) return { patch: parsed.patch, replace: false };
  return { patch: parsed, replace: true };
}

export const endpointLatencySchema = z.object({
  url: z.string(),
  latency: z.number().int().nonnegative().optional(),
  status: z.number().int().min(0).max(599).optional(),
  error: z.string().max(4096).optional(),
}).strict();
export const streamCheckResultSchema = z.object({
  status: z.enum(['operational', 'degraded', 'failed']),
  success: z.boolean(),
  message: z.string().max(4096),
  responseTimeMs: z.number().int().nonnegative().optional(),
  httpStatus: z.number().int().min(0).max(599).optional(),
  testedAt: z.number().int(),
  retryCount: z.number().int().nonnegative(),
  errorKind: z.enum(['timeout', 'dns', 'refused', 'tls', 'other']).optional(),
}).strict();
export const fetchedModelSchema = z.object({ id: z.string().min(1).max(256), ownedBy: z.string().max(256).nullable() }).passthrough();

/** copyProvider 负载（copyProviderPayloadSchema 的解析产物）。 */
export type CopyProviderPayload = z.infer<typeof copyProviderPayloadSchema>;
/** reorderProviders 的顺序描述：orderedIds（服务端派生 sortIndex）或现成 updates（UI）。 */
export interface ReorderOrderInput {
  orderedIds?: readonly string[];
  updates?: ReadonlyArray<{ id: string; sortIndex: number }>;
}

/** 事件 payload 契约（注册表内的 events 与引擎内部 publishEvents 共用）。 */
export const agentProxyEventContracts = {
  [AGENT_PROXY.events.providersChanged]: { version: 1, payload: z.object({ agent: agentIdSchema }).strict() },
  [AGENT_PROXY.events.bindingsChanged]: { version: 1, payload: z.object({ agent: agentIdSchema, workspaceId: z.string().optional() }).strict() },
  [AGENT_PROXY.events.providerSwitched]: { version: 1, payload: z.object({ agent: agentIdSchema, mode: z.enum(['provider', 'route']), providerId: z.string().optional() }).strict() },
  [AGENT_PROXY.events.proxyStateChanged]: { version: 1, payload: proxySettingsSchema },
  [AGENT_PROXY.events.requestLogged]: { version: 1, payload: requestLogRecordSchema },
} as const;

// ---------------------------------------------------------------------------
// 明文 Key 防线（红线：明文永不入插件表）
// ---------------------------------------------------------------------------

const PLAINTEXT_KEY_LOCATIONS: ReadonlyArray<{ label: string; read: (settings: Record<string, unknown>) => unknown }> = [
  { label: 'apiKey', read: settings => settings['apiKey'] },
  { label: 'env.ANTHROPIC_AUTH_TOKEN', read: settings => envOf(settings)['ANTHROPIC_AUTH_TOKEN'] },
  { label: 'env.ANTHROPIC_API_KEY', read: settings => envOf(settings)['ANTHROPIC_API_KEY'] },
  { label: 'env.GEMINI_API_KEY', read: settings => envOf(settings)['GEMINI_API_KEY'] },
  { label: 'env.CODEX_API_KEY', read: settings => envOf(settings)['CODEX_API_KEY'] },
  { label: 'env.AWS_BEARER_TOKEN_BEDROCK', read: settings => envOf(settings)['AWS_BEARER_TOKEN_BEDROCK'] },
  { label: 'auth.OPENAI_API_KEY', read: settings => objectOf(settings['auth'])['OPENAI_API_KEY'] },
];

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function envOf(settings: Record<string, unknown>): Record<string, unknown> {
  return objectOf(settings['env']);
}

/** 空串、`${...}` 模板占位符、PROXY_MANAGED 占位符之外的字符串都视为明文真值。 */
function isPlaintextSecret(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed === PROXY_AUTH_PLACEHOLDER) return false;
  if (/^\$\{[^}]+\}$/.test(trimmed)) return false;
  return true;
}

/** saveProvider 红线校验：已知 Key 落点出现真值即拒绝（含 Codex TOML 内嵌 token）。 */
function assertNoPlaintextKey(provider: Provider): void {
  const settings = objectOf(provider.settingsConfig);
  for (const location of PLAINTEXT_KEY_LOCATIONS) {
    const value = location.read(settings);
    if (isPlaintextSecret(value)) {
      throw new AorkError('PLAINTEXT_KEY_FORBIDDEN', `检测到明文 API Key（${location.label}）。明文 Key 只能保存在凭据托管：请在表单的 API Key 字段保存，配置里只允许留空、\${...} 模板占位符或 ${PROXY_AUTH_PLACEHOLDER}`, 400);
    }
  }
  const config = settings['config'];
  if (typeof config === 'string') {
    const token = extractCodexExperimentalBearerToken(config);
    if (token && isPlaintextSecret(token)) {
      throw new AorkError('PLAINTEXT_KEY_FORBIDDEN', '检测到 Codex TOML 内嵌的 experimental_bearer_token 明文 Key。请把 Key 保存到凭据托管（表单的 API Key 字段），TOML 里只允许留空或模板占位符', 400);
    }
  }
}

// ---------------------------------------------------------------------------
// 复制编排（App.tsx:1182-1197 generateUniqueProviderCopyKey + :1349-1359 截断）
// ---------------------------------------------------------------------------

/** cc-switch 后端供应商 id 上限（复制基名截断口径，App.tsx:1350-1354）。 */
const PROVIDER_ID_MAX_LENGTH = 64;
const COPY_SUFFIX_BUDGET = '-copy-999'.length;

/** 生成唯一的 `-copy` / `-copy-N` id：先按 64 字符预算截断基名，再计数避让。 */
export function generateUniqueProviderCopyId(originalId: string, existingIds: readonly string[]): string {
  const base = originalId.slice(0, PROVIDER_ID_MAX_LENGTH - COPY_SUFFIX_BUDGET);
  let candidate = `${base}-copy`;
  let counter = 2;
  while (existingIds.includes(candidate)) {
    candidate = `${base}-copy-${counter}`;
    counter += 1;
  }
  return candidate;
}

/** 服务端派生副本行（App.tsx:1182-1392 编排）：唯一 id、name 加 copy、
 * 不带凭据引用、不继承队列席位、sortIndex 插到原位后一格。 */
function deriveProviderCopy(agent: AgentId, original: Provider, siblings: readonly Provider[], endpointRows: readonly EndpointRow[]): CopyProviderPrepared {
  const newId = generateUniqueProviderCopyId(original.id, siblings.map(provider => provider.id));
  const copy: Provider = { ...deepClone(original), id: newId, name: `${original.name} copy`, createdAt: Date.now(), inFailoverQueue: false };
  delete copy.apiKeyRef;
  const shifts = deriveCopyShifts(original, siblings, copy);
  return { agent, provider: copy, endpointRows: [...endpointRows], shifts };
}

/** 原位插入的插槽腾挪：sortIndex ≥ 插入位的兄弟后移一位（App.tsx:1363-1389）。 */
function deriveCopyShifts(original: Provider | undefined, siblings: readonly Provider[], copy: Provider): Array<{ id: string; sortIndex: number }> {
  const shifts: Array<{ id: string; sortIndex: number }> = [];
  if (original === undefined || copy.sortIndex === undefined || original.sortIndex === undefined || original.id === copy.id) return shifts;
  const insertIndex = copy.sortIndex;
  for (const sibling of siblings) {
    if (sibling.id === original.id || sibling.id === copy.id) continue;
    if (sibling.sortIndex === undefined || sibling.sortIndex < insertIndex) continue;
    shifts.push({ id: sibling.id, sortIndex: sibling.sortIndex + 1 });
  }
  return shifts;
}

/** 副本行 meta.custom_endpoints → provider_endpoints 行（schema.rs:81-91 随行复制）。 */
function endpointRowsFromMeta(provider: Provider): EndpointRow[] {
  const desired = objectOf(objectOf(provider.meta)['custom_endpoints']) as Record<string, CustomEndpoint>;
  const rows: EndpointRow[] = [];
  for (const [url, endpoint] of Object.entries(desired)) {
    if (!/^https?:\/\//i.test(url)) continue;
    const row: EndpointRow = { url, addedAt: typeof endpoint?.addedAt === 'number' && endpoint.addedAt > 0 ? endpoint.addedAt : Date.now() };
    if (typeof endpoint?.lastUsed === 'number' && endpoint.lastUsed > 0) row.lastUsed = endpoint.lastUsed;
    rows.push(row);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// store 工厂
// ---------------------------------------------------------------------------

export interface SaveProviderPrepared {
  agent: AgentId;
  provider: Provider;
  isUpdate: boolean;
}

/** updateCustomEndpoints 的预检产物：归一后的端点增删差量与合并结果。 */
export interface UpdateCustomEndpointsPrepared {
  agent: AgentId;
  providerId: string;
  /** 新的 meta.custom_endpoints 全量（合并 add / 去除 remove 后）。 */
  customEndpoints: Record<string, CustomEndpoint>;
}

export interface CopyProviderPrepared {
  agent: AgentId;
  provider: Provider;
  endpointRows: EndpointRow[];
  /** 同 agent 内 sortIndex >= 插入位的兄弟供应商后移一位（App.tsx:1363-1389）。 */
  shifts: Array<{ id: string; sortIndex: number }>;
}

export interface DeleteProviderPrepared {
  agent: AgentId;
  providerId: string;
  providerName: string;
}

export interface ReorderProvidersPrepared {
  agent: AgentId;
  updates: Array<{ id: string; sortIndex: number }>;
}

export interface SetFailoverQueuePrepared {
  agent: AgentId;
  providerIds: string[];
  /** 移出队列的供应商：级联清除健康行（failover.rs:107-111）。 */
  removedIds: string[];
  /** 按 providerIds 顺序为队列成员写回的 sortIndex（槽位互不相同，非成员不动；
   * queue-order-persistence：上移/下移后顺序持久化，引擎候选链与 P 序号随之生效）。 */
  sortUpdates: Array<{ id: string; sortIndex: number }>;
}

export interface UpdateProxyConfigPrepared {
  settings: ProxyEngineSettings;
  /** true = 负载是完整行（整行替换，upstreamProxyUrl 键缺席 = 清空）。 */
  replace: boolean;
}

export interface AgentProxyStore {
  readonly repository: AgentProxyRepository;
  readonly credentials: CredentialResolver;
  readonly bindings: BindingService;
  readonly health: HealthTracker;
  readonly logs: RequestLogStore;
  /** 引擎/控制器的自主写入通道（非命令路径）。 */
  readonly transactions: BackgroundTransactions;

  // ---- 读 ----
  providers(agent?: AgentId, tx?: ReadSnapshot): Provider[];
  /** providers 行原样读取（不 parse）：overview 投影把解析失败的行分流为 unreadable。 */
  providersRawByAgent(agent: AgentId, tx?: ReadSnapshot): Array<{ id: string; record: string }>;
  provider(providerId: string, tx?: ReadSnapshot): { agent: AgentId; provider: Provider } | undefined;
  /** 故障转移队列：inFailoverQueue 按 COALESCE(sortIndex,999999),id ASC（failover.rs:35）。 */
  failoverQueue(agent: AgentId, tx?: ReadSnapshot): Provider[];
  queueHead(agent: AgentId, tx?: ReadSnapshot): Provider | undefined;
  proxySettings(tx?: ReadSnapshot): ProxyEngineSettings;
  endpoints(providerId: string, tx?: ReadSnapshot): EndpointRow[];
  resolveEffective(workspaceId: string, agent: AgentId, tx?: ReadSnapshot): EffectiveBinding;
  bindingReferencesOf(providerId: string, tx?: ReadSnapshot): Array<{ workspaceId: string; agent: AgentId; isGlobal: boolean }>;

  // ---- 写（供 durable execute 传入事务；引擎路径用 transactions 自包） ----
  saveProviderInTx(tx: SyncTransaction, prepared: SaveProviderPrepared): Provider;
  copyProviderInTx(tx: SyncTransaction, prepared: CopyProviderPrepared): Provider;
  deleteProviderInTx(tx: SyncTransaction, prepared: DeleteProviderPrepared): void;
  reorderProvidersInTx(tx: SyncTransaction, prepared: ReorderProvidersPrepared): void;
  setFailoverQueueInTx(tx: SyncTransaction, prepared: SetFailoverQueuePrepared): void;
  updateProxyConfigInTx(tx: SyncTransaction, prepared: UpdateProxyConfigPrepared): void;
  updateCustomEndpointsInTx(tx: SyncTransaction, prepared: UpdateCustomEndpointsPrepared): Provider;

  // ---- prepare（校验 + 预检，无事务） ----
  prepareSaveProvider(agent: AgentId, provider: Provider): SaveProviderPrepared;
  /** 接受两种负载：UI 编排形态（带副本行）与服务端编排形态（providerId）。 */
  prepareCopyProvider(input: CopyProviderPayload): CopyProviderPrepared;
  prepareDeleteProvider(providerId: string): DeleteProviderPrepared;
  prepareReorderProviders(agent: AgentId, order: ReorderOrderInput): ReorderProvidersPrepared;
  prepareSetFailoverQueue(agent: AgentId, providerIds: string[]): SetFailoverQueuePrepared;
  prepareUpdateProxyConfig(patch: ProxySettingsPatch, replace?: boolean): UpdateProxyConfigPrepared;
  prepareUpdateCustomEndpoints(agent: AgentId, providerId: string, add: readonly string[], remove: readonly string[]): UpdateCustomEndpointsPrepared;
  prepareBinding(input: WorkspaceBindingInput): ReturnType<BindingService['prepareBinding']>;

  // ---- 引擎/控制路径的便捷写（自带事务） ----
  saveProxySettings(settings: ProxyEngineSettings): void;
  touchProviderEndpoint(providerId: string, url: string, at?: number): void;
}

export function createAgentProxyStore(context: ServerPluginContext): AgentProxyStore {
  const repository = agentProxyRepository(context.repository);
  const credentials = createCredentialResolver(context);
  const health = createHealthTracker({ repository, transactions: context.transactions });
  const logs = createRequestLogStore({ repository, transactions: context.transactions });

  function loadProvider(agent: AgentId, providerId: string): Provider | undefined {
    const row = repository.provider(providerId);
    if (!row || row.agent !== agent) return undefined;
    return row.provider;
  }

  function requireProvider(providerId: string): { agent: AgentId; provider: Provider } {
    const row = repository.provider(providerId);
    if (!row) throw new AorkError('PROVIDER_UNAVAILABLE', '供应商不存在或已被删除', 404);
    return row;
  }

  const bindings = createBindingService({
    repository,
    credentials,
    loadProvider,
    queueHead: agent => store.queueHead(agent),
  });

  function compareFailoverOrder(a: Provider, b: Provider): number {
    // COALESCE(sort_index, 999999), id ASC（dao/failover.rs:35）。
    const aIndex = a.sortIndex ?? 999999;
    const bIndex = b.sortIndex ?? 999999;
    if (aIndex !== bIndex) return aIndex - bIndex;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  }

  /** 把 record.meta.custom_endpoints 同步进 provider_endpoints 表（schema.rs:81-91）。 */
  function syncEndpointsFromMeta(tx: SyncTransaction, providerId: string, provider: Provider): void {
    const desired = objectOf(objectOf(provider.meta)['custom_endpoints']) as Record<string, CustomEndpoint>;
    const desiredUrls = new Set(Object.keys(desired));
    for (const row of repository.endpoints(providerId, tx)) {
      if (!desiredUrls.has(row.url)) repository.deleteEndpoint(tx, providerId, row.url);
    }
    const now = Date.now();
    for (const [url, endpoint] of Object.entries(desired)) {
      if (!/^https?:\/\//i.test(url)) continue;
      const addedAt = typeof endpoint?.addedAt === 'number' && endpoint.addedAt > 0 ? endpoint.addedAt : now;
      const row: EndpointRow = { url, addedAt };
      if (typeof endpoint?.lastUsed === 'number' && endpoint.lastUsed > 0) row.lastUsed = endpoint.lastUsed;
      repository.insertEndpoint(tx, providerId, row);
    }
  }

  const store: AgentProxyStore = {
    repository,
    credentials,
    bindings,
    health,
    logs,
    transactions: context.transactions,

    providers(agent, tx) {
      return agent === undefined ? repository.providers(tx) : repository.providersByAgent(agent, tx);
    },
    providersRawByAgent(agent, tx) {
      return repository.providersRawByAgent(agent, tx);
    },
    provider(providerId, tx) {
      return repository.provider(providerId, tx);
    },
    failoverQueue(agent, tx) {
      return repository.providersByAgent(agent, tx)
        .filter(provider => provider.inFailoverQueue === true)
        .sort(compareFailoverOrder);
    },
    queueHead(agent, tx) {
      return store.failoverQueue(agent, tx)[0];
    },
    proxySettings(tx) {
      return repository.proxyConfig(tx) ?? defaultProxySettings();
    },
    endpoints(providerId, tx) {
      return repository.endpoints(providerId, tx);
    },
    resolveEffective(workspaceId, agent, tx) {
      return bindings.resolveEffective(workspaceId, agent, tx);
    },
    bindingReferencesOf(providerId, tx) {
      // 两枚指针（binding-two-pointers）都算引用：直连那家（directProviderId）与
      // 路由目标（routeProviderId）被引用的供应商同样不可删除（cc-switch 删除保护：
      // 「退出路由后会回到这家，所以不能删除」），不能只看生效镜像列。
      return repository.bindings(tx)
        .filter((row): row is RawBindingRow & { agent: AgentId } =>
          (row.mode === 'provider' || row.mode === 'route')
          && (row.providerId === providerId || row.directProviderId === providerId || row.routeProviderId === providerId)
          && isAgentId(row.agent))
        .map(row => ({ workspaceId: row.workspaceId, agent: row.agent, isGlobal: row.workspaceId === GLOBAL_WORKSPACE_ID }));
    },

    prepareSaveProvider(agent, provider) {
      // 记录里绝不允许明文 Key（红线）；apiKeyRef 若存在则预检可解密（归属粒度 = Agent id）。
      assertNoPlaintextKey(provider);
      if (provider.apiKeyRef) credentials.resolveKey(provider.apiKeyRef, agent);
      const existing = repository.provider(provider.id);
      if (existing && existing.agent !== agent) {
        throw new AorkError('PROVIDER_ID_CONFLICT', `供应商 id「${provider.id}」已被 ${existing.agent} 的供应商占用；请重新生成`, 409);
      }
      // createdAt 兜底；sortIndex 未给的追加到尾部（落表顺序即展示顺序）。
      const record: Provider = { ...provider, ...(provider.createdAt === undefined ? { createdAt: Date.now() } : {}) };
      return { agent, provider: record, isUpdate: existing !== undefined && existing.agent === agent };
    },
    prepareCopyProvider(input) {
      if (input.provider === undefined) {
        // 服务端编排形态：按 id 派生副本（App.tsx:1182-1392 编排的服务端执行版）。
        const original = requireProvider(input.providerId ?? input.sourceId ?? '');
        const derived = deriveProviderCopy(original.agent, original.provider, repository.providersByAgent(original.agent), repository.endpoints(original.provider.id));
        return derived;
      }
      // UI 编排形态：副本行与插槽腾挪由客户端按 App.tsx 编排算好，这里只做校验。
      const copy: Provider = providerRecordRuntimeSchema.parse(input.provider);
      assertNoPlaintextKey(copy);
      // 副本永不继承凭据（凭据托管按 providerId 绑定），也不继承队列席位。
      delete copy.apiKeyRef;
      const agent = input.agent ?? (input.sourceId !== undefined ? repository.provider(input.sourceId)?.agent : undefined);
      if (agent === undefined) {
        throw new AorkError('PROVIDER_UNAVAILABLE', '复制来源供应商不存在或已被删除', 404);
      }
      if (repository.provider(copy.id) !== undefined) {
        throw new AorkError('PROVIDER_ID_CONFLICT', `供应商 id「${copy.id}」已存在；请重新生成`, 409);
      }
      if (copy.createdAt === undefined) copy.createdAt = Date.now();
      if (copy.inFailoverQueue !== false) copy.inFailoverQueue = false;
      const originalRow = input.sourceId !== undefined ? repository.provider(input.sourceId) : undefined;
      const shifts = input.sortIndexUpdates !== undefined
        ? input.sortIndexUpdates.map(update => ({ id: update.id, sortIndex: update.sortIndex }))
        : deriveCopyShifts(originalRow?.agent === agent ? originalRow.provider : undefined, repository.providersByAgent(agent), copy);
      return {
        agent,
        provider: copy,
        endpointRows: endpointRowsFromMeta(copy),
        shifts,
      };
    },
    prepareDeleteProvider(providerId) {
      // 损坏行（overview.unreadable）：正常解析抛 RECORD_CORRUPT 时降级用行身份宽松预检，
      // 仍允许删除（cc UnreadableEntriesNotice 同语义：读不出的条目也要能删）；生效中的行照旧拒绝。
      let original: { agent: AgentId; provider: Provider };
      try {
        original = requireProvider(providerId);
      } catch (failure) {
        const row = repository.providerRowById(providerId);
        if (!row) throw failure;
        const references = store.bindingReferencesOf(providerId);
        if (references.length > 0) {
          throw new AorkError('PROVIDER_IN_USE', `供应商「${providerId}」仍在生效中（${references.length} 条绑定）。请先切换其它供应商或恢复「继承全局」后再删除`, 409);
        }
        return { agent: row.agent, providerId, providerName: providerId };
      }
      const references = store.bindingReferencesOf(providerId);
      if (references.length > 0) {
        const labels = references.map(reference => reference.isGlobal ? `${reference.agent} 全局默认绑定` : `工作区 ${reference.workspaceId}（${reference.agent}）`);
        throw new AorkError('PROVIDER_IN_USE', `供应商「${original.provider.name}」仍在生效中（${labels.join('、')}）。请先切换其它供应商或恢复「继承全局」后再删除`, 409);
      }
      return { agent: original.agent, providerId: original.provider.id, providerName: original.provider.name };
    },
    prepareReorderProviders(agent, order) {
      const providers = repository.providersByAgent(agent);
      const byId = new Map(providers.map(provider => [provider.id, provider]));
      // UI 形态直接给现成 updates（拖拽结果）；orderedIds 形态按下标派生 sortIndex。
      const orderedIds = order.orderedIds ?? (order.updates !== undefined ? [...order.updates].sort((a, b) => a.sortIndex - b.sortIndex).map(update => update.id) : []);
      const seen = new Set<string>();
      for (const id of orderedIds) {
        if (!byId.has(id)) throw new AorkError('PROVIDER_UNAVAILABLE', `排序列表里的供应商不存在：${id}`, 404);
        if (seen.has(id)) throw new AorkError('REORDER_DUPLICATE', `排序列表里的供应商重复：${id}`, 400);
        seen.add(id);
      }
      for (const provider of providers) {
        if (!seen.has(provider.id)) throw new AorkError('REORDER_INCOMPLETE', `排序列表缺少供应商：${provider.name}（${provider.id}）；请提交该供应商的完整顺序`, 400);
      }
      const updates = order.updates !== undefined
        ? order.updates.map(update => ({ id: update.id, sortIndex: update.sortIndex }))
        : orderedIds.map((id, index) => ({ id, sortIndex: index }));
      return { agent, updates };
    },
    prepareSetFailoverQueue(agent, providerIds) {
      const providers = repository.providersByAgent(agent);
      const byId = new Map(providers.map(provider => [provider.id, provider]));
      for (const id of providerIds) {
        const provider = byId.get(id);
        if (!provider) throw new AorkError('PROVIDER_UNAVAILABLE', `故障转移队列里的供应商不存在：${id}`, 404);
        if (!supportsFailover(agent, provider)) {
          throw new AorkError('FAILOVER_UNSUPPORTED', `供应商「${provider.name}」使用自身登录态，不能加入故障转移队列`, 409);
        }
      }
      const nextSet = new Set(providerIds);
      const removedIds = providers
        .filter(provider => provider.inFailoverQueue === true && !nextSet.has(provider.id))
        .map(provider => provider.id);
      // 队列顺序持久化（cc-switch SwitchModePanel.queueMove → updateSortOrder 语义）：
      // 收集队列成员现占的槽位（sortIndex ?? 999999，去重递增），按新顺序重新分配——
      // 上移/下移后 sortIndex 真的被写回，P 序号与引擎候选链随之生效；非成员不动。
      const slots = [...new Set(
        providerIds.map(id => byId.get(id)?.sortIndex ?? 999999),
      )].sort((a, b) => a - b);
      for (let i = 1; i < slots.length; i++) {
        const current = slots[i]!;
        const previous = slots[i - 1]!;
        if (current <= previous) slots[i] = previous + 1;
      }
      const sortUpdates = providerIds.map((id, index) => ({ id, sortIndex: slots[index] ?? index }));
      return { agent, providerIds: [...providerIds], removedIds, sortUpdates };
    },
    prepareUpdateCustomEndpoints(agent, providerId, add, remove) {
      const row = requireProvider(providerId);
      if (row.agent !== agent) {
        throw new AorkError('PROVIDER_UNAVAILABLE', '供应商不存在或已被删除', 404);
      }
      const provider = row.provider;
      const normalizeUrl = (raw: string): string => raw.trim().replace(/\/+$/, '');
      const existing = objectOf(objectOf(provider.meta)['custom_endpoints']) as Record<string, CustomEndpoint>;
      const merged: Record<string, CustomEndpoint> = { ...existing };
      const now = Date.now();
      for (const raw of add) {
        const url = normalizeUrl(raw);
        if (!url || !/^https?:\/\//i.test(url) || url in merged) continue;
        merged[url] = { url, addedAt: now };
      }
      for (const raw of remove) {
        const url = normalizeUrl(raw);
        if (url in merged) delete merged[url];
      }
      return { agent, providerId, customEndpoints: merged };
    },
    prepareUpdateProxyConfig(patch: ProxySettingsPatch, replace = false) {
      const current = store.proxySettings();
      const merged: ProxyEngineSettings = replace ? { ...defaultProxySettings() } : { ...current };
      for (const [key, value] of Object.entries(patch) as Array<[keyof ProxyEngineSettings, unknown]>) {
        if (value === undefined) continue;
        if (value === null) {
          if (key === 'upstreamProxyUrl') delete merged.upstreamProxyUrl;
          continue;
        }
        Object.assign(merged, { [key]: value });
      }
      const rangeError = proxySettingRangeError(merged);
      if (rangeError) throw new AorkError('PROXY_SETTINGS_INVALID', rangeError, 400);
      // 上游出站代理在入库前先校验可构建（cc-switch global_proxy.rs:63-64 validate_proxy 语义）：
      // 空串 = 清除（直连）；非法值当场拒存，而不是等引擎下次启动 new UpstreamDispatcher 才抛。
      if (merged.upstreamProxyUrl !== undefined) {
        if (!merged.upstreamProxyUrl.trim()) delete merged.upstreamProxyUrl;
        else {
          try {
            parseUpstreamProxyUrl(merged.upstreamProxyUrl);
          } catch (failure) {
            throw new AorkError('PROXY_SETTINGS_INVALID', failure instanceof Error ? failure.message : '上游出站代理 URL 无效', 400);
          }
        }
      }
      if (!/^[0-9a-fA-F.:]{1,45}$/.test(merged.listenAddress)) {
        throw new AorkError('PROXY_SETTINGS_INVALID', '监听地址需为 IPv4 / IPv6 / 主机名（不含协议）', 400);
      }
      if (merged.listenPort !== 0 && (merged.listenPort < 1024 || merged.listenPort > 65535)) {
        throw new AorkError('PROXY_SETTINGS_INVALID', '监听端口需为 0（动态分配）或 1024-65535', 400);
      }
      // 连接地址（proxy-client-host）：空串 = 清空（按监听地址推导）；只收主机名/IP 形态。
      if (merged.clientHost !== undefined) {
        if (!merged.clientHost.trim()) delete merged.clientHost;
        else if (!/^[0-9a-zA-Z.:[\]-]{1,253}$/.test(merged.clientHost.trim())) {
          throw new AorkError('PROXY_SETTINGS_INVALID', '连接地址需为客户端能访问到的 IP 地址或主机名', 400);
        }
      }
      return { settings: merged, replace };
    },
    prepareBinding(input) {
      return bindings.prepareBinding(input);
    },

    saveProviderInTx(tx, prepared) {
      if (prepared.isUpdate) repository.updateProvider(tx, prepared.agent, prepared.provider);
      else repository.insertProvider(tx, prepared.agent, prepared.provider);
      syncEndpointsFromMeta(tx, prepared.provider.id, prepared.provider);
      return prepared.provider;
    },
    copyProviderInTx(tx, prepared) {
      // 先后移兄弟（App.tsx:1363-1389 先 updateSortOrder 再 addProvider）。
      for (const shift of prepared.shifts) repository.updateProviderSortIndex(tx, shift.id, shift.sortIndex);
      repository.insertProvider(tx, prepared.agent, prepared.provider);
      for (const row of prepared.endpointRows) repository.insertEndpoint(tx, prepared.provider.id, row);
      return prepared.provider;
    },
    deleteProviderInTx(tx, prepared) {
      // 级联清理端点与健康行（schema.rs:87/:251 ON DELETE CASCADE）；request_logs 保留
      // （用量审计不随供应商删除消失，与 cc-switch proxy_request_logs 无 FK 一致）。
      repository.deleteProvider(tx, prepared.providerId);
      repository.deleteProviderEndpoints(tx, prepared.providerId);
      repository.deleteProviderHealth(tx, prepared.providerId);
    },
    reorderProvidersInTx(tx, prepared) {
      for (const update of prepared.updates) repository.updateProviderSortIndex(tx, update.id, update.sortIndex);
    },
    setFailoverQueueInTx(tx, prepared) {
      const providers = repository.providersByAgent(prepared.agent, tx);
      const nextSet = new Set(prepared.providerIds);
      for (const provider of providers) {
        const queued = nextSet.has(provider.id);
        const update = prepared.sortUpdates.find(item => item.id === provider.id);
        if ((provider.inFailoverQueue === true) === queued && update === undefined) continue;
        const record: Provider = {
          ...provider,
          ...(queued !== (provider.inFailoverQueue === true) ? { inFailoverQueue: queued } : {}),
          ...(update !== undefined ? { sortIndex: update.sortIndex } : {}),
        };
        repository.updateProvider(tx, prepared.agent, record);
      }
      // 移出队列的成员不再需要健康监控（failover.rs:100-116）。
      for (const id of prepared.removedIds) repository.deleteHealth(tx, prepared.agent, id);
    },
    updateProxyConfigInTx(tx, prepared) {
      repository.upsertProxyConfig(tx, prepared.settings);
    },
    updateCustomEndpointsInTx(tx, prepared) {
      const row = repository.provider(prepared.providerId, tx);
      if (!row) throw new AorkError('PROVIDER_UNAVAILABLE', '供应商不存在或已被删除', 404);
      const meta = { ...objectOf(row.provider.meta), custom_endpoints: prepared.customEndpoints };
      const record: Provider = { ...row.provider, meta };
      repository.updateProvider(tx, row.agent, record);
      syncEndpointsFromMeta(tx, prepared.providerId, record);
      return record;
    },

    saveProxySettings(settings) {
      context.transactions.run(tx => repository.upsertProxyConfig(tx, settings));
    },
    touchProviderEndpoint(providerId, url, at) {
      const usedAt = at ?? Date.now();
      context.transactions.run(tx => {
        repository.touchEndpoint(tx, providerId, url, usedAt);
        const row = repository.provider(providerId, tx);
        if (!row) return;
        const endpoints = objectOf(objectOf(row.provider.meta)['custom_endpoints']) as Record<string, CustomEndpoint>;
        const current = endpoints[url];
        if (!current) return;
        const meta = { ...objectOf(row.provider.meta), custom_endpoints: { ...endpoints, [url]: { ...current, lastUsed: usedAt } } };
        repository.updateProvider(tx, row.agent, { ...row.provider, meta });
      });
    },
  };
  return store;
}

// ---------------------------------------------------------------------------
// durable commands + 即时探测命令注册（总装在 activate 内调用一次）
// ---------------------------------------------------------------------------

function providersChanged(agent: AgentId): BrowserEventDraft {
  return { type: AGENT_PROXY.events.providersChanged, version: 1, entityId: agent, payload: { agent } };
}

function bindingsChanged(agent: AgentId, workspaceId?: string): BrowserEventDraft {
  return { type: AGENT_PROXY.events.bindingsChanged, version: 1, entityId: agent, payload: workspaceId === undefined ? { agent } : { agent, workspaceId } };
}

function providerSwitched(agent: AgentId, mode: 'provider' | 'route', providerId?: string): BrowserEventDraft {
  return { type: AGENT_PROXY.events.providerSwitched, version: 1, entityId: agent, payload: providerId === undefined ? { agent, mode } : { agent, mode, providerId } };
}

function proxyStateChanged(settings: ProxyEngineSettings): BrowserEventDraft {
  return { type: AGENT_PROXY.events.proxyStateChanged, version: 1, entityId: 'proxy', payload: settings };
}

/** 总装注入的命令副作用挂钩（引擎热更新等，超出 store 的职责面）。 */
export interface StoreCommandHooks {
  /** updateProxyConfig 提交后回调（proxyControl.hotUpdate 的接线点）。 */
  onProxyConfigCommitted?(settings: ProxyEngineSettings): void;
}

export function registerAgentProxyStoreCommands(
  context: ServerPluginContext,
  store: AgentProxyStore,
  hooks: StoreCommandHooks = {},
  probeOptions: ProbeCommandOptions = {},
): void {
  context.durableCommand<z.infer<typeof saveProviderPayloadSchema>, SaveProviderPrepared, Provider>(AGENT_PROXY.durableCommands.saveProvider, {
    version: 1,
    payload: saveProviderPayloadSchema,
    result: providerRecordRuntimeSchema,
    events: { [AGENT_PROXY.events.providersChanged]: agentProxyEventContracts[AGENT_PROXY.events.providersChanged] },
    prepare(payload) {
      return store.prepareSaveProvider(payload.agent, providerRecordRuntimeSchema.parse(payload.provider));
    },
    execute(_payload, prepared, transaction) {
      const provider = store.saveProviderInTx(transaction, prepared);
      return { result: provider, events: [providersChanged(prepared.agent)] };
    },
  });

  context.durableCommand<CopyProviderPayload, CopyProviderPrepared, Provider>(AGENT_PROXY.durableCommands.copyProvider, {
    version: 1,
    payload: copyProviderPayloadSchema,
    result: providerRecordRuntimeSchema,
    events: { [AGENT_PROXY.events.providersChanged]: agentProxyEventContracts[AGENT_PROXY.events.providersChanged] },
    prepare(payload) {
      return store.prepareCopyProvider(payload);
    },
    execute(_payload, prepared, transaction) {
      const provider = store.copyProviderInTx(transaction, prepared);
      return { result: provider, events: [providersChanged(prepared.agent)] };
    },
  });

  context.durableCommand(AGENT_PROXY.durableCommands.deleteProvider, {
    version: 1,
    payload: deleteProviderPayloadSchema,
    result: z.object({ deleted: z.literal(true), providerId: z.string() }).strict(),
    events: { [AGENT_PROXY.events.providersChanged]: agentProxyEventContracts[AGENT_PROXY.events.providersChanged] },
    prepare(payload) {
      return store.prepareDeleteProvider(payload.providerId);
    },
    execute(_payload, prepared, transaction) {
      store.deleteProviderInTx(transaction, prepared);
      return { result: { deleted: true as const, providerId: prepared.providerId }, events: [providersChanged(prepared.agent)] };
    },
  });

  context.durableCommand(AGENT_PROXY.durableCommands.reorderProviders, {
    version: 1,
    payload: reorderProvidersPayloadSchema,
    result: z.object({ agent: agentIdSchema, orderedIds: z.array(z.string()) }).strict(),
    events: { [AGENT_PROXY.events.providersChanged]: agentProxyEventContracts[AGENT_PROXY.events.providersChanged] },
    prepare(payload) {
      return store.prepareReorderProviders(payload.agent, {
        ...(payload.orderedIds !== undefined ? { orderedIds: payload.orderedIds } : {}),
        ...(payload.updates !== undefined ? { updates: payload.updates } : {}),
      });
    },
    execute(payload, prepared, transaction) {
      store.reorderProvidersInTx(transaction, prepared);
      // 结果回执统一为有序 id 列表（updates 形态的 payload 没有 orderedIds 可回显）。
      const orderedIds = [...prepared.updates].sort((a, b) => a.sortIndex - b.sortIndex).map(update => update.id);
      return { result: { agent: payload.agent, orderedIds }, events: [providersChanged(prepared.agent)] };
    },
  });

  context.durableCommand(AGENT_PROXY.durableCommands.switchProvider, {
    version: 1,
    payload: switchProviderPayloadSchema,
    result: z.object({ agent: agentIdSchema, mode: z.enum(['provider', 'route']), providerId: z.string().nullable() }).strict(),
    events: {
      [AGENT_PROXY.events.providerSwitched]: agentProxyEventContracts[AGENT_PROXY.events.providerSwitched],
      [AGENT_PROXY.events.bindingsChanged]: agentProxyEventContracts[AGENT_PROXY.events.bindingsChanged],
    },
    prepare(payload) {
      return store.prepareBinding({ agent: payload.agent, mode: payload.mode, ...(payload.providerId ? { providerId: payload.providerId } : {}) });
    },
    execute(payload, prepared, transaction) {
      store.bindings.applyBinding(transaction, prepared);
      return {
        result: { agent: payload.agent, mode: payload.mode, providerId: prepared.providerId ?? null },
        events: [providerSwitched(payload.agent, payload.mode, prepared.providerId), bindingsChanged(payload.agent)],
      };
    },
  });

  context.durableCommand(AGENT_PROXY.durableCommands.setFailoverQueue, {
    version: 1,
    payload: setFailoverQueuePayloadSchema,
    result: z.object({ agent: agentIdSchema, providerIds: z.array(z.string()) }).strict(),
    events: { [AGENT_PROXY.events.providersChanged]: agentProxyEventContracts[AGENT_PROXY.events.providersChanged] },
    prepare(payload) {
      return store.prepareSetFailoverQueue(payload.agent, payload.providerIds);
    },
    execute(payload, prepared, transaction) {
      store.setFailoverQueueInTx(transaction, prepared);
      return { result: { agent: payload.agent, providerIds: prepared.providerIds }, events: [providersChanged(prepared.agent)] };
    },
  });

  context.durableCommand(AGENT_PROXY.durableCommands.setWorkspaceBinding, {
    version: 1,
    payload: setWorkspaceBindingPayloadSchema,
    result: z.object({
      workspaceId: z.string().nullable(),
      agent: agentIdSchema,
      mode: z.enum(['inherit', 'provider', 'route']),
      providerId: z.string().nullable(),
      updatedAt: z.number().int(),
    }).strict(),
    events: { [AGENT_PROXY.events.bindingsChanged]: agentProxyEventContracts[AGENT_PROXY.events.bindingsChanged] },
    prepare(payload) {
      return store.prepareBinding({
        ...(payload.workspaceId !== undefined ? { workspaceId: payload.workspaceId } : {}),
        agent: payload.agent,
        mode: payload.mode,
        ...(payload.providerId ? { providerId: payload.providerId } : {}),
      });
    },
    execute(_payload, prepared, transaction) {
      store.bindings.applyBinding(transaction, prepared);
      const workspaceId = prepared.isGlobal ? null : prepared.workspaceId ?? null;
      return {
        result: { workspaceId, agent: prepared.agent, mode: prepared.mode, providerId: prepared.providerId ?? null, updatedAt: prepared.updatedAt },
        events: [bindingsChanged(prepared.agent, workspaceId ?? undefined)],
      };
    },
  });

  context.durableCommand(AGENT_PROXY.durableCommands.updateProxyConfig, {
    version: 1,
    payload: updateProxyConfigPayloadSchema,
    result: proxySettingsSchema,
    events: { [AGENT_PROXY.events.proxyStateChanged]: agentProxyEventContracts[AGENT_PROXY.events.proxyStateChanged] },
    prepare(payload) {
      const { patch, replace } = normalizeProxyConfigUpdate(payload);
      return store.prepareUpdateProxyConfig(patch, replace);
    },
    execute(_payload, prepared, transaction) {
      store.updateProxyConfigInTx(transaction, prepared);
      try { hooks.onProxyConfigCommitted?.(prepared.settings); } catch { /* 热更新失败不反噬提交 */ }
      return { result: prepared.settings, events: [proxyStateChanged(prepared.settings)] };
    },
  });

  registerAgentProxyProbeCommands(context, store, probeOptions);
  registerUpdateCustomEndpointsCommand(context, store);
}

/** updateCustomEndpoints：测速面板编辑模式的端点差量落库（prepare 合并、execute 原子写）。 */
function registerUpdateCustomEndpointsCommand(context: ServerPluginContext, store: AgentProxyStore): void {
  context.durableCommand<z.infer<typeof updateCustomEndpointsPayloadSchema>, UpdateCustomEndpointsPrepared, Provider>(AGENT_PROXY.durableCommands.updateCustomEndpoints, {
    version: 1,
    payload: updateCustomEndpointsPayloadSchema,
    result: providerRecordRuntimeSchema,
    events: { [AGENT_PROXY.events.providersChanged]: agentProxyEventContracts[AGENT_PROXY.events.providersChanged] },
    prepare(payload) {
      return store.prepareUpdateCustomEndpoints(payload.agent, payload.providerId, payload.add, payload.remove);
    },
    execute(_payload, prepared, transaction) {
      const provider = store.updateCustomEndpointsInTx(transaction, prepared);
      return { result: provider, events: [providersChanged(prepared.agent)] };
    },
  });
}

/** 即时探测命令的装配选项（上游出站代理探测由总装注入，store 不感知 node:net）。 */
export interface ProbeCommandOptions {
  /** checkConnectivity 的 target 载荷（上游出站代理测连 / 本机扫描）；未注入时报错。 */
  upstreamProxyProbe?(input: { target: 'upstream-proxy' | 'upstream-proxy-scan'; url?: string }): Promise<unknown>;
}

/** 即时探测命令：测速 / 连通性 / 模型拉取（外部 I/O，零持久化副作用）。 */
export function registerAgentProxyProbeCommands(context: ServerPluginContext, store: AgentProxyStore, options: ProbeCommandOptions = {}): void {
  const speedtestPayloadSchema = z.object({
    urls: z.array(z.string().min(1).max(2048)).min(1).max(32),
    timeoutSeconds: z.number().int().min(1).max(120).optional(),
    /** UI（EndpointSpeedTest）形态：附带 agent 并把超时叫作 timeoutSecs。 */
    agent: agentIdSchema.optional(),
    timeoutSecs: z.number().int().min(1).max(120).optional(),
  }).strict();
  context.command(AGENT_PROXY.commands.speedtestEndpoints, { access: 'authenticated', async execute(payload) {
    const input = speedtestPayloadSchema.parse(payload);
    const timeoutSeconds = input.timeoutSeconds ?? input.timeoutSecs;
    // 全局出站代理（global-proxy-scope）：现取现用，保存后下一次命令即生效。
    const upstreamProxyUrl = store.proxySettings().upstreamProxyUrl;
    return runSpeedtest(input.urls, {
      ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      ...(upstreamProxyUrl ? { upstreamProxyUrl } : {}),
    });
  } });

  const connectivityPayloadSchema = z.object({
    agent: agentIdSchema.optional(),
    providerId: z.string().min(1).max(200).optional(),
    baseUrlOverride: z.string().max(2048).optional(),
    /** 上游出站代理段的两类载荷（GlobalProxySettings）：测连 / 本机扫描。 */
    target: z.enum(['upstream-proxy', 'upstream-proxy-scan']).optional(),
    url: z.string().max(2048).optional(),
  }).strict();
  context.command(AGENT_PROXY.commands.checkConnectivity, { access: 'authenticated', async execute(payload) {
    const input = connectivityPayloadSchema.parse(payload);
    if (input.target !== undefined) {
      if (options.upstreamProxyProbe === undefined) {
        throw new AorkError('PROBE_UNAVAILABLE', '上游出站代理探测尚未装配', 503);
      }
      return options.upstreamProxyProbe({ target: input.target, ...(input.url !== undefined ? { url: input.url } : {}) });
    }
    if (input.agent === undefined || input.providerId === undefined) {
      throw new AorkError('PROBE_INPUT_INVALID', '连通性测试需要供应商，或 target 指明上游代理探测', 400);
    }
    const provider = store.provider(input.providerId);
    if (!provider) throw new AorkError('PROVIDER_UNAVAILABLE', '供应商不存在或已被删除', 404);
    const upstreamProxyUrl = store.proxySettings().upstreamProxyUrl;
    return checkProviderConnectivity(input.agent, provider.provider, {
      ...(input.baseUrlOverride !== undefined ? { baseUrlOverride: input.baseUrlOverride } : {}),
      ...(upstreamProxyUrl ? { upstreamProxyUrl } : {}),
    });
  } });

  const modelFetchPayloadSchema = z.object({
    agent: agentIdSchema,
    providerId: z.string().min(1).max(200).optional(),
    baseUrl: z.string().max(2048).optional(),
    apiKey: z.string().max(16000).optional(),
    credentialRef: z.uuid().nullable().optional(),
    isFullUrl: z.boolean().optional(),
    modelsUrl: z.string().max(2048).optional(),
    customUserAgent: z.string().max(512).optional(),
    /** UI（ProviderForm）形态的别名：userAgent ≡ customUserAgent。 */
    userAgent: z.string().max(512).optional(),
    apiFormat: z.string().max(64).optional(),
    requestHeaders: z.record(z.string(), z.string()).optional(),
    includeNonChatModels: z.boolean().optional(),
    withMetadata: z.boolean().optional(),
  }).strict();
  context.command(AGENT_PROXY.commands.fetchModels, { access: 'authenticated', async execute(payload) {
    const parsed = modelFetchPayloadSchema.safeParse(payload);
    if (!parsed.success) throw new AorkError('MODEL_FETCH_INVALID_INPUT', '模型列表请求参数无效', 400);
    const input = parsed.data;
    const credentialRef = input.credentialRef ?? undefined;
    if (credentialRef !== undefined && (input.providerId !== undefined || input.apiKey !== undefined)) {
      throw new AorkError('MODEL_FETCH_INVALID_INPUT', '所选凭据不能与已保存的供应商或新 API Key 同时用于模型列表请求', 400);
    }
    const customUserAgent = input.customUserAgent ?? input.userAgent;
    // Gemini 只说原生协议（v1beta + x-goog-api-key，cc-switch GeminiFormFields.tsx:99-107
    // #8546）：载荷没带 apiFormat 时固定补 google-generative-ai，缺省的 Bearer +
    // /v1/models 对官方 401、对网关回 0 条。两个拉模型分支共用这一兜底。
    const apiFormat = input.apiFormat ?? (input.agent === 'gemini' ? 'google-generative-ai' : undefined);
    if (input.providerId !== undefined) {
      const row = store.provider(input.providerId);
      if (!row) throw new AorkError('PROVIDER_UNAVAILABLE', '供应商不存在或已被删除', 404);
      const upstreamProxyUrl = store.proxySettings().upstreamProxyUrl;
      const models = await fetchModelsForProvider(input.agent, row.provider, store.credentials, {
        ...(input.baseUrl !== undefined ? { baseUrlOverride: input.baseUrl } : {}),
        ...(input.isFullUrl !== undefined ? { isFullUrl: input.isFullUrl } : {}),
        ...(input.modelsUrl !== undefined ? { modelsUrl: input.modelsUrl } : {}),
        ...(apiFormat !== undefined ? { apiFormat } : {}),
        ...(customUserAgent !== undefined ? { customUserAgent } : {}),
        ...(input.requestHeaders !== undefined ? { requestHeaders: input.requestHeaders } : {}),
        ...(input.includeNonChatModels !== undefined ? { includeNonChatModels: input.includeNonChatModels } : {}),
        ...(input.withMetadata !== undefined ? { withMetadata: input.withMetadata } : {}),
        ...(upstreamProxyUrl ? { upstreamProxyUrl } : {}),
      });
      return models.map(model => ({ id: model.id, ownedBy: model.ownedBy, ...(model.metadata ? { metadata: model.metadata } : {}) }));
    }
    if (input.baseUrl === undefined || !input.baseUrl.trim()) {
      throw new AorkError('MODEL_FETCH_INVALID_INPUT', '请指定供应商或直接给出 Base URL', 400);
    }
    const apiKey = credentialRef === undefined ? input.apiKey : store.credentials.resolveKey(credentialRef, input.agent);
    const upstreamProxyUrl = store.proxySettings().upstreamProxyUrl;
    const models = await fetchModels({
      baseUrl: input.baseUrl,
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(input.isFullUrl !== undefined ? { isFullUrl: input.isFullUrl } : {}),
      ...(input.modelsUrl !== undefined ? { modelsUrl: input.modelsUrl } : {}),
      ...(customUserAgent !== undefined ? { customUserAgent } : {}),
      ...(apiFormat !== undefined ? { apiFormat } : {}),
      ...(input.requestHeaders !== undefined ? { requestHeaders: input.requestHeaders } : {}),
      ...(input.includeNonChatModels !== undefined ? { includeNonChatModels: input.includeNonChatModels } : {}),
      ...(upstreamProxyUrl ? { upstreamProxyUrl } : {}),
    });
    return models.map(model => ({ id: model.id, ownedBy: model.ownedBy }));
  } });

  // models.dev 全量数据（模型参数自动补全的数据源；服务端 1 小时缓存）。
  context.command(AGENT_PROXY.commands.modelsDev, { access: 'authenticated', async execute() {
    const upstreamProxyUrl = store.proxySettings().upstreamProxyUrl;
    return fetchModelsDev(upstreamProxyUrl);
  } });
}
