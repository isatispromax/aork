/**
 * 两步式预设选择器（源：/home/isatis/gh/cc-switch/src/components/providers/forms/
 * ProviderPresetSelector.tsx + presetStep.tsx + presetGroups.ts 合并裁剪）：
 * - 第 1 步：添加页内容区里选（常驻搜索 + 左侧分类 + 两列列表；⌘F 回搜索框）。
 *   与 cc 同构：step 初始固定 'pick'，且每次打开表单都重新挂载（client.tsx 条件渲染）
 *   天然重置回第 1 步；只有点预设行 / 自定义行（pick）才进第 2 步，'custom' 只是
 *   表单的默认选中值，不驱动切步；
 * - 第 2 步：表单顶部只剩一条「预设条」（图标 + 名称 + 域名 + 需要路由徽章 + 「更换」）；
 * - 同一家的多版本（presetFamilies）：预设条里按「套餐 × 地区」分段/下拉切换，
 *   手动改过表单先确认再切（useFormEditedSince 原样移植）；
 * - 归组口径与 shared.presetGroup 同一函数（非枚举 category 一律归 thirdparty），
 *   导航计数、点击过滤、「全部」分段同口径；版本控件都在 data-preset-selector 标记内，
 *   下拉切版本不会被误判成「已手动编辑表单」；
 * - requiresOAuth 的预设（托管账号登录）在 aork 没有登录能力：行照列但禁选并说明原因，
 *   避免产出保存不了的卡。
 * Radix SegmentedControl / Select → 原生按钮组 / select；t() → 中文常量。
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { AgentId } from '../contracts.js';
import { universalProviderPresets } from '../shared/presets/universalProviderPresets.js';
import { BrandIcon, hasBrandIcon } from './brandIcons.js';
import {
  presetNeedsRouting,
  presetRowNeedsRouting,
  getVisiblePresetRows,
  presetVersions,
  presetVersionLayout,
  presetVersionShortLabel,
  presetVersionLabel,
  presetRowName,
  presetDomain,
  presetDisplayName,
  presetGroup,
  presetRowGroup,
  PRESET_GROUP_ORDER,
  familyDisplayName,
  presetPlanLabel,
  presetRegionLabel,
  loginAccountKey,
  LOGIN_ACCOUNT_TEXT,
  sectionPresetRows,
  joinClasses,
  ConfirmDialog,
  SegmentedControl,
  type PresetEntry,
  type PresetGroup,
  type PresetRowItem,
  type VisiblePresetRow,
} from './shared.js';
import styles from './proxy.module.css';

// ─── 文案（cc-switch zh.json providerPreset.*）──────────────────────────────

/** 选中分类时的分组提示行（zh.json providerPreset.groupHint；plugin 组无预设，裁剪）。 */
const GROUP_HINTS: Record<string, string> = {
  login: '不用 API Key，用已有账号登录。除 Claude 以外都要经过路由。',
  vendor: '厂商自己的 API 和编程套餐。同一家的国内站、海外站、套餐合成一行，下一步再选版本。',
  thirdparty: '聚合多家模型的平台，或转售官方模型的中转服务。',
  cloud: '用云厂商账号调用模型。',
  local: '在本机运行的推理服务，先启动服务并下载模型。Key 填占位值即可。',
  universal: '一次配置，同步到 Claude Code、Codex、Gemini CLI。',
};

/** 左侧分类与「全部」段标题（zh.json providerPreset.group；local 按 cc 用「本地」）。 */
const GROUP_LABELS: Record<string, string> = {
  all: '全部',
  login: '账号登录',
  vendor: '模型厂商',
  thirdparty: '第三方平台',
  cloud: '云服务商',
  local: '本地',
};

const CUSTOM_BAR_TEXT = '自定义配置 · 手动填写所有字段';
const CUSTOM_DETAIL_TEXT = '手动填写请求地址和 API Key';
const USE_CUSTOM_TEXT = '用自定义配置添加';
const UNIVERSAL_DETAIL_TEXT = '同步到 Claude Code、Codex、Gemini CLI';
/** aork 无跨应用存储与同步引擎：统一供应商行禁选，入口位置说明取舍（完整功能待清单外立项）。 */
const UNIVERSAL_LOCKED_TEXT = '统一供应商需要跨应用存储与同步，本插件暂未支持，暂时不能从这里创建。';
/** aork 裁掉了托管账号登录（useProviderActions 头注释）：requiresOAuth 预设禁选的原因。 */
const OAUTH_LOCKED_TEXT = '需要账号登录，本插件暂未支持托管登录，暂不可选。';

export interface ProviderPresetSelectorProps {
  agent: AgentId;
  selectedPresetId: string | null;
  presetEntries: PresetEntry[];
  /** 第 2 步「更换」回到第 1 步；onPresetChange('custom') 表示自定义。 */
  onPresetChange: (value: string) => void;
  /** 切步上报（'pick' 选预设 / 'form' 预设条）：外壳据此切正文内边距与未保存登记。 */
  onStepChange?: ((step: 'pick' | 'form') => void) | undefined;
  /** 外壳请求回第 1 步（第 2 步的顶栏返回 / ESC）：信号自增一次回一步（状态不丢）。 */
  backToPickSignal?: number | undefined;
}

/**
 * 两步外壳状态（presetStep 并入）：'pick' 选预设 / 'form' 显示预设条。
 * 切步只由点击驱动（pick / 「更换」），不在 effect 里看 selectedPresetId——
 * 否则初始 'custom' 会直接把用户送进第 2 步，重复点同一行也无法回第 2 步。
 * `onStepChange`：切步上报给外壳（选预设步去掉正文内边距、暂停未保存登记）。
 */
export function ProviderPresetSelector({ agent, selectedPresetId, presetEntries, onPresetChange, onStepChange, backToPickSignal }: ProviderPresetSelectorProps): ReactNode {
  const [step, setStep] = useState<'pick' | 'form'>('pick');
  // 外壳的返回信号：选择器回第 1 步（切步上报由 ProviderForm 的同源 effect 负责，不重复）
  useEffect(() => {
    if ((backToPickSignal ?? 0) > 0) setStep('pick');
  }, [backToPickSignal]);

  const entry = selectedPresetId && selectedPresetId !== 'custom' ? presetEntries.find(item => item.id === selectedPresetId) : undefined;
  const versions = entry ? presetVersions(presetEntries, entry) : [];

  const go = (next: 'pick' | 'form') => {
    setStep(next);
    onStepChange?.(next);
  };

  const pick = (id: string) => {
    onPresetChange(id);
    go('form');
  };

  if (step === 'pick') {
    return <PresetPicker agent={agent} entries={presetEntries} selectedPresetId={selectedPresetId} onPick={pick} />;
  }

  return <PresetBar agent={agent} entry={entry} selectedPresetId={selectedPresetId} versions={versions} onChange={() => go('pick')} onVersionChange={onPresetChange} />;
}

// ─── 第 2 步：预设条 ────────────────────────────────────────────────────────

function PresetBar({
  agent,
  entry,
  selectedPresetId,
  versions,
  onChange,
  onVersionChange,
}: {
  agent: AgentId;
  entry?: PresetEntry | undefined;
  selectedPresetId: string | null;
  versions: PresetEntry[];
  onChange: () => void;
  onVersionChange: (id: string) => void;
}): ReactNode {
  const family = versions.length > 1 ? entry?.preset.family : undefined;
  const name = entry ? (family ? familyDisplayName(family) : presetDisplayName(entry.preset)) : '';
  const domain = entry ? presetDomain(entry.preset) : '';
  return (
    // 版本控件全在标记内：useFormEditedSince 据此排除，未手改表单时切版本不弹确认（cc 同位）
    <div className={styles.presetBar} data-preset-selector="">
      <div className={styles.presetBarRow}>
        <PresetIconBox preset={entry?.preset} isCustom={!entry} />
        <div className={styles.presetBarMain}>
          {/* cc 同构：自定义（或 entry 查不到）时预设条回落显示 customBar 文案 */}
          {!entry ? (
            <div className={styles.presetBarName}>{CUSTOM_BAR_TEXT}</div>
          ) : (
            <>
              <div className={styles.presetBarNameRow}>
                <span className={styles.presetBarName} title={name}>
                  {name}
                </span>
                {presetNeedsRouting(agent, entry) && <span className={joinClasses(styles.chip, styles.chip_outline)}>需要路由</span>}
              </div>
              {domain && <div className={styles.presetBarDomain}>{domain}</div>}
            </>
          )}
        </div>
        <button type="button" className={joinClasses(styles.buttonNeutral, styles.buttonCompact)} onClick={onChange}>
          更换
        </button>
      </div>
      {entry && family && <VersionSwitch entry={entry} versions={versions} onVersionChange={onVersionChange} />}
    </div>
  );
}

/**
 * 用户在表单里手动改过东西没有：只认表单里的 input / change 事件。预设填充是程序改值，
 * 不发这些事件；预设选择器自己（搜索框、版本按钮）也不算。`resetKey` 变了就重新算。
 */
function useFormEditedSince(anchor: { current: HTMLElement | null }, resetKey: string) {
  const edited = useRef(false);
  useEffect(() => {
    edited.current = false;
  }, [resetKey]);
  useEffect(() => {
    const node = anchor.current;
    const root = node?.closest('form') ?? node?.ownerDocument.body;
    if (!root) return;
    const onEdit = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('[data-preset-selector]')) return;
      if (target.closest('[aria-hidden="true"]')) return;
      edited.current = true;
    };
    root.addEventListener('input', onEdit);
    root.addEventListener('change', onEdit);
    return () => {
      root.removeEventListener('input', onEdit);
      root.removeEventListener('change', onEdit);
    };
  }, [anchor]);
  return edited;
}

/**
 * 选版本（换版本 = 选同一家的另一个预设，表单按它重填）。版本按「套餐 × 地区」摆：
 * 一维变化 → 分段按钮组；两维成完整网格 → 套餐、地区各一组；不成网格 → 下拉。
 * 用户已经手动改过表单时先确认（后果写在确认框里），没改过直接切。
 */
function VersionSwitch({ entry, versions, onVersionChange }: { entry: PresetEntry; versions: PresetEntry[]; onVersionChange: (id: string) => void }): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const edited = useFormEditedSince(ref, entry.id);
  const [pending, setPending] = useState<PresetEntry | null>(null);
  const layout = presetVersionLayout(versions);

  const request = (id: string) => {
    if (id === entry.id) return;
    const next = versions.find(version => version.id === id);
    if (!next) return;
    if (edited.current) setPending(next);
    else onVersionChange(id);
  };

  // 网格里切一维：另一维保持当前值（分段控件回传 string，与 planKey/regionKey 的窄类型比较）
  const requestCell = (plan?: string, region?: string) => {
    const next = versions.find(version => version.preset.planKey === plan && version.preset.regionKey === region);
    if (next) request(next.id);
  };

  return (
    <div ref={ref} className={styles.versionSwitch}>
      {layout.kind === 'grid' ? (
        <>
          <DimensionLabel>套餐</DimensionLabel>
          <SegmentedGroup ariaLabel="套餐" value={entry.preset.planKey ?? ''} items={layout.plans.map(plan => ({ value: plan, label: presetPlanLabel(plan) }))} onSelect={plan => requestCell(plan, entry.preset.regionKey)} />
          <DimensionLabel>地区</DimensionLabel>
          <SegmentedGroup ariaLabel="地区" value={entry.preset.regionKey ?? ''} items={layout.regions.map(region => ({ value: region, label: presetRegionLabel(region) }))} onSelect={region => requestCell(entry.preset.planKey, region)} />
        </>
      ) : layout.kind === 'single' ? (
        <>
          <DimensionLabel>版本</DimensionLabel>
          <SegmentedGroup ariaLabel="版本" value={entry.id} items={versions.map(version => ({ value: version.id, label: presetVersionShortLabel(version, layout.dimension) }))} onSelect={request} />
        </>
      ) : (
        <>
          <DimensionLabel>版本</DimensionLabel>
          <select value={entry.id} aria-label="版本" className={styles.selectInput} onChange={event => request(event.target.value)}>
            {versions.map(version => (
              <option key={version.id} value={version.id}>
                {presetVersionLabel(version)}
              </option>
            ))}
          </select>
        </>
      )}
      {/* 改过表单的确认：文案按 cc（switchVersionTitle/Message/Confirm） */}
      {pending && (
        <ConfirmDialog
          open
          variant="info"
          title={`切换到 ${presetVersionLabel(pending)}？`}
          message="表单会按新版本重新填写，已填的 API Key 和其他修改会清空。"
          confirmText="切换"
          onConfirm={() => {
            const next = pending;
            setPending(null);
            if (next) onVersionChange(next.id);
          }}
          onCancel={() => setPending(null)}
        />
      )}
    </div>
  );
}

function DimensionLabel({ children }: { children: ReactNode }): ReactNode {
  return (
    <span aria-hidden="true" className={styles.dimensionLabel}>
      {children}
    </span>
  );
}

/** 版本分段（与其他页签共用 SegmentedControl：轨道 + 白块滑动 + aria-pressed）。 */
function SegmentedGroup({ ariaLabel, value, items, onSelect }: { ariaLabel: string; value: string; items: { value: string; label: string }[]; onSelect: (value: string) => void }): ReactNode {
  return (
    <SegmentedControl
      ariaLabel={ariaLabel}
      size="sm"
      value={value}
      onValueChange={onSelect}
      items={items.map(item => ({ value: item.value, label: item.label }))}
    />
  );
}

// ─── 第 1 步：选预设 ────────────────────────────────────────────────────────

/** theme.icon / preset.icon 的最小结构（三份预设的 theme 在这里只用到 icon）。 */
type PresetIconFields = PresetEntry['preset'] & { theme?: { icon?: string } | undefined };

/** 图标着色：iconColor 传给 currentColor 系图标与字母兜底；多彩品牌 SVG 保持原色。 */
function iconTintStyle(color?: string | undefined): CSSProperties | undefined {
  return color ? { color } : undefined;
}

/**
 * 图标块（cc PresetIconBox 裁剪）：preset.icon / theme.icon 命中品牌图标库 → 内联 SVG
 * （theme.icon 的 claude/codex/gemini 经别名映射到同一张表）；generic → 闪电；
 * 查不到 → 显示名首字母（iconColor 着色）；自定义 → 滑杆。
 */
function PresetIconBox({ preset, isCustom }: { preset?: PresetEntry['preset'] | undefined; isCustom?: boolean | undefined }): ReactNode {
  const p = preset as PresetIconFields | undefined;
  let inner: ReactNode;
  if (isCustom || !p) {
    inner = (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
        <path d="M5 7h14M5 12h9M5 17h5" />
      </svg>
    );
  } else if (p.icon && hasBrandIcon(p.icon)) {
    inner = (
      <span style={iconTintStyle(p.iconColor)}>
        <BrandIcon name={p.icon} size={16} />
      </span>
    );
  } else if (p.theme?.icon === 'claude' || p.theme?.icon === 'codex' || p.theme?.icon === 'gemini') {
    inner = <BrandIcon name={p.theme.icon} size={16} />;
  } else if (p.theme?.icon === 'generic') {
    inner = (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
      </svg>
    );
  } else {
    inner = (
      <span className={styles.presetIconLetter} style={iconTintStyle(p.iconColor)}>
        {presetDisplayName(p).slice(0, 1).toUpperCase()}
      </span>
    );
  }
  return (
    <span aria-hidden="true" className={styles.presetIconBox}>
      {inner}
    </span>
  );
}

function PresetPicker({ agent, entries, selectedPresetId, onPick }: { agent: AgentId; entries: PresetEntry[]; selectedPresetId: string | null; onPick: (id: string) => void }): ReactNode {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<'all' | PresetGroup | 'universal'>('all');
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const frame = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  // ⌘F / Ctrl+F 回到搜索框（捕获阶段，别让后面供应商列表的同名快捷键接到）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        event.stopPropagation();
        searchRef.current?.focus();
      }
    };
    globalThis.addEventListener('keydown', onKeyDown, true);
    return () => globalThis.removeEventListener('keydown', onKeyDown, true);
  }, []);

  // 归组：与 shared.presetGroup 同一函数（非枚举 category 一律归 thirdparty），
  // 导航计数、点击过滤、「全部」分段同口径
  const groups = useMemo(() => {
    const byGroup = new Map<PresetGroup, PresetEntry[]>();
    for (const entry of entries) {
      const group = presetGroup(entry.preset);
      byGroup.set(group, [...(byGroup.get(group) ?? []), entry]);
    }
    return byGroup;
  }, [entries]);

  // 同一家的多个版本合成一行，数量也按行数算
  const matching = useMemo(() => getVisiblePresetRows(entries, query), [entries, query]);

  // 跨应用统一供应商（按名称过滤，与 cc 同口径）；行禁选，入口仅展示与说明取舍
  const matchingUniversal = useMemo(
    () => universalProviderPresets.filter(preset => preset.name.toLowerCase().includes(query.trim().toLowerCase())),
    [query],
  );

  const countFor = (key: 'all' | PresetGroup | 'universal') => {
    if (key === 'universal') return matchingUniversal.length;
    if (key === 'all') return matching.length;
    return matching.filter(item => presetRowGroup(item.row) === key).length;
  };
  const shown =
    category === 'all'
      ? matching
      : category === 'universal'
        ? []
        : matching.filter(item => presetRowGroup(item.row) === category);

  const navItems = useMemo(() => {
    // 分类导航：预设里出现过的分组按固定顺序（login → vendor → thirdparty → cloud → local）
    const present = new Set(groups.keys());
    return ['all' as const, ...PRESET_GROUP_ORDER.filter(group => present.has(group))];
  }, [groups]);
  const searching = query.trim().length > 0;

  const customRow = (
    <PresetRow icon={<PresetIconBox isCustom />} name="自定义配置" detail={CUSTOM_DETAIL_TEXT} selected={selectedPresetId === 'custom'} onClick={() => onPick('custom')} />
  );
  const renderRow = ({ row, hits }: VisiblePresetRow) => {
    // 搜索命中某个版本时选中那个版本，否则选第一个
    const target = row.versions[hits[0] ?? 0]!;
    const first = row.versions[0]!;
    // 托管 OAuth 预设（requiresOAuth）在 aork 没有登录能力：整行禁选并说明原因
    const locked = row.versions.every(item => item.preset.requiresOAuth === true);
    return (
      <PresetRow
        key={row.key}
        icon={<PresetIconBox preset={first.preset} />}
        name={presetRowName(row)}
        detail={locked ? OAUTH_LOCKED_TEXT : rowDetail(agent, row, hits)}
        needsRoute={!locked && presetRowNeedsRouting(agent, row)}
        selected={!locked && row.versions.some(item => item.id === selectedPresetId)}
        locked={locked}
        lockedReason={OAUTH_LOCKED_TEXT}
        onClick={() => onPick(target.id)}
      />
    );
  };

  const nothing = searching && matching.length === 0 && (category !== 'universal' || matchingUniversal.length === 0);

  return (
    <div className={styles.presetPicker} data-preset-selector="">
      <div className={styles.presetPickerSearch}>
        {/* 放大镜与清空钮相对输入框定位（包一层 .presetSearchField）：外层带左右内衬，
            直接挂在外层上会骑到输入框的边框上 */}
        <div className={styles.presetSearchField}>
          <svg className={styles.searchGlyphStatic} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            ref={searchRef}
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              // 搜索框渲染在 <form> 里（cc 的第 1 步 portal 在 form 外）：回车不提交表单
              if (event.key === 'Enter') {
                event.preventDefault();
                return;
              }
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                setQuery('');
              }
            }}
            placeholder="搜索名称或网址，例如 kimi、智谱、openrouter"
            aria-label="搜索预设供应商"
            className={joinClasses(styles.textInput, styles.presetSearchInput)}
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                searchRef.current?.focus();
              }}
              aria-label="清空搜索"
              className={styles.presetSearchClear}
            >
              ×
            </button>
          )}
        </div>
      </div>

      <div className={styles.presetPickerBody}>
        <div role="group" aria-label="预设分类" className={styles.presetNav}>
          {navItems.map(key => (
            <CategoryButton key={key} label={GROUP_LABELS[key] ?? key} count={countFor(key)} active={category === key} dim={searching && countFor(key) === 0} onClick={() => setCategory(key)} />
          ))}
          {/* 跨应用：分隔线 + 小标 + 统一供应商（cc 左栏同位；aork 无跨应用存储，行禁选） */}
          <div role="separator" className={styles.menuSeparator} />
          <p className={styles.fieldHint} style={{ padding: '1px 8px 3px' }}>
            跨应用
          </p>
          <CategoryButton label="统一供应商" count={countFor('universal')} active={category === 'universal'} dim={searching && countFor('universal') === 0} onClick={() => setCategory('universal')} />
        </div>

        <div className={styles.presetGridWrap}>
          {category !== 'all' && <p className={styles.fieldHint}>{GROUP_HINTS[category] ?? GROUP_LABELS[category] ?? category}</p>}
          {nothing ? (
            <div className={styles.presetNoResults}>
              <p className={styles.presetNoResultsTitle}>没有找到「{query.trim()}」</p>
              <p className={styles.fieldHint}>可以用自定义配置，手动填写请求地址和 API Key。</p>
              <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)} onClick={() => onPick('custom')}>
                {USE_CUSTOM_TEXT}
              </button>
            </div>
          ) : category === 'universal' ? (
            <div className={styles.presetSection}>
              <div className={styles.presetGrid}>
                {matchingUniversal.map(preset => (
                  <PresetRow
                    key={`universal-${preset.providerType}`}
                    icon={<PresetIconBox preset={preset} />}
                    name={preset.name}
                    detail={UNIVERSAL_DETAIL_TEXT}
                    locked
                    lockedReason={UNIVERSAL_LOCKED_TEXT}
                    onClick={() => undefined}
                  />
                ))}
              </div>
              <p className={styles.fieldHint}>{UNIVERSAL_LOCKED_TEXT}</p>
            </div>
          ) : category === 'all' ? (
            // 「全部」按左侧分类分段，段内按名称；自定义配置固定在最上面
            <div className={styles.presetSections}>
              <div className={styles.presetGrid}>{customRow}</div>
              {sectionPresetRows(shown).map(section => (
                <section key={section.group} className={styles.presetSection} aria-labelledby={`preset-section-${section.group}`}>
                  <h3 id={`preset-section-${section.group}`} className={styles.presetSectionTitle}>
                    {GROUP_LABELS[section.group] ?? section.group}
                  </h3>
                  <div className={styles.presetGrid}>{section.items.map(renderRow)}</div>
                </section>
              ))}
            </div>
          ) : (
            <div className={styles.presetGrid}>
              {customRow}
              {shown.map(renderRow)}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** 副行：搜索命中某个版本时写「匹配：xxx」；账号登录类写登录说明；多版本写「域名 · N 个版本」；其余写域名。 */
function rowDetail(agent: AgentId, row: PresetRowItem, hits: number[]): string {
  const first = row.versions[0]!;
  const firstHit = hits[0];
  if (firstHit !== undefined) {
    const name = presetDisplayName(row.versions[firstHit]!.preset);
    return hits.length > 1 ? `匹配：${name} 等 ${hits.length} 个版本` : `匹配：${name}`;
  }
  if (presetRowGroup(row) === 'login') return LOGIN_ACCOUNT_TEXT[loginAccountKey(agent, first.preset)];
  if (row.family) return `${presetDomain(first.preset)} · ${row.versions.length} 个版本`;
  return presetDomain(first.preset);
}

function CategoryButton({ label, count, active, dim, onClick }: { label: string; count: number; active: boolean; dim: boolean; onClick: () => void }): ReactNode {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={joinClasses(styles.presetNavButton, active && styles.presetNavButtonActive, !active && dim && styles.presetNavButtonDim)}
    >
      <span className={styles.presetNavLabel}>{label}</span>
      <span className={styles.presetNavCount}>{count}</span>
    </button>
  );
}

function PresetRow({ icon, name, detail, needsRoute = false, selected = false, locked = false, lockedReason, onClick }: { icon: ReactNode; name: string; detail?: string; needsRoute?: boolean; selected?: boolean; locked?: boolean | undefined; lockedReason?: string | undefined; onClick: () => void }): ReactNode {
  return (
    <button
      type="button"
      onClick={locked ? undefined : onClick}
      aria-disabled={locked || undefined}
      title={locked ? lockedReason : undefined}
      aria-current={selected || undefined}
      aria-label={name}
      aria-description={locked ? lockedReason : detail}
      className={joinClasses(styles.presetRow, selected && styles.presetRowSelected)}
      style={locked ? { opacity: 0.55, cursor: 'default' } : undefined}
    >
      {icon}
      <span className={styles.presetRowMain}>
        <span className={styles.presetRowName} title={name}>
          {name}
        </span>
        {detail && (
          <span className={styles.presetRowDetail} title={detail}>
            {detail}
          </span>
        )}
      </span>
      {needsRoute && <span className={joinClasses(styles.chip, styles.chip_outline)}>需要路由</span>}
    </button>
  );
}
