/**
 * 供应商健康观测（provider_health 表）。
 *
 * 语义移植 cc-switch dao/proxy.rs:452-586：
 * - 缺行视为健康（关闭后清空状态，再次打开默认正常，:483-493）；
 * - updateProviderHealthWithThreshold(success, error, failureThreshold)：
 *   成功 → is_healthy=1、失败计数归零、last_success_at=now（last_failure_at 保留）；
 *   失败 → 计数 +1，达到阈值才置不健康（:544-553），last_failure_at=now
 *   （last_success_at 保留，repository.upsertHealth 的 COALESCE 子查询承载）。
 * - 阈值来自 proxyConfig.failureThreshold（contracts 默认 4），由引擎调用方传入。
 *
 * 职责分离（与 stream_check.rs:13-17 不变量一致）：本表只是被动观测记录，供 UI
 * HealthChip 与故障转移展示；熔断器的开闭状态由引擎内存态驱动（pkg-proxy-engine），
 * 探测类工具绝不写入本表。
 */
import type { BackgroundTransactions, ReadSnapshot, SyncTransaction } from '@aork/sdk/server';
import type { AgentId, ProviderHealthRecord } from '../contracts.js';
import type { AgentProxyRepository } from '../persistence/repository.js';

/** last_error 的字符上限（与 request_logs.error_message 同一口径，logger.rs:17）。 */
export const MAX_HEALTH_ERROR_CHARS = 4096;

/** 按字符截断（不切坏 UTF-8 码点，logger.rs:21-26 语义）。 */
export function boundHealthError(message: string): string {
  if (message.length <= MAX_HEALTH_ERROR_CHARS) return message;
  return Array.from(message).slice(0, MAX_HEALTH_ERROR_CHARS).join('');
}

export interface HealthThresholdUpdate {
  success: boolean;
  errorMessage?: string;
  failureThreshold: number;
  at?: number;
}

export interface HealthTracker {
  /** 转发成功的被动记录：归零失败计数并标记健康。 */
  recordSuccess(agent: AgentId, providerId: string, at?: number): void;
  /** 转发失败的被动记录：计数 +1，达到阈值才置不健康。 */
  recordFailure(agent: AgentId, providerId: string, options: { errorMessage?: string; failureThreshold: number }, at?: number): void;
  snapshot(agent: AgentId, providerId: string, tx?: ReadSnapshot): ProviderHealthRecord;
  list(tx?: ReadSnapshot): ProviderHealthRecord[];
  /** 清除单个供应商健康行（移出故障转移队列的级联清理，failover.rs:107-111）。 */
  clear(agent: AgentId, providerId: string): void;
  /** 删除供应商时的级联清理（schema.rs:251 ON DELETE CASCADE 语义）。 */
  clearProvider(providerId: string): void;
  /** 清空某 Agent 的全部健康行（关闭代理时使用，dao/proxy.rs:589-600）。 */
  clearAgent(agent: AgentId): void;
}

export interface HealthTrackerDeps {
  repository: AgentProxyRepository;
  /** 命令事务之外的自主写入通道（引擎请求路径调用）。 */
  transactions: BackgroundTransactions;
}

export function createHealthTracker(deps: HealthTrackerDeps): HealthTracker {
  const { repository, transactions } = deps;

  function write(update: (tx: SyncTransaction) => void): void {
    transactions.run(update);
  }

  function applyThreshold(tx: SyncTransaction, agent: AgentId, providerId: string, update: HealthThresholdUpdate): void {
    const at = update.at ?? Date.now();
    const current = repository.health(agent, providerId, tx);
    let isHealthy: boolean;
    let consecutiveFailures: number;
    if (update.success) {
      isHealthy = true;
      consecutiveFailures = 0;
    } else {
      consecutiveFailures = (current?.consecutiveFailures ?? 0) + 1;
      isHealthy = consecutiveFailures < update.failureThreshold;
    }
    repository.upsertHealth(tx, {
      agent,
      providerId,
      isHealthy,
      consecutiveFailures,
      ...(update.success ? { lastSuccessAt: at } : { lastFailureAt: at }),
      ...(update.errorMessage ? { lastError: boundHealthError(update.errorMessage) } : {}),
      updatedAt: at,
    });
  }

  return {
    recordSuccess(agent, providerId, at) {
      write(tx => applyThreshold(tx, agent, providerId, { success: true, failureThreshold: 0, ...(at !== undefined ? { at } : {}) }));
    },
    recordFailure(agent, providerId, options, at) {
      write(tx => applyThreshold(tx, agent, providerId, {
        success: false,
        failureThreshold: options.failureThreshold,
        ...(options.errorMessage ? { errorMessage: options.errorMessage } : {}),
        ...(at !== undefined ? { at } : {}),
      }));
    },
    snapshot(agent, providerId, tx) {
      const row = repository.health(agent, providerId, tx);
      // 缺行视为健康（dao/proxy.rs:483-493）。
      return row ?? { agent, providerId, isHealthy: true, consecutiveFailures: 0 };
    },
    list(tx) {
      return repository.healthRows(tx);
    },
    clear(agent, providerId) {
      write(tx => repository.deleteHealth(tx, agent, providerId));
    },
    clearProvider(providerId) {
      write(tx => repository.deleteProviderHealth(tx, providerId));
    },
    clearAgent(agent) {
      write(tx => repository.clearHealthByAgent(tx, agent));
    },
  };
}
