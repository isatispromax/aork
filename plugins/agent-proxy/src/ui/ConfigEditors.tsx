/**
 * 配置编辑器（源：/home/isatis/gh/cc-switch/src/components/providers/forms/ 下
 * CommonConfigEditor / CodexConfigEditor+CodexConfigSections / GeminiConfigEditor+
 * GeminiConfigSections 的合并裁剪）：Claude settings.json（含五个快捷开关 + 「?」帮助）、
 * Codex auth.json + config.toml（smol-toml 行级校验，防抖 500ms；1M 上下文窗口 / 压缩
 * 阈值 / 远程压缩结构化开关）、Gemini .env + settings.json。
 * JsonEditor → JsonCodeEditor（无依赖手写：行号 + JSON 语法高亮，透明文字 textarea 叠
 * 高亮层；3 行高起步随内容增长）+ 校验红字 + 「格式化」按钮；parseJsonError 中文定位
 * 逻辑取自 shared/schemas/providerForm.ts（同源副本）。
 * 各编辑器底部挂「不随切换生效字段面板」（cc-switch InactiveFieldsPanel.tsx:21-56 的
 * aork 口径移植，见下方段落注释）。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { parse as parseToml } from 'smol-toml';
import { toast, FieldLabel, PROXY_UI_TEXT, Switch, ToggleField, joinClasses } from './shared.js';
import {
  extractCodexTopLevelInt,
  isCodexRemoteCompactionEnabled,
  removeCodexTopLevelField,
  setCodexRemoteCompaction,
  setCodexTopLevelInt,
} from '../shared/codex/toml.js';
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
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return parseJsonError(error);
  }
  // 配置必须是 JSON 对象（JsonEditor linter 同款检查；文案取 cc-switch zh.json jsonEditor.mustBeObject）
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return '配置必须是JSON对象，不能是数组或其他类型';
  }
  return null;
}

function validateToml(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    parseToml(trimmed);
    return null;
  } catch (error) {
    // cc-switch 只显示解析器原消息（useCodexTomlValidation），不加前缀
    return error instanceof Error ? error.message : 'TOML 格式错误';
  }
}

// ---------------------------------------------------------------------------
// 通用编辑区（JsonEditor → textarea + 校验 + 「格式化」）
// ---------------------------------------------------------------------------

const PROXY_MANAGED_NOTE = 'PROXY_MANAGED 为占位符：由本地代理在请求时代填、不会出站；真值保存在凭据托管。';

/** 「格式化」小按钮（JsonEditor.tsx:333-356 同款）：pretty-print 回写 + 成功/失败 toast。 */
function JsonFormatButton({ text, onApply }: { text: string; onApply: (next: string) => void }): ReactNode {
  const handleFormat = () => {
    const trimmed = text.trim();
    if (!trimmed) return;
    try {
      onApply(JSON.stringify(JSON.parse(trimmed), null, 2));
      toast.success('格式化成功');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(`格式化失败：${message}`);
    }
  };
  return (
    <button type="button" className={styles.editorFormatButton} onClick={handleFormat}>
      格式化
    </button>
  );
}

export function ConfigTextArea({
  id,
  label,
  required,
  value,
  onChange,
  onBlur,
  rows = 8,
  hint,
  error,
  mono = true,
  placeholder,
  aside,
  topHint,
  controls,
  footer,
}: {
  id: string;
  label: string;
  required?: boolean | undefined;
  value: string;
  onChange: (value: string) => void;
  onBlur?: (() => void) | undefined;
  rows?: number | undefined;
  hint?: ReactNode | undefined;
  error?: string | null | undefined;
  mono?: boolean | undefined;
  placeholder?: string | undefined;
  /** 标签行右侧的动作位（如「启用远程压缩」复选）。 */
  aside?: ReactNode | undefined;
  /** 标签与输入框之间的说明行（如 Codex keyFieldsHint）。 */
  topHint?: ReactNode | undefined;
  /** 标签与输入框之间的结构化控件行（如 1M 上下文 / 压缩阈值）。 */
  controls?: ReactNode | undefined;
  /** 输入框下方的动作行（如「格式化」按钮）。 */
  footer?: ReactNode | undefined;
}): ReactNode {
  return (
    <div className={styles.field}>
      <FieldLabel htmlFor={id} required={required} aside={aside}>
        {label}
      </FieldLabel>
      {topHint && <p className={styles.fieldHint}>{topHint}</p>}
      {controls}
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
      {footer}
      {error && (
        <p role="alert" className={styles.formError}>
          {error}
        </p>
      )}
      {/* 同一编辑器出错时只显示错误，说明行让位（CodexConfigSections 互斥规则） */}
      {!error && hint && <p className={styles.fieldHint}>{hint}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// JSON 代码编辑器（cc JsonEditor.tsx CodeMirror 的无依赖等价：行号 + JSON 语法高亮，
// 3 行高起步随内容增长；高亮层与透明文字 textarea 叠加、滚动同步）
// ---------------------------------------------------------------------------

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** JSON token 高亮为 HTML（字符串 / 键 / 数字 / true|false / null / 其余原样）。 */
function highlightJson(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (text[j] === '\\') {
          j += 2;
          continue;
        }
        if (text[j] === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      const raw = text.slice(i, j);
      let k = j;
      while (k < n && (text[k] === ' ' || text[k] === '\t')) k += 1;
      const isKey = text[k] === ':';
      out += `<span class="${isKey ? styles.jsonTokKey : styles.jsonTokStr}">${escapeHtml(raw)}</span>`;
      i = j;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      let j = i + 1;
      while (j < n && /[-+0-9.eE]/.test(text[j]!)) j += 1;
      out += `<span class="${styles.jsonTokNum}">${escapeHtml(text.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    if (ch >= 'a' && ch <= 'z') {
      let j = i + 1;
      while (j < n && text[j]! >= 'a' && text[j]! <= 'z') j += 1;
      const word = text.slice(i, j);
      const cls = word === 'true' || word === 'false' ? styles.jsonTokBool : word === 'null' ? styles.jsonTokNull : '';
      out += cls ? `<span class="${cls}">${word}</span>` : escapeHtml(word);
      i = j;
      continue;
    }
    out += escapeHtml(ch);
    i += 1;
  }
  return out;
}

export interface JsonCodeEditorProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  /** 非空时输入框红描边（错误文本由调用方显示在编辑器下方）。 */
  error?: string | null | undefined;
  placeholder?: string | undefined;
}

/** 行号 + JSON 高亮编辑器：透明文字 textarea 叠在高亮 pre 上（同字体行高内边距），
 * 滚动同步三处（pre 双向、行号栏纵向）；行数 3 行起步、随内容增长（超长走滚动）。 */
export function JsonCodeEditor({ id, value, onChange, error, placeholder }: JsonCodeEditorProps): ReactNode {
  const lineCount = useMemo(() => value.split('\n').length, [value]);
  const rows = Math.max(3, lineCount);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const highlightRef = useRef<HTMLPreElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);

  const handleScroll = (): void => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    if (highlightRef.current) {
      highlightRef.current.scrollTop = textarea.scrollTop;
      highlightRef.current.scrollLeft = textarea.scrollLeft;
    }
    if (gutterRef.current) gutterRef.current.scrollTop = textarea.scrollTop;
  };

  return (
    <div className={joinClasses(styles.jsonEditor, error && styles.jsonEditorInvalid)}>
      <div ref={gutterRef} className={styles.jsonGutter} aria-hidden="true">
        {Array.from({ length: rows }, (_, index) => (
          <span key={index} className={styles.jsonGutterLine}>
            {index + 1}
          </span>
        ))}
      </div>
      <div className={styles.jsonScroller}>
        <pre ref={highlightRef} aria-hidden="true" className={styles.jsonHighlight}>
          <code dangerouslySetInnerHTML={{ __html: `${highlightJson(value)}\n` }} />
        </pre>
        <textarea
          ref={textareaRef}
          id={id}
          value={value}
          rows={rows}
          placeholder={placeholder}
          onChange={event => onChange(event.target.value)}
          onScroll={handleScroll}
          spellCheck={false}
          wrap="off"
          aria-invalid={Boolean(error) || undefined}
          className={styles.jsonTextarea}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 不随切换生效字段面板（cc-switch InactiveFieldsPanel.tsx:21-56 的 aork 口径移植）
// ---------------------------------------------------------------------------
// aork 的切换只经 launchOverrides 注入白名单变量（shared/launchOverrides.ts
// providerBaseUrl / providerModelEnvironment + 各 Agent 凭据键）；行里保存的其余
// 字段不会随切换生效，此前它们在编辑器里不可见。面板按 aork 口径列出编辑框里的
// 非注入字段：claude/gemini 点 chip 写回对应编辑框并从列表消失（「值已相同的不再
// 列出」用 path+值 记账近似：值再被改成别的值时重新出现），codex 点 chip 复制
// TOML 值并 toast「已复制」（cc CodexConfigSections.tsx:314-326 同款）；无字段时
// 整面板隐藏（InactiveFieldsPanel.tsx:26）。

/** 行里保存着、但不随切换生效的字段（cc ProviderEditorInactiveField 同形）。 */
export interface InactiveField {
  path: string[];
  value: unknown;
}

/** launchOverrides 会注入的 claude env 变量（端点 + 凭据两落点 + 模型档位，见
 * providerBaseUrl / providerModelEnvironment / secretLocations）。 */
const CLAUDE_ACTIVE_ENV_KEYS: ReadonlySet<string> = new Set([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
]);

/** gemini 同表（端点/凭据/主模型 env；settings.json 的 model 是 GEMINI_MODEL 缺席时的注入回退）。 */
const GEMINI_ACTIVE_ENV_KEYS: ReadonlySet<string> = new Set(['GOOGLE_GEMINI_BASE_URL', 'GEMINI_API_KEY', 'GEMINI_MODEL']);

/** claude settings.json 文本 → 不生效字段：顶层非 env 键 + env 里非白名单变量。
 * JSON 解析失败返回空（校验红字已提示，面板不再重复报错）。 */
export function claudeInactiveFields(text: string): InactiveField[] {
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(text || '{}') as Record<string, unknown>;
  } catch {
    return [];
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return [];
  const fields: InactiveField[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (key === 'env') continue;
    fields.push({ path: [key], value });
  }
  const env = config['env'];
  if (env !== null && typeof env === 'object' && !Array.isArray(env)) {
    for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
      if (CLAUDE_ACTIVE_ENV_KEYS.has(key)) continue;
      fields.push({ path: ['env', key], value });
    }
  }
  return fields;
}

/** 把变量写进 `.env` 文本：已有就改第一处、删掉重复的，没有就追加（cc setEnvLine 同款）。 */
function setEnvLine(envText: string, key: string, value: string): string {
  const lines = envText.trim() ? envText.replace(/\n+$/, '').split('\n') : [];
  let written = false;
  const next = lines.flatMap(line => {
    const trimmed = line.trim().replace(/^export\s+/, '');
    const index = trimmed.indexOf('=');
    if (index <= 0 || trimmed.slice(0, index).trim() !== key) return [line];
    if (written) return [];
    written = true;
    return [`${key}=${value}`];
  });
  if (!written) next.push(`${key}=${value}`);
  return next.join('\n');
}

/** gemini：.env 非白名单变量 + settings.json 非 model 顶层键（model.name 是注入回退）。 */
export function geminiInactiveFields(envText: string, configText: string): InactiveField[] {
  const fields: InactiveField[] = [];
  const seen = new Set<string>();
  for (const line of envText.split('\n')) {
    const trimmed = line.trim().replace(/^export\s+/, '');
    const index = trimmed.indexOf('=');
    if (index <= 0) continue;
    const key = trimmed.slice(0, index).trim();
    if (!key || GEMINI_ACTIVE_ENV_KEYS.has(key) || seen.has(key)) continue;
    seen.add(key);
    fields.push({ path: ['env', key], value: trimmed.slice(index + 1).trim() });
  }
  let config: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(configText.trim() || '{}') as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed as Record<string, unknown>;
  } catch {
    config = null;
  }
  if (config) {
    for (const [key, value] of Object.entries(config)) {
      if (key === 'model') continue;
      fields.push({ path: ['config', key], value });
    }
  }
  return fields;
}

/** codex：auth.json 非 OPENAI_API_KEY 键 + config.toml 中 base_url 之外的叶值。
 * TOML 展平两层（顶层键 + 一层表）；孙级子表与非叶值不列（复制出来不可照抄）。
 * JSON/TOML 解析失败返回空（校验红字已提示，面板不再重复报错）。 */
export function codexInactiveFields(authText: string, tomlText: string): InactiveField[] {
  const fields: InactiveField[] = [];
  const isLeaf = (value: unknown): boolean => !(value !== null && typeof value === 'object');
  try {
    const parsed: unknown = JSON.parse(authText || '{}');
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (key === 'OPENAI_API_KEY' || !isLeaf(value)) continue;
        fields.push({ path: ['auth', key], value });
      }
    }
  } catch {
    // auth.json 解析失败：校验红字已提示，面板跳过这部分
  }
  let config: Record<string, unknown>;
  try {
    config = parseToml(tomlText) as Record<string, unknown>;
  } catch {
    return fields;
  }
  for (const [key, value] of Object.entries(config)) {
    if (!isLeaf(value)) {
      for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
        if (childKey === 'base_url' || !isLeaf(childValue)) continue; // base_url 由 providerBaseUrl 抽取注入 OPENAI_BASE_URL
        fields.push({ path: [key, childKey], value: childValue });
      }
      continue;
    }
    fields.push({ path: [key], value });
  }
  return fields;
}

/** 把一个字段按 path 写进 JSON 配置文本；解析不了返回 null（cc setFieldInConfig 同款）。 */
function setFieldInJsonConfig(configText: string, field: InactiveField): string | null {
  try {
    const config = JSON.parse(configText || '{}') as Record<string, unknown>;
    let target: Record<string, unknown> = config;
    for (const segment of field.path.slice(0, -1)) {
      const next = target[segment];
      if (typeof next !== 'object' || next === null || Array.isArray(next)) {
        target[segment] = {};
      }
      target = target[segment] as Record<string, unknown>;
    }
    const leaf = field.path[field.path.length - 1];
    if (leaf === undefined) return null;
    target[leaf] = field.value;
    return JSON.stringify(config, null, 2);
  } catch {
    return null;
  }
}

export interface InactiveFieldsPanelProps {
  fields: InactiveField[];
  hint: string;
  /** claude/gemini：写回上方编辑框；codex：复制 TOML 值（cc InactiveFieldAction 同形）。 */
  action: { kind: 'add'; title: string; onAdd: (field: InactiveField) => void } | { kind: 'copy'; copiedText: string };
}

/** 面板本体：无字段返回 null（整面板隐藏）。chip 文案与交互同 cc InactiveFieldsPanel
 * （add 带「+ path」前缀、copy 只显示名字），样式落 proxy.module.css。 */
export function InactiveFieldsPanel({ fields, hint, action }: InactiveFieldsPanelProps): ReactNode {
  if (fields.length === 0) return null;
  return (
    <div className={styles.inactivePanel}>
      <p className={styles.inactivePanelHint}>{hint}</p>
      <div className={styles.inactiveChipRow}>
        {fields.map(field => {
          const name = field.path.join('.');
          return (
            <button
              key={name}
              type="button"
              className={styles.inactiveChip}
              title={action.kind === 'add' ? action.title : String(field.value)}
              onClick={() => {
                if (action.kind === 'add') {
                  action.onAdd(field);
                  return;
                }
                void navigator.clipboard
                  ?.writeText(String(field.value))
                  .then(() => toast.success(action.copiedText));
              }}
            >
              {action.kind === 'add' ? `+ ${name}` : name}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Claude：settings.json + 快捷开关（CommonConfigEditor 裁剪）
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
  disableAutoModeServer: boolean;
}

type ClaudeQuickToggleKey = keyof ClaudeQuickToggles;

/** 显示顺序即数组顺序（CommonConfigEditor QUICK_TOGGLES 同序）。 */
const CLAUDE_TOGGLE_ORDER: ClaudeQuickToggleKey[] = ['hideAttribution', 'enableToolSearch', 'disableAutoUpgrade', 'disableArtifact', 'disableAutoModeServer'];

/** 开关标签（cc-switch zh.json claudeConfig.*）。 */
const CLAUDE_TOGGLE_LABELS: Record<ClaudeQuickToggleKey, string> = {
  hideAttribution: '隐藏 AI 署名',
  enableToolSearch: '启用 Tool Search',
  disableAutoUpgrade: '禁用自动升级',
  disableArtifact: '禁用 Artifact 工具',
  disableAutoModeServer: '关闭 auto mode 服务端检查',
};

/** 开关帮助（cc-switch zh.json claudeConfig.*Help 逐字）。 */
const CLAUDE_TOGGLE_HELP: Record<ClaudeQuickToggleKey, string> = {
  hideAttribution: 'Claude Code 生成的提交和 PR 不再带 Co-Authored-By 署名和会话链接。全局设置，对所有供应商生效。',
  enableToolSearch: 'MCP 工具多时按需加载工具定义，节省上下文。第三方地址默认关闭，上游支持 tool_reference 才能开。随供应商切换。',
  disableAutoUpgrade: 'Claude Code 保持当前版本，不再自动更新，需要时手动运行 claude update。全局设置。',
  disableArtifact: '不把 Artifact 工具发给模型。部分第三方网关会因它的 schema 对每个请求报 400。随供应商切换。',
  disableAutoModeServer: '网关不支持服务端检查，auto mode 每个会话会先停下提示一次「不符合条件」，回车后改用本机检查。勾选后直接用本机检查，不再提示。官方端点不要勾选。',
};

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
      disableAutoModeServer: env.CLAUDE_CODE_AUTO_MODE_SERVER === '0' || env.CLAUDE_CODE_AUTO_MODE_SERVER === 0,
    };
  } catch {
    return { hideAttribution: false, enableToolSearch: false, disableAutoUpgrade: false, disableArtifact: false, disableAutoModeServer: false };
  }
}

/** 写回值：ENABLE_TOOL_SEARCH 写 "true"、auto mode 服务端写 "0"，其余写 "1"（cc-switch 同款）。 */
const CLAUDE_TOGGLE_ENV: Record<Exclude<ClaudeQuickToggleKey, 'hideAttribution'>, { key: string; value: string }> = {
  enableToolSearch: { key: 'ENABLE_TOOL_SEARCH', value: 'true' },
  disableAutoUpgrade: { key: 'DISABLE_AUTOUPDATER', value: '1' },
  disableArtifact: { key: 'CLAUDE_CODE_DISABLE_ARTIFACT', value: '1' },
  disableAutoModeServer: { key: 'CLAUDE_CODE_AUTO_MODE_SERVER', value: '0' },
};

function applyClaudeToggle(configText: string, key: ClaudeQuickToggleKey, checked: boolean): string | null {
  try {
    const config = JSON.parse(configText || '{}') as Record<string, any>;
    if (key === 'hideAttribution') {
      if (checked) config.attribution = { commit: '', pr: '', sessionUrl: false };
      else delete config.attribution;
    } else {
      const { key: envKey, value } = CLAUDE_TOGGLE_ENV[key];
      if (!config.env) config.env = {};
      if (checked) config.env[envKey] = value;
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

export function ClaudeConfigEditor({ value, onChange }: ClaudeConfigEditorProps): ReactNode {
  const error = useMemo(() => validateJson(value), [value]);
  const toggles = useMemo(() => readClaudeToggles(value), [value]);
  const hasProxyManaged = value.includes('PROXY_MANAGED');

  // ── 不随切换生效字段面板（launchOverrides 白名单之外的行内字段）──
  // 「从列表消失」的记账键是 path+值：点 chip 写回后该键命中即隐藏；之后值被改成
  // 别的值就不再命中、chip 重新出现（cc pendingInactiveFields 值比较的 aork 近似）。
  const [settledFields, setSettledFields] = useState<Record<string, string>>({});
  const inactiveFields = useMemo(() => claudeInactiveFields(value), [value]);
  const pendingInactiveFields = useMemo(
    () => inactiveFields.filter(field => settledFields[field.path.join('.')] !== JSON.stringify(field.value)),
    [inactiveFields, settledFields],
  );
  const handleAddInactiveField = (field: InactiveField) => {
    const next = setFieldInJsonConfig(value, field);
    if (next === null) return; // JSON 解析失败不写回（校验红字已提示），chip 保持列出
    setSettledFields(previous => ({ ...previous, [field.path.join('.')]: JSON.stringify(field.value) }));
    onChange(next);
  };

  const handleToggle = (key: ClaudeQuickToggleKey, checked: boolean) => {
    const next = applyClaudeToggle(value, key, checked);
    if (next !== null) onChange(next);
  };

  return (
    <div className={styles.editorGroup}>
      {/* 标签统一「配置 JSON」（cc CommonConfigEditor:234-248；原来的双层标签
          「配置（settings.json）」/「settings.json 内容」合并为一层） */}
      <FieldLabel>配置 JSON</FieldLabel>
      <p className={styles.fieldHint}>地址、Key、模型、上下文窗口和兼容开关随供应商切换；其余字段是 Claude Code 全局设置，保存后对所有供应商生效。</p>
      <div className={styles.toggleWrapRow}>
        {CLAUDE_TOGGLE_ORDER.map(key => (
          <ToggleField
            key={key}
            id={`claude-toggle-${key}`}
            label={CLAUDE_TOGGLE_LABELS[key]}
            checked={toggles[key]}
            onChange={checked => handleToggle(key, checked)}
            hint={CLAUDE_TOGGLE_HELP[key]}
          />
        ))}
      </div>
      <JsonCodeEditor id="claude-settings-json" value={value} onChange={onChange} error={error} placeholder={CLAUDE_PLACEHOLDER} />
      {error && (
        <p role="alert" className={styles.formError}>
          {error}
        </p>
      )}
      <JsonFormatButton text={value} onApply={onChange} />
      {hasProxyManaged && <p className={styles.fieldHint}>{PROXY_MANAGED_NOTE}</p>}
      <InactiveFieldsPanel
        fields={pendingInactiveFields}
        hint="这些字段保存在行里，但切换只注入地址、密钥和模型；它们不会注入启动环境。点一下写回上方编辑框并从列表移开（字段仍留在行里）。"
        action={{ kind: 'add', title: '写回上方编辑框', onAdd: handleAddInactiveField }}
      />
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
  /** 「启用远程压缩」复选（cc-switch showRemoteCompaction，默认 true）。 */
  showRemoteCompaction?: boolean;
}

const CODEX_AUTH_PLACEHOLDER = `{
  "OPENAI_API_KEY": "sk-your-api-key-here"
}`;

const CODEX_TOML_PLACEHOLDER = `model_provider = "custom"
model = "gpt-5.6-sol"

[model_providers.custom]
name = "custom"
wire_api = "responses"`;

const CODEX_TOML_KEY_FIELDS_HINT = '地址、Key、模型、推理档位、上下文窗口和兼容开关随供应商切换；其余是 Codex 全局设置，保存后对所有供应商生效。';
const REMOTE_COMPACTION_HINT = '开启后会将当前 model_providers 条目的 name 写为 OpenAI，使 Codex 尝试使用远程压缩。';

/** config.toml 校验是编辑热路径：防抖 500ms（useCodexTomlValidation 同款）。 */
const TOML_VALIDATE_DEBOUNCE_MS = 500;

export function CodexConfigEditor({ authValue, configValue, onAuthChange, onConfigChange, authError, configError, showProxyTakeoverNotice, showRemoteCompaction = true }: CodexConfigEditorProps): ReactNode {
  const [tomlError, setTomlError] = useState<string | null>(configError ?? null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const compactTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => clearTimeout(timer.current), []);
  useEffect(() => clearTimeout(compactTimer.current), []);

  const authJsonError = useMemo(() => authError ?? validateJson(authValue), [authError, authValue]);

  /** 结构化开关的行级写入是合法 TOML：立即回写并刷新校验，不等防抖。 */
  const applyConfigText = (next: string) => {
    onConfigChange(next);
    clearTimeout(timer.current);
    setTomlError(validateToml(next));
  };

  const handleConfigChange = (value: string) => {
    onConfigChange(value);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setTomlError(validateToml(value)), TOML_VALIDATE_DEBOUNCE_MS);
  };

  // ── 1M 上下文窗口 + 压缩阈值（CodexConfigSections.tsx:177-237,279-302 同款）──
  const contextWindow = useMemo(() => extractCodexTopLevelInt(configValue, 'model_context_window'), [configValue]);
  const compactLimitValue = useMemo(() => extractCodexTopLevelInt(configValue, 'model_auto_compact_token_limit'), [configValue]);
  const contextWindow1M = contextWindow === 1000000;
  const compactLimit = compactLimitValue ?? 900000;

  const handleContextWindowToggle = (checked: boolean) => {
    let toml = configValue || '';
    if (checked) {
      toml = setCodexTopLevelInt(toml, 'model_context_window', 1000000);
      // 未设压缩阈值时联动补 900000
      if (extractCodexTopLevelInt(toml, 'model_auto_compact_token_limit') === undefined) {
        toml = setCodexTopLevelInt(toml, 'model_auto_compact_token_limit', 900000);
      }
    } else {
      toml = removeCodexTopLevelField(toml, 'model_context_window');
      toml = removeCodexTopLevelField(toml, 'model_auto_compact_token_limit');
    }
    applyConfigText(toml);
  };

  const handleCompactLimitChange = (inputValue: string) => {
    clearTimeout(compactTimer.current);
    compactTimer.current = setTimeout(() => {
      const num = parseInt(inputValue, 10);
      if (!Number.isNaN(num) && num > 0) {
        applyConfigText(setCodexTopLevelInt(configValue || '', 'model_auto_compact_token_limit', num));
      }
    }, TOML_VALIDATE_DEBOUNCE_MS);
  };

  // ── 远程压缩（isCodexRemoteCompactionEnabled / setCodexRemoteCompaction 已在 toml.ts）──
  const remoteCompactionEnabled = useMemo(() => isCodexRemoteCompactionEnabled(configValue), [configValue]);
  const handleRemoteCompactionToggle = (checked: boolean) => {
    applyConfigText(setCodexRemoteCompaction(configValue || '', checked));
  };

  // ── 不随切换生效字段面板：只注入 OPENAI_API_KEY 与 base_url（launchOverrides），
  // 其余叶值点 chip 复制 TOML 值（cc CodexConfigSections.tsx:314-326 同款，无消失语义）──
  const inactiveFields = useMemo(() => codexInactiveFields(authValue, configValue), [authValue, configValue]);

  return (
    <div className={styles.editorGroup}>
      {/* 路由接管提示（cc CodexConfigEditor:48-54：仅在接管时显示，讲存储语义） */}
      {showProxyTakeoverNotice && (
        <div className={joinClasses(styles.notice, styles.notice_warning)}>
          <div>
            <p className={styles.fieldHint}>{PROXY_UI_TEXT.codexConfig.proxyTakeoverStorageNotice}</p>
          </div>
        </div>
      )}
      <ConfigTextArea
        id="codex-auth-json"
        label="auth.json (JSON)"
        required
        value={authValue}
        onChange={onAuthChange}
        rows={4}
        error={authJsonError}
        placeholder={CODEX_AUTH_PLACEHOLDER}
        footer={<JsonFormatButton text={authValue} onApply={onAuthChange} />}
        hint={showProxyTakeoverNotice ? '路由模式下显示的是存储的 auth 配置，不是实时的 auth.json' : 'Codex auth.json 配置内容'}
      />
      <ConfigTextArea
        id="codex-config-toml"
        label="config.toml (TOML)"
        value={configValue}
        onChange={handleConfigChange}
        rows={12}
        error={tomlError}
        placeholder={CODEX_TOML_PLACEHOLDER}
        aside={
          showRemoteCompaction ? (
            <label className={styles.toggleRow} title={REMOTE_COMPACTION_HINT}>
              <Switch checked={remoteCompactionEnabled} onCheckedChange={handleRemoteCompactionToggle} ariaLabel="启用远程压缩" />
              启用远程压缩
            </label>
          ) : undefined
        }
        topHint={CODEX_TOML_KEY_FIELDS_HINT}
        controls={
          <div className={styles.toggleWrapRow}>
            <label className={styles.toggleRow}>
              <Switch checked={contextWindow1M} onCheckedChange={handleContextWindowToggle} ariaLabel="1M 上下文窗口" />
              <span>1M 上下文窗口</span>
            </label>
            <label className={styles.toggleRow}>
              <span>压缩阈值:</span>
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                key={compactLimit}
                defaultValue={compactLimit}
                disabled={!contextWindow1M}
                onChange={event => handleCompactLimitChange(event.target.value)}
                className={styles.compactLimitInput}
              />
            </label>
          </div>
        }
        hint={showProxyTakeoverNotice ? '路由模式下显示的是存储的 config 配置，不是实时的 config.toml' : 'Codex config.toml 配置内容'}
      />
      <InactiveFieldsPanel
        fields={inactiveFields}
        hint="这些是存进行里的设置，切换时不会注入启动环境。点一下复制 TOML 值，需要时粘贴到你的 config.toml。"
        action={{ kind: 'copy', copiedText: '已复制' }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Gemini：.env + settings.json（GeminiConfigSections 合并裁剪）
// ---------------------------------------------------------------------------

export interface GeminiConfigEditorProps {
  envValue: string;
  configValue: string;
  onEnvChange: (value: string) => void;
  onConfigChange: (value: string) => void;
  envError?: string | null;
  configError?: string | null;
}

const GEMINI_ENV_PLACEHOLDER = `GOOGLE_GEMINI_BASE_URL=https://your-api-endpoint.com/
GEMINI_API_KEY=sk-your-api-key-here
GEMINI_MODEL=gemini-3.6-flash`;

/** .env 说明行（cc GeminiConfigSections envFileHint）。 */
const GEMINI_ENV_HINT = '使用 .env 格式配置 Gemini 环境变量';

const GEMINI_CONFIG_PLACEHOLDER = `{
  "timeout": 30000,
  "maxRetries": 3
}`;

export function GeminiConfigEditor({ envValue, configValue, onEnvChange, onConfigChange, envError, configError }: GeminiConfigEditorProps): ReactNode {
  const envJsonError = envError ?? null;
  const jsonError = useMemo(() => configError ?? validateJson(configValue), [configError, configValue]);

  // ── 不随切换生效字段面板（cc GeminiConfigEditor.tsx:72-98 同款分派：env 写回 .env 框、
  // config 写回 settings.json 框；消失记账与 claude 面板同法）──
  const [settledFields, setSettledFields] = useState<Record<string, string>>({});
  const inactiveFields = useMemo(() => geminiInactiveFields(envValue, configValue), [envValue, configValue]);
  const pendingInactiveFields = useMemo(
    () => inactiveFields.filter(field => settledFields[field.path.join('.')] !== JSON.stringify(field.value)),
    [inactiveFields, settledFields],
  );
  const handleAddInactiveField = (field: InactiveField) => {
    const [scope, key] = field.path;
    if (scope === 'env' && key !== undefined) {
      setSettledFields(previous => ({ ...previous, [field.path.join('.')]: JSON.stringify(field.value) }));
      onEnvChange(setEnvLine(envValue, key, String(field.value)));
      return;
    }
    if (scope === 'config' && key !== undefined) {
      let config: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = JSON.parse(configValue.trim() || '{}');
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed as Record<string, unknown>;
      } catch {
        config = null;
      }
      if (!config) return; // settings.json 解析失败不写回（校验红字已提示）
      setSettledFields(previous => ({ ...previous, [field.path.join('.')]: JSON.stringify(field.value) }));
      onConfigChange(JSON.stringify({ ...config, [key]: field.value }, null, 2));
    }
  };

  return (
    <div className={joinClasses(styles.editorGroup, styles.editorGroupLoose)}>
      <p className={styles.fieldHint}>地址、Key、模型名和认证方式随供应商切换；其余环境变量和 settings.json 是 Gemini CLI 全局设置，保存后对所有供应商生效。</p>
      {/* .env 编辑器（cc GeminiEnvSection：标签「环境变量 (.env)」、行号代码编辑器、
          三行 KEY=VALUE 占位、不做校验、下方提示 envFileHint） */}
      <div className={styles.field}>
        <FieldLabel htmlFor="gemini-env">环境变量 (.env)</FieldLabel>
        <JsonCodeEditor id="gemini-env" value={envValue} onChange={onEnvChange} placeholder={GEMINI_ENV_PLACEHOLDER} />
        {envJsonError && (
          <p role="alert" className={styles.formError}>
            {envJsonError}
          </p>
        )}
        {!envJsonError && <p className={styles.fieldHint}>{envValue.includes('PROXY_MANAGED') ? PROXY_MANAGED_NOTE : GEMINI_ENV_HINT}</p>}
      </div>
      <ConfigTextArea
        id="gemini-config-json"
        label="配置文件 (settings.json)"
        value={configValue}
        onChange={onConfigChange}
        rows={8}
        error={jsonError}
        placeholder={GEMINI_CONFIG_PLACEHOLDER}
        footer={<JsonFormatButton text={configValue} onApply={onConfigChange} />}
        hint={configValue.includes('PROXY_MANAGED') ? PROXY_MANAGED_NOTE : 'Gemini CLI 的 settings.json（MCP 服务器在 MCP 面板里管理）'}
      />
      <InactiveFieldsPanel
        fields={pendingInactiveFields}
        hint="这些字段保存在行里，但切换只注入地址、密钥和模型；它们不会注入启动环境。点一下写回上方对应编辑框并从列表移开（字段仍留在行里）。"
        action={{ kind: 'add', title: '写回上方对应编辑框', onAdd: handleAddInactiveField }}
      />
    </div>
  );
}
