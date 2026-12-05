/**
 * 配置编辑器（源：/home/isatis/gh/cc-switch/src/components/providers/forms/ 下
 * CommonConfigEditor / CodexConfigEditor+CodexConfigSections / GeminiConfigEditor+
 * GeminiConfigSections 的合并裁剪）：Claude settings.json（含快捷开关）、Codex
 * auth.json + config.toml（smol-toml 行级校验，防抖）、Gemini .env + config.json。
 * JsonEditor → 原生 textarea + 校验红字；parseJsonError 中文定位逻辑取自
 * shared/schemas/providerForm.ts（同源副本）。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { parse as parseToml } from 'smol-toml';
import { FieldLabel, TextAreaField, ToggleField, joinClasses } from './shared.js';
import styles from './proxy.module.css';

// ---------------------------------------------------------------------------
// JSON 错误中文定位（shared/schemas/providerForm.ts 同源副本，编辑器即时提示用）
// ---------------------------------------------------------------------------

function parseJsonError(error: unknown): string {
  if (!(error instanceof SyntaxError)) return '配置 JSON 格式错误';
  const message = error.message;
  // 提取位置信息：Chrome/V8: "Unexpected token ... in JSON at position 123"
  const positionMatch = message.match(/at position (\d+)/i);
  if (positionMatch) {
    const position = parseInt(positionMatch[1]!, 10);
    return `JSON 格式错误：${message.split(' in JSON')[0] ?? message}（位置：${position}）`;
  }
  // Firefox: "JSON.parse: unexpected character at line 1 column 23"
  const lineColumnMatch = message.match(/line (\d+) column (\d+)/i);
  if (lineColumnMatch) {
    return `JSON 格式错误：第 ${lineColumnMatch[1]} 行，第 ${lineColumnMatch[2]} 列`;
  }
  const cleanMessage = message.replace(/^JSON\.parse:\s*/i, '').replace(/^Unexpected\s+/i, '意外的 ').replace(/token/gi, '符号').replace(/Expected/gi, '预期');
  return `JSON 格式错误：${cleanMessage}`;
}

function validateJson(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    JSON.parse(trimmed);
    return null;
  } catch (error) {
    return parseJsonError(error);
  }
}

function validateToml(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    parseToml(trimmed);
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `TOML 格式错误：${message}`;
  }
}

// ---------------------------------------------------------------------------
// 通用编辑区（JsonEditor → textarea + 校验）
// ---------------------------------------------------------------------------

export function ConfigTextArea({
  id,
  label,
  value,
  onChange,
  onBlur,
  rows = 8,
  hint,
  error,
  mono = true,
  placeholder,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: (() => void) | undefined;
  rows?: number | undefined;
  hint?: ReactNode | undefined;
  error?: string | null | undefined;
  mono?: boolean | undefined;
  placeholder?: string | undefined;
}): ReactNode {
  return (
    <div className={styles.field}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {hint && <p className={styles.fieldHint}>{hint}</p>}
      <textarea
        id={id}
        value={value}
        rows={rows}
        placeholder={placeholder}
        onChange={event => onChange(event.target.value)}
        onBlur={onBlur}
        spellCheck={false}
        aria-invalid={Boolean(error) || undefined}
        className={joinClasses(styles.textInput, styles.textArea, mono && styles.textAreaMono)}
      />
      {error && (
        <p role="alert" className={styles.formError}>
          {error}
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Claude：settings.json + 快捷开关（CommonConfigEditor 裁剪：InactiveFieldsPanel 裁掉，
// aork 的行不存「不随切换生效」的全局字段投影）
// ---------------------------------------------------------------------------

const CLAUDE_PLACEHOLDER = `{
  "env": {
    "ANTHROPIC_BASE_URL": "https://your-api-endpoint.com",
    "ANTHROPIC_AUTH_TOKEN": "your-api-key-here"
  }
}`;

export interface ClaudeConfigEditorProps {
  value: string;
  onChange: (value: string) => void;
}

/** 快捷开关（quick toggle 状态 → settings.json 的字段写法，CommonConfigEditor 同源）。 */
interface ClaudeQuickToggles {
  hideAttribution: boolean;
  enableToolSearch: boolean;
  disableAutoUpgrade: boolean;
  disableArtifact: boolean;
}

function readClaudeToggles(configText: string): ClaudeQuickToggles {
  try {
    const config = JSON.parse(configText || '{}') as Record<string, unknown>;
    const env = (config.env ?? {}) as Record<string, unknown>;
    const attribution = config.attribution as Record<string, unknown> | undefined;
    return {
      hideAttribution: attribution?.commit === '' && attribution?.pr === '' && attribution?.sessionUrl === false,
      enableToolSearch: env.ENABLE_TOOL_SEARCH === 'true' || env.ENABLE_TOOL_SEARCH === '1',
      disableAutoUpgrade: env.DISABLE_AUTOUPDATER === '1' || env.DISABLE_AUTOUPDATER === 1,
      disableArtifact: env.CLAUDE_CODE_DISABLE_ARTIFACT === '1' || env.CLAUDE_CODE_DISABLE_ARTIFACT === 1,
    };
  } catch {
    return { hideAttribution: false, enableToolSearch: false, disableAutoUpgrade: false, disableArtifact: false };
  }
}

function applyClaudeToggle(configText: string, key: keyof ClaudeQuickToggles, checked: boolean): string | null {
  try {
    const config = JSON.parse(configText || '{}') as Record<string, any>;
    if (key === 'hideAttribution') {
      if (checked) config.attribution = { commit: '', pr: '', sessionUrl: false };
      else delete config.attribution;
    } else {
      if (!config.env) config.env = {};
      const envKey = key === 'enableToolSearch' ? 'ENABLE_TOOL_SEARCH' : key === 'disableAutoUpgrade' ? 'DISABLE_AUTOUPDATER' : 'CLAUDE_CODE_DISABLE_ARTIFACT';
      if (checked) config.env[envKey] = '1';
      else {
        delete config.env[envKey];
        if (Object.keys(config.env).length === 0) delete config.env;
      }
    }
    return JSON.stringify(config, null, 2);
  } catch {
    // JSON 解析不动（校验红字已提示）
    return null;
  }
}

const CLAUDE_TOGGLE_HELP: Record<keyof ClaudeQuickToggles, string> = {
  hideAttribution: '去掉 commits / PR / 会话链接里的 “Generated with Claude Code” 署名。',
  enableToolSearch: '开启工具搜索（ENABLE_TOOL_SEARCH），工具数量多时按需检索工具定义。',
  disableAutoUpgrade: '写入 DISABLE_AUTOUPDATER=1，禁止 Claude Code 自动升级。',
  disableArtifact: '写入 CLAUDE_CODE_DISABLE_ARTIFACT=1；严格校验工具 Schema 的网关（如 DeepSeek）需要它避免 400。',
};

export function ClaudeConfigEditor({ value, onChange }: ClaudeConfigEditorProps): ReactNode {
  const error = useMemo(() => validateJson(value), [value]);
  const toggles = useMemo(() => readClaudeToggles(value), [value]);

  const handleToggle = (key: keyof ClaudeQuickToggles, checked: boolean) => {
    const next = applyClaudeToggle(value, key, checked);
    if (next !== null) onChange(next);
  };

  return (
    <div className={styles.editorGroup}>
      <FieldLabel>配置（settings.json）</FieldLabel>
      <p className={styles.fieldHint}>地址、Key、模型、上下文窗口和兼容开关随供应商切换；其余字段是 Claude Code 全局设置，保存后对所有供应商生效。</p>
      <div className={styles.toggleWrapRow}>
        {(Object.keys(CLAUDE_TOGGLE_HELP) as Array<keyof ClaudeQuickToggles>).map(key => (
          <ToggleField
            key={key}
            id={`claude-toggle-${key}`}
            label={key === 'hideAttribution' ? '隐藏署名' : key === 'enableToolSearch' ? '工具搜索' : key === 'disableAutoUpgrade' ? '禁用自动升级' : '禁用 Artifact'}
            checked={toggles[key]}
            onChange={checked => handleToggle(key, checked)}
            hint={CLAUDE_TOGGLE_HELP[key]}
          />
        ))}
      </div>
      <ConfigTextArea id="claude-settings-json" label="settings.json 内容" value={value} onChange={onChange} rows={10} error={error} placeholder={CLAUDE_PLACEHOLDER} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Codex：auth.json + config.toml（CodexConfigSections 合并裁剪）
// ---------------------------------------------------------------------------

export interface CodexConfigEditorProps {
  authValue: string;
  configValue: string;
  onAuthChange: (value: string) => void;
  onConfigChange: (value: string) => void;
  authError?: string | null;
  configError?: string | null;
  /** 路由接管提示（本地代管 Key 时不落明文）。 */
  showProxyTakeoverNotice?: boolean;
}

/** config.toml 校验是编辑热路径：防抖 300ms（useCodexTomlValidation 语义）。 */
export function CodexConfigEditor({ authValue, configValue, onAuthChange, onConfigChange, authError, configError, showProxyTakeoverNotice }: CodexConfigEditorProps): ReactNode {
  const [tomlError, setTomlError] = useState<string | null>(configError ?? null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => clearTimeout(timer.current), []);

  const authJsonError = useMemo(() => authError ?? validateJson(authValue), [authError, authValue]);

  const handleConfigChange = (value: string) => {
    onConfigChange(value);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setTomlError(validateToml(value)), 300);
  };

  return (
    <div className={styles.editorGroup}>
      {showProxyTakeoverNotice && (
        <div className={joinClasses(styles.notice, styles.notice_warning)}>
          <div>
            <p className={styles.noticeTitle}>路由接管下 Key 由本地代理代管</p>
            <p className={styles.fieldHint}>auth.json 里的明文 Key 仅在直连时写回；开启路由后请求经本地代理，由代理按行内凭据引用代填，占位符「PROXY_MANAGED」不会出站。</p>
          </div>
        </div>
      )}
      <ConfigTextArea id="codex-auth-json" label="auth.json" value={authValue} onChange={onAuthChange} rows={4} error={authJsonError} placeholder={`{\n  "OPENAI_API_KEY": ""\n}`} />
      <ConfigTextArea id="codex-config-toml" label="config.toml" value={configValue} onChange={handleConfigChange} rows={12} error={tomlError} placeholder={`model_provider = "custom"\nmodel = "gpt-5.6-sol"\n\n[model_providers.custom]\nname = "custom"\nwire_api = "responses"`} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Gemini：.env + config.json（GeminiConfigSections 合并裁剪）
// ---------------------------------------------------------------------------

export interface GeminiConfigEditorProps {
  envValue: string;
  configValue: string;
  onEnvChange: (value: string) => void;
  onConfigChange: (value: string) => void;
  envError?: string | null;
  configError?: string | null;
}

export function GeminiConfigEditor({ envValue, configValue, onEnvChange, onConfigChange, envError, configError }: GeminiConfigEditorProps): ReactNode {
  const envJsonError = envError ?? null;
  const jsonError = useMemo(() => configError ?? validateJson(configValue), [configError, configValue]);

  return (
    <div className={styles.editorGroup}>
      <p className={styles.fieldHint}>地址、Key、模型名和认证方式随供应商切换；其余环境变量和 config.json 是 Gemini CLI 全局设置，保存后对所有供应商生效。</p>
      <TextAreaField id="gemini-env" label="环境变量（.env）" value={envValue} onChange={onEnvChange} rows={6} hint={envJsonError ? undefined : '每行一个 KEY=VALUE；GEMINI_API_KEY、GOOGLE_GEMINI_BASE_URL、GEMINI_MODEL 会随表单字段同步。'} />
      {envJsonError && (
        <p role="alert" className={styles.formError}>
          {envJsonError}
        </p>
      )}
      <ConfigTextArea id="gemini-config-json" label="config.json" value={configValue} onChange={onConfigChange} rows={8} error={jsonError} placeholder="{}" />
    </div>
  );
}
