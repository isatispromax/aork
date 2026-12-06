/**
 * 设置页 → 「全局出站代理」节卡片：本地路由引擎向供应商发起请求时使用的 HTTP/SOCKS 出站代理。
 * 节标题（「全局出站代理」+「?」说明卡）由总成 AgentProxySettings 渲染（cc-switch
 * SettingsPage.tsx:399-415 的 SettingsBlock 版式：标题在卡外，卡片内边距 20px、无重复标题）。
 *
 * 交互对齐 /home/isatis/gh/cc-switch/src/components/settings/GlobalProxySettings.tsx：
 * - URL 与用户名/密码自动拆分（:21-40 extractAuth）/ 合并（:42-71 mergeAuth，依赖 URL
 *   setter 自动百分号编码，不能手工 encodeURIComponent 否则双重编码）——两函数零框架依赖，
 *   逐行保留移植
 * - 一键扫描本机常见代理端口并点选填充（:115-127 handleScan / :120-127 handleSelect /
 *   :263-277 扫描结果钮：24px 高、--aork-code 底、无边框、12px 等宽）
 * - 连通性测试（:109-113 handleTest）、清除（:129-134 handleClear）、Enter 保存（:136-140）
 * - 首次未读到已存值时整段居中转圈（:143-149）；已存值一变即覆盖表单并清 dirty（:93-102）
 * - 图标钮：扫描（Search）/ 测试（TestTube2）/ 清除（X）32px 方形描边钮 + 悬停提示；
 *   密码显隐为框内右侧无边框眼睛钮（:245-258）
 * - 反馈走 toast（hook 层语义，src/hooks/useGlobalProxy.ts:33-95）：成功「代理设置已保存」、
 *   失败「保存失败：{{error}}」、扫描失败「扫描失败：{{error}}」、测试「连接成功！延迟 …ms /
 *   连接失败：…」；表单下不再显示行内成功/失败/测试结果文字
 * 存储位置 = proxy_config.upstreamProxyUrl（完整 URL 含凭据）；测试与扫描走
 * runtime.command('agentProxy.checkConnectivity')，target 区分「上游代理测连 / 本机扫描」。
 */
import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { AGENT_PROXY } from '../contracts.js';
import type { ProxyEngineSettings } from '../contracts.js';
import { HoverTip, Spinner, joinClasses, toast } from './shared.js';
import styles from './proxy.module.css';
import { proxyStyles } from './RoutingSection.js';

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

// ---------------------------------------------------------------------------
// 内联图标（lucide → 手写 SVG；无 lucide-react 依赖）
// ---------------------------------------------------------------------------

const GLYPH_PROPS = { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const;

function SearchGlyph(): ReactNode {
  return (
    <svg {...GLYPH_PROPS}>
      <path d="m21 21-4.34-4.34" />
      <circle cx="11" cy="11" r="8" />
    </svg>
  );
}

function TestTubeGlyph(): ReactNode {
  return (
    <svg {...GLYPH_PROPS}>
      <path d="M21 7 6.82 21.18a2.83 2.83 0 0 1-3.99-.01 2.83 2.83 0 0 1 0-4L17 3" />
      <path d="m16 2 6 6" />
      <path d="M12 16H4" />
    </svg>
  );
}

function XGlyph(): ReactNode {
  return (
    <svg {...GLYPH_PROPS}>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

function EyeGlyph({ off = false }: { off?: boolean | undefined }): ReactNode {
  if (off) {
    return (
      <svg {...GLYPH_PROPS}>
        <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.8 10.8 0 0 1-1.444 2.49" />
        <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
        <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
        <path d="m2 2 20 20" />
      </svg>
    );
  }
  return (
    <svg {...GLYPH_PROPS}>
      <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// 版式常量（cc-switch 卡片 p-5 / space-y-3；32px 方形描边图标钮 / 28px 主色保存钮）
// ---------------------------------------------------------------------------

/** 节卡片（cc-switch rounded-panel border-border bg-surface p-5）。 */
const cardStyle: CSSProperties = {
  border: '1px solid var(--aork-border)',
  borderRadius: 'var(--ap-radius-panel)',
  background: 'var(--aork-surface)',
  padding: 20,
  minWidth: 0,
};

/** 32px 方形描边图标钮（cc-switch Button variant=outline size=icon）。 */
const iconButtonStyle: CSSProperties = {
  width: 32,
  height: 32,
  flex: 'none',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 0,
  borderRadius: 'var(--ap-radius-control)',
  border: '1px solid var(--aork-border-strong)',
  background: 'var(--aork-surface)',
  color: 'var(--aork-text-secondary)',
  cursor: 'pointer',
  lineHeight: 1,
};

/** 32px 高等宽输入框（global-proxy-url-input：cc-switch Input text-sm(14px) 等宽 flex-1、
 * h-control 32px；圆角 --aork-radius-sm、描边 --aork-border-strong）。 */
function monoInputStyle(overrides?: CSSProperties): CSSProperties {
  return {
    ...proxyStyles.input,
    height: 32,
    borderRadius: 'var(--aork-radius-sm)',
    fontFamily: 'var(--aork-font-code)',
    fontSize: 'var(--aork-fs-strong)',
    minWidth: 0,
    ...overrides,
  };
}

export interface GlobalProxySettingsProps {
  runtime: UiRuntime;
  /** proxy_config 当前值；未到达时整段显示居中转圈（cc-switch isLoading 语义）。 */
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

  const fullUrl = useMemo(() => mergeAuth(url, username, password), [url, username, password]);

  // 已存值一变即覆盖表单并清 dirty（cc-switch :93-102；含保存失败后被外部回滚的场景）。
  const savedUrl = config?.upstreamProxyUrl ?? '';
  useEffect(() => {
    if (!config) return;
    const parts = extractAuth(savedUrl);
    setUrl(parts.baseUrl);
    setUsername(parts.username);
    setPassword(parts.password);
    setDirty(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedUrl]);

  async function save() {
    if (!dirty || saving) return;
    setSaving(true);
    try {
      // cc-switch :104-107：原样提交完整 URL（不 trim；空串 = 清除/直连）。
      await onSave(fullUrl);
      setDirty(false);
      toast.success('代理设置已保存');
    } catch (failure) {
      toast.error(`保存失败：${failure instanceof Error ? failure.message : '保存请求执行失败'}`);
    } finally {
      setSaving(false);
    }
  }

  async function test() {
    if (!fullUrl || testing) return;
    setTesting(true);
    try {
      const result = await runtime.command<{ ok: boolean; latencyMs?: number; message?: string }>(
        AGENT_PROXY.commands.checkConnectivity,
        { target: 'upstream-proxy', url: fullUrl },
        crypto.randomUUID(),
      );
      if (result?.ok) {
        toast.success(`连接成功！延迟 ${typeof result.latencyMs === 'number' ? Math.round(result.latencyMs) : 0}ms`);
      } else {
        toast.error(`连接失败：${result?.message || '上游未响应'}`);
      }
    } catch (failure) {
      toast.error(failure instanceof Error ? failure.message : '探测命令执行失败');
    } finally {
      setTesting(false);
    }
  }

  async function scan() {
    if (scanning) return;
    setScanning(true);
    try {
      const result = await runtime.command<{ proxies: DetectedProxy[] }>(
        AGENT_PROXY.commands.checkConnectivity,
        { target: 'upstream-proxy-scan' },
        crypto.randomUUID(),
      );
      setDetected(Array.isArray(result?.proxies) ? result.proxies.filter(item => item && typeof item.url === 'string') : []);
    } catch (failure) {
      toast.error(`扫描失败：${failure instanceof Error ? failure.message : '本机代理扫描失败'}`);
    } finally {
      setScanning(false);
    }
  }

  // 已存值未到达：整段替换为居中 20px 转圈（上下 16px 内边距；cc-switch :143-149）。
  if (!config) {
    return (
      <div style={cardStyle}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px 0' }}>
          <Spinner size={20} />
        </div>
      </div>
    );
  }

  return (
    <div style={cardStyle}>
      {/* 描述（cc-switch :154；单句 13px 次要色，不留行内反馈位） */}
      <p style={{ margin: 0, fontSize: 'var(--aork-fs-body)', color: 'var(--aork-text-secondary)', lineHeight: 'var(--aork-lh-body)' }}>
        代理所有请求（API、Skills 下载等）。开启本地路由时，应用的请求也会经过此代理。留空表示直连。
      </p>

      {/* 代理地址输入框和按钮（cc-switch :157-219） */}
      <div style={{ display: 'flex', gap: 8, marginTop: 12, minWidth: 0 }}>
        <input
          style={{ ...monoInputStyle(), flex: 1, minWidth: 160 }}
          placeholder="http://127.0.0.1:7890 / socks5://127.0.0.1:1080"
          value={url}
          aria-label="上游代理地址"
          onChange={event => { setUrl(event.target.value); setDirty(true); }}
          onKeyDown={event => { if (event.key === 'Enter' && dirty && !saving) void save(); }}
        />
        <HoverTip content="扫描本地代理">
          <button type="button" style={iconButtonStyle} disabled={scanning} aria-label="扫描本地代理" onClick={() => void scan()}>
            {scanning ? <Spinner size={16} label="扫描中" /> : <SearchGlyph />}
          </button>
        </HoverTip>
        <HoverTip content="测试连接">
          <button type="button" style={iconButtonStyle} disabled={!fullUrl || testing} aria-label="测试连接" onClick={() => void test()}>
            {testing ? <Spinner size={16} label="测试中" /> : <TestTubeGlyph />}
          </button>
        </HoverTip>
        <HoverTip content="清除">
          <button type="button" style={iconButtonStyle} disabled={!url && !username && !password} aria-label="清除" onClick={() => { setUrl(''); setUsername(''); setPassword(''); setDirty(true); }}>
            <XGlyph />
          </button>
        </HoverTip>
        <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonCompact)} disabled={!dirty || saving} onClick={() => void save()}>
          {saving ? (
            <>
              <Spinner size={14} label="保存中" />
              保存
            </>
          ) : '保存'}
        </button>
      </div>

      {/* 认证信息：用户名 + 密码（可选）（cc-switch :221-260） */}
      <div style={{ display: 'flex', gap: 8, marginTop: 12, minWidth: 0 }}>
        <input
          style={{ ...monoInputStyle(), flex: 1, minWidth: 140 }}
          placeholder="用户名（可选）"
          value={username}
          aria-label="上游代理用户名"
          onChange={event => { setUsername(event.target.value); setDirty(true); }}
          onKeyDown={event => { if (event.key === 'Enter' && dirty && !saving) void save(); }}
        />
        <div style={{ position: 'relative', flex: 1, minWidth: 140, display: 'flex' }}>
          <input
            style={{ ...monoInputStyle({ flex: 1, paddingRight: 40 }) }}
            type={showPassword ? 'text' : 'password'}
            placeholder="密码（可选）"
            value={password}
            aria-label="上游代理密码"
            onChange={event => { setPassword(event.target.value); setDirty(true); }}
            onKeyDown={event => { if (event.key === 'Enter' && dirty && !saving) void save(); }}
          />
          <button
            type="button"
            tabIndex={-1}
            aria-label={showPassword ? '隐藏密码' : '显示密码'}
            style={{
              position: 'absolute', right: 0, top: 0, height: '100%', width: 32,
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              padding: 0, border: 'none', background: 'transparent',
              color: 'var(--aork-text-secondary)', cursor: 'pointer', lineHeight: 1,
            }}
            onClick={() => setShowPassword(value => !value)}
          >
            <EyeGlyph off={showPassword} />
          </button>
        </div>
      </div>

      {/* 扫描结果（cc-switch :263-277：secondary 小号等宽钮，点选回填并清空候选） */}
      {detected.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }} aria-label="扫描到的本机代理">
          {detected.map(proxy => (
            <button
              key={proxy.url}
              type="button"
              title={proxy.source}
              style={{
                height: 24, padding: '2px 10px', borderRadius: 'var(--ap-radius-control)',
                border: 'none', background: 'var(--aork-code)',
                color: 'var(--aork-text)', fontSize: 'var(--aork-fs-caption)', cursor: 'pointer', lineHeight: 'var(--aork-lh-body)',
                fontFamily: 'var(--aork-font-code)',
              }}
              onClick={() => {
                const parts = extractAuth(proxy.url);
                setUrl(parts.baseUrl);
                setUsername(parts.username);
                setPassword(parts.password);
                setDirty(true);
                setDetected([]);
              }}
            >
              {proxy.url}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
