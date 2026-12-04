/**
 * 设置页 → 故障转移参数段：总开关 + 九项可调参数（范围校验保存）。
 *
 * 交互对齐 /home/isatis/gh/cc-switch/src/components/proxy/AutoFailoverConfigPanel.tsx：
 * - 字符串态输入支持整体清空，保存时逐字段整数解析（:57-160 handleSave parseNum/ranges）
 * - 三组布局：重试与超时 / 超时配置 / 熔断器配置（:235-495），字段提示带范围
 * - 「重置」回读服务端配置（:187-204 handleReset）、「保存」成功/失败提示（:161-184）
 * - 顶部说明 Alert（:225-233）
 * 范围与字段名统一取自本插件 contracts.ts 的 PROXY_SETTING_BOUNDS / proxySettingRangeError
 * （范围 = cc-switch AutoFailoverConfigPanel :68-78 的 1:1 常量化）；保存走
 * runtime.command('agentProxy.updateProxyConfig')，由总成实现合并写。
 */
import { useEffect, useMemo, useState } from 'react';
import { PROXY_SETTING_BOUNDS, proxySettingRangeError } from '../contracts.js';
import type { ProxyEngineSettings } from '../contracts.js';
import { proxyStyles } from './RoutingSection.js';
import styles from './proxy.module.css';

/** 九个可调数值字段的键（与 PROXY_SETTING_BOUNDS 完全一致）。 */
type NumericField = keyof typeof PROXY_SETTING_BOUNDS;

const FIELD_LABELS: Record<NumericField, string> = {
  maxRetries: '最大重试次数',
  firstByteTimeoutSeconds: '流式首字节超时（秒）',
  streamIdleTimeoutSeconds: '流式静默超时（秒）',
  nonStreamingTimeoutSeconds: '非流式超时（秒）',
  failureThreshold: '失败阈值',
  successThreshold: '恢复成功阈值',
  breakerRecoverySeconds: '恢复等待时间（秒）',
  errorRatePercent: '错误率阈值（%）',
  minSamples: '最小请求数',
};

const FIELD_HINTS: Record<NumericField, string> = {
  maxRetries: '请求失败时按队列依次重试的次数',
  firstByteTimeoutSeconds: '等待上游首个数据块的最长时间',
  streamIdleTimeoutSeconds: '流式数据块之间的最大间隔，填 0 关闭该检测',
  nonStreamingTimeoutSeconds: '非流式请求的总超时时间',
  failureThreshold: '连续失败多少次后打开熔断器（建议 3-10）',
  successThreshold: '半开状态下连续成功多少次后关闭熔断器',
  breakerRecoverySeconds: '熔断打开后等待多久尝试恢复（建议 30-120）',
  errorRatePercent: '统计窗口内错误率超过此值时打开熔断器',
  minSamples: '计算错误率之前所需的最小请求数',
};

const FIELD_GROUPS: { title: string; fields: NumericField[] }[] = [
  { title: '重试与熔断触发', fields: ['maxRetries', 'failureThreshold'] },
  { title: '超时配置', fields: ['firstByteTimeoutSeconds', 'streamIdleTimeoutSeconds', 'nonStreamingTimeoutSeconds'] },
  { title: '熔断器恢复', fields: ['successThreshold', 'breakerRecoverySeconds', 'errorRatePercent', 'minSamples'] },
];

function initialFields(config: ProxyEngineSettings | undefined): Record<NumericField, string> {
  return {
    maxRetries: String(config?.maxRetries ?? 3),
    firstByteTimeoutSeconds: String(config?.firstByteTimeoutSeconds ?? 60),
    streamIdleTimeoutSeconds: String(config?.streamIdleTimeoutSeconds ?? 120),
    nonStreamingTimeoutSeconds: String(config?.nonStreamingTimeoutSeconds ?? 600),
    failureThreshold: String(config?.failureThreshold ?? 4),
    successThreshold: String(config?.successThreshold ?? 2),
    breakerRecoverySeconds: String(config?.breakerRecoverySeconds ?? 60),
    errorRatePercent: String(config?.errorRatePercent ?? 60),
    minSamples: String(config?.minSamples ?? 10),
  };
}

/** 纯整数解析；空串/带符号/小数都判无效（cc-switch handleSave parseNum :60-65）。 */
function parseIntegerField(value: string): number {
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) return NaN;
  return Number.parseInt(trimmed, 10);
}

export interface FailoverConfigPanelProps {
  /** proxy_config 当前值；未加载时整段禁用。 */
  config: ProxyEngineSettings | undefined;
  /** 保存补丁（总成实现：合并 config → 范围校验 → updateProxyConfig → 重查）。 */
  onSave(patch: Partial<ProxyEngineSettings>): Promise<void>;
}

export function FailoverConfigPanel({ config, onSave }: FailoverConfigPanelProps) {
  const [fields, setFields] = useState<Record<NumericField, string>>(() => initialFields(config));
  const [failoverEnabled, setFailoverEnabled] = useState(config?.failoverEnabled ?? false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // 服务端配置到达/被外部更新时同步表单；用户已编辑（dirty）时跳过，避免输入被刷新冲掉。
  useEffect(() => {
    if (!config || dirty) return;
    setFields(initialFields(config));
    setFailoverEnabled(config.failoverEnabled);
  }, [config, dirty]);

  const parseResult = useMemo(() => {
    const parsed = {} as Record<NumericField, number>;
    const invalid: NumericField[] = [];
    for (const [field, raw] of Object.entries(fields) as [NumericField, string][]) {
      const value = parseIntegerField(raw);
      parsed[field] = value;
      if (Number.isNaN(value)) invalid.push(field);
    }
    return { parsed, invalid };
  }, [fields]);

  // 实时范围提示：已输入且可解析的字段超出范围时给出行内警告。
  const rangeWarnings = useMemo(() => {
    const warnings = new Map<NumericField, string>();
    for (const [field, value] of Object.entries(parseResult.parsed) as [NumericField, number][]) {
      if (Number.isNaN(value)) continue;
      const [min, max] = PROXY_SETTING_BOUNDS[field];
      if (value < min || value > max) warnings.set(field, `${FIELD_LABELS[field]}需在 ${min} 到 ${max} 之间`);
    }
    return warnings;
  }, [parseResult]);

  const hasBlockingError = parseResult.invalid.length > 0 || rangeWarnings.size > 0;

  function updateField(field: NumericField, value: string) {
    setFields(previous => ({ ...previous, [field]: value }));
    setDirty(true);
    setError(''); setNotice('');
  }

  async function save() {
    if (!config || saving) return;
    if (parseResult.invalid.length > 0) {
      setError(`以下字段需为整数：${parseResult.invalid.map(field => FIELD_LABELS[field]).join('、')}`);
      return;
    }
    const merged = { ...config, failoverEnabled, ...parseResult.parsed } as ProxyEngineSettings;
    const rangeError = proxySettingRangeError(merged);
    if (rangeError) {
      setError(rangeError);
      return;
    }
    setSaving(true); setError('');
    try {
      await onSave({ failoverEnabled, ...parseResult.parsed });
      setDirty(false);
      setNotice('自动故障转移配置已保存');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }

  function reset() {
    if (!config) return;
    setFields(initialFields(config));
    setFailoverEnabled(config.failoverEnabled);
    setDirty(false);
    setError(''); setNotice('');
  }

  const disabled = !config || saving;

  return (
    <section className={styles.sectionCard} aria-labelledby="agent-proxy-failover-title">
      <h3 id="agent-proxy-failover-title" className={styles.sectionTitle}>故障转移与熔断</h3>
      <p className={styles.muted}>队列中配置多个供应商时，请求失败会按优先级依次尝试；供应商连续失败达到阈值时熔断器打开并在一段时间内跳过它。队列成员与排序在上方供应商卡片的「入队 / 上移 / 下移」中管理。</p>

      {error && <p role="alert" style={{ ...proxyStyles.errorText, margin: '8px 0 0' }}>{error}</p>}
      {notice && !error && <p role="status" style={{ ...proxyStyles.okText, margin: '8px 0 0' }}>{notice}</p>}

      <div style={{ ...proxyStyles.row, borderTop: 'none' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--aork-text, #0f1115)' }}>
          <input type="checkbox" checked={failoverEnabled} disabled={disabled}
            onChange={event => { setFailoverEnabled(event.target.checked); setDirty(true); setError(''); setNotice(''); }} />
          启用自动故障转移
        </label>
      </div>

      {FIELD_GROUPS.map(group => (
        <div key={group.title} style={{ border: '1px solid var(--aork-border, #e5e7eb)', borderRadius: 'var(--aork-radius-sm, 8px)', padding: 12, marginTop: 12 }}>
          <h4 style={{ margin: '0 0 10px', fontSize: 13, fontWeight: 600, color: 'var(--aork-text, #0f1115)' }}>{group.title}</h4>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12 }}>
            {group.fields.map(field => {
              const [min, max] = PROXY_SETTING_BOUNDS[field];
              const warning = rangeWarnings.get(field);
              return (
                <label key={field} style={proxyStyles.fieldLabel}>
                  {FIELD_LABELS[field]}
                  <input style={{ ...proxyStyles.input, width: '100%' }} type="number" min={min} max={max} value={fields[field]}
                    aria-invalid={warning || parseResult.invalid.includes(field) ? true : undefined} disabled={disabled}
                    onChange={event => updateField(field, event.target.value)} />
                  <span style={warning ? proxyStyles.warnText : proxyStyles.hint}>{warning ?? `${FIELD_HINTS[field]}（${min}-${max}）`}</span>
                </label>
              );
            })}
          </div>
        </div>
      ))}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
        <button type="button" style={proxyStyles.button} disabled={disabled || !dirty} onClick={reset}>重置</button>
        <button type="button" style={proxyStyles.buttonSolid} disabled={disabled || !dirty || hasBlockingError} onClick={() => void save()}>
          {saving ? '保存中…' : '保存'}
        </button>
      </div>
    </section>
  );
}
