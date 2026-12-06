/**
 * 供应商连通性检查（源：/home/isatis/gh/cc-switch/src/hooks/useStreamCheck.ts 移植）。
 *
 * 不变量原样保留：只探测 base_url 是否可达（任何 HTTP 响应都算可达），不发真实大模型
 * 请求；**绝不**重置故障转移熔断器——可达 ≠ 配置正确，一个端口通但鉴权废的供应商不应被
 * 误判为「健康」而切回线上。熔断器只由真实转发流量驱动（对应 cc-switch proxy/forwarder.rs
 * 语义；aork 侧探测命令为 AGENT_PROXY.commands.checkConnectivity，服务端同样不触熔断）。
 * 三态状态机不变：operational / degraded / unreachable；i18n → 中文常量。
 */
import { useCallback, useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { AgentId } from '../contracts.js';
import { AGENT_PROXY } from '../contracts.js';
import { toast } from './shared.js';

export interface StreamCheckResult {
  status: 'operational' | 'degraded' | 'unreachable';
  responseTimeMs?: number;
  message?: string;
  /** 连不上的原因分类（blocked/refused/timeout/dns/tls/…）；认不出走通用提示。 */
  errorKind?: string;
}

/**
 * 按连不上的原因挑一句能照着做的提示；认不出原因时退回通用提示。
 * 五类文案 + 兜底句照抄 cc-switch zh.json streamCheck.hint.* / streamCheck.unreachableHint
 * （blocked 里的产品名按 aork 语境把「CC Switch」改写为「本应用」）。
 */
function unreachableHint(kind?: string): string {
  switch (kind) {
    case 'blocked':
      return '系统拒绝了这次连接，通常是防火墙或安全软件拦截了本应用。请在防火墙里允许本应用联网，连接局域网地址也需要放行。';
    case 'refused':
      return '地址可以到达，但这个端口上没有服务在运行。请确认服务已经启动、端口填写正确。';
    case 'timeout':
      return '连接超时。请检查网络和地址是否正确；也可能是防火墙或安全软件拦截了连接但没有回应。';
    case 'dns':
      return '域名解析失败。请检查地址里的域名有没有写错，或者网络、DNS 是否正常。';
    case 'tls':
      return 'HTTPS 连接失败（证书或握手出错）。请检查地址该用 http 还是 https，以及服务端证书是否有效。';
    default:
      return '无法建立连接（DNS / 连接 / TLS / 超时）。请检查 base_url 与网络。';
  }
}

export function useStreamCheck(agent: AgentId, runtime: UiRuntime) {
  const [checkingIds, setCheckingIds] = useState<Set<string>>(new Set());

  const checkProvider = useCallback(
    async (providerId: string, providerName: string): Promise<StreamCheckResult | null> => {
      setCheckingIds(previous => new Set(previous).add(providerId));
      try {
        const result = await runtime.command<StreamCheckResult>(
          AGENT_PROXY.commands.checkConnectivity,
          { agent, providerId },
          `agentProxy.checkConnectivity:${agent}:${providerId}`,
        );
        if (result.status === 'operational') {
          toast.success(`${providerName} 连通正常 (${result.responseTimeMs ?? '?'}ms)`);
        } else if (result.status === 'degraded') {
          toast.warning(`${providerName} 连通但较慢 (${result.responseTimeMs ?? '?'}ms)`);
        } else {
          // 仅当无法建立连接（DNS / 连接被拒 / TLS / 超时）才会到这里
          toast.error(`${providerName} 无法连通: ${result.message ?? '未知错误'}`, {
            description: unreachableHint(result.errorKind),
            duration: 8000,
          });
        }
        return result;
      } catch (error) {
        toast.error(`${providerName} 检查出错: ${String(error)}`);
        return null;
      } finally {
        setCheckingIds(previous => {
          const next = new Set(previous);
          next.delete(providerId);
          return next;
        });
      }
    },
    [agent, runtime],
  );

  const isChecking = useCallback((providerId: string) => checkingIds.has(providerId), [checkingIds]);

  return { checkProvider, isChecking };
}
