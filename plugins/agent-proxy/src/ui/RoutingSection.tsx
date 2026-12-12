/**
 * 设置页 → 本地路由段：节「服务」（路由服务行/监听地址与端口/连接地址/记录请求用量）+
 * 节「正在使用路由的应用 · N」+「全部回到直连」（settings-routing-section-layout）。
 *
 * 交互与文案对齐 /home/isatis/gh/cc-switch/src/components/settings/sections/RoutingSection.tsx：
 * - 节标题 15/600 +「?」说明卡；卡内首行「路由服务」+ serviceHelp（:202-211）；行间 1px 分隔线
 * - 状态行「● 运行中 · 已运行 {{uptime}}」/「已停止」（:212-225）、统计三项（:227-253）
 * - 启停皆描边钮、结果 toast（:254-274、useProxyStatus.ts server.started/stopped）
 * - 停止被阻：aria-disabled + 悬停说明卡（:197-198、:255-264 DisabledReason）
 * - 监听地址校验（:46-59）与端口 1024-65535、地址框 150px/端口框 96px、「保存并重启服务」
 *   （:150-174, :277-335；成功 toast「路由配置已保存」；aork 扩展：0=动态分配在提示注明）
 * - 连接地址行（:62-79, :176-186, :336-377；空 = 按监听地址推导 0.0.0.0→127.0.0.1）
 * - 「记录请求用量」开关行（:188-195, :378-387；失败 toast proxy.logging.failed）
 * - 「正在使用路由的应用 · N」跨应用汇总 +「前往 ›」（:124-148, :391-425）
 * - 「全部回到直连」单后端命令 + info 确认框（:416-424, :461-473、stoppedWithRestore）
 *
 * 因文件边界（ui/ 下无独立 utils/css 文件），本文件同时承载本模块六个文件共享的：
 * 状态视图类型（ProxyStatusView / ProxyOverview / AgentProxyOverviewIndex）、查询规整器
 * （normalizeStatus / normalizeOverview）、轮询 hook（usePolled）、通用中文样式常量
 * （proxyStyles）与原生 <dialog> 确认框（ConfirmDialog）。均为纯客户端实现。
 */
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { AGENT_IDS, AGENT_PROXY, AGENT_LABELS, defaultClientHost, isAgentId, isValidClientHost, isValidListenAddress } from '../contracts.js';
import type { AgentId, BindingMode, GlobalBinding, ProxyEngineSettings, ProviderHealthRecord, ProxyRoutingEntry, ProxyStatusView, WorkspaceBinding } from '../contracts.js';
import { usesAgentDefaultConnection } from '../shared/providerCapabilities.js';
import type { Provider } from '../shared/types.js';
import { DisabledReason, HelpTip, Spinner, Switch, joinClasses, toast } from './shared.js';
import { BrandIcon } from './brandIcons.js';
import styles from './proxy.module.css';

// ---------------------------------------------------------------------------
// 状态视图类型：唯一定义在 ../contracts.js（服务端总装与客户端共用的契约面），
// 本模块按既有导入面 re-export（类型只读，零运行时代价）。
// ---------------------------------------------------------------------------

export type { ProxyRoutingEntry, ProxyStatusView, ProxyAgentOverview, ProxyOverview, ProxyUnreadableEntry, AgentProxyOverviewIndex } from '../contracts.js';
import type { ProxyAgentOverview, ProxyOverview, ProxyUnreadableEntry } from '../contracts.js';

/** agentProxy.proxyControl 即时命令的 action。 */
export type ProxyControlAction = 'start' | 'stop' | 'restart';

// ---------------------------------------------------------------------------
// 共享工具（模块内六文件共用）
// ---------------------------------------------------------------------------

/** 轮询订阅一个 query；首值到达前为 undefined，失败信息单独保存。
 * 直接基于 runtime.subscribe（agent-profiles/sessions 同款保底通道）。
 * intervalMs === 0 表示单发（proxy-service-status-polling：路由服务停止后不再轮询，
 * 停轮询只靠 proxyStateChanged 事件与手动操作后的重查；已读到的旧值保留不闪）。 */
export function usePolled<T>(runtime: UiRuntime, name: string, intervalMs?: number) {
  const [value, setValue] = useState<T>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    if (intervalMs === 0) {
      runtime.query<T>(name, { cache: 'reload' })
        .then(raw => { if (active) { setValue(raw); setError(''); } })
        .catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : String(failure)); });
      return () => { active = false; };
    }
    const stop = runtime.subscribe<T>(name, {
      next(raw) { if (active) { setValue(raw); setError(''); } },
      error(failure) { if (active) setError(failure.message); },
    }, intervalMs === undefined ? {} : { intervalMs });
    return () => { active = false; void stop(); };
  }, [runtime, name, intervalMs]);
  return { value, error };
}

/** 运行时长中文格式（cc-switch RoutingSection.tsx:81-87；zh.json uptimeHours/Minutes 原文）。 */
export function formatUptime(seconds: number): string {
  const total = Math.max(Math.floor(seconds), 0);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return hours > 0 ? `${hours} 小时 ${minutes} 分钟` : `${minutes} 分钟`;
}

/** 监听地址校验：实现在 contracts.ts（服务端/客户端同款）；这里按既有导入面 re-export。 */
export { isValidListenAddress };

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
  // 告警字段透传：lastError（「上次启动失败」通知条）、selfTestOk、hotUpdateError
  // （「配置热更新失败」状态区告警）此前在此被丢弃，消费点（AgentProxySettings 的
  // lastError 通知与本次新增的热更新失败展示）全部不可达。
  const lastError = optionalString(value.lastError);
  const selfTestOk = typeof value.selfTestOk === 'boolean' ? value.selfTestOk : undefined;
  const hotUpdateError = optionalString(value.hotUpdateError);
  return {
    running: value.running === true,
    listenPort: optionalNumber(value.listenPort) ?? 0,
    uptimeSeconds: optionalNumber(value.uptimeSeconds) ?? 0,
    totalRequests: optionalNumber(value.totalRequests) ?? 0,
    successRate: optionalNumber(value.successRate) ?? 0,
    activeConnections: optionalNumber(value.activeConnections) ?? 0,
    routing,
    ...(lastError !== undefined ? { lastError } : {}),
    ...(selfTestOk !== undefined ? { selfTestOk } : {}),
    ...(hotUpdateError !== undefined ? { hotUpdateError } : {}),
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
    const globalDirectProviderId = optionalString(globalRaw.directProviderId);
    const globalRouteProviderId = optionalString(globalRaw.routeProviderId);
    const globalBinding: GlobalBinding = {
      agent,
      mode: globalMode,
      ...(globalProviderId ? { providerId: globalProviderId } : {}),
      // 两枚指针并存（binding-two-pointers）：路由时仍记得直连那家，直连时记得上次路由目标。
      ...(globalDirectProviderId ? { directProviderId: globalDirectProviderId } : {}),
      ...(globalRouteProviderId ? { routeProviderId: globalRouteProviderId } : {}),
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
    const directProviderId = optionalString(binding.directProviderId);
    const routeProviderId = optionalString(binding.routeProviderId);
    return [{
      workspaceId: rawWorkspaceId,
      agent: rawAgent,
      mode,
      ...(providerId ? { providerId } : {}),
      ...(directProviderId ? { directProviderId } : {}),
      ...(routeProviderId ? { routeProviderId } : {}),
      updatedAt: optionalNumber(binding.updatedAt) ?? 0,
    } satisfies WorkspaceBinding];
  }) : [];
  // 解析不出的供应商行（服务端 unreadable 投影）：透传给通知槽，正常列表不含它们。
  const unreadable = Array.isArray(value.unreadable) ? value.unreadable.filter(isPlainObject).flatMap(entry => {
    const rawAgent = entry.agent;
    const rawId = entry.id;
    if (typeof rawAgent !== 'string' || !isAgentId(rawAgent) || typeof rawId !== 'string' || !rawId) return [];
    return [{
      agent: rawAgent,
      id: rawId,
      error: optionalString(entry.error) ?? '记录解析失败',
    } satisfies ProxyUnreadableEntry];
  }) : [];
  return { config, agents, workspaceBindings, ...(unreadable.length > 0 ? { unreadable } : {}) };
}

// ---------------------------------------------------------------------------
// 共享中文样式常量（色值一律 --aork-*；总装可将其迁移进 ui/proxy.module.css）
// ---------------------------------------------------------------------------

export const proxyStyles = {
  // 按钮已迁移到 proxy.module.css 的 buttonPrimary/buttonNeutral/buttonDanger/linkButton 类
  //（内联样式无法表达 :hover / :active / :focus-visible 反馈）；这里只留无交互态的常量。
  input: {
    padding: '6px 8px', borderRadius: 'var(--ap-radius-control)', border: '1px solid var(--aork-border-strong)',
    background: 'var(--aork-surface)', color: 'var(--aork-text)', fontSize: 'var(--aork-fs-body)', minWidth: 0,
  },
  select: {
    padding: '6px 8px', borderRadius: 'var(--ap-radius-control)', border: '1px solid var(--aork-border-strong)',
    background: 'var(--aork-surface)', color: 'var(--aork-text)', fontSize: 'var(--aork-fs-body)', minWidth: 0,
  },
  fieldLabel: { display: 'flex', flexDirection: 'column' as const, gap: 4, fontSize: 'var(--aork-fs-caption)', lineHeight: 'var(--aork-lh-caption)', color: 'var(--aork-text-secondary)', minWidth: 0 },
  hint: { margin: 0, fontSize: 'var(--aork-fs-caption)', lineHeight: 'var(--aork-lh-caption)', color: 'var(--aork-text-tertiary)' },
  errorText: { margin: 0, fontSize: 'var(--aork-fs-caption)', lineHeight: 'var(--aork-lh-caption)', color: 'var(--aork-danger-text)' },
  okText: { margin: 0, fontSize: 'var(--aork-fs-caption)', lineHeight: 'var(--aork-lh-caption)', color: 'var(--aork-success)' },
  warnText: { margin: 0, fontSize: 'var(--aork-fs-caption)', lineHeight: 'var(--aork-lh-caption)', color: 'var(--aork-warning-text)' },
  row: { display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0', borderTop: '1px solid var(--aork-border)', flexWrap: 'wrap' as const },
  // 警告条 = soft 底 + text 字（cc-switch「警告永远是 soft 底 + 图标 + 文字」，删 color-mix 自拼）
  bannerWarn: {
    border: '1px solid var(--aork-warning-border)', background: 'var(--aork-warning-soft)',
    color: 'var(--aork-warning-text)', borderRadius: 'var(--ap-radius-panel)', padding: '8px 12px', fontSize: 'var(--aork-fs-caption)', lineHeight: 'var(--aork-lh-caption)', margin: 0,
  },
  // 中性提示条 = bg-subtle 底（cc-switch notice neutral）
  bannerInfo: {
    border: '1px solid var(--aork-border)', background: 'var(--aork-bg-subtle)',
    color: 'var(--aork-text-secondary)', borderRadius: 'var(--ap-radius-panel)', padding: '8px 12px', fontSize: 'var(--aork-fs-caption)', lineHeight: 'var(--aork-lh-caption)', margin: 0,
  },
  badge: {
    display: 'inline-block', padding: '1px 8px', borderRadius: 'var(--ap-radius-full)', fontSize: 'var(--aork-fs-badge)', lineHeight: 'var(--aork-lh-badge)',
    border: '1px solid var(--aork-border)', color: 'var(--aork-text-secondary)', background: 'var(--aork-code)',
  },
  badgeAccent: {
    display: 'inline-block', padding: '1px 8px', borderRadius: 'var(--ap-radius-full)', fontSize: 'var(--aork-fs-badge)', lineHeight: 'var(--aork-lh-badge)',
    border: '1px solid transparent', color: 'var(--aork-action-on)', background: 'var(--aork-action)',
  },
  dot: (color: string): CSSProperties => ({ width: 8, height: 8, borderRadius: '50%', background: color, display: 'inline-block', flex: 'none' }),
  dialog: {
    border: '1px solid var(--aork-border)', borderRadius: 'var(--ap-radius-dialog)', padding: 20,
    background: 'var(--aork-surface)', color: 'var(--aork-text)', minWidth: 320, maxWidth: 480,
  },
  dialogActions: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 },
  statLabel: { margin: 0, fontSize: 'var(--aork-fs-caption)', lineHeight: 'var(--aork-lh-caption)', color: 'var(--aork-text-secondary)' },
  // 运行统计值（cc-switch RoutingSection 同位置用 text-strong·600 + tabular-nums，不用 metric 大数字档）
  statValue: { margin: 0, fontSize: 'var(--aork-fs-strong)', lineHeight: 'var(--aork-lh-strong)', fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: 'var(--aork-text)' },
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
    // 挂 .dialog 类获得 200ms 进场动画与 light-dark 遮罩；外观（边框/圆角/内边距）仍由内联样式承载
    <dialog ref={dialog} aria-label={title} className={styles.dialog} style={proxyStyles.dialog} onCancel={event => { event.preventDefault(); if (!busy) onCancel(); }}>
      <h3 style={{ margin: '0 0 8px', fontSize: 'var(--aork-fs-title)', lineHeight: 'var(--aork-lh-title)' }}>{title}</h3>
      <div style={{ fontSize: 'var(--aork-fs-body)', color: 'var(--aork-text-secondary)', lineHeight: 'var(--aork-lh-body)' }}>{message}</div>
      <div style={proxyStyles.dialogActions}>
        <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)} disabled={busy} onClick={onCancel}>{cancelLabel}</button>
        <button type="button" className={tone === 'destructive' ? joinClasses(styles.buttonPrimary, styles.buttonDanger) : styles.buttonPrimary} disabled={busy} onClick={onConfirm}>{confirmLabel}</button>
      </div>
    </dialog>
  );
}

// ---------------------------------------------------------------------------
// 本地路由控制段
// ---------------------------------------------------------------------------

export interface RoutingSectionProps {
  runtime: UiRuntime;
  status: ProxyStatusView | undefined;
  overview: ProxyOverview | undefined;
  /** 「前往 ›」（proxy-using-apps-list）：总成切到该 Agent 页签并滚动到供应商分区。 */
  onGoToAgent(agent: AgentId): void;
  /** 任一写命令成功后回调，总成负责重查 overview/status。 */
  onReload(): Promise<void> | void;
  /** 保存 proxy_config 局部补丁（监听地址/端口/连接地址/日志开关），总成统一走 updateProxyConfig。 */
  onSaveSettings(patch: Partial<ProxyEngineSettings>): Promise<void>;
}

/** 描述一个全局默认绑定的中文短句。 */
export function describeGlobalBinding(binding: GlobalBinding | undefined, providers: readonly Provider[]): string {
  if (!binding) return '官方直连';
  if (binding.mode === 'route') return '本地路由（故障转移链）';
  return describeDirectBinding(binding.agent, binding.providerId, providers);
}

export function describeDirectBinding(agent: AgentId, providerId: string | undefined, providers: readonly Provider[]): string {
  if (!providerId) return '官方直连';
  const provider = providers.find(item => item.id === providerId);
  if (!provider) return '直连目标无法读取';
  return usesAgentDefaultConnection(agent, provider) ? '官方直连' : `直连供应商「${provider.name}」`;
}

/** 节标题行（settings-routing-section-layout；cc SettingsBlock：15/600 标题 +「?」说明卡，
 * 节内 12px 间距——节与节之间的 28px 由总成页面容器统一给）。 */
function SettingsSection({ id, title, helpTitle, help, children, labelledBy }: {
  id?: string | undefined;
  title: string;
  helpTitle?: string | undefined;
  help?: ReactNode | undefined;
  children: ReactNode;
  labelledBy?: string | undefined;
}): ReactNode {
  return (
    <section id={id} aria-labelledby={labelledBy} style={{ display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 28 }}>
        <h2 id={labelledBy} style={{ margin: 0, fontSize: 'var(--aork-fs-section)', lineHeight: 'var(--aork-lh-section)', fontWeight: 600, color: 'var(--aork-text)' }}>{title}</h2>
        {help !== undefined && <HelpTip title={helpTitle ?? title}>{help}</HelpTip>}
      </div>
      {children}
    </section>
  );
}

/** 设置卡片（cc SettingsCard：1px 边框、surface 底、行间 1px 分隔线）。 */
function SettingsCard({ children }: { children: ReactNode }): ReactNode {
  return <div className={styles.settingsCard}>{children}</div>;
}

export function RoutingSection({ runtime, status, overview, onGoToAgent, onReload, onSaveSettings }: RoutingSectionProps) {
  const config = overview?.config;
  const running = status?.running ?? false;
  const [address, setAddress] = useState('127.0.0.1');
  const [port, setPort] = useState('0');
  const [addressError, setAddressError] = useState('');
  const [portError, setPortError] = useState('');
  const [clientHostDraft, setClientHostDraft] = useState('');
  const [clientHostError, setClientHostError] = useState('');
  const [savingListen, setSavingListen] = useState(false);
  const [savingClientHost, setSavingClientHost] = useState(false);
  const [confirmExitAll, setConfirmExitAll] = useState(false);
  const [controlBusy, setControlBusy] = useState(false);

  // 配置到达/变化时同步输入框（cc-switch RoutingSection.tsx:113-122 同款语义）。
  useEffect(() => {
    if (!config) return;
    setAddress(config.listenAddress);
    setPort(String(config.listenPort));
  }, [config]);
  useEffect(() => {
    if (config) setClientHostDraft(config.clientHost ?? '');
  }, [config]);

  const listenDirty = Boolean(config) && (address.trim() !== (config?.listenAddress ?? '') || port.trim() !== String(config?.listenPort ?? 0));
  const clientHostDirty = Boolean(config) && clientHostDraft.trim() !== (config?.clientHost ?? '');

  // —— 路由绑定（stopBlocked 与「正在使用」列表共用一份事实）——
  const globalRouteAgents = AGENT_IDS.filter(candidate => overview?.agents[candidate].globalBinding.mode === 'route');
  const usingApps = globalRouteAgents.map(agent => {
    const binding = overview?.agents[agent].globalBinding;
    const pool = overview?.agents[agent].providers ?? [];
    const routeName = (binding?.routeProviderId !== undefined ? pool.find(item => item.id === binding.routeProviderId)?.name : undefined) ?? '—';
    return { agent, routeName };
  });
  const usingCount = usingApps.length;
  const stopBlocked = usingCount > 0 || (overview?.workspaceBindings.some(item => item.mode === 'route') ?? false);
  const stopReason = stopBlocked ? '还有应用在用路由服务，先让它们回到直连。' : '';

  async function control(action: ProxyControlAction, options: { silent?: boolean } = {}): Promise<void> {
    if (controlBusy && options.silent !== true) return;
    if (options.silent !== true) setControlBusy(true);
    try {
      // 命令返回最新 statusView：start toast 的地址/端口取引擎实际回写值（listenPort=0 动态分配）。
      const view = await runtime.command<ProxyStatusView>(AGENT_PROXY.commands.proxyControl, { action }, crypto.randomUUID());
      await onReload();
      if (options.silent !== true) {
        // cc-switch useProxyStatus：启停结果一律 toast（server.started/stopped 原文）。
        if (action === 'stop') toast.success('路由服务已停止');
        else toast.success(`路由服务已启动 - ${config?.listenAddress ?? '127.0.0.1'}:${view.listenPort > 0 ? view.listenPort : ''}`);
      }
    } catch (failure) {
      if (options.silent !== true) {
        const detail = failure instanceof Error ? failure.message : '代理控制命令执行失败';
        toast.error(`${action === 'stop' ? '停止路由服务失败' : '启动路由服务失败'}：${detail}`);
      } else if (failure instanceof Error) toast.error(failure.message);
    } finally {
      if (options.silent !== true) setControlBusy(false);
    }
  }

  async function saveListen() {
    if (!config || savingListen) return;
    const trimmedAddress = address.trim().replace(/^localhost$/, '127.0.0.1');
    const trimmedPort = port.trim();
    const portValue = /^\d+$/.test(trimmedPort) ? Number(trimmedPort) : NaN;
    const addressOk = isValidListenAddress(trimmedAddress);
    // cc-switch 口径 1024-65535；aork 扩展：0 = 动态分配（提示里注明）。
    const portOk = Number.isInteger(portValue) && (portValue === 0 || (portValue >= 1024 && portValue <= 65535));
    setAddressError(addressOk ? '' : '地址无效，请输入 IPv4（如 127.0.0.1）、IPv6（如 ::1）或 localhost');
    setPortError(portOk ? '' : '端口无效，请输入 1024-65535 之间的数字');
    if (!addressOk || !portOk) return;
    setSavingListen(true);
    try {
      await onSaveSettings({ listenAddress: trimmedAddress, listenPort: portValue });
      toast.success('路由配置已保存');
      // cc-switch「保存并重启服务」语义：运行中改地址/端口需重启引擎生效（静默，不叠 toast）。
      if (running) await control('restart', { silent: true });
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : '监听设置保存失败';
      toast.error(`保存失败：${message}`);
    } finally {
      setSavingListen(false);
    }
  }

  async function saveClientHost() {
    if (!config || savingClientHost) return;
    const trimmed = clientHostDraft.trim();
    const ok = isValidClientHost(trimmed);
    setClientHostError(ok ? '' : '请输入客户端能访问到的 IP 地址或主机名');
    if (!ok) return;
    setSavingClientHost(true);
    try {
      // 空串 = 清空（按监听地址推导）；总成 updateSettings 的合并语义把空串视为未配置不落字段。
      await onSaveSettings({ clientHost: trimmed });
      toast.success('路由配置已保存');
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : '连接地址保存失败';
      toast.error(`保存失败：${message}`);
    } finally {
      setSavingClientHost(false);
    }
  }

  async function exitAllToDirect() {
    setConfirmExitAll(false);
    setControlBusy(true);
    try {
      await runtime.command(AGENT_PROXY.commands.exitAllToDirect, {}, crypto.randomUUID());
      await onReload();
      toast.success('路由服务已关闭，所有应用已退回直连');
    } catch (failure) {
      const detail = failure instanceof Error ? failure.message : '停止失败';
      toast.error(`停止失败: ${detail}`);
    } finally {
      setControlBusy(false);
    }
  }

  return (
    <>
      {/* ── 节「服务」：路由服务行 + 监听地址与端口 + 连接地址 + 记录请求用量 ── */}
      <SettingsSection id="agent-proxy-routing" labelledBy="agent-proxy-routing-title" title="服务">
        <SettingsCard>
          {/* 首行：卡内标题「路由服务」13px/500 +「?」（proxy-service-card-header）、
              状态行（proxy-service-status-line）、统计（proxy-service-stats）、启停钮 */}
          <div className={joinClasses(styles.settingsRow, styles.settingsRowLead)}>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 'var(--aork-fs-body)', fontWeight: 500, color: 'var(--aork-text)' }}>
                路由服务
                <HelpTip title="路由服务">
                  路由模式和聚合模式下，请求先经过本机的路由服务再转给供应商。进入这两种模式时会自动启动。
                </HelpTip>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 2, fontSize: 'var(--aork-fs-caption)', lineHeight: 'var(--aork-lh-caption)', color: 'var(--aork-text-secondary)' }}>
                <span aria-hidden="true" className={styles.serviceDot} data-running={running || undefined} />
                {running ? `运行中 · 已运行 ${formatUptime(status?.uptimeSeconds ?? 0)}` : '已停止'}
              </div>
            </div>
            {running && (
              <dl style={{ display: 'flex', gap: 24, textAlign: 'right', margin: 0 }}>
                {([['总请求数', (status?.totalRequests ?? 0).toLocaleString('zh-CN')], ['成功率', `${(status?.successRate ?? 0).toFixed(1)}%`], ['活跃连接', (status?.activeConnections ?? 0).toLocaleString('zh-CN')]] as const).map(([label, value]) => (
                  <div key={label}>
                    <dt style={{ margin: 0, fontSize: 'var(--aork-fs-caption)', lineHeight: 'var(--aork-lh-caption)', color: 'var(--aork-text-secondary)' }}>{label}</dt>
                    <dd style={{ margin: 0, fontSize: 'var(--aork-fs-body)', lineHeight: 'var(--aork-lh-body)', fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: 'var(--aork-text)' }}>{value}</dd>
                  </div>
                ))}
              </dl>
            )}
            {running
              ? (
                <DisabledReason reason={stopReason || undefined}>
                  <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)} disabled={controlBusy} onClick={() => void control('stop')}>停止服务</button>
                </DisabledReason>
              )
              : <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)} disabled={controlBusy} onClick={() => void control('start')}>启动服务</button>}
          </div>

          {/* 引擎热更新失败告警（status.hotUpdateError；aork 特有，卡内唯一告警行） */}
          {status?.hotUpdateError && (
            <p role="alert" style={{ ...proxyStyles.bannerWarn, margin: 0, border: 'none', borderBottom: '1px solid var(--aork-warning-border)', borderRadius: 0 }}>
              配置热更新失败：{status.hotUpdateError}。服务继续沿用上一次的运行配置；修正设置后重新保存即可。
            </p>
          )}

          {/* 监听地址与端口（proxy-listen-address-port） */}
          <div className={styles.settingsRow}>
            <div style={{ minWidth: 0, flex: 1, display: 'flex', alignItems: 'flex-start' }}>
              <span style={{ fontSize: 'var(--aork-fs-body)', fontWeight: 500, color: 'var(--aork-text)' }}>监听地址与端口</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, flexShrink: 0 }}>
              <label style={proxyStyles.fieldLabel}>
                <span style={{ fontWeight: 500 }}>监听地址</span>
                <input style={{ ...proxyStyles.input, width: 150 }} value={address} aria-invalid={addressError ? true : undefined}
                  onChange={event => setAddress(event.target.value)} />
                <span style={addressError ? proxyStyles.errorText : proxyStyles.hint}>{addressError || '推荐 127.0.0.1'}</span>
              </label>
              <label style={proxyStyles.fieldLabel}>
                <span style={{ fontWeight: 500 }}>监听端口</span>
                <input style={{ ...proxyStyles.input, width: 96 }} value={port} inputMode="numeric" aria-invalid={portError ? true : undefined}
                  onChange={event => setPort(event.target.value)} />
                <span style={portError ? proxyStyles.errorText : proxyStyles.hint}>
                  {portError || (config?.listenPort === 0 && running && status !== undefined && status.listenPort > 0
                    ? `1024–65535；0 = 动态分配（实际 ${status.listenPort}）`
                    : `1024–65535${config?.listenPort === 0 ? '；0 = 动态分配' : ''}`)}
                </span>
              </label>
              <button
                type="button"
                className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)}
                style={{ marginTop: 22 }}
                disabled={!listenDirty || savingListen || controlBusy}
                onClick={() => void saveListen()}
              >
                {savingListen && <Spinner size={14} label="保存中" />}
                保存并重启服务
              </button>
            </div>
          </div>

          {/* 连接地址（proxy-client-host） */}
          <div className={styles.settingsRow}>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <span style={{ fontSize: 'var(--aork-fs-body)', fontWeight: 500, color: 'var(--aork-text)' }}>连接地址</span>
                <HelpTip title="连接地址">
                  写进客户端配置的代理主机。留空时按监听地址推导。客户端无法通过本机回环访问时填写，例如 WSL2（NAT 模式）里的 Claude Code 会话：把监听地址设为 0.0.0.0，在这里填 WSL 能访问到的宿主 IP，并在防火墙中放行端口。
                </HelpTip>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, flexShrink: 0 }}>
              <label style={proxyStyles.fieldLabel}>
                <input
                  style={{ ...proxyStyles.input, width: 262 }}
                  value={clientHostDraft}
                  placeholder={defaultClientHost(config?.listenAddress ?? '127.0.0.1')}
                  aria-label="连接地址"
                  aria-invalid={clientHostError ? true : undefined}
                  onChange={event => setClientHostDraft(event.target.value)}
                />
                <span style={clientHostError ? proxyStyles.errorText : proxyStyles.hint}>{clientHostError || '客户端连路由用的地址；留空按监听地址'}</span>
              </label>
              <button
                type="button"
                className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)}
                style={{ marginTop: 0 }}
                disabled={!config || savingClientHost}
                onClick={() => void saveClientHost()}
              >
                {savingClientHost && <Spinner size={14} label="保存中" />}
                保存
              </button>
            </div>
          </div>

          {/* 记录请求用量开关行（request-logging-switch-row） */}
          <div className={styles.settingsRow}>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <span style={{ fontSize: 'var(--aork-fs-body)', fontWeight: 500, color: 'var(--aork-text)' }}>记录请求用量</span>
                <HelpTip title="记录请求用量">关闭后，用量统计里没有经路由的请求明细。</HelpTip>
              </div>
            </div>
            <Switch
              checked={config?.loggingEnabled ?? false}
              disabled={!config}
              onCheckedChange={checked => {
                void onSaveSettings({ loggingEnabled: checked }).catch(failure => {
                  // 失败 toast（zh.json proxy.logging.failed）并回滚：开关值派生自 config，
                  // 保存失败时 config 未变，下一帧自动回到原值。
                  const detail = failure instanceof Error ? failure.message : '保存请求执行失败';
                  toast.error(`切换日志状态失败：${detail}`);
                });
              }}
              ariaLabel="记录请求用量"
            />
          </div>
        </SettingsCard>
      </SettingsSection>

      {/* ── 节「正在使用路由的应用 · N」（proxy-using-apps-list；跨三个 Agent 汇总） ── */}
      <SettingsSection labelledBy="agent-proxy-using-title" title={`正在使用路由的应用 · ${usingCount}`}>
        {usingCount === 0 ? (
          <p style={{ ...proxyStyles.hint, margin: 0, border: '1px dashed var(--aork-border)', borderRadius: 'var(--ap-radius-panel)', padding: '12px 16px', color: 'var(--aork-text-tertiary)' }}>
            没有应用在用路由。在应用页的「路由」页签里进入。
          </p>
        ) : (
          <SettingsCard>
            {usingApps.map(({ agent, routeName }) => (
              <div key={agent} className={styles.settingsRow}>
                <span aria-hidden="true" style={{ flex: 'none', display: 'inline-flex' }}>
                  <BrandIcon name={agent} fallbackName={AGENT_LABELS[agent]} size={18} />
                </span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--aork-fs-body)', fontWeight: 500, color: 'var(--aork-text)' }}>
                    {AGENT_LABELS[agent]}
                    <span aria-hidden="true" style={{ color: 'var(--aork-text-tertiary)' }}>·</span>
                    <span aria-hidden="true" className={joinClasses(styles.modeDot, styles.modeDot_route)} />
                    <span style={{ fontWeight: 400, color: 'var(--aork-text-secondary)' }}>路由</span>
                  </div>
                  <div style={{ fontSize: 'var(--aork-fs-caption)', lineHeight: 'var(--aork-lh-caption)', color: 'var(--aork-text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    路由到 {routeName}
                  </div>
                </div>
                <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonQuiet, styles.buttonCompact)} onClick={() => onGoToAgent(agent)}>
                  前往
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m9 18 6-6-6-6" />
                  </svg>
                </button>
              </div>
            ))}
          </SettingsCard>
        )}
        {usingCount > 0 && (
          <div>
            <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)} disabled={controlBusy} onClick={() => setConfirmExitAll(true)}>全部回到直连</button>
          </div>
        )}
      </SettingsSection>

      {/* 可恢复的操作（路由目标、队列都保留），不用红色（cc ConfirmDialog variant=info） */}
      {confirmExitAll && (
        <ConfirmDialog
          title="让所有应用回到直连？"
          tone="info"
          confirmLabel="全部回到直连"
          busy={controlBusy}
          message="在路由模式下的应用都会写回直连配置，然后停止路由服务。路由目标和队列会保留。"
          onConfirm={() => void exitAllToDirect()}
          onCancel={() => setConfirmExitAll(false)}
        />
      )}
    </>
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
