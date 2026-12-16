/**
 * 设置页页顶 →「项目生效范围」卡：工作区 × 当前 Agent 的绑定覆盖管理（双层绑定模型的项目层）。
 *
 * 规则（基座契约 contracts.ts）：
 * - 默认「继承全局」徽章：无 workspace_bindings 行或 mode='inherit' 时按全局默认生效，
 *   并展示解析出的全局默认描述（describeGlobalBinding，RoutingSection.tsx 共享）
 * - 可切「指定供应商 / 使用本地路由」；覆盖态显示「项目覆盖」标签 + 「恢复继承」
 *   （runtime.command('agentProxy.setWorkspaceBinding')，mode='inherit' 即删除覆盖语义）
 * - route 态展示确定性派生路由地址：bindingIdFor(workspaceId, agent)（sha256 前 12 hex）
 *   + proxyRouteUrl(port, bindingId, agent)，与启动注入的 ANTHROPIC_BASE_URL 等一致
 * - native-oauth / host-login 档案显示「该配置使用自身登录态，供应商绑定不生效」
 *   （非 api-key 零注入提示；档案认证方式由总成经 agents.overview 计算后传入）
 * 工作区下拉数据：runtime.query('workspace.overview')（@aork/contracts/workspace
 * workspaceOverviewSchema，workspace/server.ts:75），5s 轮询保底。
 */
import { useEffect, useMemo, useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { workspaceOverviewSchema } from '@aork/contracts/workspace';
import type { Workspace, WorkspaceOverview } from '@aork/contracts/workspace';
import type { AuthenticationMethod } from '@aork/contracts/agent';
import { AGENT_LABELS, AGENT_PROXY, bindingIdFor, proxyRoutePrefix, proxyRouteUrl } from '../contracts.js';
import type { AgentId, BindingMode, GlobalBinding, WorkspaceBinding } from '../contracts.js';
import { usesAgentDefaultConnection } from '../shared/providerCapabilities.js';
import type { Provider } from '../shared/types.js';
import { joinClasses } from './shared.js';
import styles from './proxy.module.css';
import { proxyStyles, usePolled, describeDirectBinding, describeGlobalBinding } from './RoutingSection.js';

const INHERIT_MODE: BindingMode = 'inherit';

export interface WorkspaceBindingsProps {
  runtime: UiRuntime;
  /** 当前 Agent 页签。 */
  agent: AgentId;
  /** 全部工作区绑定行（来自 agentProxy.overview）。 */
  bindings: readonly WorkspaceBinding[];
  /** 当前 Agent 供应商池（含全局默认指向的供应商）。 */
  providers: readonly Provider[];
  /** 当前 Agent 全局默认绑定。 */
  globalBinding: GlobalBinding | undefined;
  /** 代理状态（route 态预览实际端口用）。 */
  status: { running: boolean; listenPort: number } | undefined;
  /** 当前 Agent 已保存档案的认证方式集合（native-oauth / host-login 显示零注入提示）。 */
  profileAuthentications: readonly AuthenticationMethod[];
  /** 外部指定的选中工作区（页头「项目」入口的列表行点进来时定位到该工作区）。 */
  focusWorkspaceId?: string | undefined;
  /** 保存成功后回调（总成重查 overview）。 */
  onChanged(): Promise<void> | void;
}

export function WorkspaceBindings({ runtime, agent, bindings, providers, globalBinding, status, profileAuthentications, focusWorkspaceId, onChanged }: WorkspaceBindingsProps) {
  const workspaces = usePolled<WorkspaceOverview>(runtime, 'workspace.overview', 5000);
  const workspaceList: readonly Workspace[] = workspaces.value?.workspaces.filter(item => !item.managedBy) ?? [];

  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState('');
  const [draftMode, setDraftMode] = useState<BindingMode>(INHERIT_MODE);
  const [draftProviderId, setDraftProviderId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [routeBindingId, setRouteBindingId] = useState('');

  // 选中工作区：默认第一个；列表变化后选中项不存在则回落第一个。
  useEffect(() => {
    if (workspaceList.length === 0) return;
    if (!selectedWorkspaceId || !workspaceList.some(workspace => workspace.id === selectedWorkspaceId)) {
      setSelectedWorkspaceId(workspaceList[0]!.id);
    }
  }, [workspaceList, selectedWorkspaceId]);

  // 页头「项目」入口指定的选中工作区（二级页打开时定位）。
  useEffect(() => {
    if (focusWorkspaceId && workspaceList.some(workspace => workspace.id === focusWorkspaceId)) {
      setSelectedWorkspaceId(focusWorkspaceId);
    }
  }, [focusWorkspaceId, workspaceList]);

  const selectedWorkspace = workspaceList.find(workspace => workspace.id === selectedWorkspaceId);
  const binding = bindings.find(item => item.workspaceId === selectedWorkspaceId && item.agent === agent);
  const isOverridden = binding !== undefined && binding.mode !== 'inherit';

  // 草稿态跟随（工作区/Agent/绑定行变化时重置；以 updatedAt 作依赖避免刷新冲掉编辑中草稿）。
  useEffect(() => {
    setDraftMode(binding?.mode ?? INHERIT_MODE);
    setDraftProviderId(binding?.providerId ?? '');
  }, [selectedWorkspaceId, agent, binding?.updatedAt]);

  useEffect(() => {
    setError('');
    setNotice('');
  }, [selectedWorkspaceId, agent]);

  // route 态地址预览：确定性派生 bindingId（contracts.bindingIdFor）。
  useEffect(() => {
    let active = true;
    setRouteBindingId('');
    if (draftMode !== 'route' || !selectedWorkspaceId) return;
    void bindingIdFor(selectedWorkspaceId, agent).then(id => { if (active) setRouteBindingId(id); }).catch(() => undefined);
    return () => { active = false; };
  }, [draftMode, selectedWorkspaceId, agent]);

  const hasOwnLoginProfile = profileAuthentications.includes('native-oauth') || profileAuthentications.includes('host-login');
  const selectedProvider = useMemo(
    () => providers.find(item => item.id === draftProviderId),
    [providers, draftProviderId],
  );
  const selectedUsesOfficialDirect = !draftProviderId || (selectedProvider && usesAgentDefaultConnection(agent, selectedProvider));

  async function saveBinding(mode: BindingMode, providerId: string) {
    if (!selectedWorkspaceId || busy) return;
    const target = mode === 'provider' ? providers.find(item => item.id === providerId) : undefined;
    if (mode === 'provider' && providerId && !target) {
      setError('所选供应商不在当前 Agent 的供应商池中，请重新选择');
      return;
    }
    const payload = { workspaceId: selectedWorkspaceId, agent, mode, ...(mode === 'provider' && providerId ? { providerId } : {}) };
    setBusy(true); setError(''); setNotice('');
    try {
      await runtime.command(AGENT_PROXY.durableCommands.setWorkspaceBinding, payload, crypto.randomUUID());
      await onChanged();
      const directNotice = target && !usesAgentDefaultConnection(agent, target) ? `已指定供应商「${target.name}」` : '已设为官方直连';
      setNotice(mode === 'inherit' ? '已恢复继承全局默认' : mode === 'route' ? '已切到本地路由' : directNotice);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '项目绑定保存失败');
    } finally {
      setBusy(false);
    }
  }

  function switchWorkspace(id: string) {
    setSelectedWorkspaceId(id);
    setError(''); setNotice('');
  }

  const resolvedLabel = describeGlobalBinding(globalBinding, providers);
  const routeUrl = routeBindingId && status?.running && status.listenPort > 0
    ? proxyRouteUrl(status.listenPort, routeBindingId, agent)
    : routeBindingId ? `${proxyRoutePrefix(routeBindingId, agent)}（端口在启动注入时确定）` : '';

  const modeOptions: { value: BindingMode; label: string; hint: string }[] = [
    { value: 'inherit', label: '继承全局', hint: `按全局默认生效：${resolvedLabel}` },
    { value: 'provider', label: '直连', hint: 'API Key 会话直接连接下方选定的目标。' },
    { value: 'route', label: '使用本地路由', hint: '该项目经本机路由与故障转移链转发' },
  ];

  const overriddenWorkspaces = bindings.filter(item => item.mode !== 'inherit' && item.agent === agent);

  return (
    <section className={styles.sectionCard} id="agent-proxy-workspace-bindings" aria-labelledby="agent-proxy-workspace-title">
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <h3 id="agent-proxy-workspace-title" className={styles.sectionTitle} style={{ margin: 0 }}>项目生效范围</h3>
        <span className={styles.muted}>{AGENT_LABELS[agent]} · API Key 会话优先使用工作区连接</span>
        <div style={{ flex: 1 }} />
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--aork-fs-body)', color: 'var(--aork-text)' }}>
          工作区
          <select style={proxyStyles.select} value={selectedWorkspaceId} disabled={workspaceList.length === 0}
            onChange={event => switchWorkspace(event.target.value)} aria-label="选择工作区">
            {workspaceList.length === 0 ? <option value="">暂无工作区</option> : workspaceList.map(workspace => (
              <option key={workspace.id} value={workspace.id}>{workspace.name}</option>
            ))}
          </select>
        </label>
      </div>

      {workspaces.error && !workspaces.value && <p role="alert" style={{ ...proxyStyles.errorText, marginTop: 8 }}>{`工作区列表读取失败：${workspaces.error}`}</p>}
      {error && <p role="alert" style={{ ...proxyStyles.errorText, margin: '8px 0 0' }}>{error}</p>}
      {notice && !error && <p role="status" style={{ ...proxyStyles.okText, margin: '8px 0 0' }}>{notice}</p>}

      {hasOwnLoginProfile && (
        <p style={{ ...proxyStyles.bannerInfo, marginTop: 8 }}>
          原生登录的会话使用 Agent 自己的连接。
        </p>
      )}

      {/* 覆盖概览：当前 Agent 的所有项目覆盖 */}
      {overriddenWorkspaces.length > 0 && (
        <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }} aria-label="已覆盖的工作区">
          {overriddenWorkspaces.map(item => {
            const name = workspaceList.find(workspace => workspace.id === item.workspaceId)?.name ?? `${item.workspaceId.slice(0, 8)}…`;
            const label = item.mode === 'route' ? '本地路由' : describeDirectBinding(agent, item.providerId, providers);
            return (
              <button key={`${item.workspaceId}:${item.agent}`} type="button" style={{ ...proxyStyles.badge, cursor: 'pointer', textAlign: 'left' }}
                title={`查看 ${name} 的绑定`} onClick={() => switchWorkspace(item.workspaceId)}>
                {name} · {label}
              </button>
            );
          })}
        </div>
      )}

      {selectedWorkspace && (
        <>
          {/* 生效状态徽章行 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
            {isOverridden
              ? <span style={proxyStyles.badgeAccent}>项目覆盖</span>
              : <span style={proxyStyles.badge}>继承全局</span>}
            <span className={styles.muted}>
              {isOverridden
                ? `${selectedWorkspace.name} 覆盖了全局默认（全局：${resolvedLabel}）`
                : `${selectedWorkspace.name} 按全局默认生效：${resolvedLabel}`}
            </span>
            {isOverridden && (
              <button type="button" className={styles.linkButton} disabled={busy}
                onClick={() => void saveBinding('inherit', '')} title="删除项目覆盖，恢复按全局默认生效">
                恢复继承
              </button>
            )}
          </div>

          {/* 模式切换（查看态与生效态分离：改动需显式保存） */}
          <div role="radiogroup" aria-label={`${selectedWorkspace.name} 的绑定模式`} style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
            {modeOptions.map(option => (
              <label key={option.value} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--aork-fs-body)', color: 'var(--aork-text)', cursor: 'pointer' }}>
                <input type="radio" name="agent-proxy-binding-mode" checked={draftMode === option.value} disabled={busy}
                  onChange={() => { setDraftMode(option.value); setError(''); setNotice(''); }} />
                {option.label}
              </label>
            ))}
          </div>
          <p style={{ ...proxyStyles.hint, margin: '6px 0 0' }}>{modeOptions.find(option => option.value === draftMode)?.hint}</p>

          {/* 指定供应商：下拉（含官方直连选项） */}
          {draftMode === 'provider' && (
            <label style={{ ...proxyStyles.fieldLabel, marginTop: 8, maxWidth: 420 }}>
              直连目标
              <select style={proxyStyles.select} value={draftProviderId} disabled={busy}
                onChange={event => { setDraftProviderId(event.target.value); setError(''); }} aria-label="选择该项目的直连目标">
                <option value="">官方直连</option>
                {providers.map(provider => <option key={provider.id} value={provider.id}>
                  {usesAgentDefaultConnection(agent, provider) ? `${provider.name}（官方直连）` : provider.name}
                </option>)}
              </select>
              {selectedProvider && !selectedUsesOfficialDirect && <span style={proxyStyles.hint}>使用「{selectedProvider.name}」的连接配置和凭据。</span>}
              {selectedUsesOfficialDirect && <span style={proxyStyles.hint}>使用 Agent 默认地址和登录设置中的 API Key。</span>}
            </label>
          )}

          {/* 本地路由：地址预览（与启动注入一致） */}
          {draftMode === 'route' && (
            <div style={{ marginTop: 8 }}>
              <code style={{ fontSize: 'var(--aork-fs-caption)', fontFamily: 'var(--aork-font-code)', wordBreak: 'break-all' }}>{routeUrl || '派生路由地址中…'}</code>
              <p style={{ ...proxyStyles.hint, margin: '4px 0 0' }}>
                该地址由启动注入自动写入（ANTHROPIC_BASE_URL / OPENAI_BASE_URL / GOOGLE_GEMINI_BASE_URL），无需手动配置；bindingId 由工作区与 Agent 确定性派生（{routeBindingId || '…'}）。
              </p>
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)} disabled={busy || workspaceList.length === 0}
              onClick={() => void saveBinding(draftMode, draftProviderId)}>
              {busy ? '保存中…' : '保存项目绑定'}
            </button>
            {!isOverridden && binding === undefined && <span style={{ ...proxyStyles.hint, alignSelf: 'center' }}>当前无覆盖记录：保存后生成「项目覆盖」。</span>}
          </div>
        </>
      )}
      {!selectedWorkspace && (
        <p style={{ ...proxyStyles.hint, margin: '12px 0 0' }}>
          暂无已注册工作区：先在工作台注册一个项目目录，再回到这里为它指定代理绑定。
        </p>
      )}
    </section>
  );
}
