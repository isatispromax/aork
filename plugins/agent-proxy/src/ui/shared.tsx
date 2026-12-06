/**
 * agent-proxy 供应商池 UI 的共享层：展示模型（卡片怎么画）、预设分组推算、
 * 轻量 toast、原生控件、cc-switch 等价控件（Segmented / Switch / Checkbox / Select /
 * HoverTip / HelpTip / DisabledReason / Sheet / ImeSafeInput / 状态心跳）与确认对话框。
 *
 * 移植裁剪（源：/home/isatis/gh/cc-switch）：
 * - presentation.ts：CardTone / CardChip / CardPresentation / ProviderSection、
 *   queueMoveSortUpdates（故障转移队列上下移的 sortIndex 分配）、blockedFromRouting
 * - forms/presetGroups.ts：分类推算、域名主体、搜索匹配、厂商折叠行、版本布局、拼音排序
 * - ConfirmDialog / Notice / toast（sonner）→ 原生 dialog + 内联通知
 * - Radix Select / DropdownMenu / Switch → 原生 select / details(summary) / checkbox
 * - segmented-control / sliding-indicator / help-tip / hover-tip / tooltip /
 *   ime-safe-input / sheet → 手写等价（无 Radix；颜色一律走 --aork-* 令牌）
 * - AppId → 本插件 contracts 的 AgentId；t() → 中文常量（集中文案表 ui/text.ts）
 */

import { cloneElement, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEventHandler, type MouseEvent as ReactMouseEvent, type ReactElement, type ReactNode, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import type { AgentId } from '../contracts.js';
import { AGENT_LABELS } from '../contracts.js';
import type { Provider } from '../shared/types.js';
import {
  isOfficialAccount,
  providerNeedsRouting,
  supportsFailover,
  supportsOfficialProxyTakeover,
} from '../shared/providerCapabilities.js';
import {
  PRESET_FAMILIES,
  PRESET_PLAN_KEYS,
  PRESET_REGION_KEYS,
  type PresetFamilyFields,
  type PresetFamilyId,
  type PresetFamilyInfo,
  type PresetPlanKey,
  type PresetRegionKey,
} from '../shared/presets/presetFamilies.js';
import { PRESET_SEARCH_ALIASES } from '../shared/presets/presetSearchAliases.js';
import { PRESET_SORT_WEIGHTS } from '../shared/presets/presetSortOrder.js';
import { PRESET_GROUP_ORDER, presetDisplayName, presetGroup, PROXY_UI_TEXT, translatePresetNameKey, type PresetGroup } from './text.js';

// ---------------------------------------------------------------------------
// 词汇表与预设显示名 / 归类：集中在 ui/text.ts，这里原样再导出（既有导入不用动）
// ---------------------------------------------------------------------------

export { PROXY_UI_TEXT, PRESET_GROUP_ORDER, presetDisplayName, presetGroup, presetGroupLabel, translatePresetNameKey } from './text.js';
export type { PresetGroup };

// ---------------------------------------------------------------------------
// 轻量 toast（sonner → 事件总线 + ToastHost）
// ---------------------------------------------------------------------------

export type ToastKind = 'success' | 'error' | 'info' | 'warning';
export interface ToastItem {
  id: number;
  kind: ToastKind;
  message: string;
  description?: string | undefined;
  /** 自动关闭毫秒数；undefined = 常驻（手动关）。 */
  duration?: number | undefined;
}
type ToastListener = (items: readonly ToastItem[]) => void;
const toastListeners = new Set<ToastListener>();
let toastItems: ToastItem[] = [];
let toastSeq = 0;
/** 每条 toast 的自动关闭计时（cc-switch toast.ts 的去重重置计时依赖它）。 */
const toastTimers = new Map<number, number>();

function emitToasts(): void {
  const frozen = [...toastItems];
  for (const listener of toastListeners) listener(frozen);
}
function scheduleToastClose(item: ToastItem): void {
  if (item.duration === 0) return;
  const previous = toastTimers.get(item.id);
  if (previous !== undefined) window.clearTimeout(previous);
  const lifetime = item.duration ?? (item.kind === 'error' ? 4200 : 2000);
  toastTimers.set(
    item.id,
    window.setTimeout(() => {
      toastTimers.delete(item.id);
      dismissToast(item.id);
    }, lifetime),
  );
}
/**
 * 弹 toast，带去重（cc-switch lib/toast.ts 同语义）：同一 kind + 同一文案还在屏幕上时
 * 不再往上叠一条，而是原地刷新那条（更新说明文字）并把计时重来。
 */
function pushToast(kind: ToastKind, message: string, options?: { description?: string | undefined; duration?: number | undefined }): void {
  const existing = toastItems.find(item => item.kind === kind && item.message === message);
  if (existing) {
    const refreshed: ToastItem = { ...existing, description: options?.description ?? existing.description, duration: options?.duration };
    toastItems = toastItems.map(item => (item.id === refreshed.id ? refreshed : item));
    emitToasts();
    scheduleToastClose(refreshed);
    return;
  }
  const item: ToastItem = { id: ++toastSeq, kind, message, ...options };
  toastItems = [...toastItems.slice(-4), item];
  emitToasts();
  scheduleToastClose(item);
}
export function dismissToast(id: number): void {
  const timer = toastTimers.get(id);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    toastTimers.delete(id);
  }
  toastItems = toastItems.filter(item => item.id !== id);
  emitToasts();
}
export interface ToastOptions {
  description?: string | undefined;
  duration?: number | undefined;
}
export const toast = {
  success: (message: string, options?: ToastOptions) => pushToast('success', message, options),
  error: (message: string, options?: ToastOptions) => pushToast('error', message, options),
  info: (message: string, options?: ToastOptions) => pushToast('info', message, options),
  warning: (message: string, options?: ToastOptions) => pushToast('warning', message, options),
};

/** toast 左侧的状态图标（sonner：成功绿 / 失败红 / 警告琥珀 / 提示灰，16px 内联 SVG）。 */
function ToastGlyph({ kind }: { kind: ToastKind }): ReactNode {
  const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
  if (kind === 'success') {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
        <path d="M20 6 9 17l-5-5" />
      </svg>
    );
  }
  if (kind === 'warning') {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
        <path d="M10.3 3.9 1.9 18a2 2 0 0 0 1.7 3h16.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
        <path d="M12 9v4M12 17h.01" />
      </svg>
    );
  }
  if (kind === 'error') {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
        <circle cx="12" cy="12" r="10" />
        <path d="M12 8v4M12 16h.01" />
      </svg>
    );
  }
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4M12 8h.01" />
    </svg>
  );
}

/** 页面底部通知宿主；由总装的页面组件挂载一次。
 * 关闭反向动画：条目被移除时先挂 .toastClosing 播 150ms 淡出缩小，再真正出列。
 * portal 到 body：宿主把插件页放在设置层的层叠上下文里，留在里面就会被 body 级的
 * 编辑页 / 全屏面板（1000）盖住，保存失败、获取模型列表这类反馈在编辑时看不见。 */
export function ToastHost(): ReactNode {
  const [items, setItems] = useState<readonly ToastItem[]>(toastItems);
  const [exitingIds, setExitingIds] = useState<readonly number[]>([]);
  const displayedRef = useRef<readonly ToastItem[]>(toastItems);
  useEffect(() => {
    const listener: ToastListener = next => {
      const displayed = displayedRef.current;
      const nextIds = new Set(next.map(item => item.id));
      const goneIds = displayed.filter(item => !nextIds.has(item.id)).map(item => item.id);
      if (goneIds.length === 0) {
        displayedRef.current = next;
        setItems(next);
        return;
      }
      // 视图 = 新列表 + 正在退场的旧条目（附在尾部）；150ms 淡出结束后才真正移除
      const closing = displayed.filter(item => goneIds.includes(item.id));
      const kept = [...next, ...closing];
      displayedRef.current = next;
      setItems(kept);
      setExitingIds(previous => [...previous, ...goneIds]);
      window.setTimeout(() => {
        setExitingIds(previous => previous.filter(id => !goneIds.includes(id)));
        setItems(previous => {
          const survived = previous.filter(item => nextIds.has(item.id));
          displayedRef.current = survived;
          return survived;
        });
      }, 160);
    };
    toastListeners.add(listener);
    return () => { toastListeners.delete(listener); };
  }, []);
  if (items.length === 0) return null;
  return createPortal(
    <div className={styles.toastHost} role="status" aria-live="polite">
      {items.map(item => (
        <div
          key={item.id}
          className={joinClasses(styles.toast, exitingIds.includes(item.id) && styles.toastClosing)}
        >
          <span className={joinClasses(styles.toastIcon, styles[`toastIcon_${item.kind}`])} aria-hidden="true">
            <ToastGlyph kind={item.kind} />
          </span>
          <div className={styles.toastBody}>
            <p className={styles.toastMessage}>{item.message}</p>
            {item.description && <p className={styles.toastDescription}>{item.description}</p>}
          </div>
          <button type="button" className={styles.toastClose} aria-label="关闭通知" onClick={() => dismissToast(item.id)}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// 样式工具
// ---------------------------------------------------------------------------

import styles from './proxy.module.css';

/** 串联 CSS Module 类名（clsx/cn → 裁剪版，跳过假值）。 */
export function joinClasses(...names: Array<string | false | null | undefined>): string {
  return names.filter(Boolean).join(' ');
}

// ---------------------------------------------------------------------------
// 展示模型（presentation.ts 移植裁剪：direct / route 两模式，无 stack）
// ---------------------------------------------------------------------------

/** 卡片语气（cc-switch MODE_TONE 三模式；'stack' 为聚合一期类型预留，不渲染入口）。 */
export type CardTone = 'direct' | 'route' | 'stack';
export type ChipTone = 'outline' | 'direct' | 'route' | 'stack' | 'success' | 'warning' | 'danger';

export interface CardChip {
  key: string;
  label: string;
  tone: ChipTone;
  title?: string | undefined;
}

export interface CardMenuOption {
  key: string;
  label: string;
  detail?: string | undefined;
  onSelect: () => void;
}

export interface CardMenuItem {
  key: string;
  label: string;
  /** 不能点的原因：照常列出来，原因写在名字下面。 */
  disabledReason?: string | undefined;
  /** 无原因的纯禁用（如「检测连通」检测中）：条目禁用但不追加原因行。 */
  disabled?: boolean | undefined;
  /** danger 项（删除）用红色文字。 */
  danger?: boolean | undefined;
  /** 进行中的项（如「检测连通」检测中）：名字前挂 14px 转圈图标，文案保留。 */
  busy?: boolean | undefined;
  onSelect: () => void;
}

export interface CardButton {
  key: string;
  label: string;
  onClick: () => void;
  /** 不能点的原因：按钮照常画出来，原因挂在按钮的说明卡上。 */
  disabledReason?: string | undefined;
}

/** 卡片运行态脚注：provider_health 行投影（队列健康芯片数据源；overview 查询投影，
 * 由页面层 runtimeOf 传入）。overview 没有按 provider 的端点延迟/今日请求数聚合，
 * 那两格脚注不接线（quota-column 条目：无数据源的死代码已删）。 */
export interface CardRuntimeFooter {
  /** provider_health 行投影（队列健康芯片数据源）。 */
  health?: { isHealthy: boolean; consecutiveFailures: number } | undefined;
}

export interface CardPresentation {
  /** 当前那张：模式色边框 + 淡底。 */
  tone?: CardTone | undefined;
  /** 主操作位换成状态文字（● 使用中 / ● 路由中）。 */
  status?: { label: string; dot: CardTone | 'muted' } | undefined;
  buttons: CardButton[];
  menuItems?: CardMenuItem[] | undefined;
  chips: CardChip[];
  /** 整卡淡一些（不能用于当前模式的官方订阅）。 */
  dim?: boolean | undefined;
  /** 故障转移队列里的上移 / 下移（键盘也能排序）。 */
  move?: { onUp?: (() => void) | undefined; onDown?: (() => void) | undefined } | undefined;
  /** 在队列里且路由服务在跑时显示健康状态。 */
  showHealth?: boolean | undefined;
  /** 健康/延迟/今日请求数等脚注数据。 */
  runtime?: CardRuntimeFooter | undefined;
  /** 编辑不可用的原因。 */
  editDisabledReason?: string | undefined;
  /** 删除不可用的原因（生效中的那家不能删）。 */
  deleteDisabledReason?: string | undefined;
}

export interface ProviderSection {
  key: string;
  title?: string | undefined;
  help?: { title: string; body: string } | undefined;
  emptyText?: string | undefined;
  items: { provider: Provider; presentation: CardPresentation }[];
}

/**
 * 故障转移队列里把一家上移 / 下移一格后要写回的 sortIndex（presentation.ts:168-189 原样移植）：
 * 按队列成员原来占着的位置重新分配，位置两两不同；移不动返回 null。
 */
export function queueMoveSortUpdates(
  items: { providerId: string; sortIndex?: number | undefined }[],
  providers: Record<string, Pick<Provider, 'sortIndex'>>,
  providerId: string,
  delta: -1 | 1,
): { id: string; sortIndex: number }[] | null {
  const index = items.findIndex(item => item.providerId === providerId);
  const target = index + delta;
  if (index < 0 || target < 0 || target >= items.length) return null;
  const order = items.map(item => item.providerId);
  order.splice(index, 1);
  order.splice(target, 0, providerId);
  const slots = items
    .map((item, i) => item.sortIndex ?? providers[item.providerId]?.sortIndex ?? i)
    .sort((a, b) => a - b);
  for (let i = 1; i < slots.length; i++) {
    const slot = slots[i];
    const previous = slots[i - 1];
    if (slot !== undefined && previous !== undefined && slot <= previous) slots[i] = previous + 1;
  }
  return order.map((id, i) => ({ id, sortIndex: slots[i] ?? i }));
}

/** 走路由时不能用的卡：官方订阅（Codex 官方账号卡可以，靠客户端自己的登录）。 */
export function blockedFromRouting(agent: AgentId, provider: Provider): boolean {
  return isOfficialAccount(agent, provider) && !supportsOfficialProxyTakeover(agent, provider);
}

/** [`blockedFromRouting`] 的卡为什么不能路由。 */
export function noRouteReason(agent: AgentId, provider: Provider): string {
  void agent;
  void provider;
  return PROXY_UI_TEXT.cardReason.noRoute;
}

// ─── 切换式分区（buildSwitchSections 裁剪：direct / route 两视图）────────────

export interface SwitchModeInput {
  agent: AgentId;
  providers: Provider[];
  active: 'direct' | 'route';
  view: 'direct' | 'route';
  directId: string | null;
  routeId: string | null;
  failoverOn: boolean;
  /** 队列里的 id，按优先级。 */
  queue: string[];
  routingReason: (provider: Provider) => string;
  serviceRunning: boolean;
  runtimeOf?: ((providerId: string) => CardRuntimeFooter | undefined) | undefined;
  actions: {
    switchDirect: (provider: Provider) => void;
    needsRouteDialog: (provider: Provider) => void;
    exitAndUse: (provider: Provider) => void;
    routeTo: (provider: Provider) => void;
    queueAdd: (provider: Provider) => void;
    queueRemove: (provider: Provider) => void;
    queueMove: (provider: Provider, delta: -1 | 1) => void;
  };
}

export function buildSwitchSections(input: SwitchModeInput): ProviderSection[] {
  const { active, view, directId, routeId } = input;
  // 后端 is_referenced：直连指针指着的、路由模式下正在路由的，都删不掉。
  // 不管当前看的是哪个视图都要标出来，否则确认后后端拒绝、确认框还卡在原地。
  const deleteBlockedReason = (id: string): string | undefined => {
    if (active !== 'direct' && id === routeId) return PROXY_UI_TEXT.cardReason.inUseCannotDelete;
    if (id === directId) {
      return active === 'direct'
        ? PROXY_UI_TEXT.cardReason.inUseCannotDelete
        : PROXY_UI_TEXT.cardReason.directDefaultCannotDelete;
    }
    return undefined;
  };
  return buildSwitchSectionsByView(input).map(section => ({
    ...section,
    items: section.items.map(item => {
      const reason = deleteBlockedReason(item.provider.id);
      return reason ? { ...item, presentation: { ...item.presentation, deleteDisabledReason: reason } } : item;
    }),
  }));
}

function buildSwitchSectionsByView(input: SwitchModeInput): ProviderSection[] {
  const { agent, providers, active, view, directId, routeId, failoverOn, queue, serviceRunning } = input;
  const official = (p: Provider) => isOfficialAccount(agent, p);

  const chip = {
    official: (): CardChip => ({ key: 'official', label: PROXY_UI_TEXT.cardChip.official, tone: 'outline' }),
    needsRoute: (p: Provider): CardChip => ({
      key: 'needsRoute',
      label: PROXY_UI_TEXT.cardChip.needsRoute,
      tone: 'outline',
      title: input.routingReason(p),
    }),
    // 只在直连页上标：不用点开「回到直连」的确认框，在列表里就看得出会落到哪家。
    // 悬停提示 = cc-switch provider.directProviderHint 原文（zh.json:117）。
    directWhenDirect: (): CardChip => ({
      key: 'direct',
      label: PROXY_UI_TEXT.cardChip.directWhenDirect,
      tone: 'direct',
      title: '退出路由后恢复为这个供应商',
    }),
  };
  const base = (p: Provider) => {
    const chips: CardChip[] = [];
    if (official(p)) chips.push(chip.official());
    if (providerNeedsRouting(agent, p)) chips.push(chip.needsRoute(p));
    return chips;
  };
  const officialOnly = (p: Provider) => (official(p) ? [chip.official()] : []);
  const blocked = (p: Provider, label: string, reason: string) => ({
    provider: p,
    presentation: {
      chips: officialOnly(p),
      dim: true,
      buttons: [{ key: 'blocked', label, onClick: () => undefined, disabledReason: reason }],
    } satisfies CardPresentation,
  });

  if (view === 'direct') {
    return [
      {
        key: 'all',
        items: providers.map(p => {
          const chips = base(p);
          if (active === 'direct') {
            if (p.id === directId) {
              return {
                provider: p,
                presentation: {
                  tone: 'direct',
                  status: { label: PROXY_UI_TEXT.cardStatus.inUse, dot: 'direct' },
                  chips,
                  buttons: [],
                  runtime: input.runtimeOf?.(p.id),
                } satisfies CardPresentation,
              };
            }
            return {
              provider: p,
              presentation: {
                chips,
                buttons: [
                  {
                    key: 'switch',
                    label: PROXY_UI_TEXT.cardAction.switch,
                    onClick: () => (providerNeedsRouting(agent, p) ? input.actions.needsRouteDialog(p) : input.actions.switchDirect(p)),
                  },
                ],
                runtime: input.runtimeOf?.(p.id),
              } satisfies CardPresentation,
            };
          }
          // 实际在路由，正在查看直连
          if (p.id === directId) chips.push(chip.directWhenDirect());
          return {
            provider: p,
            presentation: {
              chips,
              buttons: [
                {
                  key: 'exitAndUse',
                  label: PROXY_UI_TEXT.cardAction.backToDirectAndUse,
                  onClick: () => input.actions.exitAndUse(p),
                  disabledReason: providerNeedsRouting(agent, p)
                    ? `${PROXY_UI_TEXT.cardReason.needsRoutePrefix}${input.routingReason(p)}${PROXY_UI_TEXT.cardReason.needsRouteSuffix}`
                    : undefined,
                },
              ],
              runtime: input.runtimeOf?.(p.id),
            } satisfies CardPresentation,
          };
        }),
      },
    ];
  }

  // view === 'route'
  if (active === 'route' && !failoverOn) {
    return [
      {
        key: 'all',
        items: providers.map(p => {
          if (blockedFromRouting(agent, p)) return blocked(p, PROXY_UI_TEXT.cardAction.routeHere, noRouteReason(agent, p));
          const chips = officialOnly(p);
          if (p.id === routeId) {
            return {
              provider: p,
              presentation: {
                tone: 'route',
                status: { label: PROXY_UI_TEXT.cardStatus.routing, dot: 'route' },
                chips,
                buttons: [],
                runtime: input.runtimeOf?.(p.id),
              } satisfies CardPresentation,
            };
          }
          return {
            provider: p,
            presentation: {
              chips,
              buttons: [{ key: 'routeHere', label: PROXY_UI_TEXT.cardAction.routeHere, onClick: () => input.actions.routeTo(p) }],
              runtime: input.runtimeOf?.(p.id),
            } satisfies CardPresentation,
          };
        }),
      },
    ];
  }

  if (active === 'route') {
    // 故障转移开着：队列 + 不在队列。P 序号和上下移按完整队列算，`providers`
    // 可能被搜索过滤过、只决定画哪些卡；「路由中」是后端记下的那家（转移成功后会换）。
    const byId = new Map(providers.map(p => [p.id, p]));
    const routing = routeId !== null && queue.includes(routeId) ? routeId : queue[0];
    const queueItems = queue.flatMap((id, index) => {
      const p = byId.get(id);
      if (!p) return [];
      const current = id === routing;
      return [
        {
          provider: p,
          presentation: {
            tone: current ? ('route' as const) : undefined,
            status: current ? { label: PROXY_UI_TEXT.cardStatus.routing, dot: 'route' as const } : undefined,
            chips: [{ key: 'priority', label: `P${index + 1}`, tone: 'outline' as const }],
            showHealth: serviceRunning,
            runtime: input.runtimeOf?.(p.id),
            buttons: [
              { key: 'queueRemove', label: PROXY_UI_TEXT.cardAction.removeFromQueue, onClick: () => input.actions.queueRemove(p) },
            ],
            move: {
              onUp: index > 0 ? () => input.actions.queueMove(p, -1) : undefined,
              onDown: index < queue.length - 1 ? () => input.actions.queueMove(p, 1) : undefined,
            },
          } satisfies CardPresentation,
        },
      ];
    });
    const rest = providers
      .filter(p => !queue.includes(p.id))
      .map(p => {
        if (blockedFromRouting(agent, p)) return blocked(p, PROXY_UI_TEXT.cardAction.addToQueue, noRouteReason(agent, p));
        // Codex 官方账号卡能路由，但不能进队列（靠客户端自己的登录，不能和别家轮换）
        if (!supportsFailover(agent, p)) return blocked(p, PROXY_UI_TEXT.cardAction.addToQueue, PROXY_UI_TEXT.cardReason.noFailover);
        return {
          provider: p,
          presentation: {
            chips: officialOnly(p),
            runtime: input.runtimeOf?.(p.id),
            buttons: [{ key: 'queueAdd', label: PROXY_UI_TEXT.cardAction.addToQueue, onClick: () => input.actions.queueAdd(p) }],
          } satisfies CardPresentation,
        };
      });
    return [
      {
        key: 'queue',
        title: PROXY_UI_TEXT.cardSection.queue(queueItems.length),
        help: {
          title: PROXY_UI_TEXT.cardSection.queueHelpTitle,
          body: PROXY_UI_TEXT.cardSection.queueHelp,
        },
        emptyText: PROXY_UI_TEXT.cardSection.queueEmpty,
        items: queueItems,
      },
      {
        key: 'rest',
        title: PROXY_UI_TEXT.cardSection.notInQueue(rest.length),
        items: rest,
      },
    ];
  }

  // 实际在直连，正在查看路由：行上没有主操作，要生效只有通知条的「开始路由」，
  // 路由到哪家在确认框里选（预选上次那家）。不能路由的官方订阅置灰并说明原因。
  return [
    {
      key: 'all',
      items: providers.map(p => {
        if (blockedFromRouting(agent, p)) {
          return {
            provider: p,
            presentation: {
              chips: [{ ...chip.official(), title: noRouteReason(agent, p) }],
              dim: true,
              buttons: [],
              runtime: input.runtimeOf?.(p.id),
            } satisfies CardPresentation,
          };
        }
        return {
          provider: p,
          presentation: {
            chips: officialOnly(p),
            buttons: [],
            runtime: input.runtimeOf?.(p.id),
          } satisfies CardPresentation,
        };
      }),
    },
  ];
}

// ---------------------------------------------------------------------------
// 预设分组（presetGroups.ts 移植裁剪，AppId → AgentId；归类函数与显示名在 ui/text.ts）
// ---------------------------------------------------------------------------

/** 三份预设统一入口形状：id = `<agent>-<index>`（序号是原数组下标，过滤 hidden 前先编号）。 */
export interface PresetEntry {
  id: string;
  preset: PresetFamilyFields & {
    name: string;
    nameKey?: string;
    websiteUrl?: string;
    category?: string;
    requiresOAuth?: boolean;
    providerType?: string;
    apiFormat?: string;
    hidden?: boolean;
    icon?: string;
    iconColor?: string;
  };
}

/** 网址的主机名（去掉 www.）。 */
export function presetDomain(preset: PresetEntry['preset']): string {
  const url = preset.websiteUrl;
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

const DOMAIN_PREFIXES = /^(www|api|platform|open|console|cloud|dashboard|app)\./;
const DOMAIN_SUFFIXES = /(\.(com|cn|ai|io|net|org|dev|app|top|xyz|cc|co|me|tech|site|pro|vip|us|hk|jp))+$/;

/** 域名主体：去掉 www/api 等前缀和 .com/.cn 等后缀，免得搜「com」「api」全命中。 */
export function domainBody(domain: string): string {
  return domain.replace(DOMAIN_PREFIXES, '').replace(DOMAIN_SUFFIXES, '');
}

/** 每个词都要出现；带点的词（「z.ai」）也可以命中完整域名。 */
function fieldsMatch(query: string, texts: string[], domains: string[] = []): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const haystack = texts.join(' ').toLowerCase();
  const hosts = domains.filter(Boolean).map(domain => domain.toLowerCase());
  return needle
    .split(/\s+/)
    .every(part => part.length > 0 && (haystack.includes(part) || (part.includes('.') && hosts.some(host => host.includes(part)))));
}

export function presetMatches(entry: PresetEntry, query: string): boolean {
  const domain = presetDomain(entry.preset);
  return fieldsMatch(
    query,
    [presetDisplayName(entry.preset), entry.preset.name, domainBody(domain), PRESET_SEARCH_ALIASES[entry.preset.name] ?? ''],
    [domain],
  );
}

/** 第 1 步的一行：一个预设，或者同一家的几个版本（按预设文件里的顺序）。 */
export interface PresetRowItem {
  key: string;
  family?: PresetFamilyId;
  versions: PresetEntry[];
}

/** 把同一 `family` 的预设合成一行；只剩一个版本的照旧单独一行。 */
export function groupPresetRows(entries: PresetEntry[]): PresetRowItem[] {
  const byFamily = new Map<PresetFamilyId, PresetEntry[]>();
  for (const entry of entries) {
    const family = entry.preset.family;
    if (family) byFamily.set(family, [...(byFamily.get(family) ?? []), entry]);
  }
  const rows: PresetRowItem[] = [];
  const done = new Set<PresetFamilyId>();
  for (const entry of entries) {
    const family = entry.preset.family;
    const versions = family ? byFamily.get(family) : undefined;
    if (family && versions && versions.length > 1) {
      if (done.has(family)) continue;
      done.add(family);
      rows.push({ key: `family:${family}`, family, versions: sortFamilyVersions(family, versions) });
    } else {
      rows.push({ key: entry.id, versions: [entry] });
    }
  }
  return rows;
}

/** 选中的预设所在的那一家（含它自己）；没有别的版本时只有它自己。 */
export function presetVersions(entries: PresetEntry[], entry: PresetEntry): PresetEntry[] {
  const family = entry.preset.family;
  if (!family) return [entry];
  const versions = entries.filter(item => item.preset.family === family);
  return versions.length > 1 ? sortFamilyVersions(family, versions) : [entry];
}

/** 排版本：先按套餐（PRESET_FAMILIES.planOrder），同一套餐再按地区（先国内后海外）。 */
function sortFamilyVersions(family: PresetFamilyId, versions: PresetEntry[]): PresetEntry[] {
  const listed: readonly string[] = (PRESET_FAMILIES[family] as PresetFamilyInfo | undefined)?.planOrder ?? [];
  const plans: string[] = [...listed];
  for (const entry of versions) {
    const plan = entry.preset.planKey;
    if (plan && !plans.includes(plan)) plans.push(plan);
  }
  const planRank = (entry: PresetEntry) => {
    const plan = entry.preset.planKey;
    return plan ? plans.indexOf(plan) : plans.length;
  };
  const regionRank = (entry: PresetEntry) => {
    const region = entry.preset.regionKey;
    return region ? PRESET_REGION_KEYS.indexOf(region) : -1;
  };
  return [...versions].sort((a, b) => planRank(a) - planRank(b) || regionRank(a) - regionRank(b));
}

export function familyDisplayName(family: PresetFamilyId): string {
  const info = PRESET_FAMILIES[family] as PresetFamilyInfo | undefined;
  // 家族名 nameKey 优先走中文映射（cc presetGroups.ts:208-211：nameKey ? t(nameKey) : name），
  // 行名与预设条标题随之显示「火山引擎」「腾讯云」
  const translated = info?.nameKey ? translatePresetNameKey(info.nameKey) : undefined;
  return translated ?? info?.name ?? family;
}

export function presetRowName(row: PresetRowItem): string {
  return row.family ? familyDisplayName(row.family) : presetDisplayName(row.versions[0]!.preset);
}

export function presetPlanLabel(plan: PresetPlanKey): string {
  return PROXY_UI_TEXT.presetPlans[plan] ?? plan;
}

export function presetRegionLabel(region: PresetRegionKey): string {
  return PROXY_UI_TEXT.presetRegions[region] ?? region;
}

/** 版本标签「套餐 · 地区」；两个都没写的用域名。 */
export function presetVersionLabel(entry: PresetEntry): string {
  const { planKey, regionKey } = entry.preset;
  const parts = [planKey ? presetPlanLabel(planKey) : '', regionKey ? presetRegionLabel(regionKey) : ''].filter(Boolean);
  if (parts.length > 0) return parts.join(' · ');
  return presetDomain(entry.preset) || presetDisplayName(entry.preset);
}

/**
 * 第 2 步怎么选版本（presetVersionLayout 原样移植）：
 * - `single`：版本只在一个维度上不同 → 一个分段控件；
 * - `grid`：套餐 × 地区成完整网格 → 套餐、地区各一个分段控件；
 * - `list`：其余 → 下拉。
 */
export type PresetVersionLayout =
  | { kind: 'single'; dimension: 'plan' | 'region' | null }
  | { kind: 'grid'; plans: PresetPlanKey[]; regions: PresetRegionKey[] }
  | { kind: 'list' };

function distinct<T>(values: T[]): T[] {
  return values.filter((value, index) => values.indexOf(value) === index);
}

/** `versions` 需已排好序（presetVersions / groupPresetRows 的结果）。 */
export function presetVersionLayout(versions: PresetEntry[]): PresetVersionLayout {
  const planOf = versions.map(entry => entry.preset.planKey);
  const regionOf = versions.map(entry => entry.preset.regionKey);
  const plans = distinct(planOf);
  const regions = distinct(regionOf);
  const unique = (values: unknown[]) => distinct(values).length === versions.length;

  if (plans.length > 1 && regions.length > 1) {
    const complete =
      !plans.includes(undefined) &&
      !regions.includes(undefined) &&
      plans.length * regions.length === versions.length &&
      unique(planOf.map((plan, i) => `${plan}|${regionOf[i]}`));
    if (!complete) return { kind: 'list' };
    return {
      kind: 'grid',
      plans: plans as PresetPlanKey[],
      regions: [...(regions as PresetRegionKey[])].sort((a, b) => PRESET_REGION_KEYS.indexOf(a) - PRESET_REGION_KEYS.indexOf(b)),
    };
  }
  if (plans.length > 1) {
    return !plans.includes(undefined) && unique(planOf) ? { kind: 'single', dimension: 'plan' } : { kind: 'list' };
  }
  if (regions.length > 1) {
    return !regions.includes(undefined) && unique(regionOf) ? { kind: 'single', dimension: 'region' } : { kind: 'list' };
  }
  // 两维都没变化：靠域名区分（SudoCode）；连域名都一样就只能下拉
  return unique(versions.map(entry => presetDomain(entry.preset))) ? { kind: 'single', dimension: null } : { kind: 'list' };
}

/** 分段控件按钮上的字：只写变化的那一维。 */
export function presetVersionShortLabel(entry: PresetEntry, dimension: 'plan' | 'region' | null): string {
  const { planKey, regionKey } = entry.preset;
  if (dimension === 'plan' && planKey) return presetPlanLabel(planKey);
  if (dimension === 'region' && regionKey) return presetRegionLabel(regionKey);
  return presetVersionLabel(entry);
}

/**
 * 搜索一行。返回 null 表示不匹配；`versions` 是命中的版本下标，空数组表示整家命中。
 * 顺序照画板：家名 / 主域名命中算整家；否则逐个版本比版本名、版本标签和它自己的域名；
 * 都没中再看别名，算整家。
 */
export function matchPresetRow(row: PresetRowItem, query: string): { versions: number[] } | null {
  if (!query.trim()) return { versions: [] };
  if (!row.family) {
    return presetMatches(row.versions[0]!, query) ? { versions: [] } : null;
  }
  const mainDomain = presetDomain(row.versions[0]!.preset);
  if (fieldsMatch(query, [familyDisplayName(row.family), domainBody(mainDomain)], [mainDomain])) return { versions: [] };
  const hits: number[] = [];
  row.versions.forEach((entry, index) => {
    const domain = presetDomain(entry.preset);
    const ownDomain = domain && domain !== mainDomain ? domain : '';
    if (
      fieldsMatch(query, [presetDisplayName(entry.preset), entry.preset.name, presetVersionLabel(entry), domainBody(ownDomain)], [ownDomain])
    ) {
      hits.push(index);
    }
  });
  if (hits.length > 0) return { versions: hits };
  return row.versions.some(entry => presetMatches(entry, query)) ? { versions: [] } : null;
}

/** 一行的分类：合成的行看第一个版本（同一家的版本分类一致）。 */
export function presetRowGroup(row: PresetRowItem): PresetGroup {
  return presetGroup(row.versions[0]!.preset);
}

/** 「全部」按左侧分类分段，段内保持传入的顺序（已按名称排）；空段不出现。 */
export function sectionPresetRows<T extends { row: PresetRowItem }>(items: T[]): { group: PresetGroup; items: T[] }[] {
  return PRESET_GROUP_ORDER.map(group => ({
    group,
    items: items.filter(item => presetRowGroup(item.row) === group),
  })).filter(section => section.items.length > 0);
}

// ─── 按名称排：中文名按拼音首字母插进字母序（火山引擎排在 H）────────────────

const collator = new Intl.Collator(['zh-Hans-u-co-pinyin', 'en'], { sensitivity: 'base', numeric: true });
const PINYIN_LETTERS = 'abcdefghjklmnopqrstwxyz';
const PINYIN_BOUNDARIES = '阿八嚓哒妸发旮哈讥咔垃痳拏噢妑七呥扨它穵夕丫帀';
const HAN = /[㐀-鿿]/;

function sortKey(name: string): string {
  const first = name.charAt(0);
  if (!HAN.test(first)) return name.toLowerCase();
  let letter = 'z';
  for (let i = PINYIN_BOUNDARIES.length - 1; i >= 0; i -= 1) {
    if (collator.compare(PINYIN_BOUNDARIES[i]!, first) <= 0) {
      letter = PINYIN_LETTERS[i]!;
      break;
    }
  }
  return `${letter}${name}`;
}

function sortByName<T>(items: T[], nameOf: (item: T) => string, weightOf: (item: T) => number): T[] {
  return items
    .map(item => ({ item, weight: weightOf(item), key: sortKey(nameOf(item)) }))
    .sort((a, b) => a.weight - b.weight || collator.compare(a.key, b.key))
    .map(({ item }) => item);
}

/** 排序权重见 `PRESET_SORT_WEIGHTS`；分段在排序之后，所以权重在各自分类里生效。 */
function presetSortWeight(preset: PresetEntry['preset']): number {
  return PRESET_SORT_WEIGHTS[preset.name] ?? 0;
}

export function sortPresetsByName(entries: PresetEntry[]): PresetEntry[] {
  return sortByName(entries, entry => presetDisplayName(entry.preset), entry => presetSortWeight(entry.preset));
}

export function sortPresetRowsByName<T extends { row: PresetRowItem }>(items: T[]): T[] {
  return sortByName(items, item => presetRowName(item.row), item => presetSortWeight(item.row.versions[0]!.preset));
}

/** 第 1 步的一行和搜索命中的版本下标（空 = 整家命中）。 */
export interface VisiblePresetRow {
  row: PresetRowItem;
  hits: number[];
}

/** 同一家的多个版本合成一行，再按名称排。 */
export function getVisiblePresetRows(entries: PresetEntry[], query: string): VisiblePresetRow[] {
  const found = groupPresetRows(entries).flatMap(row => {
    const match = matchPresetRow(row, query);
    return match ? [{ row, hits: match.versions }] : [];
  });
  return sortPresetRowsByName(found);
}

/** 预设需要经过路由才能用（托管 OAuth、要转换格式的）。 */
export function presetNeedsRouting(agent: AgentId, entry: PresetEntry): boolean {
  const p = entry.preset;
  const provider = {
    id: entry.id,
    name: p.name,
    settingsConfig: (p as { settingsConfig?: Record<string, unknown> }).settingsConfig ?? {},
    category: p.category as Provider['category'],
    meta: {
      ...(p.apiFormat ? { apiFormat: p.apiFormat as Provider['meta'] extends undefined ? never : NonNullable<Provider['meta']>['apiFormat'] } : {}),
      ...(p.providerType ? { providerType: p.providerType } : {}),
    },
  } as Provider;
  try {
    return providerNeedsRouting(agent, provider);
  } catch {
    return false;
  }
}

/** 合成的一行只有所有版本都要路由时才挂「需要路由」。 */
export function presetRowNeedsRouting(agent: AgentId, row: PresetRowItem): boolean {
  return row.versions.every(entry => presetNeedsRouting(agent, entry));
}

/** 账号登录类的副行：用哪家的账号登录。 */
export function loginAccountKey(agent: AgentId, preset: PresetEntry['preset']): 'github' | 'chatgpt' | 'xai' | 'google' | 'claude' {
  const type = preset.providerType;
  if (type === 'github_copilot') return 'github';
  if (type === 'codex_oauth') return 'chatgpt';
  if (type === 'xai_oauth') return 'xai';
  if (agent === 'codex') return 'chatgpt';
  if (agent === 'gemini') return 'google';
  return 'claude';
}

export const LOGIN_ACCOUNT_TEXT: Record<ReturnType<typeof loginAccountKey>, string> = {
  github: '用 GitHub 账号登录',
  chatgpt: '用 ChatGPT 账号登录',
  xai: '用 xAI 账号登录',
  google: '用 Google 账号登录',
  claude: '用 Claude 账号登录',
};

// ---------------------------------------------------------------------------
// 原生控件（Radix → 原生；lucide → 内联 SVG / 文本符号）
// ---------------------------------------------------------------------------

export function FieldLabel({ htmlFor, required, error, children, aside }: { htmlFor?: string | undefined; required?: boolean | undefined; /** 校验出错：标签变红（cc FormLabel error → text-destructive）。 */ error?: boolean | undefined; children: ReactNode; aside?: ReactNode | undefined }): ReactNode {
  return (
    <div className={styles.fieldLabelRow}>
      <label htmlFor={htmlFor} className={joinClasses(styles.fieldLabel, error && styles.fieldLabelError)}>
        {children}
        {required && <span className={styles.fieldRequired} aria-hidden="true">*</span>}
      </label>
      {aside}
    </div>
  );
}

export function TextField({
  id,
  label,
  value,
  onChange,
  placeholder,
  required,
  ariaRequired,
  error,
  disabled,
  type = 'text',
  hint,
  ariaInvalid,
  maxLength,
  aside,
}: {
  id: string;
  label?: string | undefined;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string | undefined;
  required?: boolean | undefined;
  /** 只标读屏与星号、不设原生 required（软校验不被浏览器气泡抢先）。 */
  ariaRequired?: boolean | undefined;
  /** 字段校验错误：标签变红 + 输入框红描边 + 下方 14px 红字（cc FormMessage 落位）。 */
  error?: string | undefined;
  disabled?: boolean | undefined;
  type?: 'text' | 'password' | 'url' | undefined;
  hint?: ReactNode | undefined;
  ariaInvalid?: boolean | undefined;
  maxLength?: number | undefined;
  /** 标签行右侧 / 输入框旁的动作（如「多端点测速」按钮）。 */
  aside?: ReactNode | undefined;
}): ReactNode {
  // IME 安全输入（cc-switch ime-safe-input 语义）：中文组合期间草稿留在本地，
  // compositionend / blur 才提交，父级重渲染不会打断组合区间；父级存原值、转换放 normalize。
  const invalid = ariaInvalid || Boolean(error);
  const input = (
    <ImeSafeInput
      id={id}
      type={type}
      value={value}
      onValueChange={onChange}
      placeholder={placeholder}
      disabled={disabled}
      required={required}
      ariaRequired={ariaRequired}
      ariaInvalid={invalid}
      ariaLabel={label ? undefined : id}
      maxLength={maxLength}
    />
  );
  if (!label) {
    return aside ? (
      <div className={styles.inlineGroup}>
        <div className={styles.inlineGrow}>{input}</div>
        {aside}
      </div>
    ) : (
      input
    );
  }
  return (
    <div className={styles.field}>
      <FieldLabel htmlFor={id} required={required || ariaRequired} error={Boolean(error)} aside={aside}>
        {label}
      </FieldLabel>
      {input}
      {hint && <p className={styles.fieldHint}>{hint}</p>}
      {error && (
        <p role="alert" className={styles.fieldErrorText}>
          {error}
        </p>
      )}
    </div>
  );
}

export function TextAreaField({
  id,
  label,
  value,
  onChange,
  rows = 3,
  placeholder,
  hint,
}: {
  id: string;
  label?: string | undefined;
  value: string;
  onChange: (value: string) => void;
  rows?: number | undefined;
  placeholder?: string | undefined;
  hint?: ReactNode | undefined;
}): ReactNode {
  const area = (
    <textarea
      id={id}
      value={value}
      rows={rows}
      placeholder={placeholder}
      onChange={event => onChange(event.target.value)}
      className={joinClasses(styles.textInput, styles.textArea)}
    />
  );
  if (!label) return area;
  return (
    <div className={styles.field}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {area}
      {hint && <p className={styles.fieldHint}>{hint}</p>}
    </div>
  );
}

export function ChoiceField({
  id,
  label,
  value,
  options,
  onChange,
  disabled,
  ariaLabel,
}: {
  id?: string | undefined;
  label?: string | undefined;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  disabled?: boolean | undefined;
  ariaLabel?: string | undefined;
}): ReactNode {
  const select = (
    <select id={id} value={value} disabled={disabled} aria-label={ariaLabel ?? label} className={styles.selectInput} onChange={event => onChange(event.target.value)}>
      {options.map(option => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
  if (!label) return select;
  return (
    <div className={styles.field}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {select}
    </div>
  );
}

/**
 * 布尔项（cc-switch 所有布尔项走轨道开关）：label + Switch + 可选说明卡。
 * 说明文案走 HelpTip 说明卡（不再是 title 兜底的「?」描边圆）。
 */
export function ToggleField({
  id,
  label,
  checked,
  onChange,
  disabled,
  hint,
}: {
  id: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean | undefined;
  hint?: string | undefined;
}): ReactNode {
  return (
    <div className={styles.toggleField}>
      <label className={styles.toggleRow} htmlFor={id}>
        <Switch id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} ariaLabel={label} />
        <span>{label}</span>
        {hint && <HelpTip title={label}>{hint}</HelpTip>}
      </label>
    </div>
  );
}

/**
 * 图标按钮的悬停包装（ProviderCardActions.IconAction 语义）：纯图标按钮报名走 HoverTip
 * 反色胶囊（0 延迟、键盘聚焦也显示）；有禁用原因时改走 DisabledReason——按钮换成
 * aria-disabled 可聚焦态，悬停 / 聚焦弹说明卡报原因（cc-switch 双轨语义）。
 */
export function HoverIcon({ tip, disabledReason, children }: { tip: string; disabledReason?: string | undefined; children: ReactElement<{ onClick?: React.MouseEventHandler; 'aria-disabled'?: boolean | 'true' | 'false'; 'aria-describedby'?: string; disabled?: boolean; className?: string; 'aria-label'?: string }> }): ReactNode {
  if (disabledReason) return <DisabledReason reason={disabledReason}>{children}</DisabledReason>;
  return <HoverTip content={tip}>{children}</HoverTip>;
}

export function ChipBadge({ chip }: { chip: CardChip }): ReactNode {
  return (
    <span title={chip.title} className={joinClasses(styles.chip, styles[`chip_${chip.tone}`], chip.title && styles.chipHelp)}>
      {chip.label}
    </span>
  );
}

/** 通知条的语气（cc-switch NoticeTone 裁剪到 aork 的模式色：无 stack、无 info——
 * 「提示」并入 neutral = bg-subtle 底 + fg-2 图标）。 */
export type NoticeTone = 'neutral' | 'warning' | 'danger' | 'direct' | 'route';

/** 通知条左侧的语气图标（lucide → 内联 SVG，strokeWidth 1.5）。 */
function NoticeGlyph({ tone }: { tone: NoticeTone }): ReactNode {
  const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
  if (tone === 'warning') {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
        <path d="M10.3 3.9 1.9 18a2 2 0 0 0 1.7 3h16.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
        <path d="M12 9v4M12 17h.01" />
      </svg>
    );
  }
  if (tone === 'danger') {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
        <circle cx="12" cy="12" r="10" />
        <path d="M12 8v4M12 16h.01" />
      </svg>
    );
  }
  if (tone === 'route') {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
        <circle cx="6" cy="19" r="2.5" />
        <circle cx="18" cy="5" r="2.5" />
        <path d="M8.5 19h5a4 4 0 0 0 4-4v-1.5M15.5 5h-5a4 4 0 0 0-4 4v1.5" />
      </svg>
    );
  }
  // neutral / direct：Info 圆形
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4M12 8h.01" />
    </svg>
  );
}

export function Notice({
  tone = 'neutral',
  title,
  children,
  actions,
  onDismiss,
  dismissLabel = '关闭通知',
}: {
  tone?: NoticeTone | undefined;
  title: string;
  children?: ReactNode | undefined;
  actions?: ReactNode | undefined;
  /** 传入即可关闭（右上角 ×）。 */
  onDismiss?: (() => void) | undefined;
  dismissLabel?: string | undefined;
}): ReactNode {
  return (
    <div className={joinClasses(styles.notice, styles[`notice_${tone}`])} role="status">
      <span className={joinClasses(styles.noticeGlyph, styles[`noticeGlyph_${tone}`])} aria-hidden="true">
        <NoticeGlyph tone={tone} />
      </span>
      <div className={styles.noticeBody}>
        <p className={styles.noticeTitle}>{title}</p>
        {children && <div className={styles.noticeChildren}>{children}</div>}
      </div>
      {actions && <div className={styles.noticeActions}>{actions}</div>}
      {onDismiss && (
        <button type="button" className={styles.noticeDismiss} aria-label={dismissLabel} onClick={onDismiss}>
          ×
        </button>
      )}
    </div>
  );
}

/** 确认框语气（cc-switch dialog variant；'stack' 为聚合一期类型预留）。 */
export type DialogVariant = 'neutral' | 'direct' | 'route' | 'stack' | 'info' | 'danger';

export interface ConfirmDialogState {
  open: boolean;
  variant?: DialogVariant | undefined;
  title: string;
  message: ReactNode;
  /** 确认键内容；可带 ReactNode（忙时的旋转图标等，文字不变——dialog-visual）。 */
  confirmText: ReactNode;
  cancelText?: string | undefined;
  /** 勾选状态经 onConfirm 回传（未渲染勾选框时回传 false）。 */
  onConfirm: (checkboxChecked: boolean) => void | Promise<void>;
  onCancel: () => void;
  /** 中性第三键（「仍然直连切换」等不关框语义的旁路动作）。 */
  extraAction?: { label: string; onSelect: () => void } | undefined;
  /** 可选勾选项：提供 label 即显示（cc-switch ConfirmDialog 的 checkboxLabel 语义）。 */
  checkboxLabel?: string | undefined;
  checkboxDefaultChecked?: boolean | undefined;
}

/** 确认框标题行的语气图标：danger = 20px 红色三角（AlertTriangle）；其余 = Info 圆。 */
function ConfirmDialogGlyph({ variant }: { variant: DialogVariant }): ReactNode {
  const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
  if (variant === 'danger') {
    return (
      <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
        <path d="M10.3 3.9 1.9 18a2 2 0 0 0 1.7 3h16.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
        <path d="M12 9v4M12 17h.01" />
      </svg>
    );
  }
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4M12 8h.01" />
    </svg>
  );
}

/** 原生 dialog 确认框（Radix Dialog → 原生 dialog；Esc / 点击背板 = 取消）。
 * 关闭反向动画：open→false 时先挂 data-closing 播 200ms 淡出缩小，再真正 close()。 */
export function ConfirmDialog(state: ConfirmDialogState): ReactNode {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [closing, setClosing] = useState(false);
  const [checkboxChecked, setCheckboxChecked] = useState(state.checkboxDefaultChecked ?? false);
  useEffect(() => {
    if (state.open) setCheckboxChecked(state.checkboxDefaultChecked ?? false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只随 open / 默认值重置
  }, [state.open, state.checkboxDefaultChecked]);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (state.open) {
      setClosing(false);
      if (!dialog.open) dialog.showModal();
      return;
    }
    if (!dialog.open) return;
    setClosing(true);
    const timer = window.setTimeout(() => {
      dialog.close();
      setClosing(false);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [state.open]);
  if (!state.open && !closing) return null;
  const variant = state.variant ?? 'info';
  return (
    <dialog
      ref={ref}
      // 挂在 .agentProxyPage 之外时（UnsavedLeaveHost）读不到令牌：对话框根自带一份
      className={joinClasses(styles.dialog, styles.apScope)}
      data-closing={closing || undefined}
      onKeyDown={event => {
        // ESC 已被确认框消费（原生 dialog 的 cancel 负责关框）：拦下冒泡，
        // 别让底下挂着 ESC 监听的面板（供应商表单、测速面板）跟着关。
        if (event.key === 'Escape') event.stopPropagation();
      }}
      onCancel={event => {
        event.preventDefault();
        if (!busy && !closing) state.onCancel();
      }}
    >
      <div className={styles.dialogCard}>
        <div className={styles.dialogTitleRow}>
          <span className={joinClasses(styles.dialogTitleIcon, variant === 'danger' && styles.dialogTitleIconDanger)} aria-hidden="true">
            <ConfirmDialogGlyph variant={variant} />
          </span>
          <h2 className={styles.dialogTitle}>{state.title}</h2>
        </div>
        <div className={styles.dialogBody}>{state.message}</div>
        {state.checkboxLabel && (
          <label className={styles.dialogCheckboxRow}>
            <Checkbox checked={checkboxChecked} disabled={busy} onCheckedChange={setCheckboxChecked} ariaLabel={state.checkboxLabel} />
            <span>{state.checkboxLabel}</span>
          </label>
        )}
        <div className={styles.dialogActions}>
          {/* 取消键 autoFocus（cc-switch ModeDialog：确认框打开焦点在取消上，防误触确认） */}
          <button type="button" autoFocus className={styles.buttonNeutral} disabled={busy} onClick={() => !busy && state.onCancel()}>
            {state.cancelText ?? '取消'}
          </button>
          {state.extraAction && (
            <button
              type="button"
              className={styles.buttonNeutral}
              disabled={busy}
              onClick={() => {
                if (busy) return;
                state.onCancel();
                state.extraAction?.onSelect();
              }}
            >
              {state.extraAction.label}
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            className={joinClasses(styles.buttonPrimary, variant === 'danger' && styles.buttonDanger, variant === 'route' && styles.buttonRoute, variant === 'direct' && styles.buttonDirect, variant === 'stack' && styles.buttonStack)}
            onClick={() => {
              setBusy(true);
              // 未渲染勾选框时不得回传 defaultChecked 残留值（cc-switch 同注释语义）
              void Promise.resolve(state.onConfirm(state.checkboxLabel ? checkboxChecked : false)).finally(() => setBusy(false));
            }}
          >
            {state.confirmText}
          </button>
        </div>
      </div>
    </dialog>
  );
}

export interface MenuTriggerRenderProps {
  open: boolean;
  toggle: () => void;
  close: () => void;
}

/** 进出场动画锁（cc-switch overlay-animation-guard 等价）：开合后 200ms 内忽略再次触发，
 * 防止动画期间的双击把弹层一开一关闪一下。 */
function useAnimationLock(): { isTransitioning: () => boolean; beginTransition: () => void } {
  const transitioningRef = useRef(false);
  const timerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => { if (timerRef.current !== undefined) window.clearTimeout(timerRef.current); }, []);
  return {
    isTransitioning: () => transitioningRef.current,
    beginTransition: () => {
      transitioningRef.current = true;
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        transitioningRef.current = false;
        timerRef.current = undefined;
      }, 200);
    },
  };
}

/**
 * 原生 details/summary 菜单（Radix DropdownMenu → 原生；role=menu）。
 * 内容由调用方渲染（菜单项列表），点选项后调用 close 收起；
 * 键盘：↑/↓/Home/End 在菜单项间移动焦点（禁用项保留焦点读原因），Esc 关闭；
 * 贴边溢出视口时自动换对齐方向。
 */
export function DropdownMenu({
  label,
  ariaLabel,
  children,
  align = 'end',
}: {
  label: ReactNode;
  ariaLabel: string;
  children: (props: MenuTriggerRenderProps) => ReactNode;
  align?: 'start' | 'end' | undefined;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const [effectiveAlign, setEffectiveAlign] = useState<'start' | 'end'>(align);
  const rootRef = useRef<HTMLDetailsElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const lock = useAnimationLock();
  useEffect(() => {
    if (!open) return;
    const onDocClick = (event: MouseEvent) => {
      if (rootRef.current && event.target instanceof Node && !rootRef.current.contains(event.target)) closeMenu();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // ESC 被下拉消费：拦下冒泡，别让外层的面板（表单、全屏面板）跟着关
        event.stopPropagation();
        closeMenu();
      }
    };
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- closeMenu 是稳定的 setState 组合
  }, [open]);

  const closeMenu = () => {
    setOpen(false);
    lock.beginTransition();
  };
  const toggleMenu = () => {
    if (lock.isTransitioning()) return;
    lock.beginTransition();
    setOpen(previous => !previous);
    if (open) setEffectiveAlign(align);
  };

  // 打开后量一次：菜单超出视口（右对齐溢出左边 / 左对齐溢出右边）就换对齐方向；焦点落到第一项。
  useLayoutEffect(() => {
    if (!open) return;
    const content = contentRef.current;
    if (!content) return;
    const rect = content.getBoundingClientRect();
    if (effectiveAlign === 'end' && rect.left < 0) setEffectiveAlign('start');
    else if (effectiveAlign === 'start' && rect.right > window.innerWidth) setEffectiveAlign('end');
    const first = content.querySelector<HTMLElement>('[role="menuitem"]');
    first?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在打开时量一次
  }, [open]);

  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const container = contentRef.current;
    if (!container) return;
    const items = [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    if (items.length === 0) return;
    const currentIndex = items.findIndex(item => item === document.activeElement);
    let next = -1;
    if (event.key === 'ArrowDown') next = currentIndex < 0 ? 0 : Math.min(currentIndex + 1, items.length - 1);
    else if (event.key === 'ArrowUp') next = currentIndex < 0 ? items.length - 1 : Math.max(currentIndex - 1, 0);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = items.length - 1;
    if (next >= 0) {
      event.preventDefault();
      items[next]?.focus({ preventScroll: true });
    }
  };

  return (
    <details ref={rootRef} className={joinClasses(styles.menu, styles[`menu_${effectiveAlign}`])} open={open}>
      <summary
        role="button"
        aria-haspopup="menu"
        aria-label={ariaLabel}
        aria-expanded={open}
        className={styles.menuTrigger}
        onClick={event => {
          event.preventDefault();
          toggleMenu();
        }}
      >
        {label}
      </summary>
      {open && (
        <div ref={contentRef} role="menu" className={styles.menuContent} onKeyDown={onMenuKeyDown} onClick={() => closeMenu()}>
          {children({ open, toggle: toggleMenu, close: closeMenu })}
        </div>
      )}
    </details>
  );
}

export function MenuItem({ item }: { item: CardMenuItem & { detail?: string | undefined } }): ReactNode {
  const danger = item.danger === true;
  const disabled = Boolean(item.disabledReason) || Boolean(item.disabled);
  return (
    <button
      type="button"
      role="menuitem"
      aria-disabled={disabled || undefined}
      className={joinClasses(styles.menuItem, danger && styles.menuItemDanger)}
      onClick={event => {
        // 禁用项不摘焦点（读屏 Tab 过来还能读到第二行的原因），点击原地吞掉、不冒泡关菜单
        if (disabled) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        item.onSelect();
      }}
    >
      <span className={styles.menuItemLabelRow}>
        {item.busy && <Spinner size={14} label="检测中" />}
        <span className={styles.menuItemLabel}>{item.label}</span>
      </span>
      {item.disabledReason && <span className={styles.menuItemReason}>{item.disabledReason}</span>}
      {'detail' in item && item.detail && !item.disabledReason && <span className={styles.menuItemReason}>{item.detail}</span>}
    </button>
  );
}

// ─── 模式页签集合（按 Agent 能力；cc-switch SwitchModePanel.modesFor 同规则）──────

export type ProxyMode = 'direct' | 'route' | 'stack';

/** 页签集合按能力表：claude、codex=[直连,路由,聚合]，gemini 无聚合整格不画。
 * 聚合引擎落地前，claude/codex 的第三格保留为可见禁用（悬停「聚合模式暂未提供」）。 */
export function modesForAgent(agent: AgentId): ProxyMode[] {
  return agent === 'gemini' ? ['direct', 'route'] : ['direct', 'route', 'stack'];
}

/** 模式页签的 14px 图标（lucide Plug / Route / Layers → 内联 SVG）。 */
function ModeGlyph({ mode }: { mode: ProxyMode }): ReactNode {
  const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
  if (mode === 'route') {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
        <circle cx="6" cy="19" r="2.5" />
        <circle cx="18" cy="5" r="2.5" />
        <path d="M8.5 19h5a4 4 0 0 0 4-4v-1.5M15.5 5h-5a4 4 0 0 0-4 4v1.5" />
      </svg>
    );
  }
  if (mode === 'stack') {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
        <path d="m12 2 8.5 4.7L12 11.4 3.5 6.7 12 2Z" />
        <path d="m3.5 12.2 8.5 4.7 8.5-4.7" />
        <path d="m3.5 17 8.5 4.7L20.5 17" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" {...stroke}>
      <path d="M12 22v-5" />
      <path d="M9 8V2M15 8V2" />
      <path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />
    </svg>
  );
}

/**
 * 模式页签组（cc-switch ModeTabs 裁剪）：36 高分段轨道 + 白底凸起滑块只给正在看的那格；
 * 生效的那格只用模式色文字和圆点，不铺底。文字色三分支同 cc：生效格模式色 → 正在看的格
 * 主文字色 → 其余次级色。页签间距 / 内边距走 .modeTabs（cc 自己的一组类）。聚合格在引擎
 * 落地前为可见禁用（悬停说明）。
 * 故障转移开关 / 搜索槽 / 齿轮由页面层的模式行编排（不在本组件内）。
 */
export function ModeTabs({
  agent,
  active,
  view,
  onView,
}: {
  agent: AgentId;
  active: 'direct' | 'route';
  view: 'direct' | 'route';
  onView: (view: 'direct' | 'route') => void;
}): ReactNode {
  const modes = modesForAgent(agent);
  const indicator = useSlidingIndicator<HTMLDivElement>('[aria-pressed="true"]', view);
  return (
    <div ref={indicator.ref} role="group" aria-label="连接模式" className={joinClasses(styles.segmented, styles.segmentedMd, styles.modeTabs)}>
      <SegmentThumb rect={indicator.rect} animate={indicator.animate} className={styles.segmentedThumbMd} />
      {modes.map(mode => {
        const isActive = mode === active;
        const selected = mode === view;
        const stackPlaceholder = mode === 'stack';
        return (
          <button
            key={mode}
            type="button"
            aria-pressed={selected}
            disabled={stackPlaceholder}
            title={stackPlaceholder ? '聚合模式暂未提供' : undefined}
            style={{ minWidth: 96 }}
            className={joinClasses(
              styles.segmentedItem,
              styles.segmentedItemMd,
              isActive ? styles[`modeSegment_${mode}`] : selected ? styles.segmentedItemSelected : undefined,
              (selected || isActive) && styles.modeSegmentBold,
            )}
            onClick={() => { if (!stackPlaceholder) onView(mode as 'direct' | 'route'); }}
          >
            <ModeGlyph mode={mode} />
            {stackPlaceholder ? '聚合' : PROXY_UI_TEXT.modeNames[mode]}
            {isActive && <span role="img" aria-label="生效中" className={joinClasses(styles.modeDot, styles[`modeDot_${mode}`])} />}
          </button>
        );
      })}
    </div>
  );
}

export function agentLabel(agent: AgentId): string {
  return AGENT_LABELS[agent];
}

// ─── ESC 关面板（cc-switch FullScreenPanel.tsx:110-144 同规则移植）──────────

/** 打开着的可被 ESC 关闭的面板层（供应商表单、测速面板……后开的在最上面）。 */
const escapePanelStack: object[] = [];

/**
 * ESC 关闭当前面板层。多层叠加时只最上层响应（同一目标上 stopPropagation
 * 拦不住别的监听，所以靠栈顶判断，一次 ESC 只退一层）；被子弹层（确认框、
 * 下拉）消费过（defaultPrevented / 已拦截冒泡）的不响应；焦点在
 * input/textarea/select/contenteditable 时不响应（让输入框自己处理）。
 * 在 window 冒泡阶段监听：让子弹层（React root / document 上的监听）先处理。
 */
export function useEscapePanel(open: boolean, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  useEffect(() => {
    if (!open) return;
    const entry = {};
    escapePanelStack.push(entry);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // 上面还叠着别的面板：交给最上面那层
      if (escapePanelStack[escapePanelStack.length - 1] !== entry) return;
      // 子组件（确认框、下拉等）如果已经消费了 ESC，就不要再关整个面板
      if (event.defaultPrevented) return;
      if (isTextEditableTarget(event.target instanceof Element ? event.target : null)) return;
      // 阻止事件继续冒泡，避免更外层的全局监听再关一次
      event.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown, false);
    return () => {
      window.removeEventListener('keydown', onKeyDown, false);
      const index = escapePanelStack.indexOf(entry);
      if (index >= 0) escapePanelStack.splice(index, 1);
    };
  }, [open]);
}

/** 全屏面板（FullScreenPanel → 原生覆盖层；测速面板 / 图标选择器用）。
 * 顶部条 = 左侧返回键 + 标题（cc FullScreenPanel 的 AppPageHeader leading
 * ChevronLeft 形态，不用右上角 ×）；关闭反向动画：open→false 时先挂
 * .fullScreenClosing 播 150ms 淡出缩小，再卸载。 */
export function FullScreenPanel({
  open,
  title,
  onClose,
  footer,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  footer?: ReactNode | undefined;
  children: ReactNode;
}): ReactNode {
  const [closing, setClosing] = useState(false);
  const everOpened = useRef(false);
  useEffect(() => {
    if (open) {
      everOpened.current = true;
      setClosing(false);
      return;
    }
    if (!everOpened.current) return;
    setClosing(true);
    const timer = window.setTimeout(() => {
      everOpened.current = false;
      setClosing(false);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [open]);
  useEscapePanel(open, onClose);
  if (!open && !closing) return null;
  return (
    <div className={joinClasses(styles.fullScreen, closing && styles.fullScreenClosing)} role="dialog" aria-modal="true" aria-label={title}>
      <div className={styles.fullScreenCard}>
        <header className={styles.fullScreenHeader}>
          <div className={styles.fullScreenTitleRow}>
            <button type="button" className={styles.fullScreenBackButton} aria-label="返回" onClick={onClose}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m15 18-6-6 6-6" />
              </svg>
            </button>
            <h2 className={styles.fullScreenTitle}>{title}</h2>
          </div>
        </header>
        <div className={styles.fullScreenBody}>{children}</div>
        {footer && <footer className={styles.fullScreenFooter}>{footer}</footer>}
      </div>
    </div>
  );
}

/** ⌘F/Ctrl+F 是否落在可编辑控件上（输入中不抢占搜索快捷键）。 */
export function isTextEditableTarget(target: Element | null): boolean {
  if (!target) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target instanceof HTMLElement && target.isContentEditable;
}

// ─── 未保存改动登记（cc-switch lib/unsavedChanges.ts 等价移植）──────────────
//
// 整页编辑器只盖住内容区，页面还能切走（切 Agent / 模式页签）；离开会卸载编辑器、
// 丢掉草稿。编辑器把「用户动过表单」登记在这里，导航入口离开前先问一句。

const dirtyEditors = new Set<object>();

/** 有任一编辑页登记了用户改动。 */
export function hasUnsavedChanges(): boolean {
  return dirtyEditors.size > 0;
}

/** 用户确认放弃后清空登记，随后的导航不再重复询问。 */
export function discardUnsavedChanges(): void {
  dirtyEditors.clear();
}

/** 这些控件被点一下就算改了：勾选、开关、单选、下拉选项、分段按钮；
 * 只切换显示的控件放 data-unsaved-ignore 里排除。 */
const EDIT_CONTROL_SELECTOR = ['[role="checkbox"]', '[role="switch"]', '[role="radio"]', '[role="option"]', '[role="menuitemcheckbox"]', '[role="menuitemradio"]', '[aria-pressed]', '[data-unsaved-edit]'].join(',');

/**
 * 挂到编辑器内容区：文字输入、原生选择变化、点到上面那些控件时登记为有未保存改动。
 * React 的合成事件沿组件树冒泡，渲染到 body 的下拉选项也能收到。
 * `enabled` 为 false 时不登记（例如新增供应商还在选预设步）。
 */
export function useUnsavedChangesTracker(enabled = true): {
  onInputCapture: FormEventHandler;
  onChangeCapture: FormEventHandler;
  onClickCapture: (event: ReactMouseEvent) => void;
} {
  const token = useRef({}).current;
  useEffect(() => {
    if (!enabled) dirtyEditors.delete(token);
    return () => {
      dirtyEditors.delete(token);
    };
  }, [enabled, token]);

  const markDirty = useCallback(() => {
    if (enabled) dirtyEditors.add(token);
  }, [enabled, token]);

  const onInputOrChangeCapture = useCallback(
    (event: SyntheticEvent) => {
      const target = event.target as Element | null;
      if (!target?.closest?.('[data-unsaved-ignore]')) markDirty();
    },
    [markDirty],
  );

  const onClickCapture = useCallback(
    (event: ReactMouseEvent) => {
      const target = event.target as Element | null;
      if (target?.closest?.(EDIT_CONTROL_SELECTOR) && !target.closest('[data-unsaved-ignore]')) markDirty();
    },
    [markDirty],
  );

  return {
    onInputCapture: onInputOrChangeCapture,
    onChangeCapture: onInputOrChangeCapture,
    onClickCapture,
  };
}

// ─── 未保存离开确认（cc App.tsx pendingLeave 等价：模块总线 + 宿主组件）──────

let pendingLeave: (() => void) | null = null;
const leaveGuardListeners = new Set<() => void>();

/**
 * 导航入口离开当前页前的统一闸口：有未保存改动时存下 proceed、弹确认框并返回 true
 * （调用方应就此打住）；没有改动直接放行并返回 false。
 */
export function confirmUnsavedLeave(proceed: () => void): boolean {
  if (!hasUnsavedChanges()) return false;
  pendingLeave = proceed;
  for (const listener of leaveGuardListeners) listener();
  return true;
}

/** 确认框宿主：页面根挂一次（client.tsx AgentProxyPage）。 */
export function UnsavedLeaveHost(): ReactNode {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const listener = () => setOpen(true);
    leaveGuardListeners.add(listener);
    return () => {
      leaveGuardListeners.delete(listener);
    };
  }, []);
  return (
    <ConfirmDialog
      open={open}
      variant="danger"
      title="有未保存的修改"
      message="离开后，当前编辑页里的修改不会保存。"
      confirmText="放弃修改并离开"
      cancelText="继续编辑"
      onConfirm={() => {
        setOpen(false);
        // 确认放弃后先清空登记，随后的导航（含编辑页卸载）不再重复询问
        discardUnsavedChanges();
        const proceed = pendingLeave;
        pendingLeave = null;
        proceed?.();
      }}
      onCancel={() => {
        setOpen(false);
        pendingLeave = null;
      }}
    />
  );
}

// ─── 编辑页面板（cc-switch FullScreenPanel 供应商新增/编辑形态裁剪）──────────
//
// 只盖住右栏内容区、左栏留着（cc FullScreenPanel：二级页 portal 进 <main id="content-area">
// 用 absolute 铺满它，侧栏留着）：调用方把右栏内容区元素经 contentArea 传入，面板按它此刻的
// 可见区域定位（useContentAreaInset）。宿主整页滚动、内容区常比视口高，不能照搬
// absolute inset: 0（底栏会落到视口外），所以面板仍 portal 在 body 上 fixed 定位，四边写成
// 行内 insets。没交 contentArea 时铺满视口；页面上真有 #content-area 时仍 portal 进它
// absolute 铺满。层级高于页面；页头(52) / 可滚动正文 / 底栏(56) 三段；打开期间引用计数锁
// body 滚动；无进出场动画（即时出现/消失）；ESC 关闭走 useEscapePanel（栈顶优先）。

const EDITOR_CONTENT_AREA_ID = 'content-area';

let bodyScrollLockCount = 0;
let bodyOverflowBeforeLock: string | null = null;
function lockBodyScroll(): void {
  if (bodyScrollLockCount === 0) {
    bodyOverflowBeforeLock = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  bodyScrollLockCount += 1;
}
function unlockBodyScroll(): void {
  bodyScrollLockCount = Math.max(0, bodyScrollLockCount - 1);
  if (bodyScrollLockCount === 0) {
    document.body.style.overflow = bodyOverflowBeforeLock ?? '';
    bodyOverflowBeforeLock = null;
  }
}

/** 内容区此刻占的四边（fixed 定位的 insets，px）。 */
interface ContentAreaInset {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/**
 * 右栏内容区此刻在视口里占的四边：横向取它自己的左右缘；纵向从它的可见顶铺到宿主滚动区的
 * 可见底（内容区随列表比滚动区高，滚到底也不在面板底下露出列表）。会裁剪的祖先
 * （overflow 不是 visible，如宿主设置层整页滚动的滚动容器）和视口一起收窄这块区域，
 * 祖先按客户区算，面板不压住滚动条。元素没排版（宽高为 0）时返回 undefined。
 */
function contentAreaInsetOf(contentArea: HTMLElement): ContentAreaInset | undefined {
  const rect = contentArea.getBoundingClientRect();
  let clipTop = 0;
  let clipLeft = 0;
  let clipRight = window.innerWidth;
  let clipBottom = window.innerHeight;
  for (let node = contentArea.parentElement; node && node !== document.body; node = node.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(node);
    if (overflowX === 'visible' && overflowY === 'visible') continue;
    const box = node.getBoundingClientRect();
    clipTop = Math.max(clipTop, box.top + node.clientTop);
    clipLeft = Math.max(clipLeft, box.left + node.clientLeft);
    clipRight = Math.min(clipRight, box.left + node.clientLeft + node.clientWidth);
    clipBottom = Math.min(clipBottom, box.top + node.clientTop + node.clientHeight);
  }
  // 取整到整像素：半像素的边会让面板里的文字和描边发虚（cc Dialog 的同款教训）
  const inset = {
    top: Math.round(Math.max(clipTop, rect.top)),
    left: Math.round(Math.max(clipLeft, rect.left)),
    right: window.innerWidth - Math.round(Math.min(clipRight, rect.right)),
    bottom: window.innerHeight - Math.round(clipBottom),
  };
  return inset.left + inset.right < window.innerWidth && inset.top + inset.bottom < window.innerHeight ? inset : undefined;
}

/** 内容区的四边，随窗口缩放、宿主滚动、内容区自身尺寸变化（左栏收起 / 展开）重量；
 * 打开时的第一次量在绘制前完成，面板不会先按整屏画一帧。 */
function useContentAreaInset(open: boolean, contentArea: HTMLElement | null | undefined): ContentAreaInset | undefined {
  const [inset, setInset] = useState<ContentAreaInset>();
  useLayoutEffect(() => {
    if (!open || !contentArea) return;
    const measure = () => setInset(previous => {
      const next = contentAreaInsetOf(contentArea);
      return next && previous && next.top === previous.top && next.right === previous.right && next.bottom === previous.bottom && next.left === previous.left ? previous : next;
    });
    measure();
    window.addEventListener('resize', measure);
    // 宿主滚动容器滚动（scroll 不冒泡，捕获阶段挂在 window 上才收得到）
    window.addEventListener('scroll', measure, true);
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(contentArea);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
      observer?.disconnect();
    };
  }, [open, contentArea]);
  return inset;
}

export interface EditorFullScreenPanelProps {
  open: boolean;
  title: string;
  /** 标题后的灰字（应用名）。 */
  subtitle?: string | undefined;
  /** 返回按钮的读屏文字与悬停提示，默认「返回」。 */
  backLabel?: string | undefined;
  onClose: () => void;
  /** 底栏内容（取消 / 添加·保存主按钮）。 */
  footer?: ReactNode | undefined;
  children: ReactNode;
  /** 内容区附加类（新增的选预设步传 styles.editorBodyFill：去内边距、选择器撑满）。 */
  contentClassName?: string | undefined;
  /** 登记「用户动过」的未保存跟踪（编辑页开；选预设步 / 非编辑页传 false）。 */
  trackUnsavedChanges?: boolean | undefined;
  /** 编辑页只盖住这个元素的可见区域，它外面的（左栏、宿主设置导航）留着——cc-switch
   * FullScreenPanel 只盖 <main id="content-area"> 的等价。不给则铺满视口。 */
  contentArea?: HTMLElement | null | undefined;
}

export function EditorFullScreenPanel({ open, title, subtitle, backLabel = '返回', onClose, footer, children, contentClassName, trackUnsavedChanges = false, contentArea }: EditorFullScreenPanelProps): ReactNode {
  // 面板关掉后组件可能还挂着：只在打开时登记，关掉即撤销（cc useUnsavedChangesTracker 同语义）
  const unsavedHandlers = useUnsavedChangesTracker(trackUnsavedChanges && open);
  // 打开期间引用计数锁 body 滚动，关闭/卸载即释放
  useEffect(() => {
    if (!open) return;
    lockBodyScroll();
    return unlockBodyScroll;
  }, [open]);
  const inset = useContentAreaInset(open, contentArea);
  useEscapePanel(open, onClose);
  if (!open) return null;
  // 兜底：页面自带 #content-area（cc 外壳形态）且调用方没交内容区 → portal 进它 absolute 铺满
  const fallbackHost = contentArea ? null : typeof document !== 'undefined' ? document.getElementById(EDITOR_CONTENT_AREA_ID) : null;
  return createPortal(
    // apScope：面板在 body 上，自己带一份 --ap-* 令牌与插件字体
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className={joinClasses(styles.editorPanel, styles.apScope, fallbackHost && styles.editorPanelHosted)}
      style={contentArea ? inset : undefined}
    >
      <header className={styles.editorHeader}>
        <HoverTip content={backLabel}>
          <button type="button" className={styles.editorBackButton} aria-label={backLabel} onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m15 18-6-6 6-6" />
            </svg>
          </button>
        </HoverTip>
        <h2 className={styles.editorTitle}>{title}</h2>
        {subtitle && <span className={styles.editorSubtitle}>{subtitle}</span>}
      </header>
      <div className={styles.editorBodyScroll}>
        <div className={joinClasses(styles.editorBodyContent, contentClassName)} {...unsavedHandlers}>
          {children}
        </div>
      </div>
      {footer && <footer className={styles.editorFooter}>{footer}</footer>}
    </div>,
    fallbackHost ?? document.body,
  );
}

// ---------------------------------------------------------------------------
// cc-switch 等价控件（无 Radix 的手写实现；颜色一律走 --aork-* 令牌）
// ---------------------------------------------------------------------------

/** 行内转圈图标（lucide Loader2 → 内联 SVG；「检测连通」检测中、测速中等处用）。 */
export function Spinner({ size = 14, label }: { size?: number | undefined; label?: string | undefined }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className={styles.spinner} role="img" aria-label={label ?? '加载中'}>
      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
    </svg>
  );
}

interface IndicatorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 分段控件 / 页签的滑块：量出选中项相对容器的位置，让一块绝对定位的凸起块从上一项滑过去。
 * 容器要 position: relative；第一次量完之前不加过渡，免得打开时从左上角飞进来；
 * 容器尺寸变化时用 ResizeObserver 重量。
 * （cc-switch sliding-indicator.tsx 原样移植；滑块挪 left/top 不用 transform，
 * 避免 WebKit 合成层把压在滑块上的按钮按整像素对齐、滑动首尾抖半个像素。）
 */
export function useSlidingIndicator<T extends HTMLElement>(selector: string, value: unknown) {
  const ref = useRef<T>(null);
  const [rect, setRect] = useState<IndicatorRect | null>(null);
  const [animate, setAnimate] = useState(false);

  useLayoutEffect(() => {
    const container = ref.current;
    if (!container) return;
    const measure = () => {
      const target = container.querySelector<HTMLElement>(selector);
      const next = target ? { x: target.offsetLeft, y: target.offsetTop, width: target.offsetWidth, height: target.offsetHeight } : null;
      setRect(previous =>
        previous && next && previous.x === next.x && previous.y === next.y && previous.width === next.width && previous.height === next.height ? previous : next,
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    for (const child of Array.from(container.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [selector, value]);

  useEffect(() => {
    if (!rect || animate) return;
    const frame = requestAnimationFrame(() => setAnimate(true));
    return () => cancelAnimationFrame(frame);
  }, [rect, animate]);

  return { ref, rect, animate };
}

/** 分段控件的白底凸起块，垫在选中项下面（按钮自己 relative、不画底色）。 */
function SegmentThumb({ rect, animate, className }: { rect: IndicatorRect | null; animate: boolean; className?: string | undefined }): ReactNode {
  if (!rect) return null;
  return <span aria-hidden="true" className={joinClasses(styles.segmentThumb, animate && styles.segmentThumbAnimate, className)} style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }} />;
}

export interface SegmentedItem<T extends string> {
  value: T;
  label: ReactNode;
  disabled?: boolean | undefined;
  /** 悬停说明（禁用原因 / 项信息）。 */
  title?: string | undefined;
}

export interface SegmentedControlProps<T extends string> {
  items: SegmentedItem<T>[];
  value: T;
  onValueChange: (value: T) => void;
  ariaLabel: string;
  /** md：36 高（模式 tab、子页面切换）；sm：28 高（面板里的小切换）。 */
  size?: 'md' | 'sm' | undefined;
  /** 每格最小宽（px）：Agent 页签与模式页签用 96（cc min-w-[96px]）；预设版本切换不传。 */
  itemMinWidth?: number | undefined;
  className?: string | undefined;
}

/**
 * 分段控件（cc-switch segmented-control.tsx 等价）：按钮组 + aria-pressed，不是 tablist。
 * 轨道 --aork-bg-subtle，内衬 3px；选中项 --aork-surface 凸起块 + 小阴影。
 */
export function SegmentedControl<T extends string>({ items, value, onValueChange, ariaLabel, size = 'md', itemMinWidth, className }: SegmentedControlProps<T>): ReactNode {
  const indicator = useSlidingIndicator<HTMLDivElement>('[aria-pressed="true"]', value);
  const sm = size === 'sm';
  return (
    <div ref={indicator.ref} role="group" aria-label={ariaLabel} className={joinClasses(styles.segmented, sm ? styles.segmentedSm : styles.segmentedMd, className)}>
      <SegmentThumb rect={indicator.rect} animate={indicator.animate} className={sm ? styles.segmentedThumbSm : styles.segmentedThumbMd} />
      {items.map(item => (
        <button
          key={item.value}
          type="button"
          aria-pressed={item.value === value}
          disabled={item.disabled}
          title={item.title}
          style={itemMinWidth === undefined ? undefined : { minWidth: itemMinWidth }}
          className={joinClasses(styles.segmentedItem, sm ? styles.segmentedItemSm : styles.segmentedItemMd, item.value === value && styles.segmentedItemSelected)}
          onClick={() => onValueChange(item.value)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

export interface SwitchProps {
  id?: string | undefined;
  /** default：30×18；sm：26×16（表格里成排的开关）。 */
  size?: 'default' | 'sm' | undefined;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean | undefined;
  ariaLabel: string;
}

/**
 * 开关（cc-switch switch.tsx 等价）：开 = 操作色轨道 + 反色圆点，关 = control-off 轨道 + 白圆点。
 * role="switch" 按钮实现（无 Radix），焦点环走 --aork-focus-ring。
 */
export function Switch({ id, size = 'default', checked, onCheckedChange, disabled, ariaLabel }: SwitchProps): ReactNode {
  return (
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      data-size={size}
      className={joinClasses(styles.switch, size === 'sm' && styles.switchSm)}
      onClick={() => onCheckedChange(!checked)}
    >
      <span className={styles.switchThumb} aria-hidden="true" />
    </button>
  );
}

export type CheckedState = boolean | 'indeterminate';

export interface CheckboxProps {
  id?: string | undefined;
  checked?: CheckedState | undefined;
  onCheckedChange?: ((checked: boolean) => void) | undefined;
  disabled?: boolean | undefined;
  ariaLabel?: string | undefined;
  className?: string | undefined;
}

/**
 * 勾选框（cc-switch ui-checkbox 等价）：16px、1.5px border-strong 描边、4px 圆角；
 * 选中 = 操作色底 + 反色勾（indeterminate = 横杠），原生 <input type="checkbox"> 加外观类。
 * 勾/横杠由相邻 .uiCheckboxMark 层用纯 CSS 绘制（见 proxy.module.css）：input 不支持伪元素，
 * 而 CSS 数据图 url() 会被构建闸门当作未注册共享依赖拒绝，不能走 background-image。
 */
export function Checkbox({ id, checked = false, onCheckedChange, disabled, ariaLabel, className }: CheckboxProps): ReactNode {
  const ref = useRef<HTMLInputElement>(null);
  const indeterminate = checked === 'indeterminate';
  useLayoutEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  });
  return (
    <span className={styles.uiCheckboxShell}>
      <input
        ref={ref}
        id={id}
        type="checkbox"
        checked={indeterminate ? false : checked}
        disabled={disabled}
        aria-checked={indeterminate ? 'mixed' : undefined}
        aria-label={ariaLabel}
        onChange={event => onCheckedChange?.(event.target.checked)}
        className={joinClasses(styles.uiCheckbox, className)}
      />
      <span aria-hidden className={styles.uiCheckboxMark} />
    </span>
  );
}

export interface SelectProps {
  id?: string | undefined;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  disabled?: boolean | undefined;
  ariaLabel?: string | undefined;
  /** 软必填语义：只挂 aria-required / required 表现由外层控制（不用原生校验弹泡）。 */
  ariaRequired?: boolean | undefined;
  className?: string | undefined;
}

/** 单个下拉控件（无标签壳；带标签的用 ChoiceField，两者同一套外观）。 */
export function Select({ id, value, options, onChange, disabled, ariaLabel, ariaRequired, className }: SelectProps): ReactNode {
  return (
    <select
      id={id}
      value={value}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-required={ariaRequired || undefined}
      className={joinClasses(styles.selectInput, className)}
      onChange={event => onChange(event.target.value)}
    >
      {options.map(option => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

/** 菜单里的分隔线（模式项 → 分隔 → 复制 → 检测连通 → 分隔 → 删除 这种结构用）。 */
export function MenuSeparator(): ReactNode {
  return <div className={styles.menuSeparator} role="separator" />;
}

// ─── 悬停提示（反色胶囊）与说明卡 ────────────────────────────────────────────

/**
 * 全局悬停提示：移上去立即显示反色胶囊（--aork-inverse-*），键盘聚焦（:focus-visible）同样显示。
 * 纯图标按钮一律用它报操作内容；按钮自己仍要有 aria-label。
 * 无 Radix 的 CSS 实现：胶囊画在 ::after 上，内容放 data-tip，所以 content 只收字符串；
 * 富文本提示用 HelpTip 的说明卡。文案末尾的「…」是菜单项「会弹出对话框」的约定，
 * 进了提示像被截断，去掉（cc-switch hover-tip 同款）。
 */
export function HoverTip({ content, children, side = 'bottom' }: { content?: string | undefined; children: ReactNode; side?: 'top' | 'bottom' | undefined }): ReactNode {
  if (content === undefined || content === null || content === '') return children;
  return (
    <span className={joinClasses(styles.hoverTip, side === 'top' && styles.hoverTipTop)} data-tip={content.replace(/\s*(…|\.{3})$/, '')}>
      {children}
    </span>
  );
}

/** 焦点是不是键盘带来的（Tab / 方向键）；浏览器不认 :focus-visible 时按键盘处理。 */
function isKeyboardFocus(element: HTMLElement): boolean {
  try {
    return element.matches(':focus-visible');
  } catch {
    return true;
  }
}

const HOVER_CARD_OPEN_DELAY = 300;
const HOVER_CARD_CLOSE_DELAY = 200;

/** 说明卡的开合状态机（cc-switch help-tip.tsx 的 useHoverCard 原样移植）。 */
function useHoverCard() {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  const clear = () => {
    if (timer.current !== undefined) {
      window.clearTimeout(timer.current);
      timer.current = undefined;
    }
  };

  useEffect(() => clear, []);

  const schedule = (next: boolean, delay: number) => {
    clear();
    timer.current = window.setTimeout(() => setOpen(next), delay);
  };

  return {
    open: open || pinned,
    pinned,
    onPointerEnter: () => {
      if (!pinned) schedule(true, HOVER_CARD_OPEN_DELAY);
    },
    onPointerLeave: () => {
      if (!pinned) schedule(false, HOVER_CARD_CLOSE_DELAY);
    },
    onFocus: (event: React.FocusEvent<HTMLElement>) => {
      if (!isKeyboardFocus(event.currentTarget)) return;
      clear();
      setOpen(true);
    },
    onBlur: () => {
      if (!pinned) {
        clear();
        setOpen(false);
      }
    },
    onClick: () => {
      clear();
      setPinned(value => !value);
      setOpen(true);
    },
    /** Esc / 点别处收起（固定态一并清掉）。 */
    onDismiss: () => {
      clear();
      setPinned(false);
      setOpen(false);
    },
  };
}

/** 打开时量一次锚点位置：卡片 fixed 定位在锚点下方（放不下就翻到上方），横向夹在视口内。 */
function HoverCardPanel({
  anchor,
  title,
  id,
  onPointerEnter,
  onPointerLeave,
  children,
}: {
  anchor: HTMLElement | null;
  title?: ReactNode | undefined;
  id?: string | undefined;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  children: ReactNode;
}): ReactNode {
  const [pos, setPos] = useState<{ top: number; left: number }>();
  useLayoutEffect(() => {
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(300, window.innerWidth - 16);
    const below = rect.bottom + 6;
    const flipped = below + 160 > window.innerHeight && rect.top - 6 - 160 > 0;
    const top = flipped ? Math.max(8, rect.top - 6 - 160) : below;
    const left = Math.min(Math.max(8, rect.left - 8), window.innerWidth - width - 8);
    setPos({ top, left });
  }, [anchor]);
  return createPortal(
    <div
      id={id}
      role="tooltip"
      className={joinClasses(styles.hoverCard, styles.apScope)}
      style={pos}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      {title && <span className={styles.hoverCardTitle}>{title}</span>}
      {children}
    </div>,
    document.body,
  );
}

/**
 * 说明卡（cc-switch help-tip 等价）：被解释的词后面的「?」按钮。
 * 悬停 300ms 打开，移开 200ms 关闭（移进卡片不关）；键盘聚焦立即打开；点一下固定，Esc / 点别处关闭。
 * 只放规则和术语解释；会丢东西、要重启这类后果写在按钮、确认框或 toast 里。
 */
export function HelpTip({ title, children }: { title: string; children: ReactNode }): ReactNode {
  const id = useId();
  const hover = useHoverCard();
  const wrap = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!hover.open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // ESC 被说明卡消费：拦下冒泡，别让底下挂着 ESC 监听的面板跟着关
        event.stopPropagation();
        hover.onDismiss();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && !wrap.current?.contains(target)) {
        const card = document.getElementById(id);
        if (!card?.contains(target)) hover.onDismiss();
      }
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [hover, id]);

  return (
    <span ref={wrap} className={styles.hoverCardAnchor} onPointerEnter={hover.onPointerEnter} onPointerLeave={hover.onPointerLeave}>
      <button
        type="button"
        aria-label={title}
        className={styles.helpTipBtn}
        onFocus={hover.onFocus}
        onBlur={hover.onBlur}
        onClick={event => {
          event.preventDefault();
          hover.onClick();
        }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="10" />
          <path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3" />
          <path d="M12 17h.01" />
        </svg>
      </button>
      {hover.open && (
        <HoverCardPanel id={id} anchor={wrap.current} title={title} onPointerEnter={hover.onPointerEnter} onPointerLeave={hover.onPointerLeave}>
          {children}
        </HoverCardPanel>
      )}
    </span>
  );
}

export interface DisabledReasonProps {
  /** 为什么不能点。为空时原样渲染子元素。 */
  reason?: ReactNode | undefined;
  /** 一个按钮。有原因时被设成 aria-disabled（不用原生 disabled，收得到悬停、进得了 Tab 顺序），点击无效。 */
  children: ReactElement<{
    onClick?: React.MouseEventHandler;
    'aria-disabled'?: boolean | 'true' | 'false';
    'aria-describedby'?: string;
    disabled?: boolean;
    className?: string;
  }>;
}

/**
 * 禁用原因挂在按钮本身上：悬停 / 聚焦按钮时出现说明卡（cc-switch DisabledReason 等价）。
 * 菜单、浮层里的禁用原因照旧写成看得见的第二行（MenuItem），不用这个组件。
 */
export function DisabledReason({ reason, children }: DisabledReasonProps): ReactNode {
  const id = useId();
  const hover = useHoverCard();
  const wrap = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!hover.open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // ESC 被说明卡消费：拦下冒泡，别让底下挂着 ESC 监听的面板跟着关
        event.stopPropagation();
        hover.onDismiss();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && !wrap.current?.contains(target)) hover.onDismiss();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [hover]);

  if (!reason) return children;

  const button = cloneElement(children, {
    disabled: false,
    'aria-disabled': 'true',
    'aria-describedby': id,
    onClick: (event: React.MouseEvent) => {
      event.preventDefault();
      hover.onClick();
    },
    className: joinClasses(children.props.className, styles.disabledReasonBtn),
  });

  return (
    <span ref={wrap} className={styles.hoverCardAnchor} onPointerEnter={hover.onPointerEnter} onPointerLeave={hover.onPointerLeave} onFocus={hover.onFocus} onBlur={hover.onBlur}>
      {button}
      {hover.open && (
        <HoverCardPanel id={id} anchor={wrap.current} onPointerEnter={hover.onPointerEnter} onPointerLeave={hover.onPointerLeave}>
          {reason}
        </HoverCardPanel>
      )}
    </span>
  );
}

// ─── 右侧抽屉（Sheet）───────────────────────────────────────────────────────

export interface SheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  /** 抽屉宽度；cc-switch 默认 420 / 560（按内容选）。 */
  width?: number | undefined;
  /** 右上角关闭按钮的无障碍名字。 */
  closeLabel?: string | undefined;
  /** 点遮罩就关。默认不关：抽屉大多是表单，误点一下就把草稿丢掉；只给没有草稿可丢的抽屉打开。 */
  dismissOnOutsideClick?: boolean | undefined;
  footer?: ReactNode | undefined;
  children: ReactNode;
}

/**
 * 右侧抽屉（cc-switch sheet.tsx 等价，无 Radix）：圆角 14、--aork-shadow-lg 大阴影、
 * --aork-overlay 遮罩；Esc 走 useEscapePanel 三道闸（面板栈顶 / defaultPrevented /
 * 输入中不关）、Tab 焦点圈在抽屉里、关闭后焦点回到触发者；进出场 200ms fade + 右滑 4px。
 */
export function Sheet({ open, onClose, title, width = 420, closeLabel = '关闭', dismissOnOutsideClick = false, footer, children }: SheetProps): ReactNode {
  const panel = useRef<HTMLDivElement>(null);
  const [closing, setClosing] = useState(false);
  const everOpened = useRef(false);

  useEffect(() => {
    if (open) {
      everOpened.current = true;
      setClosing(false);
      return;
    }
    if (!everOpened.current) return;
    setClosing(true);
    const timer = window.setTimeout(() => {
      everOpened.current = false;
      setClosing(false);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [open]);

  // 焦点进抽屉 + Tab 圈闭（Esc 交给 useEscapePanel 统一管三道闸）
  useEffect(() => {
    if (!open) return;
    const before = document.activeElement as HTMLElement | null;
    const node = panel.current;
    if (!node) return;
    const focusable = () => [...node.querySelectorAll<HTMLElement>('button, a, input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter(item => !item.hasAttribute('disabled') && item.getAttribute('aria-disabled') !== 'true');
    focusable()[0]?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const items = focusable();
      if (!items.length) {
        event.preventDefault();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    node.addEventListener('keydown', key);
    return () => {
      node.removeEventListener('keydown', key);
      if (before?.isConnected) before.focus();
    };
  }, [open]);

  useEscapePanel(open, onClose);

  if (!open && !closing) return null;
  return createPortal(
    <div
      className={joinClasses(styles.sheetOverlay, styles.apScope, closing && styles.sheetClosing)}
      role="presentation"
      onPointerDown={event => {
        if (dismissOnOutsideClick && !closing && event.target === event.currentTarget) onClose();
      }}
    >
      <div ref={panel} role="dialog" aria-modal="true" aria-label={title} className={joinClasses(styles.sheetPanel, closing && styles.sheetPanelClosing)} style={{ width }}>
        <header className={styles.sheetHeader}>
          <h2 className={styles.sheetTitle}>{title}</h2>
          <button type="button" className={styles.iconButton} aria-label={closeLabel} onClick={onClose}>
            ×
          </button>
        </header>
        <div className={styles.sheetBody}>{children}</div>
        {footer && <footer className={styles.sheetFooter}>{footer}</footer>}
      </div>
    </div>,
    document.body,
  );
}

// ─── IME 安全输入 ──────────────────────────────────────────────────────────

export interface ImeSafeInputProps {
  id?: string | undefined;
  value: string;
  onValueChange: (value: string) => void;
  /** 会改写取值的规范（去空格、大小写）放在这里；在 onValueChange 里改会让草稿和父级值对不上。 */
  normalize?: ((value: string) => string) | undefined;
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
  ariaLabel?: string | undefined;
  className?: string | undefined;
  onBlur?: React.FocusEventHandler<HTMLInputElement> | undefined;
  /** 输入框类型（text / password / url）；url / password 同款外观与 IME 行为。 */
  type?: 'text' | 'password' | 'url' | undefined;
  maxLength?: number | undefined;
  required?: boolean | undefined;
  /** 只标 aria-required + 星号位（不设原生 required——软校验不被浏览器气泡抢先）。 */
  ariaRequired?: boolean | undefined;
  ariaInvalid?: boolean | undefined;
}

/**
 * IME 安全输入（cc-switch ime-safe-input.tsx 等价）：组合输入期间草稿留在本地，
 * 组合结束才提交，父级重渲染不会打断浏览器管理的组合区间。
 * 本地草稿在编辑期间是权威值；父级必须原样存收到的值。
 */
export function ImeSafeInput({ id, value, onValueChange, normalize, placeholder, disabled, ariaLabel, className, onBlur, type = 'text', maxLength, required, ariaRequired, ariaInvalid }: ImeSafeInputProps): ReactNode {
  const composing = useRef(false);
  const externalValue = useRef(value);
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    externalValue.current = value;
    if (!composing.current) setDraft(value);
  }, [value]);

  const commit = (rawValue: string) => {
    const nextValue = normalize ? normalize(rawValue) : rawValue;
    setDraft(nextValue);
    // 乐观记录已提交值；顺带吞掉部分输入法在 compositionend 后补发的重复 input 事件。
    if (nextValue !== externalValue.current) {
      externalValue.current = nextValue;
      onValueChange(nextValue);
    }
  };

  return (
    <input
      id={id}
      type={type}
      value={draft}
      placeholder={placeholder}
      disabled={disabled}
      required={required}
      maxLength={maxLength}
      aria-required={ariaRequired || undefined}
      aria-invalid={ariaInvalid || undefined}
      aria-label={ariaLabel}
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="off"
      spellCheck={false}
      className={joinClasses(styles.textInput, className)}
      onChange={event => {
        const nextValue = event.currentTarget.value;
        if (composing.current) {
          setDraft(nextValue);
          return;
        }
        commit(nextValue);
      }}
      onBlur={event => {
        if (composing.current) {
          // 某些 WebKit 切窗路径不先发 compositionend 就 blur：把标记文本提交一次。
          composing.current = false;
          commit(event.currentTarget.value);
        } else {
          // 父级可能把提交值解析后又原样写回 prop——这时 value effect 观察不到变化，
          // blur 就是草稿与基线的对齐点。
          externalValue.current = value;
          setDraft(value);
        }
        onBlur?.(event);
      }}
      onCompositionStart={event => {
        composing.current = true;
        setDraft(event.currentTarget.value);
      }}
      onCompositionEnd={event => {
        const finalValue = event.currentTarget.value;
        composing.current = false;
        commit(finalValue);
      }}
    />
  );
}

// ─── 状态圆点与心跳呼吸 ────────────────────────────────────────────────────

/** 窗口是否激活（document focus/blur 等价 cc-switch 的 data-window-active）。 */
export function useWindowActive(): boolean {
  const [active, setActive] = useState(() => document.hasFocus());
  useEffect(() => {
    const onFocus = () => setActive(true);
    const onBlur = () => setActive(false);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
    };
  }, []);
  return active;
}

export interface StatusDotProps {
  tone?: 'direct' | 'route' | 'muted' | undefined;
  /** 打开后圆点做呼吸动画；窗口失活时降为半透明且不做过渡。 */
  heartbeat?: boolean | undefined;
  /** 无障碍名（圆点对读屏不是纯装饰时给）。 */
  label?: string | undefined;
}

/**
 * 状态圆点（cc-switch .status-heartbeat 的等价基建）：供卡片状态、路由指示等处取用。
 * 心跳 = CSS 呼吸动画；窗口失活（document blur）降到 0.5 透明且不过渡；
 * 系统减少动态效果时恒为 1、无动画（见 proxy.module.css）。
 */
export function StatusDot({ tone = 'direct', heartbeat, label }: StatusDotProps): ReactNode {
  const active = useWindowActive();
  return (
    <span
      className={joinClasses(styles.statusDot, styles[`statusDot_${tone}`], heartbeat && styles.statusHeartbeat)}
      data-window-active={active ? 'true' : 'false'}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  );
}
