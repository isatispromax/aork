/**
 * 熔断器，移植自 cc-switch proxy/circuit_breaker.rs:14-450。
 *
 * 出处（/home/isatis/gh/cc-switch）：
 * - 三态 Closed/Open/HalfOpen（circuit_breaker.rs:14-33）。
 * - 触发规则（:289-334）：Closed 下连续失败 ≥ failureThreshold，或样本数 ≥ minRequests
 *   且错误率 ≥ errorRateThreshold → Open；HalfOpen 探测失败立即回 Open。
 * - 恢复（:169-241）：Open 超时 timeoutSeconds 后 → HalfOpen；HalfOpen 限流放行
 *   探测（名额 1 个，:365-386）；连续成功 ≥ successThreshold → Closed（:255-269）。
 * - 名额防泄漏（:91-132, :396-434）：探测名额以（轮次, 已放名额）记账，请求结束后按
 *   轮次归还；中途丢弃（客户端断开）也要归还——本移植以 HalfOpenPermit.release()
 *   承担 Rust Drop 语义，调用方必须在 finally 里 release 或经 recordSuccess/Failure
 *   释放；新一轮 HalfOpen 开始时旧轮名额作废（:428-433）。
 * - 默认参数 = contracts.PROXY_ENGINE_SETTINGS_DEFAULTS（failure 4 / success 2 /
 *   recovery 60s / errorRate 60% / minSamples 10）。
 * - Node 单线程无锁，Rust 的 RwLock/原子记账合并为普通字段；状态迁移顺序保持一致。
 */

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitBreakerSettings {
  failureThreshold: number;
  successThreshold: number;
  /** 熔断打开后等待多少秒转 HalfOpen。 */
  recoverySeconds: number;
  /** 0-100（contracts 的 errorRatePercent）；比较时换算为 0-1。 */
  errorRatePercent: number;
  minSamples: number;
}

export const CIRCUIT_BREAKER_DEFAULTS: Readonly<CircuitBreakerSettings> = {
  failureThreshold: 4,
  successThreshold: 2,
  recoverySeconds: 60,
  errorRatePercent: 60,
  minSamples: 10,
};

export interface AllowResult {
  allowed: boolean;
  /** 本次放行是否占用 HalfOpen 探测名额；结束时须经 recordSuccess/Failure 释放。 */
  usedHalfOpenPermit: boolean;
  /** 名额所属的 HalfOpen 轮次（只在 usedHalfOpenPermit 时有意义）。 */
  halfOpenRound: number;
}

/** 持有的 HalfOpen 探测名额：drop 时归还（Rust HalfOpenPermitGuard 的 TS 等价）。 */
export class HalfOpenPermit {
  private released = false;
  constructor(private readonly releaseSlot: () => void) {}

  release(): void {
    if (this.released) return;
    this.released = true;
    this.releaseSlot();
  }
}

export interface CircuitBreakerSnapshot {
  state: CircuitState;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  totalRequests: number;
  failedRequests: number;
}

export class CircuitBreaker {
  private state: CircuitState = 'closed';
  private consecutiveFailures = 0;
  private consecutiveSuccesses = 0;
  private totalRequests = 0;
  private failedRequests = 0;
  private lastOpenedAt: number | null = null;
  private config: CircuitBreakerSettings;
  /** 高位轮次 / 低位已放名额（circuit_breaker.rs:91-94 的记账语义）。 */
  private halfOpenRound = 0;
  private halfOpenSlots = 0;

  constructor(config: CircuitBreakerSettings, readonly label = '') {
    this.config = { ...config };
  }

  /** 热更新配置，不重置状态（circuit_breaker.rs:157-159）。 */
  updateConfig(config: CircuitBreakerSettings): void {
    this.config = { ...config };
  }

  /** 路由选择阶段的可用性判断；不占用探测名额（circuit_breaker.rs:161-191）。 */
  isAvailable(now: number = Date.now()): boolean {
    switch (this.state) {
      case 'closed':
      case 'half_open':
        return true;
      case 'open':
        if (this.lastOpenedAt !== null && (now - this.lastOpenedAt) / 1000 >= this.config.recoverySeconds) {
          this.transitionToHalfOpen();
          return true;
        }
        return false;
    }
  }

  /** 请求放行检查；占用名额时返回 permit，调用方必须让它活到尝试结束。 */
  allowRequest(now: number = Date.now()): AllowResult & { permit?: HalfOpenPermit } {
    switch (this.state) {
      case 'closed':
        return { allowed: true, usedHalfOpenPermit: false, halfOpenRound: 0 };
      case 'open': {
        if (this.lastOpenedAt !== null && (now - this.lastOpenedAt) / 1000 >= this.config.recoverySeconds) {
          this.transitionToHalfOpen();
          // 重读状态（transitionToHalfOpen 可能因并发迁移已不再 'open'；TS 需要显式放宽窄化）。
          const current = this.state as CircuitState;
          if (current === 'closed') return { allowed: true, usedHalfOpenPermit: false, halfOpenRound: 0 };
          if (current === 'half_open') return this.allowHalfOpenProbe();
          return { allowed: false, usedHalfOpenPermit: false, halfOpenRound: 0 };
        }
        return { allowed: false, usedHalfOpenPermit: false, halfOpenRound: 0 };
      }
      case 'half_open':
        return this.allowHalfOpenProbe();
    }
  }

  /** record_success（circuit_breaker.rs:245-270）。 */
  recordSuccess(usedHalfOpenPermit: boolean): void {
    if (usedHalfOpenPermit) this.releaseHalfOpenSlotsCurrent();
    this.consecutiveFailures = 0;
    this.totalRequests += 1;
    if (this.state === 'half_open') {
      this.consecutiveSuccesses += 1;
      if (this.consecutiveSuccesses >= this.config.successThreshold) {
        this.transitionToClosed();
      }
    }
  }

  /** record_failure（circuit_breaker.rs:273-334）。 */
  recordFailure(usedHalfOpenPermit: boolean): void {
    if (usedHalfOpenPermit) this.releaseHalfOpenSlotsCurrent();
    this.consecutiveFailures += 1;
    this.totalRequests += 1;
    this.failedRequests += 1;
    this.consecutiveSuccesses = 0;
    if (this.state === 'half_open') {
      this.transitionToOpen();
      return;
    }
    if (this.state === 'closed') {
      if (this.consecutiveFailures >= this.config.failureThreshold) {
        this.transitionToOpen();
        return;
      }
      if (this.totalRequests >= this.config.minSamples) {
        const errorRate = this.failedRequests / this.totalRequests;
        if (errorRate >= this.config.errorRatePercent / 100) {
          this.transitionToOpen();
        }
      }
    }
  }

  /** 手动重置（circuit_breaker.rs:354-363）。 */
  reset(): void {
    this.transitionToClosed();
  }

  snapshot(): CircuitBreakerSnapshot {
    return {
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      consecutiveSuccesses: this.consecutiveSuccesses,
      totalRequests: this.totalRequests,
      failedRequests: this.failedRequests,
    };
  }

  private allowHalfOpenProbe(): AllowResult & { permit?: HalfOpenPermit } {
    // 半开限流：单名额探测（circuit_breaker.rs:365-386）。
    if (this.halfOpenSlots < 1) {
      this.halfOpenSlots += 1;
      const round = this.halfOpenRound;
      return {
        allowed: true,
        usedHalfOpenPermit: true,
        halfOpenRound: round,
        permit: new HalfOpenPermit(() => this.releaseHalfOpenSlot(round)),
      };
    }
    return { allowed: false, usedHalfOpenPermit: false, halfOpenRound: 0 };
  }

  /** 归还名额；轮次不匹配（旧轮晚到）或计数为 0 时不动作（:397-408）。 */
  private releaseHalfOpenSlot(round: number): void {
    if (this.halfOpenSlots === 0 || round !== this.halfOpenRound) return;
    this.halfOpenSlots -= 1;
  }

  /** 仅释放名额、不影响健康统计（:388-394）。 */
  releaseHalfOpenPermit(): void {
    this.releaseHalfOpenSlotsCurrent();
  }

  private releaseHalfOpenSlotsCurrent(): void {
    this.releaseHalfOpenSlot(this.halfOpenRound);
  }

  private transitionToOpen(): void {
    this.state = 'open';
    this.lastOpenedAt = Date.now();
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses = 0;
  }

  private transitionToHalfOpen(): void {
    if (this.state !== 'open') return;
    this.state = 'half_open';
    this.consecutiveSuccesses = 0;
    // 进入新一轮：轮次加一、名额清零（上一轮没还的名额作废，:428-433）。
    this.halfOpenRound = (this.halfOpenRound + 1) % 0xffffffff;
    this.halfOpenSlots = 0;
  }

  private transitionToClosed(): void {
    this.state = 'closed';
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses = 0;
    this.totalRequests = 0;
    this.failedRequests = 0;
  }
}
