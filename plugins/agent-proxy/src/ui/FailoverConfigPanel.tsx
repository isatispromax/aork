/**
 * 设置页 → 「自动故障转移」节卡片：九项可调参数（三组）+ 保存 / 重置。
 * 节标题（「自动故障转移」+「?」说明卡）由总成 AgentProxySettings 渲染（cc-switch
 * sections/RoutingSection.tsx:427-447 的 SettingsBlock 版式：标题在卡外，卡内不放标题与
 * 说明段，只放信息条 + 参数面板）。
 *
 * 交互对齐 /home/isatis/gh/cc-switch/src/components/proxy/AutoFailoverConfigPanel.tsx：
 * - 顶部 ⓘ 信息条（:225-233，1px 次级边框 + 浅底 + 13px 文案 zh.json:4067 原文）
 * - 三组布局（:236-495）：「重试与超时设置」768px 以上 2 列 /「超时配置」3 列 /
 *   「熔断器设置」基础 2 列、768px 以上 4 列（窄屏 1 列；组卡 1px 边框 + 浅底、padding 16px）
 * - 字段标签与提示一律 zh.json 原文（不再追加「（min-max）」范围后缀）；错误率输入 step 5、
 *   显示恒为整数百分比（本插件 errorRatePercent 契约即 0-100 整数）
 * - 保存时一次性校验（:57-159：纯整数且在范围内），越界字段按「标签: min-max」用「; 」拼成
 *   一条 toast「以下字段超出有效范围: {{fields}}」，不提交；输入时不做行内校验
 * - 保存成功 toast「自动故障转移配置已保存」（:176-179）、失败 toast「保存失败：{{error}}」
 *   （:180-184）；面板内不显示行内成功/失败文字
 * - 保存体原样回传当前启用标志（:25-36,165：面板无开关，总成合并 config 继承
 *   failoverEnabled）；启用开关只保留在供应商页模式行
 * - 「重置」回读服务端已存值（:187-204）；两个按钮除保存中/外部禁用外始终可点
 * - 配置加载中整面板居中 24px 转圈（:206-212）；读取失败顶部红色警示条（:219-223，
 *   字段按 aork 语义禁用——与 cc 的「保持默认值仍可编辑」属已知小偏差）
 * 范围统一取自本插件 contracts.ts 的 PROXY_SETTING_BOUNDS（= cc-switch :68-78 的 1:1 常量化）；
 * 保存走 onSave 补丁（总成合并 config → updateProxyConfig）。
 */
import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { AGENT_IDS, AGENT_LABELS, PROXY_ENGINE_SETTINGS_DEFAULTS, PROXY_SETTING_BOUNDS, tuningFor } from '../contracts.js';
import type { AgentId, ProxyEngineSettings, ProxyTuningParams } from '../contracts.js';
import { Spinner, joinClasses, toast } from './shared.js';
import styles from './proxy.module.css';
import { proxyStyles } from './RoutingSection.js';

/** 九个可调数值字段的键（与 PROXY_SETTING_BOUNDS 完全一致）。 */
type NumericField = keyof typeof PROXY_SETTING_BOUNDS;

/** 保存校验顺序照 cc-switch checkRange（:105-149）。 */
const NINE_FIELDS: NumericField[] = [
  'maxRetries',
  'firstByteTimeoutSeconds',
  'streamIdleTimeoutSeconds',
  'nonStreamingTimeoutSeconds',
  'failureThreshold',
  'successThreshold',
  'breakerRecoverySeconds',
  'errorRatePercent',
  'minSamples',
];

/** 字段标签（cc-switch zh.json:4072-4091 原文）。 */
const FIELD_LABELS: Record<NumericField, string> = {
  maxRetries: '最大重试次数',
  firstByteTimeoutSeconds: '流式首字节超时',
  streamIdleTimeoutSeconds: '流式静默超时',
  nonStreamingTimeoutSeconds: '非流式超时',
  failureThreshold: '失败阈值',
  successThreshold: '恢复成功阈值',
  breakerRecoverySeconds: '恢复等待时间（秒）',
  errorRatePercent: '错误率阈值 (%)',
  minSamples: '最小请求数',
};

/** 字段提示（cc-switch zh.json:4073-4091 原文，不带范围后缀）。 */
const FIELD_HINTS: Record<NumericField, string> = {
  maxRetries: '请求失败时的重试次数（0-10）',
  firstByteTimeoutSeconds: '等待首个数据块的最大时间，范围 1-120 秒，默认 60 秒',
  streamIdleTimeoutSeconds: '数据块之间的最大间隔，范围 60-600 秒，填 0 禁用（防止中途卡住）',
  nonStreamingTimeoutSeconds: '非流式请求的总超时时间，范围 60-1200 秒，默认 600 秒（10 分钟）',
  failureThreshold: '连续失败多少次后打开熔断器（建议: 3-10）',
  successThreshold: '半开状态下成功多少次后关闭熔断器',
  breakerRecoverySeconds: '熔断器打开后，等待多久后尝试恢复（建议: 30-120）',
  errorRatePercent: '错误率超过此值时打开熔断器',
  minSamples: '计算错误率前的最小请求数',
};

/** 字段 id 前缀（cc-switch `maxRetries-${appType}` 同模式；实际 id = `${前缀}-${agent}`）。 */
const FIELD_ID_PREFIX: Record<NumericField, string> = {
  maxRetries: 'maxRetries',
  firstByteTimeoutSeconds: 'streamingFirstByte',
  streamIdleTimeoutSeconds: 'streamingIdle',
  nonStreamingTimeoutSeconds: 'nonStreaming',
  failureThreshold: 'failureThreshold',
  successThreshold: 'successThreshold',
  breakerRecoverySeconds: 'timeoutSeconds',
  errorRatePercent: 'errorRateThreshold',
  minSamples: 'minRequests',
};

/** 三组版式：narrow = 窄屏（<768px）列数，wide = ≥768px 列数（cc-switch md: 断点）。 */
const FIELD_GROUPS: { title: string; fields: NumericField[]; narrow: number; wide: number }[] = [
  { title: '重试与超时设置', fields: ['maxRetries', 'failureThreshold'], narrow: 1, wide: 2 },
  { title: '超时配置', fields: ['firstByteTimeoutSeconds', 'streamIdleTimeoutSeconds', 'nonStreamingTimeoutSeconds'], narrow: 1, wide: 3 },
  { title: '熔断器设置', fields: ['successThreshold', 'breakerRecoverySeconds', 'errorRatePercent', 'minSamples'], narrow: 2, wide: 4 },
];

/** 表单初值 = 当前 Agent 的九项（tuningByAgent 覆盖全局九项；failover-toggle-scope：
 * cc-switch 每应用独立参数，aork 按 Agent 键读写同一张表单）。 */
function initialFields(config: ProxyEngineSettings | undefined, agent: AgentId): Record<NumericField, string> {
  const tuning: ProxyTuningParams = config ? tuningFor(config, agent) : { ...PROXY_ENGINE_SETTINGS_DEFAULTS };
  return {
    maxRetries: String(tuning.maxRetries),
    firstByteTimeoutSeconds: String(tuning.firstByteTimeoutSeconds),
    streamIdleTimeoutSeconds: String(tuning.streamIdleTimeoutSeconds),
    nonStreamingTimeoutSeconds: String(tuning.nonStreamingTimeoutSeconds),
    failureThreshold: String(tuning.failureThreshold),
    successThreshold: String(tuning.successThreshold),
    breakerRecoverySeconds: String(tuning.breakerRecoverySeconds),
    errorRatePercent: String(tuning.errorRatePercent),
    minSamples: String(tuning.minSamples),
  };
}

/** 纯整数解析；空串/带符号/小数都判无效（cc-switch handleSave parseNum :60-65）。 */
function parseIntegerField(value: string): number {
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) return NaN;
  return Number.parseInt(trimmed, 10);
}

/** cc-switch 的 md: 断点（768px）等价：无 Tailwind，用 matchMedia 切换网格列数。 */
function useMinWidth(px: number): boolean {
  const query = useMemo(() => (typeof window === 'undefined' ? null : window.matchMedia(`(min-width: ${px}px)`)), [px]);
  const [matches, setMatches] = useState(() => query?.matches ?? false);
  useEffect(() => {
    if (!query) return;
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches);
    setMatches(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

// ---------------------------------------------------------------------------
// 版式常量（cc-switch 卡片 p-5 / space-y-4；组卡 rounded-lg border bg-subtle p-4）
// ---------------------------------------------------------------------------

/** 节卡片（cc-switch rounded-panel border-border bg-surface p-5）。 */
const cardStyle: CSSProperties = {
  border: '1px solid var(--aork-border)',
  borderRadius: 'var(--ap-radius-panel)',
  background: 'var(--aork-surface)',
  padding: 20,
  minWidth: 0,
};

/** 顶部 ⓘ 信息条（cc-switch Alert border-border-strong bg-subtle：中性提示 = bg-subtle 底）。 */
const infoBannerStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 8,
  border: '1px solid var(--aork-border)',
  background: 'var(--aork-bg-subtle)',
  borderRadius: 'var(--ap-radius-panel)',
  padding: 12,
  fontSize: 'var(--aork-fs-body)',
  lineHeight: 'var(--aork-lh-body)',
  color: 'var(--aork-text-secondary)',
};

/** 读取失败警示条（cc-switch Alert variant=destructive → danger-soft 底 + danger-text 字）。 */
const loadErrorStyle: CSSProperties = {
  margin: 0,
  border: '1px solid var(--aork-danger-border)',
  background: 'var(--aork-danger-soft)',
  color: 'var(--aork-danger-text)',
  borderRadius: 'var(--ap-radius-panel)',
  padding: '8px 12px',
  fontSize: 'var(--aork-fs-body)',
  lineHeight: 'var(--aork-lh-body)',
};

/** 分组卡（params-panel：浅底无边框、圆角 8px、内边距 16px；标题 14px/600）。 */
const groupCardStyle: CSSProperties = {
  borderRadius: 8,
  background: 'var(--aork-bg-subtle)',
  padding: 16,
  minWidth: 0,
};

/** 数字输入（高 36px，其余外观同 proxyStyles.input）。 */
const numberInputStyle: CSSProperties = {
  ...proxyStyles.input,
  height: 36,
  width: '100%',
};

function InfoGlyph(): ReactNode {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: 'none', marginTop: 2 }}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </svg>
  );
}

function SaveGlyph(): ReactNode {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: 'none' }}>
      <path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
      <path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7" />
      <path d="M7 3v4a1 1 0 0 0 1 1h7" />
    </svg>
  );
}

export interface FailoverConfigPanelProps {
  /** proxy_config 当前值；未到达且无读取错误时整面板显示居中转圈。 */
  config: ProxyEngineSettings | undefined;
  /** 初始 Agent 页签：面板顶部的分段控件可切换（failover-per-agent-config；
   * cc-switch RoutingSection.tsx:435-445 sm 分段控件 + AutoFailoverConfigPanel key 同语义）。 */
  agent: AgentId;
  /** 配置读取失败原文；非空时顶部显示红色警示条，字段按内置默认值渲染并禁用。 */
  loadError?: string | undefined;
  /** 保存九项补丁（总成实现：合并 config（继承 failoverEnabled）→ updateProxyConfig → 重查）。 */
  onSave(patch: Partial<ProxyEngineSettings>): Promise<void>;
}

export function FailoverConfigPanel({ config, agent, loadError = '', onSave }: FailoverConfigPanelProps) {
  // 面板自持当前 Agent：顶部分段控件切换即重载该 Agent 的值；外部页签变化时跟随。
  const [selectedAgent, setSelectedAgent] = useState<AgentId>(agent);
  useEffect(() => { setSelectedAgent(agent); }, [agent]);
  const activeAgent = selectedAgent;
  const [fields, setFields] = useState<Record<NumericField, string>>(() => initialFields(config, agent));
  const [saving, setSaving] = useState(false);
  const wide = useMinWidth(768);

  // 服务端配置到达/被外部更新时回填表单（cc-switch :38-55）。本插件的 overview 每次重查都是
  // 新对象引用，按本 Agent 九项值判断是否真的变了，避免后台刷新冲掉未变化的输入。
  const savedKey = config ? `${activeAgent}:${NINE_FIELDS.map(field => String(tuningFor(config, activeAgent)[field])).join(',')}` : '';
  useEffect(() => {
    if (!config) return;
    const next = initialFields(config, activeAgent);
    setFields(previous => (NINE_FIELDS.every(field => previous[field] === next[field]) ? previous : next));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- savedKey 覆盖九项与 agent 变化
  }, [savedKey, activeAgent]);

  async function save() {
    if (saving) return;
    // 点保存时一次性校验（cc-switch :57-159）：纯整数且在范围内；越界/非整数按
    // 「标签: min-max」用「; 」拼成一条 toast，不提交；保存钮不因越界禁用。
    const errors: string[] = [];
    const parsed = {} as Record<NumericField, number>;
    for (const field of NINE_FIELDS) {
      const [min, max] = PROXY_SETTING_BOUNDS[field];
      const value = parseIntegerField(fields[field]!);
      if (Number.isNaN(value) || value < min || value > max) errors.push(`${FIELD_LABELS[field]}: ${min}-${max}`);
      else parsed[field] = value;
    }
    if (errors.length > 0) {
      toast.error(`以下字段超出有效范围: ${errors.join('; ')}`);
      return;
    }
    if (!config) return;
    setSaving(true);
    try {
      // 面板无启用开关；九项只写当前选中的 Agent（其余 Agent 的覆盖原样保留）。
      await onSave({ tuningByAgent: { ...(config.tuningByAgent ?? {}), [activeAgent]: { ...parsed } } });
      toast.success('自动故障转移配置已保存');
    } catch (failure) {
      toast.error(`保存失败：${failure instanceof Error ? failure.message : '保存请求执行失败'}`);
    } finally {
      setSaving(false);
    }
  }

  function reset() {
    if (saving || !config) return;
    setFields(initialFields(config, activeAgent));
  }

  // 加载态（cc-switch :206-212）：配置未到达且未失败，整面板替换为居中 24px 转圈。
  if (!config && !loadError) {
    return (
      <div style={cardStyle}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px 0' }}>
          <Spinner size={24} />
        </div>
      </div>
    );
  }

  const disabled = !config || saving;

  return (
    <div style={cardStyle}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
        {loadError && <p role="alert" style={loadErrorStyle}>{loadError}</p>}

        {/* 顶部分段控件（failover-per-agent-config）：28px 轨道（--aork-code 底、内衬 3px），
            选中项 --aork-surface 滑块；切换即重载该 Agent 的九项值，保存只写当前 Agent。 */}
        <div role="group" aria-label="自动故障转移" className={styles.failoverSegmented}>
          {AGENT_IDS.map(candidate => {
            const pressed = candidate === activeAgent;
            return (
              <button
                key={candidate}
                type="button"
                aria-pressed={pressed}
                className={joinClasses(styles.failoverSegment, pressed && styles.failoverSegmentOn)}
                onClick={() => setSelectedAgent(candidate)}
              >
                {AGENT_LABELS[candidate]}
              </button>
            );
          })}
        </div>

        {/* 顶部说明条（cc-switch :225-233；文案 zh.json:4067 原文） */}
        <div style={infoBannerStyle}>
          <InfoGlyph />
          <span style={{ minWidth: 0 }}>
            当故障转移队列中配置了多个供应商时，系统会在请求失败时按优先级顺序依次尝试。当某个供应商连续失败达到阈值时，熔断器会打开并在一段时间内跳过该供应商。
          </span>
        </div>

        {/* 三组参数（cc-switch :236-495） */}
        {FIELD_GROUPS.map(group => (
          <div key={group.title} style={groupCardStyle}>
            <h4 style={{ margin: 0, fontSize: 'var(--aork-fs-strong)', fontWeight: 600, color: 'var(--aork-text)' }}>{group.title}</h4>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: `repeat(${wide ? group.wide : group.narrow}, minmax(0, 1fr))`,
                gap: 16,
                marginTop: 16,
              }}
            >
              {group.fields.map(field => {
                const [min, max] = PROXY_SETTING_BOUNDS[field];
                const id = `${FIELD_ID_PREFIX[field]}-${activeAgent}`;
                return (
                  <div key={field} style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
                    <label htmlFor={id} style={{ fontSize: 'var(--aork-fs-strong)', fontWeight: 500, color: 'var(--aork-text)' }}>
                      {FIELD_LABELS[field]}
                    </label>
                    <input
                      id={id}
                      type="number"
                      min={min}
                      max={max}
                      step={field === 'errorRatePercent' ? 5 : undefined}
                      value={fields[field]!}
                      disabled={disabled}
                      onChange={event => setFields(previous => ({ ...previous, [field]: event.target.value }))}
                      style={numberInputStyle}
                    />
                    <p style={{ margin: 0, fontSize: 'var(--aork-fs-caption)', color: 'var(--aork-text-secondary)', lineHeight: 'var(--aork-lh-body)' }}>{FIELD_HINTS[field]}</p>
                  </div>
                );
              })}
            </div>
          </div>
        ))}

        {/* 操作按钮（cc-switch :498-525）：除保存中/外部禁用外始终可点 */}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 8 }}>
          <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)} disabled={disabled} onClick={reset}>重置</button>
          <button type="button" className={styles.buttonPrimary} disabled={disabled} onClick={() => void save()}>
            {saving ? (
              <>
                <Spinner size={14} label="保存中" />
                保存中...
              </>
            ) : (
              <>
                <SaveGlyph />
                保存
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
