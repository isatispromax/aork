/**
 * 设置页 → 「请求日志」独立面板（request-log-panel-placement：44px 页签行 + 计数徽标 +
 * 右端工具条；筛选行在面板上方；表格与翻页条在下）。
 *
 * 交互对齐 /home/isatis/gh/cc-switch/src/components/usage/（UsageDashboard + RequestLogTable
 * + TablePagination + RequestLogColumnsMenu/ChecklistMenu + RequestDetailPanel）：
 * - 时间范围选择器（today/1d/7d/14d/30d/all 记本机、默认当天；request-log-time-range-filter）
 * - 应用分段组（轨道 32px、内衬 2px、「全部」文字钮 + 应用图标钮 30px；切应用清供应商/模型）
 * - 供应商 / 模型级联下拉（按请求数降序 + 计数 + 勾选；二级「全部模型」；掉出补回计数 0）
 * - 状态码筛选（漏斗安静小钮 + 全部状态码 + 12 码表；request-log-status-code-filter）
 * - 列显隐菜单（纯图标钮 + menuitemcheckbox 勾选不关 +「恢复默认」；只存改过的列）
 * - 14 列固定顺序（时间锁定；cacheWrite/hitRate/duration/statusCode 默认隐藏）与
 *   分组间距（cost/freshInput/speed 组首列左 32px）；时间/应用列横向滚动贴左固定
 * - 行高 40 / 表头 36 浅底 12px、一律左对齐、按内容取宽横向滚动、无内部竖向滚动条
 * - 行可点开详情抽屉（420 右滑、按 requestId 单独查询）、时间列文字也是打开详情的按钮
 * - 翻页条 44px：左「共 N 条记录」+ 条数下拉（10/20/50 记本机）、右 ‹/可输入页码框/›；
 *   一页不画；换筛选回第一页、越界收回末页
 * - 首查 240px 脉冲骨架、换筛选保留旧表；自动刷新不轮询：订阅 requestLogged 事件
 *   （200ms 防抖）重查当前页，窗口隐藏时不重查、回前台补一次；新行淡入+渐隐高亮
 * - 无任何日志时的整段空状态（usage-page-empty-state 的 aork 等价：不带同步/定价按钮）
 *
 * 数据通道：runtime.snapshot（UiRuntime.query 无参数；snapshot/observeSnapshot 支持
 * parameters）——agentProxy.requestLogsIndex（入参 agent/provider/model/statusCode/
 * start/end/page/pageSize，返回 logs+total+page+pageSize，创建时间倒序）、
 * agentProxy.requestLogScopes（筛选选项池）、agentProxy.requestLogDetail（按 requestId）。
 * 成本相关列/节的金额需要定价数据（aork 暂无定价引擎）：无 token 的请求显示「—」，
 * 成功且有 token 的请求显示灰色「未定价」（cc isUnpricedUsage 语义）。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { AGENT_IDS, AGENT_LABELS, AGENT_PROXY } from '../contracts.js';
import type { AgentId, RequestLogRecord, RequestLogsPage } from '../contracts.js';
import { BrandIcon } from './brandIcons.js';
import { HelpTip, Notice, Sheet, toast } from './shared.js';
import styles from './proxy.module.css';

// ---------------------------------------------------------------------------
// 列注册表（cc-switch requestLogColumns.ts 的 1:1 常量化：顺序即表格从左到右）
// ---------------------------------------------------------------------------

interface RequestLogColumnSpec {
  id: string;
  label: string;
  defaultVisible: boolean;
  /** 锁定的列不能关（时间列是打开详情的入口）。 */
  locked?: boolean;
  /** 组首列：显示列中换组处左侧多留一段间距（组内 16px、换组 32px，不画线）。 */
  groupStart?: boolean;
  /** 表头带「?」说明。 */
  help?: { title: string; body: string };
}

/** zh.json usage/logColumns 原文列名；命中率/速度/首字的「?」文案照搬（去掉 aork
 * 没有的会话日志估算句，见 notes）。 */
const REQUEST_LOG_COLUMNS: readonly RequestLogColumnSpec[] = [
  { id: 'time', label: '时间', defaultVisible: true, locked: true },
  { id: 'app', label: '应用', defaultVisible: true },
  { id: 'provider', label: '供应商', defaultVisible: true },
  { id: 'model', label: '模型', defaultVisible: true },
  { id: 'cost', label: '成本', defaultVisible: true, groupStart: true },
  { id: 'freshInput', label: '新增输入', defaultVisible: true, groupStart: true },
  { id: 'output', label: '输出', defaultVisible: true },
  { id: 'cacheRead', label: '缓存命中', defaultVisible: true },
  { id: 'cacheWrite', label: '缓存写入', defaultVisible: false },
  { id: 'hitRate', label: '命中率', defaultVisible: false, help: { title: '缓存命中率怎么算', body: '缓存命中 ÷（新增输入 + 缓存写入 + 缓存命中）。' } },
  { id: 'speed', label: '速度', defaultVisible: true, groupStart: true, help: { title: '速度怎么算', body: '每秒输出多少 token，从首字算到结束。只算经路由服务、输出不少于 100 token 的成功请求。' } },
  { id: 'firstToken', label: '首字', defaultVisible: true, help: { title: '首字时间', body: '从路由服务收到请求，到上游开始输出的时间。' } },
  { id: 'duration', label: '总耗时', defaultVisible: false },
  { id: 'statusCode', label: '状态码', defaultVisible: false },
];

type ColumnId = (typeof REQUEST_LOG_COLUMNS)[number]['id'];

const COLUMN_BY_ID = new Map(REQUEST_LOG_COLUMNS.map(column => [column.id, column]));

/** 显示的列里，换组处的那一列（前面多留间距）；某组第一列被关掉时由同组下一列接上。 */
function requestLogGroupBreaks(columns: readonly string[]): Set<string> {
  const groupOf = new Map<string, number>();
  REQUEST_LOG_COLUMNS.reduce((group, column) => {
    const next = column.groupStart === true ? group + 1 : group;
    groupOf.set(column.id, next);
    return next;
  }, 0);
  return new Set(columns.filter((id, index) => index > 0 && groupOf.get(id) !== groupOf.get(columns[index - 1]!)));
}

/** 横向滚动时固定在左侧的列：前两列里的时间/应用，从第一列起连续地算。 */
function requestLogPinnedStart(columns: readonly string[]): string[] {
  const pinnable = new Set(['time', 'app']);
  const pinned: string[] = [];
  for (const id of columns.slice(0, 2)) {
    if (!pinnable.has(id)) break;
    pinned.push(id);
  }
  return pinned;
}

/** 按表格顺序解析要显示的列：只存改过的列（id → 是否显示），没写的按默认值。 */
function resolveRequestLogColumns(overrides: Record<string, boolean> | undefined): string[] {
  return REQUEST_LOG_COLUMNS.filter(column => {
    if (column.locked) return true;
    const override = overrides?.[column.id];
    return typeof override === 'boolean' ? override : column.defaultVisible;
  }).map(column => column.id);
}

/** 改一列：和默认值相同就把这条覆盖删掉（设置里只留真正改过的列）。 */
function setRequestLogColumn(overrides: Record<string, boolean> | undefined, id: string, visible: boolean): Record<string, boolean> {
  const column = COLUMN_BY_ID.get(id);
  const next = { ...overrides };
  if (!column || column.locked) return next;
  if (visible === column.defaultVisible) delete next[id];
  else next[id] = visible;
  return next;
}

const COLUMN_OVERRIDES_KEY = 'aork.agent-proxy.requestLogColumns';

function readColumnOverrides(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(COLUMN_OVERRIDES_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const entries = Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean');
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}

function writeColumnOverrides(overrides: Record<string, boolean>): void {
  try { localStorage.setItem(COLUMN_OVERRIDES_KEY, JSON.stringify(overrides)); } catch { /* 无存储环境：只在本次生效 */ }
}

// ---------------------------------------------------------------------------
// 本机记忆的选择（cc-switch rememberedChoice.ts 等价）
// ---------------------------------------------------------------------------

const RANGE_PRESET_KEY = 'aork.agent-proxy.rangePreset';
const LOG_PAGE_SIZE_KEY = 'aork.agent-proxy.logPageSize';
const RANGE_PRESETS = ['today', '1d', '7d', '14d', '30d', 'all'] as const;
type RangePreset = (typeof RANGE_PRESETS)[number];
const LOG_PAGE_SIZES = [10, 20, 50] as const;

const RANGE_PRESET_LABELS: Record<RangePreset, string> = {
  today: '当天',
  '1d': '近 24 小时',
  '7d': '近 7 天',
  '14d': '近 14 天',
  '30d': '近 30 天',
  all: '全部',
};

function readRememberedChoice<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const stored = localStorage.getItem(key);
    return stored !== null && (allowed as readonly string[]).includes(stored) ? stored as T : fallback;
  } catch {
    return fallback;
  }
}

function writeRememberedChoice(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* 写不了就只在本次生效 */ }
}

/** 解析时间范围为 epoch 秒（cc-switch usageRange.ts resolveUsageRange 语义；全部 = 不限）。 */
function resolveRange(preset: RangePreset): { start?: number; end: number } {
  const now = Date.now();
  const endSeconds = Math.floor(now / 1000);
  if (preset === 'all') return { end: endSeconds };
  if (preset === 'today') {
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    return { start: Math.floor(startOfDay.getTime() / 1000), end: endSeconds };
  }
  const days = preset === '1d' ? 1 : preset === '7d' ? 7 : preset === '14d' ? 14 : 30;
  return { start: endSeconds - days * 86_400, end: endSeconds };
}

/** 应用筛选：'all' 或某个 Agent。 */
type AgentFilter = 'all' | AgentId;

/** 常见网关/上游错误码（520/529 是 Cloudflare、Anthropic 自己返回的）。 */
const STATUS_CODE_OPTIONS = [200, 400, 401, 403, 404, 429, 500, 502, 503, 504, 520, 529] as const;

// ---------------------------------------------------------------------------
// 数值/时间格式（cc-switch format.ts / RequestLogTable.tsx 同口径）
// ---------------------------------------------------------------------------

const pad2 = (value: number): string => String(value).padStart(2, '0');

const isSameLocalDay = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** 当天只显示「HH:mm:ss」，其它日期「MM-DD HH:mm」（createdAt 为毫秒）。 */
function formatLogTime(createdAt: number, now: Date): string {
  const date = new Date(createdAt);
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (isSameLocalDay(date, now)) return `${clock}:${pad2(date.getSeconds())}`;
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${clock}`;
}

/** 「2026-09-30 14:21:05」：悬停时看完整的本地时间。 */
function formatLogFullTime(createdAt: number): string {
  const date = new Date(createdAt);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function fmtInt(value: number): string {
  return value.toLocaleString('zh-CN');
}

/** Token 压缩显示：1 万以下带千分位，以上 3 位有效数字 K/M/B（format.ts:463-488）。 */
function formatTokensCompact(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs < 10_000) return fmtInt(Math.round(value));
  const units: Array<[number, string]> = [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
  for (let index = 0; index < units.length; index++) {
    const [size, suffix] = units[index]!;
    if (abs >= size) {
      const scaled = Number((value / size).toPrecision(3));
      if (Math.abs(scaled) >= 1000 && index > 0) {
        const [biggerSize, biggerSuffix] = units[index - 1]!;
        return `${Number((value / biggerSize).toPrecision(3))}${biggerSuffix}`;
      }
      return `${scaled}${suffix}`;
    }
  }
  return String(value);
}

/** 新增输入 = 输入 − 缓存写入 − 缓存命中（上游没报缓存时即全量输入）。 */
function freshInputOf(log: RequestLogRecord): number | undefined {
  if (log.inputTokens === undefined) return undefined;
  return Math.max(0, log.inputTokens - (log.cacheCreationTokens ?? 0) - (log.cacheReadTokens ?? 0));
}

/** 缓存命中率 = 缓存命中 ÷（新增输入 + 缓存写入 + 缓存命中）；无可缓存输入为 null。 */
function hitRateOf(log: RequestLogRecord): { rate: number; cacheable: number } | null {
  const fresh = freshInputOf(log) ?? 0;
  const cacheable = fresh + (log.cacheCreationTokens ?? 0) + (log.cacheReadTokens ?? 0);
  if (cacheable <= 0) return null;
  return { rate: (log.cacheReadTokens ?? 0) / cacheable, cacheable };
}

/** 「87.3%」；只有真的全命中才写「100%」。 */
function formatHitPercent(rate: number): string {
  const percent = Math.max(0, Math.min(100, rate * 100));
  if (percent >= 100) return '100%';
  return `${(Math.floor(percent * 10) / 10).toFixed(1)}%`;
}

const SPEED_MIN_OUTPUT_TOKENS = 100;
const SPEED_MIN_GENERATION_MS = 100;
const SPEED_MAX_TPS = 10_000;

/** 速度口径（format.ts:342-367）：成功、输出 ≥100 token、生成时间（耗时−首字）≥100ms、
 * ≤10000 tok/s；不满足返回 null（界面显示「—」）。 */
function speedOf(log: RequestLogRecord): { tps: number; reason?: string } | null {
  const success = typeof log.statusCode === 'number' && log.statusCode >= 200 && log.statusCode < 300;
  if (!success) return null;
  const output = log.outputTokens;
  const latency = log.latencyMs;
  const firstToken = log.firstTokenMs;
  if (output === undefined || latency === undefined) return null;
  if (output < SPEED_MIN_OUTPUT_TOKENS) return { tps: 0, reason: '输出不到 100 token' };
  if (firstToken === undefined || firstToken < 0) return { tps: 0, reason: '没有首字计时' };
  const generationMs = latency - firstToken;
  if (!(generationMs > 0)) return { tps: 0, reason: '没有首字计时' };
  if (generationMs < SPEED_MIN_GENERATION_MS) return { tps: 0, reason: '疑似缓冲后突发吐出' };
  if (output * 1000 > SPEED_MAX_TPS * generationMs) return { tps: 0, reason: '疑似缓冲后突发吐出' };
  const tps = output / (generationMs / 1000);
  if (!Number.isFinite(tps) || tps <= 0) return null;
  return { tps };
}

/** tok/s 显示：≥1 取整，否则一位小数。 */
function formatTokensPerSecond(tps: number): string {
  return tps >= 1 ? Math.round(tps).toString() : tps.toFixed(1);
}

/** 首字/耗时：秒一位小数；无值/≤0 灰「—」。 */
function formatSeconds(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return null;
  return `${(ms / 1000).toFixed(1)}s`;
}

function isSuccessLog(log: RequestLogRecord): boolean {
  return typeof log.statusCode === 'number' && log.statusCode >= 200 && log.statusCode < 300;
}

const APP_SHORT_NAMES: Record<AgentId, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };

// ---------------------------------------------------------------------------
// 内联图标（lucide → 手写 SVG）
// ---------------------------------------------------------------------------

const GLYPH = { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const;

function FunnelGlyph(): ReactNode {
  return (
    <svg {...GLYPH} style={{ width: 14, height: 14 }}>
      <path d="M3 4h18l-7 8v5.5L9 20v-8L3 4Z" />
    </svg>
  );
}

function ColumnsGlyph(): ReactNode {
  return (
    <svg {...GLYPH} style={{ width: 14, height: 14 }}>
      <path d="M3 3h7v18H3zM14 3h7v18h-7z" />
    </svg>
  );
}

function CalendarGlyph(): ReactNode {
  return (
    <svg {...GLYPH} style={{ width: 14, height: 14 }}>
      <path d="M8 2v4M16 2v4" />
      <rect x="3" y="4" width="18" height="18" rx="2" />
      <path d="M3 10h18" />
    </svg>
  );
}

function ListTreeGlyph(): ReactNode {
  return (
    <svg {...GLYPH} style={{ width: 14, height: 14 }}>
      <path d="M21 12h-8M21 6h-8M21 18h-8" />
      <circle cx="4" cy="6" r="1.6" />
      <circle cx="4" cy="12" r="1.6" />
      <circle cx="4" cy="18" r="1.6" />
    </svg>
  );
}

function ChevronDownGlyph(): ReactNode {
  return (
    <svg {...GLYPH} style={{ width: 12, height: 12 }}>
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function ChevronRightGlyph(): ReactNode {
  return (
    <svg {...GLYPH} style={{ width: 12, height: 12 }}>
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
}

function CheckGlyph({ checked }: { checked: boolean }): ReactNode {
  return (
    <svg {...GLYPH} style={{ width: 14, height: 14, flex: 'none', visibility: checked ? 'visible' : 'hidden' }} strokeWidth={1.75}>
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function CopyGlyph(): ReactNode {
  return (
    <svg {...GLYPH} style={{ width: 12, height: 12 }} strokeWidth={1.5}>
      <rect width="14" height="14" x="8" y="8" rx="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </svg>
  );
}

function SettingsGlyph(): ReactNode {
  return (
    <svg {...GLYPH} style={{ width: 14, height: 14 }} strokeWidth={1.5}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </svg>
  );
}

/** 工具条上的 28px 纯图标钮（悬停提示用原生 title——面板工具条保持安静）。 */
function HoverTipGlyph({ label, onClick, children }: { label: string; onClick(): void; children: ReactNode }): ReactNode {
  return (
    <button type="button" className={styles.logQuietButton} style={{ padding: 0, width: 28, justifyContent: 'center' }} aria-label={label} title={label} onClick={onClick}>
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// 面板内小零件
// ---------------------------------------------------------------------------

/** 下拉（原生 details/summary 的受控版；面板内多处复用，触发钮样式由调用方给）。
 * 点内容自动关（标 data-keep-menu 的容器内不关，由项自己的 onClick 决定）。 */
function LogMenu({ label, ariaLabel, align = 'end', children }: {
  label: ReactNode;
  ariaLabel: string;
  align?: 'start' | 'end';
  children: (close: () => void) => ReactNode;
}): ReactNode {
  const rootRef = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    if (!open) return;
    const onDocClick = (event: MouseEvent) => {
      if (rootRef.current && event.target instanceof Node && !rootRef.current.contains(event.target)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); }
    };
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <details ref={rootRef} open={open} className={joinClass(styles.logMenu, align === 'end' ? styles.logMenuEnd : styles.logMenuStart)}>
      <summary
        role="button"
        aria-haspopup="menu"
        aria-label={ariaLabel}
        aria-expanded={open}
        className={styles.logMenuSummary}
        onClick={event => { event.preventDefault(); setOpen(previous => !previous); }}
      >
        {label}
      </summary>
      {open && (
        <div role="menu" className={styles.logMenuContent} onClick={event => { if ((event.target as HTMLElement).closest('[data-keep-menu]') === null) close(); }}>
          {children(close)}
        </div>
      )}
    </details>
  );
}

function joinClass(...names: Array<string | false | null | undefined>): string {
  return names.filter(Boolean).join(' ');
}

/** 菜单项（30px 高、role=menuitemcheckbox、勾选图标未选不可见、计数在右）。 */
function LogMenuItem({ checked, label, meta, title, onClick, keepOpen }: {
  checked?: boolean | undefined;
  label: ReactNode;
  meta?: ReactNode | undefined;
  title?: string | undefined;
  onClick(): void;
  /** 勾选后菜单不关（列显隐菜单的语义）。 */
  keepOpen?: boolean | undefined;
}): ReactNode {
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked === true}
      title={title}
      className={styles.logMenuItem}
      onClick={event => {
        if (keepOpen) event.stopPropagation();
        onClick();
      }}
    >
      <CheckGlyph checked={checked === true} />
      {label}
      {meta !== undefined && <span className={styles.logMenuMeta}>{meta}</span>}
    </button>
  );
}

function LogMenuSeparator(): ReactNode {
  return <div className={styles.logMenuSeparator} />;
}

// ---------------------------------------------------------------------------
// 主组件
// ---------------------------------------------------------------------------

export interface RequestLogsProps {
  runtime: UiRuntime;
  /** proxy_config.loggingEnabled；关闭时提示为什么没有日志（「用量设置」入口的只读行同源）。 */
  loggingEnabled: boolean | undefined;
  /** 「记录请求用量」状态行的跳转（跳到设置 → 本地路由节）。 */
  onOpenRoutingSettings(): void;
  /** 面板页签行里的「请求日志」文字页签。作为左栏的独立页面时页头已经有同名标题，
   * 传 false 只留一行总数，不再重复画页签。 */
  tabLabel?: boolean | undefined;
}

export function RequestLogs({ runtime, loggingEnabled, onOpenRoutingSettings, tabLabel = true }: RequestLogsProps) {
  // —— 筛选状态（换筛选一律回第一页；切应用清供应商/模型）。 ——
  const [rangePreset, setRangePresetState] = useState<RangePreset>(() => readRememberedChoice(RANGE_PRESET_KEY, RANGE_PRESETS, 'today'));
  const setRangePreset = useCallback((next: RangePreset) => {
    setRangePresetState(next);
    writeRememberedChoice(RANGE_PRESET_KEY, next);
  }, []);
  const [agentFilter, setAgentFilter] = useState<AgentFilter>('all');
  const [providerFilter, setProviderFilter] = useState<string | undefined>(undefined);
  const [modelFilter, setModelFilter] = useState<string | undefined>(undefined);
  const [statusCode, setStatusCode] = useState<number | undefined>(undefined);
  const [pageSizeChoice, setPageSizeChoice] = useState<string>(() => readRememberedChoice(LOG_PAGE_SIZE_KEY, ['10', '20', '50'] as const, '20'));
  const pageSize = Number(pageSizeChoice);
  const [page, setPage] = useState(1);

  const [columnsOverrides, setColumnsOverridesState] = useState<Record<string, boolean>>(() => readColumnOverrides());
  const setColumnsOverrides = useCallback((next: Record<string, boolean>) => {
    setColumnsOverridesState(next);
    writeColumnOverrides(next);
  }, []);
  const visibleColumns = useMemo(() => resolveRequestLogColumns(columnsOverrides), [columnsOverrides]);
  const groupBreaks = useMemo(() => requestLogGroupBreaks(visibleColumns), [visibleColumns]);
  const pinnedStart = useMemo(() => requestLogPinnedStart(visibleColumns), [visibleColumns]);

  // —— 数据通道：带参快照（snapshot parameters 全为字符串）。 ——
  const range = useMemo(() => resolveRange(rangePreset), [rangePreset]);
  const params = useMemo(() => {
    const record: Record<string, string> = { page: String(page), pageSize: String(pageSize) };
    if (agentFilter !== 'all') record['agent'] = agentFilter;
    if (providerFilter !== undefined) record['provider'] = providerFilter;
    if (modelFilter !== undefined) record['model'] = modelFilter;
    if (statusCode !== undefined) record['statusCode'] = String(statusCode);
    if (range.start !== undefined) record['start'] = String(range.start);
    record['end'] = String(range.end);
    return record;
  }, [page, pageSize, agentFilter, providerFilter, modelFilter, statusCode, range]);

  const [data, setData] = useState<RequestLogsPage | undefined>(undefined);
  const [loadError, setLoadError] = useState('');
  /** 首查（还没有任何数据）显示 240px 脉冲骨架；换筛选/翻页保留旧表直到新数据到达。 */
  const [awaitingFirst, setAwaitingFirst] = useState(true);

  const paramsKey = JSON.stringify(params);
  const fetchPage = useCallback(async () => {
    try {
      const value = (await runtime.snapshot<RequestLogsPage>(AGENT_PROXY.snapshots.requestLogsIndex, JSON.parse(paramsKey) as Record<string, string>)).snapshot;
      const totalPages = Math.max(1, Math.ceil(value.total / value.pageSize));
      // 停在后面的页时总数变少了：收回到最后一页（下一轮 effect 用新页码重查）。
      if (value.page > totalPages) { setPage(totalPages); return; }
      setData(value);
      setLoadError('');
    } catch (failure) {
      setLoadError(failure instanceof Error ? failure.message : '请求日志读取失败');
    } finally {
      setAwaitingFirst(false);
    }
  }, [runtime, paramsKey]);

  // 筛选/页码变化即查（保留旧值直到新值到达，不闪）。
  useEffect(() => { void fetchPage(); }, [fetchPage]);

  // 换筛选回第一页（页码/条数变化不触发）。
  useEffect(() => { setPage(1); }, [agentFilter, providerFilter, modelFilter, statusCode, rangePreset]);

  // —— 事件通道：requestLogged 触发重查当前页（200ms 防抖；窗口隐藏不重查，回前台补一次）。 ——
  const debounceRef = useRef<number | undefined>(undefined);
  const pendingWhileHiddenRef = useRef(false);
  const fetchRef = useRef(fetchPage);
  useLayoutEffect(() => { fetchRef.current = fetchPage; }, [fetchPage]);
  const scheduleRefresh = useCallback(() => {
    if (typeof document !== 'undefined' && document.hidden) {
      pendingWhileHiddenRef.current = true;
      return;
    }
    if (debounceRef.current !== undefined) return;
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = undefined;
      void fetchRef.current();
    }, 200);
  }, []);
  useEffect(() => () => { if (debounceRef.current !== undefined) window.clearTimeout(debounceRef.current); }, []);
  useEffect(() => {
    const stop = runtime.observeSnapshot<unknown>(AGENT_PROXY.snapshots.requestLogsIndex, params, {
      next: () => scheduleRefresh(),
    }, { eventTypes: [AGENT_PROXY.events.requestLogged] });
    return () => { void stop(); };
  }, [runtime, paramsKey, scheduleRefresh]); // eslint-disable-line react-hooks/exhaustive-deps -- params 序列化后比较
  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) return;
      if (pendingWhileHiddenRef.current) {
        pendingWhileHiddenRef.current = false;
        void fetchRef.current();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // —— 整段空状态（usage-page-empty-state 的 aork 等价）：本地路由从未落库（日志总数 0）。 ——
  const [everLogged, setEverLogged] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    let active = true;
    void runtime.snapshot<RequestLogsPage>(AGENT_PROXY.snapshots.requestLogsIndex, { page: '1', pageSize: '1' })
      .then(envelope => { if (active) setEverLogged(envelope.snapshot.total > 0); })
      .catch(() => { if (active) setEverLogged(undefined); });
    return () => { active = false; };
  }, [runtime]);

  // —— 筛选选项池（供应商按请求数降序 + 计数；级联二级模型随所选供应商现查）。 ——
  const scopeParams = useMemo(() => {
    const record: Record<string, string> = {};
    if (agentFilter !== 'all') record['agent'] = agentFilter;
    record['start'] = String(range.start ?? 0);
    record['end'] = String(range.end);
    return record;
  }, [agentFilter, range]);
  const scopeKey = JSON.stringify(scopeParams);
  const [providerOptions, setProviderOptions] = useState<Array<{ name: string; count: number }>>([]);
  useEffect(() => {
    let active = true;
    void runtime.snapshot<{ providers: Array<{ name: string; count: number }>; models: Array<{ name: string; count: number }> }>(AGENT_PROXY.snapshots.requestLogScopes, JSON.parse(scopeKey) as Record<string, string>)
      .then(envelope => { if (active) setProviderOptions(envelope.snapshot.providers); })
      .catch(() => { if (active) setProviderOptions([]); });
    return () => { active = false; };
  }, [runtime, scopeKey]);
  // 选中项掉出列表时补回（计数 0），保证看得见、能清除。
  const scopedProviderOptions = useMemo(() => {
    if (providerFilter !== undefined && !providerOptions.some(option => option.name === providerFilter)) {
      return [...providerOptions, { name: providerFilter, count: 0 }].sort((a, b) => b.count - a.count);
    }
    return providerOptions;
  }, [providerOptions, providerFilter]);
  const providerTotal = useMemo(() => scopedProviderOptions.reduce((sum, option) => sum + option.count, 0), [scopedProviderOptions]);

  // —— 表格固定列：第一列实测宽（第二列贴左的偏移）与是否已向右滚过。 ——
  const scrollerRef = useRef<HTMLDivElement>(null);
  const firstHeadRef = useRef<HTMLTableCellElement>(null);
  const [scrolled, setScrolled] = useState(false);
  const [firstColumnWidth, setFirstColumnWidth] = useState(0);
  useEffect(() => {
    const element = scrollerRef.current;
    if (!element) return;
    const measure = () => setScrolled(Math.abs(element.scrollLeft) > 0);
    measure();
    element.addEventListener('scroll', measure, { passive: true });
    return () => element.removeEventListener('scroll', measure);
  }, [data, awaitingFirst]);
  useLayoutEffect(() => {
    const cell = firstHeadRef.current;
    if (!cell) return;
    const measure = () => setFirstColumnWidth(cell.offsetWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(cell);
    return () => observer.disconnect();
  }, [visibleColumns, data, awaitingFirst]);

  // —— 新行动画（仅第一页且筛选未变时；prefers-reduced-motion 只留高亮）。 ——
  const tbodyRef = useRef<HTMLTableSectionElement>(null);
  const shownRef = useRef<{ view: string; ids: string[] } | null>(null);
  const view = JSON.stringify([page, pageSize, agentFilter, providerFilter, modelFilter, statusCode, rangePreset]);
  useLayoutEffect(() => {
    if (data === undefined) return;
    const ids = data.logs.map(log => log.requestId);
    const shown = shownRef.current;
    shownRef.current = { view, ids };
    const tbody = tbodyRef.current;
    if (page !== 1 || shown?.view !== view || tbody === null || typeof tbody.animate !== 'function') return;
    const before = new Map(shown.ids.map((id, index) => [id, index]));
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    const highlight = getComputedStyle(tbody).getPropertyValue('--aork-action-soft').trim() || 'rgba(249, 115, 21, 0.16)';
    ids.forEach((id, index) => {
      const row = tbody.rows[index];
      const from = before.get(id);
      if (row === undefined) return;
      if (from === undefined) {
        // 底色画在每个单元格上（盖得住固定列自己的底色）；叠在格子原有的阴影上。
        for (const cell of Array.from(row.cells)) {
          const own = getComputedStyle(cell).boxShadow;
          const keep = own && own !== 'none' ? `, ${own}` : '';
          cell.animate(
            [
              { boxShadow: `inset 0 0 0 100vmax ${highlight}${keep}` },
              { boxShadow: `inset 0 0 0 100vmax transparent${keep}` },
            ],
            { duration: 1200, delay: 300, easing: 'ease-in', fill: 'backwards' },
          );
        }
        if (!reduceMotion) {
          row.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, delay: 160, easing: 'ease-out', fill: 'backwards' });
        }
      } else if (from !== index && !reduceMotion) {
        row.animate(
          [
            { transform: `translateY(${(from - index) * 100}%)` },
            { transform: 'none' },
          ],
          { duration: 320, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
        );
      }
    });
  }, [data, view, page]);

  const logs = data?.logs ?? [];
  const total = data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const showStatusInTime = !visibleColumns.includes('statusCode');
  const now = new Date();

  const pinFor = (id: string, part: 'head' | 'body'): { className?: string; style?: React.CSSProperties } => {
    const index = pinnedStart.indexOf(id);
    if (index < 0) return {};
    return {
      className: joinClass(
        part === 'head' ? styles.logPinHead : styles.logPinBody,
        index === pinnedStart.length - 1 && scrolled && styles.logPinEdge,
      ),
      style: { left: index === 0 ? 0 : firstColumnWidth },
    };
  };

  const statusBadge = (log: RequestLogRecord): ReactNode => (
    <span className={styles.logStatusBadge} title={log.errorMessage ?? undefined}>{log.statusCode}</span>
  );

  const renderCell = (log: RequestLogRecord, id: string): ReactNode => {
    switch (id) {
      case 'time': {
        const fullTime = formatLogFullTime(log.createdAt);
        const provider = log.providerName ?? '未知供应商';
        return (
          <>
            <button
              type="button"
              className={styles.logTimeButton}
              title={fullTime}
              aria-label={`查看请求详情：${fullTime} ${provider}`}
              onClick={event => { event.stopPropagation(); setDetailRequestId(log.requestId); }}
            >
              {formatLogTime(log.createdAt, now)}
            </button>
            {showStatusInTime && !isSuccessLog(log) && <span style={{ marginLeft: 6 }}>{statusBadge(log)}</span>}
          </>
        );
      }
      case 'app':
        return (
          <span className={styles.logAppCell} title={AGENT_LABELS[log.agent]}>
            <BrandIcon name={log.agent} fallbackName={AGENT_LABELS[log.agent]} size={14} />
            <span aria-hidden="true">{APP_SHORT_NAMES[log.agent]}</span>
            <span className={styles.logSrOnly}>{AGENT_LABELS[log.agent]}</span>
          </span>
        );
      case 'provider': {
        const name = log.providerName ?? '未知供应商';
        return <span title={name}>{name}</span>;
      }
      case 'model': {
        const actual = log.outboundModel ?? log.model ?? '—';
        const differs = log.outboundModel !== undefined && log.model !== undefined && log.outboundModel !== log.model;
        return <span className={styles.logMono} title={differs ? `${log.model} → ${log.outboundModel}` : actual}>{actual}</span>;
      }
      case 'cost': {
        // 无定价引擎（产品决定项，见文件头注释）：成功且有 token → 灰「未定价」；否则「—」。
        const hasTokens = (log.inputTokens ?? 0) + (log.outputTokens ?? 0) > 0;
        if (!isSuccessLog(log) || !hasTokens) return <span className={styles.logMuted}>—</span>;
        return <span className={styles.logMuted}>未定价</span>;
      }
      case 'freshInput': {
        const fresh = freshInputOf(log);
        if (fresh === undefined) return <span className={styles.logMuted}>—</span>;
        const differs = log.inputTokens !== undefined && fresh !== log.inputTokens;
        return <span title={differs ? `${fmtInt(fresh)} (原始: ${fmtInt(log.inputTokens ?? 0)})` : fmtInt(fresh)}>{formatTokensCompact(fresh)}</span>;
      }
      case 'output': {
        const value = log.outputTokens;
        if (value === undefined) return <span className={styles.logMuted}>—</span>;
        return <span title={fmtInt(value)}>{formatTokensCompact(value)}</span>;
      }
      case 'cacheRead': {
        const hasCache = (log.cacheReadTokens ?? 0) > 0;
        return (
          <span
            className={joinClass(!hasCache && styles.logMuted)}
            title={`缓存命中 ${fmtInt(log.cacheReadTokens ?? 0)} · 缓存写入 ${fmtInt(log.cacheCreationTokens ?? 0)}`}
          >
            {hasCache ? formatTokensCompact(log.cacheReadTokens) : '—'}
          </span>
        );
      }
      case 'cacheWrite': {
        const value = log.cacheCreationTokens ?? 0;
        const unknown = log.agent === 'gemini' && value <= 0;
        return (
          <span className={joinClass((unknown || value <= 0) && styles.logMuted)} title={unknown ? 'Gemini 不上报缓存写入，仅上报缓存命中' : fmtInt(value)}>
            {!unknown && value > 0 ? formatTokensCompact(value) : '—'}
          </span>
        );
      }
      case 'hitRate': {
        const hitRate = hitRateOf(log);
        return (
          <span
            className={joinClass(hitRate === null && styles.logMuted)}
            title={hitRate === null ? undefined : `缓存命中 ${fmtInt(log.cacheReadTokens ?? 0)} / 可缓存输入 ${fmtInt(hitRate.cacheable)}`}
          >
            {hitRate === null ? '—' : formatHitPercent(hitRate.rate)}
          </span>
        );
      }
      case 'speed': {
        const speed = speedOf(log);
        if (speed === null || speed.tps === 0) {
          return <span className={joinClass(styles.logMuted)} title={speed?.reason}>—</span>;
        }
        return (
          <span title={timingTip(log)}>
            {formatTokensPerSecond(speed.tps)}
            <span className={styles.logUnit}>tok/s</span>
          </span>
        );
      }
      case 'firstToken': {
        const text = formatSeconds(log.firstTokenMs);
        return <span className={joinClass(text === null && styles.logMuted)} title={timingTip(log)}>{text ?? '—'}</span>;
      }
      case 'duration': {
        const text = formatSeconds(log.latencyMs);
        return (
          <span className={joinClass(text === null && styles.logMuted)} title={log.latencyMs !== undefined && log.latencyMs > 0 ? `${fmtInt(log.latencyMs)} ms` : undefined}>
            {text ?? '—'}
          </span>
        );
      }
      case 'statusCode':
        return isSuccessLog(log) ? <span>{log.statusCode}</span> : statusBadge(log);
      default:
        return null;
    }
  };

  function timingTip(log: RequestLogRecord): string | undefined {
    const duration = formatSeconds(log.latencyMs);
    const ttft = formatSeconds(log.firstTokenMs);
    if (duration === null) return undefined;
    return ttft === null ? `耗时 ${duration}` : `耗时 ${duration} · 首字 ${ttft}`;
  }

  // —— 请求详情抽屉：按 requestId 单独查询。 ——
  const [detailRequestId, setDetailRequestId] = useState<string | null>(null);
  const detail = useRequestDetail(runtime, detailRequestId);
  // 「用量设置」抽屉（request-logging-status-row-in-sheet）：数据来源卡里放
  // 「记录请求用量」只读状态行，整行点击跳到本地路由节并关闭抽屉。
  const [settingsOpen, setSettingsOpen] = useState(false);

  // 翻页条：只有一页且条数没得调时不画。
  const resizable = total > Math.min(...LOG_PAGE_SIZES);
  const paginationVisible = totalPages > 1 || resizable;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }}>
      {/* 筛选行（面板上方：时间范围 / 应用 / 供应商-模型） */}
      <div className={styles.logFilterRow}>
        <LogMenu
          align="start"
          ariaLabel="时间范围"
          label={(
            <span className={styles.logOutlineButton} title={`时间范围：${RANGE_PRESET_LABELS[rangePreset]}`}>
              <CalendarGlyph />
              {RANGE_PRESET_LABELS[rangePreset]}
              <ChevronDownGlyph />
            </span>
          )}
        >
          {close => (
            <>
              {RANGE_PRESETS.map(preset => (
                <LogMenuItem
                  key={preset}
                  checked={rangePreset === preset}
                  label={RANGE_PRESET_LABELS[preset]}
                  onClick={() => { setRangePreset(preset); close(); }}
                />
              ))}
            </>
          )}
        </LogMenu>
        <span aria-hidden="true" className={styles.logFilterSeparator} />
        <div role="group" aria-label="按应用筛选" className={styles.appSegmented}>
          <button type="button" aria-pressed={agentFilter === 'all'} className={styles.appSegmentChip} onClick={() => changeAgentFilter('all')}>全部</button>
          {AGENT_IDS.map(candidate => (
            <button
              key={candidate}
              type="button"
              aria-pressed={agentFilter === candidate}
              aria-label={AGENT_LABELS[candidate]}
              title={AGENT_LABELS[candidate]}
              className={joinClass(styles.appSegmentChip, styles.appSegmentIcon)}
              onClick={() => changeAgentFilter(candidate)}
            >
              <BrandIcon name={candidate} fallbackName={AGENT_LABELS[candidate]} size={16} />
            </button>
          ))}
        </div>
        <ProviderModelMenu
          runtime={runtime}
          scopeParamsKey={scopeKey}
          providers={scopedProviderOptions}
          providerTotal={providerTotal}
          providerFilter={providerFilter}
          modelFilter={modelFilter}
          onPick={(provider, model) => { setProviderFilter(provider); setModelFilter(model); }}
        />
        <div style={{ flex: 1 }} />
        {loggingEnabled === false && (
          <span className={styles.logMuted} style={{ fontSize: 'var(--aork-fs-caption)' }}>「记录请求用量」已关闭</span>
        )}
      </div>

      {/* 独立边框面板：44px 页签行 → 表格 → 翻页条 */}
      <section aria-label="请求日志面板" className={styles.logPanel}>
        <div className={styles.logTabRow}>
          {tabLabel ? (
            <span className={styles.logTab}>
              请求日志
              {data !== undefined && (
                <span className={styles.logCountBadge} aria-label={`共 ${fmtInt(total)} 条`}>{fmtInt(total)}</span>
              )}
            </span>
          ) : (
            data !== undefined && <span className={joinClass(styles.logTab, styles.logTabBare)}>共 {fmtInt(total)} 条</span>
          )}
          <div className={styles.logToolbar}>
            <HoverTipGlyph label="用量设置" onClick={() => setSettingsOpen(true)}>
              <SettingsGlyph />
            </HoverTipGlyph>
            {/* 状态码筛选（工具条左侧安静小钮 + 12 码表） */}
            <LogMenu
              ariaLabel={`状态码筛选：${statusCode === undefined ? '全部状态码' : `状态码 ${statusCode}`}`}
              label={(
                <span className={styles.logQuietButton} data-active={statusCode !== undefined || undefined}>
                  <FunnelGlyph />
                  {statusCode === undefined ? '状态码' : `状态码 · ${statusCode}`}
                </span>
              )}
            >
              {close => (
                <>
                  <LogMenuItem checked={statusCode === undefined} label="全部状态码" onClick={() => { setStatusCode(undefined); close(); }} />
                  {STATUS_CODE_OPTIONS.map(code => (
                    <LogMenuItem key={code} checked={statusCode === code} label={<span style={{ fontVariantNumeric: 'tabular-nums' }}>{code}</span>} onClick={() => { setStatusCode(code); close(); }} />
                  ))}
                </>
              )}
            </LogMenu>
            <span aria-hidden="true" className={styles.logToolbarSeparator} />
            {/* 列显隐菜单（纯图标钮；勾选不关；有改动时「恢复默认」） */}
            <LogMenu
              ariaLabel="请求日志的列"
              label={(
                <span className={styles.logQuietButton} data-active={Object.keys(columnsOverrides).length > 0 || undefined} style={{ padding: 0, width: 28, justifyContent: 'center' }}>
                  <ColumnsGlyph />
                </span>
              )}
            >
              {close => (
                <>
                  {REQUEST_LOG_COLUMNS.filter(column => !column.locked).map(column => (
                    <LogMenuItem
                      key={column.id}
                      keepOpen
                      checked={visibleColumns.includes(column.id)}
                      label={column.label}
                      onClick={() => setColumnsOverrides(setRequestLogColumn(columnsOverrides, column.id, !visibleColumns.includes(column.id)))}
                    />
                  ))}
                  {Object.keys(columnsOverrides).length > 0 && (
                    <>
                      <LogMenuSeparator />
                      <LogMenuItem checked={false} label="恢复默认" onClick={() => { setColumnsOverrides({}); close(); }} />
                    </>
                  )}
                </>
              )}
            </LogMenu>
          </div>
        </div>

        {/* 表体（外层只横向滚动，不做内部竖向滚动条） */}
        {awaitingFirst ? (
          <div className={styles.logSkeleton} />
        ) : loadError !== '' && data === undefined ? (
          <div style={{ padding: 16 }}>
            <Notice tone="danger" title="请求日志读取失败" actions={(
              <button type="button" className={joinClass(styles.buttonPrimary, styles.buttonNeutral, styles.buttonCompact)} onClick={() => { setAwaitingFirst(true); void fetchPage(); }}>重试</button>
            )}>
              {loadError}
            </Notice>
          </div>
        ) : (
          <div ref={scrollerRef} className={styles.logScroller}>
            <table className={styles.logTable} aria-label="请求日志">
              <thead>
                <tr className={styles.logHeadRow}>
                  {visibleColumns.map((id, index) => {
                    const pin = pinFor(id, 'head');
                    const column = COLUMN_BY_ID.get(id);
                    return (
                      <th
                        key={id}
                        ref={index === 0 ? firstHeadRef : undefined}
                        className={joinClass(
                          styles.logTh,
                          groupBreaks.has(id) && styles.logGroupGap,
                          pin.className,
                        )}
                        style={pin.style}
                      >
                        {column?.label}
                        {column?.help !== undefined && <HelpGlyph title={column.help.title} body={column.help.body} />}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody ref={tbodyRef}>
                {logs.length === 0 ? (
                  <tr>
                    <td colSpan={visibleColumns.length} className={styles.logEmpty}>暂无数据</td>
                  </tr>
                ) : (
                  logs.map(log => (
                    <tr
                      key={log.requestId}
                      className={joinClass(styles.logRow, styles.logRowInteractive)}
                      onClick={() => setDetailRequestId(log.requestId)}
                    >
                      {visibleColumns.map(id => {
                        const pin = pinFor(id, 'body');
                        return (
                          <td
                            key={id}
                            className={joinClass(
                              styles.logTd,
                              groupBreaks.has(id) && styles.logGroupGap,
                              id === 'model' && styles.logMono,
                              pin.className,
                            )}
                            style={pin.style}
                          >
                            {renderCell(log, id)}
                          </td>
                        );
                      })}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* 翻页条（44px 浅底：左总数+条数下拉，右 ‹/页码框/›） */}
        {paginationVisible && (
          <TablePagination
            page={page}
            totalPages={totalPages}
            total={total}
            onPageChange={setPage}
            pageSize={pageSize}
            onPageSizeChange={size => {
              // 换条数后停在包含当前第一行的那一页。
              setPage(Math.floor(((page - 1) * pageSize) / size) + 1);
              setPageSizeChoice(String(size));
              writeRememberedChoice(LOG_PAGE_SIZE_KEY, String(size));
            }}
          />
        )}
      </section>

      {/* 关闭日志开关时的提示（不再压在表格上方：正式入口在「用量设置」抽屉的只读行） */}
      {loggingEnabled === false && everLogged !== false && (
        <p className={styles.logLoggingHint}>
          「记录请求用量」已关闭：本地路由不会落库新请求。
          <button type="button" className={styles.linkButton} onClick={onOpenRoutingSettings}>去设置开启</button>
        </p>
      )}

      {/* 整段空状态（本地路由从未落库） */}
      {everLogged === false && total === 0 && (
        <div className={styles.logEmptyState}>
          <p className={styles.logEmptyTitle}>还没有用量数据</p>
          <p className={styles.logEmptyBody}>开启「记录请求用量」并产生经路由的请求后，明细会记在这里。</p>
        </div>
      )}

      <RequestDetailSheet requestId={detailRequestId} detail={detail} onClose={() => setDetailRequestId(null)} />

      {/* 用量设置抽屉（request-logging-status-row-in-sheet：数据来源卡内的只读状态行，
          整行点击跳到本地路由节并关闭抽屉） */}
      <Sheet open={settingsOpen} onClose={() => setSettingsOpen(false)} title="用量设置" width={420} dismissOnOutsideClick>
        <section className={styles.detailSection}>
          <h3 className={styles.detailSectionTitle}>数据来源</h3>
          <div className={styles.detailCard} style={{ padding: 0 }}>
            <button type="button" className={styles.logSettingsRow} onClick={() => { setSettingsOpen(false); onOpenRoutingSettings(); }}>
              <span className={styles.logSettingsRowLabel}>
                记录请求用量
                <HelpTip title="记录请求用量是什么">经路由服务的请求逐条记录，带状态码、耗时和首字时间。</HelpTip>
              </span>
              <span className={styles.logSettingsRowTrailing}>
                <span className={styles.logSettingsRowState}>{loggingEnabled ? '已开启' : '已关闭'}</span>
                <ChevronRightGlyph />
              </span>
            </button>
          </div>
        </section>
      </Sheet>
    </div>
  );

  function changeAgentFilter(next: AgentFilter): void {
    setAgentFilter(previous => {
      if (next !== previous) {
        // 切应用清掉下游筛选，避免留下在新范围内查无数据的组合。
        setProviderFilter(undefined);
        setModelFilter(undefined);
      }
      return next;
    });
  }
}

/** 表头「?」说明：复用共享 HelpTip（portal 到 body，不被滚动容器裁剪）。 */
function HelpGlyph({ title, body }: { title: string; body: string }): ReactNode {
  return <HelpTip title={title}>{body}</HelpTip>;
}

/** 级联下拉（供应商 / 模型）：一级「全部供应商」与各供应商（按请求数降序、勾选、计数），
 * 展开二级模型列表（「全部模型」+ 各模型计数；选中项掉出补回计数 0）。 */
function ProviderModelMenu({ runtime, scopeParamsKey, providers, providerTotal, providerFilter, modelFilter, onPick }: {
  runtime: UiRuntime;
  scopeParamsKey: string;
  providers: ReadonlyArray<{ name: string; count: number }>;
  providerTotal: number;
  providerFilter: string | undefined;
  modelFilter: string | undefined;
  onPick(provider: string | undefined, model: string | undefined): void;
}): ReactNode {
  const [expanded, setExpanded] = useState<string | undefined>(undefined);
  const [models, setModels] = useState<Array<{ name: string; count: number }>>([]);
  useEffect(() => {
    if (expanded === undefined) return;
    let active = true;
    const base = JSON.parse(scopeParamsKey) as Record<string, string>;
    void runtime.snapshot<{ models: Array<{ name: string; count: number }> }>(AGENT_PROXY.snapshots.requestLogScopes, { ...base, provider: expanded })
      .then(envelope => { if (active) setModels(envelope.snapshot.models); })
      .catch(() => { if (active) setModels([]); });
    return () => { active = false; };
  }, [runtime, scopeParamsKey, expanded]);
  const selected = providerFilter !== undefined;
  return (
    <LogMenu
      align="start"
      ariaLabel="按供应商与模型筛选"
      label={(
        <span className={styles.logOutlineButton} title={`${providerFilter ?? '供应商'} / ${modelFilter ?? '全部模型'}`} style={{ maxWidth: 260 }}>
          <ListTreeGlyph />
          <span className={styles.logOutlineLabel}>{providerFilter ?? '供应商'} / {modelFilter ?? '模型'}</span>
          <ChevronDownGlyph />
        </span>
      )}
    >
      {close => (
        <div className={styles.logCascadeScroll}>
          <LogMenuItem
            checked={!selected}
            label="全部供应商"
            meta={fmtInt(providerTotal)}
            onClick={() => { onPick(undefined, undefined); setExpanded(undefined); close(); }}
          />
          {providers.map(option => {
            const active = providerFilter === option.name;
            const options = active && modelFilter !== undefined && !models.some(entry => entry.name === modelFilter)
              ? [...models, { name: modelFilter, count: 0 }].sort((a, b) => b.count - a.count)
              : models;
            return (
              <div key={option.name}>
                <div style={{ display: 'flex', alignItems: 'stretch' }} data-keep-menu>
                  <LogMenuItem
                    checked={active}
                    label={<span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{option.name}</span>}
                    meta={fmtInt(option.count)}
                    title={option.name}
                    onClick={() => { onPick(active ? undefined : option.name, undefined); setExpanded(undefined); close(); }}
                  />
                  <button
                    type="button"
                    aria-label={`${option.name} 的模型`}
                    aria-expanded={expanded === option.name}
                    className={styles.logCascadeToggle}
                    onClick={() => setExpanded(previous => (previous === option.name ? undefined : option.name))}
                  >
                    <ChevronRightGlyph />
                  </button>
                </div>
                {expanded === option.name && (
                  <div style={{ paddingLeft: 12 }}>
                    <LogMenuItem
                      checked={active && modelFilter === undefined}
                      label="全部模型"
                      meta={fmtInt(option.count)}
                      onClick={() => { onPick(option.name, undefined); close(); }}
                    />
                    {options.map(entry => (
                      <LogMenuItem
                        key={entry.name}
                        checked={active && modelFilter === entry.name}
                        label={<span className={styles.logMono}>{entry.name}</span>}
                        meta={fmtInt(entry.count)}
                        title={entry.name}
                        onClick={() => { onPick(option.name, entry.name); close(); }}
                      />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </LogMenu>
  );
}

/** 翻页条（TablePagination 语义：44px 浅底条；一页且条数没得调时不画）。 */
function TablePagination({ page, totalPages, total, onPageChange, pageSize, onPageSizeChange }: {
  page: number;
  totalPages: number;
  total: number;
  onPageChange(next: number): void;
  pageSize: number;
  onPageSizeChange(next: number): void;
}): ReactNode {
  const [pageDraft, setPageDraft] = useState<string | null>(null);
  useEffect(() => { setPageDraft(null); }, [page]);
  const commitPageDraft = () => {
    if (pageDraft === null) return;
    const trimmed = pageDraft.trim();
    setPageDraft(null);
    if (!/^\d+$/.test(trimmed)) return;
    const parsed = Number(trimmed);
    if (parsed < 1 || parsed > totalPages) return;
    onPageChange(parsed);
  };
  const resizable = total > Math.min(...LOG_PAGE_SIZES);
  return (
    <div className={styles.logPagination}>
      <span style={{ fontVariantNumeric: 'tabular-nums' }}>共 {fmtInt(total)} 条记录</span>
      {resizable && (
        <select
          className={styles.logPageSizeSelect}
          value={String(pageSize)}
          aria-label="每页条数"
          onChange={event => {
            const size = Number(event.target.value);
            if (LOG_PAGE_SIZES.includes(size as (typeof LOG_PAGE_SIZES)[number]) && size !== pageSize) onPageSizeChange(size);
          }}
        >
          {LOG_PAGE_SIZES.map(size => <option key={size} value={size}>{`每页 ${size} 条`}</option>)}
        </select>
      )}
      <div style={{ flex: 1 }} />
      <button type="button" className={styles.logPageNav} aria-label="上一页" disabled={page <= 1} onClick={() => onPageChange(Math.max(1, page - 1))}>
        <svg {...GLYPH} style={{ width: 14, height: 14 }}><path d="m15 18-6-6 6-6" /></svg>
      </button>
      <span className={styles.logPageText}>
        <input
          type="text"
          inputMode="numeric"
          aria-label="页码"
          className={styles.logPageInput}
          value={pageDraft ?? String(page)}
          onChange={event => setPageDraft(event.target.value)}
          onFocus={event => event.target.select()}
          onBlur={commitPageDraft}
          onKeyDown={event => {
            if (event.key === 'Enter') commitPageDraft();
            if (event.key === 'Escape') setPageDraft(null);
          }}
        />
        <span aria-hidden="true">/ {fmtInt(totalPages)}</span>
      </span>
      <button type="button" className={styles.logPageNav} aria-label="下一页" disabled={page >= totalPages} onClick={() => onPageChange(Math.min(totalPages, page + 1))}>
        <svg {...GLYPH} style={{ width: 14, height: 14 }}><path d="m9 18 6-6-6-6" /></svg>
      </button>
    </div>
  );
}

/** 详情查询（按 requestId 单独查询；undefined = 未打开，null = 查过但不存在）。 */
interface DetailState {
  status: 'idle' | 'loading' | 'ready' | 'missing' | 'error';
  record: RequestLogRecord | null;
  error: string;
}

function useRequestDetail(runtime: UiRuntime, requestId: string | null): DetailState & { retry(): void } {
  const [state, setState] = useState<DetailState>({ status: 'idle', record: null, error: '' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (requestId === null) {
      setState({ status: 'idle', record: null, error: '' });
      return;
    }
    let active = true;
    setState(previous => ({ status: 'loading', record: previous.status === 'ready' ? previous.record : null, error: '' }));
    void runtime.snapshot<RequestLogRecord | null>(AGENT_PROXY.snapshots.requestLogDetail, { requestId })
      .then(envelope => {
        if (!active) return;
        const record = envelope.snapshot;
        setState(record === null || record === undefined
          ? { status: 'missing', record: null, error: '' }
          : { status: 'ready', record, error: '' });
      })
      .catch(failure => {
        if (!active) return;
        setState({ status: 'error', record: null, error: failure instanceof Error ? failure.message : String(failure) });
      });
    return () => { active = false; };
  }, [runtime, requestId, attempt]);
  return { ...state, retry: () => setAttempt(value => value + 1) };
}

/** 请求详情抽屉（420 右滑；标题「请求详情」；基本信息 / Tokens 用量 / 成本明细 / 性能 /
 * 错误信息五节；加载 320px 脉冲 / 失败红色通知 + 重试 / 未找到居中）。 */
function RequestDetailSheet({ requestId, detail, onClose }: {
  requestId: string | null;
  detail: DetailState & { retry(): void };
  onClose(): void;
}): ReactNode {
  const record = detail.record;
  return (
    <Sheet open={requestId !== null} onClose={onClose} title="请求详情" width={420} dismissOnOutsideClick>
      {detail.status === 'loading' ? (
        <div className={styles.logSkeleton} style={{ height: 320 }} />
      ) : detail.status === 'error' ? (
        <Notice
          tone="danger"
          title="请求详情加载失败"
          actions={(
            <button type="button" className={joinClass(styles.buttonPrimary, styles.buttonNeutral, styles.buttonCompact)} onClick={() => detail.retry?.()}>重试</button>
          )}
        >
          {detail.error}
        </Notice>
      ) : detail.status === 'missing' || record === null ? (
        <p className={styles.logEmpty} style={{ paddingTop: 40, paddingBottom: 40 }}>请求未找到</p>
      ) : (
        <DetailBody record={record} />
      )}
    </Sheet>
  );
}

/** 详情行（左标签 12px 次要色、右值右对齐可截断；ID/模型等宽）。 */
function DetailRow({ label, value, mono, strong, muted, title, copy }: {
  label: string;
  value: ReactNode;
  mono?: boolean | undefined;
  strong?: boolean | undefined;
  muted?: boolean | undefined;
  title?: string | undefined;
  copy?: boolean | undefined;
}): ReactNode {
  return (
    <div className={styles.detailRow}>
      <dt className={styles.detailLabel}>{label}</dt>
      <dd
        className={joinClass(
          styles.detailValue,
          mono && styles.detailValueMono,
          strong && styles.detailValueStrong,
          muted && styles.detailValueMuted,
        )}
        title={title ?? (typeof value === 'string' ? value : undefined)}
      >
        {value}
      </dd>
      {copy && <CopyRowButton value={typeof value === 'string' ? value : ''} />}
    </div>
  );
}

/** 行尾 24px 复制钮（请求 ID 行）。 */
function CopyRowButton({ value }: { value: string }): ReactNode {
  const onCopy = () => {
    void navigator.clipboard?.writeText(value)
      .then(() => toast.success('已复制请求 ID'))
      .catch(() => toast.error('复制失败'));
  };
  return (
    <button type="button" className={styles.detailCopyButton} aria-label="复制请求 ID" onClick={onCopy}>
      <CopyGlyph />
    </button>
  );
}

function DetailSection({ title, children }: { title: string; children: ReactNode }): ReactNode {
  return (
    <section className={styles.detailSection}>
      <h3 className={styles.detailSectionTitle}>{title}</h3>
      <dl className={styles.detailCard}>{children}</dl>
    </section>
  );
}

function DetailBody({ record }: { record: RequestLogRecord }): ReactNode {
  const actualModel = record.outboundModel ?? record.model ?? '—';
  const fresh = freshInputOf(record);
  const differs = record.inputTokens !== undefined && fresh !== undefined && fresh !== record.inputTokens;
  const success = isSuccessLog(record);
  const hasTokens = (record.inputTokens ?? 0) + (record.outputTokens ?? 0) > 0;
  const unpriced = success && hasTokens; // 无定价引擎：成功且有 token =「未定价」
  const speed = speedOf(record);
  const duration = formatSeconds(record.latencyMs);
  const ttft = formatSeconds(record.firstTokenMs);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <DetailSection title="基本信息">
        <DetailRow label="时间" value={new Date(record.createdAt).toLocaleString('zh-CN', { hour12: false })} />
        <DetailRow label="应用" value={AGENT_LABELS[record.agent]} />
        <DetailRow label="供应商" value={record.providerName ?? '未知供应商'} />
        <DetailRow label="供应商 ID" value={record.providerId} mono />
        <DetailRow label="模型" value={actualModel} mono />
        {record.outboundModel !== undefined && record.model !== undefined && record.outboundModel !== record.model && (
          <DetailRow label="请求模型" value={record.model} mono />
        )}
        <DetailRow label="来源" value={`路由服务 · 状态码 ${record.statusCode ?? '—'}`} title="proxy" />
        <DetailRow label="请求 ID" value={record.requestId} mono copy />
      </DetailSection>

      <DetailSection title="Tokens 用量">
        <DetailRow label="新增输入" value={fresh === undefined ? '—' : differs ? `${fmtInt(fresh)} (原始: ${fmtInt(record.inputTokens ?? 0)})` : fmtInt(fresh)} />
        <DetailRow label="输出" value={record.outputTokens === undefined ? '—' : fmtInt(record.outputTokens)} />
        <DetailRow label="缓存命中" value={record.cacheReadTokens === undefined ? '—' : fmtInt(record.cacheReadTokens)} />
        <DetailRow label="缓存写入" value={record.cacheCreationTokens === undefined ? '—' : fmtInt(record.cacheCreationTokens)} />
      </DetailSection>

      <DetailSection title="成本明细（USD）">
        <DetailRow label="新增输入" value={unpriced ? '未定价' : '—'} muted={unpriced} />
        <DetailRow label="输出" value={unpriced ? '未定价' : '—'} muted={unpriced} />
        <DetailRow label="缓存命中" value={unpriced ? '未定价' : '—'} muted={unpriced} />
        <DetailRow label="缓存写入" value={unpriced ? '未定价' : '—'} muted={unpriced} />
        <div className={styles.detailRowTotal}>
          <DetailRow label="合计" value={unpriced ? '未定价' : '—'} muted={unpriced} strong={!unpriced} />
        </div>
      </DetailSection>

      <DetailSection title="性能">
        <DetailRow
          label="速度"
          value={speed !== null && speed.tps > 0 ? `${formatTokensPerSecond(speed.tps)} tok/s` : (speed?.reason ?? '—')}
          muted={speed === null || speed.tps === 0}
        />
        <DetailRow label="首字" value={ttft ?? '—'} muted={ttft === null} />
        <DetailRow label="耗时" value={duration ?? '—'} muted={duration === null} title={record.latencyMs !== undefined && record.latencyMs > 0 ? `${fmtInt(record.latencyMs)} ms` : undefined} />
      </DetailSection>

      {record.errorMessage !== undefined && (
        <section className={styles.detailSection}>
          <h3 className={styles.detailSectionTitle} style={{ color: 'var(--aork-danger-text)' }}>错误信息</h3>
          <p className={styles.detailError}>{record.errorMessage}</p>
        </section>
      )}
    </div>
  );
}
