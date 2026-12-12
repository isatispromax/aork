/**
 * 绑定感知的 LaunchEnvironmentOverrides 实现（pkg-shell；由 server.ts 总装工厂组装）。
 *
 * 决策本体在 ../shared/launchOverrides.ts（纯层，契约级测试已覆盖）；本文件只做装配：
 * 解析生效绑定（工作区覆盖 → 全局默认，pkg-store 提供）→ 按需经 CREDENTIAL_BROKER
 * 内存解密直连凭据 → 调 resolveLaunchOverridesForBinding → 把 LaunchOverrideError
 * 映射为同 code 的 AorkError（fail closed，经 runtime-acp 的 consume 边界使该次
 * Run 启动失败——见 runtime-acp/server.ts:164 的覆写合并点）。
 *
 * 同步契约：runtime-acp 在 spawn 回调内同步调用 resolveOverrides
 * （runtime-acp/server.ts:164），因此绑定解析与 bindingId 派生都必须是同步的；
 * contracts.ts 的 bindingIdFor 是 WebCrypto 异步版，本文件用 node:crypto 复算同一
 * 摘要（bindingIdForSync，必须与 bindingIdFor 逐字节一致——路由 /b/<id>/ 与注入的
 * BASE_URL 共用同一 id，错位即链路断裂）。
 *
 * 失败语义（fail closed，全部映射为 AorkError）：
 * - route 态引擎未监听 → AGENT_PROXY_UNAVAILABLE(503，共享层抛出，含固定用户文案)
 * - 绑定解析产物缺 provider / 绑定行损坏 → LAUNCH_OVERRIDE_INVALID
 * - 直连态凭据解析失败 → CREDENTIAL_UNREADABLE(503)。包装是本层的职责且不透传：
 *   broker 实际抛 CREDENTIAL_REFERENCE_INVALID 或解密原始错误
 *   （agent-profiles/server.ts:95-101），对「带覆写启动」这个场景它们都无法自我解释。
 *
 * Agent 归属：runtime-acp 传入的 providerId 是 ACP 适配器 id（providers-acp/catalog.ts
 * 'claude'|'codex'|'gemini'|'custom'）；仅前三者属于代理绑定模型（contracts.ts
 * AGENT_IDS），其余（含 custom）零注入——这些类型没有绑定行，也不该有。
 */
import { createHash } from 'node:crypto';
import { AorkError, isAorkError } from '@aork/sdk';
import type { CredentialBroker, LaunchEnvironmentOverrides } from '@aork/contracts/agent';
import { isAgentId, type AgentId, type EffectiveBinding } from '../contracts.js';
import { LaunchOverrideError, providerBaseUrl, resolveLaunchOverridesForBinding } from '../shared/launchOverrides.js';
import { isOfficialDirectOnly, usesAgentDefaultConnection } from '../shared/providerCapabilities.js';
import type { Provider } from '../shared/types.js';
import type { BindingService } from './bindings.js';

export interface OverridesDependencies {
  bindings: Pick<BindingService, 'resolveEffectiveScope'>;
  /** 仅返回开启故障转移时的候选队列，与运行时选择同源。 */
  failoverQueue: (agent: AgentId) => readonly Provider[];
  /** aork.agent.credentials@1（context.service(CREDENTIAL_BROKER)）；仅直连态、
   * 且供应商带 apiKeyRef 时调用，真值只在本回调栈内存在。 */
  credentials: CredentialBroker;
  /** 引擎监听状态；undefined = 未监听（route 态据此 fail closed）。 */
  listenState: () => { readonly port: number } | undefined;
  /** 写给客户端的代理主机（proxy-client-host；空串 = 按监听地址回环推导）。 */
  clientHost?: () => string | undefined;
}

/** 与 contracts.ts bindingIdFor 同构的同步版：sha256(`${workspaceId}:${agent}`) 前 12 hex。
 * resolveOverrides 是同步契约（不能 await WebCrypto），两端必须保持逐字节一致。
 * 引擎侧（server.ts 总装）用它把 /b/<bindingId>/ 路由反解回 (workspaceId, agent)。 */
export function bindingIdForSync(workspaceId: string, agent: AgentId): string {
  return createHash('sha256').update(`${workspaceId}:${agent}`).digest('hex').slice(0, 12);
}

/** 直连态解密凭据：任何失败（引用失效、解密错误、空值）都归一为 CREDENTIAL_UNREADABLE，
 * 不透传 broker 的原始错误。凭据归属粒度是 Agent id（credentials.ts:23-25：agents.storeCredential
 * 只对 ACP Provider 注册表发凭据）——必须传 agent（'claude'|'codex'|'gemini'），
 * 供应商记录 id（如 'fake-relay'）不是合法的凭据归属，拿去解析必然被 broker 严格
 * 相等校验拒绝（agent-profiles/server.ts:96-99）。 */
function resolveDirectApiKey(credentials: CredentialBroker, agent: AgentId, provider: NonNullable<EffectiveBinding['provider']>): string | undefined {
  const reference = provider.apiKeyRef;
  if (!reference) return undefined;
  let key: string;
  try {
    key = credentials.resolveApiKey(reference, agent);
  } catch {
    throw new LaunchOverrideError(
      'CREDENTIAL_UNREADABLE',
      `供应商「${provider.name}」的凭据无法解析。请在「设置 → Agent 配置」中重新保存凭据。`,
      503,
    );
  }
  return typeof key === 'string' && key !== '' ? key : undefined;
}

/** LaunchOverrideError → 同 code 的 AorkError（状态码随共享层：503/400/503）。 */
function toAorkError(error: unknown): unknown {
  if (error instanceof LaunchOverrideError) return new AorkError(error.code, error.message, error.status);
  return error;
}

/** 组装绑定感知的覆写门面；server.ts 在 activate 期 provide(LAUNCH_OVERRIDES, …)。 */
export function createOverrides(dependencies: OverridesDependencies): LaunchEnvironmentOverrides {
  const { bindings, failoverQueue, credentials, listenState, clientHost } = dependencies;
  return {
    connectionUsesCredential(workspaceId, providerId) {
      if (!isAgentId(providerId)) return false;
      const { binding } = bindings.resolveEffectiveScope(workspaceId, providerId);
      return binding.mode === 'route' || Boolean(binding.provider && !usesAgentDefaultConnection(providerId, binding.provider));
    },
    resolveOverrides(input) {
      try {
        // 非 api-key 档案持有自身登录态（native-oauth / host-login）或无凭据（none）：
        // 供应商绑定对它们一律不生效，零注入（providers-acp catalog.ts:77-78/:102）。
        if (input.authentication !== 'api-key') return Object.freeze({});
        // 绑定模型只覆盖三个被驱动的 Agent；custom 等类型没有绑定行，零注入。
        const agent: AgentId | undefined = isAgentId(input.providerId) ? input.providerId : undefined;
        if (!agent) return Object.freeze({});

        let binding: EffectiveBinding;
        let bindingWorkspaceId: string;
        try {
          ({ binding, bindingWorkspaceId } = bindings.resolveEffectiveScope(input.workspaceId, agent));
        } catch (error) {
          // 存储层的 AorkError（如 PLUGIN_STOPPED）保持原语义（isAorkError 按错误形态识别，
          // 跨 SDK 模块副本也成立——见 packages/sdk/src/index.ts:47）；其余按绑定行损坏处理。
          if (isAorkError(error)) throw error;
          throw new LaunchOverrideError(
            'LAUNCH_OVERRIDE_INVALID',
            '项目绑定损坏，无法解析生效供应商。请在「设置 → Agent 配置」中重新保存绑定。',
          );
        }

        const listenPort = listenState()?.port;
        // 直连官方（双层绑定都未配置时 resolveEffective 的产物：mode='provider' 且无
        // provider 记录）= 零注入：Provider 计划已带原生凭据/端点，代理层无事可做。
        // 纯决策层（shared/launchOverrides.ts）对缺 provider 一律 fail closed
        // （LAUNCH_OVERRIDE_INVALID——契约测试锁定），那是给「绑定行损坏」的语义；
        // 本装配层在这里区分两种情形，保证未配置代理的项目零行为变化。
        if (binding.mode === 'provider') {
          const provider = binding.provider;
          if (!provider || usesAgentDefaultConnection(agent, provider)) {
            return Object.freeze({});
          }
        }
        if (binding.mode === 'route' && binding.provider && isOfficialDirectOnly(agent, binding.provider)) {
          const fallback = failoverQueue(agent).find(provider => providerBaseUrl(agent, provider) !== null);
          if (!fallback) throw new AorkError('ROUTE_PROVIDER_UNSUPPORTED', '当前路由目标仅支持官方直连', 409);
          binding = { mode: 'route', provider: fallback };
        }
        // 只有直连指定供应商需要真凭据；route 态的凭据由代理在转发时自行解析。
        const apiKey = binding.mode === 'provider' && binding.provider ? resolveDirectApiKey(credentials, agent, binding.provider) : undefined;
        const configuredClientHost = clientHost?.();
        const overrides = resolveLaunchOverridesForBinding({
          agent,
          authentication: input.authentication,
          binding,
          bindingId: bindingIdForSync(bindingWorkspaceId, agent),
          // exactOptionalPropertyTypes：未监听/无凭据时字段整个缺席，而不是显式 undefined。
          ...(listenPort !== undefined ? { listenPort } : {}),
          ...(configuredClientHost ? { clientHost: configuredClientHost } : {}),
          ...(apiKey !== undefined ? { apiKey } : {}),
        });
        return Object.freeze({ ...overrides });
      } catch (error) {
        // 全路径统一出口：LaunchOverrideError → 同 code 的 AorkError；AorkError（含上面
        // 直通的存储错误）原样穿过；其余异常原样上抛由宿主边界定性。
        throw toAorkError(error);
      }
    },
  };
}
