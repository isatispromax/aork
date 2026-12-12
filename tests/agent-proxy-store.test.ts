import { describe, expect, it } from 'vitest';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { AorkError } from '@aork/sdk';
import type { ServerPluginContext, SyncTransaction } from '@aork/sdk/server';
import { bindingIdFor, failoverEnabledFor, PROXY_AUTH_PLACEHOLDER, PROXY_ENGINE_SETTINGS_DEFAULTS, proxyRoutePrefix, proxyRouteUrl } from '../plugins/agent-proxy/src/contracts.js';
import { AGENT_PROXY_NAMESPACE, defaultProxySettings, persistence } from '../plugins/agent-proxy/src/persistence/repository.js';
import { providerNeedsRouting } from '../plugins/agent-proxy/src/shared/providerCapabilities.js';
import { createAgentProxyStore, type AgentProxyStore } from '../plugins/agent-proxy/src/server/store.js';
import { providerModelFetchApiFormat } from '../plugins/agent-proxy/src/server/modelFetch.js';
import { GLOBAL_WORKSPACE_ID } from '../plugins/agent-proxy/src/server/bindings.js';
import { bindingIdForSync, createOverrides } from '../plugins/agent-proxy/src/server/overrides.js';
import type { Provider } from '../plugins/agent-proxy/src/shared/types.js';

// ---------------------------------------------------------------------------
// node:sqlite 内存库 + 声明式语句 → OwnerRepository 假实现（零宿主、零真实持久化）
// ---------------------------------------------------------------------------

interface TestHarness {
  store: AgentProxyStore;
  db: DatabaseSync;
  tx: SyncTransaction;
  brokerCalls: Array<{ reference: string; agentId: string }>;
}

function createHarness(): TestHarness {
  const db = new DatabaseSync(':memory:');
  for (const migration of persistence.migrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  const cache = new Map<string, StatementSync>();
  const statementOf = (name: string): StatementSync => {
    const existing = cache.get(name);
    if (existing !== undefined) return existing;
    const prepared = db.prepare(persistence.statements[name]!.sql);
    cache.set(name, prepared);
    return prepared;
  };
  const tx = {} as SyncTransaction;
  const brokerCalls: Array<{ reference: string; agentId: string }> = [];
  const broker = {
    resolveApiKey(reference: string, agentId: string): string {
      brokerCalls.push({ reference, agentId });
      if (reference === 'ref-live') return 'sk-broker-real-key';
      throw new Error('CREDENTIAL_REFERENCE_INVALID');
    },
  };
  const context = {
    repository: {
      all: (name: string, values: readonly unknown[] = []) => statementOf(name).all(...values as never[]),
      run: (_transaction: SyncTransaction, name: string, values: readonly unknown[] = []) => ({
        changes: Number(statementOf(name).run(...values as never[]).changes),
      }),
    },
    transactions: { run: <T,>(execute: (transaction: SyncTransaction) => T): T => execute(tx) },
    owner: { pluginGraphHash: 'test-graph' },
    service: () => broker,
  } as unknown as ServerPluginContext;
  return { store: createAgentProxyStore(context), db, tx, brokerCalls };
}

function claudeProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'p1',
    name: 'Acme 中转',
    settingsConfig: {
      env: {
        ANTHROPIC_BASE_URL: 'https://api.acme.dev',
        ANTHROPIC_AUTH_TOKEN: PROXY_AUTH_PLACEHOLDER,
        ANTHROPIC_MODEL: 'glm-5.3',
      },
    },
    meta: { apiFormat: 'anthropic' },
    apiKeyRef: 'ref-live',
    ...overrides,
  };
}

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
const rawCount = (harness: TestHarness, table: string, where: string, ...values: unknown[]): number => {
  const row = harness.db.prepare(`SELECT COUNT(*) AS count FROM ${AGENT_PROXY_NAMESPACE}${table} WHERE ${where}`).get(...values as never[]) as { count: number };
  return Number(row.count);
};

// ---------------------------------------------------------------------------
// repository CRUD / 幂等 / 排序
// ---------------------------------------------------------------------------

describe('agent-proxy 持久化 repository（node:sqlite 内存库）', () => {
  it('供应商 CRUD：insert → update 原位更新，跨 agent 重复 id 409，端点随 meta 同步', () => {
    const { store, tx } = createHarness();
    const withEndpoint = claudeProvider({
      meta: { apiFormat: 'anthropic', custom_endpoints: { 'https://a.example/v1': { url: 'https://a.example/v1', addedAt: 1000 } } },
    });
    const inserted = store.prepareSaveProvider('claude', withEndpoint);
    expect(inserted.isUpdate).toBe(false);
    store.saveProviderInTx(tx, inserted);
    expect(store.provider('p1')).toMatchObject({ agent: 'claude', provider: { id: 'p1', name: 'Acme 中转' } });
    expect(store.endpoints('p1')).toEqual([{ url: 'https://a.example/v1', addedAt: 1000 }]);

    // 更新：同名 id 第二次 save 走 UPDATE 分支（changes > 0）。
    const updated = store.prepareSaveProvider('claude', claudeProvider({ name: 'Acme 中转 v2' }));
    expect(updated.isUpdate).toBe(true);
    store.saveProviderInTx(tx, updated);
    expect(store.provider('p1')!.provider.name).toBe('Acme 中转 v2');
    // meta 不再声明端点 → provider_endpoints 行被清理。
    expect(store.endpoints('p1')).toEqual([]);

    // (agent, id) 复合唯一：同 id 落到别的 agent 报 PROVIDER_ID_CONFLICT。
    try {
      store.prepareSaveProvider('codex', claudeProvider({ id: 'p1' }));
      throw new Error('expected PROVIDER_ID_CONFLICT');
    } catch (error) {
      expect(error).toBeInstanceOf(AorkError);
      expect((error as AorkError).code).toBe('PROVIDER_ID_CONFLICT');
      expect((error as AorkError).status).toBe(409);
    }
  });

  it('workspace_bindings 的 UPDATE→INSERT 拆分幂等：同键重写不产生第二行，inherit 删除恢复继承', () => {
    const harness = createHarness();
    const { store, tx } = harness;
    store.saveProviderInTx(tx, store.prepareSaveProvider('claude', claudeProvider()));

    const first = store.prepareBinding({ workspaceId: WORKSPACE_ID, agent: 'claude', mode: 'provider', providerId: 'p1' });
    store.bindings.applyBinding(tx, first);
    expect(store.repository.binding(WORKSPACE_ID, 'claude')).toMatchObject({ mode: 'provider', providerId: 'p1' });
    expect(rawCount(harness, 'workspace_bindings', 'workspace_id = ?', WORKSPACE_ID)).toBe(1);

    // 同键覆写走 UPDATE 分支（changes > 0 → 不 INSERT）：仍是单行。
    const second = store.prepareBinding({ workspaceId: WORKSPACE_ID, agent: 'claude', mode: 'route' });
    store.bindings.applyBinding(tx, second);
    expect(store.repository.binding(WORKSPACE_ID, 'claude')).toMatchObject({ mode: 'route' });
    expect(rawCount(harness, 'workspace_bindings', 'workspace_id = ?', WORKSPACE_ID)).toBe(1);

    // inherit = 删除覆盖行（恢复继承全局）。
    store.bindings.applyBinding(tx, store.prepareBinding({ workspaceId: WORKSPACE_ID, agent: 'claude', mode: 'inherit' }));
    expect(store.repository.binding(WORKSPACE_ID, 'claude')).toBeUndefined();

    // 全局默认绑定落在哨兵行。
    store.bindings.applyBinding(tx, store.prepareBinding({ agent: 'codex', mode: 'route' }));
    expect(store.repository.binding('__global__', 'codex')).toMatchObject({ mode: 'route', workspaceId: '__global__' });
  });

  it('proxy_config 单行 UPSERT 幂等；缺行回落 contracts 默认值', () => {
    const { store, tx, db } = createHarness();
    expect(store.proxySettings()).toEqual(defaultProxySettings());
    store.saveProxySettings({ ...defaultProxySettings(), listenPort: 4321 });
    store.saveProxySettings({ ...defaultProxySettings(), listenPort: 4321 });
    expect(store.proxySettings().listenPort).toBe(4321);
    const row = db.prepare(`SELECT COUNT(*) AS count FROM ${AGENT_PROXY_NAMESPACE}proxy_config`).get() as { count: number };
    expect(Number(row.count)).toBe(1);
    // 仍与 contracts 默认只差端口（其余九项未被波及）。
    expect(store.proxySettings().failureThreshold).toBe(PROXY_ENGINE_SETTINGS_DEFAULTS.failureThreshold);
    void tx;
  });

  it('reorderProviders：orderedIds 派生 sortIndex 持久化；未知/缺失/重复 id 分别报错', () => {
    const { store, tx } = createHarness();
    const providers = ['p1', 'p2', 'p3'].map((id, index) => claudeProvider({ id, sortIndex: index }));
    for (const provider of providers) store.saveProviderInTx(tx, store.prepareSaveProvider('claude', provider));

    store.reorderProvidersInTx(tx, store.prepareReorderProviders('claude', { orderedIds: ['p3', 'p1', 'p2'] }));
    expect(store.provider('p3')!.provider.sortIndex).toBe(0);
    expect(store.provider('p1')!.provider.sortIndex).toBe(1);
    expect(store.provider('p2')!.provider.sortIndex).toBe(2);
    // 持久化重放：从库里重新读出的顺序即新 sortIndex。
    const reloaded = store.providers('claude').map(provider => `${provider.id}:${provider.sortIndex}`);
    expect(reloaded).toContain('p3:0');

    const expectError = (run: () => unknown, code: string): void => {
      try {
        run();
        throw new Error(`expected ${code}`);
      } catch (error) {
        expect(error).toBeInstanceOf(AorkError);
        expect((error as AorkError).code).toBe(code);
      }
    };
    expectError(() => store.prepareReorderProviders('claude', { orderedIds: ['p1', 'ghost'] }), 'PROVIDER_UNAVAILABLE');
    expectError(() => store.prepareReorderProviders('claude', { orderedIds: ['p1'] }), 'REORDER_INCOMPLETE');
    expectError(() => store.prepareReorderProviders('claude', { orderedIds: ['p1', 'p1', 'p2', 'p3'] }), 'REORDER_DUPLICATE');
  });

  it('provider_health：阈值内保持健康、达标置不健康、成功归零并保留双时间戳（COALESCE 语义）', () => {
    const { store } = createHarness();
    for (let index = 0; index < 3; index += 1) store.health.recordFailure('claude', 'p1', { errorMessage: 'boom', failureThreshold: 4 }, 1000 + index);
    expect(store.health.snapshot('claude', 'p1')).toMatchObject({ isHealthy: true, consecutiveFailures: 3, lastError: 'boom', lastFailureAt: 1002 });
    store.health.recordFailure('claude', 'p1', { errorMessage: 'boom', failureThreshold: 4 }, 2000);
    expect(store.health.snapshot('claude', 'p1')).toMatchObject({ isHealthy: false, consecutiveFailures: 4 });
    store.health.recordSuccess('claude', 'p1', 3000);
    const recovered = store.health.snapshot('claude', 'p1');
    expect(recovered).toMatchObject({ isHealthy: true, consecutiveFailures: 0, lastSuccessAt: 3000 });
    // UPDATE 分支的 COALESCE：本次只写 last_success_at，旧的 last_failure_at 保留。
    expect(recovered.lastFailureAt).toBe(2000);
  });

  it('请求日志：usage 合成、error_message 截 4096、同语义幂等重放、语义冲突走确定性回退 id', () => {
    const { store } = createHarness();
    const base = { agent: 'claude' as const, providerId: 'p1', model: 'glm-5.3', statusCode: 200, isStreaming: false };
    store.logs.appendLog({ ...base, requestId: 'r1' }, { inputTokens: 11, outputTokens: 7, cacheReadTokens: 2, firstTokenMs: 12 });
    const first = store.logs.listLogs()[0]!;
    expect(first).toMatchObject({ requestId: 'r1', inputTokens: 11, outputTokens: 7, cacheReadTokens: 2, firstTokenMs: 12 });

    // 同 request_id 同语义：幂等跳过。
    const replay = store.logs.appendLog({ ...base, requestId: 'r1' }, { inputTokens: 11, outputTokens: 7, cacheReadTokens: 2 });
    expect(replay.requestId).toBe('r1');
    expect(store.logs.listLogs()).toHaveLength(1);

    // 同 request_id 语义不同：换 `<id>:collision:<sha256>` 回退主键再写。
    const collision = store.logs.appendLog({ ...base, requestId: 'r1', statusCode: 500, errorMessage: 'upstream exploded' });
    expect(collision.requestId).toMatch(/^r1:collision:[0-9a-f]{64}$/);
    expect(store.logs.listLogs()).toHaveLength(2);

    // error_message 落库截断 4096（logger.rs:17）。
    const truncated = store.logs.appendLog({ ...base, requestId: 'r2', errorMessage: 'x'.repeat(5000) });
    expect(truncated.errorMessage).toHaveLength(4096);
  });

  it('请求日志筛选查询：占位符与参数个数一一对应，provider / model 各匹配两列，分页与 total 同一筛选', () => {
    const { store } = createHarness();
    const base = { agent: 'claude' as const, model: 'glm-5.3', statusCode: 200, isStreaming: false };
    store.logs.appendLog({ ...base, requestId: 'r1', providerId: 'p1', providerName: '智谱' }, {});
    store.logs.appendLog({ ...base, requestId: 'r2', providerId: 'p1', model: 'glm-5.3-air' }, {});
    store.logs.appendLog({ ...base, requestId: 'r3', providerId: 'p2', outboundModel: 'glm-5.3' }, {});
    const all: { agent: string | null; provider: string | null; model: string | null; statusCode: number | null; start: number | null; end: number | null } = { agent: null, provider: null, model: null, statusCode: null, start: null, end: null };
    const ids = (filter: typeof all, limit = 20, offset = 0) => store.repository.requestLogsQuery({ ...filter, limit, offset }).map(log => log.requestId).sort();
    expect(ids(all)).toEqual(['r1', 'r2', 'r3']);
    expect(store.repository.requestLogsQueryCount(all)).toBe(3);
    // model 同时匹配 model 与出站 model。
    expect(ids({ ...all, model: 'glm-5.3' })).toEqual(['r1', 'r3']);
    expect(store.repository.requestLogsQueryCount({ ...all, model: 'glm-5.3' })).toBe(2);
    // provider 同时匹配显示名与 id。
    expect(ids({ ...all, provider: '智谱' })).toEqual(['r1']);
    expect(store.repository.requestLogsQueryCount({ ...all, provider: 'p1' })).toBe(2);
    // 分页：每页 2 条，两页拼起来是全量。
    expect(ids(all, 2, 0)).toHaveLength(2);
    expect([...ids(all, 2, 0), ...ids(all, 2, 2)].sort()).toEqual(['r1', 'r2', 'r3']);
  });
});

// ---------------------------------------------------------------------------
// 两枚指针（binding-two-pointers）/ 需路由放行（direct-switch-anyway）/ 队列顺序持久化
// ---------------------------------------------------------------------------

describe('agent-proxy 绑定两枚指针与放行规则', () => {
  it('workspace_bindings 两枚指针并存：route 写路由枚保留直连枚，provider 写直连枚保留路由枚，providerId 为生效镜像', () => {
    const { store, tx } = createHarness();
    const p1 = store.prepareSaveProvider('claude', claudeProvider({ id: 'p1' }));
    const p2 = store.prepareSaveProvider('claude', claudeProvider({ id: 'p2' }));
    store.saveProviderInTx(tx, p1);
    store.saveProviderInTx(tx, p2);

    // 直连到 p1 → 直连枚 = p1；再进入路由到 p2 → 路由枚 = p2，直连枚保留。
    store.bindings.applyBinding(tx, store.prepareBinding({ agent: 'claude', mode: 'provider', providerId: 'p1' }));
    store.bindings.applyBinding(tx, store.prepareBinding({ agent: 'claude', mode: 'route', providerId: 'p2' }));
    const routing = store.repository.binding('__global__', 'claude')!;
    expect(routing).toMatchObject({ mode: 'route', providerId: 'p2', directProviderId: 'p1', routeProviderId: 'p2' });

    // 路由中回直连 p1：providerId 镜像 = p1，路由枚保留（下次开始路由预选）。
    store.bindings.applyBinding(tx, store.prepareBinding({ agent: 'claude', mode: 'provider', providerId: 'p1' }));
    const direct = store.repository.binding('__global__', 'claude')!;
    expect(direct).toMatchObject({ mode: 'provider', providerId: 'p1', directProviderId: 'p1', routeProviderId: 'p2' });

    // 「路由到此」只换路由枚，仍在路由模式。
    store.bindings.applyBinding(tx, store.prepareBinding({ agent: 'claude', mode: 'route', providerId: 'p1' }));
    expect(store.repository.binding('__global__', 'claude')!).toMatchObject({ mode: 'route', providerId: 'p1', routeProviderId: 'p1' });

    // 全局读投影带两枚。
    expect(store.bindings.globalBinding('claude')).toMatchObject({ mode: 'route', directProviderId: 'p1', routeProviderId: 'p1' });
  });

  it('路由模式下直连那家与路由目标都被引用时删除被拒（删除保护查两枚指针）', () => {
    const { store, tx } = createHarness();
    for (const id of ['p1', 'p2']) store.saveProviderInTx(tx, store.prepareSaveProvider('claude', claudeProvider({ id })));
    store.bindings.applyBinding(tx, store.prepareBinding({ agent: 'claude', mode: 'provider', providerId: 'p1' }));
    store.bindings.applyBinding(tx, store.prepareBinding({ agent: 'claude', mode: 'route', providerId: 'p2' }));

    // p1 不在生效镜像列（镜像 = p2），但它是直连那家 → 删除仍被拒。
    try {
      store.prepareDeleteProvider('p1');
      throw new Error('expected PROVIDER_IN_USE');
    } catch (error) {
      expect(error).toBeInstanceOf(AorkError);
      expect((error as AorkError).code).toBe('PROVIDER_IN_USE');
    }
    // p2 是生效路由目标 → 删除被拒。
    try {
      store.prepareDeleteProvider('p2');
      throw new Error('expected PROVIDER_IN_USE');
    } catch (error) {
      expect((error as AorkError).code).toBe('PROVIDER_IN_USE');
    }
  });

  it('需路由的供应商直连绑定照常保存（direct-switch-anyway：只警告不拦截 409）', () => {
    const { store, tx } = createHarness();
    // apiFormat=openai_chat 的 claude 供应商必须经路由转换（providerNeedsRouting）。
    const needsRoute = claudeProvider({ id: 'p1', meta: { apiFormat: 'openai_chat' } });
    store.saveProviderInTx(tx, store.prepareSaveProvider('claude', needsRoute));
    expect(providerNeedsRouting('claude', store.provider('p1')!.provider)).toBe(true);

    const prepared = store.prepareBinding({ agent: 'claude', mode: 'provider', providerId: 'p1' });
    store.bindings.applyBinding(tx, prepared);
    expect(store.repository.binding('__global__', 'claude')).toMatchObject({ mode: 'provider', providerId: 'p1' });
  });

  it('保留 Codex 官方账号卡直连，拒绝无请求地址的官方路由目标', () => {
    const harness = createHarness();
    const { store, tx } = harness;
    const official = { id: 'codex-official-preset', name: 'Codex 官方', category: 'official', settingsConfig: { auth: {} } } satisfies Provider;
    const legacyOfficial = { id: 'codex-official', name: 'Codex 官方旧配置', settingsConfig: { auth: {} } } satisfies Provider;
    const supplier = {
      id: 'codex-supplier',
      name: 'Codex 供应商',
      settingsConfig: { env: { OPENAI_BASE_URL: 'https://supplier.example' } },
      apiKeyRef: 'ref-live',
    } satisfies Provider;
    store.saveProviderInTx(tx, store.prepareSaveProvider('codex', official));
    store.saveProviderInTx(tx, store.prepareSaveProvider('codex', legacyOfficial));
    store.saveProviderInTx(tx, store.prepareSaveProvider('codex', supplier));

    for (const card of [official, legacyOfficial]) {
      store.bindings.applyBinding(tx, store.prepareBinding({ agent: 'codex', mode: 'provider', providerId: card.id }));
      expect(store.bindings.globalBinding('codex')).toMatchObject({ mode: 'provider', providerId: card.id });
      expect(overridesOf(harness, 41234).resolveOverrides({
        workspaceId: WORKSPACE_ID, providerId: 'codex', profileId: 'profile-1', authentication: 'api-key',
      })).toEqual({});
      expect(() => store.prepareBinding({ agent: 'codex', mode: 'route', providerId: card.id }))
        .toThrow(expect.objectContaining({ code: 'ROUTE_PROVIDER_UNSUPPORTED' }));
    }
    store.bindings.applyBinding(tx, store.prepareBinding({ agent: 'codex', mode: 'route', providerId: supplier.id }));
    expect(store.bindings.globalBinding('codex')).toMatchObject({ mode: 'route', providerId: supplier.id });
  });

  it('setFailoverQueue 按新顺序写回成员 sortIndex（上移/下移后顺序持久化），非成员不动', () => {
    const { store, tx } = createHarness();
    const providers = ['p1', 'p2', 'p3'].map((id, index) => claudeProvider({ id, sortIndex: index, inFailoverQueue: true }));
    for (const provider of providers) store.saveProviderInTx(tx, store.prepareSaveProvider('claude', provider));
    // 队列外供应商（sortIndex 3）不得被队列重排波及。
    store.saveProviderInTx(tx, store.prepareSaveProvider('claude', claudeProvider({ id: 'p4', sortIndex: 3 })));

    // p1 上移到第一位后的新顺序 = [p1, p3, p2]（p3 上移一位、p2 下移一位）。
    store.setFailoverQueueInTx(tx, store.prepareSetFailoverQueue('claude', ['p1', 'p3', 'p2']));
    expect(store.provider('p1')!.provider.sortIndex).toBe(0);
    expect(store.provider('p3')!.provider.sortIndex).toBe(1);
    expect(store.provider('p2')!.provider.sortIndex).toBe(2);
    expect(store.provider('p4')!.provider.sortIndex).toBe(3);
    // 候选链顺序（failoverQueue 按 sortIndex）与写入顺序一致。
    expect(store.failoverQueue('claude').map(provider => provider.id)).toEqual(['p1', 'p3', 'p2']);
  });
});

// ---------------------------------------------------------------------------
// 红线：明文 API Key 不入插件表（apiKeyRef 引用语义）
// ---------------------------------------------------------------------------

describe('agent-proxy 红线：明文 API Key 永不入插件表', () => {
  const plaintextLocations: Array<{ label: string; settingsConfig: Record<string, unknown> }> = [
    { label: 'apiKey', settingsConfig: { apiKey: 'sk-plaintext' } },
    { label: 'env.ANTHROPIC_AUTH_TOKEN', settingsConfig: { env: { ANTHROPIC_AUTH_TOKEN: 'sk-plaintext' } } },
    { label: 'env.GEMINI_API_KEY', settingsConfig: { env: { GEMINI_API_KEY: 'sk-plaintext' } } },
    { label: 'env.CODEX_API_KEY', settingsConfig: { env: { CODEX_API_KEY: 'sk-plaintext' } } },
    { label: 'auth.OPENAI_API_KEY', settingsConfig: { auth: { OPENAI_API_KEY: 'sk-plaintext' } } },
    { label: 'Codex TOML token', settingsConfig: { config: 'model_provider = "custom"\nexperimental_bearer_token = "sk-plaintext"\n' } },
  ];

  it.each(plaintextLocations)('已知 Key 落点出现真值即拒绝：$label', ({ settingsConfig }) => {
    const { store } = createHarness();
    const provider = claudeProvider({ settingsConfig });
    delete provider.apiKeyRef;
    try {
      store.prepareSaveProvider('claude', provider);
      throw new Error('expected PLAINTEXT_KEY_FORBIDDEN');
    } catch (error) {
      expect(error).toBeInstanceOf(AorkError);
      expect((error as AorkError).code).toBe('PLAINTEXT_KEY_FORBIDDEN');
      expect((error as AorkError).status).toBe(400);
    }
  });

  it.each([
    { label: '空串', value: '' },
    { label: '${...} 模板', value: '${ANTHROPIC_API_KEY}' },
    { label: 'PROXY_MANAGED 占位符', value: PROXY_AUTH_PLACEHOLDER },
  ])('配置里允许的非明文值放行：$label', ({ value }) => {
    const { store } = createHarness();
    const prepared = store.prepareSaveProvider('claude', claudeProvider({
      settingsConfig: { env: { ANTHROPIC_AUTH_TOKEN: value, ANTHROPIC_BASE_URL: 'https://api.acme.dev' } },
    }));
    expect(prepared.isUpdate).toBe(false);
  });

  it('apiKeyRef 引用语义：解密只经 broker 内存发生，落库 JSON 只有引用没有明文', () => {
    const harness = createHarness();
    const prepared = harness.store.prepareSaveProvider('claude', claudeProvider());
    expect(harness.brokerCalls).toEqual([{ reference: 'ref-live', agentId: 'claude' }]);
    harness.store.saveProviderInTx(harness.tx, prepared);
    const row = harness.db.prepare(`SELECT record FROM ${AGENT_PROXY_NAMESPACE}providers WHERE id = 'p1'`).get() as { record: string };
    const stored = JSON.parse(row.record) as Record<string, unknown>;
    expect(stored['apiKeyRef']).toBe('ref-live');
    expect(row.record).not.toContain('sk-broker-real-key');
    expect(row.record).not.toContain('sk-');

    // 引用不可解析 → fail closed CREDENTIAL_UNREADABLE(503)。
    try {
      harness.store.prepareSaveProvider('claude', claudeProvider({ apiKeyRef: 'ref-missing' }));
      throw new Error('expected CREDENTIAL_UNREADABLE');
    } catch (error) {
      expect(error).toBeInstanceOf(AorkError);
      expect((error as AorkError).code).toBe('CREDENTIAL_UNREADABLE');
      expect((error as AorkError).status).toBe(503);
    }
  });
});

// ---------------------------------------------------------------------------
// LAUNCH_OVERRIDES 项目级绑定端到端（store 绑定解析 + broker 解密 + 覆写装配）
// ---------------------------------------------------------------------------

function overridesOf(harness: TestHarness, listenPort?: number) {
  return createOverrides({
    bindings: harness.store.bindings,
    failoverQueue: agent => failoverEnabledFor(harness.store.proxySettings(), agent) ? harness.store.failoverQueue(agent) : [],
    credentials: {
      resolveApiKey: (reference: string, providerId: string) => {
        harness.brokerCalls.push({ reference, agentId: providerId });
        if (reference === 'ref-live') return 'sk-broker-real-key';
        throw new Error('CREDENTIAL_REFERENCE_INVALID');
      },
    },
    listenState: () => (listenPort === undefined ? undefined : { port: listenPort }),
  });
}

describe('LAUNCH_OVERRIDES 项目级代理绑定端到端', () => {
  it('route 绑定：注入回环 base URL 与 PROXY_MANAGED 占位符，bindingId 与引擎路由同源', async () => {
    const harness = createHarness();
    const queueHead = claudeProvider({ id: 'p-queue', name: '队列头', settingsConfig: { env: { ANTHROPIC_BASE_URL: 'https://relay.example', ANTHROPIC_MODEL: 'glm-5.3' } }, inFailoverQueue: true, sortIndex: 0 });
    delete queueHead.apiKeyRef;
    harness.store.saveProviderInTx(harness.tx, harness.store.prepareSaveProvider('claude', queueHead));
    // 全局默认 route 绑定（无 providerId = 路由到队列头）。
    harness.store.bindings.applyBinding(harness.tx, harness.store.prepareBinding({ agent: 'claude', mode: 'route' }));

    const overrides = overridesOf(harness, 41234);
    const input = { workspaceId: WORKSPACE_ID, providerId: 'claude', profileId: 'profile-1', authentication: 'api-key' as const };
    const result = overrides.resolveOverrides(input);
    const bindingId = bindingIdForSync(GLOBAL_WORKSPACE_ID, 'claude');
    expect(result.ANTHROPIC_BASE_URL).toBe(proxyRouteUrl(41234, bindingId, 'claude'));
    expect(result.ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:41234${proxyRoutePrefix(bindingId, 'claude')}`);
    expect(result.ANTHROPIC_AUTH_TOKEN).toBe(PROXY_AUTH_PLACEHOLDER);
    // 占位符只落 AUTH_TOKEN、绝不落 ANTHROPIC_API_KEY（cc-switch claude.rs:1107-1129）。
    expect(result.ANTHROPIC_API_KEY).toBeNull();
    expect(result.ANTHROPIC_MODEL).toBe('glm-5.3');
    // 同步派生与 contracts 异步派生逐字节一致（路由反解与注入共用同一 id）。
    expect(bindingId).toBe(await bindingIdFor(GLOBAL_WORKSPACE_ID, 'claude'));
    // route 态不取真凭据：broker 零调用（本用例没有任何 ref-live 供应商行）。
    expect(harness.brokerCalls).toHaveLength(0);

    harness.store.bindings.applyBinding(harness.tx, harness.store.prepareBinding({
      workspaceId: WORKSPACE_ID, agent: 'claude', mode: 'route', providerId: queueHead.id,
    }));
    expect(overrides.resolveOverrides(input).ANTHROPIC_BASE_URL).toBe(proxyRouteUrl(
      41234, bindingIdForSync(WORKSPACE_ID, 'claude'), 'claude',
    ));
  });
    // route 态不取真凭据：broker 零调用（存车头也不解密）。

  it('直连供应商绑定：注入 base URL 与解密真凭据，绝不注入占位符', () => {
    const harness = createHarness();
    harness.store.saveProviderInTx(harness.tx, harness.store.prepareSaveProvider('claude', claudeProvider()));
    harness.store.bindings.applyBinding(harness.tx, harness.store.prepareBinding({ workspaceId: WORKSPACE_ID, agent: 'claude', mode: 'provider', providerId: 'p1' }));

    const result = overridesOf(harness, 41234).resolveOverrides({ workspaceId: WORKSPACE_ID, providerId: 'claude', profileId: 'profile-1', authentication: 'api-key' });
    expect(result.ANTHROPIC_BASE_URL).toBe('https://api.acme.dev');
    expect(result.ANTHROPIC_AUTH_TOKEN).toBe('sk-broker-real-key');
    expect(result.ANTHROPIC_MODEL).toBe('glm-5.3');
    // 凭据归属粒度是 Agent id（credentials.ts:23-25）：broker 收到的归属是
    // 'claude' 而非供应商记录 id 'p1'——拿记录 id 去解析必被真实 broker 的
    // 严格相等校验拒绝（agent-profiles/server.ts:96-99）。前几次来自保存预检，
    // 最后一次是 resolveOverrides 的直连解密。
    expect(harness.brokerCalls.length).toBeGreaterThan(0);
    expect(harness.brokerCalls.every(call => call.agentId === 'claude')).toBe(true);
    expect(harness.brokerCalls.some(call => call.agentId === 'p1')).toBe(false);
    expect(harness.brokerCalls.at(-1)).toEqual({ reference: 'ref-live', agentId: 'claude' });
    expect(Object.values(result).some(value => value === PROXY_AUTH_PLACEHOLDER)).toBe(false);
    expect(result.ANTHROPIC_API_KEY).toBeNull();
  });

  it('未配置绑定的项目与非 api-key 档案零注入', () => {
    const harness = createHarness();
    const overrides = overridesOf(harness, 41234);
    // 双层都没有绑定：直连官方零注入。
    expect(overrides.resolveOverrides({ workspaceId: WORKSPACE_ID, providerId: 'claude', profileId: 'profile-1', authentication: 'api-key' })).toEqual({});
    // 自身登录态档案：绑定模型不生效（即使装了 listenState）。
    expect(overrides.resolveOverrides({ workspaceId: WORKSPACE_ID, providerId: 'claude', profileId: 'profile-1', authentication: 'native-oauth' })).toEqual({});
    // 非 agent 类型（custom）：没有绑定行，零注入。
    expect(overrides.resolveOverrides({ workspaceId: WORKSPACE_ID, providerId: 'custom', profileId: 'profile-1', authentication: 'api-key' })).toEqual({});
  });

  it('route 态引擎未监听 fail closed：AGENT_PROXY_UNAVAILABLE(503)', () => {
    const harness = createHarness();
    harness.store.bindings.applyBinding(harness.tx, harness.store.prepareBinding({ agent: 'claude', mode: 'route' }));
    try {
      overridesOf(harness).resolveOverrides({ workspaceId: WORKSPACE_ID, providerId: 'claude', profileId: 'profile-1', authentication: 'api-key' });
      throw new Error('expected AGENT_PROXY_UNAVAILABLE');
    } catch (error) {
      expect(error).toBeInstanceOf(AorkError);
      expect((error as AorkError).code).toBe('AGENT_PROXY_UNAVAILABLE');
      expect((error as AorkError).status).toBe(503);
    }
  });

  it('已保存的旧官方卡路由会提示切回官方直连', () => {
    const harness = createHarness();
    const official = { id: 'codex-official', name: 'Codex 官方账号', category: 'official' as const, settingsConfig: { auth: {}, config: '' } };
    harness.store.saveProviderInTx(harness.tx, harness.store.prepareSaveProvider('codex', official));
    const prepared = harness.store.bindings.prepareBinding({ agent: 'codex', mode: 'route' });
    harness.store.bindings.applyBinding(harness.tx, { ...prepared, providerId: official.id, routeProviderId: official.id });

    const input = { workspaceId: WORKSPACE_ID, providerId: 'codex', profileId: 'profile-1', authentication: 'api-key' as const };
    const overrides = overridesOf(harness, 41234);
    expect(() => overrides.resolveOverrides(input)).toThrow(expect.objectContaining({ code: 'ROUTE_PROVIDER_UNSUPPORTED' }));
    harness.store.saveProxySettings({ ...harness.store.proxySettings(), failoverEnabledByAgent: { codex: true } });
    expect(() => overrides.resolveOverrides(input)).toThrow(expect.objectContaining({ code: 'ROUTE_PROVIDER_UNSUPPORTED' }));

    const fallback = {
      id: 'fallback-codex', name: 'Codex 备用供应商', inFailoverQueue: true, settingsConfig: { baseUrl: 'https://fallback.example' }, apiKeyRef: 'ref-live',
    } satisfies Provider;
    harness.store.saveProviderInTx(harness.tx, harness.store.prepareSaveProvider('codex', fallback));
    expect(overrides.resolveOverrides(input)).toMatchObject({
      OPENAI_BASE_URL: proxyRouteUrl(41234, bindingIdForSync(GLOBAL_WORKSPACE_ID, 'codex'), 'codex'),
      OPENAI_API_KEY: PROXY_AUTH_PLACEHOLDER,
    });
    harness.store.saveProxySettings({ ...harness.store.proxySettings(), failoverEnabledByAgent: { codex: false } });
    expect(() => overrides.resolveOverrides(input)).toThrow(expect.objectContaining({ code: 'ROUTE_PROVIDER_UNSUPPORTED' }));
  });
});

// ---------------------------------------------------------------------------
// providerId 拉模型分支的 apiFormat 透传/覆写通道（store fetchModels → modelFetch）
// ---------------------------------------------------------------------------

describe('providerModelFetchApiFormat：拉模型接口格式派生', () => {
  it('覆写优先透传；claude 映射 gemini_native；gemini 固定 google-generative-ai；codex 按 meta', () => {
    const claudeGeminiNative = claudeProvider({ meta: { apiFormat: 'gemini_native' } });
    // 载荷 apiFormat 的透传/覆写通道：任何 Agent 都原样生效。
    expect(providerModelFetchApiFormat('claude', claudeGeminiNative, 'openai_chat')).toBe('openai_chat');
    expect(providerModelFetchApiFormat('gemini', { meta: {} }, 'openai_chat')).toBe('openai_chat');
    // claude 卡片：gemini_native → google-generative-ai（model-fetch.ts claudeModelFetchApiFormat），
    // 其余格式不映射（沿用默认 Bearer + /v1/models）。
    expect(providerModelFetchApiFormat('claude', claudeGeminiNative)).toBe('google-generative-ai');
    expect(providerModelFetchApiFormat('claude', claudeProvider())).toBeUndefined();
    // gemini 固定 google-generative-ai：Gemini CLI 只说原生协议（v1beta + x-goog-api-key，
    // cc-switch GeminiFormFields.tsx:99-107 #8546），缺省 Bearer 形态官方 401、网关回 0 条。
    expect(providerModelFetchApiFormat('gemini', { meta: {} })).toBe('google-generative-ai');
    // codex 按供应商 meta.apiFormat，缺省 undefined（Responses 原生直连形态）。
    expect(providerModelFetchApiFormat('codex', { meta: { apiFormat: 'openai_chat' } })).toBe('openai_chat');
    expect(providerModelFetchApiFormat('codex', { meta: {} })).toBeUndefined();
  });
});
