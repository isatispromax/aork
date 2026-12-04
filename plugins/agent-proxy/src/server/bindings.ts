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
 *     cc-switch 后端 provider_router 同款谓词）→ 拒绝 409，Codex 分支提示
 *     「第三方上游须经本地路由」。
 */
import { AorkError } from '@aork/sdk';
import type { ReadSnapshot, SyncTransaction } from '@aork/sdk/server';
import { isAgentId } from '../contracts.js';
import type { AgentId, BindingMode, EffectiveBinding, GlobalBinding, WorkspaceBinding } from '../contracts.js';
import type { Provider } from '../shared/types.js';
import type { AgentProxyRepository, RawBindingRow } from '../persistence/repository.js';
import { getRoutingReason, providerNeedsRouting } from '../shared/providerCapabilities.js';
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
  providerId?: string;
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
      const override = service.workspaceBinding(workspaceId, agent, tx);
      if (override && override.mode !== 'inherit') {
        return effectiveFromBinding(agent, override.mode, override.providerId);
      }
      const global = service.globalBinding(agent, tx);
      if (global) return effectiveFromBinding(agent, global.mode, global.providerId);
      // 双层都没有配置：直连官方端点（客户端自带的登录/默认端点）。
      return { mode: 'provider' };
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
        if (!input.providerId) return prepared; // 直连官方端点（无供应商）。
        const provider = requireProvider(agent, input.providerId, workspaceId);
        prepared.providerId = provider.id;
        if (providerNeedsRouting(agent, provider)) {
          const reason = getRoutingReason(agent, provider);
          const detail = reason ? `：${reason}` : '：该上游需要协议转换';
          throw new AorkError(
            'UPSTREAM_REQUIRES_LOCAL_ROUTE',
            agent === 'codex' ? `第三方上游须经本地路由${detail}` : `该供应商须经本地路由${detail}`,
            409,
          );
        }
        // 凭据解析预检：仅在供应商声明了 apiKeyRef 时解密一次（归属粒度 = Agent id，
        // agents.storeCredential 只对 ACP Provider 注册表发凭据）；失败由
        // credentials.resolveKey 包装为 CREDENTIAL_UNREADABLE(503)。
        if (provider.apiKeyRef) credentials.resolveKey(provider.apiKeyRef, agent);
        return prepared;
      }

      // mode='route'：providerId 可选（指定当前路由供应商，即「路由至此」）。
      if (input.providerId) requireProvider(agent, input.providerId, workspaceId);
      if (input.providerId) prepared.providerId = input.providerId;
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
      const binding = {
        workspaceId: prepared.workspaceId ?? GLOBAL_WORKSPACE_ID,
        agent: prepared.agent,
        mode: prepared.mode,
        updatedAt: prepared.updatedAt,
      };
      if (prepared.providerId) (binding as { providerId?: string }).providerId = prepared.providerId;
      repository.upsertBinding(transaction, binding);
    },
  };
  return service;
}
