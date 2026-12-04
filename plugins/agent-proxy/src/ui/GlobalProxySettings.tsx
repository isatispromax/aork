/**
 * 设置页 → 上游出站代理段：本地路由引擎向供应商发起请求时使用的 HTTP/SOCKS 出站代理。
 *
 * 交互对齐 /home/isatis/gh/cc-switch/src/components/settings/GlobalProxySettings.tsx：
 * - URL 与用户名/密码自动拆分（:21-40 extractAuth）/ 合并（:42-71 mergeAuth，依赖 URL
 *   setter 自动百分号编码，不能手工 encodeURIComponent 否则双重编码）——两函数零框架依赖，
 *   逐行保留移植
 * - 一键扫描本机常见代理端口并点选填充（:115-127 handleScan / :120-127 handleSelect /
 *   :263-277 扫描结果按钮）
 * - 连通性测试（:109-113 handleTest）、清空（:129-134 handleClear）、Enter 保存（:136-140）、
 *   密码明文切换（:83/:245-259）
 * 存储位置 = proxy_config.upstreamProxyUrl（完整 URL 含凭据）；测试与扫描走
 * runtime.command('agentProxy.checkConnectivity')，target 区分「上游代理测连 / 本机扫描」。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { AGENT_PROXY } from '../contracts.js';
import type { ProxyEngineSettings } from '../contracts.js';
import { proxyStyles } from './RoutingSection.js';
import styles from './proxy.module.css';

/** 从完整 URL 提取认证信息（cc-switch GlobalProxySettings.tsx:21-40，逐行保留）。 */
function extractAuth(url: string): { baseUrl: string; username: string; password: string } {
  if (!url.trim()) return { baseUrl: '', username: '', password: '' };
  try {
    const parsed = new URL(url);
    const username = decodeURIComponent(parsed.username || '');
    const password = decodeURIComponent(parsed.password || '');
    parsed.username = '';
    parsed.password = '';
    return { baseUrl: parsed.toString(), username, password };
  } catch {
    return { baseUrl: url, username: '', password: '' };
  }
}

/** 将认证信息合并到 URL（cc-switch GlobalProxySettings.tsx:42-71，逐行保留）。 */
function mergeAuth(baseUrl: string, username: string, password: string): string {
  if (!baseUrl.trim()) return '';
  if (!username.trim()) return baseUrl;
  try {
    const parsed = new URL(baseUrl);
    // URL 对象的 username/password setter 会自动进行 percent-encoding；
    // 不能使用 encodeURIComponent，否则会导致双重编码。
    parsed.username = username.trim();
    if (password) parsed.password = password;
    return parsed.toString();
  } catch {
    const match = baseUrl.match(/^(\w+:\/\/)(.+)$/);
    if (match) {
      const auth = password
        ? `${encodeURIComponent(username.trim())}:${encodeURIComponent(password)}@`
        : `${encodeURIComponent(username.trim())}@`;
      return `${match[1]}${auth}${match[2]}`;
    }
    return baseUrl;
  }
}

/** 本机代理扫描结果的候选（cc-switch DetectedProxy 的裁剪投影）。 */
export interface DetectedProxy {
  url: string;
  /** 命中来源（环境变量 / 常见端口探测等），仅展示用。 */
  source: string;
}

export interface GlobalProxySettingsProps {
  runtime: UiRuntime;
  /** proxy_config 当前值；未加载时整段禁用。 */
  config: ProxyEngineSettings | undefined;
  /** 保存出站代理完整 URL；空串表示清空（总成合并进 updateProxyConfig）。 */
  onSave(upstreamProxyUrl: string): Promise<void>;
}

export function GlobalProxySettings({ runtime, config, onSave }: GlobalProxySettingsProps) {
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [detected, setDetected] = useState<DetectedProxy[]>([]);
  const [testResult, setTestResult] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const syncedFrom = useRef('');

  const fullUrl = useMemo(() => mergeAuth(url, username, password), [url, username, password]);

  // 服务端配置到达时拆分回填（未被本地编辑覆盖时）。
  useEffect(() => {
    if (!config || dirty) return;
    const saved = config.upstreamProxyUrl ?? '';
    if (syncedFrom.current === saved) return;
    syncedFrom.current = saved;
    const parts = extractAuth(saved);
    setUrl(parts.baseUrl);
    setUsername(parts.username);
    setPassword(parts.password);
  }, [config, dirty]);

  function markDirty() {
    setDirty(true);
    setError(''); setNotice(''); setTestResult('');
  }

  function fillFromDetected(proxy: DetectedProxy) {
    const parts = extractAuth(proxy.url);
    setUrl(parts.baseUrl);
    setUsername(parts.username);
    setPassword(parts.password);
    setDirty(true);
    setDetected([]);
    setError(''); setNotice(''); setTestResult('');
  }

  function clear() {
    setUrl(''); setUsername(''); setPassword('');
    setDirty(true);
    setError(''); setNotice(''); setTestResult('');
  }

  async function save() {
    if (!config || saving || !dirty) return;
    setSaving(true); setError('');
    try {
      await onSave(fullUrl.trim());
      setDirty(false);
      setNotice(fullUrl.trim() ? '上游出站代理已保存' : '上游出站代理已清空');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }

  async function test() {
    if (!fullUrl.trim() || testing) return;
    setTesting(true); setTestResult(''); setError('');
    try {
      const result = await runtime.command<{ ok: boolean; latencyMs?: number; message?: string }>(
        AGENT_PROXY.commands.checkConnectivity,
        { target: 'upstream-proxy', url: fullUrl.trim() },
        crypto.randomUUID(),
      );
      setTestResult(result?.ok ? `连通正常${typeof result.latencyMs === 'number' ? `（${Math.round(result.latencyMs)} ms）` : ''}` : `连通失败：${result?.message || '上游未响应'}`);
    } catch (failure) {
      setTestResult(`连通失败：${failure instanceof Error ? failure.message : '探测命令执行失败'}`);
    } finally {
      setTesting(false);
    }
  }

  async function scan() {
    if (scanning) return;
    setScanning(true); setError(''); setNotice('');
    try {
      const result = await runtime.command<{ proxies: DetectedProxy[] }>(
        AGENT_PROXY.commands.checkConnectivity,
        { target: 'upstream-proxy-scan' },
        crypto.randomUUID(),
      );
      setDetected(Array.isArray(result?.proxies) ? result.proxies.filter(item => item && typeof item.url === 'string') : []);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '本机代理扫描失败');
    } finally {
      setScanning(false);
    }
  }

  const disabled = !config;

  return (
    <section className={styles.sectionCard} aria-labelledby="agent-proxy-upstream-title">
      <h3 id="agent-proxy-upstream-title" className={styles.sectionTitle}>上游出站代理</h3>
      <p className={styles.muted}>本地路由引擎访问供应商上游时使用的 HTTP/SOCKS 代理（支持 http://、https://、socks5://，可含用户名密码）。回环地址请求直连，不走此代理；直连模式的请求不受影响。</p>

      {error && <p role="alert" style={{ ...proxyStyles.errorText, margin: '8px 0 0' }}>{error}</p>}
      {notice && !error && <p role="status" style={{ ...proxyStyles.okText, margin: '8px 0 0' }}>{notice}</p>}
      {testResult && <p role="status" style={{ ...(testResult.startsWith('连通正常') ? proxyStyles.okText : proxyStyles.warnText), margin: '8px 0 0' }}>{testResult}</p>}

      <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
        <input
          style={{ ...proxyStyles.input, flex: 1, minWidth: 240, fontFamily: 'var(--aork-font-code, monospace)' }}
          placeholder="http://127.0.0.1:7890 / socks5://127.0.0.1:1080"
          value={url}
          disabled={disabled}
          aria-label="上游代理地址"
          onChange={event => { setUrl(event.target.value); markDirty(); }}
          onKeyDown={event => { if (event.key === 'Enter' && dirty && !saving) void save(); }}
        />
        <button type="button" style={proxyStyles.button} disabled={disabled || scanning} title="扫描本机常见代理端口与环境变量" onClick={() => void scan()}>
          {scanning ? '扫描中…' : '扫描'}
        </button>
        <button type="button" style={proxyStyles.button} disabled={disabled || !fullUrl.trim() || testing} title="测试经该代理访问上游的连通性" onClick={() => void test()}>
          {testing ? '测试中…' : '测试连通'}
        </button>
        <button type="button" style={proxyStyles.button} disabled={disabled || (!url && !username && !password)} title="清空（保存后生效）" onClick={clear}>清空</button>
        <button type="button" style={proxyStyles.buttonSolid} disabled={disabled || !dirty || saving} onClick={() => void save()}>
          {saving ? '保存中…' : '保存'}
        </button>
      </div>

      <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
        <input
          style={{ ...proxyStyles.input, flex: 1, minWidth: 140, fontFamily: 'var(--aork-font-code, monospace)' }}
          placeholder="用户名（可选）"
          value={username}
          disabled={disabled}
          aria-label="上游代理用户名"
          onChange={event => { setUsername(event.target.value); markDirty(); }}
          onKeyDown={event => { if (event.key === 'Enter' && dirty && !saving) void save(); }}
        />
        <div style={{ position: 'relative', flex: 1, minWidth: 140, display: 'flex' }}>
          <input
            style={{ ...proxyStyles.input, flex: 1, fontFamily: 'var(--aork-font-code, monospace)', paddingRight: 56 }}
            type={showPassword ? 'text' : 'password'}
            placeholder="密码（可选）"
            value={password}
            disabled={disabled}
            aria-label="上游代理密码"
            onChange={event => { setPassword(event.target.value); markDirty(); }}
            onKeyDown={event => { if (event.key === 'Enter' && dirty && !saving) void save(); }}
          />
          <button type="button" tabIndex={-1} style={{ ...proxyStyles.buttonQuiet, minWidth: 52 }}
            aria-label={showPassword ? '隐藏密码' : '显示密码'}
            onClick={() => setShowPassword(value => !value)}>
            {showPassword ? '隐藏' : '显示'}
          </button>
        </div>
      </div>

      {detected.length > 0 && (
        <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }} aria-label="扫描到的本机代理">
          {detected.map(proxy => (
            <button key={proxy.url} type="button" style={{ ...proxyStyles.button, fontFamily: 'var(--aork-font-code, monospace)', fontSize: 12 }}
              title={proxy.source} onClick={() => fillFromDetected(proxy)}>
              {proxy.url}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
