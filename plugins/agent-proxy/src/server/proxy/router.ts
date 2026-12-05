/**
 * 供应商路由器，移植自 cc-switch proxy/provider_router.rs:27-317。
 *
 * 出处（/home/isatis/gh/cc-switch）：
 * - 候选链（provider_router.rs:107-151 + dao/failover.rs:35）：故障转移开启时按
 *   inFailoverQueue 队列顺序（sort_index）依次尝试；关闭时仅试当前、跳过熔断检查。
 * - 熔断门（:174-192 allow_provider_request / :851-894 forward_with_retry_inner）：
 *   单候选（故障转移关闭）时旁路熔断器；放行占用 HalfOpen 名额时把 permit 持有到
 *   本次尝试结束。
 * - 结果记账（:195-232 record_result）：成功/失败写入对应熔断器。
 * - 内存路由指针（本模块的 pointerByBinding）：切换成功后只更新引擎内存指针，
 *   后续请求把指针供应商排在队首——对应 cc-switch「切换后 current_provider 变更，
 *   不写库」的纯内存语义。
 * - 全熔断/无供应商（:153-161）：返回中文错误，由 forwarder 映射 502/503。
 */
import { type AgentId, type ProxyEngineSettings } from '../../shared/../contracts.js';
import type { Provider } from '../../shared/types.js';
import { CircuitBreaker, type CircuitBreakerSettings, CIRCUIT_BREAKER_DEFAULTS, type HalfOpenPermit } from './circuitBreaker.js';

/** 故障转移关闭时未配置当前供应商。 */
export class NoProvidersConfiguredError extends Error {
  constructor() {
    super('没有可用的供应商：请先在「Agent 代理」设置里添加供应商或配置绑定');
    this.name = 'NoProvidersConfiguredError';
  }
}

/** 队列里的供应商全部熔断（provider_router.rs:154-156 FO-004）。 */
export class AllProvidersCircuitOpenError extends Error {
  constructor(count: number) {
    super(`故障转移队列里的 ${count} 个供应商全部处于熔断状态，请稍后重试或检查供应商健康`);
    this.name = 'AllProvidersCircuitOpenError';
  }
}

export interface CandidateChain {
  providers: Provider[];
  /** true = 按故障转移链转发（开启三段超时、熔断检查、换家模型映射）。 */
  failoverChain: boolean;
  /** 请求起点的当前供应商（指针优先于绑定供应商）。 */
  currentProviderId: string;
}

export interface ProviderAttempt {
  allowed: boolean;
  usedHalfOpenPermit: boolean;
  permit?: HalfOpenPermit;
}

export class ProviderRouter {
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly pointerByBinding = new Map<string, string>();
  private settings: CircuitBreakerSettings;

  constructor(engineSettings: Pick<ProxyEngineSettings, 'failureThreshold' | 'successThreshold' | 'breakerRecoverySeconds' | 'errorRatePercent' | 'minSamples'>) {
    this.settings = {
      failureThreshold: engineSettings.failureThreshold,
      successThreshold: engineSettings.successThreshold,
      recoverySeconds: engineSettings.breakerRecoverySeconds,
      errorRatePercent: engineSettings.errorRatePercent,
      minSamples: engineSettings.minSamples,
    };
  }

  /** 热更新九项参数里的熔断五项（provider_router.rs:235-243 update_app_configs）。 */
  updateSettings(engineSettings: Pick<ProxyEngineSettings, 'failureThreshold' | 'successThreshold' | 'breakerRecoverySeconds' | 'errorRatePercent' | 'minSamples'>): void {
    this.settings = {
      failureThreshold: engineSettings.failureThreshold,
      successThreshold: engineSettings.successThreshold,
      recoverySeconds: engineSettings.breakerRecoverySeconds,
      errorRatePercent: engineSettings.errorRatePercent,
      minSamples: engineSettings.minSamples,
    };
    for (const breaker of this.breakers.values()) breaker.updateConfig(this.settings);
  }

  /** 内存路由指针：切换成功后写入，后续请求队首优先。 */
  pointerFor(bindingId: string): string | undefined {
    return this.pointerByBinding.get(bindingId);
  }

  setPointer(bindingId: string, providerId: string): void {
    this.pointerByBinding.set(bindingId, providerId);
  }

  clearPointer(bindingId: string): void {
    this.pointerByBinding.delete(bindingId);
  }

  /**
   * 候选链（provider_router.rs:97-164 select_providers_with_current）：
   * - failover 关闭：仅当前供应商（指针 ?? 绑定供应商），不查熔断、不设超时；
   * - failover 开启：队列序（sort_index 已由调用方排好）中可用者依序排列；
   *   指针供应商仍在队列里时提到队首；全熔断抛 AllProvidersCircuitOpenError。
   * queueProviderIds：inFailoverQueue 按 sort_index 的完整队列（由总装注入；
   * 未注入时链退化为当前供应商一条，等价故障转移关闭语义）。
   */
  candidateChain(options: { bindingId: string; agent: AgentId; routeProvider: Provider; failoverEnabled: boolean; queueProviders?: Provider[] }): CandidateChain {
    const pointerId = this.pointerByBinding.get(options.bindingId);
    if (!options.failoverEnabled) {
      const current = this.providerById(pointerId, options.queueProviders ?? []) ?? options.routeProvider;
      return { providers: [current], failoverChain: false, currentProviderId: current.id };
    }
    const queue = options.queueProviders ?? [options.routeProvider];
    const ordered: Provider[] = [];
    const seen = new Set<string>();
    const pushUnique = (provider: Provider | undefined): void => {
      if (provider === undefined || seen.has(provider.id)) return;
      seen.add(provider.id);
      ordered.push(provider);
    };
    pushUnique(this.providerById(pointerId, queue));
    for (const provider of queue) pushUnique(provider);
    if (ordered.length === 0) throw new NoProvidersConfiguredError();

    // 熔断可用性过滤（provider_router.rs:135-144）。
    const available: Provider[] = [];
    let circuitOpenCount = 0;
    for (const provider of ordered) {
      if (this.breakerFor(options.agent, provider.id).isAvailable()) available.push(provider);
      else circuitOpenCount += 1;
    }
    if (available.length === 0) {
      if (circuitOpenCount === ordered.length) throw new AllProvidersCircuitOpenError(circuitOpenCount);
      throw new NoProvidersConfiguredError();
    }
    const head = available[0];
    if (head === undefined) throw new NoProvidersConfiguredError();
    return { providers: available, failoverChain: true, currentProviderId: this.providerById(pointerId, queue)?.id ?? options.routeProvider.id };
  }

  /** 请求前熔断放行（provider_router.rs:174-192）；占用名额时返回必须持有的 permit。
   * bypass = 本次请求旁路熔断器（单候选或故障转移关闭，forwarder.rs:847-848）。 */
  allowProviderRequest(agent: AgentId, providerId: string, bypass: boolean): ProviderAttempt {
    if (bypass) {
      return { allowed: true, usedHalfOpenPermit: false };
    }
    const breaker = this.breakerFor(agent, providerId);
    const result = breaker.allowRequest();
    return {
      allowed: result.allowed,
      usedHalfOpenPermit: result.usedHalfOpenPermit,
      ...(result.permit !== undefined ? { permit: result.permit } : {}),
    };
  }

  /** 记录结果（provider_router.rs:195-218）。 */
  recordResult(agent: AgentId, providerId: string, usedHalfOpenPermit: boolean, success: boolean, bypass: boolean): void {
    if (bypass) return;
    const breaker = this.breakerFor(agent, providerId);
    if (success) breaker.recordSuccess(usedHalfOpenPermit);
    else breaker.recordFailure(usedHalfOpenPermit);
  }

  /** 单候选旁路时（故障转移关闭），permit 兑现不落计数（cc-switch bypass 分支）。 */
  releasePermitOnly(permit: HalfOpenPermit | undefined): void {
    permit?.release();
  }

  /** DB 健康态被清除时丢掉熔断状态（provider_router.rs:247-258 forget）。 */
  forget(agent: AgentId | null, providerId?: string): void {
    if (agent !== null && providerId !== undefined) {
      this.breakers.delete(`${agent}:${providerId}`);
      return;
    }
    if (agent !== null) {
      const prefix = `${agent}:`;
      for (const key of [...this.breakers.keys()]) {
        if (key.startsWith(prefix)) this.breakers.delete(key);
      }
      return;
    }
    this.breakers.clear();
    this.pointerByBinding.clear();
  }

  snapshot(agent: AgentId, providerId: string): ReturnType<CircuitBreaker['snapshot']> | undefined {
    return this.breakers.get(`${agent}:${providerId}`)?.snapshot();
  }

  breakerSettings(): CircuitBreakerSettings {
    return { ...this.settings };
  }

  defaults(): CircuitBreakerSettings {
    return { ...CIRCUIT_BREAKER_DEFAULTS };
  }

  private providerById(providerId: string | undefined, providers: Provider[]): Provider | undefined {
    if (providerId === undefined) return undefined;
    return providers.find(provider => provider.id === providerId);
  }

  private breakerFor(agent: AgentId, providerId: string): CircuitBreaker {
    const key = `${agent}:${providerId}`;
    const existing = this.breakers.get(key);
    if (existing !== undefined) return existing;
    const breaker = new CircuitBreaker(this.settings, key);
    this.breakers.set(key, breaker);
    return breaker;
  }
}
