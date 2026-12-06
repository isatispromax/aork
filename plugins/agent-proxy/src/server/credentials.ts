/**
 * 凭据解析薄封装（pkg-store）。
 *
 * agent-proxy 只持有 apiKeyRef（凭据托管 id）；明文 Key 的「存」发生在客户端经
 * agent-profiles 的 durable command `agents.storeCredential`（agent-profiles/src/
 * client.tsx:52 同款调用），服务端 broker（CREDENTIAL_BROKER = aork.agent.credentials@1，
 * contracts/agent.ts:130-136）只提供同步 resolveApiKey。因此本文件只有解析侧：
 * - resolveKey：同步解密；任何底层错误（引用不存在 / providerId 不匹配 / 主密钥
 *   缺失 / 解密失败）一律 catch 后包装为 AorkError('CREDENTIAL_UNREADABLE', …, 503)，
 *   不把 broker 的 CREDENTIAL_REFERENCE_INVALID 或原始解密错误透传给调用方——
 *   语义与 agent-profiles prepareLaunch:133 的包装一致。
 * - readable：非抛出版本，供概览/绑定预检展示凭据状态。
 *
 * broker 的获取沿 runtime-acp/server.ts:60 的 graph-hash 缓存模式：插件图变更后
 * 重新 context.service，避免长期持有已被卸载插件的服务实例。
 */
import { AorkError } from '@aork/sdk';
import { CREDENTIAL_BROKER } from '@aork/contracts/agent';
import type { CredentialBroker } from '@aork/contracts/agent';
import type { OwnerDescriptor } from '@aork/sdk/server';

/** 服务端凭据解析门面；resolveKey 与 broker.resolveApiKey 同步签名。
 * 「providerId」实参的粒度是 Agent id（'claude'|'codex'|'gemini'）——agents.storeCredential
 * 只对 ACP Provider 注册表发凭据（providers-acp catalog），凭据行绑定的就是 Agent id；
 * 本插件的供应商记录 id（如 'fake-relay'）不是合法的凭据归属，绝不能拿去解析。 */
export interface CredentialResolver {
  /** 同步解密 apiKeyRef；缺引用或任何失败 → AorkError('CREDENTIAL_UNREADABLE', …, 503)。 */
  resolveKey(reference: string | undefined, agentId: string): string;
  /** 非抛出探测：凭据当前是否可解析。 */
  readable(reference: string | undefined, agentId: string): boolean;
}

interface ServiceLookup {
  readonly owner: OwnerDescriptor;
  service<T>(serviceId: string): T;
}

export function createCredentialResolver(context: ServiceLookup): CredentialResolver {
  let broker: CredentialBroker | undefined;
  let brokerGraph = '';
  const currentBroker = (): CredentialBroker => {
    if (!broker || brokerGraph !== context.owner.pluginGraphHash) {
      broker = context.service<CredentialBroker>(CREDENTIAL_BROKER);
      brokerGraph = context.owner.pluginGraphHash;
    }
    return broker;
  };
  return {
    resolveKey(reference, providerId) {
      if (!reference) {
        throw new AorkError('CREDENTIAL_UNREADABLE', '供应商未配置 API Key。请在「设置 → Agent 配置」中先保存凭据。', 503);
      }
      try {
        return currentBroker().resolveApiKey(reference, providerId);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new AorkError('CREDENTIAL_UNREADABLE', `供应商凭据无法解析：${detail}`, 503);
      }
    },
    readable(reference, providerId) {
      try {
        this.resolveKey(reference, providerId);
        return true;
      } catch {
        return false;
      }
    },
  };
}
