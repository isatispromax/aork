/**
 * Agent 设置工作区。agent-profiles 的设置入口挂载本插件提供的连接视图和共享侧栏，
 * 兼容 #settings=agent-proxy:agent-proxy。
 *
 * 页面骨架（cc-switch App.tsx 的 Sidebar + main 两栏，page-shell 条目）：左栏导航常驻，
 * 中间是所选目的地的内容。宿主设置面板整页滚动，左栏行组与页头 / 模式行都随滚动固定
 * （sticky）。页面根挂 data-settings-layout="wide"：宿主设置层据此取消内容列的居中限宽
 * （workbench settingsColumn），两栏骨架贴着设置导航铺满设置面板——不然宽窗口下骨架漂在
 * 面板正中，左栏离设置导航隔着整段留白。
 *
 * ① 左栏（AgentSidebar，200 宽、可收成 56 图标轨）：顶条（品牌字 + 收起钮）→ Agent 分组
 *    （已注册 Agent：品牌图标、路由状态、程序可用状态）→ 分隔线 → 全局入口
 *    （应用 / 本地路由 / 出站代理 / 请求日志）
 * ② Agent 页（page = 某 Agent）：
 *    页头（52 高、底 1px 边框、左 24 右 16）：20px 品牌图标位 + 标题（当前 Agent 显示名，
 *    16px/600 可截断）+ 生效徽标（模式圆点+模式名+目标，悬停/聚焦出完整句）；右侧操作区
 *    （间距 8）：项目作用域入口（WorkspaceBindings 收成的下拉，cc ProfileSwitcher 形态）→
 *    搜索图标按钮（aria-pressed，与 ⌘F 共用页级开关）→「添加供应商」实心按钮
 *    模式行（48 高、随页头固定）：[模式分段页签（gemini 无聚合；聚合格可见禁用）][「?」
 *    帮助卡][弹性空白][右端一组（窄了整组折行）：搜索框槽（ProviderList portal 进来，
 *    256 宽）][故障转移开关（按 Agent 存取）][路由设置齿轮（正在看路由且路由生效时
 *    出现，开 420 抽屉）]
 *    通知槽（role=status）：路由服务未运行 / 上次启动失败（重试+关闭）/ 查看态激活条 /
 *    读不出的供应商条目 / 数据读取失败（重试）
 *    登录设置由 Profile 插件扩展填充；支持代理的 Agent 还显示模式行和供应商列表。
 *    供应商列表区：ui-providers 的 ProviderList 经 `providersSection` 插槽接入（卡片投影
 *    输入与动作由页面层构造；搜索框经插槽上下文的 searchSlot portal 到模式行；新增 / 编辑
 *    供应商的编辑页经插槽上下文的 contentArea 只盖住右栏内容区，左栏留着）
 * ③ 全局页（page = routing / proxy / logs）：页头（20px 图标 + 18px 页面标题 +「?」）→
 *    通知槽（只留与 Agent 无关的三条：上次启动失败 / 读不出条目 / 数据读取失败）→
 *    本地路由 = RoutingSection（服务卡 + 正在使用路由的应用）+ 自动故障转移
 *    （FailoverConfigPanel 顶部带 Agent 分段控件）；出站代理 = GlobalProxySettings；
 *    请求日志 = RequestLogs 独立面板
 * ④ 项目覆盖二级页（FullScreenPanel 承载 WorkspaceBindings 表单）⑤ 路由设置抽屉（Sheet，
 *    FailoverConfigPanel 九参数 +「更多路由设置 ›」切到本地路由页）
 * ⑥ 深链接导入确认框（DeepLinkImportDialog）
 *
 * 导航闸口：切 Agent、切到全局页、从全局页回 Agent，都先过编辑页（ProvidersSection
 * 登记的「请求关闭」，内部带未保存确认）再换页，并把宿主滚动容器滚回顶部。
 *
 * 刷新双通道（模块规格）：保底 status 2s 轮询 + overviewIndex 快照事件流；路由运行中另以
 * 10s 周期重查 overview（熔断自动禁用不经事件，cc-switch queries.ts 同节奏）；agents.overview
 * 保持 5s。页面层只保留一条 status 订阅并经插槽上下文下发。
 */
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import { AGENT_SETTINGS_SECTIONS } from '@aork/sdk/client';
import type { UiRuntime, ViewProps } from '@aork/sdk/client';
import { overviewSchema } from '@aork/contracts/agent';
import type { AgentsOverview, AuthenticationMethod } from '@aork/contracts/agent';
import type { Workspace, WorkspaceOverview } from '@aork/contracts/workspace';
import { workspaceOverviewSchema } from '@aork/contracts/workspace';
import { AGENT_IDS, AGENT_LABELS, AGENT_PROXY, failoverEnabledFor, isAgentId, proxySettingRangeError } from '../contracts.js';
import type { AgentId, GlobalBinding, ProviderHealthRecord, ProxyEngineSettings, ProxyUnreadableEntry } from '../contracts.js';
import type { Provider } from '../shared/types.js';
import { getRoutingReason, isOfficialDirectOnly, usesAgentDefaultConnection } from '../shared/providerCapabilities.js';
import { providerBaseUrl } from '../shared/launchOverrides.js';
import { commandIdWithRetry, clearCommandRetry, normalizeOverview, normalizeStatus, proxyStyles, usePolled } from './RoutingSection.js';
import type { AgentProxyOverviewIndex, ProxyOverview, ProxyStatusView } from './RoutingSection.js';
import { RoutingSection } from './RoutingSection.js';
import { AgentSidebar, GLOBAL_PAGE_META } from './AgentSidebar.js';
import type { AgentNavItem, AgentProxyNavigationKey, AgentProxyPageKey, GlobalPageKey } from './AgentSidebar.js';
import { blockedFromRouting, ConfirmDialog, DropdownMenu, FullScreenPanel, HelpTip, HoverTip, ModeTabs, Notice, PROXY_UI_TEXT, Sheet, Spinner, Switch, confirmUnsavedLeave, joinClasses, queueMoveSortUpdates, toast } from './shared.js';
import type { AgentConnectionView } from './shared.js';
import type { SwitchModeProps } from './ProviderList.js';
import { ModeConfirmDialog } from './SwitchModePanel.js';
import type { ModeDialogState } from './SwitchModePanel.js';
import { extractErrorMessage, useProviderActions } from './useProviderActions.js';
import { FailoverConfigPanel } from './FailoverConfigPanel.js';
import { GlobalProxySettings } from './GlobalProxySettings.js';
import { RequestLogs } from './RequestLogs.js';
import { WorkspaceBindings } from './WorkspaceBindings.js';
import { DeepLinkImportDialog } from './DeepLinkImportDialog.js';
import { BrandIcon } from './brandIcons.js';
import { CodeBuddySuppliers } from './CodeBuddySuppliers.js';
import styles from './proxy.module.css';

type AgentSettingsView = AgentConnectionView | 'gateway';

// ---------------------------------------------------------------------------
// 供应商分区插槽 seam（总装时把 ui-providers 的 ProviderList 接到 providersSection）
// ---------------------------------------------------------------------------

/** 交给供应商分区的上下文：运行时、当前页签状态与页面层编排产物都在这里。 */
export interface ProvidersSlotContext {
  runtime: UiRuntime;
  agent: AgentId;
  credentials: ReadonlyArray<Pick<AgentsOverview['credentials'][number], 'id' | 'label'>>;
  /** 当前 Agent 供应商池（sortIndex 升序）。 */
  providers: readonly Provider[];
  /** 当前 Agent 全局默认绑定。 */
  globalBinding: GlobalBinding | undefined;
  /** 当前 Agent 健康记录。 */
  health: readonly ProviderHealthRecord[];
  /** proxy_config 当前值。 */
  settings: ProxyEngineSettings | undefined;
  /** 写命令完成后调用以重查 overview/status。 */
  refresh(): Promise<void> | void;
  /** 页面层数据加载状态：overview/status 首查未返回时 true（列表画骨架、不出空状态）。 */
  loading: boolean;
  /** 正在看的模式格：页头「添加供应商」按它给表单透传（mode-view-add-form-link）。 */
  view: 'direct' | 'route';
  /** 卡片投影输入（页面层构造；actions 已接到页面层的写命令编排）。 */
  switchMode: SwitchModeProps;
  /** 页头搜索按钮控制的搜索面板开关（页级开关，⌘F 与按钮共用）。 */
  searchOpen: boolean;
  onSearchOpenChange(open: boolean): void;
  /** 模式行右端的搜索槽挂载点：ProviderList 把搜索框 portal 到这里（cc searchSlot 同缝）。 */
  searchSlot: HTMLDivElement | null;
  /** 右栏内容区（appMain）元素：新增 / 编辑供应商的编辑页只盖住它的可见区域，左栏与宿主
   * 设置导航留着（cc FullScreenPanel 只盖 <main id="content-area"> 的等价；宿主没有这个
   * 节点，由页面层交下来）。 */
  contentArea?: HTMLElement | null | undefined;
  /** 供应商分区把「新建供应商」入口注册给页头（编辑面板的页面级编排接线点）；
   * 未注册时页头「添加供应商」回落为滚动到供应商分区。传 undefined 即注销。 */
  registerCreateOpener(open: (() => void) | undefined): void;
  /** 供应商分区把「请求关闭编辑页」入口注册给页面层（切 Agent / 模式页签前的导航闸口，
   * 内部已带未保存确认）。编辑页关闭时传 undefined 即注销。 */
  registerEditorCloser(close: (() => void) | undefined, isSaving?: () => boolean): void;
}

/** 渲染函数插槽：总装接线示例（client.tsx）——
 * `context.registerExtension('agent-proxy', props => <AgentProxySettings {...props}
 *   providersSection={context => <ProvidersSection {...context} />} />)` */
export type ProvidersSectionSlot = (context: ProvidersSlotContext) => ReactNode;

export interface AgentProxySettingsProps extends ViewProps {
  /** 供应商管理分区（ui-providers 模块导出）；缺省渲染占位说明。 */
  providersSection?: ProvidersSectionSlot;
}

/** 页签记忆（cc 换页保持上次查看的应用）。 */
const ACTIVE_AGENT_MEMORY_KEY = 'aork.agent-proxy.activeAgent';
const APPS_SECTION = 'agent-applications:applications';
const CONNECTION_SECTION = 'agent-proxy:agent-proxy';
const PROFILES_SECTION = 'agent-profiles:profiles';
const APPLICATION_BRANDS: Record<string, string> = { dsh: 'deepseek', grokbuild: 'grok', mcode: 'minimax' };

/** 故障转移首次开启确认的本地记忆（cc 存服务端 settings.failoverConfirmed；
 * aork 无该设置面，localStorage 等效替代）。 */
const FAILOVER_CONFIRM_KEY = 'aork.agent-proxy.failoverConfirmed';

/** 侧栏手动开合的本地记忆（cc useSidebarCollapsed 的 STORAGE_KEY）。 */
const SIDE_NAV_MEMORY_KEY = 'aork.agent-proxy.sideNavCollapsed';

/** 页面根窄于这个宽度时侧栏自动收成图标轨（用户手动选过就按手动的来）。页面铺满宿主
 * 设置面板（见文首的 data-settings-layout），只有窗口本身不够宽才会低于它；再窄下去，
 * 展开的侧栏会把内容区挤到模式行放不下。 */
const SIDE_NAV_AUTO_COLLAPSE_WIDTH = 780;

const IS_MAC = typeof navigator !== 'undefined' && (/Mac|iPhone|iPad/i.test(navigator.platform || '') || /Macintosh/i.test(navigator.userAgent));

/** 宿主滚动容器滚回顶部（设置内容区 = 页面根最近的能滚的祖先）。 */
function resetPageScroll(): void {
  let node: HTMLElement | null | undefined = document.querySelector<HTMLElement>(`.${styles.agentProxyPage}`)?.parentElement;
  while (node && node !== document.body) {
    const overflowY = getComputedStyle(node).overflowY;
    if (node.scrollHeight > node.clientHeight + 1 && (overflowY === 'auto' || overflowY === 'scroll')) {
      node.scrollTop = 0;
      break;
    }
    node = node.parentElement;
  }
}

/** 侧栏展开 / 收起：默认跟随页面宽度，按钮手动切换后记住手动的选择（cc-switch
 * useSidebarCollapsed 同语义；判据换成页面根的实际宽度——aork 的可用宽度取决于宿主
 * 设置列，而不是窗口）。 */
function useSideNavCollapsed(rootRef: RefObject<HTMLElement | null>): readonly [boolean, () => void] {
  const [manual, setManual] = useState<boolean | null>(() => {
    try {
      const saved = localStorage.getItem(SIDE_NAV_MEMORY_KEY);
      if (saved === 'true') return true;
      if (saved === 'false') return false;
    } catch {
      // 读不到就按页面宽度自动决定
    }
    return null;
  });
  const [narrow, setNarrow] = useState(false);
  // 首次量在绘制前完成（layout effect），窄窗口不会先闪一帧展开态。
  useLayoutEffect(() => {
    const element = rootRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    // On a phone the two navigation groups scroll horizontally above the
    // content. Keep labels visible by default because there are no hover tips.
    const update = () => setNarrow(window.innerWidth >= 800 && element.getBoundingClientRect().width < SIDE_NAV_AUTO_COLLAPSE_WIDTH);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [rootRef]);
  const collapsed = manual ?? narrow;
  const toggle = useCallback(() => {
    const next = !collapsed;
    setManual(next);
    try {
      localStorage.setItem(SIDE_NAV_MEMORY_KEY, String(next));
    } catch {
      // 记不住也不影响这次切换
    }
  }, [collapsed]);
  return [collapsed, toggle] as const;
}

/** 通知槽的一条；scope 标明它说的是不是当前 Agent（全局页只留与 Agent 无关的）。 */
interface PageNotice {
  key: string;
  scope: 'agent' | 'global';
  node: ReactNode;
}

export function AgentProxySettings({ runtime, context, providersSection }: AgentProxySettingsProps) {
  const sections = runtime.listExtensions(AGENT_SETTINGS_SECTIONS);
  const hasApplications = sections.some(section => section.id === APPS_SECTION);
  const hasProfiles = sections.some(section => section.id === PROFILES_SECTION);
  const [selectedAgentId, setSelectedAgentId] = useState(() => {
    try {
      const stored = localStorage.getItem(ACTIVE_AGENT_MEMORY_KEY);
      return stored && (context !== CONNECTION_SECTION || isAgentId(stored)) ? stored : undefined;
    } catch {
      return undefined;
    }
  });
  const [page, setPage] = useState<AgentProxyPageKey>(context === APPS_SECTION && hasApplications ? 'apps' : 'agent');
  const rootRef = useRef<HTMLDivElement>(null);
  const [sideNavCollapsed, toggleSideNav] = useSideNavCollapsed(rootRef);
  const [viewSelection, setViewSelection] = useState<{ agentId: string; view: AgentSettingsView }>();
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchSlot, setSearchSlot] = useState<HTMLDivElement | null>(null);
  const [contentArea, setContentArea] = useState<HTMLDivElement | null>(null);
  const [routeSettingsOpen, setRouteSettingsOpen] = useState(false);
  const [projectScopeOpen, setProjectScopeOpen] = useState(false);
  const [projectFocusWorkspace, setProjectFocusWorkspace] = useState('');
  const [confirmFailover, setConfirmFailover] = useState(false);
  const [modeDialog, setModeDialog] = useState<ModeDialogState | null>(null);
  const [pendingBusy, setPendingBusy] = useState(false);
  // 「上次启动失败」通知的关闭记忆：按 lastError 文本记；文本变化（新的一次失败）重新显示。
  const [dismissedError, setDismissedError] = useState('');
  const [unreadableDelete, setUnreadableDelete] = useState<ProxyUnreadableEntry | undefined>(undefined);
  const [initialOverview, setInitialOverview] = useState<ProxyOverview>();
  const [initialStatus, setInitialStatus] = useState<ProxyStatusView>();
  // 快照通道两侧分开保存：任一侧缺失时不得用空值遮蔽轮询/首查通道的同侧数据。
  const [snapshotStatus, setSnapshotStatus] = useState<ProxyStatusView>();
  const [snapshotOverview, setSnapshotOverview] = useState<ProxyOverview>();
  const [firstQueryError, setFirstQueryError] = useState('');

  // —— 保底通道：status 轮询（proxy-service-status-polling：仅 running 时 2s；停止后
  //    停轮询（0 = 单发一次），运行感知靠 proxyStateChanged 快照事件与手动操作后的重查，
  //    已读到的旧值保留不闪）。running 判据取快照/首查通道（轮询本体的前置输入）。 ——
  const routeRunning = (snapshotStatus ?? initialStatus)?.running === true;
  const statusPolled = usePolled<unknown>(runtime, AGENT_PROXY.queries.status, routeRunning ? 2000 : 0);
  const polledStatus = useMemo(() => normalizeStatus(statusPolled.value), [statusPolled.value]);

  // 侧栏可用态、登录设置和供应商凭据选择器复用这份读取。
  const [agentsReading, setAgentsReading] = useState<{ value: AgentsOverview | undefined; error: string }>({ value: undefined, error: '' });
  const reloadAgentsOverview = useCallback(async () => {
    const value = overviewSchema.parse(await runtime.query('agents.overview', { cache: 'reload' }));
    setAgentsReading({ value, error: '' });
    return value;
  }, [runtime]);
  useEffect(() => {
    const stop = runtime.subscribe<unknown>('agents.overview', {
      next(raw) { setAgentsReading({ value: overviewSchema.parse(raw), error: '' }); },
      error(error) { setAgentsReading(previous => ({ value: previous.value, error: error.message })); },
    }, { intervalMs: 5000 });
    return () => { void stop(); };
  }, [runtime]);
  const agentsOverview = agentsReading.value;
  const registeredAgents = agentsOverview?.providers.filter(provider => !provider.id.startsWith('cc-switch.')) ?? [];
  const connectionAgents = context === CONNECTION_SECTION ? registeredAgents.filter(item => isAgentId(item.id)) : [];
  const defaultAgents = connectionAgents.length > 0 ? connectionAgents : registeredAgents;
  const selectedAgent = registeredAgents.find(item => item.id === selectedAgentId)
    ?? defaultAgents.find(item => item.detection.status === 'available')
    ?? defaultAgents[0];
  const proxyAgent = selectedAgent && isAgentId(selectedAgent.id) ? selectedAgent.id : undefined;
  const isCodeBuddy = selectedAgent?.id === 'codebuddy';
  const view = viewSelection && viewSelection.agentId === selectedAgent?.id ? viewSelection.view : 'direct';
  const hasConnectionViews = proxyAgent !== undefined || isCodeBuddy;
  const showGateway = isCodeBuddy && view === 'gateway';
  const showSuppliers = showGateway || (proxyAgent !== undefined && view === 'route');
  const showLogin = hasProfiles && (!hasConnectionViews || view === 'direct');
  const activeAgent = proxyAgent ?? AGENT_IDS[0];

  // 首查：overview + status（快照/轮询通道未就绪时的第一份数据）。
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [overviewRaw, statusRaw] = await Promise.all([
          runtime.query<unknown>(AGENT_PROXY.queries.overview, { cache: 'reload' }),
          runtime.query<unknown>(AGENT_PROXY.queries.status, { cache: 'reload' }),
        ]);
        if (!active) return;
        setInitialOverview(normalizeOverview(overviewRaw));
        setInitialStatus(normalizeStatus(statusRaw));
        setFirstQueryError('');
      } catch (failure) {
        if (active) setFirstQueryError(failure instanceof Error ? failure.message : 'Agent 代理查询暂不可用');
      }
    })();
    return () => { active = false; };
  }, [runtime]);

  // —— 增强通道：overviewIndex 快照 + 三个 durable 事件即时刷新。 ——
  useEffect(() => {
    const stop = runtime.observeSnapshot<unknown>(AGENT_PROXY.snapshot, {}, {
      next(value) {
        const envelope = value as Partial<AgentProxyOverviewIndex> | undefined;
        const status = normalizeStatus(envelope?.status);
        const overview = normalizeOverview(envelope?.overview);
        if (status) setSnapshotStatus(status);
        if (overview) setSnapshotOverview(overview);
      },
      error(failure) { setFirstQueryError(failure.message); },
    }, { eventTypes: [AGENT_PROXY.events.providersChanged, AGENT_PROXY.events.proxyStateChanged, AGENT_PROXY.events.providerSwitched] });
    return () => { void stop(); };
  }, [runtime]);

  // 轮询通道错误也汇入页面级错误态（无旧值时进通知槽；有旧值时保留旧数据）。
  const effectiveStatus = snapshotStatus ?? polledStatus ?? initialStatus;
  const effectiveOverview = snapshotOverview ?? initialOverview;
  const config = effectiveOverview?.config;
  const agentOverview = effectiveOverview?.agents[activeAgent];
  const globalBinding = agentOverview?.globalBinding;
  const providers = useMemo(() => agentOverview?.providers ?? [], [agentOverview]);
  const providerById = useMemo(() => new Map(providers.map(provider => [provider.id, provider])), [providers]);
  const channelError = firstQueryError || (effectiveStatus === undefined && effectiveOverview === undefined ? statusPolled.error || agentsReading.error : '');

  const reload = useCallback(async () => {
    try {
      const [overviewRaw, statusRaw] = await Promise.all([
        runtime.query<unknown>(AGENT_PROXY.queries.overview, { cache: 'reload' }),
        runtime.query<unknown>(AGENT_PROXY.queries.status, { cache: 'reload' }),
      ]);
      setInitialOverview(normalizeOverview(overviewRaw));
      setInitialStatus(normalizeStatus(statusRaw));
      setFirstQueryError('');
    } catch (failure) {
      setFirstQueryError(failure instanceof Error ? failure.message : 'Agent 代理查询暂不可用');
    }
  }, [runtime]);

  /** 路由运行中每 10s 重查一次 overview（熔断自动禁用不经事件；未运行不轮询）。
   * 这里用全通道合并后的生效值（比轮询前置判据更权威）。 */
  const serviceRunning = effectiveStatus?.running === true;
  useEffect(() => {
    if (!serviceRunning) return;
    const timer = window.setInterval(() => {
      void runtime.query<unknown>(AGENT_PROXY.queries.overview, { cache: 'reload' })
        .then(raw => { const overview = normalizeOverview(raw); if (overview) setSnapshotOverview(overview); })
        .catch(() => undefined);
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [serviceRunning, runtime]);

  /** 保存 proxy_config 补丁：合并 → 范围校验 → updateProxyConfig（payload 复用 commandId）。 */
  const updateSettings = useCallback(async (patch: Partial<ProxyEngineSettings>) => {
    if (!config) throw new Error('代理配置尚未加载，请稍后重试');
    const merged: ProxyEngineSettings = { ...config, ...patch };
    // 清空语义：上游代理/连接地址为空串/空白 → 视为未配置，不落字段。
    if (!merged.upstreamProxyUrl || !merged.upstreamProxyUrl.trim()) delete merged.upstreamProxyUrl;
    if (merged.clientHost !== undefined && !merged.clientHost.trim()) delete merged.clientHost;
    const rangeError = proxySettingRangeError(merged);
    if (rangeError) throw new Error(rangeError);
    await runtime.command(AGENT_PROXY.durableCommands.updateProxyConfig, merged, commandIdWithRetry(AGENT_PROXY.durableCommands.updateProxyConfig, merged));
    clearCommandRetry(AGENT_PROXY.durableCommands.updateProxyConfig);
    await reload();
  }, [config, runtime, reload]);

  const activeMode: 'direct' | 'route' = globalBinding?.mode === 'route' ? 'route' : 'direct';
  // 两枚指针并存（binding-two-pointers）：路由时仍记得直连那家，直连时记得上次路由目标；
  // 旧行缺双指针字段时回落生效镜像列。
  const directId = globalBinding?.directProviderId
    ?? (activeMode === 'direct' ? globalBinding?.providerId ?? null : null);
  const directProvider = directId ? providerById.get(directId) : undefined;
  const isSupplierDirect = Boolean(directId && (!directProvider || !usesAgentDefaultConnection(activeAgent, directProvider)));
  const isOfficialDirect = activeMode === 'direct' && !isSupplierDirect;
  const activeConnectionView = proxyAgent && (activeMode === 'route' || isOfficialDirect) ? activeMode : undefined;
  // 「路由中」跟随后端投影的引擎当前指针（current-route-provider：故障转移换家后随之更新）；
  // 无指针时回落绑定行记忆的路由目标（队列头兜底在卡片投影的 routing 判断里做）。
  const routeBoundTarget = globalBinding?.routeProviderId
    ?? (activeMode === 'route' ? globalBinding?.providerId ?? null : null);
  const routeLiveId = effectiveStatus?.routing.find(entry => entry.agent === activeAgent && entry.source === 'global')?.providerId;
  const routeId = activeMode === 'route'
    ? routeLiveId ?? routeBoundTarget
    : routeBoundTarget;

  // —— 页面层写命令编排（原 SwitchModePanel 的生效动作；模式行/通知槽的按钮都走这里）。 ——
  const actions = useProviderActions(activeAgent, runtime, { isRoutingActive: () => activeMode === 'route' && serviceRunning });

  // 按 Agent 的故障转移开关（cc-switch 按应用存取；缺键回落全局 failoverEnabled）。
  // 乐观开关（cc-switch failover.ts:143-224）：先翻本地影子值，成功 toast + 重查、
  // 失败回滚并弹「操作失败: {detail}」；进行中禁用开关。
  const [failoverShadow, setFailoverShadow] = useState<Partial<Record<AgentId, boolean>>>({});
  const [failoverPendingAgent, setFailoverPendingAgent] = useState<AgentId | null>(null);
  const failoverOn = config ? (failoverShadow[activeAgent] ?? failoverEnabledFor(config, activeAgent)) : false;
  const failoverConfirmed = useCallback(() => {
    try { return localStorage.getItem(FAILOVER_CONFIRM_KEY) === '1'; } catch { return false; }
  }, []);
  const setAgentFailover = useCallback(async (enabled: boolean) => {
    const byAgent = { ...(config?.failoverEnabledByAgent ?? {}), [activeAgent]: enabled };
    const payload = { patch: { failoverEnabledByAgent: byAgent } };
    await runtime.command(AGENT_PROXY.durableCommands.updateProxyConfig, payload, commandIdWithRetry('agentProxy.updateProxyConfig.failoverByAgent', payload));
    clearCommandRetry('agentProxy.updateProxyConfig.failoverByAgent');
    await reload();
  }, [config, activeAgent, runtime, reload]);
  const handleFailoverChange = useCallback((enabled: boolean) => {
    if (enabled && !failoverConfirmed()) {
      // 首次开启确认后果一次，本地记住后不再弹（cc failoverConfirmed 语义）。
      setConfirmFailover(true);
      return;
    }
    setFailoverPendingAgent(activeAgent);
    setFailoverShadow(previous => ({ ...previous, [activeAgent]: enabled }));
    void setAgentFailover(enabled)
      .then(() => { toast.success(enabled ? `${AGENT_LABELS[activeAgent]} 故障转移已启用` : `${AGENT_LABELS[activeAgent]} 故障转移已关闭`); })
      .catch((error: unknown) => {
        // 失败回滚到原值并弹 cc 文案「操作失败: {detail}」（failover.toggleFailed）。
        setFailoverShadow(previous => {
          const reverted = { ...previous };
          delete reverted[activeAgent];
          return reverted;
        });
        const detail = extractErrorMessage(error);
        toast.error(`操作失败: ${detail || '未知错误'}`);
      })
      .finally(() => setFailoverPendingAgent(null));
  }, [failoverConfirmed, setAgentFailover, activeAgent]);

  const controlProxy = useCallback(async (action: 'start' | 'stop') => {
    try {
      await runtime.command(AGENT_PROXY.commands.proxyControl, { action }, `agentProxy.proxyControl:${action}`);
      await reload();
    } catch (error) {
      console.error('[AgentProxySettings] proxyControl failed', error);
    }
  }, [runtime, reload]);

  // 进入路由成功 toast（cc-switch useModeActions.enter / mode.toast.enteredRoute；
  // codex/gemini 只在启动时读注入 → 追加重启提示 mode.toast.restartHint）。
  const RESTART_HINT: Record<AgentId, string> = { claude: '', codex: `重启 ${AGENT_LABELS.codex} 后生效。`, gemini: `重启 ${AGENT_LABELS.gemini} 后生效。` };

  const enterRoute = useCallback(async (pickProviderId: string) => {
    setPendingBusy(true);
    try {
      const providerName = providerById.get(pickProviderId)?.name ?? '';
      const command = AGENT_PROXY.durableCommands.switchProvider;
      const retryKey = `${command}.enterRoute:${activeAgent}`;
      const payload = { agent: activeAgent, mode: 'route', ...(pickProviderId ? { providerId: pickProviderId } : {}) };
      await runtime.command(command, payload, commandIdWithRetry(retryKey, payload));
      clearCommandRetry(retryKey);
      await actions.refresh();
      toast.success(`${AGENT_LABELS[activeAgent]} 已开始路由 → ${providerName}。${RESTART_HINT[activeAgent]}`);
    } finally {
      setPendingBusy(false);
    }
  }, [activeAgent, runtime, actions, providerById]);

  // 回到直连（cc-switch useModeActions.exitToDirect）：落到直连那家；无直连那家时
  // providerId 置空 → 服务端按「直连官方端点」保存（dialog-exit-direct：不再抛错）。
  const exitToDirect = useCallback(async (useProviderId?: string) => {
    const targetId = useProviderId ?? directId;
    setPendingBusy(true);
    try {
      const command = AGENT_PROXY.durableCommands.switchProvider;
      const retryKey = `${command}.exitToDirect:${activeAgent}`;
      const payload = { agent: activeAgent, mode: 'provider', ...(targetId ? { providerId: targetId } : {}) };
      await runtime.command(
        command, payload, commandIdWithRetry(retryKey, payload),
      );
      clearCommandRetry(retryKey);
      await actions.refresh();
      const providerName = (targetId && providerById.get(targetId)?.name) || '官方端点';
      toast.success(`已回到直连：${AGENT_LABELS[activeAgent]} 现在直接连接 ${providerName}。${RESTART_HINT[activeAgent]}`);
    } finally {
      setPendingBusy(false);
    }
  }, [activeAgent, directId, runtime, actions, providerById]);

  // 故障转移队列投影：inFailoverQueue 按 sortIndex（引擎候选链的排序口径一致）。
  const failoverQueue = useMemo(
    () => providers.filter(provider => provider.inFailoverQueue === true)
      .sort((a, b) => (a.sortIndex ?? 999999) - (b.sortIndex ?? 999999) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(provider => provider.id),
    [providers],
  );
  const queueMove = useCallback(async (provider: Provider, delta: -1 | 1) => {
    const providersRecord: Record<string, Pick<Provider, 'sortIndex'>> = {};
    for (const item of providers) {
      const record: Pick<Provider, 'sortIndex'> = {};
      if (item.sortIndex !== undefined) record.sortIndex = item.sortIndex;
      providersRecord[item.id] = record;
    }
    const updates = queueMoveSortUpdates(
      failoverQueue.map(id => ({ providerId: id, sortIndex: providerById.get(id)?.sortIndex })),
      providersRecord,
      provider.id,
      delta,
    );
    if (!updates) return;
    const position = updates.findIndex(update => update.id === provider.id) + 1;
    try {
      await actions.setFailoverQueue(updates.map(update => update.id), 'move');
      // cc-switch mode.queueMoved 原文：成功后按新位置提示。
      toast.success(`${provider.name} 移到第 ${position} 位。`);
    } catch (error) {
      console.error('[AgentProxySettings] queueMove failed', error);
    }
  }, [providers, providerById, failoverQueue, actions]);

  // provider_health 按 providerId 投影（health-chip：队列芯片的数据源，随 overview 刷新）。
  const healthByProviderId = useMemo(() => {
    const map = new Map<string, ProviderHealthRecord>();
    for (const record of agentOverview?.health ?? []) map.set(record.providerId, record);
    return map;
  }, [agentOverview]);
  /** 卡片脚注投影：健康芯片数据（provider_health 按 providerId）；经 switchMode 下发。 */
  const runtimeOf = useCallback(
    (providerId: string) => {
      const health = healthByProviderId.get(providerId);
      return health ? { health: { isHealthy: health.isHealthy, consecutiveFailures: health.consecutiveFailures } } : undefined;
    },
    [healthByProviderId],
  );

  /** 卡片投影输入（原 SwitchModePanel.switchModeProps；actions 接页面层编排）。 */
  const switchMode: SwitchModeProps = useMemo(() => ({
    active: activeMode,
    directId,
    routeId,
    failoverOn,
    queue: failoverQueue,
    serviceRunning: serviceRunning,
    runtimeOf,
    routingReason: provider => getRoutingReason(activeAgent, provider) ?? '',
    actions: {
      switchDirect: provider => void actions.switchProvider(provider).catch(() => undefined),
      needsRouteDialog: provider =>
        setModeDialog({ kind: 'needs-route', providerId: provider.id, reason: getRoutingReason(activeAgent, provider) ?? '需要本地路由处理请求' }),
      exitAndUse: provider => setModeDialog({ kind: 'exit', useProviderId: provider.id }),
      // 「路由到此」只写路由那枚指针、不改变模式（route-to-action：mode='route'）。
      routeTo: provider => void actions.switchProvider(provider, { routeTarget: true }).catch(() => undefined),
      queueAdd: provider => void actions.setFailoverQueue([...failoverQueue, provider.id], 'add').catch(() => undefined),
      queueRemove: provider => void actions.setFailoverQueue(failoverQueue.filter(id => id !== provider.id), 'remove').catch(() => undefined),
      queueMove: (provider, delta) => void queueMove(provider, delta),
    },
  }), [activeMode, directId, routeId, failoverOn, failoverQueue, serviceRunning, activeAgent, actions, queueMove, runtimeOf]);

  const nameOf = useCallback((id: string | null) => (id && providerById.get(id)?.name) || '（未选择供应商）', [providerById]);

  function scrollTo(elementId: string) {
    document.getElementById(elementId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // 「请求关闭编辑页」入口的存放位（供应商分区注册；声明在接线段，导航闸口先用）
  const editorCloserRef = useRef<(() => void) | undefined>(undefined);
  const editorSavingRef = useRef<(() => boolean) | undefined>(undefined);

  /** 打开编辑页时切走（切 Agent / 模式格）：有未保存改动先弹「有未保存的修改」确认框，
   * 用户放弃后关编辑页再执行导航；没改动直接关掉编辑页再走（cc App.tsx
   * confirmLeave + closeProviderPanels：免得 A 的表单存进 B）。 */
  const leaveEditorBefore = useCallback((proceed: () => void): void => {
    if (editorSavingRef.current?.()) {
      toast.info('正在保存供应商，请保存完成后再切换。');
      return;
    }
    const closeAndProceed = () => {
      editorCloserRef.current?.();
      proceed();
    };
    if (confirmUnsavedLeave(closeAndProceed)) return;
    closeAndProceed();
  }, []);

  /** 切 Agent：换到该 Agent 的配置页，收起搜索（保留搜索词）、宿主滚动容器滚回顶部、
   * 关闭上一个 Agent 的确认框并清空忙态（agent-switch-state-reset：确认框/故障转移
   * 确认不跨 Agent 残留）。 */
  const changeAgent = useCallback((id: string) => {
    if (page === 'agent' && id === selectedAgent?.id) return;
    leaveEditorBefore(() => {
      setSelectedAgentId(id);
      setViewSelection(undefined);
      setPage('agent');
      setSearchOpen(false);
      setRouteSettingsOpen(false);
      setProjectScopeOpen(false);
      setModeDialog(null);
      setConfirmFailover(false);
      setPendingBusy(false);
      resetPageScroll();
    });
  }, [selectedAgent?.id, page, leaveEditorBefore]);

  const changePage = useCallback((next: AgentProxyNavigationKey) => {
    if (page === next) return;
    leaveEditorBefore(() => {
      setPage(next);
      setSearchOpen(false);
      resetPageScroll();
    });
  }, [page, leaveEditorBefore]);

  /** 切模式格（查看态）：编辑页开着时先过未保存确认再切；再点当前格不离开。 */
  const changeView = useCallback((next: AgentSettingsView) => {
    if (!selectedAgent || next === view) return;
    leaveEditorBefore(() => {
      setViewSelection({ agentId: selectedAgent.id, view: next });
      setSearchOpen(false);
      resetPageScroll();
    });
  }, [selectedAgent, view, leaveEditorBefore]);

  // 页签记忆持久化（localStorage 不可用时静默）。
  const currentAgentId = selectedAgent?.id;
  useEffect(() => {
    if (!currentAgentId) return;
    setSelectedAgentId(currentAgentId);
    try { localStorage.setItem(ACTIVE_AGENT_MEMORY_KEY, currentAgentId); } catch { /* 无存储环境 */ }
  }, [currentAgentId]);

  // 焦点环只给键盘用户（cc-switch inputModality 等价）：按导航键给两个根挂
  // data-input-modality="keyboard"，指针按下移除。
  useEffect(() => {
    const roots = () => Array.from(document.querySelectorAll<HTMLElement>(`.${styles.agentProxyPage}, .${styles.toastHost}`));
    const navigationKeys = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (!navigationKeys.has(event.key)) return;
      for (const root of roots()) root.dataset.inputModality = 'keyboard';
    };
    const onPointerDown = () => { for (const root of roots()) delete root.dataset.inputModality; };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('pointerdown', onPointerDown, true);
      for (const root of roots()) delete root.dataset.inputModality;
    };
  }, []);

  // 禁系统右键菜单（插件作用域）：目标在可编辑/可选白名单内、或页面有选中文本时放行。
  useEffect(() => {
    const root = document.querySelector<HTMLElement>(`.${styles.agentProxyPage}`);
    if (!root) return;
    const editableSelector = `input, textarea, select, pre, code, .selectable, .${styles.childPage}, .${styles.agentLogin}`;
    const onContextMenu = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest(editableSelector)) return;
      if (window.getSelection()?.toString()) return;
      event.preventDefault();
    };
    root.addEventListener('contextmenu', onContextMenu);
    return () => root.removeEventListener('contextmenu', onContextMenu);
  }, []);

  // 编辑面板的页面级编排接线：供应商分区注册自己的新建表单入口与「请求关闭编辑页」
  // 入口（后者内部带未保存确认）；未注册时页头按钮回落为滚动。
  const createOpenerRef = useRef<(() => void) | undefined>(undefined);
  const registerCreateOpener = useCallback((open: (() => void) | undefined) => {
    createOpenerRef.current = open;
  }, []);
  const registerEditorCloser = useCallback((close: (() => void) | undefined, isSaving?: () => boolean) => {
    editorCloserRef.current = close;
    editorSavingRef.current = isSaving;
  }, []);
  const handleCreate = useCallback(() => {
    const opener = createOpenerRef.current;
    if (opener) opener();
    else scrollTo('agent-proxy-providers');
  }, []);

  // 当前 Agent 已保存档案的认证方式（native-oauth / host-login 显示零注入提示）。
  const profileAuthentications = useMemo<AuthenticationMethod[]>(() => {
    const profiles = agentsOverview?.profiles ?? [];
    return [...new Set(profiles.filter(item => item.profile.providerId === activeAgent).map(item => item.profile.authentication))];
  }, [agentsOverview, activeAgent]);

  const workspaceBindings = effectiveOverview?.workspaceBindings ?? [];
  const unreadableEntries = effectiveOverview?.unreadable ?? [];

  /** 该 Agent 是否处于路由（全局默认 route，或任一工作区覆盖为 route）——
   * 页签模式药丸与「需要处理」红点的共同判据。 */
  const routeBound = useCallback((id: AgentId) =>
    effectiveOverview?.agents[id]?.globalBinding.mode === 'route'
    || workspaceBindings.some(item => item.agent === id && item.mode === 'route'),
  [effectiveOverview, workspaceBindings]);

  const agentNavItems: AgentNavItem[] = registeredAgents.map(({ id, label, detection }) => {
    const unavailable = detection.status === 'unavailable';
    const bound = isAgentId(id) && routeBound(id);
    const alert = !unavailable && bound && effectiveStatus !== undefined && !effectiveStatus.running;
    return {
      id,
      label,
      brand: APPLICATION_BRANDS[id] ?? id,
      selected: page === 'agent' && currentAgentId === id,
      unavailable,
      routeBound: bound,
      alert,
      title: alert ? `${label} · 需要处理`
        : unavailable ? `${label}：程序暂不可用`
          : bound ? `${label}：已配置 API Key 路由`
            : undefined,
    };
  });

  const slotContext: ProvidersSlotContext = {
    runtime,
    agent: activeAgent,
    credentials: (agentsOverview?.credentials ?? []).filter(credential => credential.providerId === activeAgent && credential.status === 'ready'),
    providers,
    globalBinding,
    health: agentOverview?.health ?? [],
    settings: config,
    refresh: reload,
    loading: effectiveOverview === undefined || effectiveStatus === undefined,
    view: 'route',
    switchMode,
    searchOpen,
    onSearchOpenChange: setSearchOpen,
    searchSlot,
    contentArea,
    registerCreateOpener,
    registerEditorCloser,
  };

  // —— 通知槽内容（页头→模式行→通知槽→正文）。scope='global' 的三条与当前 Agent 无关，
  // 全局页也照常显示；其余两条说的是当前 Agent，只在 Agent 页出现。 ——
  const notices: PageNotice[] = [];
  // 路由服务未运行（cc：status 已返回且未运行才提示）。
  if (activeMode !== 'direct' && effectiveStatus !== undefined && !effectiveStatus.running) {
    notices.push({
      key: 'broken',
      scope: 'agent',
      node: (
        <Notice
          tone="warning"
          title={`${AGENT_LABELS[activeAgent]} 处于${PROXY_UI_TEXT.modeNames[activeMode]}模式，但路由服务没有运行，请求会失败。`}
          actions={
            <>
              <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral, styles.buttonCompact)} onClick={() => void controlProxy('start')}>
                启动服务
              </button>
              <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral, styles.buttonCompact)} onClick={() => setModeDialog({ kind: 'exit' })}>
                回到直连
              </button>
            </>
          }
        />
      ),
    });
  }
  // 上一次启动失败：重试（重新拉起服务）+ 关闭（按 lastError 文本记忆，新失败重新显示）。
  // 标题取 cc mode.notice.attachFailed 前半句——aork 启动失败不自动回直连（绑定保持 route，
  // serviceDown 条同时显示），所以不带「已回到直连」半句。
  if (effectiveStatus?.lastError && dismissedError !== effectiveStatus.lastError) {
    const lastError = effectiveStatus.lastError;
    notices.push({
      key: 'proxyError',
      scope: 'global',
      node: (
        <Notice
          tone="warning"
          title="上次的路由模式没能接上。"
          dismissLabel="关闭"
          onDismiss={() => setDismissedError(lastError)}
          actions={
            <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral, styles.buttonCompact)} onClick={() => void controlProxy('start')}>
              重试
            </button>
          }
        >
          {lastError}
        </Notice>
      ),
    });
  }
  const savedRouteTarget = routeBoundTarget ? providerById.get(routeBoundTarget) : undefined;
  const canUseFailover = failoverOn && providers.some(provider => provider.inFailoverQueue && providerBaseUrl(activeAgent, provider));
  if (activeMode === 'route' && savedRouteTarget && isOfficialDirectOnly(activeAgent, savedRouteTarget) && !canUseFailover) {
    notices.push({
      key: 'officialDirectOnly',
      scope: 'agent',
      node: <Notice tone="warning" title="当前路由目标仅支持官方直连">继续使用本地路由时，请选择有请求地址的供应商。</Notice>,
    });
  }
  // 查看态与生效态分离的激活条（cc 文案；按钮按模式上实心色，进行中禁用加旋转图标）。
  if (view === 'route' && activeMode !== 'route') {
    notices.push({
      key: 'activate',
      scope: 'agent',
      node: (
        <Notice
          tone="neutral"
          title={`你在查看「路由」，${AGENT_LABELS[activeAgent]} 目前是${PROXY_UI_TEXT.modeNames[activeMode]}。`}
          actions={
            <button
              type="button"
              className={joinClasses(styles.buttonPrimary, styles.buttonRoute)}
              disabled={pendingBusy}
              onClick={() => setModeDialog({ kind: 'enter-route' })}
            >
              {pendingBusy && <Spinner size={14} label="处理中" />}
              开始路由
            </button>
          }
        />
      ),
    });
  }
  // 读不出来的供应商条目（overview.unreadable）：逐条列错误，只给删除。
  if (unreadableEntries.length > 0) {
    notices.push({
      key: 'unreadable',
      scope: 'global',
      node: (
        <Notice tone="warning" title={`有 ${unreadableEntries.length} 条供应商记录无法读取`}>
          <div className={styles.unreadableList}>
            {unreadableEntries.map(entry => (
              <div key={`${entry.agent}:${entry.id}`} className={styles.unreadableRow}>
                <span className={styles.unreadableText}>
                  {AGENT_LABELS[entry.agent]} · {entry.id}：{entry.error}
                </span>
                <button type="button" className={styles.linkButton} onClick={() => setUnreadableDelete(entry)}>
                  删除
                </button>
              </div>
            ))}
          </div>
        </Notice>
      ),
    });
  }
  // 页面级出错态：overview/status 任一拿不到且无旧值时给 warning 通知 + 重试（有旧值时保留旧数据）。
  if (channelError && (effectiveStatus === undefined || effectiveOverview === undefined)) {
    notices.push({
      key: 'channelError',
      scope: 'global',
      node: (
        <Notice
          tone="warning"
          title="Agent 代理数据读取失败"
          actions={
            <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral, styles.buttonCompact)} onClick={() => void reload()}>
              重试
            </button>
          }
        >
          {channelError}
        </Notice>
      ),
    });
  }

  /** 通知槽（role=status）：Agent 页出全部，全局页只出与 Agent 无关的那几条。 */
  const noticeSlot = (scoped: readonly PageNotice[]) => scoped.length > 0 ? (
    <div role="status" className={styles.noticeSlot}>
      {scoped.map(notice => <Fragment key={notice.key}>{notice.node}</Fragment>)}
    </div>
  ) : null;
  const globalPageNotices = notices.filter(notice => notice.scope === 'global');

  return (
    <div ref={rootRef} className={styles.agentProxyPage} data-settings-layout="wide" aria-label="Agent 设置">
      <div className={joinClasses(styles.appShell, sideNavCollapsed && styles.appShellCollapsed)}>
        {/* ① 左栏：Agent 分组 + 全局入口；行组 sticky，收起成图标轨 */}
        <AgentSidebar
          page={page}
          agents={agentNavItems}
          hasApplications={hasApplications}
          collapsed={sideNavCollapsed}
          onToggle={toggleSideNav}
          onSelectAgent={changeAgent}
          onSelectPage={changePage}
        />

        <div ref={setContentArea} className={styles.appMain}>
          {page === 'agent' && selectedAgent ? (
            <>
              {/* ② 页头：52 高、底 1px 边框、左 24 右 16（cc AppPageHeader 形态）。 */}
              <header className={styles.pageHeader}>
                <div className={styles.pageHeaderTitle}>
                  <span className={styles.pageHeaderGlyph} aria-hidden="true">
                    <BrandIcon name={APPLICATION_BRANDS[selectedAgent.id] ?? selectedAgent.id} fallbackName={selectedAgent.label} size={20} />
                  </span>
                  <h2 className={styles.pageHeaderHeading}>{selectedAgent.label}</h2>
                  {showSuppliers && proxyAgent && globalBinding && <EffectiveBadge
                    agent={proxyAgent}
                    binding={globalBinding}
                    providers={providerById}
                    failoverOn={failoverOn}
                    statusRunning={serviceRunning}
                  />}
                </div>
                {showSuppliers && <div className={styles.pageHeaderActions}>
                  {proxyAgent && <ProjectScopeMenu
                    runtime={runtime}
                    agent={activeAgent}
                    bindings={workspaceBindings}
                    providers={providerById}
                    onManage={() => { setProjectFocusWorkspace(''); setProjectScopeOpen(true); }}
                    onPick={workspaceId => { setProjectFocusWorkspace(workspaceId); setProjectScopeOpen(true); }}
                  />}
                  <HoverTip content={`搜索供应商（${IS_MAC ? '⌘F' : 'Ctrl+F'}）`}>
                    <button
                      type="button"
                      className={styles.headerIconButton}
                      aria-label="搜索供应商"
                      aria-pressed={searchOpen}
                      onClick={() => setSearchOpen(open => !open)}
                    >
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <circle cx="11" cy="11" r="7" />
                        <path d="m20 20-3.5-3.5" />
                      </svg>
                    </button>
                  </HoverTip>
                  <button type="button" className={styles.buttonPrimary} onClick={handleCreate}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                      <path d="M12 5v14M5 12h14" />
                    </svg>
                    添加供应商
                  </button>
                </div>}
              </header>

              {/* ②b 模式行：随页头固定；[页签][?][右端一组：搜索槽 / 故障转移 / 路由设置齿轮] */}
              {hasConnectionViews && <div className={styles.modeRow}>
                {view !== 'gateway' && <ModeTabs agent={proxyAgent ?? 'codebuddy'} active={activeConnectionView} view={view} onView={changeView} />}
                {isCodeBuddy && (
                  <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral, styles.buttonCompact)} onClick={() => changeView(showGateway ? 'direct' : 'gateway')}>
                    {showGateway ? '返回官方直连' : '管理网关'}
                  </button>
                )}
                {proxyAgent && showSuppliers && <HelpTip title="连接模式的区别">
                  <span className={styles.helpCardLine}>供应商直连：Agent 直接连接所选供应商。</span>
                  <span className={styles.helpCardLine}>路由：请求经本机 aork 转发，可热切换供应商，并支持故障转移、格式转换等高级功能。</span>
                  <span className={styles.helpCardLine}>聚合：多家供应商的模型同列在客户端内切换。暂未提供，聚合引擎落地后开放。</span>
                </HelpTip>}
                <div className={styles.modeRowTrailing}>
                <div ref={setSearchSlot} className={styles.searchSlotHost} />
                {proxyAgent && view === 'route' && activeMode === 'route' && (
                  <HoverTip content="故障转移">
                    <label className={styles.failoverToggle}>
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M16 3h5v5" />
                        <path d="M8 3H5a2 2 0 0 0-2 2v3M21 8l-6 6M3 16l6-6M16 21h5v-5M14 14l7 7M3 3l7 7" />
                      </svg>
                      <Switch checked={failoverOn} onCheckedChange={handleFailoverChange} disabled={failoverPendingAgent === activeAgent} ariaLabel="故障转移" />
                    </label>
                  </HoverTip>
                )}
                {proxyAgent && view === 'route' && activeMode === 'route' && (
                  <HoverTip content="路由设置">
                    <button type="button" className={joinClasses(styles.headerIconButton, styles.headerIconButtonLg)} aria-label="路由设置" onClick={() => setRouteSettingsOpen(true)}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="12" cy="12" r="3" />
                      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
                    </svg>
                  </button>
                </HoverTip>
              )}
                </div>
              </div>}

              {showSuppliers && noticeSlot(proxyAgent ? notices : globalPageNotices)}
              {showSuppliers && proxyAgent && !isOfficialDirect && (
                <button
                  type="button"
                  className={joinClasses(styles.buttonPrimary, styles.buttonNeutral, styles.buttonCompact, styles.officialConnection)}
                  disabled={pendingBusy}
                  onClick={() => void exitToDirect('').catch(error => toast.error(`切换失败：${extractErrorMessage(error)}`))}
                >
                  切换为官方直连
                </button>
              )}
              {showLogin && <div className={styles.agentLogin} key={selectedAgent.id}>
                {runtime.renderExtension(AGENT_SETTINGS_SECTIONS, PROFILES_SECTION, {
                  providerId: selectedAgent.id,
                  overviewState: { ...agentsReading, reload: reloadAgentsOverview },
                  ...(hasApplications ? { openApplications: () => changePage('apps') } : {}),
                  officialOnly: hasConnectionViews,
                })}
              </div>}
              {showGateway && agentsOverview && <div id="agent-proxy-providers">
                <CodeBuddySuppliers
                  runtime={runtime}
                  overview={agentsOverview}
                  reload={reloadAgentsOverview}
                  contentArea={contentArea}
                  searchOpen={searchOpen}
                  onSearchOpenChange={setSearchOpen}
                  searchSlot={searchSlot}
                  registerCreateOpener={registerCreateOpener}
                  registerEditorCloser={registerEditorCloser}
                />
              </div>}

              {/* ②d 供应商列表区（ui-providers 插槽或占位） */}
              {showSuppliers && proxyAgent && <div id="agent-proxy-providers">
                {providersSection
                  ? providersSection(slotContext)
                  : (
                    <section className={styles.sectionCard} aria-label="供应商管理分区占位">
                      <h3 className={styles.sectionTitle}>供应商列表</h3>
                      <p className={styles.muted}>
                        供应商管理分区由「ui-providers」模块提供（ProviderList / ProviderCard：卡片操作、
                        直连/路由模式视图、预设两步选择器、JSON/TOML 同步编辑、多端点测速、故障转移入队与排序）。
                        总装阶段把它接入 AgentProxySettings 的 providersSection 插槽即可在此渲染。
                      </p>
                    </section>
                  )}
              </div>}
            </>
          ) : page === 'agent' ? (
            <div className={joinClasses(styles.settingsColumn, styles.childPage)}>
              {agentsReading.error ? (
                <Notice tone="warning" title="Agent 列表读取失败" actions={
                  <button type="button" className={styles.buttonPrimary} onClick={() => {
                    void reloadAgentsOverview().catch(error => setAgentsReading(previous => ({ ...previous, error: extractErrorMessage(error) })));
                  }}>重试</button>
                }>{agentsReading.error}</Notice>
              ) : <p role="status" className={styles.muted}>{agentsOverview ? '当前没有已注册的 Agent。' : '正在读取 Agent 列表…'}</p>}
            </div>
          ) : page === 'apps' ? (
            <div className={joinClasses(styles.settingsColumn, styles.childPage)}>
              {runtime.renderExtension(AGENT_SETTINGS_SECTIONS, APPS_SECTION, {
                renderApplicationIcon: (id: string, label: string) => <BrandIcon name={APPLICATION_BRANDS[id] ?? id} fallbackName={label} size={16} />,
              })}
            </div>
          ) : (
            <>
              {/* ③ 全局页：页头（图标 + 页面标题 +「?」）→ 与 Agent 无关的通知 → 该页正文 */}
              <GlobalPageHeader page={page} />
              {noticeSlot(globalPageNotices)}
              {page === 'routing' && (
                <div className={styles.settingsColumn}>
                  {/* 本地路由：服务（路由服务 / 监听地址与端口 / 连接地址 / 记录请求用量）→
                      正在使用路由的应用（settings-routing-section-layout 的分节顺序） */}
                  <RoutingSection
                    runtime={runtime}
                    status={effectiveStatus}
                    overview={effectiveOverview}
                    onGoToAgent={changeAgent}
                    onReload={() => reload()}
                    onSaveSettings={updateSettings}
                  />

                  {/* 自动故障转移节（节标题在卡外 +「?」说明卡；面板顶部带 Agent 分段控件） */}
                  <section aria-labelledby="agent-proxy-failover-title" style={{ display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 28 }}>
                      <h2 id="agent-proxy-failover-title" style={{ margin: 0, fontSize: 'var(--aork-fs-section)', lineHeight: 'var(--aork-lh-section)', fontWeight: 600, color: 'var(--aork-text)' }}>自动故障转移</h2>
                      <HelpTip title="自动故障转移">这里调各应用的超时、重试和熔断。队列在各 Agent 页的「路由」页签里管理。</HelpTip>
                    </div>
                    <FailoverConfigPanel
                      config={config}
                      agent={activeAgent}
                      loadError={channelError && (effectiveStatus === undefined || effectiveOverview === undefined) ? channelError : ''}
                      onSave={updateSettings}
                    />
                  </section>
                </div>
              )}
              {page === 'proxy' && (
                <div className={styles.settingsColumn}>
                  <GlobalProxySettings runtime={runtime} config={config} onSave={upstreamProxyUrl => updateSettings({ upstreamProxyUrl })} />
                </div>
              )}
              {page === 'logs' && (
                /* 请求日志面板（request-log-panel-placement：独立边框面板）；页头已有同名标题 */
                <RequestLogs
                  runtime={runtime}
                  loggingEnabled={config?.loggingEnabled}
                  onOpenRoutingSettings={() => changePage('routing')}
                  tabLabel={false}
                />
              )}
            </>
          )}
        </div>
      </div>

      {/* ④ 项目覆盖二级页（页头「项目」入口打开；承载原页顶 WorkspaceBindings 卡） */}
      <FullScreenPanel
        open={projectScopeOpen}
        title={`项目生效范围 · ${AGENT_LABELS[activeAgent]}`}
        onClose={() => setProjectScopeOpen(false)}
      >
        <WorkspaceBindings
          runtime={runtime}
          agent={activeAgent}
          bindings={workspaceBindings}
          providers={providers}
          globalBinding={globalBinding}
          status={effectiveStatus ? { running: effectiveStatus.running, listenPort: effectiveStatus.listenPort } : undefined}
          profileAuthentications={profileAuthentications}
          focusWorkspaceId={projectFocusWorkspace}
          onChanged={() => reload()}
        />
      </FullScreenPanel>

      {/* ⑤ 路由设置抽屉（420 宽右滑）：页头=返回箭头/标题+灰字应用名；底部「更多路由设置」切到本地路由页 */}
      <Sheet
        open={routeSettingsOpen}
        onClose={() => setRouteSettingsOpen(false)}
        title="路由设置"
        width={420}
        dismissOnOutsideClick
        footer={
          <button
            type="button"
            className={joinClasses(styles.buttonPrimary, styles.buttonQuiet, styles.buttonCompact, styles.moreRouteLink)}
            onClick={() => {
              setRouteSettingsOpen(false);
              changePage('routing');
            }}
          >
            更多路由设置
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m9 18 6-6-6-6" />
            </svg>
          </button>
        }
      >
        <div className={styles.sheetSubtitle}>{AGENT_LABELS[activeAgent]}</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <FailoverConfigPanel config={config} agent={activeAgent} onSave={updateSettings} />
        </div>
      </Sheet>

      {/* 模式切换确认框（enter-route / exit / needs-route）；预选上次路由目标 → 直连那家（两枚指针） */}
      <ModeConfirmDialog
        agent={activeAgent}
        agentLabel={AGENT_LABELS[activeAgent]}
        state={modeDialog}
        active={activeMode}
        providers={[...providers]}
        directId={directId}
        eligibleIds={providers.filter(provider => !blockedFromRouting(activeAgent, provider)).map(provider => provider.id)}
        defaultPick={routeId ?? directId}
        onClose={() => setModeDialog(null)}
        onEnter={enterRoute}
        onExit={exitToDirect}
        onSwitchDirect={providerId => {
          const provider = providerById.get(providerId);
          if (provider) void actions.switchProvider(provider, { acknowledgedRouting: true }).catch(() => undefined);
        }}
      />

      {/* 故障转移首次开启确认（cc confirm.failover 文案；确认一次后本地记住） */}
      <ConfirmDialog
        open={confirmFailover}
        variant="info"
        title="启用故障转移功能"
        message={
          <>
            故障转移是一项高级功能，启用前请确保您已了解其工作原理。
            <br />
            <br />
            建议先在故障转移队列中配置好供应商优先级。
          </>
        }
        confirmText="我已了解，继续启用"
        onConfirm={() => {
          setConfirmFailover(false);
          try { localStorage.setItem(FAILOVER_CONFIRM_KEY, '1'); } catch { /* 无存储环境 */ }
          void setAgentFailover(true).catch(() => undefined);
        }}
        onCancel={() => setConfirmFailover(false)}
      />

      {/* 读不出条目的删除确认（cc UnreadableEntriesNotice 同语义：只删记录） */}
      <ConfirmDialog
        open={unreadableDelete !== undefined}
        variant="danger"
        title="删除无法读取的条目"
        message={`删除「${unreadableDelete?.id ?? ''}」？只删除 aork 里的这条记录，不改动各应用自己的配置文件。`}
        confirmText="删除"
        onConfirm={() => {
          const entry = unreadableDelete;
          setUnreadableDelete(undefined);
          if (entry) void actions.deleteProvider(entry.id).catch(() => undefined);
        }}
        onCancel={() => setUnreadableDelete(undefined)}
      />

      {/* 深链接导入确认框：aork://provider/… → URL fragment 的 provider 键（自身监听） */}
      <DeepLinkImportDialog runtime={runtime} onImported={() => void reload()} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// 页头零件：生效徽标、全局页页头与项目作用域入口
// ---------------------------------------------------------------------------

/** 页头生效徽标（cc statusSlot 语义）：模式圆点+模式名+目标；悬停/聚焦出完整句。
 * 圆点上色条件（cc-switch SwitchModePanel.tsx:577-590）：直连有直连那家才亮直连色；
 * 路由需服务运行且有路由目标才亮路由色；否则三级文字色灰点。 */
function EffectiveBadge({ agent, binding, providers, failoverOn, statusRunning }: {
  agent: AgentId;
  binding: GlobalBinding;
  providers: ReadonlyMap<string, Provider>;
  failoverOn: boolean;
  statusRunning: boolean;
}): ReactNode {
  const active: 'direct' | 'route' = binding.mode === 'route' ? 'route' : 'direct';
  // 两枚指针并存：路由时直连那家仍可读、直连时路由目标仍可读（徽标只显示生效那枚）。
  const directId = binding.directProviderId ?? (active === 'direct' ? binding.providerId ?? null : null);
  const routeId = binding.routeProviderId ?? (active === 'route' ? binding.providerId ?? null : null);
  const routeTarget = failoverOn ? '按队列' : (routeId && providers.get(routeId)?.name) ?? '（未选择）';
  const directProvider = directId ? providers.get(directId) : undefined;
  const directTarget = directProvider && !usesAgentDefaultConnection(agent, directProvider)
    ? directProvider.name : directId && !directProvider ? '供应商不可用' : '官方直连';
  const value = active === 'direct'
    ? directTarget
    : `本地路由 · ${routeTarget}`;
  const description = `API Key 会话默认连接为${value}`;
  const colored = active === 'direct'
    ? Boolean(directId && providers.has(directId))
    : statusRunning && Boolean(routeId && providers.has(routeId));
  const dotClass = !colored ? styles.dotMuted : active === 'route' ? styles.dotRoute : styles.dotDirect;
  return (
    <HoverTip content={`${description}。工作区设置可覆盖。`}>
      <span tabIndex={0} aria-label={description} className={styles.headerBadge}>
        <span aria-hidden="true" className={joinClasses(styles.modeDot, dotClass)} />
        <span className={styles.headerBadgeLabel}>API Key 默认</span>
        <span aria-hidden="true" className={styles.headerBadgeSep}>·</span>
        <span className={styles.headerBadgeValue}>{value}</span>
      </span>
    </HoverTip>
  );
}

/** 全局页页头（cc AppPageHeader variant=page）：20px 图标 + 18px 页面标题 +「?」说明卡；
 * 与 Agent 页共用 pageHeader（52 高、随滚动固定、底边框）。 */
function GlobalPageHeader({ page }: { page: GlobalPageKey }): ReactNode {
  const meta = GLOBAL_PAGE_META[page];
  return (
    <header className={styles.pageHeader}>
      <div className={styles.pageHeaderTitle}>
        <span className={styles.pageHeaderGlyph} aria-hidden="true">
          <meta.Glyph size={20} />
        </span>
        <h2 className={styles.pageHeaderPageHeading}>{meta.label}</h2>
        <HelpTip title={meta.label}>{meta.help}</HelpTip>
      </div>
    </header>
  );
}

/** 项目作用域工作区行的灰字状态（继承全局 / 指定供应商·名 / 本地路由）。 */
function workspaceStateLabel(
  agent: AgentId,
  bindings: ProxyOverview['workspaceBindings'],
  workspaceId: string,
  providers: ReadonlyMap<string, Provider>,
): string {
  const binding = bindings.find(item => item.agent === agent && item.workspaceId === workspaceId);
  if (!binding || binding.mode === 'inherit') return '继承全局';
  if (binding.mode === 'route') return '本地路由';
  if (!binding.providerId) return '官方直连';
  const provider = providers.get(binding.providerId);
  if (!provider) return '供应商不可用';
  return usesAgentDefaultConnection(agent, provider) ? '官方直连' : `指定供应商 · ${provider.name}`;
}

/** 页头「项目」入口（cc ProfileSwitcher 形态裁剪）：32 高按钮显示覆盖数，点开工作区列表，
 * 底部「管理项目覆盖…」打开二级页（WorkspaceBindings 表单）。 */
function ProjectScopeMenu({ runtime, agent, bindings, providers, onManage, onPick }: {
  runtime: UiRuntime;
  agent: AgentId;
  bindings: ProxyOverview['workspaceBindings'];
  providers: ReadonlyMap<string, Provider>;
  onManage(): void;
  onPick(workspaceId: string): void;
}): ReactNode {
  const workspaces = usePolled<WorkspaceOverview>(runtime, 'workspace.overview', 5000);
  const list: readonly Workspace[] = workspaces.value?.workspaces.filter(item => !item.managedBy) ?? [];
  const overriddenCount = bindings.filter(item => item.agent === agent && item.mode !== 'inherit').length;
  return (
    <DropdownMenu
      ariaLabel="项目生效范围"
      align="start"
      label={
        <span className={styles.projectScopeButton}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
          </svg>
          项目覆盖 · {overriddenCount}
        </span>
      }
    >
      {({ close }) => (
        <>
          {list.length === 0 && <div className={styles.projectScopeEmpty}>暂无已注册工作区。</div>}
          {list.map(workspace => (
            <button
              key={workspace.id}
              type="button"
              role="menuitem"
              className={styles.projectScopeRow}
              onClick={() => {
                close();
                onPick(workspace.id);
              }}
            >
              <span className={styles.projectScopeRowName}>{workspace.name}</span>
              <span className={styles.projectScopeRowState}>{workspaceStateLabel(agent, bindings, workspace.id, providers)}</span>
            </button>
          ))}
          <div className={styles.projectScopeFooter}>
            <button
              type="button"
              role="menuitem"
              className={styles.projectScopeManage}
              onClick={() => {
                close();
                onManage();
              }}
            >
              管理项目覆盖…
            </button>
          </div>
        </>
      )}
    </DropdownMenu>
  );
}
