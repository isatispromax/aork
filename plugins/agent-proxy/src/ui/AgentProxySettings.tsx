/**
 * agent-proxy 设置页总成（manifest ui.extensions `agent-proxy:agent-proxy`，直达地址
 * #settings=agent-proxy:agent-proxy；内容由 workbench runtime.renderExtension 渲染，
 * 本组件仅接收 ViewProps）。
 *
 * 结构（cc-switch 设置 → 本地路由 v7 的分区序 + aork 项目层扩展）：
 * ① 页头 + Agent 分段 Tab（contracts.AGENT_LABELS；未注册/不可用类型显不可用态，
 *    数据源 runtime.subscribe('agents.overview')）
 * ② 模式分段 Tab（直连/路由；聚合二期禁用标注），喂给供应商插槽的上下文
 * ③ 页顶「项目生效范围」卡（WorkspaceBindings）
 * ④ 供应商分区：ui-providers 模块的 ProviderList/ProviderCard 经 `providersSection`
 *    插槽接入（渲染函数插槽，本组件把 runtime/agent/mode/供应商池/健康/配置/refresh
 *    交给它）；未接入时渲染占位说明，绝不静态 import 兄弟模块内部文件
 * ⑤ 本地路由段（RoutingSection）⑥ 故障转移九参数段（FailoverConfigPanel）
 * ⑦ 上游出站代理段（GlobalProxySettings）⑧ 请求日志段（RequestLogs）
 *
 * 刷新双通道（模块规格）：
 * - 保底 runtime.subscribe('agentProxy.status', { intervalMs: 2000 })
 * - 增强 runtime.observeSnapshot(AGENT_PROXY.snapshot('agentProxy.overviewIndex'), {},
 *   { eventTypes: [providersChanged, proxyStateChanged, providerSwitched] })
 * 两条通道 + 首查 agentProxy.overview/agentProxy.status 取并集：快照通道最新值优先，
 * 其余通道兜底。写路径统一 runtime.command（payload 同体复用 commandId，
 * agent-profiles/src/client.tsx:26 语义）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { UiRuntime, ViewProps } from '@aork/sdk/client';
import { overviewSchema } from '@aork/contracts/agent';
import type { AgentsOverview, AuthenticationMethod } from '@aork/contracts/agent';
import { AGENT_IDS, AGENT_LABELS, AGENT_PROXY, proxySettingRangeError } from '../contracts.js';
import type { AgentId, GlobalBinding, ProviderHealthRecord, ProxyEngineSettings } from '../contracts.js';
import type { Provider } from '../shared/types.js';
import { commandIdWithRetry, clearCommandRetry, normalizeOverview, normalizeStatus, proxyStyles, usePolled } from './RoutingSection.js';
import type { AgentProxyOverviewIndex, ProxyOverview, ProxyStatusView } from './RoutingSection.js';
import { RoutingSection, describeGlobalBinding } from './RoutingSection.js';
import { FailoverConfigPanel } from './FailoverConfigPanel.js';
import { GlobalProxySettings } from './GlobalProxySettings.js';
import { RequestLogs } from './RequestLogs.js';
import { WorkspaceBindings } from './WorkspaceBindings.js';
import styles from './proxy.module.css';

// ---------------------------------------------------------------------------
// 供应商分区插槽 seam（总装时把 ui-providers 的 ProviderList/ProviderCard 接到 providersSection）
// ---------------------------------------------------------------------------

/** 交给供应商分区的上下文：ui-providers 组件需要的运行时与当前页签状态都在这里。 */
export interface ProvidersSlotContext {
  runtime: UiRuntime;
  agent: AgentId;
  /** 当前模式页签（直连=provider / 路由=route）。 */
  mode: 'provider' | 'route';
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
}

/** 渲染函数插槽：总装接线示例（client.tsx）——
 * `context.registerExtension('agent-proxy', props => <AgentProxySettings {...props}
 *   providersSection={context => <ProviderList runtime={context.runtime} agent={context.agent} … />} />)` */
export type ProvidersSectionSlot = (context: ProvidersSlotContext) => ReactNode;

export interface AgentProxySettingsProps extends ViewProps {
  /** 供应商管理分区（ui-providers 模块导出）；缺省渲染占位说明。 */
  providersSection?: ProvidersSectionSlot;
}

type ModeTab = 'provider' | 'route';
type AgentAvailability = 'ready' | 'unavailable' | 'missing' | 'unknown';

const MODE_TABS: { value: ModeTab; label: string }[] = [
  { value: 'provider', label: '直连' },
  { value: 'route', label: '路由' },
];

export function AgentProxySettings({ runtime, providersSection }: AgentProxySettingsProps) {
  const [activeAgent, setActiveAgent] = useState<AgentId>('claude');
  const [mode, setMode] = useState<ModeTab>('provider');
  const [initialOverview, setInitialOverview] = useState<ProxyOverview>();
  const [initialStatus, setInitialStatus] = useState<ProxyStatusView>();
  // 快照通道两侧分开保存：任一侧缺失时不得用空值遮蔽轮询/首查通道的同侧数据。
  const [snapshotStatus, setSnapshotStatus] = useState<ProxyStatusView>();
  const [snapshotOverview, setSnapshotOverview] = useState<ProxyOverview>();
  const [channelError, setChannelError] = useState('');
  const didAutoSelect = useRef(false);

  // —— 保底通道：status 2s 轮询（client.ts:37-38 语义）。 ——
  const statusPolled = usePolled<unknown>(runtime, AGENT_PROXY.queries.status, 2000);
  const polledStatus = useMemo(() => normalizeStatus(statusPolled.value), [statusPolled.value]);

  // —— agents.overview：Agent 注册/检测状态（页签可用态与档案认证方式）。 ——
  const agentsPolled = usePolled<unknown>(runtime, 'agents.overview', 5000);
  const agentsOverview = useMemo<AgentsOverview | undefined>(() => {
    if (agentsPolled.value === undefined) return undefined;
    try { return overviewSchema.parse(agentsPolled.value); } catch { return undefined; }
  }, [agentsPolled.value]);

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
        setChannelError('');
      } catch (failure) {
        if (active) setChannelError(failure instanceof Error ? failure.message : 'Agent 代理查询暂不可用');
      }
    })();
    return () => { active = false; };
  }, [runtime]);

  // —— 增强通道：overviewIndex 快照 + 三个 durable 事件即时刷新（client.ts:30 语义）。 ——
  useEffect(() => {
    const stop = runtime.observeSnapshot<unknown>(AGENT_PROXY.snapshot, {}, {
      next(value) {
        const envelope = value as Partial<AgentProxyOverviewIndex> | undefined;
        const status = normalizeStatus(envelope?.status);
        const overview = normalizeOverview(envelope?.overview);
        if (status) setSnapshotStatus(status);
        if (overview) setSnapshotOverview(overview);
      },
      error(failure) { setChannelError(failure.message); },
    }, { eventTypes: [AGENT_PROXY.events.providersChanged, AGENT_PROXY.events.proxyStateChanged, AGENT_PROXY.events.providerSwitched] });
    return () => { void stop(); };
  }, [runtime]);

  const effectiveStatus = snapshotStatus ?? polledStatus ?? initialStatus;
  const effectiveOverview = snapshotOverview ?? initialOverview;
  const config = effectiveOverview?.config;
  const agentOverview = effectiveOverview?.agents[activeAgent];

  const reload = useCallback(async () => {
    try {
      const [overviewRaw, statusRaw] = await Promise.all([
        runtime.query<unknown>(AGENT_PROXY.queries.overview, { cache: 'reload' }),
        runtime.query<unknown>(AGENT_PROXY.queries.status, { cache: 'reload' }),
      ]);
      setInitialOverview(normalizeOverview(overviewRaw));
      setInitialStatus(normalizeStatus(statusRaw));
      setChannelError('');
    } catch (failure) {
      setChannelError(failure instanceof Error ? failure.message : 'Agent 代理查询暂不可用');
    }
  }, [runtime]);

  /** 保存 proxy_config 补丁：合并 → 范围校验 → updateProxyConfig（payload 复用 commandId）。 */
  const updateSettings = useCallback(async (patch: Partial<ProxyEngineSettings>) => {
    if (!config) throw new Error('代理配置尚未加载，请稍后重试');
    const merged: ProxyEngineSettings = { ...config, ...patch };
    // 清空语义：上游代理为空串/空白 → 视为未配置，不落字段。
    if (!merged.upstreamProxyUrl || !merged.upstreamProxyUrl.trim()) delete merged.upstreamProxyUrl;
    const rangeError = proxySettingRangeError(merged);
    if (rangeError) throw new Error(rangeError);
    await runtime.command(AGENT_PROXY.durableCommands.updateProxyConfig, merged, commandIdWithRetry(AGENT_PROXY.durableCommands.updateProxyConfig, merged));
    clearCommandRetry(AGENT_PROXY.durableCommands.updateProxyConfig);
    await reload();
  }, [config, runtime, reload]);

  function scrollTo(elementId: string) {
    document.getElementById(elementId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function agentAvailability(id: AgentId): AgentAvailability {
    if (!agentsOverview) return 'unknown';
    const entry = agentsOverview.providers.find(item => item.id === id);
    if (!entry) return 'missing';
    return entry.detection.status === 'available' ? 'ready' : 'unavailable';
  }

  const availability = agentAvailability(activeAgent);
  const readyAgentIds = AGENT_IDS.filter(id => agentAvailability(id) === 'ready');

  // 页签数据就绪后：当前页签未注册/不可用则自动跳到第一个可用 Agent（只做一次）。
  useEffect(() => {
    if (!agentsOverview || didAutoSelect.current) return;
    didAutoSelect.current = true;
    if (availability !== 'ready' && readyAgentIds.length > 0) setActiveAgent(readyAgentIds[0]!);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentsOverview]);

  // 当前 Agent 已保存档案的认证方式（native-oauth / host-login 显示零注入提示）。
  const profileAuthentications = useMemo<AuthenticationMethod[]>(() => {
    const profiles = agentsOverview?.profiles ?? [];
    return [...new Set(profiles.filter(item => item.profile.providerId === activeAgent).map(item => item.profile.authentication))];
  }, [agentsOverview, activeAgent]);

  const serviceDegraded = !effectiveStatus && !effectiveOverview;
  const globalBinding = agentOverview?.globalBinding;

  const slotContext: ProvidersSlotContext = {
    runtime,
    agent: activeAgent,
    mode,
    providers: agentOverview?.providers ?? [],
    globalBinding,
    health: agentOverview?.health ?? [],
    settings: config,
    refresh: reload,
  };

  return (
    <div className={styles.agentProxyPage} aria-label="Agent 代理设置">
      {/* ① 页头 */}
      <header>
        <h2 style={{ margin: 0, fontSize: 16, color: 'var(--aork-text, #0f1115)' }}>Agent 代理</h2>
        <p className={styles.muted} style={{ marginTop: 4 }}>
          为每个 Agent 管理供应商直连与本地路由（协议转换、故障转移、熔断、请求日志），并可按工作区覆盖默认绑定。
        </p>
      </header>

      {channelError && serviceDegraded && (
        <p role="alert" style={proxyStyles.bannerWarn}>
          Agent 代理数据通道暂不可用（{channelError}）。服务端总装完成前本页仅作交互预览；恢复后状态会自动出现。
        </p>
      )}

      {/* ② Agent 分段 Tab */}
      <div role="radiogroup" aria-label="Agent 类型" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {AGENT_IDS.map(id => {
          const state = agentAvailability(id);
          const disabled = state === 'missing' || state === 'unavailable';
          const badge = state === 'missing' ? '未注册' : state === 'unavailable' ? '不可用' : '';
          return (
            <button key={id} type="button" role="radio" aria-checked={activeAgent === id}
              disabled={disabled}
              title={disabled ? `${AGENT_LABELS[id]}：当前宿主未注册或检测不可用（agents.overview）` : AGENT_LABELS[id]}
              style={{
                ...(activeAgent === id ? proxyStyles.buttonSolid : proxyStyles.button),
                opacity: disabled ? 0.55 : 1, cursor: disabled ? 'not-allowed' : 'pointer',
              }}
              onClick={() => setActiveAgent(id)}>
              {AGENT_LABELS[id]}{badge ? ` · ${badge}` : ''}
            </button>
          );
        })}
        <div style={{ flex: 1 }} />
        {/* 模式分段 Tab：直连/路由（聚合为二期，禁用标注） */}
        <div role="radiogroup" aria-label="绑定模式视图" style={{ display: 'flex', gap: 8 }}>
          {MODE_TABS.map(tab => (
            <button key={tab.value} type="button" role="radio" aria-checked={mode === tab.value}
              style={mode === tab.value ? proxyStyles.buttonSolid : proxyStyles.button}
              onClick={() => setMode(tab.value)}>
              {tab.label}{globalBinding?.mode === tab.value ? ' · 生效中' : ''}
            </button>
          ))}
          <button type="button" role="radio" aria-checked={false} disabled title="聚合模式将在二期提供" style={{ ...proxyStyles.button, opacity: 0.55, cursor: 'not-allowed' }}>
            聚合 · 二期
          </button>
        </div>
      </div>
      <p className={styles.muted} style={{ margin: 0 }}>
        当前全局默认：{describeGlobalBinding(globalBinding, agentOverview?.providers ?? [])}。项目级覆盖见下方「项目生效范围」。
      </p>

      {/* ③ 项目生效范围（页顶卡） */}
      <WorkspaceBindings
        runtime={runtime}
        agent={activeAgent}
        bindings={effectiveOverview?.workspaceBindings ?? []}
        providers={agentOverview?.providers ?? []}
        globalBinding={globalBinding}
        status={effectiveStatus ? { running: effectiveStatus.running, listenPort: effectiveStatus.listenPort } : undefined}
        profileAuthentications={profileAuthentications}
        onChanged={() => reload()}
      />

      {/* ④ 供应商分区（ui-providers 插槽或占位） */}
      <div id="agent-proxy-providers">
        {providersSection
          ? providersSection(slotContext)
          : (
            <section className={styles.sectionCard} aria-label="供应商管理分区占位">
              <h3 className={styles.sectionTitle}>供应商列表（{mode === 'route' ? '路由视图' : '直连视图'}）</h3>
              <p className={styles.muted}>
                供应商管理分区由「ui-providers」模块提供（ProviderList / ProviderCard：应用切换、卡片操作、
                预设两步选择器、JSON/TOML 同步编辑、多端点测速、故障转移入队与排序）。总装阶段把它接入
                AgentProxySettings 的 providersSection 插槽即可在此渲染。
              </p>
              <p className={styles.muted} style={{ marginTop: 6 }}>
                当前上下文：{AGENT_LABELS[activeAgent]} · {mode === 'route' ? '路由' : '直连'} · 供应商 {slotContext.providers.length} 个 · 全局默认 {describeGlobalBinding(globalBinding, slotContext.providers)}。
              </p>
            </section>
          )}
      </div>

      {/* ⑤ 本地路由段 */}
      <RoutingSection
        runtime={runtime}
        agent={activeAgent}
        status={effectiveStatus}
        overview={effectiveOverview}
        onGoToBindings={() => scrollTo('agent-proxy-workspace-bindings')}
        onGoToProviders={() => scrollTo('agent-proxy-providers')}
        onReload={() => reload()}
        onSaveSettings={updateSettings}
      />

      {/* ⑥ 故障转移九参数段 */}
      <FailoverConfigPanel config={config} onSave={updateSettings} />

      {/* ⑦ 上游出站代理段 */}
      <GlobalProxySettings runtime={runtime} config={config} onSave={upstreamProxyUrl => updateSettings({ upstreamProxyUrl })} />

      {/* ⑧ 请求日志段 */}
      <RequestLogs
        runtime={runtime}
        agent={activeAgent}
        providers={agentOverview?.providers ?? []}
        loggingEnabled={config?.loggingEnabled}
      />
    </div>
  );
}
