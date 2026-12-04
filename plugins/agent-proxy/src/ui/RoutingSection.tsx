/**
 * 设置页 → 本地路由控制段（启停 / 运行状态 / 监听地址端口 / 日志开关 / 路由中绑定 / 全部回到直连）。
 *
 * 交互与文案对齐 /home/isatis/gh/cc-switch/src/components/settings/sections/RoutingSection.tsx：
 * - 状态圆点 + 运行时长（:81-87 formatUptime）+ 运行统计 dl（:227-253）
 * - stopBlocked：存在路由绑定禁用「停止」并给出原因（:197-198、:254-264 DisabledReason）
 * - 监听地址校验（:46-59 isValidListenAddress）与端口 1024-65535（本插件放宽 0=动态分配，
 *   显示引擎实际回写端口）、「保存并重启」（:150-169 saveListen / :320-334 saveAndRestart）
 * - 日志开关（:378-387 SettingsSwitchRow）
 * - 「正在路由」绑定列表 + 「前往」（:391-425 usingApps / UsingAppRow）
 * - 「全部回到直连」info 语气确认（:416-424 exitAll + :461-473 ConfirmDialog）
 *
 * 因文件边界（ui/ 下无独立 utils/css 文件），本文件同时承载本模块六个文件共享的：
 * 状态视图类型（ProxyStatusView / ProxyOverview / AgentProxyOverviewIndex）、查询规整器
 * （normalizeStatus / normalizeOverview）、轮询 hook（usePolled）、通用中文样式常量
 * （proxyStyles）与原生 <dialog> 确认框（ConfirmDialog）。均为纯客户端实现。
 */
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { AGENT_IDS, AGENT_PROXY, AGENT_LABELS, isAgentId } from '../contracts.js';
import type { AgentId, BindingMode, GlobalBinding, ProxyEngineSettings, ProviderHealthRecord, ProxyRoutingEntry, ProxyStatusView, WorkspaceBinding } from '../contracts.js';
import type { Provider } from '../shared/types.js';
import styles from './proxy.module.css';

// ---------------------------------------------------------------------------
// 状态视图类型：唯一定义在 ../contracts.js（服务端总装与客户端共用的契约面），
// 本模块按既有导入面 re-export（类型只读，零运行时代价）。
// ---------------------------------------------------------------------------

export type { ProxyRoutingEntry, ProxyStatusView, ProxyAgentOverview, ProxyOverview, AgentProxyOverviewIndex } from '../contracts.js';
import type { ProxyAgentOverview, ProxyOverview } from '../contracts.js';

/** agentProxy.proxyControl 即时命令的 action。 */
export type ProxyControlAction = 'start' | 'stop' | 'restart';

// ---------------------------------------------------------------------------
// 共享工具（模块内六文件共用）
// ---------------------------------------------------------------------------

/** 轮询订阅一个 query；首值到达前为 undefined，失败信息单独保存。
 * 直接基于 runtime.subscribe（agent-profiles/sessions 同款保底通道）。 */
export function usePolled<T>(runtime: UiRuntime, name: string, intervalMs?: number) {
  const [value, setValue] = useState<T>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const stop = runtime.subscribe<T>(name, {
      next(raw) { if (active) { setValue(raw); setError(''); } },
      error(failure) { if (active) setError(failure.message); },
    }, intervalMs === undefined ? {} : { intervalMs });
    return () => { active = false; void stop(); };
  }, [runtime, name, intervalMs]);
  return { value, error };
}

/** 运行时长中文格式（cc-switch RoutingSection.tsx:81-87）。 */
export function formatUptime(seconds: number): string {
  const total = Math.max(Math.floor(seconds), 0);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return hours > 0 ? `${hours} 小时 ${minutes} 分钟` : `${minutes} 分钟`;
}

/** 监听地址校验：localhost / 0.0.0.0 / IPv4 各段 ≤255 / IPv6 字面量（cc-switch :46-59）。 */
export function isValidListenAddress(address: string): boolean {
  if (address === 'localhost' || address === '0.0.0.0') return true;
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(address)) {
    return address.split('.').every(part => Number(part) <= 255);
  }
  if (!address.includes(':')) return false;
  try {
    new URL(`http://[${address}]/`);
    return true;
  } catch {
    return false;
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const optionalString = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined;
const optionalNumber = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** 把未知载荷规整为 ProxyStatusView；字段缺失取中性默认，避免骨架期/降级态崩页。 */
export function normalizeStatus(value: unknown): ProxyStatusView | undefined {
  if (!isPlainObject(value)) return undefined;
  const routing = Array.isArray(value.routing) ? value.routing.flatMap(entry => {
    if (!isPlainObject(entry)) return [];
    const rawAgent = entry.agent;
    const source: ProxyRoutingEntry['source'] = entry.source === 'global' ? 'global' : 'workspace';
    const workspaceId = source === 'workspace' && typeof entry.workspaceId === 'string' ? entry.workspaceId : '';
    if (source === 'workspace' && !workspaceId) return [];
    if (typeof rawAgent !== 'string' || !isAgentId(rawAgent)) return [];
    const providerId = optionalString(entry.providerId);
    const providerName = optionalString(entry.providerName);
    return [{
      source,
      workspaceId,
      agent: rawAgent,
      ...(providerId ? { providerId } : {}),
      ...(providerName ? { providerName } : {}),
    } satisfies ProxyRoutingEntry];
  }) : [];
  return {
    running: value.running === true,
    listenPort: optionalNumber(value.listenPort) ?? 0,
    uptimeSeconds: optionalNumber(value.uptimeSeconds) ?? 0,
    totalRequests: optionalNumber(value.totalRequests) ?? 0,
    successRate: optionalNumber(value.successRate) ?? 0,
    activeConnections: optionalNumber(value.activeConnections) ?? 0,
    routing,
  };
}

/** 把未知载荷规整为 ProxyOverview；三个 Agent 键恒齐备。 */
export function normalizeOverview(value: unknown): ProxyOverview | undefined {
  if (!isPlainObject(value)) return undefined;
  const config = isPlainObject(value.config) ? value.config as unknown as ProxyEngineSettings : undefined;
  if (!config) return undefined;
  const agentsSource = isPlainObject(value.agents) ? value.agents : {};
  const agents = AGENT_IDS.reduce((accumulator, agent) => {
    const raw = isPlainObject(agentsSource[agent]) ? agentsSource[agent] as Record<string, unknown> : {};
    const providers = Array.isArray(raw.providers)
      ? raw.providers.filter(isPlainObject).filter(item => typeof item.id === 'string' && typeof item.name === 'string') as unknown as Provider[]
      : [];
    const globalRaw = isPlainObject(raw.globalBinding) ? raw.globalBinding as Record<string, unknown> : {};
    const globalMode: GlobalBinding['mode'] = globalRaw.mode === 'route' ? 'route' : 'provider';
    const globalProviderId = optionalString(globalRaw.providerId);
    const globalBinding: GlobalBinding = {
      agent,
      mode: globalMode,
      ...(globalProviderId ? { providerId: globalProviderId } : {}),
      updatedAt: optionalNumber(globalRaw.updatedAt) ?? 0,
    };
    const health = Array.isArray(raw.health)
      ? raw.health.filter(isPlainObject).filter(item => typeof item.providerId === 'string') as unknown as ProviderHealthRecord[]
      : [];
    accumulator[agent] = { providers, globalBinding, health };
    return accumulator;
  }, {} as Record<AgentId, ProxyAgentOverview>);
  const workspaceBindings = Array.isArray(value.workspaceBindings) ? value.workspaceBindings.filter(isPlainObject).flatMap(binding => {
    const rawWorkspaceId = binding.workspaceId;
    const rawAgent = binding.agent;
    if (typeof rawWorkspaceId !== 'string' || typeof rawAgent !== 'string' || !isAgentId(rawAgent)) return [];
    const mode: BindingMode = binding.mode === 'provider' || binding.mode === 'route' ? binding.mode : 'inherit';
    const providerId = optionalString(binding.providerId);
    return [{
      workspaceId: rawWorkspaceId,
      agent: rawAgent,
      mode,
      ...(providerId ? { providerId } : {}),
      updatedAt: optionalNumber(binding.updatedAt) ?? 0,
    } satisfies WorkspaceBinding];
  }) : [];
  return { config, agents, workspaceBindings };
}

// ---------------------------------------------------------------------------
// 共享中文样式常量（色值一律 --aork-*；总装可将其迁移进 ui/proxy.module.css）
// ---------------------------------------------------------------------------

export const proxyStyles = {
  button: {
    padding: '6px 14px', borderRadius: 'var(--aork-radius-sm, 8px)', border: '1px solid var(--aork-border-strong, #d5d8dd)',
    background: 'var(--aork-surface, #ffffff)', color: 'var(--aork-text, #0f1115)', fontSize: 13, cursor: 'pointer', lineHeight: 1.4,
  },
  buttonSolid: {
    padding: '6px 14px', borderRadius: 'var(--aork-radius-sm, 8px)', border: '1px solid transparent',
    background: 'var(--aork-primary-fill, #2f6fed)', color: 'var(--aork-on-primary, #ffffff)', fontSize: 13, cursor: 'pointer', lineHeight: 1.4,
  },
  buttonDanger: {
    padding: '6px 14px', borderRadius: 'var(--aork-radius-sm, 8px)', border: '1px solid transparent',
    background: 'var(--aork-error, #c0392b)', color: 'var(--aork-on-primary, #ffffff)', fontSize: 13, cursor: 'pointer', lineHeight: 1.4,
  },
  buttonQuiet: {
    padding: '4px 10px', borderRadius: 'var(--aork-radius-sm, 8px)', border: 'none',
    background: 'transparent', color: 'var(--aork-primary, #59759c)', fontSize: 12, cursor: 'pointer',
  },
  input: {
    padding: '6px 8px', borderRadius: 'var(--aork-radius-sm, 8px)', border: '1px solid var(--aork-border-strong, #d5d8dd)',
    background: 'var(--aork-surface, #ffffff)', color: 'var(--aork-text, #0f1115)', fontSize: 13, minWidth: 0,
  },
  select: {
    padding: '6px 8px', borderRadius: 'var(--aork-radius-sm, 8px)', border: '1px solid var(--aork-border-strong, #d5d8dd)',
    background: 'var(--aork-surface, #ffffff)', color: 'var(--aork-text, #0f1115)', fontSize: 13, minWidth: 0,
  },
  fieldLabel: { display: 'flex', flexDirection: 'column' as const, gap: 4, fontSize: 12, color: 'var(--aork-text-secondary, #4b5159)', minWidth: 0 },
  hint: { margin: 0, fontSize: 12, color: 'var(--aork-text-tertiary, #7b8088)' },
  errorText: { margin: 0, fontSize: 12, color: 'var(--aork-error, #c0392b)' },
  okText: { margin: 0, fontSize: 12, color: 'var(--aork-success, #178a3a)' },
  warnText: { margin: 0, fontSize: 12, color: 'var(--aork-warning, #a35a00)' },
  row: { display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0', borderTop: '1px solid var(--aork-border, #e5e7eb)', flexWrap: 'wrap' as const },
  bannerWarn: {
    border: '1px solid var(--aork-warning, #a35a00)', background: 'color-mix(in srgb, var(--aork-warning, #a35a00) 8%, transparent)',
    color: 'var(--aork-warning, #a35a00)', borderRadius: 'var(--aork-radius-sm, 8px)', padding: '8px 12px', fontSize: 12, margin: 0,
  },
  bannerInfo: {
    border: '1px solid var(--aork-border, #e5e7eb)', background: 'var(--aork-code, #f4f5f7)',
    color: 'var(--aork-text-secondary, #4b5159)', borderRadius: 'var(--aork-radius-sm, 8px)', padding: '8px 12px', fontSize: 12, margin: 0,
  },
  badge: {
    display: 'inline-block', padding: '1px 8px', borderRadius: 999, fontSize: 11,
    border: '1px solid var(--aork-border, #e5e7eb)', color: 'var(--aork-text-secondary, #4b5159)', background: 'var(--aork-code, #f4f5f7)',
  },
  badgeAccent: {
    display: 'inline-block', padding: '1px 8px', borderRadius: 999, fontSize: 11,
    border: '1px solid transparent', color: 'var(--aork-on-primary, #ffffff)', background: 'var(--aork-primary-fill, #2f6fed)',
  },
  dot: (color: string): CSSProperties => ({ width: 8, height: 8, borderRadius: '50%', background: color, display: 'inline-block', flex: 'none' }),
  dialog: {
    border: '1px solid var(--aork-border, #e5e7eb)', borderRadius: 'var(--aork-radius-md, 12px)', padding: 20,
    background: 'var(--aork-surface, #ffffff)', color: 'var(--aork-text, #0f1115)', minWidth: 320, maxWidth: 480,
  },
  dialogActions: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 },
  statLabel: { margin: 0, fontSize: 12, color: 'var(--aork-text-secondary, #4b5159)' },
  statValue: { margin: 0, fontSize: 15, fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: 'var(--aork-text, #0f1115)' },
} satisfies Record<string, CSSProperties | ((color: string) => CSSProperties)>;

// ---------------------------------------------------------------------------
// 原生 <dialog> 确认框（Radix→原生；sessions/src/hero.tsx:188-190 同款挂载模式）
// ---------------------------------------------------------------------------

export interface ConfirmDialogProps {
  title: string;
  message: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  /** info=主色按钮（可恢复）；destructive=红色按钮。 */
  tone?: 'info' | 'destructive';
  busy?: boolean;
  onConfirm(): void;
  onCancel(): void;
}

/** 由父组件按需挂载（{open && <ConfirmDialog …/>}）：打开即 showModal，关闭恢复焦点。 */
export function ConfirmDialog({ title, message, confirmLabel, cancelLabel = '取消', tone = 'info', busy = false, onConfirm, onCancel }: ConfirmDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    return () => { dialog.current?.close(); if (before?.isConnected) before.focus(); };
  }, []);
  return (
    <dialog ref={dialog} aria-label={title} style={proxyStyles.dialog} onCancel={event => { event.preventDefault(); if (!busy) onCancel(); }}>
      <h3 style={{ margin: '0 0 8px', fontSize: 15 }}>{title}</h3>
      <div style={{ fontSize: 13, color: 'var(--aork-text-secondary, #4b5159)', lineHeight: 1.6 }}>{message}</div>
      <div style={proxyStyles.dialogActions}>
        <button type="button" style={proxyStyles.button} disabled={busy} onClick={onCancel}>{cancelLabel}</button>
        <button type="button" style={tone === 'destructive' ? proxyStyles.buttonDanger : proxyStyles.buttonSolid} disabled={busy} onClick={onConfirm}>{busy ? '执行中…' : confirmLabel}</button>
      </div>
    </dialog>
  );
}

// ---------------------------------------------------------------------------
// 本地路由控制段
// ---------------------------------------------------------------------------

export interface RoutingSectionProps {
  runtime: UiRuntime;
  /** 当前 Agent 页签：路由中绑定列表按它过滤展示。 */
  agent: AgentId;
  status: ProxyStatusView | undefined;
  overview: ProxyOverview | undefined;
  /** 「前往」项目生效范围卡（总成滚动定位）。 */
  onGoToBindings(): void;
  /** 「前往」供应商分区（总成滚动定位）。 */
  onGoToProviders(): void;
  /** 任一写命令成功后回调，总成负责重查 overview/status。 */
  onReload(): Promise<void> | void;
  /** 保存 proxy_config 局部补丁（监听地址/端口/日志开关），总成统一走 updateProxyConfig。 */
  onSaveSettings(patch: Partial<ProxyEngineSettings>): Promise<void>;
}

/** 描述一个全局默认绑定的中文短句。 */
export function describeGlobalBinding(binding: GlobalBinding | undefined, providers: readonly Provider[]): string {
  if (!binding) return '官方直连';
  if (binding.mode === 'route') return '本地路由（故障转移链）';
  const provider = binding.providerId ? providers.find(item => item.id === binding.providerId) : undefined;
  return provider ? `直连供应商「${provider.name}」` : '官方直连';
}

export function RoutingSection({ runtime, agent, status, overview, onGoToBindings, onGoToProviders, onReload, onSaveSettings }: RoutingSectionProps) {
  const config = overview?.config;
  const running = status?.running ?? false;
  const [address, setAddress] = useState('127.0.0.1');
  const [port, setPort] = useState('0');
  const [addressError, setAddressError] = useState('');
  const [portError, setPortError] = useState('');
  const [confirmExitAll, setConfirmExitAll] = useState(false);
  const [controlBusy, setControlBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [actionNotice, setActionNotice] = useState('');

  // 配置到达/变化时同步输入框（cc-switch RoutingSection.tsx:113-118 同款语义）。
  useEffect(() => {
    if (!config) return;
    setAddress(config.listenAddress);
    setPort(String(config.listenPort));
  }, [config]);

  const listenDirty = Boolean(config) && (address.trim() !== (config?.listenAddress ?? '') || port.trim() !== String(config?.listenPort ?? 0));

  // —— 路由绑定（stopBlocked 与列表共用一份事实）——
  const workspaceRouteBindings = overview?.workspaceBindings.filter(binding => binding.mode === 'route') ?? [];
  const globalRouteAgents = AGENT_IDS.filter(candidate => overview?.agents[candidate].globalBinding.mode === 'route');
  const stopBlocked = workspaceRouteBindings.length > 0 || globalRouteAgents.length > 0;
  const stopReason = stopBlocked ? '存在使用本地路由的绑定（全局默认或项目覆盖）：停止后相关项目启动会失败。请先执行「全部回到直连」。' : '';

  // 当前列表：当前 Agent 的全局路由行 + 该 Agent 的工作区路由行。
  const providerPool = overview?.agents[agent].providers ?? [];
  const routingRows: ProxyRoutingEntry[] = [
    ...(overview?.agents[agent].globalBinding.mode === 'route' ? [{ source: 'global', workspaceId: '', agent } satisfies ProxyRoutingEntry] : []),
    ...workspaceRouteBindings.filter(binding => binding.agent === agent).map(binding => ({
      source: 'workspace',
      workspaceId: binding.workspaceId,
      agent: binding.agent,
      ...(binding.providerId ? { providerId: binding.providerId } : {}),
    } satisfies ProxyRoutingEntry)),
  ];

  // 未监听告警态：当前 Agent 有路由诉求但引擎未运行（AGENT_PROXY_UNAVAILABLE 兜底语义）。
  const routeDemandedButDown = !running && routingRows.length > 0;

  async function control(action: ProxyControlAction) {
    if (controlBusy) return;
    setControlBusy(true); setActionError(''); setActionNotice('');
    try {
      await runtime.command(AGENT_PROXY.commands.proxyControl, { action }, crypto.randomUUID());
      await onReload();
      setActionNotice(action === 'stop' ? '本地路由服务已停止' : action === 'start' ? '本地路由服务已启动' : '本地路由服务已重启');
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : '代理控制命令执行失败');
    } finally {
      setControlBusy(false);
    }
  }

  async function saveListen() {
    if (!config) return;
    const trimmedAddress = address.trim().replace(/^localhost$/, '127.0.0.1');
    const trimmedPort = port.trim();
    const portValue = /^\d+$/.test(trimmedPort) ? Number(trimmedPort) : NaN;
    const addressOk = isValidListenAddress(trimmedAddress);
    const portOk = Number.isInteger(portValue) && (portValue === 0 || (portValue >= 1024 && portValue <= 65535));
    setAddressError(addressOk ? '' : '监听地址无效：仅支持 localhost / IPv4 / IPv6 字面量');
    setPortError(portOk ? '' : '端口需为 0（动态分配）或 1024–65535');
    if (!addressOk || !portOk) return;
    try {
      await onSaveSettings({ listenAddress: trimmedAddress, listenPort: portValue });
      setActionNotice('监听设置已保存');
      // cc-switch「保存并重启」语义：运行中改地址/端口需重启引擎生效。
      if (status?.running) await control('restart');
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : '监听设置保存失败');
    }
  }

  async function exitAllToDirect() {
    setConfirmExitAll(false);
    setActionError(''); setActionNotice('');
    setControlBusy(true);
    const failures: string[] = [];
    try {
      for (const binding of workspaceRouteBindings) {
        const payload = { workspaceId: binding.workspaceId, agent: binding.agent, mode: 'inherit' } as const;
        try {
          await runtime.command(AGENT_PROXY.durableCommands.setWorkspaceBinding, payload, commandIdWithRetry('agentProxy.setWorkspaceBinding', payload));
        } catch (failure) {
          failures.push(`${binding.workspaceId.slice(0, 8)}…/${AGENT_LABELS[binding.agent]}：${failure instanceof Error ? failure.message : '恢复继承失败'}`);
        }
      }
      for (const candidate of globalRouteAgents) {
        const payload = { agent: candidate, mode: 'provider', providerId: null } as const;
        try {
          await runtime.command(AGENT_PROXY.durableCommands.switchProvider, payload, commandIdWithRetry('agentProxy.switchProvider', payload));
        } catch (failure) {
          failures.push(`${AGENT_LABELS[candidate]} 全局默认：${failure instanceof Error ? failure.message : '恢复直连失败'}`);
        }
      }
      await onReload();
      if (failures.length) setActionError(`部分绑定恢复失败：${failures.join('；')}`);
      else setActionNotice('已全部回到直连');
    } finally {
      setControlBusy(false);
    }
  }

  return (
    <section className={styles.sectionCard} aria-labelledby="agent-proxy-routing-title">
      <h3 id="agent-proxy-routing-title" className={styles.sectionTitle}>本地路由服务</h3>
      <p className={styles.muted}>本机回环反向代理：按项目把 Claude Code / Codex / Gemini CLI 的请求转发到指定供应商或故障转移链，协议转换与凭据注入都在本机完成。</p>

      {actionError && <p role="alert" style={{ ...proxyStyles.errorText, margin: '8px 0 0' }}>{actionError}</p>}
      {actionNotice && !actionError && <p role="status" style={{ ...proxyStyles.okText, margin: '8px 0 0' }}>{actionNotice}</p>}

      {/* 服务状态行 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', padding: '12px 0 4px' }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600, color: 'var(--aork-text, #0f1115)' }}>
            <span aria-hidden="true" style={proxyStyles.dot(running ? 'var(--aork-success, #178a3a)' : 'var(--aork-text-caption, #a0a5ad)')} />
            Agent 本地路由
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--aork-text-secondary, #4b5159)', marginTop: 2 }}>
            {running
              ? <>已运行 {formatUptime(status?.uptimeSeconds ?? 0)}{status && status.listenPort > 0 ? ` · 监听 ${config?.listenAddress ?? '127.0.0.1'}:${status.listenPort}` : ''}</>
              : '未运行'}
          </div>
        </div>
        {running && (
          <dl style={{ display: 'flex', gap: 24, textAlign: 'right', margin: 0 }}>
            <div><dt style={proxyStyles.statLabel}>总请求</dt><dd style={proxyStyles.statValue}>{(status?.totalRequests ?? 0).toLocaleString('zh-CN')}</dd></div>
            <div><dt style={proxyStyles.statLabel}>成功率</dt><dd style={proxyStyles.statValue}>{`${(status?.successRate ?? 0).toFixed(1)}%`}</dd></div>
            <div><dt style={proxyStyles.statLabel}>活跃连接</dt><dd style={proxyStyles.statValue}>{(status?.activeConnections ?? 0).toLocaleString('zh-CN')}</dd></div>
          </dl>
        )}
        {running
          ? <button type="button" style={proxyStyles.button} disabled={controlBusy || stopBlocked} title={stopReason} onClick={() => void control('stop')}>停止服务</button>
          : <button type="button" style={proxyStyles.buttonSolid} disabled={controlBusy} onClick={() => void control('start')}>启动服务</button>}
      </div>

      {routeDemandedButDown && (
        <p role="alert" style={{ ...proxyStyles.bannerWarn, marginTop: 8 }}>
          本地路由服务未运行，但当前 Agent 存在 {routingRows.length} 条路由绑定：这些项目的下次启动会收到「本地代理服务未运行」而失败。请启动服务，或把相关项目恢复直连。
        </p>
      )}

      {/* 监听地址 / 端口 */}
      <div style={proxyStyles.row}>
        <span style={{ fontSize: 13, color: 'var(--aork-text, #0f1115)', minWidth: 84 }}>监听地址</span>
        <label style={proxyStyles.fieldLabel}>
          地址
          <input style={{ ...proxyStyles.input, width: 160 }} value={address} aria-invalid={addressError ? true : undefined}
            onChange={event => setAddress(event.target.value)} />
          <span style={addressError ? proxyStyles.errorText : proxyStyles.hint}>{addressError || 'localhost / IPv4 / IPv6'}</span>
        </label>
        <label style={proxyStyles.fieldLabel}>
          端口
          <input style={{ ...proxyStyles.input, width: 110 }} value={port} inputMode="numeric" aria-invalid={portError ? true : undefined}
            onChange={event => setPort(event.target.value)} />
          <span style={portError ? proxyStyles.errorText : proxyStyles.hint}>
            {portError || (config?.listenPort === 0 && running && status && status.listenPort > 0 ? `0 = 动态分配（实际 ${status.listenPort}）` : '0 = 动态分配；或 1024–65535')}
          </span>
        </label>
        <button type="button" style={proxyStyles.button} disabled={!listenDirty || controlBusy} onClick={() => void saveListen()}>保存并重启</button>
      </div>

      {/* 日志开关 */}
      <div style={proxyStyles.row}>
        <span style={{ fontSize: 13, color: 'var(--aork-text, #0f1115)', minWidth: 84 }}>请求日志</span>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--aork-text, #0f1115)' }}>
          <input type="checkbox" checked={config?.loggingEnabled ?? false} disabled={!config}
            onChange={event => { void onSaveSettings({ loggingEnabled: event.target.checked }).catch(failure => setActionError(failure instanceof Error ? failure.message : '日志开关保存失败')); }} />
          记录请求日志（模型、延迟、Token 用量与错误）
        </label>
      </div>

      {/* 路由中绑定列表 */}
      <div style={{ ...proxyStyles.row, flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--aork-text, #0f1115)' }}>
          正在使用路由（{AGENT_LABELS[agent]}）{routingRows.length > 0 ? ` · ${routingRows.length} 条` : ''}
        </div>
        {routingRows.length === 0
          ? <p style={{ ...proxyStyles.hint, margin: 0, border: '1px dashed var(--aork-border, #e5e7eb)', borderRadius: 'var(--aork-radius-sm, 8px)', padding: '8px 12px' }}>
              {AGENT_LABELS[agent]} 当前没有路由绑定：全局默认直连，也没有项目覆盖到本地路由。
            </p>
          : routingRows.map(entry => {
              const providerName = entry.source === 'global'
                ? '故障转移链'
                : (entry.providerId ? providerPool.find(item => item.id === entry.providerId)?.name ?? entry.providerId : '官方直连');
              return (
                <div key={`${entry.source}:${entry.workspaceId}:${entry.agent}`} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0' }}>
                  <span aria-hidden="true" style={proxyStyles.dot('var(--aork-primary, #59759c)')} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--aork-text, #0f1115)' }}>
                      {entry.source === 'global' ? <>全局默认绑定 <span style={{ color: 'var(--aork-text-tertiary, #7b8088)' }}>·</span> 本地路由</>
                        : <>工作区 <code style={{ fontSize: 12 }}>{entry.workspaceId.slice(0, 8)}…</code> <span style={{ color: 'var(--aork-text-tertiary, #7b8088)' }}>·</span> 本地路由</>}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--aork-text-secondary, #4b5159)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      路由目标：{providerName}
                    </div>
                  </div>
                  <button type="button" style={proxyStyles.buttonQuiet} onClick={entry.source === 'global' ? onGoToProviders : onGoToBindings}>前往</button>
                </div>
              );
            })}
        {(routingRows.length > 0 || stopBlocked) && (
          <div>
            <button type="button" style={proxyStyles.button} disabled={controlBusy} onClick={() => setConfirmExitAll(true)}>全部回到直连</button>
            <span style={{ ...proxyStyles.hint, marginLeft: 8 }}>把所有项目路由覆盖恢复为「继承全局」，并把全局默认切回直连。</span>
          </div>
        )}
      </div>

      {confirmExitAll && (
        <ConfirmDialog
          title="全部回到直连"
          tone="info"
          confirmLabel="恢复直连"
          busy={controlBusy}
          message={`即将把 ${workspaceRouteBindings.length} 个项目路由覆盖恢复为「继承全局」${globalRouteAgents.length > 0 ? `，并把 ${globalRouteAgents.map(item => AGENT_LABELS[item]).join('、')} 的全局默认绑定切回直连` : ''}。路由目标与故障转移队列会保留，之后可随时重新启用本地路由。`}
          onConfirm={() => void exitAllToDirect()}
          onCancel={() => setConfirmExitAll(false)}
        />
      )}
    </section>
  );
}

/** 同 payload 幂等 commandId（agent-profiles/src/client.tsx:26 同款；模块内共享）。 */
const commandIdRetries = new Map<string, { payload: string; id: string }>();
export function commandIdWithRetry(operation: string, payload: unknown): string {
  const serialized = JSON.stringify(payload);
  const previous = commandIdRetries.get(operation);
  if (previous && previous.payload === serialized) return previous.id;
  const id = crypto.randomUUID();
  commandIdRetries.set(operation, { payload: serialized, id });
  return id;
}
export function clearCommandRetry(operation: string): void {
  commandIdRetries.delete(operation);
}
