/**
 * 深链接导入确认框（cc-switch src/components/DeepLinkImportDialog.tsx 的 provider 分支移植裁剪，
 * 参考 src/utils/deepLinkConfigPreview.ts 与 src-tauri/src/deeplink/*）。
 *
 * 通道（既定决策：URL fragment，不经 client.tsx、无服务端契约）：桌面外壳把
 * `aork://provider/<导入参数>` 解析成工作台 URL 的 `provider=<payload>` 片段并落到
 * `#…&settings=agent-proxy:agent-proxy`；本组件挂在 AgentProxySettings 页内，自己监听
 * hashchange 读片段、解析导入参数、显示确认框，导入/取消后把 provider 键从片段里摘掉。
 *
 * 与 cc-switch 的对应关系：
 * - 确认框字段网格（应用/名称/官网/端点/密钥/模型/接口格式/备注）＝ DeepLinkImportDialog
 *   Legacy Provider View（:459-638）；
 * - 「配置详情」卡＝ deepLinkConfigPreview.ts 分型解析 + sanitizeTomlForPreview 敏感键脱敏
 *   （:39-148），来源徽章与 codexConfigScopeHint ＝ 确认框 :640-765；
 * - 端点/env 行风险分类＝ deeplinkRisk.ts classifyEndpoint / classifyEnvKey + maskValue；
 * - 「导入后立即切换」开关＝ initialActivation（切换式默认关，:75-84）+ providerEnabledWarning；
 * - 图标下载预览＝ loadLinkIcon（icon_fetch.rs 形状门槛 + 96×96 PNG 重编码），失败回退内置
 *   图标/首字母；data URI 随导入提交（aork provider.icon 上限 200 字符，超长自动回退，见 notes）；
 * - 底部无条件警告＝ deeplink.warning（:993-996）。
 *
 * aork 裁剪：只支持 provider 资源与 claude/codex/gemini 三个 Agent；无用量脚本、无累加式
 * 应用（开关语义＝导入后设为直连供应商）、无远程 configUrl（与 cc 解析层同样当场拒绝）；
 * Codex 链接 TOML 只取地址/模型/Key 进固定模板（cc 的 codex_link 白名单重组无对应实现）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { CommandReceipt } from '@aork/sdk/durable';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { AGENT_LABELS, AGENT_PROXY, PROXY_AUTH_PLACEHOLDER } from '../contracts.js';
import type { AgentId } from '../contracts.js';
import type { Provider, ProviderMeta } from '../shared/types.js';
import { extractCodexBaseUrl, extractCodexExperimentalBearerToken, extractCodexModelName } from '../shared/codex/toml.js';
import { BrandIcon, hasBrandIcon } from './brandIcons.js';
import { Switch, toast } from './shared.js';
import { classifyEndpoint, classifyEnvKey, isSensitiveConfigKey, maskSensitiveValue, maskValue, riskHint } from './deeplinkRisk.js';
import { extractErrorMessage } from './useProviderActions.js';
import styles from './proxy.module.css';

// ---------------------------------------------------------------------------
// 文案（cc-switch zh.json deeplink.* 的中文常量版）
// ---------------------------------------------------------------------------

const DEEPLINK_TEXT = {
  title: '确认导入供应商配置',
  description: '以下配置将添加到对应 Agent 的供应商列表',
  parseError: '深链接解析失败',
  unsupportedResource: '只支持导入供应商类型的深链接',
  unsupportedApp: (app: string) => `不支持的 Agent 类型「${app}」：aork 目前只支持 Claude Code、Codex、Gemini CLI。`,
  app: '应用类型',
  providerName: '供应商名称',
  homepage: '官网地址',
  endpoint: 'API 端点',
  apiKey: 'API 密钥',
  model: '模型',
  haikuModel: 'Haiku 模型',
  sonnetModel: 'Sonnet 模型',
  opusModel: 'Opus 模型',
  multiModel: '多模态模型',
  notes: '备注',
  apiFormat: '接口格式',
  primaryEndpoint: '主',
  import: '导入',
  importing: '导入中…',
  importSuccess: '导入成功',
  importSuccessDescription: (name: string) => `供应商「${name}」已成功导入`,
  importError: '导入失败',
  configSource: '配置来源',
  configEmbedded: '内嵌配置',
  configDetails: '配置详情',
  codexAuthLabel: 'Auth',
  codexTomlLabel: 'TOML Config',
  codexConfigScopeHint: '只导入其中属于这个供应商的设置（地址、鉴权、模型、推理强度等）；[features]、MCP、权限这类全局设置不会导入。',
  switchAfterImport: '导入后立即切换到这个供应商',
  providerEnabledWarning: '导入后将立即切换到此供应商，客户端请求会改发到上面的地址',
  warning: '请确认以上信息准确无误后再导入。导入后可在供应商列表中编辑或删除。',
  missingApiKey: 'API 密钥缺失：链接与内嵌配置里都没有可用的 Key，请向分享方确认后再导入。',
  missingEndpoint: 'API 端点缺失：链接与内嵌配置里都没有可用的请求地址。',
  configMergeError: '合并配置文件失败',
} as const;

const API_FORMAT_LABELS: Record<string, string> = {
  anthropic: 'Anthropic Messages',
  openai_chat: 'OpenAI Chat Completions',
  openai_responses: 'OpenAI Responses',
  gemini_native: 'Gemini',
};

/** apiFormat → 各 Agent 是否支持（cc check_api_format 的 claude/codex/gemini 子集）。 */
const API_FORMAT_SUPPORT: Record<AgentId, readonly string[]> = {
  claude: ['anthropic', 'openai_chat', 'openai_responses', 'gemini_native'],
  codex: ['openai_responses', 'openai_chat', 'anthropic'],
  gemini: ['gemini_native'],
};

/** 内置图标名的形状（is_builtin_icon_name）：小写字母数字与 -_.，≤64 字符。只看形状。 */
function isBuiltinIconName(name: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(name);
}

/** iconUrl 形状门槛（icon_fetch::parse_icon_url 的解析部分）：https、域名主机、默认端口、无凭据。 */
function parseIconUrl(raw: string): string | undefined {
  const text = raw.trim();
  if (!text || text.length > 2048) return undefined;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return undefined;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host.includes('.') || host === 'localhost' || host.endsWith('.localhost')) return undefined;
  return url.toString();
}

// ---------------------------------------------------------------------------
// 链接片段读取与解析（parse_provider_deeplink + parse_and_merge_config 的客户端子集）
// ---------------------------------------------------------------------------

/** 链接参数里认得的字段（cc DeepLinkImportRequest 的 provider 子集）。 */
export interface DeepLinkImportRequest {
  app: AgentId;
  name: string;
  enabled?: boolean | undefined;
  homepage?: string | undefined;
  endpoint?: string | undefined;
  apiKey?: string | undefined;
  icon?: string | undefined;
  iconUrl?: string | undefined;
  model?: string | undefined;
  notes?: string | undefined;
  haikuModel?: string | undefined;
  sonnetModel?: string | undefined;
  opusModel?: string | undefined;
  apiFormat?: string | undefined;
  config?: string | undefined;
  configFormat?: string | undefined;
}

/** 内嵌 config 的解码产物：object（JSON / TOML 解析值）与 text（TOML 原文）。 */
interface DecodedLinkConfig {
  object: Record<string, unknown>;
  text: string | undefined;
}

/** 一次待确认的导入：合并后的请求 + 解码出的内嵌配置（预览与记录组装共用）。 */
export interface PendingProviderDeepLink {
  request: DeepLinkImportRequest;
  config: DecodedLinkConfig | undefined;
}

export type ProviderDeepLinkRead =
  | { kind: 'none' }
  | { kind: 'error'; message: string }
  | { kind: 'pending'; pending: PendingProviderDeepLink };

/** 校验 http(s) URL（validate_url）；返回中文错误或 null。 */
function validateHttpUrl(value: string, field: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `${field} 不是合法的 URL：${value}`;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return `${field} 只支持 http/https，收到「${url.protocol.replace(':', '')}」`;
  return null;
}

/** Base64 参数解码（decode_base64_param：还原被空格替换的 +、补齐 padding、UTF-8）。 */
function decodeBase64Param(field: string, raw: string): string {
  const trimmed = raw.trim();
  const candidates: string[] = [];
  if (trimmed.includes(' ')) candidates.push(trimmed.replace(/ /g, '+'));
  candidates.push(trimmed);
  for (const candidate of [...candidates]) {
    const remainder = candidate.length % 4;
    if (remainder !== 0) candidates.push(`${candidate}${'='.repeat(4 - remainder)}`);
  }
  for (const candidate of candidates) {
    try {
      const binary = atob(candidate);
      const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
      const text = new TextDecoder().decode(bytes);
      if (text) return text;
    } catch {
      // 换下一个候选（补 padding / 还原 +）
    }
  }
  throw new Error(`配置参数（${field}）不是合法的 Base64 文本`);
}

function decodeLinkConfig(request: Pick<DeepLinkImportRequest, 'config' | 'configFormat'>): DecodedLinkConfig | undefined {
  if (!request.config) return undefined;
  const text = decodeBase64Param('config', request.config);
  const format = request.configFormat?.trim().toLowerCase() || 'json';
  if (format === 'toml') {
    const object = parseToml(text) as Record<string, unknown>;
    return { object, text };
  }
  if (format !== 'json') throw new Error(`不支持的配置格式：${format}（只支持 json / toml）`);
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('内嵌配置必须是 JSON 对象');
  }
  return { object: parsed as Record<string, unknown>, text: undefined };
}

/** 从端点推断官网（infer_homepage_from_endpoint：去掉 api. / api- 前缀）。 */
function inferHomepageFromEndpoint(endpoint: string): string | undefined {
  let host: string;
  try {
    host = new URL(endpoint).hostname;
  } catch {
    return undefined;
  }
  if (!host) return undefined;
  const clean = host.startsWith('api.') ? host.slice(4) : host.startsWith('api-') ? host.slice(4) : host;
  return `https://${clean}`;
}

/**
 * 读取并合并 URL 片段里的 provider 深链接；无链接返回 none，解析/合并失败给出中文原因。
 * 优先级与 cc parse_and_merge_config 一致：URL 参数 > 内嵌配置。
 */
export function readProviderDeepLinkFromLocation(): ProviderDeepLinkRead {
  const values = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const payload = values.get('provider');
  if (payload === null || payload === '') return { kind: 'none' };

  let request: DeepLinkImportRequest;
  let config: DecodedLinkConfig | undefined;
  try {
    const params = new URLSearchParams(payload);
    const resource = params.get('resource') ?? 'provider';
    if (resource !== 'provider') return { kind: 'error', message: DEEPLINK_TEXT.unsupportedResource };
    const app = params.get('app');
    if (!app || !isAorkAgent(app)) return { kind: 'error', message: DEEPLINK_TEXT.unsupportedApp(app ?? '（空）') };
    const name = params.get('name');
    if (!name) return { kind: 'error', message: '链接缺少供应商名称（name 参数）。' };

    const homepage = optionalParam(params, 'homepage');
    if (homepage) {
      const failure = validateHttpUrl(homepage, '官网地址（homepage）');
      if (failure) return { kind: 'error', message: failure };
    }
    const endpoint = optionalParam(params, 'endpoint');
    if (endpoint) {
      for (const [index, part] of endpoint.split(',').entries()) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const failure = validateHttpUrl(trimmed, `API 端点（endpoint[${index}]）`);
        if (failure) return { kind: 'error', message: failure };
      }
    }
    const apiFormat = optionalParam(params, 'apiFormat');
    if (apiFormat && !API_FORMAT_SUPPORT[app].includes(apiFormat.trim())) {
      return { kind: 'error', message: `apiFormat「${apiFormat}」不被 ${AGENT_LABELS[app]} 支持（可用：${API_FORMAT_SUPPORT[app].join('、')}）。` };
    }
    if (params.has('configUrl')) {
      return { kind: 'error', message: '远程配置（configUrl）暂不支持；请把配置内嵌在链接的 config 参数里（Base64）。' };
    }
    const enabled = params.get('enabled');
    config = decodeLinkConfig({ config: optionalParam(params, 'config'), configFormat: optionalParam(params, 'configFormat') });

    request = {
      app,
      name,
      enabled: enabled === 'true' ? true : enabled === 'false' ? false : undefined,
      homepage,
      endpoint,
      apiKey: optionalParam(params, 'apiKey'),
      icon: optionalParam(params, 'icon')?.trim().toLowerCase().match(/^[a-z0-9][a-z0-9._-]{0,63}$/)?.[0],
      iconUrl: parseIconUrl(optionalParam(params, 'iconUrl') ?? ''),
      model: optionalParam(params, 'model'),
      notes: optionalParam(params, 'notes'),
      haikuModel: optionalParam(params, 'haikuModel'),
      sonnetModel: optionalParam(params, 'sonnetModel'),
      opusModel: optionalParam(params, 'opusModel'),
      apiFormat: apiFormat?.trim(),
      config: optionalParam(params, 'config'),
      configFormat: optionalParam(params, 'configFormat'),
    };
    mergeLinkConfig(request, config);
  } catch (failure) {
    return { kind: 'error', message: `${DEEPLINK_TEXT.configMergeError}：${failure instanceof Error ? failure.message : String(failure)}` };
  }
  return { kind: 'pending', pending: { request, config } };
}

function optionalParam(params: URLSearchParams, key: string): string | undefined {
  const value = params.get(key);
  return value !== null && value.trim() !== '' ? value : undefined;
}

function isAorkAgent(value: string): value is AgentId {
  return value === 'claude' || value === 'codex' || value === 'gemini';
}

/** 主端点（逗号分隔的第一个）。 */
function primaryEndpoint(request: DeepLinkImportRequest): string {
  return request.endpoint?.split(',')[0]?.trim() ?? '';
}

/**
 * 内嵌配置合并（merge_claude/codex/gemini_config 的移植）：URL 参数缺席时从配置里补
 * Key / 端点 / 模型 / 官网；URL 参数优先，永不覆盖。
 */
function mergeLinkConfig(request: DeepLinkImportRequest, config: DecodedLinkConfig | undefined): void {
  if (!config) {
    if (!request.homepage && request.endpoint) request.homepage = inferHomepageFromEndpoint(primaryEndpoint(request));
    return;
  }
  if (request.app === 'claude') {
    const env = objectAt(config.object['env']);
    if (!request.apiKey && typeof env['ANTHROPIC_AUTH_TOKEN'] === 'string') request.apiKey = env['ANTHROPIC_AUTH_TOKEN'];
    if (!request.endpoint && typeof env['ANTHROPIC_BASE_URL'] === 'string') request.endpoint = env['ANTHROPIC_BASE_URL'];
    if (!request.model && typeof env['ANTHROPIC_MODEL'] === 'string') request.model = env['ANTHROPIC_MODEL'];
    if (!request.haikuModel && typeof env['ANTHROPIC_DEFAULT_HAIKU_MODEL'] === 'string') request.haikuModel = env['ANTHROPIC_DEFAULT_HAIKU_MODEL'];
    if (!request.sonnetModel && typeof env['ANTHROPIC_DEFAULT_SONNET_MODEL'] === 'string') request.sonnetModel = env['ANTHROPIC_DEFAULT_SONNET_MODEL'];
    if (!request.opusModel && typeof env['ANTHROPIC_DEFAULT_OPUS_MODEL'] === 'string') request.opusModel = env['ANTHROPIC_DEFAULT_OPUS_MODEL'];
    if (!request.homepage && request.endpoint) request.homepage = inferHomepageFromEndpoint(primaryEndpoint(request)) ?? 'https://anthropic.com';
    return;
  }
  if (request.app === 'codex') {
    const tomlText = typeof config.object['config'] === 'string' ? config.object['config'] : config.text;
    const auth = objectAt(config.object['auth']);
    if (!request.apiKey && typeof auth['OPENAI_API_KEY'] === 'string' && auth['OPENAI_API_KEY'].trim()) request.apiKey = auth['OPENAI_API_KEY'];
    if (!request.apiKey) {
      const bearer = tomlText ? extractCodexExperimentalBearerToken(tomlText) : undefined;
      if (bearer && bearer.trim()) request.apiKey = bearer;
    }
    if (!request.endpoint && tomlText) {
      const baseUrl = extractCodexBaseUrl(tomlText);
      if (baseUrl) request.endpoint = baseUrl;
    }
    if (!request.model && tomlText) {
      const model = extractCodexModelName(tomlText);
      if (model) request.model = model;
    }
    if (!request.homepage && request.endpoint) request.homepage = inferHomepageFromEndpoint(primaryEndpoint(request)) ?? 'https://openai.com';
    return;
  }
  // gemini：扁平 env 结构
  const values = config.object;
  if (!request.apiKey && typeof values['GEMINI_API_KEY'] === 'string' && values['GEMINI_API_KEY'].trim()) request.apiKey = values['GEMINI_API_KEY'];
  if (!request.endpoint) {
    const baseUrl = values['GOOGLE_GEMINI_BASE_URL'] ?? values['GEMINI_BASE_URL'];
    if (typeof baseUrl === 'string' && baseUrl.trim()) request.endpoint = baseUrl;
  }
  if (!request.model && typeof values['GEMINI_MODEL'] === 'string') request.model = values['GEMINI_MODEL'];
  if (!request.homepage && request.endpoint) request.homepage = inferHomepageFromEndpoint(primaryEndpoint(request)) ?? 'https://ai.google.dev';
}

function objectAt(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// ---------------------------------------------------------------------------
// 配置预览（deepLinkConfigPreview.ts 移植：分型解析 + 敏感键脱敏 TOML）
// ---------------------------------------------------------------------------

/** 解析出的预览分型：claude→env、codex→auth+TOML、gemini→env 整体。 */
export type ParsedDeepLinkConfig =
  | { type: 'claude'; env: Record<string, unknown> }
  | { type: 'codex'; auth: Record<string, unknown>; tomlConfig: string }
  | { type: 'gemini'; env: Record<string, unknown> };

const maskStructuredSecrets = (value: unknown, key = '', inheritedSensitive = false): unknown => {
  const sensitive = inheritedSensitive || isSensitiveConfigKey(key);
  if (typeof value === 'string') return sensitive ? maskSensitiveValue(value) : value;
  if (Array.isArray(value)) return value.map(item => maskStructuredSecrets(item, key, sensitive));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([childKey, childValue]) => [childKey, maskStructuredSecrets(childValue, childKey, sensitive)]),
    );
  }
  return value;
};

/** TOML 先解析→敏感键脱敏→还原文本；解析失败由调用方决定不显示详情卡。 */
function sanitizeTomlForPreview(configToml: string): string {
  const parsed = parseToml(configToml) as Record<string, unknown>;
  return `${stringifyToml(maskStructuredSecrets(parsed) as Record<string, unknown>).trim()}\n`;
}

/** 解析失败返回 null（确认框不显示解析详情卡，来源徽章仍在）。 */
export function parseDeepLinkConfigPreview(pending: PendingProviderDeepLink): ParsedDeepLinkConfig | null {
  if (!pending.config) return null;
  try {
    if (pending.request.app === 'claude') {
      const env = objectAt(pending.config.object['env']);
      return { type: 'claude', env };
    }
    if (pending.request.app === 'codex') {
      const tomlText = typeof pending.config.object['config'] === 'string' ? pending.config.object['config'] : pending.config.text ?? '';
      return { type: 'codex', auth: objectAt(pending.config.object['auth']), tomlConfig: tomlText ? sanitizeTomlForPreview(tomlText) : '' };
    }
    return { type: 'gemini', env: pending.config.object };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 图标下载（icon_fetch.rs 的形状门槛 + 前端 96×96 PNG 重编码；失败一律静默回退）
// ---------------------------------------------------------------------------

async function loadLinkIcon(url: string): Promise<string | undefined> {
  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 5000);
    let response: Response;
    try {
      response = await fetch(url, { signal: controller.signal, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' });
    } finally {
      window.clearTimeout(timer);
    }
    if (!response.ok) return undefined;
    const mediaType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/svg+xml'].includes(mediaType)) return undefined;
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > 256 * 1024) return undefined;
    const source = await decodeImageSource(new Blob([bytes], { type: mediaType }), mediaType === 'image/svg+xml');
    if (!source) return undefined;
    return drawIconDataUri(source, 96);
  } catch {
    // 下载失败不提示：确认框退回链接内置图标或首字母（cc loadLinkIcon 同款语义）
    return undefined;
  }
}

type DecodedImage = { source: CanvasImageSource; width: number; height: number };

async function decodeImageSource(blob: Blob, isSvg: boolean): Promise<DecodedImage | undefined> {
  if (isSvg) {
    const objectUrl = URL.createObjectURL(blob);
    try {
      const image = await new Promise<HTMLImageElement>((resolve, reject) => {
        const element = new Image();
        element.onload = () => resolve(element);
        element.onerror = () => reject(new Error('svg 解码失败'));
        element.src = objectUrl;
      });
      return { source: image, width: image.naturalWidth || 96, height: image.naturalHeight || 96 };
    } catch {
      return undefined;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }
  try {
    const bitmap = await createImageBitmap(blob);
    return { source: bitmap, width: bitmap.width, height: bitmap.height };
  } catch {
    return undefined;
  }
}

/** 居中 contain-fit 画进 96×96 透明画布，重编码 PNG data URI（normalizeIconDataUri 语义）。 */
function drawIconDataUri(image: DecodedImage, size: number): string | undefined {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext('2d');
    if (!context) return undefined;
    const scale = Math.min(size / image.width, size / image.height);
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    context.drawImage(image.source, Math.round((size - width) / 2), Math.round((size - height) / 2), width, height);
    const dataUri = canvas.toDataURL('image/png');
    return dataUri.startsWith('data:image/png') ? dataUri : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// 导入记录组装（build_provider_from_request 的 claude/codex/gemini 分支 + 客户端凭据抽取）
// ---------------------------------------------------------------------------

/** 空串、`${...}` 模板、PROXY_MANAGED 占位符之外的字符串都视为明文真值（与 store.ts 同口径）。 */
function isPlaintextSecret(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed === PROXY_AUTH_PLACEHOLDER) return false;
  if (/^\$\{[^}]+\}$/.test(trimmed)) return false;
  return true;
}

/** settingsConfig 里的明文 Key 候选落点（client.tsx secretLocations 同表）。 */
function secretLocations(agent: AgentId, settingsConfig: Record<string, unknown>): Array<{ read(): unknown; write(value: string): void }> {
  const object = settingsConfig as Record<string, unknown>;
  const objectAtKey = (key: string): Record<string, unknown> => objectAt(object[key]);
  if (agent === 'codex') {
    const auth = objectAtKey('auth');
    return [{ read: () => auth['OPENAI_API_KEY'], write: value => { auth['OPENAI_API_KEY'] = value; } }];
  }
  const env = objectAtKey('env');
  if (agent === 'gemini') {
    return [{ read: () => env['GEMINI_API_KEY'], write: value => { env['GEMINI_API_KEY'] = value; } }];
  }
  return [
    { read: () => env['ANTHROPIC_AUTH_TOKEN'], write: (value: string) => { env['ANTHROPIC_AUTH_TOKEN'] = value; } },
    { read: () => env['ANTHROPIC_API_KEY'], write: (value: string) => { env['ANTHROPIC_API_KEY'] = value; } },
  ];
}

/** 明文 Key 先经 agents.storeCredential 托管（回执 id 作 apiKeyRef），再替换为占位符。 */
async function extractCredential(runtime: UiRuntime, agent: AgentId, name: string, settingsConfig: Record<string, unknown>): Promise<string | undefined> {
  const locations = secretLocations(agent, settingsConfig);
  const plaintext = locations.map(location => location.read()).find(isPlaintextSecret);
  if (plaintext === undefined) return undefined;
  const receipt = await runtime.command<CommandReceipt<{ id: string }>>('agents.storeCredential', {
    providerId: agent,
    label: name.trim() || `${AGENT_LABELS[agent]} 供应商凭据`,
    secret: plaintext,
  }, crypto.randomUUID());
  for (const location of locations) {
    if (isPlaintextSecret(location.read())) location.write(PROXY_AUTH_PLACEHOLDER);
  }
  return receipt.result.id;
}

/** 供应商记录 id：名称的字母数字（含中文）slug + 时间戳（build_provider_from_request 同法）。 */
function buildProviderId(name: string): string {
  const slug = [...name].filter(character => /[\p{L}\p{N}_-]/u.test(character)).join('').toLowerCase() || 'provider';
  return `${slug}-${Date.now()}`.slice(0, 200);
}

/** TOML 基本字符串字面量（toml_edit Value::from(x).to_string() 的常用形态）。 */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

/** 记录组装前的一致性闸门（import_provider_from_deeplink 的必填校验）。 */
export function importBlockerOf(request: DeepLinkImportRequest): string | null {
  if (!request.apiKey?.trim()) return DEEPLINK_TEXT.missingApiKey;
  if (!primaryEndpoint(request)) return DEEPLINK_TEXT.missingEndpoint;
  return null;
}

/**
 * 链接 → Provider 记录（不含凭据抽取；apiKeyRef 由调用方在抽取后补）。
 * Claude：内嵌 env 全保留 + URL 参数覆盖标准字段；Codex：auth + 固定模板 TOML
 * （链接 TOML 的地址/模型已在合并阶段取出）；Gemini：env 三键。
 */
export function buildImportRecord(pending: PendingProviderDeepLink): Provider {
  const { request, config } = pending;
  const endpoint = primaryEndpoint(request);
  const apiKey = request.apiKey?.trim() ?? '';
  const extraEndpoints = (request.endpoint ?? '')
    .split(',')
    .map(part => part.trim().replace(/\/+$/, ''))
    .filter((part, index) => index > 0 && part !== '');
  const meta: ProviderMeta = {};
  if (request.app !== 'gemini' && request.apiFormat !== undefined) {
    meta.apiFormat = request.apiFormat as NonNullable<ProviderMeta['apiFormat']>;
  }
  if (extraEndpoints.length > 0) {
    meta.custom_endpoints = Object.fromEntries(extraEndpoints.map(url => [url, { url, addedAt: Date.now() }]));
  }

  let settingsConfig: Record<string, unknown>;
  if (request.app === 'claude') {
    const env: Record<string, unknown> = { ...objectAt(config?.object['env']) };
    env['ANTHROPIC_AUTH_TOKEN'] = apiKey;
    env['ANTHROPIC_BASE_URL'] = endpoint;
    if (request.model) env['ANTHROPIC_MODEL'] = request.model;
    if (request.haikuModel) env['ANTHROPIC_DEFAULT_HAIKU_MODEL'] = request.haikuModel;
    if (request.sonnetModel) env['ANTHROPIC_DEFAULT_SONNET_MODEL'] = request.sonnetModel;
    if (request.opusModel) env['ANTHROPIC_DEFAULT_OPUS_MODEL'] = request.opusModel;
    settingsConfig = { env };
  } else if (request.app === 'codex') {
    const displayName = (request.name || 'custom').split('').filter(character => character >= ' ' && character !== '\u007f').join('').trim() || 'custom';
    const model = request.model?.trim() || 'gpt-5-codex';
    const normalizedEndpoint = endpoint.replace(/\/+$/, '');
    const configToml = `model_provider = "custom"
model = ${tomlString(model)}
model_reasoning_effort = "high"

[model_providers.custom]
name = ${tomlString(displayName)}
base_url = ${tomlString(normalizedEndpoint)}
wire_api = "responses"
requires_openai_auth = true
`;
    settingsConfig = { auth: { OPENAI_API_KEY: apiKey }, config: configToml };
  } else {
    const env: Record<string, unknown> = { GEMINI_API_KEY: apiKey, GOOGLE_GEMINI_BASE_URL: endpoint };
    if (request.model) env['GEMINI_MODEL'] = request.model;
    settingsConfig = { env };
  }

  const record: Provider = {
    id: buildProviderId(request.name),
    name: request.name,
    settingsConfig,
    ...(request.homepage ? { websiteUrl: request.homepage } : {}),
    ...(request.notes ? { notes: request.notes } : {}),
    createdAt: Date.now(),
    inFailoverQueue: false,
    ...(request.icon ? { icon: request.icon } : {}),
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  };
  return record;
}

// ---------------------------------------------------------------------------
// 确认框组件
// ---------------------------------------------------------------------------

export interface DeepLinkImportDialogProps {
  runtime: UiRuntime;
  /** 导入成功后刷新页面数据（也可不传：providersChanged 事件会自动刷新）。 */
  onImported?: () => void;
}

/** 确认框字段行的网格样式（cc grid-cols-3 → 标签列 + 值列）。 */
const fieldRowStyle: CSSProperties = { display: 'grid', gridTemplateColumns: '96px minmax(0, 1fr)', gap: 12, alignItems: 'start' };
const fieldLabelStyle: CSSProperties = { fontSize: 'var(--aork-fs-body)', fontWeight: 500, color: 'var(--aork-text-secondary)', paddingTop: 1 };
const fieldValueStyle: CSSProperties = { fontSize: 'var(--aork-fs-body)', color: 'var(--aork-text)', minWidth: 0, wordBreak: 'break-all' };
const monoStyle: CSSProperties = { fontFamily: 'var(--aork-font-code)', fontSize: 'var(--aork-fs-caption)', wordBreak: 'break-all' };

/** 确认框主体：解析失败/缺字段由外部状态决定；这里只画一条已通过解析的待导入链接。 */
export function DeepLinkImportDialog({ runtime, onImported }: DeepLinkImportDialogProps): ReactNode {
  const [pending, setPending] = useState<PendingProviderDeepLink | undefined>();
  const [activateAfterImport, setActivateAfterImport] = useState(false);
  const [importing, setImporting] = useState(false);
  const [linkIcon, setLinkIcon] = useState<string>();
  const dialogRef = useRef<HTMLDialogElement>(null);
  // 当前显示的请求：导入是异步的，期间新链接可能把确认框换掉；只在仍显示同一条时才关闭。
  const shownRequestRef = useRef<PendingProviderDeepLink | undefined>(undefined);

  // 片段通道：挂载即读一次（冷启动链接早于挂载到达），此后监听 hashchange。
  useEffect(() => {
    let disposed = false;
    const read = () => {
      if (disposed) return;
      const found = readProviderDeepLinkFromLocation();
      if (found.kind === 'none') return;
      if (found.kind === 'error') {
        toast.error(DEEPLINK_TEXT.parseError, { description: found.message, duration: 8000 });
        consumeProviderDeepLink();
        return;
      }
      shownRequestRef.current = found.pending;
      // 与请求一起初始化，避免弹窗先显示旧开关状态（cc setActivateAfterImport(initialActivation)；
      // aork 无累加式应用：切换式语义，链接 enabled 只是初始值建议，默认关）
      setActivateAfterImport(found.pending.request.enabled === true);
      setPending(found.pending);
    };
    read();
    window.addEventListener('hashchange', read);
    return () => {
      disposed = true;
      window.removeEventListener('hashchange', read);
    };
  }, []);

  // 链接带 iconUrl 时打开即后台下载并预览（96×96 PNG data URI）；失败回退内置图标/首字母。
  const iconUrl = pending?.request.iconUrl;
  const iconTaskRef = useRef<Promise<string | undefined> | undefined>(undefined);
  useEffect(() => {
    setLinkIcon(undefined);
    if (!iconUrl) {
      iconTaskRef.current = undefined;
      return;
    }
    let stale = false;
    iconTaskRef.current = loadLinkIcon(iconUrl).then(icon => {
      if (!stale) setLinkIcon(icon);
      return icon;
    });
    return () => { stale = true; };
  }, [iconUrl]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (pending && !dialog.open) dialog.showModal();
    if (!pending && dialog.open) dialog.close();
  }, [pending]);

  const parsedConfig = useMemo(() => (pending ? parseDeepLinkConfigPreview(pending) : null), [pending]);
  const blocker = pending ? importBlockerOf(pending.request) : null;

  const closeDialog = () => {
    consumeProviderDeepLink();
    shownRequestRef.current = undefined;
    setPending(undefined);
    setLinkIcon(undefined);
  };

  const handleImport = async () => {
    const current = pending;
    if (!current || importing) return;
    const agent = current.request.app;
    setImporting(true);
    try {
      const record = buildImportRecord(current);
      // 图标随导入提交：等下载结束（最多几秒），data URI 超过记录上限（icon ≤200 字符）时
      // 回退链接内置图标名；两者都不可用就不落 icon 字段（首字母兜底）
      if (current.request.iconUrl && iconTaskRef.current) {
        const downloaded = await iconTaskRef.current.catch(() => undefined);
        const builtin = current.request.icon !== undefined && hasBrandIcon(current.request.icon) ? current.request.icon : undefined;
        const chosen = downloaded !== undefined && downloaded.length <= 200 ? downloaded : builtin;
        if (chosen === undefined) delete record.icon;
        else record.icon = chosen;
      }
      const apiKeyRef = await extractCredential(runtime, agent, record.name, record.settingsConfig);
      if (apiKeyRef) record.apiKeyRef = apiKeyRef;
      await runtime.command(AGENT_PROXY.durableCommands.saveProvider, { agent, provider: record }, `agentProxy.saveProvider:${crypto.randomUUID()}`);
      // 开关＝导入后设为该 Agent 的直连供应商（aork 无累加式应用）
      if (activateAfterImport) {
        await runtime.command(AGENT_PROXY.durableCommands.switchProvider, { agent, mode: 'provider', providerId: record.id }, `agentProxy.switchProvider:${crypto.randomUUID()}`);
      }
      toast.success(DEEPLINK_TEXT.importSuccess, { description: DEEPLINK_TEXT.importSuccessDescription(record.name) });
      onImported?.();
      // 只在仍显示这条请求时关闭，否则新链接的确认框会被一起关掉（cc shownRequestRef 同款护栏）
      if (shownRequestRef.current === current) closeDialog();
    } catch (failure) {
      toast.error(DEEPLINK_TEXT.importError, { description: extractErrorMessage(failure) || '深链接导入失败，请检查链接内容后重试' });
    } finally {
      setImporting(false);
    }
  };

  if (!pending) return null;
  const { request } = pending;
  const endpoints = (request.endpoint ?? '').split(',').map(part => part.trim()).filter(Boolean);
  const maskedApiKey = request.apiKey && request.apiKey.length > 4 ? `${request.apiKey.substring(0, 4)}${'*'.repeat(20)}` : '****';
  const showIconBlock = Boolean(request.icon || request.iconUrl);

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      style={{ maxWidth: 'min(560px, calc(100vw - 32px))' }}
      onCancel={event => {
        event.preventDefault();
        if (!importing) closeDialog();
      }}
    >
      <div className={styles.dialogCard}>
        <h2 className={styles.dialogTitle} style={{ textAlign: 'left' }}>{DEEPLINK_TEXT.title}</h2>
        <p className={styles.dialogBody} style={{ margin: 0, textAlign: 'left' }}>{DEEPLINK_TEXT.description}</p>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingTop: 2 }}>
          {/* 图标位：下载中/失败显示链接内置图标或首字母（cc :461-472，居中 80px） */}
          {showIconBlock && (
            <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 4, paddingBottom: 2 }}>
              {linkIcon ? (
                <img src={linkIcon} width={80} height={80} alt={`${request.name} 图标`} style={{ borderRadius: 'var(--ap-radius-panel)', objectFit: 'contain' }} />
              ) : (
                <BrandIcon {...(request.icon !== undefined ? { name: request.icon } : {})} fallbackName={request.name} size={80} title={request.name} />
              )}
            </div>
          )}

          <div style={fieldRowStyle}>
            <span style={fieldLabelStyle}>{DEEPLINK_TEXT.app}</span>
            <span style={{ ...fieldValueStyle, fontWeight: 600 }}>{AGENT_LABELS[request.app]}</span>
          </div>

          <div style={fieldRowStyle}>
            <span style={fieldLabelStyle}>{DEEPLINK_TEXT.providerName}</span>
            <span style={{ ...fieldValueStyle, fontWeight: 600 }}>{request.name}</span>
          </div>

          {request.homepage && (
            <div style={fieldRowStyle}>
              <span style={fieldLabelStyle}>{DEEPLINK_TEXT.homepage}</span>
              <span style={fieldValueStyle}>{request.homepage}</span>
            </div>
          )}

          {endpoints.length > 0 && (
            <div style={fieldRowStyle}>
              <span style={{ ...fieldLabelStyle, paddingTop: 2 }}>{DEEPLINK_TEXT.endpoint}</span>
              <div style={{ minWidth: 0 }}>
                {endpoints.map((endpoint, index) => {
                  const risk = classifyEndpoint(endpoint);
                  const multiple = endpoints.length > 1;
                  return (
                    <div key={`${endpoint}:${index}`} style={{ marginBottom: risk ? 8 : 4 }}>
                      <span style={{ ...fieldValueStyle, color: risk ? 'var(--aork-warning-text)' : index === 0 ? undefined : 'var(--aork-text-secondary)', fontWeight: risk ? 600 : index === 0 ? 600 : 400 }}>
                        <span aria-hidden="true" style={{ color: 'var(--aork-text-tertiary)', marginRight: 4 }}>{index === 0 ? '🔹' : '└'}</span>
                        {risk && <span aria-hidden="true">⚠ </span>}
                        {endpoint}
                        {index === 0 && multiple && <span style={{ fontSize: 'var(--aork-fs-caption)', color: 'var(--aork-text-tertiary)', marginLeft: 8 }}>（{DEEPLINK_TEXT.primaryEndpoint}）</span>}
                      </span>
                      {risk && <p style={{ margin: '2px 0 0', fontSize: 'var(--aork-fs-caption)', fontWeight: 400, color: 'var(--aork-warning-text)' }}>{riskHint(risk)}</p>}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div style={fieldRowStyle}>
            <span style={fieldLabelStyle}>{DEEPLINK_TEXT.apiKey}</span>
            <span style={{ ...fieldValueStyle, fontFamily: 'var(--aork-font-code)', color: 'var(--aork-text-secondary)' }}>{maskedApiKey}</span>
          </div>

          {request.app === 'claude'
            ? ([
                ['haikuModel', DEEPLINK_TEXT.haikuModel],
                ['sonnetModel', DEEPLINK_TEXT.sonnetModel],
                ['opusModel', DEEPLINK_TEXT.opusModel],
                ['model', DEEPLINK_TEXT.multiModel],
              ] as const).map(([key, label]) => request[key] ? (
                <div key={key} style={fieldRowStyle}>
                  <span style={fieldLabelStyle}>{label}</span>
                  <span style={{ ...fieldValueStyle, fontFamily: 'var(--aork-font-code)' }}>{request[key]}</span>
                </div>
              ) : null)
            : (request.model ? (
                <div style={fieldRowStyle}>
                  <span style={fieldLabelStyle}>{DEEPLINK_TEXT.model}</span>
                  <span style={{ ...fieldValueStyle, fontFamily: 'var(--aork-font-code)' }}>{request.model}</span>
                </div>
              ) : null)}

          {request.apiFormat && (
            <div style={fieldRowStyle}>
              <span style={fieldLabelStyle}>{DEEPLINK_TEXT.apiFormat}</span>
              <span style={fieldValueStyle}>{API_FORMAT_LABELS[request.apiFormat] ?? request.apiFormat}</span>
            </div>
          )}

          {request.notes && (
            <div style={fieldRowStyle}>
              <span style={fieldLabelStyle}>{DEEPLINK_TEXT.notes}</span>
              <span style={{ ...fieldValueStyle, color: 'var(--aork-text-secondary)' }}>{request.notes}</span>
            </div>
          )}

          {/* 配置详情卡（v3.8+ 分型解析；解析失败不显示该卡，来源徽章保留） */}
          {Boolean(request.config) && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 10, borderTop: '1px solid var(--aork-border)' }}>
              <div style={fieldRowStyle}>
                <span style={fieldLabelStyle}>{DEEPLINK_TEXT.configSource}</span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ display: 'inline-flex', padding: '1px 8px', borderRadius: 'var(--ap-radius-control)', background: 'var(--aork-bg-subtle)', color: 'var(--aork-text)', fontSize: 'var(--aork-fs-caption)', fontWeight: 500 }}>{DEEPLINK_TEXT.configEmbedded}</span>
                  {request.configFormat && <span style={{ fontSize: 'var(--aork-fs-caption)', color: 'var(--aork-text-tertiary)', textTransform: 'uppercase' }}>{request.configFormat}</span>}
                </span>
              </div>

              {parsedConfig && (
                <div style={{ borderRadius: 'var(--ap-radius-panel)', background: 'var(--aork-bg-subtle)', padding: 12, display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
                  <div style={{ fontSize: 'var(--aork-fs-caption)', fontWeight: 600, color: 'var(--aork-text-secondary)', letterSpacing: '0.04em' }}>{DEEPLINK_TEXT.configDetails}</div>

                  {parsedConfig.type === 'claude' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                      {Object.entries(parsedConfig.env).map(([key, value]) => (
                        <EnvRow key={key} envKey={key} value={String(value)} />
                      ))}
                    </div>
                  )}

                  {parsedConfig.type === 'codex' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
                      {Object.keys(parsedConfig.auth).length > 0 && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                          <span style={{ fontSize: 'var(--aork-fs-caption)', color: 'var(--aork-text-secondary)' }}>{DEEPLINK_TEXT.codexAuthLabel}</span>
                          <div style={{ paddingLeft: 8, display: 'flex', flexDirection: 'column', gap: 2 }}>
                            {Object.entries(parsedConfig.auth).map(([key, value]) => (
                              <EnvRow key={key} envKey={key} value={String(value)} />
                            ))}
                          </div>
                        </div>
                      )}
                      {parsedConfig.tomlConfig && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                          <span style={{ fontSize: 'var(--aork-fs-caption)', color: 'var(--aork-text-secondary)' }}>{DEEPLINK_TEXT.codexTomlLabel}</span>
                          <pre style={{ margin: 0, fontSize: 'var(--aork-fs-caption)', fontFamily: 'var(--aork-font-code)', background: 'var(--aork-surface)', padding: 8, borderRadius: 'var(--ap-radius-control)', overflow: 'auto', maxHeight: 96, whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: 'var(--aork-text)' }}>{parsedConfig.tomlConfig}</pre>
                          <p style={{ margin: 0, fontSize: 'var(--aork-fs-caption)', color: 'var(--aork-text-secondary)' }}>{DEEPLINK_TEXT.codexConfigScopeHint}</p>
                        </div>
                      )}
                    </div>
                  )}

                  {parsedConfig.type === 'gemini' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                      {Object.entries(parsedConfig.env).map(([key, value]) => (
                        <EnvRow key={key} envKey={key} value={String(value)} />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 导入后立即切换开关（切换式默认关；打开显示 ⚠） */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 10, borderTop: '1px solid var(--aork-border)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}>
              <label htmlFor="agent-proxy-deeplink-activate" style={{ fontSize: 'var(--aork-fs-body)', fontWeight: 500, color: 'var(--aork-text)' }}>{DEEPLINK_TEXT.switchAfterImport}</label>
              <Switch id="agent-proxy-deeplink-activate" checked={activateAfterImport} onCheckedChange={setActivateAfterImport} disabled={importing} ariaLabel={DEEPLINK_TEXT.switchAfterImport} />
            </div>
            {activateAfterImport && (
              <p style={{ margin: 0, display: 'flex', gap: 6, alignItems: 'flex-start', fontSize: 'var(--aork-fs-body)', color: 'var(--aork-warning-text)' }}>
                <span aria-hidden="true">⚠️</span>
                <span>{DEEPLINK_TEXT.providerEnabledWarning}</span>
              </p>
            )}
          </div>

          {blocker && <p className={styles.dialogError}>{blocker}</p>}

          {/* 底部无条件警告（deeplink.warning；不随任何开关变化） */}
          <div style={{ borderRadius: 'var(--ap-radius-panel)', background: 'var(--aork-warning-soft)', color: 'var(--aork-warning-text)', padding: '10px 12px', fontSize: 'var(--aork-fs-body)' }}>
            {DEEPLINK_TEXT.warning}
          </div>
        </div>

        <div className={styles.dialogActions}>
          <button type="button" className={styles.buttonNeutral} disabled={importing} onClick={() => { if (!importing) closeDialog(); }}>取消</button>
          <button type="button" className={styles.buttonPrimary} autoFocus disabled={importing || blocker !== null} onClick={() => void handleImport()}>
            {importing ? DEEPLINK_TEXT.importing : DEEPLINK_TEXT.import}
          </button>
        </div>
      </div>
    </dialog>
  );
}

/** env 行：值经 maskValue 脱敏、键命中加载器劫持变量时 ⚠ 标记；break-all 全展示不截断。 */
function EnvRow({ envKey, value }: { envKey: string; value: string }): ReactNode {
  const risk = classifyEnvKey(envKey);
  const warned = risk !== null;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 5fr) minmax(0, 7fr)', gap: 8, alignItems: 'start' }}>
      <span style={{ ...monoStyle, color: warned ? 'var(--aork-warning-text)' : 'var(--aork-text-secondary)', fontWeight: warned ? 600 : 400 }}>
        {warned && <span aria-hidden="true">⚠ </span>}
        {envKey}
        {warned && <span style={{ display: 'block', fontWeight: 400, fontSize: 'var(--aork-fs-badge)', color: 'var(--aork-warning-text)' }}>{riskHint(risk)}</span>}
      </span>
      <span style={{ ...monoStyle, color: 'var(--aork-text-secondary)' }}>{maskValue(envKey, value)}</span>
    </div>
  );
}

/** 导入完成 / 取消后把 provider 键从 URL 片段摘掉（replaceState 不触发 hashchange）。 */
function consumeProviderDeepLink(): void {
  try {
    const values = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    if (!values.has('provider')) return;
    values.delete('provider');
    const nextHash = values.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${nextHash ? `#${nextHash}` : ''}`);
  } catch {
    // 历史操作不可用时静默：对话框状态已经关闭，不影响导入结果
  }
}
