/**
 * 模式切换确认框（源：/home/isatis/gh/cc-switch/src/components/providers/mode/
 * ModeDialog.tsx 的裁剪移植；编排状态由页面总成 AgentProxySettings 持有）。
 *
 * - ModeDialogState：enter-route / exit / needs-route 三种（聚合模式一期只预留类型）；
 * - ModeConfirmDialog：确认框本体——标题/说明行/「路由到」选择器/后果列表/错误块；
 *   取消键 autoFocus，确认键忙时禁用加旋转图标、文字不变（dialog-visual）；
 * - 文案逐字对齐 cc-switch zh.json mode.dialog.*（aork 侧把「CC Switch」换成本机 aork，
 *   客户端文件改写换成会话环境变量注入——aork 不写客户端配置文件）：
 *   · 进入路由 routeTitle/routeLead（zh.json:4600/:4603）+ 后果三条（dialog-consequence-notes）；
 *   · 回到直连 exitTitle/exitLead（zh.json:4624-4625），落到直连那家、无则「未选择」
 *     并以 providerId:null 落到官方直连（dialog-exit-direct）；
 *   · 「{provider} 需要路由」needsRouteTitle/needsRouteLead（zh.json:4632-4634），
 *     确认键「开始路由并使用它」+「仍然直连切换」旁路（dialog-needs-route）。
 */
import { useEffect, useState, type ReactNode } from 'react';
import { isOfficialAccount } from '../shared/providerCapabilities.js';
import type { AgentId } from '../contracts.js';
import type { Provider } from '../shared/types.js';
import { ConfirmDialog, Spinner, joinClasses } from './shared.js';
import { PROXY_UI_TEXT } from './text.js';
import { extractErrorMessage } from './useProviderActions.js';
import styles from './proxy.module.css';

/** 直连生效的供应商 id；路由模式下后端记录的上次路由目标（两枚指针并存）。 */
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

export interface ModeConfirmDialogProps {
  agent: AgentId;
  agentLabel: string;
  state: ModeDialogState | null;
  active: 'direct' | 'route';
  providers: Provider[];
  /** 直连那家：回到直连后默认落到它（路由模式下也保留，两枚指针）。 */
  directId: string | null;
  /** 能做路由目标的供应商。 */
  eligibleIds: string[];
  /** 默认选中：上次的路由目标（两枚指针后直连下也记得），没有就用直连那家。 */
  defaultPick: string | null;
  onClose: () => void;
  onEnter: (pickProviderId: string) => Promise<void>;
  /** 无 useProviderId 且无直连那家时以 providerId:null 落到官方直连（不再抛错）。 */
  onExit: (useProviderId?: string) => Promise<void>;
  /** 对话框 F：仍然直连切换。 */
  onSwitchDirect: (providerId: string) => void;
}

/** 进入路由的后果三条（dialog-consequence-notes：aork 化的会话环境变量表述）。 */
function enterRouteNotes(agentLabel: string): string[] {
  return [
    `会改写经 aork 启动的 ${agentLabel} 会话环境变量（地址和密钥），真实密钥留在 aork；`,
    '之后在「路由」页签换供应商，已连上路由的会话下一个请求就换家；',
    'aork 的本地路由需保持运行。',
  ];
}

/** 后果列表：去原生圆点、「·」前缀、灰底圆角10、行距 6px（dialog-visual）。 */
function NoteList({ notes }: { notes: readonly string[] }): ReactNode {
  return (
    <ul className={styles.dialogNoteList}>
      {notes.map(note => (
        <li key={note} className={styles.dialogNoteItem}>
          <span aria-hidden="true">·</span>
          <span>{note}</span>
        </li>
      ))}
    </ul>
  );
}

export function ModeConfirmDialog(props: ModeConfirmDialogProps): ReactNode {
  const { agent, agentLabel, state, active, providers, directId, eligibleIds, defaultPick, onClose, onEnter, onExit, onSwitchDirect } = props;
  void agent;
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

  const runConfirmed = async (action: () => Promise<void>): Promise<void> => {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      await action();
      onClose();
    } catch (err) {
      setError(extractErrorMessage(err) || '切换失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  /** 官方账号选项带「（官方）」后缀（cc-switch zh.json:4607 officialOption）。 */
  const optionLabel = (provider: Provider): string =>
    isOfficialAccount(agent, provider) ? `${provider.name}（官方）` : provider.name;

  if (state.kind === 'enter-route') {
    const confirmButton = (
      <>
        {busy && <Spinner size={14} label="处理中" />}
        开始路由
      </>
    );
    return (
      <ConfirmDialog
        open
        variant="route"
        title={`让 ${agentLabel} 使用路由模式？`}
        message={
          <div className={styles.dialogNote}>
            <p className={styles.dialogLead}>请求会先经过本机的 aork，再转给你选的供应商。</p>
            <label className={styles.dialogPickLabel} htmlFor="route-pick">
              路由到
            </label>
            <select id="route-pick" value={pick} disabled={busy} className={joinClasses(styles.selectInput, styles.dialogPickSelect)} onChange={event => setPick(event.target.value)}>
              {eligible.map(provider => (
                <option key={provider.id} value={provider.id}>
                  {optionLabel(provider)}
                </option>
              ))}
            </select>
            <NoteList notes={enterRouteNotes(agentLabel)} />
            {error && (
              <p role="alert" className={styles.dialogError}>
                {error}
              </p>
            )}
          </div>
        }
        confirmText={confirmButton}
        onCancel={cancel}
        onConfirm={() => {
          if (!pick) return;
          return runConfirmed(() => onEnter(pick));
        }}
      />
    );
  }

  if (state.kind === 'exit') {
    // 落到直连那家；没有（从未直连过）显示「未选择」，确认后以 providerId:null 落官方直连。
    const targetId = state.useProviderId ?? directId;
    const provider = providers.find(item => item.id === targetId)?.name ?? PROXY_UI_TEXT.noProvider;
    const notes = [
      `新会话改回 ${provider}；`,
      '路由目标、队列和设置保留。',
    ];
    return (
      <ConfirmDialog
        open
        variant="direct"
        title={`把 ${agentLabel} 从「${PROXY_UI_TEXT.modeNames[active]}」切回直连？`}
        message={
          <div className={styles.dialogNote}>
            <p className={styles.dialogLead}>{agentLabel} 会直接连接 {provider}，请求不再经过 aork。</p>
            <NoteList notes={notes} />
            {error && (
              <p role="alert" className={styles.dialogError}>
                {error}
              </p>
            )}
          </div>
        }
        confirmText={busy ? <><Spinner size={14} label="处理中" />回到直连</> : '回到直连'}
        onCancel={cancel}
        onConfirm={() => runConfirmed(() => onExit(state.useProviderId))}
      />
    );
  }

  // kind === 'needs-route'（cc-switch zh.json:4632-4635：标题/说明/「开始路由并使用它」）
  const provider = providers.find(item => item.id === state.providerId);
  const name = provider?.name ?? state.providerId;
  return (
    <ConfirmDialog
      open
      variant="route"
      title={`${name} 需要路由`}
      message={
        <div className={styles.dialogNote}>
          <p className={styles.dialogLead}>{name}：{state.reason}。直连切换过去，{agentLabel} 会无法使用它。</p>
          {error && (
            <p role="alert" className={styles.dialogError}>
              {error}
            </p>
          )}
        </div>
      }
      confirmText={busy ? <><Spinner size={14} label="处理中" />开始路由并使用它</> : '开始路由并使用它'}
      cancelText="取消"
      onCancel={cancel}
      extraAction={{ label: '仍然直连切换', onSelect: () => onSwitchDirect(state.providerId) }}
      onConfirm={() => runConfirmed(() => onEnter(state.providerId))}
    />
  );
}
