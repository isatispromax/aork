/**
 * 两步式预设选择器（源：/home/isatis/gh/cc-switch/src/components/providers/forms/
 * ProviderPresetSelector.tsx + presetStep.tsx + presetGroups.ts 合并裁剪）：
 * - 第 1 步：添加页内容区里选（常驻搜索 + 左侧分类 + 两列列表；⌘F 回搜索框）；
 * - 第 2 步：表单顶部只剩一条「预设条」（图标 + 名称 + 域名 + 需要路由徽章 + 「更换」）；
 * - 同一家的多版本（presetFamilies）：预设条里按「套餐 × 地区」分段/下拉切换，
 *   手动改过表单先确认再切（useFormEditedSince 原样移植）。
 * Radix SegmentedControl / Select → 原生按钮组 / select；t() → 中文常量。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AgentId } from '../contracts.js';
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
  familyDisplayName,
  presetPlanLabel,
  presetRegionLabel,
  loginAccountKey,
  LOGIN_ACCOUNT_TEXT,
  sectionPresetRows,
  joinClasses,
  ConfirmDialog,
  type ConfirmDialogState,
  type PresetEntry,
  type VisiblePresetRow,
} from './shared.js';
import styles from './proxy.module.css';

const GROUP_HINTS: Record<string, string> = {
  login: '用对应平台的账号登录，无需填 Key。',
  vendor: '模型厂商官方或国内官方渠道。',
  thirdparty: '第三方平台与聚合服务。',
  cloud: '云服务商（Bedrock 等）。',
  local: '本机推理服务（Ollama、LM Studio 等）。',
};

export interface ProviderPresetSelectorProps {
  agent: AgentId;
  selectedPresetId: string | null;
  presetEntries: PresetEntry[];
  /** 第 2 步「更换」回到第 1 步；onPresetChange('custom') 表示自定义。 */
  onPresetChange: (value: string) => void;
}

/** 两步外壳状态（presetStep 并入）：'pick' 选预设 / 'form' 显示预设条。 */
export function ProviderPresetSelector({ agent, selectedPresetId, presetEntries, onPresetChange }: ProviderPresetSelectorProps): ReactNode {
  const [step, setStep] = useState<'pick' | 'form'>('pick');
  // 换了预设就走第 2 步；「自定义」也收进预设条。
  useEffect(() => {
    if (selectedPresetId !== null) setStep('form');
  }, [selectedPresetId]);

  const entry = selectedPresetId && selectedPresetId !== 'custom' ? presetEntries.find(item => item.id === selectedPresetId) : undefined;
  const versions = entry ? presetVersions(presetEntries, entry) : [];

  if (step === 'pick') {
    return <PresetPicker agent={agent} entries={presetEntries} selectedPresetId={selectedPresetId} onPick={onPresetChange} />;
  }

  return (
    <PresetBar agent={agent} entry={entry} selectedPresetId={selectedPresetId} versions={versions} onChange={() => setStep('pick')} onVersionChange={onPresetChange} />
  );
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
  const name = selectedPresetId === 'custom' ? '自定义配置' : entry ? (family ? familyDisplayName(family) : presetDisplayName(entry.preset)) : '';
  const domain = entry ? presetDomain(entry.preset) : '';
  return (
    <div className={styles.presetBar}>
      <div className={styles.presetBarRow}>
        <PresetIconBox preset={entry?.preset} isCustom={selectedPresetId === 'custom'} />
        <div className={styles.presetBarMain}>
          {selectedPresetId === 'custom' ? (
            <div className={styles.presetBarName}>自定义配置</div>
          ) : entry ? (
            <>
              <div className={styles.presetBarNameRow}>
                <span className={styles.presetBarName} title={name}>
                  {name}
                </span>
                {presetNeedsRouting(agent, entry) && <span className={joinClasses(styles.chip, styles.chip_outline)}>需要路由</span>}
              </div>
              {domain && <div className={styles.presetBarDomain}>{domain}</div>}
            </>
          ) : null}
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

  const [confirmState, setConfirmState] = useState<ConfirmDialogState | null>(null);
  const requestWithConfirm = (id: string) => {
    const next = versions.find(version => version.id === id);
    if (!next) return;
    setConfirmState({
      open: true,
      variant: 'info',
      title: `切换到「${presetVersionLabel(next)}」？`,
      message: '切换版本会用该预设重填表单里由预设控制的字段；你已经手动修改过的内容可能被覆盖。',
      confirmText: '切换版本',
      onConfirm: () => {
        setConfirmState(null);
        onVersionChange(id);
      },
      onCancel: () => setConfirmState(null),
    });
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
      {/* 改过表单的确认（有 pending 时挂在确认框；没改过直接切） */}
      {pending && !confirmState && (
        <ConfirmDialog
          open
          variant="info"
          title={`切换到「${presetVersionLabel(pending)}」？`}
          message="切换版本会用该预设重填表单里由预设控制的字段；你已经手动修改过的内容可能被覆盖。"
          confirmText="切换版本"
          onConfirm={() => {
            const next = pending;
            setPending(null);
            if (next) onVersionChange(next.id);
          }}
          onCancel={() => setPending(null)}
        />
      )}
      {confirmState && <ConfirmDialog {...confirmState} />}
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

function SegmentedGroup({ ariaLabel, value, items, onSelect }: { ariaLabel: string; value: string; items: { value: string; label: string }[]; onSelect: (value: string) => void }): ReactNode {
  return (
    <div role="radiogroup" aria-label={ariaLabel} className={styles.segmentedGroup}>
      {items.map(item => (
        <button key={item.value} type="button" role="radio" aria-checked={value === item.value} className={joinClasses(styles.segmentedItem, value === item.value && styles.segmentedItemActive)} onClick={() => onSelect(item.value)}>
          {item.label}
        </button>
      ))}
    </div>
  );
}

// ─── 第 1 步：选预设 ────────────────────────────────────────────────────────

function PresetIconBox({ preset, isCustom }: { preset?: PresetEntry['preset'] | undefined; isCustom?: boolean | undefined }): ReactNode {
  let inner: ReactNode;
  if (isCustom || !preset) {
    inner = (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
        <path d="M5 7h14M5 12h9M5 17h5" />
      </svg>
    );
  } else if (preset.icon) {
    inner = <span className={styles.presetIconLetter} style={preset.iconColor ? { color: preset.iconColor } : undefined}>{preset.name.slice(0, 1).toUpperCase()}</span>;
  } else {
    inner = <span className={styles.presetIconLetter}>{presetDisplayName(preset).slice(0, 1).toUpperCase()}</span>;
  }
  return (
    <span aria-hidden="true" className={styles.presetIconBox}>
      {inner}
    </span>
  );
}

function PresetPicker({ agent, entries, selectedPresetId, onPick }: { agent: AgentId; entries: PresetEntry[]; selectedPresetId: string | null; onPick: (id: string) => void }): ReactNode {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<'all' | string>('all');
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

  const groups = useMemo(() => {
    const byGroup = new Map<string, PresetEntry[]>();
    for (const entry of entries) {
      const group = entry.preset.category === 'official' || entry.preset.requiresOAuth || entry.preset.providerType ? 'login' : entry.preset.category ?? 'thirdparty';
      byGroup.set(group, [...(byGroup.get(group) ?? []), entry]);
    }
    return byGroup;
  }, [entries]);

  // 同一家的多个版本合成一行，数量也按行数算
  const matching = useMemo(() => getVisiblePresetRows(entries, query), [entries, query]);

  const countFor = (key: 'all' | string) => {
    if (key === 'all') return matching.length;
    return matching.filter(item => rowGroupOf(item.row) === key).length;
  };
  const shown = category === 'all' ? matching : matching.filter(item => rowGroupOf(item.row) === category);

  const navItems = useMemo(() => {
    // 分类导航：预设里出现过的分组按固定顺序；组名用推算分类的中文标签
    const present = new Set(groups.keys());
    return ['all', ...['official', 'cn_official', 'third_party', 'cloud_provider', 'local'].filter(group => present.has(group))];
  }, [groups]);
  const groupLabels: Record<string, string> = { all: '全部', official: '账号登录', cn_official: '模型厂商', third_party: '第三方平台', cloud_provider: '云服务商', local: '本地服务' };
  const searching = query.trim().length > 0;

  const customRow = (
    <PresetRow icon={<PresetIconBox isCustom />} name="自定义配置" detail="手动填写名称与配置" selected={selectedPresetId === 'custom'} onClick={() => onPick('custom')} />
  );
  const renderRow = ({ row, hits }: VisiblePresetRow) => {
    // 搜索命中某个版本时选中那个版本，否则选第一个
    const target = row.versions[hits[0] ?? 0]!;
    const first = row.versions[0]!;
    return (
      <PresetRow
        key={row.key}
        icon={<PresetIconBox preset={first.preset} />}
        name={presetRowName(row)}
        detail={rowDetail(agent, row, hits)}
        needsRoute={presetRowNeedsRouting(agent, row)}
        selected={row.versions.some(item => item.id === selectedPresetId)}
        onClick={() => onPick(target.id)}
      />
    );
  };

  const nothing = searching && matching.length === 0;

  return (
    <div className={styles.presetPicker} data-preset-selector="">
      <div className={styles.presetPickerSearch}>
        <svg className={styles.searchGlyphStatic} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
        <input
          ref={searchRef}
          value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Escape' && query) {
              event.preventDefault();
              setQuery('');
            }
          }}
          placeholder="搜索预设名称、域名或中文别名…"
          aria-label="搜索预设"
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

      <div className={styles.presetPickerBody}>
        <div role="group" aria-label="预设分类" className={styles.presetNav}>
          {navItems.map(key => (
            <CategoryButton key={key} label={groupLabels[key] ?? key} count={countFor(key)} active={category === key} dim={searching && countFor(key) === 0} onClick={() => setCategory(key)} />
          ))}
        </div>

        <div className={styles.presetGridWrap}>
          {category !== 'all' && <p className={styles.fieldHint}>{GROUP_HINTS[mapNavToGroup(category)] ?? groupLabels[category]}</p>}
          {nothing ? (
            <div className={styles.presetNoResults}>
              <p className={styles.presetNoResultsTitle}>没有匹配「{query.trim()}」的预设</p>
              <p className={styles.fieldHint}>试试名称、域名主体或中文别名（如「智谱」「月之暗面」）。</p>
              <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)} onClick={() => onPick('custom')}>
                使用自定义配置
              </button>
            </div>
          ) : category === 'all' ? (
            // 「全部」按左侧分类分段，段内按名称；自定义配置固定在最上面
            <div className={styles.presetSections}>
              <div className={styles.presetGrid}>{customRow}</div>
              {sectionPresetRows(shown).map(section => (
                <section key={section.group} className={styles.presetSection}>
                  <h3 className={styles.presetSectionTitle}>{groupLabels[mapNavToGroup(section.group)] ?? section.group}</h3>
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

/** 分组 key（推算分类）→ 导航 key 的映射（login/vendor/thirdparty/cloud/local）。 */
function mapNavToGroup(key: string): string {
  switch (key) {
    case 'official':
    case 'login':
      return 'official';
    case 'cn_official':
    case 'vendor':
      return 'cn_official';
    case 'third_party':
    case 'thirdparty':
      return 'third_party';
    case 'cloud_provider':
    case 'cloud':
      return 'cloud_provider';
    case 'local':
      return 'local';
    default:
      return key;
  }
}

function rowGroupOf(row: { versions: PresetEntry[] }): string {
  const first = row.versions[0]!.preset;
  if (first.category === 'official' || first.requiresOAuth || first.providerType) return 'official';
  return first.category ?? 'third_party';
}

/** 副行：搜索命中某个版本时写「匹配：xxx」；账号登录类写登录说明；多版本写「域名 · N 个版本」；其余写域名。 */
function rowDetail(agent: AgentId, row: { family?: string | undefined; versions: PresetEntry[] }, hits: number[]): string {
  const first = row.versions[0]!;
  const firstHit = hits[0];
  if (firstHit !== undefined) {
    const name = presetDisplayName(row.versions[firstHit]!.preset);
    return hits.length > 1 ? `匹配：${name} 等 ${hits.length} 个版本` : `匹配：${name}`;
  }
  if (rowGroupOf(row) === 'official') return LOGIN_ACCOUNT_TEXT[loginAccountKey(agent, first.preset)];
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

function PresetRow({ icon, name, detail, needsRoute = false, selected = false, onClick }: { icon: ReactNode; name: string; detail?: string; needsRoute?: boolean; selected?: boolean; onClick: () => void }): ReactNode {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={selected || undefined}
      aria-label={name}
      aria-description={detail}
      className={joinClasses(styles.presetRow, selected && styles.presetRowSelected)}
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
