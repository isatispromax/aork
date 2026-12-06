/**
 * 多端点测速全屏面板（源：/home/isatis/gh/cc-switch/src/components/providers/forms/
 * EndpointSpeedTest.tsx 移植）：候选列表 + 自定义端点增删 + 一键测速 + 自动选最快。
 * vscodeApi.testApiEndpoints → runtime.command(AGENT_PROXY.commands.speedtestEndpoints)；
 * 端点落库：编辑模式按「打开时的自定义端点集合」与当前集合做差量，经 durable 命令
 * updateCustomEndpoints 落库（cc add/removeCustomEndpoint 语义），保存中禁用按钮；
 * 新建模式把 isCustom 草稿回传给表单，随供应商创建一起入库。
 * 面板每次打开（visible false→true）按 initialEndpoints 重建列表（cc 条件挂载语义）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { AgentId } from '../contracts.js';
import { AGENT_PROXY } from '../contracts.js';
import type { EndpointCandidate } from '../shared/types.js';
import { FullScreenPanel, joinClasses, Spinner, Switch } from './shared.js';
import styles from './proxy.module.css';

// 端点测速超时配置（秒）；服务端另行钳制 2-30s（speedtest.rs:8-10 语义）
const ENDPOINT_TIMEOUT_SECS: Record<AgentId, number> = {
  codex: 12,
  claude: 8,
  gemini: 8,
};

export interface SpeedTestResultRow {
  url: string;
  latency?: number | null | undefined;
  status?: number | null | undefined;
  error?: string | null | undefined;
}

export interface EndpointSpeedTestProps {
  agent: AgentId;
  runtime: UiRuntime;
  providerId?: string | undefined;
  value: string;
  onChange: (url: string) => void;
  initialEndpoints: EndpointCandidate[];
  visible?: boolean | undefined;
  onClose: () => void;
  autoSelect: boolean;
  onAutoSelectChange: (checked: boolean) => void;
  /** 新建模式：当自定义端点列表变化时回传（仅包含 isCustom 的条目）。 */
  onCustomEndpointsChange?: ((urls: string[]) => void) | undefined;
  /** 编辑模式：差量保存成功后回传增删（表单同步自己的端点基线，避免随后的表单保存
   * 把面板刚落库的端点覆盖回打开时的旧集合）。 */
  onCustomEndpointsDiff?: ((added: readonly string[], removed: readonly string[]) => void) | undefined;
}

interface EndpointEntry extends EndpointCandidate {
  id: string;
  latency: number | null;
  status: number | null;
  error: string | null;
}

const randomId = () => `ep_${Math.random().toString(36).slice(2, 9)}`;

const normalizeEndpointUrl = (url: string): string => url.trim().replace(/\/+$/, '');

const buildInitialEntries = (candidates: EndpointCandidate[], selected: string): EndpointEntry[] => {
  const map = new Map<string, EndpointEntry>();
  const addCandidate = (candidate: EndpointCandidate) => {
    const sanitized = candidate.url ? normalizeEndpointUrl(candidate.url) : '';
    if (!sanitized || map.has(sanitized)) return;
    map.set(sanitized, {
      id: candidate.id ?? randomId(),
      url: sanitized,
      isCustom: candidate.isCustom ?? false,
      latency: null,
      status: null,
      error: null,
    });
  };
  candidates.forEach(addCandidate);
  const selectedUrl = normalizeEndpointUrl(selected);
  if (selectedUrl && !map.has(selectedUrl)) addCandidate({ url: selectedUrl, isCustom: true });
  return Array.from(map.values());
};

export function EndpointSpeedTest({ agent, runtime, providerId, value, onChange, initialEndpoints, visible = true, onClose, autoSelect, onAutoSelectChange, onCustomEndpointsChange, onCustomEndpointsDiff }: EndpointSpeedTestProps): ReactNode {
  const [entries, setEntries] = useState<EndpointEntry[]>(() => buildInitialEntries(initialEndpoints, value));
  const [customUrl, setCustomUrl] = useState('');
  const [addError, setAddError] = useState<string | null>(null);
  const [isTesting, setIsTesting] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);

  // 编辑模式：打开时记录初始自定义端点集合，保存按差量落库（cc initialCustomUrls 同语义）
  const [initialCustomUrls, setInitialCustomUrls] = useState<ReadonlySet<string>>(new Set());

  const normalizedSelected = normalizeEndpointUrl(value);
  const hasEndpoints = entries.length > 0;
  const isEditMode = Boolean(providerId);

  // 每次打开（visible false→true）按当时的 initialEndpoints 重建列表并重记基线
  // （cc `isEndpointModalOpen && <EndpointSpeedTest>` 条件挂载的等价实现）。
  const everOpenedRef = useRef(false);
  useEffect(() => {
    if (!visible) {
      everOpenedRef.current = false;
      return;
    }
    if (everOpenedRef.current) return;
    everOpenedRef.current = true;
    const next = buildInitialEntries(initialEndpoints, value);
    setEntries(next);
    setInitialCustomUrls(new Set(next.filter(entry => entry.isCustom).map(entry => entry.url)));
    setAddError(null);
    setLastError(null);
    setCustomUrl('');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在打开瞬间按当时 props 重建一次
  }, [visible]);

  // 新建模式：将自定义端点变化透传给父组件（仅限 isCustom）；编辑模式走保存差量
  useEffect(() => {
    if (!onCustomEndpointsChange || isEditMode) return;
    const customUrls = Array.from(new Set(entries.filter(entry => entry.isCustom).map(entry => (entry.url ? normalizeEndpointUrl(entry.url) : '')).filter(Boolean)));
    onCustomEndpointsChange(customUrls);
  }, [entries, onCustomEndpointsChange, isEditMode]);

  const sortedEntries = useMemo(
    () =>
      entries.slice().sort((a, b) => {
        const aLatency = a.latency ?? Number.POSITIVE_INFINITY;
        const bLatency = b.latency ?? Number.POSITIVE_INFINITY;
        if (aLatency === bLatency) return a.url.localeCompare(b.url);
        return aLatency - bLatency;
      }),
    [entries],
  );

  const handleAddEndpoint = useCallback(() => {
    const candidate = customUrl.trim();
    let errorMsg: string | null = null;
    if (!candidate) errorMsg = '请输入有效的端点地址';

    let parsed: URL | null = null;
    if (!errorMsg) {
      try {
        parsed = new URL(candidate);
      } catch {
        errorMsg = '地址格式不正确，请输入完整 URL';
      }
    }
    // 明确只允许 http: 和 https:
    if (!errorMsg && parsed && !['http:', 'https:'].includes(parsed.protocol)) {
      errorMsg = '只支持 http/https 地址';
    }
    let sanitized = '';
    if (!errorMsg && parsed) {
      sanitized = normalizeEndpointUrl(parsed.toString());
      if (entries.some(entry => entry.url === sanitized)) errorMsg = '该端点已在列表中';
    }
    if (errorMsg) {
      setAddError(errorMsg);
      return;
    }

    setAddError(null);
    setLastError(null);
    setEntries(previous => {
      if (previous.some(entry => entry.url === sanitized)) return previous;
      return [...previous, { id: randomId(), url: sanitized, isCustom: true, latency: null, status: null, error: null }];
    });
    if (!normalizedSelected) onChange(sanitized);
    setCustomUrl('');
  }, [customUrl, entries, normalizedSelected, onChange]);

  const handleRemoveEndpoint = useCallback(
    (entry: EndpointEntry) => {
      setLastError(null);
      setEntries(previous => {
        const next = previous.filter(item => item.id !== entry.id);
        if (entry.url === normalizedSelected) {
          const fallback = next[0];
          onChange(fallback ? fallback.url : '');
        }
        return next;
      });
    },
    [normalizedSelected, onChange],
  );

  const runSpeedTest = useCallback(async () => {
    const urls = entries.map(entry => entry.url);
    if (urls.length === 0) {
      setLastError('请先添加至少一个端点');
      return;
    }
    setIsTesting(true);
    setLastError(null);
    // 清空所有延迟数据，显示 loading 状态
    setEntries(previous => previous.map(entry => ({ ...entry, latency: null, status: null, error: null })));
    try {
      const results = await runtime.command<SpeedTestResultRow[]>(
        AGENT_PROXY.commands.speedtestEndpoints,
        { agent, urls, timeoutSecs: ENDPOINT_TIMEOUT_SECS[agent] },
        `agentProxy.speedtestEndpoints:${agent}:${urls.join('|')}`,
      );
      const resultMap = new Map(results.map(item => [normalizeEndpointUrl(item.url), item]));
      setEntries(previous =>
        previous.map(entry => {
          const match = resultMap.get(entry.url);
          if (!match) return { ...entry, latency: null, status: null, error: '未返回结果' };
          return {
            ...entry,
            latency: typeof match.latency === 'number' ? Math.round(match.latency) : null,
            status: typeof match.status === 'number' ? match.status : null,
            error: typeof match.error === 'string' ? match.error : null,
          };
        }),
      );
      if (autoSelect) {
        const successful = results.filter(item => typeof item.latency === 'number' && item.latency !== null).sort((a, b) => (a.latency || 0) - (b.latency || 0));
        const best = successful[0];
        if (best?.url && best.url !== normalizedSelected) onChange(best.url);
      }
    } catch (error) {
      setLastError(error instanceof Error ? error.message : `测速失败: ${String(error)}`);
    } finally {
      setIsTesting(false);
    }
  }, [entries, autoSelect, agent, normalizedSelected, onChange, runtime]);

  const handleSelect = useCallback(
    (url: string) => {
      if (!url || url === normalizedSelected) return;
      onChange(url);
    },
    [normalizedSelected, onChange],
  );

  /** 保存（cc EndpointSpeedTest:404-453）：编辑模式按差量落库自定义端点，保存中
   * 禁用按钮；新建模式没有 providerId 可写，直接关面板（草稿随供应商创建入库）。 */
  const handleSave = useCallback(async () => {
    if (isEditMode && providerId) {
      setIsSaving(true);
      setLastError(null);
      try {
        const currentCustomUrls = new Set(entries.filter(entry => entry.isCustom).map(entry => normalizeEndpointUrl(entry.url)));
        const toAdd = [...currentCustomUrls].filter(url => !initialCustomUrls.has(url));
        const toRemove = [...initialCustomUrls].filter(url => !currentCustomUrls.has(url));
        if (toAdd.length > 0 || toRemove.length > 0) {
          await runtime.command(
            AGENT_PROXY.durableCommands.updateCustomEndpoints,
            { agent, providerId, add: toAdd, remove: toRemove },
            // 差量每次不同：id 不复用（durable 幂等按「同 id 同 payload」判定）
            `agentProxy.updateCustomEndpoints:${providerId}:${crypto.randomUUID()}`,
          );
        }
        setInitialCustomUrls(currentCustomUrls);
        onCustomEndpointsDiff?.(toAdd, toRemove);
      } catch (error) {
        setLastError(error instanceof Error ? error.message : '保存失败，请重试');
        return;
      } finally {
        setIsSaving(false);
      }
    }
    onClose();
  }, [isEditMode, providerId, entries, initialCustomUrls, agent, runtime, onClose, onCustomEndpointsDiff]);

  if (!visible) return null;

  const footer = (
    <div className={styles.fullScreenActions}>
      <button
        type="button"
        className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)}
        disabled={isSaving}
        onClick={event => {
          event.preventDefault();
          onClose();
        }}
      >
        取消
      </button>
      <button type="button" className={styles.buttonPrimary} disabled={isSaving} onClick={() => void handleSave()}>
        {isSaving && <Spinner size={14} label="保存中" />}
        {isSaving ? '保存中…' : '保存'}
      </button>
    </div>
  );

  return (
    <FullScreenPanel open={visible} title="请求地址管理" onClose={onClose} footer={footer}>
      <div className={styles.speedTestPanel}>
        {/* 测速控制栏 */}
        <div className={styles.speedTestToolbar}>
          <div className={styles.speedTestCount}>{entries.length} 个端点</div>
          <div className={styles.speedTestTools}>
            <label className={styles.speedTestAutoSelect}>
              <Switch checked={autoSelect} onCheckedChange={onAutoSelectChange} ariaLabel="自动选择" />
              自动选择
            </label>
            <button type="button" onClick={() => void runSpeedTest()} disabled={isTesting || !hasEndpoints} className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)} style={{ minWidth: 96 }}>
              {isTesting && <Spinner size={14} label="测速中" />}
              {isTesting ? '测速中…' : '测速'}
            </button>
          </div>
        </div>

        {/* 添加输入 */}
        <div className={styles.speedTestAdd}>
          <div className={styles.inlineGroup}>
            <input
              type="text"
              value={customUrl}
              placeholder="https://api.example.com"
              onChange={event => setCustomUrl(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  handleAddEndpoint();
                }
              }}
              className={joinClasses(styles.textInput, styles.inlineGrow)}
            />
            <button type="button" onClick={handleAddEndpoint} className={joinClasses(styles.buttonNeutral, styles.iconBox)} aria-label="添加端点">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>
          </div>
          {addError && (
            <div className={styles.formError}>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 8v5m0 3h.01" />
              </svg>
              {addError}
            </div>
          )}
        </div>

        {/* 端点列表 */}
        {hasEndpoints ? (
          <div className={styles.speedTestList}>
            {sortedEntries.map(entry => {
              const isSelected = normalizedSelected === entry.url;
              const latency = entry.latency;
              return (
                <div key={entry.id} role="button" tabIndex={0} onClick={() => handleSelect(entry.url)} onKeyDown={event => event.key === 'Enter' && handleSelect(entry.url)} className={joinClasses(styles.speedTestRow, isSelected && styles.speedTestRowSelected)}>
                  <div className={styles.speedTestRowMain}>
                    <span aria-hidden="true" className={joinClasses(styles.speedTestDot, isSelected && styles.speedTestDotSelected)} />
                    <span className={styles.speedTestUrl} title={entry.url}>
                      {entry.url}
                    </span>
                  </div>
                  <div className={styles.speedTestRowSide}>
                    {latency !== null ? (
                      <span className={joinClasses(styles.footerLatency, latency < 300 && styles.footerLatencyGood, latency >= 300 && latency < 800 && styles.footerLatencyWarn, latency >= 800 && styles.footerLatencyBad)}>{latency}ms</span>
                    ) : isTesting ? (
                      <span className={styles.spinInline}>…</span>
                    ) : entry.error ? (
                      <span className={styles.speedTestFailed}>失败</span>
                    ) : (
                      <span className={styles.speedTestPending}>—</span>
                    )}
                    <button
                      type="button"
                      onClick={event => {
                        event.stopPropagation();
                        handleRemoveEndpoint(entry);
                      }}
                      className={styles.speedTestRemove}
                      aria-label={`移除 ${entry.url}`}
                    >
                      ×
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className={styles.sectionEmpty}>暂无端点</div>
        )}

        {/* 错误提示 */}
        {lastError && (
          <div className={styles.formError}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 8v5m0 3h.01" />
            </svg>
            {lastError}
          </div>
        )}
      </div>
    </FullScreenPanel>
  );
}

export default EndpointSpeedTest;
