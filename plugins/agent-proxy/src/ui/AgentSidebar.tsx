/**
 * agent-proxy 设置页左栏（cc-switch 主导航裁剪移植；源：
 * /home/isatis/gh/cc-switch/src/components/shell/Sidebar.tsx 的 MainDirectory）。
 *
 * 结构：顶条 44（品牌字 + 展开 / 收起钮）→ 运行配置与 Agent 分组 → 分隔线 → 全局入口
 * （应用 / 本地路由 / 出站代理 / 请求日志）。中间内容区由 AgentProxySettings 按 page 切换。
 * - Agent 行（cc AppNavItem）：16px 品牌图标 + 名称；行尾是「路由」模式药丸（modeTag，
 *   未选中时才画——选中的应用，页头下面的模式行已经写明）或「需要处理」红点
 *   （useSidebarStatus：有路由绑定但路由服务没在运行，红点压过药丸）。选中行铺
 *   --aork-selected 并挂 aria-current="page"；未注册 / 未检测到程序的 Agent 灰显不可点，
 *   原因放 title。
 * - 全局行（cc NavItem）：18px 线性图标 + 名称。
 * - 收起时成 56 宽图标轨：每行只剩 20px 图标，名称由 title 报；状态压成图标角标
 *   （红 = 需要处理、青 = 路由生效或待生效）。文字不换行、被裁掉而不是挤成两行。
 * 展开 / 收起的状态机见 AgentProxySettings 的 useSideNavCollapsed。
 */
import type { ReactNode } from 'react';
import { AGENT_LABELS } from '../contracts.js';
import type { AgentId } from '../contracts.js';
import { BrandIcon } from './brandIcons.js';
import { HoverTip, joinClasses } from './shared.js';
import styles from './proxy.module.css';

/** 左栏可达的全局页（三个 Agent 页之外的目的地）。 */
export type GlobalPageKey = 'routing' | 'proxy' | 'logs';
export type AgentSettingsPageKey = 'apps' | 'profiles';

/** 设置页当前所在：某个 Agent 的配置页，或某个全局页。 */
export type AgentProxyPageKey = AgentId | GlobalPageKey | AgentSettingsPageKey;

/** 左栏全局行的顺序。 */
export const GLOBAL_PAGE_KEYS: readonly GlobalPageKey[] = ['routing', 'proxy', 'logs'];

const STROKE = { fill: 'none', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

export interface PageGlyphProps {
  size?: number | undefined;
}

// lucide 线性图标 → 手写 SVG（无 lucide-react 依赖）；线宽 1.5，同 Sidebar NavItem。

function RouteGlyph({ size = 18 }: PageGlyphProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" strokeWidth={1.5} aria-hidden="true" {...STROKE}>
      <circle cx="6" cy="19" r="3" />
      <path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15" />
      <circle cx="18" cy="5" r="3" />
    </svg>
  );
}

function GlobeGlyph({ size = 18 }: PageGlyphProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" strokeWidth={1.5} aria-hidden="true" {...STROKE}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
      <path d="M2 12h20" />
    </svg>
  );
}

function LogsGlyph({ size = 18 }: PageGlyphProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" strokeWidth={1.5} aria-hidden="true" {...STROKE}>
      <path d="M3 3v18h18" />
      <path d="M18 17V9" />
      <path d="M13 17V5" />
      <path d="M8 17v-3" />
    </svg>
  );
}

function AppsGlyph({ size = 18 }: PageGlyphProps): ReactNode {
  return <svg width={size} height={size} viewBox="0 0 24 24" strokeWidth={1.5} aria-hidden="true" {...STROKE}>
    <rect x="3.5" y="3.5" width="6" height="6" rx="1" />
    <rect x="14.5" y="3.5" width="6" height="6" rx="1" />
    <rect x="3.5" y="14.5" width="6" height="6" rx="1" />
    <rect x="14.5" y="14.5" width="6" height="6" rx="1" />
  </svg>;
}

function ProfilesGlyph({ size = 18 }: PageGlyphProps): ReactNode {
  return <svg width={size} height={size} viewBox="0 0 24 24" strokeWidth={1.5} aria-hidden="true" {...STROKE}>
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <path d="m7 9 3 3-3 3m6 0h4" />
  </svg>;
}

const SETTINGS_PAGE_META = {
  apps: { label: '应用', Glyph: AppsGlyph },
  profiles: { label: '运行配置', Glyph: ProfilesGlyph },
};

function ChevronsLeftGlyph(): ReactNode {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" strokeWidth={1.5} aria-hidden="true" {...STROKE}>
      <path d="m11 17-5-5 5-5" />
      <path d="m18 17-5-5 5-5" />
    </svg>
  );
}

function ChevronsRightGlyph(): ReactNode {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" strokeWidth={1.5} aria-hidden="true" {...STROKE}>
      <path d="m6 17 5-5-5-5" />
      <path d="m13 17 5-5-5-5" />
    </svg>
  );
}

interface GlobalPageMeta {
  label: string;
  /** 页头「?」说明卡的正文。 */
  help: string;
  Glyph: (props: PageGlyphProps) => ReactNode;
}

/** 全局页的名称、页头说明与图标：左栏行和中间页头共用同一份。 */
export const GLOBAL_PAGE_META: Readonly<Record<GlobalPageKey, GlobalPageMeta>> = {
  routing: {
    label: '本地路由',
    help: '路由模式下，请求先经过本机的路由服务再转给供应商，进入路由时自动启动。这里调整监听地址与端口、查看正在使用路由的应用，并调各应用的超时、重试和熔断参数。',
    Glyph: RouteGlyph,
  },
  proxy: {
    label: '出站代理',
    help: '配置所有出站请求使用的代理（拉模型、端点测速、流检测与路由转发等）。回环地址请求直连，不走此代理。',
    Glyph: GlobeGlyph,
  },
  logs: {
    label: '请求日志',
    help: '经路由服务的请求逐条记录，带状态码、耗时和首字时间。需要先在「本地路由」里开启「记录请求用量」。',
    Glyph: LogsGlyph,
  },
};

/** 一个 Agent 在左栏的投影（页面层按 agents.overview / 路由绑定 / 路由服务状态算好）。 */
export interface AgentNavItem {
  id: AgentId;
  selected: boolean;
  /** 还在检测 / 未在宿主注册 / 未检测到程序：灰显不可点，原因见 title。 */
  disabled: boolean;
  /** 处于路由（全局默认或任一工作区覆盖）：未选中行画「路由」药丸。 */
  routeBound: boolean;
  /** 需要处理：有路由绑定但路由服务没在运行（压过药丸）。 */
  alert: boolean;
  /** 行的悬停说明：不可点的原因、「· 需要处理」或「：路由生效或待生效」；无则 undefined。 */
  title: string | undefined;
}

export interface AgentSidebarProps {
  page: AgentProxyPageKey;
  agents: readonly AgentNavItem[];
  settingsPages: readonly AgentSettingsPageKey[];
  collapsed: boolean;
  onToggle(): void;
  onSelectAgent(id: AgentId): void;
  onSelectPage(page: GlobalPageKey | AgentSettingsPageKey): void;
}

export function AgentSidebar({ page, agents, settingsPages, collapsed, onToggle, onSelectAgent, onSelectPage }: AgentSidebarProps): ReactNode {
  const toggleLabel = collapsed ? '展开侧栏' : '收起侧栏';
  const navRow = (key: GlobalPageKey | AgentSettingsPageKey) => {
    const meta = key === 'apps' || key === 'profiles' ? SETTINGS_PAGE_META[key] : GLOBAL_PAGE_META[key];
    const selected = page === key;
    return (
      <button
        key={key}
        type="button"
        aria-label={collapsed ? meta.label : undefined}
        aria-current={selected ? 'page' : undefined}
        title={collapsed ? meta.label : undefined}
        className={joinClasses(collapsed ? styles.sideNavRailItem : styles.sideNavItem, selected && styles.sideNavItemSelected)}
        onClick={() => onSelectPage(key)}
      >
        <span className={collapsed ? styles.sideNavRailGlyph : styles.sideNavItemGlyph} aria-hidden="true">
          <meta.Glyph size={collapsed ? 20 : 18} />
        </span>
        {!collapsed && <span className={styles.sideNavItemLabel}>{meta.label}</span>}
      </button>
    );
  };
  return (
    <nav className={joinClasses(styles.sideNav, collapsed && styles.sideNavCollapsed)} aria-label="Agent 配置导航">
      <div className={styles.sideNavSticky}>
        {/* 顶条（cc SidebarTopBar）：品牌字在左、收起钮在右；收起后只剩居中的展开钮 */}
        <div className={styles.sideNavTopBar}>
          {!collapsed && <span className={styles.sideNavBrand}>Agent</span>}
          <HoverTip content={toggleLabel}>
            <button
              type="button"
              className={styles.sideNavToggle}
              aria-label={toggleLabel}
              aria-expanded={!collapsed}
              onClick={onToggle}
            >
              {collapsed ? <ChevronsRightGlyph /> : <ChevronsLeftGlyph />}
            </button>
          </HoverTip>
        </div>

        {settingsPages.includes('profiles') && (
          <div role="group" aria-label="Agent 管理" className={styles.sideNavGroup}>
            {navRow('profiles')}
          </div>
        )}

        <div role="group" aria-label="Agent 类型" className={styles.sideNavGroup}>
          {agents.map(agent => (
            <AgentNavRow key={agent.id} agent={agent} collapsed={collapsed} onSelect={onSelectAgent} />
          ))}
        </div>

        <div role="separator" className={styles.sideNavDivider} />

        <div role="group" aria-label="全局设置" className={styles.sideNavGroup}>
          {settingsPages.includes('apps') && navRow('apps')}
          {GLOBAL_PAGE_KEYS.map(navRow)}
        </div>
      </div>
    </nav>
  );
}

/** Agent 行：展开 = 图标 + 名称 + 状态；收起 = 图标轨一行，名称与状态都压进提示和角标。 */
function AgentNavRow({ agent, collapsed, onSelect }: {
  agent: AgentNavItem;
  collapsed: boolean;
  onSelect(id: AgentId): void;
}): ReactNode {
  const label = AGENT_LABELS[agent.id];
  const current = agent.selected ? 'page' : undefined;
  const selectedClass = agent.selected ? styles.sideNavItemSelected : undefined;

  // 图标自身的原生提示一律关掉（title=""）：说明由行按钮的 title / aria-label 承担
  if (collapsed) {
    // 图标角标（cc Sidebar marker）：需要处理压过路由
    const marker = agent.alert
      ? styles.sideNavMarkerAlert
      : agent.routeBound && !agent.disabled ? styles.sideNavMarkerRoute : undefined;
    const tip = agent.title ?? label;
    return (
      <button
        type="button"
        className={joinClasses(styles.sideNavRailItem, selectedClass)}
        aria-label={tip}
        title={tip}
        aria-current={current}
        disabled={agent.disabled}
        onClick={() => onSelect(agent.id)}
      >
        <span className={styles.sideNavRailGlyph}>
          <BrandIcon name={agent.id} fallbackName={label} size={20} title="" />
          {marker && <span aria-hidden="true" className={joinClasses(styles.sideNavRailMarker, marker)} />}
        </span>
      </button>
    );
  }

  // 非选中行的模式药丸（cc Sidebar modeTag）：路由 = route soft 底字；直连不显示。
  // 选中的应用不再显示药丸：页头下面的模式行已经写明。
  const showModeTag = agent.routeBound && !agent.disabled && !agent.selected;

  return (
    <button
      type="button"
      className={joinClasses(styles.sideNavItem, selectedClass)}
      aria-current={current}
      title={agent.title}
      disabled={agent.disabled}
      onClick={() => onSelect(agent.id)}
    >
      <span className={styles.sideNavItemGlyph} aria-hidden="true">
        <BrandIcon name={agent.id} fallbackName={label} size={16} title="" />
      </span>
      <span className={styles.sideNavItemLabel}>{label}</span>
      {agent.alert ? (
        <span role="img" aria-label="需要处理" title={`${label} · 需要处理`} className={styles.sideNavAlertDot} />
      ) : showModeTag && (
        <span className={styles.sideNavModeTag}>路由</span>
      )}
    </button>
  );
}
