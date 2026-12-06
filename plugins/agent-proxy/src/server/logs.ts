/**
 * 请求日志（request_logs 表，pkg-store）。
 *
 * 语义移植 cc-switch src-tauri/src/proxy/usage/logger.rs:14-240：
 * - error_message 按字符截断 4096（logger.rs:17-26；#6706 中转站整页 HTML 报错不能
 *   原样入库），截断点落在码点边界；
 * - request_id 语义去重（logger.rs:147-177）：同 request_id 已有同语义行 → 幂等跳过
 *   （identical_replay_writes_and_notifies_once）；语义不同 → 主键换
 *   `<requestId>:collision:<语义 sha256>` 的确定性回退 id 再写（semantic_collision
 *   _uses_deterministic_idempotent_fallback）。语义元组 = (agent, providerId, 模型,
 *   状态码, input/output/cacheRead tokens)（UsageSemantic, logger.rs:28-74；contracts
 *   的 RequestLogRecord 无 cacheCreation 列，故不在元组内）。
 * - model 列 = 发往上游的模型名，outbound_model 记客户端原名（logger.rs:274-276 的
 *   model/request_model 语义，本表命名对调以贴合 contracts.RequestLogRecord）。
 *
 * 用量通路：引擎 await usagePromise 得到 contracts.UsageSample 后调用
 * appendLog(record, usage)——sample 的 token 列与 firstTokenMs 合成进日志行
 * （response_processor.rs:213-215 create_usage_collector 语义）。
 */
import { createHash } from 'node:crypto';
import type { BackgroundTransactions, ReadSnapshot, SyncTransaction } from '@aork/sdk/server';
import { z } from 'zod';
import { AGENT_IDS } from '../contracts.js';
import type { AgentId, RequestLogRecord, UsageSample } from '../contracts.js';
import type { AgentProxyRepository } from '../persistence/repository.js';

export const MAX_ERROR_MESSAGE_CHARS = 4096;
export const DEFAULT_LIST_LOGS_LIMIT = 50;
export const MAX_LIST_LOGS_LIMIT = 500;
/** 带参快照单页条数上限（request-log-server-side-query；pageSize 选项最大 50，留余量）。 */
export const MAX_PAGE_SIZE = 200;
/** 筛选下拉选项池的行数上限（request-log-provider-model-filter）。 */
export const MAX_SCOPE_ROWS = 200;

/** 按字符截断，保留前缀的状态行/错误码（logger.rs:21-26）。 */
export function boundErrorMessage(message: string): string {
  if (message.length <= MAX_ERROR_MESSAGE_CHARS) return message;
  return Array.from(message).slice(0, MAX_ERROR_MESSAGE_CHARS).join('');
}

/** appendLog 的输入：createdAt 缺省取当前时间；tokens 可由 usage 样本补齐。 */
export type RequestLogInput = Omit<RequestLogRecord, 'createdAt' | 'isStreaming'> & {
  createdAt?: number;
  isStreaming?: boolean;
};

export interface ListLogsOptions {
  agent?: AgentId;
  providerId?: string;
  limit?: number;
}

export interface RequestLogStore {
  /**
   * 落一条请求日志；usage（usagePromise 的产物）合成 input/output/cacheRead/cacheWrite
   * token 列与 firstTokenMs。同语义重放静默跳过（返回既有行）；语义冲突走确定性回退 id。
   */
  appendLog(input: RequestLogInput, usage?: UsageSample): RequestLogRecord;
  listLogs(options?: ListLogsOptions, tx?: ReadSnapshot): RequestLogRecord[];
  /** 按 requestId 单独查询（request-log-detail-drawer）；不存在返回 undefined。 */
  getRequest(requestId: string, tx?: ReadSnapshot): RequestLogRecord | undefined;
}

export interface RequestLogStoreDeps {
  repository: AgentProxyRepository;
  transactions: BackgroundTransactions;
}

interface LogSemantic {
  agent: string;
  providerId: string;
  model: string;
  statusCode: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

function semanticOf(record: RequestLogRecord): LogSemantic {
  return {
    agent: record.agent,
    providerId: record.providerId,
    model: record.outboundModel ?? record.model ?? '',
    statusCode: record.statusCode ?? 0,
    inputTokens: record.inputTokens ?? 0,
    outputTokens: record.outputTokens ?? 0,
    cacheReadTokens: record.cacheReadTokens ?? 0,
    cacheCreationTokens: record.cacheCreationTokens ?? 0,
  };
}

function semanticSha256(semantic: LogSemantic): string {
  return createHash('sha256').update(JSON.stringify(semantic)).digest('hex');
}

function sameSemantic(a: LogSemantic, b: LogSemantic): boolean {
  return a.agent === b.agent && a.providerId === b.providerId && a.model === b.model
    && a.statusCode === b.statusCode && a.inputTokens === b.inputTokens
    && a.outputTokens === b.outputTokens && a.cacheReadTokens === b.cacheReadTokens
    && a.cacheCreationTokens === b.cacheCreationTokens;
}

export function createRequestLogStore(deps: RequestLogStoreDeps): RequestLogStore {
  const { repository, transactions } = deps;

  function toRecord(input: RequestLogInput, usage?: UsageSample): RequestLogRecord {
    const record: RequestLogRecord = {
      requestId: input.requestId,
      agent: input.agent,
      providerId: input.providerId,
      isStreaming: input.isStreaming === true,
      createdAt: input.createdAt ?? Date.now(),
    };
    if (input.bindingId !== undefined) record.bindingId = input.bindingId;
    if (input.model !== undefined) record.model = input.model;
    if (input.outboundModel !== undefined) record.outboundModel = input.outboundModel;
    if (input.providerName !== undefined && input.providerName !== '') record.providerName = input.providerName;
    if (input.statusCode !== undefined) record.statusCode = input.statusCode;
    if (input.latencyMs !== undefined) record.latencyMs = input.latencyMs;
    const firstTokenMs = usage?.firstTokenMs ?? input.firstTokenMs;
    if (firstTokenMs !== undefined) record.firstTokenMs = firstTokenMs;
    const inputTokens = usage?.inputTokens ?? input.inputTokens;
    if (inputTokens !== undefined) record.inputTokens = inputTokens;
    const outputTokens = usage?.outputTokens ?? input.outputTokens;
    if (outputTokens !== undefined) record.outputTokens = outputTokens;
    const cacheReadTokens = usage?.cacheReadTokens ?? input.cacheReadTokens;
    if (cacheReadTokens !== undefined) record.cacheReadTokens = cacheReadTokens;
    // 缓存写入（request-log-cache-write-column）：此前 UsageSample 的值在这里被丢弃。
    const cacheCreationTokens = usage?.cacheCreationTokens ?? input.cacheCreationTokens;
    if (cacheCreationTokens !== undefined) record.cacheCreationTokens = cacheCreationTokens;
    if (input.errorMessage !== undefined) record.errorMessage = boundErrorMessage(input.errorMessage);
    return record;
  }

  function insert(tx: SyncTransaction, record: RequestLogRecord): void {
    repository.insertRequestLog(tx, record);
  }

  return {
    appendLog(input, usage) {
      const record = toRecord(input, usage);
      const semantic = semanticOf(record);
      return transactions.run(tx => {
        const existing = repository.requestLog(record.requestId, tx);
        if (existing) {
          // 同 request_id 同语义：幂等重放，不重复落行（logger.rs:156-161）。
          if (sameSemantic(semanticOf(existing), semantic)) return existing;
          // 语义不同：确定性回退主键；回退 id 也存在且同语义 → 幂等跳过。
          const fallbackId = `${record.requestId}:collision:${semanticSha256(semantic)}`;
          const fallback = repository.requestLog(fallbackId, tx);
          if (fallback && sameSemantic(semanticOf(fallback), semantic)) return fallback;
          const collisionRecord: RequestLogRecord = { ...record, requestId: fallbackId };
          insert(tx, collisionRecord);
          return collisionRecord;
        }
        insert(tx, record);
        return record;
      });
    },

    listLogs(options = {}, tx) {
      const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_LIST_LOGS_LIMIT), 1), MAX_LIST_LOGS_LIMIT);
      if (options.agent !== undefined) return repository.requestLogsByAgent(options.agent, limit, tx);
      if (options.providerId !== undefined) return repository.requestLogsByProvider(options.providerId, limit, tx);
      return repository.requestLogs(limit, tx);
    },

    getRequest(requestId, tx) {
      return repository.requestLog(requestId, tx);
    },
  };
}

// ---------------------------------------------------------------------------
// 事件 payload schema（引擎 requestLogged 事件与概览查询共用；zod RuntimeSchema）
// ---------------------------------------------------------------------------

export const requestLogRecordSchema = z.object({
  requestId: z.string().min(1).max(256),
  agent: z.enum(AGENT_IDS),
  providerId: z.string().min(1).max(200),
  providerName: z.string().max(200).optional(),
  bindingId: z.string().min(1).max(64).optional(),
  model: z.string().max(256).optional(),
  outboundModel: z.string().max(256).optional(),
  statusCode: z.number().int().min(0).max(599).optional(),
  latencyMs: z.number().int().nonnegative().optional(),
  firstTokenMs: z.number().int().nonnegative().optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheCreationTokens: z.number().int().nonnegative().optional(),
  isStreaming: z.boolean(),
  errorMessage: z.string().max(MAX_ERROR_MESSAGE_CHARS).optional(),
  createdAt: z.number().int().nonnegative(),
}).strict();

/** agentProxy.requestLogsIndex 快照的参数与载荷 schema（服务端校验 + 客户端复用）。 */
export const requestLogsQuerySchema = z.object({
  agent: z.enum(AGENT_IDS).optional(),
  provider: z.string().max(200).optional(),
  model: z.string().max(256).optional(),
  statusCode: z.coerce.number().int().min(0).max(599).optional(),
  start: z.coerce.number().int().nonnegative().optional(),
  end: z.coerce.number().int().nonnegative().optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
});

export const requestLogsPageSchema = z.object({
  logs: z.array(requestLogRecordSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
});

/** 筛选下拉的选项池载荷（供应商与其名下模型，均带请求数、降序）。 */
export const requestLogScopeRowSchema = z.object({ name: z.string().min(1), count: z.number().int().nonnegative() }).strict();
export const requestLogScopesSchema = z.object({
  providers: z.array(requestLogScopeRowSchema),
  models: z.array(requestLogScopeRowSchema),
}).strict();
