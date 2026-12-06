/**
 * 供应商增删改切换编排（源：/home/isatis/gh/cc-switch/src/hooks/useProviderActions.ts +
 * App.tsx:1182-1392 复制编排的裁剪移植）。
 * - TanStack mutations → runtime.command（AGENT_PROXY.durableCommands，commandId 按
 *   plugins/agent-profiles/src/client.tsx:26 的「同 payload 复用」语义生成，幂等重试）；
 * - invalidateQueries → runtime.query(overview, reload) 保底刷新（快照事件流负责常规刷新）；
 * - 复制编排保留：baseKey=`-copy`、`-N` 计数、64 字符截断留位、sortIndex+1 插槽腾挪；
 * - 直连切换的「需要路由」警告与路由模式下禁切官方供应商的拦截原样保留
 *   （判定谓词来自 shared/providerCapabilities，与引擎侧接管策略同源）。
 * - aork 无 live 配置回写 / 托管账号 / 用量脚本 / Claude 插件同步：相应分支整体裁掉。
 */
import { useCallback, useRef } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { AgentId } from '../contracts.js';
import { AGENT_PROXY, PROXY_AUTH_PLACEHOLDER, upstreamFormatFor } from '../contracts.js';
import type { Provider } from '../shared/types.js';
import { deepClone } from '../shared/deepClone.js';
import { getRoutingReason, supportsOfficialProxyTakeover } from '../shared/providerCapabilities.js';
import { toast } from './shared.js';

/** runtime.command 的失败一般是 Error；兼容字符串 reject（与服务端错误透传对齐）。 */
export function extractErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  try {
    const text = String(error ?? '');
    return text && text !== '[object Object]' ? text : '';
  } catch {
    return '';
  }
}

/** 生成唯一的复制键：`<base>-copy`、冲突时 `<base>-copy-2/-3/…`（App.tsx:1186-1197 原样移植）。 */
export function generateUniqueProviderCopyKey(originalKey: string, existingKeys: string[]): string {
  const baseKey = `${originalKey}-copy`;
  if (!existingKeys.includes(baseKey)) return baseKey;
  let counter = 2;
  while (existingKeys.includes(`${baseKey}-${counter}`)) counter++;
  return `${baseKey}-${counter}`;
}

/** 幂等 commandId：同操作 + 同 payload 复用同一个 id（agent-profiles/src/client.tsx:26 语义）。 */
export function makeCommandId(): (operation: string, payload: unknown) => string {
  const retries = new Map<string, { payload: string; id: string }>();
  return (operation, payload) => {
    const serialized = JSON.stringify(payload);
    const previous = retries.get(operation);
    if (previous?.payload === serialized) return previous.id;
    const id = `${operation}:${crypto.randomUUID()}`;
    retries.set(operation, { payload: serialized, id });
    return id;
  };
}

export interface SaveProviderPayload {
  agent: AgentId;
  /** 新增时不带 id；编辑时带原 id（含改名即换 id 的语义）。 */
  provider: Omit<Provider, 'createdAt' | 'sortIndex' | 'inFailoverQueue'> & Partial<Pick<Provider, 'createdAt' | 'sortIndex' | 'inFailoverQueue'>>;
  originalId?: string;
  presetId?: string;
  presetCategory?: string;
}

export function useProviderActions(agent: AgentId, runtime: UiRuntime, options?: { isRoutingActive?: () => boolean }) {
  const commandId = useRef(makeCommandId()).current;

  const refresh = useCallback(async () => {
    await runtime.query(AGENT_PROXY.queries.overview, { cache: 'reload' }).catch(() => undefined);
  }, [runtime]);

  /** 新增 / 编辑保存（saveProvider 幂等落库；API Key 明文由服务端抽存凭据、行内只留 apiKeyRef）。
   * 成功 toast 对齐 cc-switch mutations（providerAdded / updateSuccess）：刷新只在这里做一次。 */
  const saveProvider = useCallback(
    async (payload: SaveProviderPayload): Promise<void> => {
      try {
        await runtime.command(AGENT_PROXY.durableCommands.saveProvider, payload, commandId('saveProvider', payload));
        await refresh();
        toast.success(payload.originalId ? '供应商更新成功' : '供应商已添加');
      } catch (error) {
        // cc notifications.addFailed / updateFailed：error 取服务端 message，为空写「未知」
        const detail = extractErrorMessage(error) || '未知';
        toast.error(payload.originalId ? `更新供应商失败：${detail}` : `添加供应商失败：${detail}`);
        throw error;
      }
    },
    [runtime, refresh, commandId],
  );

  /** 删除供应商；生效中的那家由服务端拒绝（is_referenced 语义），UI 也预先禁用按钮。 */
  const deleteProvider = useCallback(
    async (id: string): Promise<void> => {
      const payload = { agent, providerId: id };
      try {
        await runtime.command(AGENT_PROXY.durableCommands.deleteProvider, payload, commandId('deleteProvider', payload));
        await refresh();
        toast.success('供应商已删除');
      } catch (error) {
        toast.error(extractErrorMessage(error) || '删除供应商失败');
        throw error;
      }
    },
    [agent, runtime, refresh, commandId],
  );

  /**
   * 复制供应商（App.tsx:1199-1392 编排移植）：
   * 副本 id = 唯一 `-copy` 键（64 字符截断留位）、name 加 " copy"、settingsConfig/meta 深拷贝、
   * sortIndex 插到原位后一格并腾挪其余行；不继承生效态（不写 inFailoverQueue、不写 apiKeyRef——
   * 明文 Key 若已被服务端抽存，副本由服务端按 settingsConfig 重新登记凭据引用）。
   */
  const copyProvider = useCallback(
    async (provider: Provider, allProviders: Provider[]): Promise<void> => {
      const existingKeys = allProviders.map(item => item.id);
      // 后端要求供应商标识不超过 64 个字符：给「-copy-N」留出位置再截断
      const base = provider.id.slice(0, 64 - '-copy-999'.length) || 'provider';
      const newId = generateUniqueProviderCopyKey(base, existingKeys);
      const newSortIndex = provider.sortIndex !== undefined ? provider.sortIndex + 1 : undefined;

      const duplicatedProvider: Provider = {
        ...provider,
        id: newId,
        name: `${provider.name} copy`,
        settingsConfig: deepClone(provider.settingsConfig),
        // 生效态不跟随副本：故障转移队列成员、凭据引用都由新行自己建立
        inFailoverQueue: false,
        createdAt: Date.now(),
        ...(newSortIndex !== undefined ? { sortIndex: newSortIndex } : {}),
        ...(provider.meta ? { meta: deepClone(provider.meta) } : {}),
      };
      delete (duplicatedProvider as { apiKeyRef?: string }).apiKeyRef;

      // 原位插入：腾挪 sortIndex >= 新位的其余行（App.tsx:1363-1389）
      let sortIndexUpdates: { id: string; sortIndex: number }[] = [];
      if (provider.sortIndex !== undefined && newSortIndex !== undefined) {
        sortIndexUpdates = allProviders
          .filter(p => p.sortIndex !== undefined && p.sortIndex >= newSortIndex && p.id !== provider.id)
          .map(p => ({ id: p.id, sortIndex: p.sortIndex! + 1 }));
      }

      const payload = { agent, provider: duplicatedProvider, sourceId: provider.id, sortIndexUpdates };
      try {
        await runtime.command(AGENT_PROXY.durableCommands.copyProvider, payload, commandId('copyProvider', payload));
        await refresh();
        // cc-switch App.tsx 复制编排成功后的 toast 原文（mutations providerAdded 同词）。
        toast.success('供应商已添加');
      } catch (error) {
        toast.error(extractErrorMessage(error) || '复制供应商失败');
        throw error;
      }
    },
    [agent, runtime, refresh, commandId],
  );

  /**
   * 直连切换 / 进入路由 / 路由换目标（switchProvider 幂等命令；切换成功后引擎只更新内存路由
   * 指针并发 providerSwitched 事件，故障转移链照常生效）。
   * `acknowledgedRouting`：确认框里选了「仍然直连切换」的不再重复提醒（cc-switch
   * useProviderActions.ts:207-228 同款警告后照常切换；服务端对需路由供应商不再拦截）。
   * `routeTarget`：路由页的「路由到此」——写路由那枚指针、不改变模式（mode='route'）。
   */
  const switchProvider = useCallback(
    async (provider: Provider, switchOptions?: { acknowledgedRouting?: boolean; routeTarget?: boolean }): Promise<void> => {
      const routingReady = options?.isRoutingActive?.() === true || switchOptions?.acknowledgedRouting === true;
      const proxyRequiredReason = routingReady || switchOptions?.routeTarget === true ? null : getRoutingReason(agent, provider);

      if (proxyRequiredReason) {
        // cc-switch zh.json:402 proxyRequiredForSwitch 原文。
        toast.warning(`此供应商${proxyRequiredReason}，需要路由服务才能正常使用，请先启动路由`);
      }

      // Codex 官方账号卡可复用客户端原生登录经本地路由；其他应用的官方供应商在路由下被拦。
      const officialSupportsTakeover = supportsOfficialProxyTakeover(agent, provider);
      if (routingReady && provider.category === 'official' && !officialSupportsTakeover) {
        // cc-switch zh.json:421 officialBlockedByProxy 原文；持续 6000ms。
        toast.error('本地路由模式下不能切换到官方供应商，使用路由访问官方 API 可能导致账号被封禁', { duration: 6000 });
        return;
      }

      const payload = { agent, mode: (switchOptions?.routeTarget === true ? 'route' : 'provider') as 'route' | 'provider', providerId: provider.id };
      try {
        await runtime.command(AGENT_PROXY.durableCommands.switchProvider, payload, commandId('switchProvider', payload));
        await refresh();
        if (switchOptions?.routeTarget === true) {
          // cc-switch mode.toast.routeSwitched 原文。
          toast.success(`路由已切换至 ${provider.name}，后续新请求将使用该供应商。`);
        } else if (!proxyRequiredReason) {
          // 直连切换成功（aork 注入的是会话环境变量：新会话生效、运行中会话不追改）。
          toast.success(`已切换到 ${provider.name}；新开的会话生效，已在运行的会话需重开。`);
        } else {
          toast.info(`已切换到 ${provider.name}；该供应商${proxyRequiredReason}，直连下请求可能失败`);
        }
      } catch (error) {
        const detail = extractErrorMessage(error) || '未知错误';
        // 「路由到此」失败文案对齐 cc-switch mode.toast.failed；直连切换保留原通用文案。
        toast.error(switchOptions?.routeTarget === true ? `切换失败：${detail}` : detail || '切换供应商失败');
        throw error;
      }
    },
    [agent, runtime, refresh, commandId, options],
  );

  /**
   * 故障转移队列整体提交（入队 / 移出 / 上下移共用）；服务端按 providerIds 顺序为成员
   * 写回 sortIndex（queue-order-persistence：上下移后顺序持久化）。`action` 只用于失败
   * toast 的动作区分（cc-switch failover.ts:44-123：加入/移出失败文案分开，成功静默）。
   */
  const setFailoverQueue = useCallback(
    async (providerIds: string[], action: 'add' | 'remove' | 'move' = 'move'): Promise<void> => {
      const payload = { agent, providerIds };
      try {
        await runtime.command(AGENT_PROXY.durableCommands.setFailoverQueue, payload, commandId('setFailoverQueue', payload));
        await refresh();
      } catch (error) {
        const detail = extractErrorMessage(error) || '未知错误';
        toast.error(action === 'add' ? `加入队列失败：${detail}` : action === 'remove' ? `移出队列失败：${detail}` : `排序更新失败：${detail}`);
        throw error;
      }
    },
    [agent, runtime, refresh, commandId],
  );

  /** 队列里上移 / 下移一格：按完整队列重排后整体提交（SwitchModePanel.queueMove 语义）。 */
  const moveInFailoverQueue = useCallback(
    async (providerId: string, queue: string[], delta: -1 | 1): Promise<void> => {
      const index = queue.indexOf(providerId);
      if (index < 0) return;
      const order = [...queue];
      order.splice(index, 1);
      const target = index + delta;
      if (target < 0 || target >= queue.length) return;
      order.splice(target, 0, providerId);
      try {
        await setFailoverQueue(order, 'move');
        toast.success(`已移到第 ${target + 1} 位`);
      } catch {
        // 错误提示由 setFailoverQueue 统一弹
      }
    },
    [setFailoverQueue],
  );

  /** 全局故障转移总开关（updateProxyConfig.patch.failoverEnabled）。 */
  const setFailoverEnabled = useCallback(
    async (enabled: boolean): Promise<void> => {
      const payload = { patch: { failoverEnabled: enabled } };
      try {
        await runtime.command(AGENT_PROXY.durableCommands.updateProxyConfig, payload, commandId('updateProxyConfig.failover', payload));
        await refresh();
      } catch (error) {
        toast.error(extractErrorMessage(error) || '故障转移开关更新失败');
        throw error;
      }
    },
    [runtime, refresh, commandId],
  );

  return {
    saveProvider,
    deleteProvider,
    copyProvider,
    switchProvider,
    setFailoverQueue,
    moveInFailoverQueue,
    setFailoverEnabled,
    refresh,
  };
}

/** 供卡片「路由格式」徽标与表单预览使用的轻量换算（upstreamFormatFor 的转发）。 */
export function providerUpstreamFormat(agent: AgentId, provider: Provider): string {
  return upstreamFormatFor(agent, provider);
}

/** 本地代理代管凭据时，表单/卡片展示用的占位符提示值（不回传真 Key）。 */
export const AUTH_PLACEHOLDER_DISPLAY = PROXY_AUTH_PLACEHOLDER;
