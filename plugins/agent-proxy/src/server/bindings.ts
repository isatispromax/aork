/**
 * 双层绑定模型（pkg-store）：每 Agent 一份全局默认绑定 + 按 (workspaceId, agent)
 * 的工作区覆盖（workspace_bindings 表），工作区未覆盖 / mode='inherit' 时回落全局。
 *
 * - 全局默认存 workspace_bindings 的保留哨兵行（GLOBAL_WORKSPACE_ID）：aork 的
 *   workspaceId 是 UUID（plugins/workspace z.uuid()），哨兵永不冲突，六表结构
 *   不必为全局层加表。
 * - resolveEffective 供 LaunchOverrides 服务（server/overrides.ts，总装）与概览
 *   查询共同使用；损坏行 / 悬空 provider 抛 LAUNCH_OVERRIDE_INVALID（fail closed）。
 * - setWorkspaceBinding / switchProvider 的保存预检：
 *   ① mode='provider' 且 provider.apiKeyRef 存在 → 经 credentials.ts 解密一次，
 *     失败即 CREDENTIAL_UNREADABLE(503)（由 credentials.resolveKey 包装）；
 *   ② 直连绑定的供应商若 providerNeedsRouting（shared/providerCapabilities.ts，
 *     cc-switch provider_router 同款谓词）→ 不拦截，照常保存（cc-switch
 *     useProviderActions.ts:207-228 只警告不拦截的放行规则；客户端在未确认时先弹
 *     「请先启动路由」警告 toast）。
 * - 两枚指针并存（cc-switch types/proxy.ts AppModeView，binding-two-pointers）：
 *   写命令按 mode 只写对应一枚，另一枚保留旧行值（路由时记得直连那家、直连时
 *   记得上次路由目标）；providerId 列收敛为生效那枚的镜像。
 */
import { AorkError } from '@aork/sdk';
import type { ReadSnapshot, SyncTransaction } from '@aork/sdk/server';
import { isAgentId } from '../contracts.js';
import type { AgentId, BindingMode, EffectiveBinding, GlobalBinding, WorkspaceBinding } from '../contracts.js';
import { providerBaseUrl } from '../shared/launchOverrides.js';
import { isOfficialDirectOnly, usesAgentDefaultConnection } from '../shared/providerCapabilities.js';
import type { Provider } from '../shared/types.js';
import type { AgentProxyRepository, RawBindingRow } from '../persistence/repository.js';
import type { CredentialResolver } from './credentials.js';

/** 全局默认绑定的哨兵 workspaceId（workspace_bindings 内每 Agent 一行）。 */
export const GLOBAL_WORKSPACE_ID = '__global__';

const BINDING_MODES: readonly BindingMode[] = ['inherit', 'provider', 'route'];

export interface LoadProvider { (agent: AgentId, providerId: string): Provider | undefined }

export interface BindingServiceDeps {
  repository: AgentProxyRepository;
  credentials: CredentialResolver;
  /** 按agent 取指定供应商（store 提供；不存在返回 undefined）。 */
  loadProvider: LoadProvider;
  /** 故障转移队列头（route 态生效卡的供应商投影；空队列 undefined）。 */
  queueHead: (agent: AgentId) => Provider | undefined;
}

export interface WorkspaceBindingInput {
  /** undefined = 全局默认绑定；否则为工作区 UUID。 */
  workspaceId?: string;
  agent: AgentId;
  mode: BindingMode;
  providerId?: string;
}

/** 校验后的绑定写入（prepare 产物；execute 只做 upsert/delete）。 */
export interface PreparedBinding {
  workspaceId: string | undefined;
  agent: AgentId;
  /** 'inherit' 仅工作区层合法：执行侧删除该行（恢复继承）。 */
  mode: BindingMode;
  /** 生效那枚的供应商 id（mode='provider' 的直连那家 / mode='route' 的路由目标）。 */
  providerId?: string;
  /** 本次写入直连那枚的值；applyBinding 时未给则保留旧行值（两枚并存）。 */
  directProviderId?: string;
  /** 本次写入路由那枚的值；applyBinding 时未给则保留旧行值。 */
  routeProviderId?: string;
  updatedAt: number;
  /** 全局层（workspaceId 未传）= true。 */
  isGlobal: boolean;
}

export interface BindingService {
  workspaceBinding(workspaceId: string, agent: AgentId, tx?: ReadSnapshot): WorkspaceBinding | undefined;
  listWorkspaceBindings(tx?: ReadSnapshot): WorkspaceBinding[];
  globalBinding(agent: AgentId, tx?: ReadSnapshot): GlobalBinding | undefined;
  /** 工作区覆盖 → 全局默认回落；两端都没有时 = 直连官方（mode 'provider' 无 provider）。 */
  resolveEffective(workspaceId: string, agent: AgentId, tx?: ReadSnapshot): EffectiveBinding;
  /** 代理地址取绑定记录所在的作用域，继承全局时使用哨兵。 */
  resolveEffectiveScope(workspaceId: string, agent: AgentId, tx?: ReadSnapshot): { binding: EffectiveBinding; bindingWorkspaceId: string };
  /** 保存预检（凭据解析一次 + 直连路由资格）；返回 prepared 供 durable execute 使用。 */
  prepareBinding(input: WorkspaceBindingInput): PreparedBinding;
  /** prepare 之后的同步落库（durable execute / 概览内部调用）。 */
  applyBinding(transaction: SyncTransaction, prepared: PreparedBinding): void;
}

function parseBindingRow(row: RawBindingRow, sentinelExpected: boolean): WorkspaceBinding {
  if (!isAgentId(row.agent)) {
    throw new AorkError('LAUNCH_OVERRIDE_INVALID', `绑定行的 agent 无效：${row.agent}`, 500);
  }
  if (!(BINDING_MODES as readonly string[]).includes(row.mode)) {
    throw new AorkError('LAUNCH_OVERRIDE_INVALID', `绑定行的 mode 无效：${row.mode}`, 500);
  }
  if (sentinelExpected && row.mode === 'inherit') {
    throw new AorkError('LAUNCH_OVERRIDE_INVALID', '全局默认绑定不允许「继承」模式', 500);
  }
  const binding: WorkspaceBinding = {
    workspaceId: row.workspaceId,
    agent: row.agent,
    mode: row.mode as BindingMode,
    updatedAt: row.updatedAt,
  };
  if (row.providerId !== null) binding.providerId = row.providerId;
  if (row.directProviderId !== null) binding.directProviderId = row.directProviderId;
  if (row.routeProviderId !== null) binding.routeProviderId = row.routeProviderId;
  return binding;
}

export function createBindingService(deps: BindingServiceDeps): BindingService {
  const { repository, credentials, loadProvider, queueHead } = deps;

  function requireProvider(agent: AgentId, providerId: string, workspaceId?: string): Provider {
    const provider = loadProvider(agent, providerId);
    if (!provider) {
      throw new AorkError(
        workspaceId === undefined ? 'PROVIDER_UNAVAILABLE' : 'LAUNCH_OVERRIDE_INVALID',
        workspaceId === undefined
          ? '供应商不存在或已被删除'
          : '绑定的供应商不存在或已被删除；请重新保存该绑定',
        404,
      );
    }
    return provider;
  }

  function effectiveFromBinding(agent: AgentId, mode: BindingMode, providerId: string | undefined): EffectiveBinding {
    if (mode === 'route') {
      // 路由目标优先（「路由到此」写入的绑定行 routeProviderId，两枚指针语义），
      // 未指定（旧行 / 工作区 route 覆盖不带目标）回落队列头（候选链首）。
      const target = providerId !== undefined ? loadProvider(agent, providerId) : undefined;
      if (target !== undefined) return { mode: 'route', provider: target };
      const head = queueHead(agent);
      return head ? { mode: 'route', provider: head } : { mode: 'route' };
    }
    if (!providerId) return { mode: 'provider' };
    const provider = loadProvider(agent, providerId);
    // deleteProvider 拦截了被绑定供应商的删除；此处悬空只能是记录损坏，fail closed。
    if (!provider) {
      throw new AorkError('LAUNCH_OVERRIDE_INVALID', '绑定的供应商不存在或已被删除；请重新保存该绑定', 409);
    }
    return { mode: 'provider', provider };
  }

  const service: BindingService = {
    workspaceBinding(workspaceId, agent, tx) {
      const row = repository.binding(workspaceId, agent, tx);
      return row ? parseBindingRow(row, false) : undefined;
    },

    listWorkspaceBindings(tx) {
      return repository.bindings(tx)
        .filter(row => row.workspaceId !== GLOBAL_WORKSPACE_ID)
        .map(row => parseBindingRow(row, false));
    },

    globalBinding(agent, tx) {
      const row = repository.binding(GLOBAL_WORKSPACE_ID, agent, tx);
      return row ? { ...parseBindingRow(row, true), workspaceId: GLOBAL_WORKSPACE_ID } as GlobalBinding : undefined;
    },

    resolveEffective(workspaceId, agent, tx) {
      return service.resolveEffectiveScope(workspaceId, agent, tx).binding;
    },

    resolveEffectiveScope(workspaceId, agent, tx) {
      const override = workspaceId === GLOBAL_WORKSPACE_ID ? undefined : service.workspaceBinding(workspaceId, agent, tx);
      if (override && override.mode !== 'inherit') {
        return { binding: effectiveFromBinding(agent, override.mode, override.providerId), bindingWorkspaceId: override.workspaceId };
      }
      const global = service.globalBinding(agent, tx);
      // 双层都没有配置：直连官方端点（客户端自带的登录/默认端点）。
      return {
        binding: global ? effectiveFromBinding(agent, global.mode, global.providerId) : { mode: 'provider' },
        bindingWorkspaceId: GLOBAL_WORKSPACE_ID,
      };
    },

    prepareBinding(input) {
      const { workspaceId, agent } = input;
      const isGlobal = workspaceId === undefined;
      if (isGlobal && input.mode === 'inherit') {
        throw new AorkError('GLOBAL_BINDING_MODE_INVALID', '全局默认绑定不支持「继承」；请选择「指定供应商」或「使用本地路由」', 400);
      }
      const prepared: PreparedBinding = {
        workspaceId,
        agent,
        mode: input.mode,
        updatedAt: Date.now(),
        isGlobal,
      };
      if (input.mode === 'inherit') return prepared;

      if (input.mode === 'provider') {
        // 直连官方端点（无供应商）：清空直连那枚（directProviderId 写 null）。
        if (!input.providerId) {
          prepared.directProviderId = '';
          return prepared;
        }
        const provider = requireProvider(agent, input.providerId, workspaceId);
        prepared.providerId = provider.id;
        // 需路由的供应商照常放行（cc-switch useProviderActions.ts:207-228 只警告不拦截；
        // 拦截会在确认框「仍然直连切换」后必失败）。警告由客户端 toast 承担。
        if (!usesAgentDefaultConnection(agent, provider)) {
          if (provider.category !== 'official' && !providerBaseUrl(agent, provider)) {
            throw new AorkError('LAUNCH_OVERRIDE_INVALID', '指定供应商直连需要供应商的请求地址', 409);
          }
          if (!provider.apiKeyRef) {
            throw new AorkError('CREDENTIAL_UNREADABLE', '指定供应商直连需要该供应商的凭据，请在供应商设置中选择 API Key', 409);
          }
          credentials.resolveKey(provider.apiKeyRef, agent);
        }
        prepared.directProviderId = provider.id;
        return prepared;
      }

      // mode='route'：providerId 可选（指定当前路由目标，即「路由到此」/「开始路由」；
      // 缺省保留旧目标——工作区 route 覆盖不带目标的写入不丢上次的路由目标）。
      if (input.providerId) {
        const provider = requireProvider(agent, input.providerId, workspaceId);
        if (isOfficialDirectOnly(agent, provider)) {
          throw new AorkError('ROUTE_PROVIDER_UNSUPPORTED', '官方账号使用 Agent 自带的直连。请选择配置了请求地址的路由供应商。', 409);
        }
        prepared.providerId = input.providerId;
        prepared.routeProviderId = input.providerId;
      }
      return prepared;
    },

    applyBinding(transaction, prepared) {
      if (prepared.mode === 'inherit') {
        if (!prepared.workspaceId) {
          throw new AorkError('GLOBAL_BINDING_MODE_INVALID', '全局默认绑定不支持「继承」', 400);
        }
        repository.deleteBinding(transaction, prepared.workspaceId, prepared.agent);
        return;
      }
      const workspaceId = prepared.workspaceId ?? GLOBAL_WORKSPACE_ID;
      // 两枚指针并存：本次写入只落对应一枚（prepareBinding 已填），另一枚保留旧行值
      // （路由时记得直连那家、直连时记得上次路由目标；cc-switch AppModeView 语义）。
      const previous = repository.binding(workspaceId, prepared.agent, transaction);
      const directProviderId = prepared.directProviderId !== undefined
        ? prepared.directProviderId
        : previous?.directProviderId ?? undefined;
      const routeProviderId = prepared.routeProviderId !== undefined
        ? prepared.routeProviderId
        : previous?.routeProviderId ?? undefined;
      const binding = {
        workspaceId,
        agent: prepared.agent,
        mode: prepared.mode,
        updatedAt: prepared.updatedAt,
        // providerId 列 = 生效那枚的镜像（读方兼容）。
        ...(prepared.providerId !== undefined ? { providerId: prepared.providerId } : {}),
        ...(directProviderId !== undefined && directProviderId !== '' ? { directProviderId } : {}),
        ...(routeProviderId !== undefined && routeProviderId !== '' ? { routeProviderId } : {}),
      };
      repository.upsertBinding(transaction, binding);
    },
  };
  return service;
}
