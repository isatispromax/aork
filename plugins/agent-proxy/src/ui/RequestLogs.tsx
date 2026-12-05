/**
 * 设置页 → 请求日志段：本地路由的请求明细表（按 Agent 筛选 / 自动刷新间隔 / 状态 /
 * 延迟 / 首字节 / Token 列），不含 cc-switch 的汇率与成本换算（明确砍掉）。
 *
 * 交互对齐 /home/isatis/gh/cc-switch/src/components/usage/：
 * - 自动刷新间隔选项 [5000, 10000, 30000, 60000]（UsageDashboard.tsx:88
 *   REFRESH_INTERVAL_OPTIONS_MS，另加「关闭」）
 * - 页大小 20/50/100（UsageDashboard.tsx:138 LOG_PAGE_SIZE_OPTIONS）与上一页/下一页分页
 * - 状态徽标（RequestLogTable.tsx:604-609 StatusBadge 语义：2xx 绿 / ≥400 红 / 其余灰）、
 *   延迟与首字节毫秒列（:385-398、:580-598）、输入/输出/缓存 Token 列
 * - 切筛选清空分页页码（UsageDashboard.tsx:351-357 切应用清下游筛选语义）
 * 数据通道：runtime.query(AGENT_PROXY.queries.requestLogs, { cache: 'reload' })，无参数查询，
 * 服务端按创建时间倒序返回最近记录（服务端自行设上限）；筛选/分页全部客户端完成。
 */
import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { AGENT_IDS, AGENT_LABELS, AGENT_PROXY } from '../contracts.js';
import type { AgentId, RequestLogRecord } from '../contracts.js';
import type { Provider } from '../shared/types.js';
import { proxyStyles } from './RoutingSection.js';
import styles from './proxy.module.css';

/** 与 cc-switch UsageDashboard.tsx:88 保持一致，另加 0 = 关闭自动刷新。 */
const REFRESH_INTERVAL_OPTIONS_MS = [5000, 10000, 30000, 60000] as const;
const LOG_PAGE_SIZES = [20, 50, 100] as const;

type AgentFilter = 'all' | AgentId;
type StatusFilter = 'all' | 'success' | 'error';

function isLogSuccess(log: RequestLogRecord): boolean {
  return !log.errorMessage && typeof log.statusCode === 'number' && log.statusCode >= 200 && log.statusCode < 300;
}

function formatLogTime(createdAt: number): string {
  return new Date(createdAt).toLocaleString('zh-CN', { hour12: false });
}

function formatMs(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value)} ms` : '—';
}

function formatTokens(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('zh-CN') : '—';
}

export interface RequestLogsProps {
  runtime: UiRuntime;
  /** 当前 Agent 页签，作为筛选器初值。 */
  agent: AgentId;
  /** 供应商池（当前 Agent），用于 providerId → 名称展示。 */
  providers: readonly Provider[];
  /** proxy_config.loggingEnabled；未开启时提示为什么没有日志。 */
  loggingEnabled: boolean | undefined;
}

export function RequestLogs({ runtime, agent, providers, loggingEnabled }: RequestLogsProps) {
  const [logs, setLogs] = useState<RequestLogRecord[]>();
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(false);
  const [agentFilter, setAgentFilter] = useState<AgentFilter>(agent);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [refreshIntervalMs, setRefreshIntervalMs] = useState<number>(10000);
  const [pageSize, setPageSize] = useState<number>(20);
  const [page, setPage] = useState(1);

  async function load() {
    setLoading(true);
    try {
      const result = await runtime.query<{ logs: RequestLogRecord[] }>(AGENT_PROXY.queries.requestLogs, { cache: 'reload' });
      const rows = Array.isArray(result?.logs) ? result.logs : [];
      setLogs(rows);
      setLoadError('');
    } catch (failure) {
      setLoadError(failure instanceof Error ? failure.message : '请求日志读取失败');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, [runtime]);

  // 自动刷新：间隔变化或手动刷新都走同一条 query 通路。
  useEffect(() => {
    if (refreshIntervalMs === 0) return;
    const timer = window.setInterval(() => { void load(); }, refreshIntervalMs);
    return () => window.clearInterval(timer);
  }, [refreshIntervalMs]);

  const filtered = useMemo(() => (logs ?? []).filter(log => {
    if (agentFilter !== 'all' && log.agent !== agentFilter) return false;
    if (statusFilter === 'success' && !isLogSuccess(log)) return false;
    if (statusFilter === 'error' && isLogSuccess(log)) return false;
    return true;
  }), [logs, agentFilter, statusFilter]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const pageRows = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  function changeAgentFilter(next: AgentFilter) { setAgentFilter(next); setPage(1); }
  function changeStatusFilter(next: StatusFilter) { setStatusFilter(next); setPage(1); }

  const cell: CSSProperties = { padding: '6px 8px', borderBottom: '1px solid var(--aork-border, #e5e7eb)', fontSize: 12, textAlign: 'left', whiteSpace: 'nowrap', color: 'var(--aork-text, #0f1115)' };
  const cellWrap: CSSProperties = { ...cell, whiteSpace: 'normal', maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis' };
  const cellNumber: CSSProperties = { ...cell, textAlign: 'right', fontVariantNumeric: 'tabular-nums' };
  const headCell: CSSProperties = { ...cell, color: 'var(--aork-text-secondary, #4b5159)', fontWeight: 500, position: 'sticky', top: 0, background: 'var(--aork-surface, #ffffff)' };
  const headCellNumber: CSSProperties = { ...headCell, textAlign: 'right' };

  function statusBadge(log: RequestLogRecord) {
    const code = log.statusCode;
    const color = isLogSuccess(log)
      ? 'var(--aork-success, #178a3a)'
      : (typeof code === 'number' && code >= 400) || log.errorMessage
        ? 'var(--aork-error, #c0392b)'
        : 'var(--aork-text-secondary, #4b5159)';
    return <span style={{ color, fontWeight: 600 }} title={log.errorMessage ?? undefined}>{typeof code === 'number' ? code : (log.errorMessage ? 'ERR' : '—')}</span>;
  }

  return (
    <section className={styles.sectionCard} aria-labelledby="agent-proxy-logs-title">
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <h3 id="agent-proxy-logs-title" className={styles.sectionTitle} style={{ margin: 0 }}>请求日志</h3>
        <span className={styles.muted}>{loading ? '加载中…' : `共 ${filtered.length} 条`}</span>
        <div style={{ flex: 1 }} />
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--aork-text-secondary, #4b5159)' }}>
          Agent
          <select style={proxyStyles.select} value={agentFilter} onChange={event => changeAgentFilter(event.target.value as AgentFilter)} aria-label="按 Agent 筛选">
            <option value="all">全部</option>
            {AGENT_IDS.map(candidate => <option key={candidate} value={candidate}>{AGENT_LABELS[candidate]}</option>)}
          </select>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--aork-text-secondary, #4b5159)' }}>
          状态
          <select style={proxyStyles.select} value={statusFilter} onChange={event => changeStatusFilter(event.target.value as StatusFilter)} aria-label="按状态筛选">
            <option value="all">全部</option>
            <option value="success">成功</option>
            <option value="error">失败</option>
          </select>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--aork-text-secondary, #4b5159)' }}>
          刷新
          <select style={proxyStyles.select} value={refreshIntervalMs} onChange={event => setRefreshIntervalMs(Number(event.target.value))} aria-label="自动刷新间隔">
            <option value={0}>关闭</option>
            {REFRESH_INTERVAL_OPTIONS_MS.map(option => <option key={option} value={option}>{`${option / 1000} 秒`}</option>)}
          </select>
        </label>
        <button type="button" style={proxyStyles.button} onClick={() => void load()}>刷新</button>
      </div>

      {loadError && <p role="alert" style={{ ...proxyStyles.errorText, marginTop: 8 }}>{loadError}</p>}
      {loggingEnabled === false && (
        <p style={{ ...proxyStyles.bannerInfo, marginTop: 8 }}>「记录请求日志」开关未开启：本地路由不会落库新请求。可在上方「本地路由服务」段打开。</p>
      )}

      {logs !== undefined && filtered.length === 0
        ? <p style={{ ...proxyStyles.hint, margin: '16px 0', border: '1px dashed var(--aork-border, #e5e7eb)', borderRadius: 'var(--aork-radius-sm, 8px)', padding: '16px 12px', textAlign: 'center' }}>
            {logs.length === 0 ? '暂无请求日志：开启路由并产生请求后显示。' : '当前筛选组合没有匹配记录。'}
          </p>
        : (
          <div style={{ overflowX: 'auto', maxHeight: 420, overflowY: 'auto', marginTop: 10, border: '1px solid var(--aork-border, #e5e7eb)', borderRadius: 'var(--aork-radius-sm, 8px)' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr>
                  <th style={headCell}>时间</th>
                  <th style={headCell}>Agent</th>
                  <th style={headCell}>供应商</th>
                  <th style={headCell}>模型</th>
                  <th style={headCell}>状态</th>
                  <th style={headCellNumber}>延迟</th>
                  <th style={headCellNumber}>首字节</th>
                  <th style={headCellNumber}>输入</th>
                  <th style={headCellNumber}>输出</th>
                  <th style={headCellNumber}>缓存读</th>
                  <th style={headCell}>流式</th>
                  <th style={headCell}>错误</th>
                </tr>
              </thead>
              <tbody>
                {pageRows.map(log => {
                  const provider = providers.find(item => item.id === log.providerId);
                  const outboundDiffers = log.outboundModel !== undefined && log.outboundModel !== log.model;
                  return (
                    <tr key={log.requestId}>
                      <td style={cell} title={new Date(log.createdAt).toISOString()}>{formatLogTime(log.createdAt)}</td>
                      <td style={cell}>{AGENT_LABELS[log.agent]}</td>
                      <td style={cellWrap} title={log.providerId}>{provider?.name ?? log.providerId}</td>
                      <td style={cellWrap} title={outboundDiffers ? `${log.model ?? ''} → ${log.outboundModel ?? ''}` : log.model}>
                        {log.model ?? '—'}{outboundDiffers ? ` → ${log.outboundModel}` : ''}
                      </td>
                      <td style={cell}>{statusBadge(log)}</td>
                      <td style={cellNumber}>{formatMs(log.latencyMs)}</td>
                      <td style={cellNumber}>{formatMs(log.firstTokenMs)}</td>
                      <td style={cellNumber}>{formatTokens(log.inputTokens)}</td>
                      <td style={cellNumber}>{formatTokens(log.outputTokens)}</td>
                      <td style={cellNumber}>{formatTokens(log.cacheReadTokens)}</td>
                      <td style={cell}>{log.isStreaming ? '是' : '—'}</td>
                      <td style={cellWrap} title={log.errorMessage}>{log.errorMessage ?? '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 10, flexWrap: 'wrap' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--aork-text-secondary, #4b5159)' }}>
          每页
          <select style={proxyStyles.select} value={pageSize} onChange={event => { setPageSize(Number(event.target.value)); setPage(1); }} aria-label="每页条数">
            {LOG_PAGE_SIZES.map(size => <option key={size} value={size}>{size}</option>)}
          </select>
          条
        </label>
        <span style={{ ...proxyStyles.hint, fontVariantNumeric: 'tabular-nums' }}>第 {currentPage} / {totalPages} 页</span>
        <div style={{ flex: 1 }} />
        <button type="button" style={proxyStyles.button} disabled={currentPage <= 1} onClick={() => setPage(currentPage - 1)}>上一页</button>
        <button type="button" style={proxyStyles.button} disabled={currentPage >= totalPages} onClick={() => setPage(currentPage + 1)}>下一页</button>
      </div>
    </section>
  );
}
