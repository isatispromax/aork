/**
 * agent-proxy 持久化仓库（drizzle RepositoryDeclaration）。
 *
 * 结构仿 plugins/agent-profiles/src/persistence/repository.ts 的「声明式 statements +
 * JSON record」模式；migrations v1 六表子集对应 cc-switch
 * src-tauri/src/database/schema.rs:58-406 的 providers / provider_endpoints /
 * proxy_config / provider_health / proxy_request_logs，外加 aork 双层绑定模型所需的
 * workspace_bindings（schema.rs 无此表——cc-switch 的项目级绑定在二期接管里）。
 *
 * 与 cc-switch 的结构差异（有意为之）：
 * - providers 以 (agent, id) 复合主键承载 cc-switch 的 (app_type, id)（schema.rs:73）；
 *   Provider JSON 形态（shared/types.ts）没有 agent 字段且类型文件冻结，故 agent 以列承载。
 * - provider_endpoints 不带 agent 列（规格列清单如此）：saveProvider 对跨 agent 重复 id
 *   报错（store.ts），保证 provider_id 全局唯一这一前提成立。
 * - proxy_config 压成单行（id=1 CHECK）：cc-switch 按 app_type 三行（schema.rs:177-243），
 *   aork 的代理引擎是单实例、按 Agent 的参数在引擎内分发，监听地址/端口/日志开关为全局值。
 * - request_logs 列名按本插件 contracts.ts RequestLogRecord 命名；error_message 落库前
 *   截断 4096 字符（logs.ts，对应 usage/logger.rs:17）、request_id 语义去重（logs.ts，
 *   对应 logger.rs:147-177）。
 *
 * drizzle-orm 仅在本文件出现（check-boundaries.mjs:17）。
 */
import { sql, type SQL } from 'drizzle-orm';
import { integer, primaryKey, sqliteTable, text, SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { AorkError } from '@aork/sdk';
import { repositoryNamespace } from '@aork/sdk/server';
import type { OwnerRepository, ReadSnapshot, RepositoryDeclaration, RuntimeSchema, SyncTransaction } from '@aork/sdk/server';
import { z } from 'zod';
import { isAgentId, PROXY_ENGINE_SETTINGS_DEFAULTS } from '../contracts.js';
import type { AgentId, BindingMode, ProxyEngineSettings, ProviderHealthRecord, RequestLogRecord } from '../contracts.js';
import type { Provider } from '../shared/types.js';

const namespace = repositoryNamespace('agent-proxy');
export const AGENT_PROXY_NAMESPACE = namespace; // 'plugin_agent_hproxy__'

// ---------------------------------------------------------------------------
// 表声明（仅用于生成 SQL 文本；运行时不引入 drizzle 查询执行器）
// ---------------------------------------------------------------------------

const providers = sqliteTable(`${namespace}providers`, {
  agent: text('agent').notNull(),
  id: text('id').notNull(),
  record: text('record').notNull(),
}, table => [primaryKey({ columns: [table.agent, table.id] })]);

const endpoints = sqliteTable(`${namespace}provider_endpoints`, {
  providerId: text('provider_id').notNull(),
  url: text('url').notNull(),
  addedAt: integer('added_at').notNull(),
  lastUsed: integer('last_used'),
}, table => [primaryKey({ columns: [table.providerId, table.url] })]);

const bindings = sqliteTable(`${namespace}workspace_bindings`, {
  workspaceId: text('workspace_id').notNull(),
  agent: text('agent').notNull(),
  mode: text('mode').notNull(),
  providerId: text('provider_id'),
  updatedAt: integer('updated_at').notNull(),
}, table => [primaryKey({ columns: [table.workspaceId, table.agent] })]);

const proxyConfig = sqliteTable(`${namespace}proxy_config`, {
  id: integer('id').primaryKey(),
  record: text('record').notNull(),
});

const health = sqliteTable(`${namespace}provider_health`, {
  agent: text('agent').notNull(),
  providerId: text('provider_id').notNull(),
  isHealthy: integer('is_healthy').notNull().default(1),
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  lastSuccessAt: integer('last_success_at'),
  lastFailureAt: integer('last_failure_at'),
  lastError: text('last_error'),
  updatedAt: integer('updated_at').notNull(),
}, table => [primaryKey({ columns: [table.agent, table.providerId] })]);

const requestLogs = sqliteTable(`${namespace}request_logs`, {
  requestId: text('request_id').primaryKey(),
  agent: text('agent').notNull(),
  providerId: text('provider_id').notNull(),
  bindingId: text('binding_id'),
  model: text('model'),
  outboundModel: text('outbound_model'),
  statusCode: integer('status_code'),
  latencyMs: integer('latency_ms'),
  firstTokenMs: integer('first_token_ms'),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
  isStreaming: integer('is_streaming').notNull().default(0),
  errorMessage: text('error_message'),
  createdAt: integer('created_at').notNull(),
});

const dialect = new SQLiteSyncDialect();
const p = (key: string) => sql.placeholder(key);
const statement = (query: SQL, mode: 'read' | 'write') => ({ sql: dialect.sqlToQuery(query).sql, mode });

// ---------------------------------------------------------------------------
// 仓库声明
// ---------------------------------------------------------------------------

export const persistence: RepositoryDeclaration = {
  namespace,
  migrations: [
    { version: 1, statements: [
      `CREATE TABLE ${namespace}providers (agent TEXT NOT NULL, id TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (agent, id))`,
      `CREATE TABLE ${namespace}provider_endpoints (provider_id TEXT NOT NULL, url TEXT NOT NULL, added_at INTEGER NOT NULL, last_used INTEGER, PRIMARY KEY (provider_id, url))`,
      `CREATE TABLE ${namespace}workspace_bindings (workspace_id TEXT NOT NULL, agent TEXT NOT NULL, mode TEXT NOT NULL, provider_id TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (workspace_id, agent))`,
      `CREATE TABLE ${namespace}proxy_config (id INTEGER PRIMARY KEY CHECK (id = 1), record TEXT NOT NULL)`,
      `CREATE TABLE ${namespace}provider_health (agent TEXT NOT NULL, provider_id TEXT NOT NULL, is_healthy INTEGER NOT NULL DEFAULT 1, consecutive_failures INTEGER NOT NULL DEFAULT 0, last_success_at INTEGER, last_failure_at INTEGER, last_error TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (agent, provider_id))`,
      `CREATE TABLE ${namespace}request_logs (request_id TEXT PRIMARY KEY, agent TEXT NOT NULL, provider_id TEXT NOT NULL, binding_id TEXT, model TEXT, outbound_model TEXT, status_code INTEGER, latency_ms INTEGER, first_token_ms INTEGER, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, is_streaming INTEGER NOT NULL DEFAULT 0, error_message TEXT, created_at INTEGER NOT NULL)`,
      `CREATE INDEX ${namespace}request_logs_created_at ON ${namespace}request_logs(created_at DESC)`,
      `CREATE INDEX ${namespace}request_logs_provider ON ${namespace}request_logs(provider_id, agent)`,
    ] },
    // v2（cc-switch types/proxy.ts AppModeView 双指针，binding-two-pointers）：
    // workspace_bindings 增加并存的两枚指针列，并把旧行的 provider_id 按模式回填
    // （mode='provider' → 直连那家；mode='route' → 路由目标）。provider_id 列保留，
    // 语义收敛为「生效那枚的镜像」。
    { version: 2, statements: [
      `ALTER TABLE ${namespace}workspace_bindings ADD COLUMN direct_provider_id TEXT`,
      `ALTER TABLE ${namespace}workspace_bindings ADD COLUMN route_provider_id TEXT`,
      `UPDATE ${namespace}workspace_bindings SET direct_provider_id = provider_id WHERE mode = 'provider' AND provider_id IS NOT NULL`,
      `UPDATE ${namespace}workspace_bindings SET route_provider_id = provider_id WHERE mode = 'route' AND provider_id IS NOT NULL`,
    ] },
    // v3（请求日志列对齐 cc-switch）：request_logs 增加供应商展示名与缓存写入两列
    // （request-log-provider-column / request-log-cache-write-column）。旧行两列为空/0，
    // UI 按缺省语义显示（空名 → 未知供应商；0 → 灰「—」）。
    { version: 3, statements: [
      `ALTER TABLE ${namespace}request_logs ADD COLUMN provider_name TEXT`,
      `ALTER TABLE ${namespace}request_logs ADD COLUMN cache_creation_tokens INTEGER NOT NULL DEFAULT 0`,
    ] },
  ],
  statements: {
    // providers ------------------------------------------------------------
    providers: statement(sql`SELECT agent, record FROM ${providers} ORDER BY rowid`, 'read'),
    providersByAgent: statement(sql`SELECT id, record FROM ${providers} WHERE agent = ${p('agent')} ORDER BY rowid`, 'read'),
    provider: statement(sql`SELECT agent, record FROM ${providers} WHERE id = ${p('id')}`, 'read'),
    insertProvider: statement(sql`INSERT INTO ${providers} (agent,id,record) VALUES (${p('agent')},${p('id')},${p('record')})`, 'write'),
    updateProvider: statement(sql`UPDATE ${providers} SET record = ${p('record')} WHERE id = ${p('id')} AND agent = ${p('agent')}`, 'write'),
    updateProviderSortIndex: statement(sql`UPDATE ${providers} SET record = json_set(record, '$.sortIndex', json(${p('sortIndex')})) WHERE id = ${p('id')}`, 'write'),
    deleteProvider: statement(sql`DELETE FROM ${providers} WHERE id = ${p('id')}`, 'write'),
    // provider_endpoints ---------------------------------------------------
    endpoints: statement(sql`SELECT url, added_at AS addedAt, last_used AS lastUsed FROM ${endpoints} WHERE provider_id = ${p('providerId')} ORDER BY added_at, url`, 'read'),
    insertEndpoint: statement(sql`INSERT OR IGNORE INTO ${endpoints} (provider_id,url,added_at,last_used) VALUES (${p('providerId')},${p('url')},${p('addedAt')},${p('lastUsed')})`, 'write'),
    touchEndpoint: statement(sql`UPDATE ${endpoints} SET last_used = ${p('lastUsed')} WHERE provider_id = ${p('providerId')} AND url = ${p('url')}`, 'write'),
    deleteEndpoint: statement(sql`DELETE FROM ${endpoints} WHERE provider_id = ${p('providerId')} AND url = ${p('url')}`, 'write'),
    deleteProviderEndpoints: statement(sql`DELETE FROM ${endpoints} WHERE provider_id = ${p('providerId')}`, 'write'),
    // workspace_bindings ---------------------------------------------------
    bindings: statement(sql`SELECT workspace_id AS workspaceId, agent, mode, provider_id AS providerId, direct_provider_id AS directProviderId, route_provider_id AS routeProviderId, updated_at AS updatedAt FROM ${bindings} ORDER BY rowid`, 'read'),
    binding: statement(sql`SELECT workspace_id AS workspaceId, agent, mode, provider_id AS providerId, direct_provider_id AS directProviderId, route_provider_id AS routeProviderId, updated_at AS updatedAt FROM ${bindings} WHERE workspace_id = ${p('workspaceId')} AND agent = ${p('agent')}`, 'read'),
    // UPSERT 拆成 UPDATE→INSERT 两步（同一事务内；kernel 的语句校验器不允许
    // ON CONFLICT … DO UPDATE —— on/update 关键字会触发跨 owner 启发式）。
    updateBinding: statement(sql`UPDATE ${bindings} SET mode = ${p('mode')}, provider_id = ${p('providerId')}, direct_provider_id = ${p('directProviderId')}, route_provider_id = ${p('routeProviderId')}, updated_at = ${p('updatedAt')} WHERE workspace_id = ${p('workspaceId')} AND agent = ${p('agent')}`, 'write'),
    insertBinding: statement(sql`INSERT INTO ${bindings} (workspace_id,agent,mode,provider_id,direct_provider_id,route_provider_id,updated_at) VALUES (${p('workspaceId')},${p('agent')},${p('mode')},${p('providerId')},${p('directProviderId')},${p('routeProviderId')},${p('updatedAt')})`, 'write'),
    deleteBinding: statement(sql`DELETE FROM ${bindings} WHERE workspace_id = ${p('workspaceId')} AND agent = ${p('agent')}`, 'write'),
    // proxy_config（单行）---------------------------------------------------
    proxyConfig: statement(sql`SELECT record FROM ${proxyConfig} WHERE id = 1`, 'read'),
    updateProxyConfigRecord: statement(sql`UPDATE ${proxyConfig} SET record = ${p('record')} WHERE id = 1`, 'write'),
    insertProxyConfig: statement(sql`INSERT INTO ${proxyConfig} (id,record) VALUES (1,${p('record')})`, 'write'),
    // provider_health ------------------------------------------------------
    healthRows: statement(sql`SELECT agent, provider_id AS providerId, is_healthy AS isHealthy, consecutive_failures AS consecutiveFailures, last_success_at AS lastSuccessAt, last_failure_at AS lastFailureAt, last_error AS lastError, updated_at AS updatedAt FROM ${health} ORDER BY rowid`, 'read'),
    health: statement(sql`SELECT agent, provider_id AS providerId, is_healthy AS isHealthy, consecutive_failures AS consecutiveFailures, last_success_at AS lastSuccessAt, last_failure_at AS lastFailureAt, last_error AS lastError, updated_at AS updatedAt FROM ${health} WHERE agent = ${p('agent')} AND provider_id = ${p('providerId')}`, 'read'),
    // UPSERT 拆两步（同事务）：UPDATE 分支用 COALESCE 保留未随本次写入的旧时间戳
    // （dao/proxy.rs:562-583 语义），无行时 INSERT 全量值。
    updateHealth: statement(sql`UPDATE ${health} SET is_healthy = ${p('isHealthy')}, consecutive_failures = ${p('consecutiveFailures')},
      last_success_at = COALESCE(${p('lastSuccessAt')}, last_success_at),
      last_failure_at = COALESCE(${p('lastFailureAt')}, last_failure_at),
      last_error = ${p('lastError')}, updated_at = ${p('updatedAt')} WHERE agent = ${p('agent')} AND provider_id = ${p('providerId')}`, 'write'),
    insertHealth: statement(sql`INSERT INTO ${health} (agent,provider_id,is_healthy,consecutive_failures,last_success_at,last_failure_at,last_error,updated_at)
      VALUES (${p('agent')},${p('providerId')},${p('isHealthy')},${p('consecutiveFailures')},${p('lastSuccessAt')},${p('lastFailureAt')},${p('lastError')},${p('updatedAt')})`, 'write'),
    deleteHealth: statement(sql`DELETE FROM ${health} WHERE agent = ${p('agent')} AND provider_id = ${p('providerId')}`, 'write'),
    deleteProviderHealth: statement(sql`DELETE FROM ${health} WHERE provider_id = ${p('providerId')}`, 'write'),
    clearHealthByAgent: statement(sql`DELETE FROM ${health} WHERE agent = ${p('agent')}`, 'write'),
    // request_logs ---------------------------------------------------------
    requestLog: statement(sql`SELECT request_id AS requestId, agent, provider_id AS providerId, provider_name AS providerName, binding_id AS bindingId, model, outbound_model AS outboundModel, status_code AS statusCode, latency_ms AS latencyMs, first_token_ms AS firstTokenMs, input_tokens AS inputTokens, output_tokens AS outputTokens, cache_read_tokens AS cacheReadTokens, cache_creation_tokens AS cacheCreationTokens, is_streaming AS isStreaming, error_message AS errorMessage, created_at AS createdAt FROM ${requestLogs} WHERE request_id = ${p('requestId')}`, 'read'),
    insertRequestLog: statement(sql`INSERT INTO ${requestLogs} (request_id,agent,provider_id,provider_name,binding_id,model,outbound_model,status_code,latency_ms,first_token_ms,input_tokens,output_tokens,cache_read_tokens,cache_creation_tokens,is_streaming,error_message,created_at)
      VALUES (${p('requestId')},${p('agent')},${p('providerId')},${p('providerName')},${p('bindingId')},${p('model')},${p('outboundModel')},${p('statusCode')},${p('latencyMs')},${p('firstTokenMs')},${p('inputTokens')},${p('outputTokens')},${p('cacheReadTokens')},${p('cacheCreationTokens')},${p('isStreaming')},${p('errorMessage')},${p('createdAt')})`, 'write'),
    requestLogsByAgent: statement(sql`SELECT request_id AS requestId, agent, provider_id AS providerId, provider_name AS providerName, binding_id AS bindingId, model, outbound_model AS outboundModel, status_code AS statusCode, latency_ms AS latencyMs, first_token_ms AS firstTokenMs, input_tokens AS inputTokens, output_tokens AS outputTokens, cache_read_tokens AS cacheReadTokens, cache_creation_tokens AS cacheCreationTokens, is_streaming AS isStreaming, error_message AS errorMessage, created_at AS createdAt FROM ${requestLogs} WHERE agent = ${p('agent')} ORDER BY created_at DESC, rowid DESC LIMIT ${p('limit')}`, 'read'),
    requestLogsByProvider: statement(sql`SELECT request_id AS requestId, agent, provider_id AS providerId, provider_name AS providerName, binding_id AS bindingId, model, outbound_model AS outboundModel, status_code AS statusCode, latency_ms AS latencyMs, first_token_ms AS firstTokenMs, input_tokens AS inputTokens, output_tokens AS outputTokens, cache_read_tokens AS cacheReadTokens, cache_creation_tokens AS cacheCreationTokens, is_streaming AS isStreaming, error_message AS errorMessage, created_at AS createdAt FROM ${requestLogs} WHERE provider_id = ${p('providerId')} ORDER BY created_at DESC, rowid DESC LIMIT ${p('limit')}`, 'read'),
    requestLogs: statement(sql`SELECT request_id AS requestId, agent, provider_id AS providerId, provider_name AS providerName, binding_id AS bindingId, model, outbound_model AS outboundModel, status_code AS statusCode, latency_ms AS latencyMs, first_token_ms AS firstTokenMs, input_tokens AS inputTokens, output_tokens AS outputTokens, cache_read_tokens AS cacheReadTokens, cache_creation_tokens AS cacheCreationTokens, is_streaming AS isStreaming, error_message AS errorMessage, created_at AS createdAt FROM ${requestLogs} ORDER BY created_at DESC, rowid DESC LIMIT ${p('limit')}`, 'read'),
    // 带参查询（request-log-server-side-query）：筛选 + 时间范围 + 页码 + 条数；
    // 全部条件可选（? IS NULL 语义），start/end 为 epoch 秒、created_at 存毫秒。
    requestLogsQuery: statement(sql`SELECT request_id AS requestId, agent, provider_id AS providerId, provider_name AS providerName, binding_id AS bindingId, model, outbound_model AS outboundModel, status_code AS statusCode, latency_ms AS latencyMs, first_token_ms AS firstTokenMs, input_tokens AS inputTokens, output_tokens AS outputTokens, cache_read_tokens AS cacheReadTokens, cache_creation_tokens AS cacheCreationTokens, is_streaming AS isStreaming, error_message AS errorMessage, created_at AS createdAt FROM ${requestLogs}
      WHERE (${p('agent')} IS NULL OR agent = ${p('agent')})
        AND (${p('provider')} IS NULL OR provider_name = ${p('provider')} OR provider_id = ${p('provider')})
        AND (${p('model')} IS NULL OR model = ${p('model')} OR outbound_model = ${p('model')})
        AND (${p('statusCode')} IS NULL OR status_code = ${p('statusCode')})
        AND (${p('start')} IS NULL OR created_at >= ${p('start')} * 1000)
        AND (${p('end')} IS NULL OR created_at <= ${p('end')} * 1000)
      ORDER BY created_at DESC, rowid DESC LIMIT ${p('limit')} OFFSET ${p('offset')}`, 'read'),
    requestLogsQueryCount: statement(sql`SELECT COUNT(*) AS total FROM ${requestLogs}
      WHERE (${p('agent')} IS NULL OR agent = ${p('agent')})
        AND (${p('provider')} IS NULL OR provider_name = ${p('provider')} OR provider_id = ${p('provider')})
        AND (${p('model')} IS NULL OR model = ${p('model')} OR outbound_model = ${p('model')})
        AND (${p('statusCode')} IS NULL OR status_code = ${p('statusCode')})
        AND (${p('start')} IS NULL OR created_at >= ${p('start')} * 1000)
        AND (${p('end')} IS NULL OR created_at <= ${p('end')} * 1000)`, 'read'),
    // 筛选下拉的选项池（request-log-provider-model-filter）：供应商按请求数降序 + 计数；
    // 显示名回落 provider_id（旧行没有 provider_name）。
    requestLogsProviderCounts: statement(sql`SELECT COALESCE(NULLIF(provider_name, ''), provider_id) AS name, COUNT(*) AS count FROM ${requestLogs}
      WHERE (${p('agent')} IS NULL OR agent = ${p('agent')})
        AND (${p('start')} IS NULL OR created_at >= ${p('start')} * 1000)
        AND (${p('end')} IS NULL OR created_at <= ${p('end')} * 1000)
      GROUP BY name ORDER BY count DESC, name ASC LIMIT ${p('limit')}`, 'read'),
    // 供应商名下的模型计数（级联二级；模型显示名 = outbound_model 回落 model）。
    requestLogsModelCounts: statement(sql`SELECT COALESCE(NULLIF(outbound_model, ''), model) AS name, COUNT(*) AS count FROM ${requestLogs}
      WHERE COALESCE(NULLIF(provider_name, ''), provider_id) = ${p('provider')}
        AND (${p('agent')} IS NULL OR agent = ${p('agent')})
        AND (${p('start')} IS NULL OR created_at >= ${p('start')} * 1000)
        AND (${p('end')} IS NULL OR created_at <= ${p('end')} * 1000)
      GROUP BY name ORDER BY count DESC, name ASC LIMIT ${p('limit')}`, 'read'),
  },
};

// ---------------------------------------------------------------------------
// 记录 schema（zod 边界；settingsConfig 保持 passthrough 保留预设的额外字段）
// ---------------------------------------------------------------------------

/** Provider JSON 形态的入库校验；settingsConfig/meta 结构开放（cc-switch 原样语义）。 */
export const providerRecordSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  settingsConfig: z.record(z.string(), z.unknown()),
  websiteUrl: z.string().max(2048).optional(),
  category: z.string().max(64).optional(),
  createdAt: z.number().int().nonnegative().optional(),
  sortIndex: z.number().int().nonnegative().optional(),
  notes: z.string().max(20000).optional(),
  isPartner: z.boolean().optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
  icon: z.string().max(200).optional(),
  iconColor: z.string().max(64).optional(),
  inFailoverQueue: z.boolean().optional(),
  apiKeyRef: z.string().min(1).max(200).optional(),
}).passthrough();

/**
 * Provider 的 RuntimeSchema 适配（durable command result 用）：复用 providerRecordSchema
 * 的校验，把 zod 推断类型（meta 为 Record 索引签名）适配回领域类型 Provider——
 * JSON 线上形态完全一致，运行时同一个对象。
 */
export const providerRecordRuntimeSchema: RuntimeSchema<Provider> = {
  parse(value: unknown): Provider {
    return providerRecordSchema.parse(value) as unknown as Provider;
  },
};

/** 端点行（provider_endpoints 表投影；CustomEndpoint 的库侧形态）。 */
export interface EndpointRow { url: string; addedAt: number; lastUsed?: number }

/** workspace_bindings 行的库侧原始形态（agent/mode 未校验，bindings.ts 负责校验）。 */
export interface RawBindingRow {
  workspaceId: string;
  agent: string;
  mode: string;
  /** 生效那枚的镜像（mode='provider' → 直连；mode='route' → 路由目标）。 */
  providerId: string | null;
  /** 直连那家（v2 起并存）；null = 未设置。 */
  directProviderId: string | null;
  /** 路由目标（v2 起并存）；null = 未设置。 */
  routeProviderId: string | null;
  updatedAt: number;
}

type Binding = OwnerRepository;

function parseRecord<T>(row: { record: string }, parse: (value: unknown) => T, what: string): T {
  let value: unknown;
  try { value = JSON.parse(row.record); } catch (error) {
    throw new AorkError('RECORD_CORRUPT', `${what} 记录损坏（JSON 解析失败）：${error instanceof Error ? error.message : String(error)}`, 500);
  }
  try { return parse(value); } catch (error) {
    throw new AorkError('RECORD_CORRUPT', `${what} 记录损坏（结构校验失败）：${error instanceof Error ? error.message : String(error)}`, 500);
  }
}

function parseProvider(row: { record: string }): Provider {
  return parseRecord(row, value => providerRecordSchema.parse(value) as Provider, '供应商');
}

function parseProxySettings(row: { record: string }): ProxyEngineSettings {
  return parseRecord(row, value => proxySettingsRecordSchema.parse(value) as ProxyEngineSettings, '代理配置');
}

const proxySettingsRecordSchema = z.object({
  listenAddress: z.string().min(1).max(45),
  listenPort: z.number().int().min(0).max(65535),
  loggingEnabled: z.boolean(),
  failoverEnabled: z.boolean(),
  failoverEnabledByAgent: z.record(z.string(), z.boolean()).optional(),
  maxRetries: z.number().int(),
  firstByteTimeoutSeconds: z.number().int(),
  streamIdleTimeoutSeconds: z.number().int(),
  nonStreamingTimeoutSeconds: z.number().int(),
  failureThreshold: z.number().int(),
  successThreshold: z.number().int(),
  breakerRecoverySeconds: z.number().int(),
  errorRatePercent: z.number(),
  minSamples: z.number().int(),
  upstreamProxyUrl: z.string().max(2048).optional(),
}).passthrough();

function parseHealth(row: Record<string, unknown>): ProviderHealthRecord {
  const agent = String(row.agent);
  const record: ProviderHealthRecord = {
    agent: isAgentId(agent) ? agent : 'claude',
    providerId: String(row.providerId),
    isHealthy: Number(row.isHealthy) !== 0,
    consecutiveFailures: Number(row.consecutiveFailures ?? 0),
  };
  if (row.lastSuccessAt !== null && row.lastSuccessAt !== undefined) record.lastSuccessAt = Number(row.lastSuccessAt);
  if (row.lastFailureAt !== null && row.lastFailureAt !== undefined) record.lastFailureAt = Number(row.lastFailureAt);
  if (row.lastError !== null && row.lastError !== undefined && row.lastError !== '') record.lastError = String(row.lastError);
  return record;
}

function parseRequestLog(row: Record<string, unknown>): RequestLogRecord {
  const record: Record<string, unknown> = {
    requestId: String(row.requestId),
    agent: row.agent,
    providerId: String(row.providerId),
    isStreaming: Number(row.isStreaming ?? 0) !== 0,
    createdAt: Number(row.createdAt ?? 0),
  };
  const optionalStrings: readonly string[] = ['bindingId', 'model', 'outboundModel', 'errorMessage', 'providerName'];
  for (const key of optionalStrings) {
    const value = row[key];
    if (value !== null && value !== undefined && value !== '') record[key] = String(value);
  }
  const optionalNumbers: readonly string[] = ['statusCode', 'latencyMs', 'firstTokenMs', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens'];
  for (const key of optionalNumbers) {
    const value = row[key];
    if (value !== null && value !== undefined) record[key] = Number(value);
  }
  const agent = String(row.agent);
  record['agent'] = isAgentId(agent) ? agent : 'claude';
  return record as unknown as RequestLogRecord;
}

// ---------------------------------------------------------------------------
// 领域访问器
// ---------------------------------------------------------------------------

export function agentProxyRepository(binding: Binding) {
  return {
    // providers
    providers(tx?: SyncTransaction | ReadSnapshot): Provider[] {
      return binding.all<{ agent: string; record: string }>('providers', [], tx).map(row => parseProvider(row));
    },
    providersByAgent(agent: AgentId, tx?: SyncTransaction | ReadSnapshot): Provider[] {
      return binding.all<{ id: string; record: string }>('providersByAgent', [agent], tx).map(row => parseProvider(row));
    },
    /** providers 行原样读取（不 parse）：overview 投影用它把解析失败的行分流出正常列表
     * （unreadable 语义），正常读路径维持「损坏即抛 RECORD_CORRUPT」的严格口径。 */
    providersRawByAgent(agent: AgentId, tx?: SyncTransaction | ReadSnapshot): Array<{ id: string; record: string }> {
      return binding.all<{ id: string; record: string }>('providersByAgent', [agent], tx);
    },
    /** 单行原样读取（不 parse）：损坏行的删除预检用它拿行身份（agent 列），行不在返回 undefined。 */
    providerRowById(id: string, tx?: SyncTransaction | ReadSnapshot): { agent: AgentId; record: string } | undefined {
      const row = binding.all<{ agent: string; record: string }>('provider', [id], tx)[0];
      if (!row) return undefined;
      if (!isAgentId(row.agent)) return undefined;
      return { agent: row.agent, record: row.record };
    },
    provider(id: string, tx?: SyncTransaction | ReadSnapshot): { agent: AgentId; provider: Provider } | undefined {
      const row = binding.all<{ agent: string; record: string }>('provider', [id], tx)[0];
      if (!row) return undefined;
      if (!isAgentId(row.agent)) throw new AorkError('RECORD_CORRUPT', `供应商记录的 agent 列无效：${row.agent}`, 500);
      return { agent: row.agent, provider: parseProvider(row) };
    },
    insertProvider(tx: SyncTransaction, agent: AgentId, provider: Provider): void {
      binding.run(tx, 'insertProvider', [agent, provider.id, JSON.stringify(provider)]);
    },
    updateProvider(tx: SyncTransaction, agent: AgentId, provider: Provider): void {
      const changes = binding.run(tx, 'updateProvider', [JSON.stringify(provider), provider.id, agent]).changes;
      if (changes === 0) throw new AorkError('PROVIDER_UNAVAILABLE', '供应商不存在或已被删除', 404);
    },
    /** reorderProviders 专用：只动 sortIndex 键，避免整份记录重写放大竞态窗口。 */
    updateProviderSortIndex(tx: SyncTransaction, id: string, sortIndex: number): void {
      const changes = binding.run(tx, 'updateProviderSortIndex', [JSON.stringify(sortIndex), id]).changes;
      if (changes === 0) throw new AorkError('PROVIDER_UNAVAILABLE', '供应商不存在或已被删除', 404);
    },
    deleteProvider(tx: SyncTransaction, id: string): void {
      binding.run(tx, 'deleteProvider', [id]);
    },
    // provider_endpoints
    endpoints(providerId: string, tx?: SyncTransaction | ReadSnapshot): EndpointRow[] {
      return binding.all<{ url: string; addedAt: number; lastUsed: number | null }>('endpoints', [providerId], tx).map(row => {
        const endpoint: EndpointRow = { url: row.url, addedAt: row.addedAt };
        if (row.lastUsed !== null && row.lastUsed !== undefined) endpoint.lastUsed = row.lastUsed;
        return endpoint;
      });
    },
    insertEndpoint(tx: SyncTransaction, providerId: string, endpoint: EndpointRow): void {
      binding.run(tx, 'insertEndpoint', [providerId, endpoint.url, endpoint.addedAt, endpoint.lastUsed ?? null]);
    },
    touchEndpoint(tx: SyncTransaction, providerId: string, url: string, at: number): void {
      binding.run(tx, 'touchEndpoint', [at, providerId, url]);
    },
    deleteEndpoint(tx: SyncTransaction, providerId: string, url: string): void {
      binding.run(tx, 'deleteEndpoint', [providerId, url]);
    },
    deleteProviderEndpoints(tx: SyncTransaction, providerId: string): void {
      binding.run(tx, 'deleteProviderEndpoints', [providerId]);
    },
    // workspace_bindings（原始行；校验在 bindings.ts）
    bindings(tx?: SyncTransaction | ReadSnapshot): RawBindingRow[] {
      return binding.all<Record<string, unknown>>('bindings', [], tx).map(row => ({
        workspaceId: String(row.workspaceId),
        agent: String(row.agent),
        mode: String(row.mode),
        providerId: row.providerId === null || row.providerId === undefined ? null : String(row.providerId),
        directProviderId: row.directProviderId === null || row.directProviderId === undefined ? null : String(row.directProviderId),
        routeProviderId: row.routeProviderId === null || row.routeProviderId === undefined ? null : String(row.routeProviderId),
        updatedAt: Number(row.updatedAt ?? 0),
      }));
    },
    binding(workspaceId: string, agent: AgentId, tx?: SyncTransaction | ReadSnapshot): RawBindingRow | undefined {
      const row = binding.all<Record<string, unknown>>('binding', [workspaceId, agent], tx)[0];
      if (!row) return undefined;
      return {
        workspaceId: String(row.workspaceId),
        agent: String(row.agent),
        mode: String(row.mode),
        providerId: row.providerId === null || row.providerId === undefined ? null : String(row.providerId),
        directProviderId: row.directProviderId === null || row.directProviderId === undefined ? null : String(row.directProviderId),
        routeProviderId: row.routeProviderId === null || row.routeProviderId === undefined ? null : String(row.routeProviderId),
        updatedAt: Number(row.updatedAt ?? 0),
      };
    },
    /** UPSERT = UPDATE→changes===0 时 INSERT（同一事务，两步）——kernel 校验器禁止
     * ON CONFLICT DO UPDATE（on/update 关键字触发跨 owner 启发式），语义等价。
     * directProviderId / routeProviderId 是并存的两枚指针（binding-two-pointers）；
     * providerId 为生效那枚的镜像。 */
    upsertBinding(tx: SyncTransaction, row: { workspaceId: string; agent: AgentId; mode: BindingMode; providerId?: string; directProviderId?: string; routeProviderId?: string; updatedAt: number }): void {
      const values = [row.mode, row.providerId ?? null, row.directProviderId ?? null, row.routeProviderId ?? null, row.updatedAt, row.workspaceId, row.agent];
      if (binding.run(tx, 'updateBinding', values).changes === 0) {
        binding.run(tx, 'insertBinding', [row.workspaceId, row.agent, row.mode, row.providerId ?? null, row.directProviderId ?? null, row.routeProviderId ?? null, row.updatedAt]);
      }
    },
    deleteBinding(tx: SyncTransaction, workspaceId: string, agent: AgentId): void {
      binding.run(tx, 'deleteBinding', [workspaceId, agent]);
    },
    // proxy_config
    proxyConfig(tx?: SyncTransaction | ReadSnapshot): ProxyEngineSettings | undefined {
      const row = binding.all<{ record: string }>('proxyConfig', [], tx)[0];
      return row ? parseProxySettings(row) : undefined;
    },
    upsertProxyConfig(tx: SyncTransaction, settings: ProxyEngineSettings): void {
      const record = JSON.stringify(settings);
      if (binding.run(tx, 'updateProxyConfigRecord', [record]).changes === 0) {
        binding.run(tx, 'insertProxyConfig', [record]);
      }
    },
    // provider_health
    healthRows(tx?: SyncTransaction | ReadSnapshot): ProviderHealthRecord[] {
      return binding.all<Record<string, unknown>>('healthRows', [], tx).map(parseHealth);
    },
    health(agent: AgentId, providerId: string, tx?: SyncTransaction | ReadSnapshot): ProviderHealthRecord | undefined {
      const row = binding.all<Record<string, unknown>>('health', [agent, providerId], tx)[0];
      return row ? parseHealth(row) : undefined;
    },
    /** dao/proxy.rs:562-583 的 UPSERT：last_success_at/last_failure_at 未出现在本次
     * 写入侧时保留旧值（UPDATE 分支 COALESCE(?, 列)）；is_healthy/consecutive_failures
     * 全量覆盖；无行时 INSERT 全量值。 */
    upsertHealth(tx: SyncTransaction, row: { agent: AgentId; providerId: string; isHealthy: boolean; consecutiveFailures: number; lastSuccessAt?: number; lastFailureAt?: number; lastError?: string; updatedAt: number }): void {
      const updateValues = [
        row.isHealthy ? 1 : 0, row.consecutiveFailures,
        row.lastSuccessAt ?? null, row.lastFailureAt ?? null, row.lastError ?? null, row.updatedAt,
        row.agent, row.providerId,
      ];
      if (binding.run(tx, 'updateHealth', updateValues).changes === 0) {
        binding.run(tx, 'insertHealth', [
          row.agent, row.providerId, row.isHealthy ? 1 : 0, row.consecutiveFailures,
          row.lastSuccessAt ?? null, row.lastFailureAt ?? null, row.lastError ?? null, row.updatedAt,
        ]);
      }
    },
    deleteHealth(tx: SyncTransaction, agent: AgentId, providerId: string): void {
      binding.run(tx, 'deleteHealth', [agent, providerId]);
    },
    deleteProviderHealth(tx: SyncTransaction, providerId: string): void {
      binding.run(tx, 'deleteProviderHealth', [providerId]);
    },
    clearHealthByAgent(tx: SyncTransaction, agent: AgentId): void {
      binding.run(tx, 'clearHealthByAgent', [agent]);
    },
    // request_logs
    requestLog(requestId: string, tx?: SyncTransaction | ReadSnapshot): RequestLogRecord | undefined {
      const row = binding.all<Record<string, unknown>>('requestLog', [requestId], tx)[0];
      return row ? parseRequestLog(row) : undefined;
    },
    insertRequestLog(tx: SyncTransaction, record: RequestLogRecord): void {
      binding.run(tx, 'insertRequestLog', [
        record.requestId, record.agent, record.providerId, record.providerName ?? null, record.bindingId ?? null,
        record.model ?? null, record.outboundModel ?? null, record.statusCode ?? null,
        record.latencyMs ?? null, record.firstTokenMs ?? null,
        record.inputTokens ?? 0, record.outputTokens ?? 0, record.cacheReadTokens ?? 0,
        record.cacheCreationTokens ?? 0,
        record.isStreaming ? 1 : 0, record.errorMessage ?? null, record.createdAt,
      ]);
    },
    requestLogsByAgent(agent: AgentId, limit: number, tx?: SyncTransaction | ReadSnapshot): RequestLogRecord[] {
      return binding.all<Record<string, unknown>>('requestLogsByAgent', [agent, limit], tx).map(parseRequestLog);
    },
    requestLogsByProvider(providerId: string, limit: number, tx?: SyncTransaction | ReadSnapshot): RequestLogRecord[] {
      return binding.all<Record<string, unknown>>('requestLogsByProvider', [providerId, limit], tx).map(parseRequestLog);
    },
    requestLogs(limit: number, tx?: SyncTransaction | ReadSnapshot): RequestLogRecord[] {
      return binding.all<Record<string, unknown>>('requestLogs', [limit], tx).map(parseRequestLog);
    },
    /** 带参查询（request-log-server-side-query）：筛选 + epoch 秒时间范围 + 分页；
     * 返回一页（创建时间倒序）。 */
    requestLogsQuery(filter: { agent: string | null; provider: string | null; model: string | null; statusCode: number | null; start: number | null; end: number | null; limit: number; offset: number }, tx?: SyncTransaction | ReadSnapshot): RequestLogRecord[] {
      return binding.all<Record<string, unknown>>('requestLogsQuery', [
        filter.agent, filter.agent, filter.provider, filter.provider, filter.provider, filter.model, filter.model, filter.model,
        filter.statusCode, filter.statusCode, filter.start, filter.start, filter.end, filter.end,
        filter.limit, filter.offset,
      ], tx).map(parseRequestLog);
    },
    requestLogsQueryCount(filter: { agent: string | null; provider: string | null; model: string | null; statusCode: number | null; start: number | null; end: number | null }, tx?: SyncTransaction | ReadSnapshot): number {
      const row = binding.all<{ total: number }>('requestLogsQueryCount', [
        filter.agent, filter.agent, filter.provider, filter.provider, filter.provider, filter.model, filter.model, filter.model,
        filter.statusCode, filter.statusCode, filter.start, filter.start, filter.end, filter.end,
      ], tx)[0];
      return Number(row?.total ?? 0);
    },
    requestLogsProviderCounts(filter: { agent: string | null; start: number | null; end: number | null; limit: number }, tx?: SyncTransaction | ReadSnapshot): Array<{ name: string; count: number }> {
      return binding.all<{ name: string; count: number }>('requestLogsProviderCounts', [filter.agent, filter.agent, filter.start, filter.start, filter.end, filter.end, filter.limit], tx)
        .map(row => ({ name: String(row.name), count: Number(row.count) }));
    },
    requestLogsModelCounts(provider: string, filter: { agent: string | null; start: number | null; end: number | null; limit: number }, tx?: SyncTransaction | ReadSnapshot): Array<{ name: string; count: number }> {
      return binding.all<{ name: string; count: number }>('requestLogsModelCounts', [provider, filter.agent, filter.agent, filter.start, filter.start, filter.end, filter.end, filter.limit], tx)
        .map(row => ({ name: String(row.name), count: Number(row.count) }));
    },
  };
}

export type AgentProxyRepository = ReturnType<typeof agentProxyRepository>;

/** proxy_config 缺行时的默认值（cc-switch dao/proxy.rs:238-251 + contracts.ts 默认）。 */
export function defaultProxySettings(): ProxyEngineSettings {
  return { ...PROXY_ENGINE_SETTINGS_DEFAULTS };
}
