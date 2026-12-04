/**
 * 切换式应用的供应商页（源：/home/isatis/gh/cc-switch/src/components/providers/mode/
 * SwitchModePanel.tsx + ModeDialog.tsx 裁剪移植）：
 * - 模式分段 Tab（直连 / 路由）只负责「查看」；要生效必须点写明后果的按钮（确认框）。
 * - 查看态与生效态分离：页头状态行始终显示实际生效的连接，不跟随正在浏览的页签。
 * - 生效需带后果说明的确认对话框（ModeDialog 语义裁剪为 enter-route / exit / needs-route
 *   三种；聚合模式 aork 不做）。
 * - 故障转移总开关挂在路由 Tab 行上；开启时的后果说明照搬 ConfirmDialog。
 * - TanStack query → 页面层传入的快照 + runtime.command（useProviderActions）。
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { AgentId } from '../contracts.js';
import type { Provider } from '../shared/types.js';
import { getRoutingReason } from '../shared/providerCapabilities.js';
import {
  AgentTabs,
  ConfirmDialog,
  ModeTabs,
  Notice,
  PROXY_UI_TEXT,
  joinClasses,
} from './shared.js';
import { blockedFromRouting, queueMoveSortUpdates } from './shared.js';
import { ProviderList, type SwitchModeProps } from './ProviderList.js';
import { useProviderActions, extractErrorMessage } from './useProviderActions.js';
import styles from './proxy.module.css';

/** 直连生效的供应商 id；路由模式下后端记录的上次路由目标。 */
export interface GlobalBindingState {
  mode: 'provider' | 'route';
  directProviderId: string | null;
  routeProviderId: string | null;
}

/** 代理服务状态投影（agentProxy.status）。 */
export interface ProxyStatusState {
  running: boolean;
  listenPort?: number;
  lastError?: string;
}

export type ModeDialogState =
  | { kind: 'enter-route' }
  /** 回到直连；`useProviderId` 不为空时回到直连后改用这家。 */
  | { kind: 'exit'; useProviderId?: string }
  | { kind: 'needs-route'; providerId: string; reason: string };

export interface SwitchModePanelProps {
  agent: AgentId;
  agentLabel: string;
  runtime: UiRuntime;
  /** 本 Agent 全部供应商（含生效指针指向的）。 */
  providers: Provider[];
  binding: GlobalBindingState;
  proxyStatus: ProxyStatusState;
  /** 故障转移队列（providerId，按优先级）。 */
  failoverQueue: string[];
  failoverEnabled: boolean;
  /** 卡片脚注投影（健康 / 延迟 / 今日请求数）。 */
  runtimeOf?: (providerId: string) => { latencyMs?: number; requestsToday?: number } | undefined;
  onEdit: (provider: Provider) => void;
  onDelete: (provider: Provider) => void;
  onDuplicate: (provider: Provider) => void;
  onCreate: () => void;
  isLoading?: boolean;
  /** 未注册 Agent 类型的不可用说明；有值时整页显不可用态。 */
  unavailableReason?: string;
  /** 客户端文件改写说明（确认框后果列表用）。 */
  clientFileNote?: string;
}

const CLIENT_FILE_NOTES: Record<AgentId, string> = {
  claude: '切换会改写 Claude Code 读取的环境变量（ANTHROPIC_BASE_URL / 鉴权 Token / 模型），仅对经 aork 启动的会话生效，不修改 ~/.claude。',
  codex: '切换会改写 Codex CLI 读取的 OPENAI_BASE_URL / OPENAI_API_KEY 与 config 注入，仅对经 aork 启动的会话生效，不修改 ~/.codex。',
  gemini: '切换会改写 Gemini CLI 读取的 GOOGLE_GEMINI_BASE_URL / GEMINI_API_KEY / GEMINI_MODEL，仅对经 aork 启动的会话生效，不修改 ~/.gemini。',
};

export function SwitchModePanel(props: SwitchModePanelProps): ReactNode {
  const { agent, agentLabel, runtime, providers, binding, proxyStatus, failoverQueue, failoverEnabled, runtimeOf, onEdit, onDelete, onDuplicate, onCreate, isLoading, unavailableReason, clientFileNote } = props;
  const actions = useProviderActions(agent, runtime, { isRoutingActive: () => binding.mode === 'route' && proxyStatus.running });

  // contracts 的全局绑定 mode='provider'|'route'；UI 词汇里 provider ≡ 直连（direct）。
  const active: 'direct' | 'route' = binding.mode === 'route' ? 'route' : 'direct';
  const directId = binding.directProviderId;
  const routeId = binding.routeProviderId;

  // 离开页面再回来、或生效的模式变了，一律落在生效的那格（「查看中」不持久化）
  const [view, setView] = useState<'direct' | 'route'>(active);
  useEffect(() => {
    setView(active);
  }, [agent, active]);

  const [dialog, setDialog] = useState<ModeDialogState | null>(null);
  const [confirmFailover, setConfirmFailover] = useState(false);
  const [pendingBusy, setPendingBusy] = useState(false);

  const providerById = useMemo(() => Object.fromEntries(providers.map(provider => [provider.id, provider])), [providers]);
  const nameOf = (id: string | null) => (id && providerById[id]?.name) || '（未选择供应商）';

  const controlProxy = async (action: 'start' | 'stop') => {
    try {
      await runtime.command('agentProxy.proxyControl', { action }, `agentProxy.proxyControl:${action}`);
      await actions.refresh();
    } catch (error) {
      console.error('[SwitchModePanel] proxyControl failed', error);
    }
  };

  // ── 生效动作（全部经确认框或直接幂等命令）────────────────────────────────
  const enterRoute = async (pickProviderId: string) => {
    setPendingBusy(true);
    try {
      await runtime.command(
        'agentProxy.switchProvider',
        { agent, mode: 'route', providerId: pickProviderId || undefined },
        `agentProxy.switchProvider:${agent}:route:${pickProviderId}`,
      );
      await actions.refresh();
    } finally {
      setPendingBusy(false);
    }
  };

  const exitToDirect = async (useProviderId?: string) => {
    const targetId = useProviderId ?? directId;
    if (!targetId) throw new Error('还没有可用的直连供应商；请先添加一家并切换为直连。');
    setPendingBusy(true);
    try {
      await runtime.command(
        'agentProxy.switchProvider',
        { agent, mode: 'provider', providerId: targetId },
        `agentProxy.switchProvider:${agent}:provider:${targetId}`,
      );
      await actions.refresh();
    } finally {
      setPendingBusy(false);
    }
  };

  const exitAndUse = (provider: Provider) => setDialog({ kind: 'exit', useProviderId: provider.id });

  const queueMove = async (provider: Provider, delta: -1 | 1) => {
    const providersRecord: Record<string, Pick<Provider, 'sortIndex'>> = providerById;
    const updates = queueMoveSortUpdates(
      failoverQueue.map(id => ({ providerId: id, sortIndex: providerById[id]?.sortIndex })),
      providersRecord,
      provider.id,
      delta,
    );
    if (!updates) return;
    try {
      await actions.setFailoverQueue(updates.map(update => update.id));
    } catch (error) {
      // setFailoverQueue 已弹错误；这里兜底日志
      console.error('[SwitchModePanel] queueMove failed', error);
    }
  };

  const switchModeProps: SwitchModeProps = {
    active,
    view,
    directId,
    routeId,
    failoverOn: failoverEnabled,
    queue: failoverQueue,
    serviceRunning: proxyStatus.running,
    routingReason: provider => getRoutingReason(agent, provider) ?? '',
    runtimeOf: runtimeOf,
    actions: {
      switchDirect: provider => void actions.switchProvider(provider).catch(() => undefined),
      needsRouteDialog: provider =>
        setDialog({ kind: 'needs-route', providerId: provider.id, reason: getRoutingReason(agent, provider) ?? '需要本地路由处理请求' }),
      exitAndUse,
      routeTo: provider => void actions.switchProvider(provider).catch(() => undefined),
      queueAdd: provider => void actions.setFailoverQueue([...failoverQueue, provider.id]).catch(() => undefined),
      queueRemove: provider => void actions.setFailoverQueue(failoverQueue.filter(id => id !== provider.id)).catch(() => undefined),
      queueMove: (provider, delta) => void queueMove(provider, delta),
    },
  };

  // 页头始终显示实际生效的连接，不跟随正在浏览的模式页签。
  const routeTarget = failoverEnabled ? '按故障转移队列' : nameOf(routeId);
  const statusLead = active === 'direct' ? `${agentLabel}当前直连` : `${agentLabel}当前经本地路由`;
  const statusValue = active === 'direct' ? nameOf(directId) : routeTarget;

  // ── 通知条 ────────────────────────────────────────────────────────────────
  const notices: ReactNode[] = [];
  if (active !== 'direct' && !proxyStatus.running) {
    notices.push(
      <Notice
        key="broken"
        tone="warning"
        title={`${PROXY_UI_TEXT.modeNames[active]}服务未运行：${agentLabel} 的请求会失败`}
        actions={
          <>
            <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)} onClick={() => void controlProxy('start')}>
              启动本地路由
            </button>
            <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)} onClick={() => setDialog({ kind: 'exit' })}>
              {PROXY_UI_TEXT.modeNames.direct}
            </button>
          </>
        }
      />,
    );
  }
  if (proxyStatus.lastError) {
    notices.push(
      <Notice key="proxyError" tone="warning" title="本地路由上一次启动失败">
        {proxyStatus.lastError}
      </Notice>,
    );
  }
  if (view !== active) {
    const cta = view === 'route' ? `切换到${PROXY_UI_TEXT.modeNames.route}` : `回到${PROXY_UI_TEXT.modeNames.direct}`;
    notices.push(
      <Notice
        key="activate"
        tone="info"
        title={`正在查看「${PROXY_UI_TEXT.modeNames[view]}」页；${agentLabel} 实际生效的是「${PROXY_UI_TEXT.modeNames[active]}」`}
        actions={
          <button
            type="button"
            className={joinClasses(styles.buttonPrimary, view === 'route' && styles.buttonRoute)}
            disabled={pendingBusy}
            onClick={() => setDialog(view === 'direct' ? { kind: 'exit' } : { kind: 'enter-route' })}
          >
            {cta}
          </button>
        }
      />,
    );
  }

  const eligibleIds = providers.filter(provider => !blockedFromRouting(agent, provider)).map(provider => provider.id);

  const handleFailoverChange = (enabled: boolean) => {
    if (enabled) {
      // 开启故障转移前确认后果（cc-switch failoverConfirmed 语义：确认一次即可）。
      setConfirmFailover(true);
      return;
    }
    void actions.setFailoverEnabled(false).catch(() => undefined);
  };

  const closeDialog = () => setDialog(null);

  return (
    <div className={styles.switchPanel}>
      <div className={styles.statusBar}>
        <AgentTabs
          value={agent}
          options={[{ id: agent, label: agentLabel, disabledReason: unavailableReason }]}
          onChange={() => undefined}
        />
        <span className={styles.statusBarSpacer} />
        <span className={styles.statusBadge} title={`${statusLead}：${statusValue}`}>
          <span aria-hidden="true" className={joinClasses(styles.modeDot, active === 'direct' ? styles.dotDirect : proxyStatus.running ? styles.dotRoute : styles.dotMuted)} />
          <span className={styles.statusBadgeLabel}>{PROXY_UI_TEXT.modeNames[active]}</span>
          <span aria-hidden="true" className={styles.statusBadgeSep}>·</span>
          <span className={styles.statusBadgeValue}>{statusValue}</span>
        </span>
      </div>

      {unavailableReason && (
        <Notice tone="warning" title={`${agentLabel} 暂不可用`}>
          {unavailableReason}
        </Notice>
      )}

      <ModeTabs
        active={active}
        view={view}
        onView={setView}
        failover={
          view === 'route' && active === 'route'
            ? { enabled: failoverEnabled, onChange: handleFailoverChange }
            : undefined
        }
      />

      {notices.length > 0 && (
        <div role="status" className={styles.noticeStack}>
          {notices}
        </div>
      )}

      <ProviderList
        agent={agent}
        providers={providers}
        runtime={runtime}
        onEdit={onEdit}
        onDelete={onDelete}
        onDuplicate={onDuplicate}
        onCreate={onCreate}
        switchMode={switchModeProps}
        isLoading={isLoading}
      />

      <ModeConfirmDialog
        agent={agent}
        agentLabel={agentLabel}
        state={dialog}
        active={active}
        providers={providers}
        directId={directId}
        eligibleIds={eligibleIds}
        defaultPick={routeId ?? directId}
        clientFileNote={clientFileNote ?? CLIENT_FILE_NOTES[agent]}
        onClose={closeDialog}
        onEnter={enterRoute}
        onExit={exitToDirect}
        onSwitchDirect={providerId => {
          const provider = providerById[providerId];
          if (provider) void actions.switchProvider(provider, { acknowledgedRouting: true }).catch(() => undefined);
        }}
      />

      <ConfirmDialog
        open={confirmFailover}
        variant="info"
        title="开启故障转移？"
        message={
          <ul className={styles.dialogNoteList}>
            <li>队列里的供应商按优先级轮换：请求失败或熔断打开时自动切到下一家。</li>
            <li>队列顺序就是列表顺序；拖拽或上下移可以调整。</li>
            <li>关闭后路由固定使用当前那一家，不再自动转移。</li>
          </ul>
        }
        confirmText="开启故障转移"
        onConfirm={() => {
          setConfirmFailover(false);
          void actions.setFailoverEnabled(true).catch(() => undefined);
        }}
        onCancel={() => setConfirmFailover(false)}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// 模式切换确认框（ModeDialog 裁剪：enter-route / exit / needs-route）
// ---------------------------------------------------------------------------

interface ModeConfirmDialogProps {
  agent: AgentId;
  agentLabel: string;
  state: ModeDialogState | null;
  active: 'direct' | 'route';
  providers: Provider[];
  directId: string | null;
  /** 能做路由目标的供应商。 */
  eligibleIds: string[];
  /** 默认选中：上次的路由目标，没有就用直连那家。 */
  defaultPick: string | null;
  clientFileNote: string;
  onClose: () => void;
  onEnter: (pickProviderId: string) => Promise<void>;
  onExit: (useProviderId?: string) => Promise<void>;
  /** 对话框 F：仍然直连切换。 */
  onSwitchDirect: (providerId: string) => void;
}

function ModeConfirmDialog(props: ModeConfirmDialogProps): ReactNode {
  const { agent, agentLabel, state, active, providers, directId, eligibleIds, defaultPick, clientFileNote, onClose, onEnter, onExit, onSwitchDirect } = props;
  const eligible = providers.filter(provider => eligibleIds.includes(provider.id));
  const initialPick =
    defaultPick && eligibleIds.includes(defaultPick) ? defaultPick : eligible[0]?.id ?? '';
  const [pick, setPick] = useState(initialPick);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setPick(initialPick);
    setError(null);
    // 每次打开按传进来的预选重置
  }, [state]);

  if (!state) return null;

  const cancel = () => {
    if (!busy) onClose();
  };

  if (state.kind === 'enter-route') {
    const notes = [
      clientFileNote,
      '路由目标在下拉里选择；开启故障转移后按队列优先级自动轮换。',
      '已运行的会话不受影响；新会话按新绑定启动。',
    ];
    return (
      <ConfirmDialog
        open
        variant="route"
        title={active === 'direct' ? `让 ${agentLabel} 走本地路由？` : `${agentLabel} 已在路由：调整路由目标？`}
        message={
          <div className={styles.dialogNote}>
            <label className={styles.dialogPickLabel} htmlFor="route-pick">
              路由至
            </label>
            <select id="route-pick" value={pick} disabled={busy} className={styles.selectInput} onChange={event => setPick(event.target.value)}>
              {eligible.map(provider => (
                <option key={provider.id} value={provider.id}>
                  {provider.name}
                </option>
              ))}
            </select>
            <ul className={styles.dialogNoteList}>
              {notes.map(note => (
                <li key={note}>{note}</li>
              ))}
            </ul>
            {error && (
              <p role="alert" className={styles.dialogError}>
                {error}
              </p>
            )}
          </div>
        }
        confirmText={busy ? '切换中…' : '开始路由'}
        onCancel={cancel}
        onConfirm={async () => {
          if (!pick) return;
          setError(null);
          try {
            await onEnter(pick);
            onClose();
          } catch (err) {
            setError(extractErrorMessage(err) || '切换失败，请重试');
          }
        }}
      />
    );
  }

  if (state.kind === 'exit') {
    const targetId = state.useProviderId ?? directId;
    const provider = providers.find(item => item.id === targetId)?.name ?? '（未选择供应商）';
    const notes = [
      clientFileNote,
      `回到直连后 ${agentLabel} 直接请求 ${provider}，不经本地代理。`,
      active === 'route' ? '故障转移队列与路由目标设置保留，下次开启路由时继续使用。' : '本地路由停止接管。',
    ];
    return (
      <ConfirmDialog
        open
        variant="direct"
        title={`让 ${agentLabel} 回到直连？`}
        message={
          <div className={styles.dialogNote}>
            <ul className={styles.dialogNoteList}>
              {notes.map(note => (
                <li key={note}>{note}</li>
              ))}
            </ul>
            {error && (
              <p role="alert" className={styles.dialogError}>
                {error}
              </p>
            )}
          </div>
        }
        confirmText={busy ? '切换中…' : '回到直连'}
        onCancel={cancel}
        onConfirm={async () => {
          setError(null);
          try {
            await onExit(state.useProviderId);
            onClose();
          } catch (err) {
            setError(extractErrorMessage(err) || '切换失败，请重试');
          }
        }}
      />
    );
  }

  // kind === 'needs-route'
  const provider = providers.find(item => item.id === state.providerId);
  const name = provider?.name ?? state.providerId;
  return (
    <ConfirmDialog
      open
      variant="route"
      title={`${name} 需要本地路由`}
      message={
        <div className={styles.dialogNote}>
          <p>
            这家{state.reason}。直连发不出它认的请求格式；要让 {agentLabel} 正常使用，建议路由后使用。
          </p>
          {error && (
            <p role="alert" className={styles.dialogError}>
              {error}
            </p>
          )}
        </div>
      }
      confirmText={busy ? '切换中…' : '路由并使用'}
      cancelText="取消"
      onCancel={cancel}
      extraAction={{ label: '仍然直连切换', onSelect: () => onSwitchDirect(state.providerId) }}
      onConfirm={async () => {
        setError(null);
        try {
          await onEnter(state.providerId);
          onClose();
        } catch (err) {
          setError(extractErrorMessage(err) || '切换失败，请重试');
        }
      }}
    />
  );
}
