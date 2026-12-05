/**
 * agent-proxy 供应商池 UI 的共享层：展示模型（卡片怎么画）、预设分组推算、
 * 轻量 toast、原生控件与确认对话框。
 *
 * 移植裁剪（源：/home/isatis/gh/cc-switch）：
 * - presentation.ts：CardTone / CardChip / CardPresentation / ProviderSection、
 *   queueMoveSortUpdates（故障转移队列上下移的 sortIndex 分配）、blockedFromRouting
 * - forms/presetGroups.ts：分类推算、域名主体、搜索匹配、厂商折叠行、版本布局、拼音排序
 * - ConfirmDialog / Notice / toast（sonner）→ 原生 dialog + 内联通知
 * - Radix Select / DropdownMenu / Switch → 原生 select / details(summary) / checkbox
 * - AppId → 本插件 contracts 的 AgentId；t() → 中文常量（就地书写 + PROXY_UI_TEXT 词汇表）
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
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

// ---------------------------------------------------------------------------
// 词汇表（i18n 中文常量）
// ---------------------------------------------------------------------------

export const PROXY_UI_TEXT = {
  modeNames: { direct: '直连', route: '路由' } as Record<'direct' | 'route', string>,
  cardStatus: { inUse: '使用中', routing: '路由中' },
  cardAction: {
    switch: '切换到此供应商',
    backToDirectAndUse: '回到直连并使用',
    routeHere: '路由至此',
    addToQueue: '加入队列',
    removeFromQueue: '移出队列',
    moveUp: '上移',
    moveDown: '下移',
    edit: '编辑',
    more: '更多操作',
  },
  cardChip: {
    official: '官方',
    needsRoute: '需要路由',
    directWhenDirect: '回到直连将使用',
  },
  cardReason: {
    inUseCannotDelete: '生效中的供应商不能删除；先切换或回到直连',
    directDefaultCannotDelete: '直连指针指向的供应商不能删除',
    noRoute: '官方账号不能经本地路由转发',
    noFailover: '官方账号靠客户端自己的登录，不能参与故障转移轮换',
    needsRoutePrefix: '需要本地路由：',
  },
  presetGroups: {
    all: '全部',
    login: '账号登录',
    vendor: '模型厂商',
    thirdparty: '第三方平台',
    cloud: '云服务商',
    local: '本地服务',
    plugin: '插件配置',
    universal: '跨应用共享',
  } as Record<string, string>,
  presetPlans: {
    payg: '按量计费',
    coding: '编程订阅',
    codingPlan: 'Coding Plan',
    agentPlan: 'Agent Plan',
    tokenPlan: 'Token Plan',
    enterpriseLite: '企业标准版',
    enterprisePro: '企业专业版',
    stepPlan: 'Step Plan',
    aksk: 'AKSK',
    apiKey: 'API Key',
  } as Record<string, string>,
  presetRegions: { cn: '国内', intl: '海外' } as Record<string, string>,
} as const;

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

function emitToasts(): void {
  const frozen = [...toastItems];
  for (const listener of toastListeners) listener(frozen);
}
function pushToast(kind: ToastKind, message: string, options?: { description?: string | undefined; duration?: number | undefined }): void {
  const item: ToastItem = { id: ++toastSeq, kind, message, ...options };
  toastItems = [...toastItems.slice(-4), item];
  emitToasts();
  if (item.duration !== 0) {
    const lifetime = item.duration ?? (kind === 'error' ? 8000 : 4200);
    setTimeout(() => dismissToast(item.id), lifetime);
  }
}
export function dismissToast(id: number): void {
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

/** 页面底部通知宿主；由总装的页面组件挂载一次。 */
export function ToastHost(): ReactNode {
  const [items, setItems] = useState<readonly ToastItem[]>(toastItems);
  useEffect(() => {
    const listener: ToastListener = next => setItems(next);
    toastListeners.add(listener);
    return () => { toastListeners.delete(listener); };
  }, []);
  if (items.length === 0) return null;
  return (
    <div className={styles.toastHost} role="status" aria-live="polite">
      {items.map(item => (
        <div key={item.id} className={joinClasses(styles.toast, styles[`toast_${item.kind}`])}>
          <div className={styles.toastBody}>
            <p className={styles.toastMessage}>{item.message}</p>
            {item.description && <p className={styles.toastDescription}>{item.description}</p>}
          </div>
          <button type="button" className={styles.toastClose} aria-label="关闭通知" onClick={() => dismissToast(item.id)}>×</button>
        </div>
      ))}
    </div>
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

export type CardTone = 'direct' | 'route';
export type ChipTone = 'outline' | 'direct' | 'route' | 'success' | 'warning' | 'danger';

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
  /** danger 项（删除）用红色文字。 */
  danger?: boolean | undefined;
  onSelect: () => void;
}

export interface CardButton {
  key: string;
  label: string;
  onClick: () => void;
  /** 不能点的原因：按钮照常画出来，原因挂在按钮的说明卡上。 */
  disabledReason?: string | undefined;
}

/** 卡片运行态脚注：端点延迟与今日请求数（overview 查询投影；由页面层传入）。 */
export interface CardRuntimeFooter {
  latencyMs?: number | undefined;
  requestsToday?: number | undefined;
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
    directWhenDirect: (): CardChip => ({
      key: 'direct',
      label: PROXY_UI_TEXT.cardChip.directWhenDirect,
      tone: 'direct',
      title: `${PROXY_UI_TEXT.modeNames.direct}：${PROXY_UI_TEXT.cardStatus.inUse}`,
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
                    ? `${PROXY_UI_TEXT.cardReason.needsRoutePrefix}${input.routingReason(p)}`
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
        title: `故障转移队列（${queueItems.length}）`,
        help: {
          title: '故障转移队列',
          body: '队列按优先级轮换：请求失败或熔断打开时自动切到下一家；拖拽或上下移调整顺序。',
        },
        emptyText: '队列为空：路由固定使用下面选中的那一家。',
        items: queueItems,
      },
      {
        key: 'rest',
        title: `不在队列（${rest.length}）`,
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
// 预设分组（presetGroups.ts 移植裁剪，AppId → AgentId）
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

export type PresetGroup = 'login' | 'vendor' | 'thirdparty' | 'cloud' | 'local';
export const PRESET_GROUP_ORDER: PresetGroup[] = ['login', 'vendor', 'thirdparty', 'cloud', 'local'];

export function presetGroup(preset: PresetEntry['preset']): PresetGroup {
  if (preset.category === 'official' || preset.requiresOAuth || preset.providerType) return 'login';
  switch (preset.category) {
    case 'cn_official':
      return 'vendor';
    case 'cloud_provider':
      return 'cloud';
    case 'local':
      return 'local';
    default:
      return 'thirdparty';
  }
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

export function presetDisplayName(preset: PresetEntry['preset']): string {
  // 中文常量环境没有 i18n 表：nameKey 只在 name 缺失时兜底展示。
  return preset.name || preset.nameKey || '';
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
  return (PRESET_FAMILIES[family] as PresetFamilyInfo | undefined)?.name ?? family;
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
  github: '使用 GitHub 账号登录',
  chatgpt: '使用 ChatGPT 账号登录',
  xai: '使用 xAI 账号登录',
  google: '使用 Google 账号登录',
  claude: '使用 Claude 官方账号登录',
};

// ---------------------------------------------------------------------------
// 原生控件（Radix → 原生；lucide → 内联 SVG / 文本符号）
// ---------------------------------------------------------------------------

export function FieldLabel({ htmlFor, required, children, aside }: { htmlFor?: string | undefined; required?: boolean | undefined; children: ReactNode; aside?: ReactNode | undefined }): ReactNode {
  return (
    <div className={styles.fieldLabelRow}>
      <label htmlFor={htmlFor} className={styles.fieldLabel}>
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
  disabled?: boolean | undefined;
  type?: 'text' | 'password' | 'url' | undefined;
  hint?: ReactNode | undefined;
  ariaInvalid?: boolean | undefined;
  maxLength?: number | undefined;
  /** 标签行右侧 / 输入框旁的动作（如「多端点测速」按钮）。 */
  aside?: ReactNode | undefined;
}): ReactNode {
  const input = (
    <input
      id={id}
      type={type}
      value={value}
      onChange={event => onChange(event.target.value)}
      placeholder={placeholder}
      disabled={disabled}
      required={required}
      aria-invalid={ariaInvalid || undefined}
      aria-label={label ? undefined : id}
      maxLength={maxLength}
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="off"
      spellCheck={false}
      className={styles.textInput}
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
      <FieldLabel htmlFor={id} required={required} aside={aside}>
        {label}
      </FieldLabel>
      {input}
      {hint && <p className={styles.fieldHint}>{hint}</p>}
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
        <input id={id} type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} className={styles.toggleInput} />
        <span>{label}</span>
        {hint && (
          <span className={styles.helpTip} title={hint} tabIndex={0} role="note">
            ?
          </span>
        )}
      </label>
    </div>
  );
}

/**
 * 图标按钮的悬停包装（ProviderCardActions.IconAction 语义）：有禁用原因时 title 报原因，
 * 否则 title 报名字——原生 title 代替 HoverTip。
 */
export function HoverIcon({ tip, disabledReason, children }: { tip: string; disabledReason?: string | undefined; children: ReactNode }): ReactNode {
  return (
    <span className={styles.hoverIcon} title={disabledReason ?? tip} data-disabled-reason={disabledReason || undefined}>
      {children}
    </span>
  );
}

export function ChipBadge({ chip }: { chip: CardChip }): ReactNode {
  return (
    <span title={chip.title} className={joinClasses(styles.chip, styles[`chip_${chip.tone}`], chip.title && styles.chipHelp)}>
      {chip.label}
    </span>
  );
}

export function Notice({ tone = 'neutral', title, children, actions }: { tone?: 'neutral' | 'warning' | 'info' | undefined; title: string; children?: ReactNode | undefined; actions?: ReactNode | undefined }): ReactNode {
  return (
    <div className={joinClasses(styles.notice, styles[`notice_${tone}`])} role="status">
      <div className={styles.noticeBody}>
        <p className={styles.noticeTitle}>{title}</p>
        {children}
      </div>
      {actions && <div className={styles.noticeActions}>{actions}</div>}
    </div>
  );
}

export type DialogVariant = 'neutral' | 'direct' | 'route' | 'info' | 'danger';

export interface ConfirmDialogState {
  open: boolean;
  variant?: DialogVariant | undefined;
  title: string;
  message: ReactNode;
  confirmText: string;
  cancelText?: string | undefined;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
  /** 中性第三键（「仍然直连切换」等不关框语义的旁路动作）。 */
  extraAction?: { label: string; onSelect: () => void } | undefined;
}

/** 原生 dialog 确认框（Radix Dialog → 原生 dialog；Esc / 点击背板 = 取消）。 */
export function ConfirmDialog(state: ConfirmDialogState): ReactNode {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (state.open && !dialog.open) dialog.showModal();
    if (!state.open && dialog.open) dialog.close();
  }, [state.open]);
  if (!state.open) return null;
  const variant = state.variant ?? 'info';
  return (
    <dialog
      ref={ref}
      className={styles.dialog}
      onCancel={event => {
        event.preventDefault();
        if (!busy) state.onCancel();
      }}
    >
      <div className={styles.dialogCard}>
        <h2 className={styles.dialogTitle}>{state.title}</h2>
        <div className={styles.dialogBody}>{state.message}</div>
        <div className={styles.dialogActions}>
          <button type="button" className={styles.buttonNeutral} disabled={busy} onClick={() => !busy && state.onCancel()}>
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
            autoFocus
            disabled={busy}
            className={joinClasses(styles.buttonPrimary, variant === 'danger' && styles.buttonDanger, variant === 'route' && styles.buttonRoute, variant === 'direct' && styles.buttonDirect)}
            onClick={() => {
              setBusy(true);
              void Promise.resolve(state.onConfirm()).finally(() => setBusy(false));
            }}
          >
            {busy ? '处理中…' : state.confirmText}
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

/**
 * 原生 details/summary 菜单（Radix DropdownMenu → 原生；role=menu）。
 * 内容由调用方渲染（菜单项列表），点选项后调用 close 收起。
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
  const rootRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDocClick = (event: MouseEvent) => {
      if (rootRef.current && event.target instanceof Node && !rootRef.current.contains(event.target)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <details ref={rootRef} className={joinClasses(styles.menu, styles[`menu_${align}`])} open={open}>
      <summary
        role="button"
        aria-haspopup="menu"
        aria-label={ariaLabel}
        aria-expanded={open}
        className={styles.menuTrigger}
        onClick={event => {
          event.preventDefault();
          setOpen(previous => !previous);
        }}
      >
        {label}
      </summary>
      {open && (
        <div role="menu" className={styles.menuContent} onClick={() => setOpen(false)}>
          {children({ open, toggle: () => setOpen(previous => !previous), close: () => setOpen(false) })}
        </div>
      )}
    </details>
  );
}

export function MenuItem({ item }: { item: CardMenuItem & { detail?: string | undefined } }): ReactNode {
  const danger = item.danger === true;
  return (
    <button
      type="button"
      role="menuitem"
      disabled={Boolean(item.disabledReason)}
      className={joinClasses(styles.menuItem, danger && styles.menuItemDanger)}
      onClick={() => !item.disabledReason && item.onSelect()}
    >
      <span className={styles.menuItemLabel}>{item.label}</span>
      {item.disabledReason && <span className={styles.menuItemReason}>{item.disabledReason}</span>}
      {'detail' in item && item.detail && !item.disabledReason && <span className={styles.menuItemReason}>{item.detail}</span>}
    </button>
  );
}

/** 模式分段 Tab（ModeTabs 裁剪：direct / route）。 */
export function ModeTabs({
  active,
  view,
  onView,
  failover,
}: {
  active: 'direct' | 'route';
  view: 'direct' | 'route';
  onView: (view: 'direct' | 'route') => void;
  failover?: { enabled: boolean; disabled?: boolean | undefined; onChange: (enabled: boolean) => void } | undefined;
}): ReactNode {
  const modes: Array<'direct' | 'route'> = ['direct', 'route'];
  return (
    <div className={styles.modeTabsRow}>
      <div role="tablist" aria-label="连接模式" className={styles.modeTabs}>
        {modes.map(mode => (
          <button
            key={mode}
            type="button"
            role="tab"
            aria-selected={view === mode}
            className={joinClasses(styles.modeTab, view === mode && styles.modeTabActive, view !== active && view === mode && styles[`modeTab_${mode}`])}
            onClick={() => onView(mode)}
          >
            {PROXY_UI_TEXT.modeNames[mode]}
            {active === mode && <span aria-hidden="true" className={joinClasses(styles.modeDot, styles[`modeDot_${mode}`])} />}
          </button>
        ))}
      </div>
      {failover && (
        <label className={styles.failoverToggle}>
          <input
            type="checkbox"
            checked={failover.enabled}
            disabled={failover.disabled}
            onChange={event => failover.onChange(event.target.checked)}
            className={styles.toggleInput}
          />
          故障转移
        </label>
      )}
    </div>
  );
}

/** Agent 分段 Tab（Claude Code / Codex / Gemini CLI）。 */
export function AgentTabs({ value, options, onChange }: { value: AgentId; options: { id: AgentId; label: string; disabledReason?: string | undefined }[]; onChange: (id: AgentId) => void }): ReactNode {
  return (
    <div role="tablist" aria-label="Agent 类型" className={styles.agentTabs}>
      {options.map(option => (
        <button
          key={option.id}
          type="button"
          role="tab"
          aria-selected={value === option.id}
          disabled={Boolean(option.disabledReason)}
          title={option.disabledReason}
          className={joinClasses(styles.agentTab, value === option.id && styles.agentTabActive)}
          onClick={() => !option.disabledReason && onChange(option.id)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function agentLabel(agent: AgentId): string {
  return AGENT_LABELS[agent];
}

/** 全屏面板（FullScreenPanel → 原生覆盖层；测速面板用）。 */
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
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className={styles.fullScreen} role="dialog" aria-modal="true" aria-label={title}>
      <div className={styles.fullScreenCard}>
        <header className={styles.fullScreenHeader}>
          <h2 className={styles.fullScreenTitle}>{title}</h2>
          <button type="button" className={styles.iconButton} aria-label="关闭" onClick={onClose}>
            ×
          </button>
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
