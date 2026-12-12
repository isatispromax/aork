import { describe, expect, it } from 'vitest';
import { CircuitBreaker, CIRCUIT_BREAKER_DEFAULTS } from '../plugins/agent-proxy/src/server/proxy/circuitBreaker.js';
import { AllProvidersCircuitOpenError, NoProvidersConfiguredError, ProviderRouter } from '../plugins/agent-proxy/src/server/proxy/router.js';
import { PROXY_ENGINE_SETTINGS_DEFAULTS, type AgentId } from '../plugins/agent-proxy/src/contracts.js';
import type { Provider } from '../plugins/agent-proxy/src/shared/types.js';
import { startFakeUpstream, startTestEngine, type FakeUpstream, type TestEngine } from './fixtures/agent-proxy-engine.js';
import type { ServerResponse } from 'node:http';

function relayProvider(id: string, upstreamPort: number): Provider {
  return {
    id,
    name: `中转-${id}`,
    settingsConfig: { env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstreamPort}` } },
    meta: { apiFormat: 'anthropic' },
    apiKeyRef: `ref-${id}`,
  };
}

const REQUEST_BODY = JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'ping' }] });

async function postTo(engine: TestEngine, agent: AgentId = 'claude'): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`http://127.0.0.1:${engine.port}/b/${engine.bindingId}/${agent}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: REQUEST_BODY,
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

// ---------------------------------------------------------------------------
// 熔断器单测（显式 now 时间戳，无 sleep）
// ---------------------------------------------------------------------------

describe('CircuitBreaker（cc-switch circuit_breaker.rs 语义）', () => {
  it('默认参数与 contracts.ts 的引擎默认一致', () => {
    expect(CIRCUIT_BREAKER_DEFAULTS).toEqual({ failureThreshold: 4, successThreshold: 2, recoverySeconds: 60, errorRatePercent: 60, minSamples: 10 });
    expect(PROXY_ENGINE_SETTINGS_DEFAULTS.failureThreshold).toBe(CIRCUIT_BREAKER_DEFAULTS.failureThreshold);
    expect(PROXY_ENGINE_SETTINGS_DEFAULTS.successThreshold).toBe(CIRCUIT_BREAKER_DEFAULTS.successThreshold);
    expect(PROXY_ENGINE_SETTINGS_DEFAULTS.breakerRecoverySeconds).toBe(CIRCUIT_BREAKER_DEFAULTS.recoverySeconds);
    expect(PROXY_ENGINE_SETTINGS_DEFAULTS.errorRatePercent).toBe(CIRCUIT_BREAKER_DEFAULTS.errorRatePercent);
    expect(PROXY_ENGINE_SETTINGS_DEFAULTS.minSamples).toBe(CIRCUIT_BREAKER_DEFAULTS.minSamples);
  });

  it('连续失败达到 failureThreshold 才熔断；成功重置计数', () => {
    const breaker = new CircuitBreaker({ ...CIRCUIT_BREAKER_DEFAULTS }, 'test');
    for (let index = 0; index < 3; index += 1) breaker.recordFailure(false);
    expect(breaker.snapshot()).toMatchObject({ state: 'closed', consecutiveFailures: 3 });
    breaker.recordSuccess(false);
    expect(breaker.snapshot().consecutiveFailures).toBe(0);
    for (let index = 0; index < 4; index += 1) breaker.recordFailure(false);
    expect(breaker.snapshot().state).toBe('open');
  });

  it('open 在恢复窗口内拒绝请求，到期转 half_open 且探测名额只有一个', () => {
    const breaker = new CircuitBreaker({ ...CIRCUIT_BREAKER_DEFAULTS }, 'test');
    for (let index = 0; index < 4; index += 1) breaker.recordFailure(false);
    const openedAt = Date.now();
    expect(breaker.allowRequest(openedAt + 1000).allowed).toBe(false);
    expect(breaker.isAvailable(openedAt + 59_000)).toBe(false);
    expect(breaker.isAvailable(openedAt + 61_000)).toBe(true);
    // half_open：单名额探测；名额被占用时拒绝，归还后放行。
    const first = breaker.allowRequest(openedAt + 61_000);
    expect(first.allowed).toBe(true);
    expect(first.usedHalfOpenPermit).toBe(true);
    expect(first.permit).toBeDefined();
    expect(breaker.allowRequest(openedAt + 61_000).allowed).toBe(false);
    first.permit!.release();
    expect(breaker.allowRequest(openedAt + 61_000).allowed).toBe(true);
  });

  it('half_open 探测失败立即回 open；连续成功达到 successThreshold 才闭合', () => {
    const breaker = new CircuitBreaker({ ...CIRCUIT_BREAKER_DEFAULTS }, 'test');
    for (let index = 0; index < 4; index += 1) breaker.recordFailure(false);
    const at = Date.now() + 61_000;
    const probe = breaker.allowRequest(at);
    expect(probe.usedHalfOpenPermit).toBe(true);
    breaker.recordFailure(true);
    expect(breaker.snapshot().state).toBe('open');

    const at2 = at + 61_000;
    const probe1 = breaker.allowRequest(at2);
    breaker.recordSuccess(true);
    expect(breaker.snapshot()).toMatchObject({ state: 'half_open', consecutiveSuccesses: 1 });
    const probe2 = breaker.allowRequest(at2);
    expect(probe2.allowed).toBe(true);
    breaker.recordSuccess(true);
    expect(breaker.snapshot().state).toBe('closed');
    expect(breaker.snapshot().totalRequests).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 路由器：候选链排序 / 指针 / 全熔断 / 恢复
// ---------------------------------------------------------------------------

describe('ProviderRouter 候选链与指针', () => {
  const providers = (): Provider[] => [
    { id: 'p-a', name: 'A', settingsConfig: {} },
    { id: 'p-b', name: 'B', settingsConfig: {} },
    { id: 'p-c', name: 'C', settingsConfig: {} },
  ];

  function openBreaker(router: ProviderRouter, agent: AgentId, providerId: string): void {
    for (let index = 0; index < 4; index += 1) router.recordResult(agent, providerId, false, false, false);
  }

  it('故障转移关闭只试当前供应商；开启按队列序，指针供应商提到队首', () => {
    const router = new ProviderRouter(PROXY_ENGINE_SETTINGS_DEFAULTS);
    const queue = providers();
    const base = { bindingId: 'b1', agent: 'claude' as AgentId, queueProviders: queue };

    const closed = router.candidateChain({ ...base, routeProvider: queue[0]!, failoverEnabled: false });
    expect(closed.providers.map(provider => provider.id)).toEqual(['p-a']);
    expect(closed.failoverChain).toBe(false);

    const chain = router.candidateChain({ ...base, routeProvider: queue[0]!, failoverEnabled: true });
    expect(chain.providers.map(provider => provider.id)).toEqual(['p-a', 'p-b', 'p-c']);

    router.setPointer('b1', 'p-c');
    const withPointer = router.candidateChain({ ...base, routeProvider: queue[0]!, failoverEnabled: true });
    expect(withPointer.providers.map(provider => provider.id)).toEqual(['p-c', 'p-a', 'p-b']);
    expect(router.pointerFor('b1')).toBe('p-c');
  });

  it('熔断供应商被跳过；全熔断抛 AllProvidersCircuitOpenError', () => {
    const router = new ProviderRouter(PROXY_ENGINE_SETTINGS_DEFAULTS);
    const queue = providers();
    const base = { bindingId: 'b2', agent: 'claude' as AgentId, routeProvider: queue[0]!, failoverEnabled: true, queueProviders: queue };
    openBreaker(router, 'claude', 'p-a');
    const chain = router.candidateChain(base);
    expect(chain.providers.map(provider => provider.id)).toEqual(['p-b', 'p-c']);

    openBreaker(router, 'claude', 'p-b');
    openBreaker(router, 'claude', 'p-c');
    try {
      router.candidateChain(base);
      throw new Error('expected AllProvidersCircuitOpenError');
    } catch (error) {
      expect(error).toBeInstanceOf(AllProvidersCircuitOpenError);
      expect((error as AllProvidersCircuitOpenError).message).toContain('全部处于熔断状态');
    }
  });

  it('主供应商熔断恢复（half_open→closed）后重新回到候选链，指针随成功切回主供应商', () => {
    // recoverySeconds=0（bounds 允许 0-300）：免去墙钟等待，下一步检查即转 half_open。
    const router = new ProviderRouter({ ...PROXY_ENGINE_SETTINGS_DEFAULTS, failureThreshold: 4, successThreshold: 2, breakerRecoverySeconds: 0, errorRatePercent: 60, minSamples: 10 });
    const queue = providers().slice(0, 2);
    const base = { bindingId: 'b3', agent: 'claude' as AgentId, routeProvider: queue[0]!, failoverEnabled: true, queueProviders: queue };

    openBreaker(router, 'claude', 'p-a');
    router.setPointer('b3', 'p-b');
    // recoverySeconds=0：下一次候选链检查即把 p-a 转 half_open 并视为可用
    //（排在指针供应商之后）。
    expect(router.candidateChain(base).providers.map(provider => provider.id)).toEqual(['p-b', 'p-a']);

    // p-a 恢复（半开放行 → 连续 2 次成功闭合）。
    const probe = router.allowProviderRequest('claude', 'p-a', false);
    expect(probe.allowed).toBe(true);
    router.recordResult('claude', 'p-a', probe.usedHalfOpenPermit, true, false);
    const probe2 = router.allowProviderRequest('claude', 'p-a', false);
    router.recordResult('claude', 'p-a', probe2.usedHalfOpenPermit, true, false);
    expect(router.snapshot('claude', 'p-a')?.state).toBe('closed');

    // 主供应商重新成为队列成员；引擎侧下一次请求成功时会把内存指针切回
    // 主供应商（不写库）——端到端版本见下方引擎用例。
    router.setPointer('b3', 'p-a');
    expect(router.candidateChain(base).providers.map(provider => provider.id)).toEqual(['p-a', 'p-b']);
    expect(router.pointerFor('b3')).toBe('p-a');
  });

  it('空队列抛 NoProvidersConfiguredError', () => {
    const router = new ProviderRouter(PROXY_ENGINE_SETTINGS_DEFAULTS);
    try {
      router.candidateChain({ bindingId: 'b4', agent: 'claude', routeProvider: { id: 'ghost', name: 'ghost', settingsConfig: {} }, failoverEnabled: true, queueProviders: [] });
      throw new Error('expected NoProvidersConfiguredError');
    } catch (error) {
      expect(error).toBeInstanceOf(NoProvidersConfiguredError);
    }
  });
});

// ---------------------------------------------------------------------------
// 引擎端到端：队列切换 / 熔断跳过 / 恢复回主供应商（进程内假上游）
// ---------------------------------------------------------------------------

/** 双上游夹具：primary/backup 的 200/500 由 flag 就地翻转（引擎由各用例自建）。 */
async function withTwoUpstreams(
  run: (fixture: { primary: FakeUpstream; backup: FakeUpstream; flipPrimary: (ok: boolean) => void; flipBackup: (ok: boolean) => void }) => Promise<void>,
): Promise<void> {
  let primaryOk = false;
  let backupOk = true;
  const reply = (ok: boolean, name: string, res: ServerResponse): void => {
    if (ok) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: `msg_${name}`, type: 'message', role: 'assistant', content: [], usage: { input_tokens: 1, output_tokens: 1 } }));
    } else {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'api_error', message: `${name} 已宕机` } }));
    }
  };
  const primary = await startFakeUpstream((_request, res) => { reply(primaryOk, 'primary', res); });
  const backup = await startFakeUpstream((_request, res) => { reply(backupOk, 'backup', res); });
  try {
    await run({
      primary,
      backup,
      flipPrimary: ok => { primaryOk = ok; },
      flipBackup: ok => { backupOk = ok; },
    });
  } finally {
    await primary.close();
    await backup.close();
  }
}

describe('agent-proxy 引擎故障转移与熔断（端到端）', () => {
  it('默认阈值（contracts failureThreshold=4）下连续失败双双熔断：队列候选耗尽前每次尝试都出站，之后 503 且零出站', async () => {
    await withTwoUpstreams(async ({ primary, backup, flipBackup }) => {
      const engine = await startTestEngine({
        workspaceId: '00000000-0000-4000-8000-000000000010',
        agent: 'claude',
        provider: relayProvider('p-primary', primary.port),
        apiKeyRef: 'ref-primary',
        apiKey: 'sk-real-key',
        // 不覆盖熔断参数：直接用 contracts 默认（failureThreshold 4 / minSamples 10）。
        settings: { failoverEnabled: true },
        failoverQueue: [relayProvider('p-primary', primary.port), relayProvider('p-backup', backup.port)],
      });
      try {
        expect(PROXY_ENGINE_SETTINGS_DEFAULTS.failureThreshold).toBe(4);
        flipBackup(false);
        // 双上游同时宕机：每个请求按队列序各尝试一次，两家的连续失败同步 +1。
        for (let index = 0; index < 4; index += 1) {
          const response = await postTo(engine);
          expect(response.status).toBe(500);
          expect(response.body).toMatchObject({ error: { type: 'api_error' } });
        }
        expect(primary.requests).toHaveLength(4);
        expect(backup.requests).toHaveLength(4);

        // 第 5 次请求：两家熔断全部打开 → AllProvidersCircuitOpenError → 503，
        // 不再有任何出站请求（熔断跳过即零出站）。
        const response = await postTo(engine);
        expect(response.status).toBe(503);
        expect(response.body).toMatchObject({ error: { type: 'overloaded_error' } });
        expect((response.body['error'] as Record<string, unknown>)['message']).toContain('全部处于熔断状态');
        expect(primary.requests).toHaveLength(4);
        expect(backup.requests).toHaveLength(4);
        expect(engine.logs).toHaveLength(5);
        expect(engine.logs.at(-1)).toMatchObject({ providerId: 'p-primary', statusCode: 503 });

        // 请求日志：失败按请求汇总到最后尝试的供应商（p-backup）名下，
        // 每请求一条；熔断全开后的 503 记到绑定供应商（p-primary）名下。
        expect(engine.logs.slice(0, 4).every(record => record.providerId === 'p-backup' && record.statusCode === 500 && record.errorMessage !== undefined)).toBe(true);
        expect(engine.switches).toHaveLength(0); // 从未成功，无切换
      } finally {
        await engine.close();
      }
    });
  });

  it('故障转移开启时队列按序接管：主供应商 500 → 备胎 200，切换回调恰好一次', async () => {
    await withTwoUpstreams(async ({ primary, backup }) => {
      const engine = await startTestEngine({
        workspaceId: '00000000-0000-4000-8000-000000000013',
        agent: 'claude',
        provider: relayProvider('p-primary', primary.port),
        mode: 'route',
        apiKeyRef: 'ref-primary',
        apiKey: 'sk-real-key',
        settings: { failoverEnabled: true },
        failoverQueue: [relayProvider('p-primary', primary.port), relayProvider('p-backup', backup.port)],
      });
      try {
        // 主供应商 500（连续失败 1，未达阈值 4）→ 备胎接管。
        const first = await postTo(engine);
        expect(first.status).toBe(200);
        expect(primary.requests).toHaveLength(1);
        expect(backup.requests).toHaveLength(1);
        expect(engine.credentialCalls).toEqual([
          { providerId: 'p-primary', apiKeyRef: 'ref-p-primary' },
          { providerId: 'p-backup', apiKeyRef: 'ref-p-backup' },
        ]);
        expect(engine.switches).toEqual([{ agent: 'claude', from: 'p-primary', to: 'p-backup' }]);
        expect(engine.logs[0]).toMatchObject({ providerId: 'p-backup', statusCode: 200 });

        // 指针已在备胎：后续请求直接命中，主供应商不再被打、无重复切换回调。
        for (let index = 0; index < 2; index += 1) {
          const ok = await postTo(engine);
          expect(ok.status).toBe(200);
        }
        expect(primary.requests).toHaveLength(1);
        expect(backup.requests).toHaveLength(3);
        expect(engine.switches).toHaveLength(1);
      } finally {
        await engine.close();
      }
    });
  });

  it('故障转移关闭时只试当前供应商（单候选旁路熔断），备胎零出站', async () => {
    await withTwoUpstreams(async ({ primary, backup }) => {
      const engine = await startTestEngine({
        workspaceId: '00000000-0000-4000-8000-000000000011',
        agent: 'claude',
        provider: relayProvider('p-primary', primary.port),
        apiKeyRef: 'ref-primary',
        apiKey: 'sk-real-key',
        settings: { failoverEnabled: false },
        failoverQueue: [relayProvider('p-primary', primary.port), relayProvider('p-backup', backup.port)],
      });
      try {
        const response = await postTo(engine);
        expect(response.status).toBe(500);
        expect((response.body['error'] as Record<string, unknown>)['message']).toContain('primary 已宕机');
        expect(primary.requests).toHaveLength(1);
        expect(backup.requests).toHaveLength(0);
        expect(engine.switches).toHaveLength(0);
      } finally {
        await engine.close();
      }
    });
  });

  it('熔断恢复后流量回到主供应商（recoverySeconds=0 + 阈值 1 的确定性快路径）', async () => {
    await withTwoUpstreams(async ({ primary, backup, flipPrimary, flipBackup }) => {
      const engine = await startTestEngine({
        workspaceId: '00000000-0000-4000-8000-000000000012',
        agent: 'claude',
        provider: relayProvider('p-primary', primary.port),
        apiKeyRef: 'ref-primary',
        apiKey: 'sk-real-key',
        // 阈值 1 / 恢复 0s 都在 PROXY_SETTING_BOUNDS 内；用于免墙钟等待的确定性恢复。
        settings: { failoverEnabled: true, failureThreshold: 1, successThreshold: 1, breakerRecoverySeconds: 0 },
        failoverQueue: [relayProvider('p-primary', primary.port), relayProvider('p-backup', backup.port)],
      });
      try {
        // req1：主供应商 500 → 立即熔断（阈值 1）→ 备胎接管。
        const first = await postTo(engine);
        expect(first.status).toBe(200);
        expect(engine.switches).toEqual([{ agent: 'claude', from: 'p-primary', to: 'p-backup' }]);
        expect(primary.requests).toHaveLength(1);
        expect(backup.requests).toHaveLength(1);

        // 主供应商恢复、备胎开始 500：req2 → 备胎熔断，半开的主供应商接管。
        flipPrimary(true);
        flipBackup(false);
        const second = await postTo(engine);
        expect(second.status).toBe(200);
        expect(primary.requests).toHaveLength(2);
        expect(backup.requests).toHaveLength(2);
        expect(engine.switches).toEqual([
          { agent: 'claude', from: 'p-primary', to: 'p-backup' },
          { agent: 'claude', from: 'p-backup', to: 'p-primary' },
        ]);

        // req3：指针已回主供应商；请求直连主供应商并闭合熔断。
        const third = await postTo(engine);
        expect(third.status).toBe(200);
        expect(primary.requests).toHaveLength(3);
        expect(backup.requests).toHaveLength(2); // 备胎熔断后零出站
        expect(engine.logs.at(-1)).toMatchObject({ providerId: 'p-primary', statusCode: 200 });
      } finally {
        await engine.close();
      }
    });
  });
});
