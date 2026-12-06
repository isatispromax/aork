/**
 * 模型列表拉取（pkg-store，纯外部 I/O，不落库）。
 *
 * 移植 cc-switch：
 * - src/lib/api/model-fetch.ts（前端语义：GENESIS /v1/models?type=chat 特例 :8-9/:76-90、
 *   claudeModelFetchApiFormat :33-37——import 已核实不依赖 modelMetadata，可整体移植）；
 * - src-tauri/src/services/model_fetch.rs（后端语义：候选 URL 列表 build_models_url_candidates
 *   :285-376、鉴权头 build_model_fetch_headers :175-232、响应解析 data[]/models[].slug
 *   :24-70、非对话模型过滤 :40-58、404/405 换下一候选 :188-204、错误体截断 512 :111/:397-405、
 *   超时 15s :108）。
 *
 * 响应形态兼容三类端点：OpenAI {"data":[{"id","owned_by"}]}、Anthropic {"data":[{"id"}]}、
 * 智谱 OpenAI Responses {"models":[{"slug"}]}；models 字段收成 unknown，形状对不上只当
 * 没有，不连累 data 解析（#7593）。
 *
 * 模型参数补全（shared/modelMetadata.ts resolveModelMetadata）：仅 Codex 供应商带
 * codexPresetModelSources（预设里手工核实的窗口/思考档位），供表单 ModelInputWithFetch
 * 的 modelMetadataFill 裁剪版使用；models.dev 全量数据由客户端注入，服务端不拉取。
 */
import { AorkError } from '@aork/sdk';
import type { AgentId } from '../contracts.js';
import { AGENT_PROXY } from '../contracts.js';
import type { Provider } from '../shared/types.js';
import type { ModelsDevResponse } from '../shared/modelsDev.js';
import { extractCodexBaseUrl, extractProviderBaseUrl } from '../shared/codex/toml.js';
import { codexPresetModelSources } from '../shared/presets/presetModelMetadata.js';
import { resolveModelMetadata, type PresetModelSource, type ResolvedModelMetadata } from '../shared/modelMetadata.js';
import type { CredentialResolver } from './credentials.js';
import { fetchViaUpstream } from './proxy/upstream.js';

const FETCH_TIMEOUT_SECONDS = 15;
const ERROR_BODY_MAX_CHARS = 512;
const MAX_REQUEST_HEADERS = 64;
const MAX_HEADER_NAME_BYTES = 256;
const MAX_HEADER_VALUE_BYTES = 16 * 1024;
/** 兜底 UA：无 UA 请求过 Cloudflare/WAF 常见 403，会被误读成「Key 无效」（#7427）。 */
const FALLBACK_USER_AGENT = 'aork-agent-proxy';

/** 矩阵起源 Genesis 的 /v1/models 会混入 embedding / rerank 模型，按地址补 ?type=chat。 */
const GENESIS_ORIGIN = 'https://token.moi.matrixorigin.cn';
const GENESIS_CHAT_MODELS_URL = `${GENESIS_ORIGIN}/v1/models?type=chat`;

/** 已知「Anthropic 协议兼容子路径」后缀；按长度降序，最长前缀优先（model_fetch.rs:98-110）。 */
const KNOWN_COMPAT_SUFFIXES: readonly string[] = [
  '/api/claudecode',
  '/api/anthropic',
  '/apps/anthropic',
  '/api/coding',
  '/claudecode',
  '/anthropic',
  '/step_plan',
  '/coding',
  '/claude',
];

/** new-api 的非对话接口类型：图片、视频、向量、重排（model_fetch.rs:40-45）。 */
const NON_CHAT_ENDPOINT_TYPES: readonly string[] = [
  'image-generation',
  'openai-video',
  'embeddings',
  'jina-rerank',
];

export interface FetchedModel {
  id: string;
  ownedBy: string | null;
  /** 预设里手工核实的模型参数（仅 Codex 预设目录覆盖的模型带）。 */
  metadata?: ResolvedModelMetadata;
}

/** Claude 卡片的 apiFormat 换成取模型列表要用的格式名（model-fetch.ts:33-37）。 */
export function claudeModelFetchApiFormat(apiFormat: string | undefined): string | undefined {
  return apiFormat === 'gemini_native' ? 'google-generative-ai' : undefined;
}

function endsWithVersionSegment(url: string): boolean {
  const last = url.slice(url.lastIndexOf('/') + 1);
  return /^v\d+$/.test(last);
}

function stripCompatSuffix(baseUrl: string): string | undefined {
  for (const suffix of KNOWN_COMPAT_SUFFIXES) {
    if (baseUrl.endsWith(suffix)) return baseUrl.slice(0, baseUrl.length - suffix.length);
  }
  return undefined;
}

export interface ModelsUrlCandidateInput { baseUrl: string; isFullUrl?: boolean; modelsUrl?: string }

/**
 * 构造「模型列表端点」的候选 URL 列表（model_fetch.rs:285-376）：
 * 1. modelsUrl 覆写非空 → 只用它；
 * 2. baseURL 拼 /v1/models；已以版本段 /v{N} 结尾时改拼 /models（智谱 /api/coding/paas/v4）；
 * 3. 版本段非 /v1 时再追加 /v1/models 兜底次候选；
 * 4. 命中 KNOWN_COMPAT_SUFFIXES → 剥离后缀再拼 /v1/models、/models（阿里云
 *    /apps/anthropic 另补 /compatible-mode/v1/models）。
 * 结果已去重且保持首次出现顺序。
 */
export function buildModelsUrlCandidates(input: ModelsUrlCandidateInput): string[] {
  const override = input.modelsUrl?.trim();
  if (override) return [override];

  const trimmed = input.baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) throw new AorkError('MODEL_FETCH_INVALID_INPUT', 'Base URL 不能为空', 400);

  const candidates: string[] = [];
  if (input.isFullUrl) {
    const v1Index = trimmed.indexOf('/v1/');
    if (v1Index !== -1) {
      candidates.push(`${trimmed.slice(0, v1Index)}/v1/models`);
    } else {
      const slashIndex = trimmed.lastIndexOf('/');
      if (slashIndex !== -1) {
        const root = trimmed.slice(0, slashIndex);
        const schemeIndex = root.indexOf('://');
        if (schemeIndex !== -1 && root.length > schemeIndex + 3) {
          candidates.push(`${root}/v1/models`);
        }
      }
    }
    if (candidates.length === 0) {
      throw new AorkError('MODEL_FETCH_INVALID_INPUT', '完整 URL 模式下无法推导模型列表端点', 400);
    }
    return dedupe(candidates);
  }

  if (endsWithVersionSegment(trimmed)) {
    candidates.push(`${trimmed}/models`);
    if (!trimmed.endsWith('/v1')) candidates.push(`${trimmed}/v1/models`);
  } else {
    candidates.push(`${trimmed}/v1/models`);
  }

  const stripped = stripCompatSuffix(trimmed);
  if (stripped !== undefined) {
    const root = stripped.replace(/\/+$/, '');
    if (root && root.includes('://')) {
      candidates.push(`${root}/v1/models`);
      candidates.push(`${root}/models`);
      if (trimmed.endsWith('/apps/anthropic')) candidates.push(`${root}/compatible-mode/v1/models`);
    }
  }
  return dedupe(candidates);
}

function dedupe(urls: readonly string[]): string[] {
  const unique: string[] = [];
  for (const url of urls) if (!unique.includes(url)) unique.push(url);
  return unique;
}

function truncateBody(body: string): string {
  if (body.length <= ERROR_BODY_MAX_CHARS) return body;
  const truncated = Array.from(body).slice(0, ERROR_BODY_MAX_CHARS).join('');
  return `${truncated}…`;
}

/** 把已知密钥从错误体里抹掉（redact_known_secrets_strict 的字符串替换版）。 */
export function redactKnownSecrets(body: string, knownSecrets: readonly string[]): string {
  let redacted = body;
  for (const secret of knownSecrets) {
    if (secret && redacted.includes(secret)) redacted = redacted.split(secret).join('***');
  }
  return redacted;
}

export interface ModelFetchRequest {
  baseUrl: string;
  apiKey?: string;
  isFullUrl?: boolean;
  modelsUrl?: string;
  customUserAgent?: string;
  apiFormat?: string;
  requestHeaders?: Record<string, string>;
  /** 保留中转标成图片 / 视频 / 向量的模型（默认滤掉，#10026）。 */
  includeNonChatModels?: boolean;
  /** 全局出站代理（global-proxy-scope）：配置时经 upstreamProxyUrl 分发，回环直连。 */
  upstreamProxyUrl?: string;
  signal?: AbortSignal;
}

function buildRequestHeaders(request: ModelFetchRequest): Record<string, string> {
  const apiKey = request.apiKey ?? '';
  const customCount = Object.keys(request.requestHeaders ?? {}).length;
  if (!apiKey && customCount === 0) {
    throw new AorkError('MODEL_FETCH_INVALID_INPUT', '拉取模型列表需要 API Key 或自定义请求头', 400);
  }
  if (customCount > MAX_REQUEST_HEADERS) {
    throw new AorkError('MODEL_FETCH_INVALID_INPUT', `模型拉取自定义请求头过多（上限 ${MAX_REQUEST_HEADERS} 个）`, 400);
  }
  const headers: Record<string, string> = {};
  if (apiKey) {
    if (request.apiFormat === 'anthropic-messages') headers['x-api-key'] = apiKey;
    else if (request.apiFormat === 'google-generative-ai') headers['x-goog-api-key'] = apiKey;
    else headers.authorization = `Bearer ${apiKey}`;
  }
  const userAgent = request.customUserAgent?.trim();
  if (userAgent) headers['user-agent'] = userAgent;
  for (const [rawName, rawValue] of Object.entries(request.requestHeaders ?? {})) {
    const name = rawName.trim();
    if (!name || name.length > MAX_HEADER_NAME_BYTES || /[\r\n\0]/.test(name)) {
      throw new AorkError('MODEL_FETCH_INVALID_INPUT', `模型拉取请求头名无效：${rawName}`, 400);
    }
    if (rawValue.length > MAX_HEADER_VALUE_BYTES || /[\r\n\0]/.test(rawValue)) {
      throw new AorkError('MODEL_FETCH_INVALID_INPUT', `模型拉取请求头值过长：${name}`, 400);
    }
    headers[name.toLowerCase()] = rawValue;
  }
  // 兜底 UA（自定义 UA 与请求头里的 UA 优先级更高，model_fetch.rs:222-232）。
  if (!headers['user-agent']) headers['user-agent'] = FALLBACK_USER_AGENT;
  return headers;
}

interface RawModelEntry { id?: unknown; owned_by?: unknown; supported_endpoint_types?: unknown }

/** 主接口类型（第一位）是图片/视频/向量/重排的模型直接滤掉（#10026，model_fetch.rs:50-58）。 */
function isNonChatModel(entry: RawModelEntry): boolean {
  const types = entry.supported_endpoint_types;
  if (!Array.isArray(types)) return false;
  const first = types[0];
  return typeof first === 'string' && (NON_CHAT_ENDPOINT_TYPES as readonly string[]).includes(first);
}

/** models[] 条目：slug 优先，回退 OpenAI 风格 id 或 `models/` 前缀 name（model_fetch.rs:60-79）。 */
function catalogModelIds(models: unknown): string[] {
  if (!Array.isArray(models)) return [];
  const ids: string[] = [];
  for (const entry of models) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    let id: string | undefined;
    for (const key of ['slug', 'id'] as const) {
      const value = record[key];
      if (typeof value === 'string' && value) { id = value; break; }
    }
    if (!id) {
      const name = record.name;
      if (typeof name === 'string' && name.startsWith('models/')) {
        const stripped = name.slice('models/'.length);
        if (stripped) id = stripped;
      }
    }
    if (id) ids.push(id);
  }
  return ids;
}

function parseModelsResponse(payload: unknown, includeNonChatModels: boolean): FetchedModel[] {
  if (!payload || typeof payload !== 'object') throw new AorkError('MODEL_FETCH_PARSE_FAILED', '模型列表响应格式无法解析', 502);
  const body = payload as { data?: unknown; models?: unknown };
  let models: FetchedModel[];
  if (Array.isArray(body.data)) {
    models = body.data
      .filter((entry): entry is RawModelEntry => Boolean(entry) && typeof entry === 'object')
      .filter(entry => includeNonChatModels || !isNonChatModel(entry))
      .flatMap(entry => {
        const id = entry.id;
        if (typeof id !== 'string' || !id) return [];
        const ownedBy = typeof entry.owned_by === 'string' ? entry.owned_by : null;
        return [{ id, ownedBy }];
      });
  } else {
    models = catalogModelIds(body.models).map(id => ({ id, ownedBy: null }));
  }
  models.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return models;
}

/**
 * 从供应商配置拉取模型列表：按候选端点顺序尝试，404/405 换下一候选，
 * 其余状态码直接报错；全部候选失败 → 「所有候选端点均失败」（model_fetch.rs:130-210）。
 */
export async function fetchModels(request: ModelFetchRequest): Promise<FetchedModel[]> {
  let candidates: string[];
  const trimmedBaseUrl = request.baseUrl.trim();
  if (request.apiFormat === 'google-generative-ai' && !request.modelsUrl?.trim() && !request.isFullUrl) {
    // Google 原生接口只认 x-goog-api-key，端点固定 /v1beta/models（要最大页）。
    const base = trimmedBaseUrl.replace(/\/+$/, '').replace(/\/v1beta$|\/v1$/, '');
    candidates = [`${base}/v1beta/models?pageSize=1000`];
  } else {
    candidates = buildModelsUrlCandidates({
      baseUrl: trimmedBaseUrl,
      ...(request.isFullUrl !== undefined ? { isFullUrl: request.isFullUrl } : {}),
      ...(request.modelsUrl !== undefined ? { modelsUrl: request.modelsUrl } : {}),
    });
  }

  // GENESIS 特例（model-fetch.ts:76-90）：没有 modelsUrl 覆写时按地址补 ?type=chat。
  if (!request.modelsUrl?.trim()) {
    candidates = candidates.map(url => {
      try {
        const endpoint = new URL(url);
        if (endpoint.origin === GENESIS_ORIGIN && (endpoint.pathname === '/' || endpoint.pathname === '/v1' || endpoint.pathname === '/v1/')) {
          return GENESIS_CHAT_MODELS_URL;
        }
      } catch { /* 保持原样，走正常校验 */ }
      return url;
    });
  }

  const headers = buildRequestHeaders(request);
  const knownSecrets = [request.apiKey ?? '', ...Object.values(request.requestHeaders ?? {})].filter(secret => secret.length > 0);
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_SECONDS * 1000);
  const signal = request.signal ? AbortSignal.any([timeout, request.signal]) : timeout;

  let lastError: string | undefined;
  for (const url of candidates) {
    let response: Response;
    try {
      response = await fetchViaUpstream(request.upstreamProxyUrl, url, { method: 'GET', headers, redirect: 'follow', signal });
    } catch (error) {
      if (request.signal?.aborted) throw error;
      throw new AorkError('MODEL_FETCH_NETWORK_FAILED', `模型列表请求失败：${error instanceof Error ? error.message : String(error)}`, 504);
    }
    if (response.ok) {
      let payload: unknown;
      try { payload = await response.json(); } catch (error) {
        throw new AorkError('MODEL_FETCH_PARSE_FAILED', `模型列表响应解析失败：${error instanceof Error ? error.message : String(error)}`, 502);
      }
      try { await response.body?.cancel(); } catch { /* 已读完则忽略 */ }
      return parseModelsResponse(payload, request.includeNonChatModels === true);
    }
    const bodyText = redactKnownSecrets(await response.text().catch(() => ''), knownSecrets);
    const detail = `HTTP ${response.status}: ${truncateBody(bodyText)}`;
    // 404/405：供应商可能未开放 /models 接口，换下一候选（model_fetch.rs:188-204）。
    if (response.status === 404 || response.status === 405) {
      lastError = detail;
      try { await response.body?.cancel(); } catch { /* 忽略 */ }
      continue;
    }
    throw new AorkError('MODEL_FETCH_UPSTREAM_REJECTED', `模型列表拉取失败（${detail}）`, 502);
  }
  throw new AorkError('MODEL_FETCH_NO_ENDPOINT', `所有候选端点均失败：${lastError ?? '无可候选端点'}`, 404);
}

export interface ProviderModelFetchOptions {
  baseUrlOverride?: string;
  modelsUrl?: string;
  /** 拉模型的接口格式覆写（fetchModels 命令载荷 apiFormat 的透传通道）；缺省按 Agent 派生。 */
  apiFormat?: string;
  customUserAgent?: string;
  requestHeaders?: Record<string, string>;
  includeNonChatModels?: boolean;
  /** 附带预设模型参数补全（仅 Codex 预设目录覆盖的模型有值）。 */
  withMetadata?: boolean;
  /** 全局出站代理（global-proxy-scope）。 */
  upstreamProxyUrl?: string;
  signal?: AbortSignal;
}

/**
 * providerId 拉模型分支的接口格式派生（覆写优先）：
 * - 显式覆写（命令载荷 apiFormat）原样透传；
 * - claude 卡片走 claudeModelFetchApiFormat 映射（gemini_native → google-generative-ai）；
 * - gemini 固定 google-generative-ai：Gemini CLI 只说原生协议（v1beta + x-goog-api-key，
 *   cc-switch GeminiFormFields.tsx:99-107 #8546），按默认 Bearer + /v1/models 取，
 *   官方 401、网关回 0 条；
 * - 其余（codex）按供应商 meta.apiFormat。
 */
export function providerModelFetchApiFormat(
  agent: AgentId,
  provider: Pick<Provider, 'meta'>,
  override?: string,
): string | undefined {
  if (override !== undefined) return override;
  if (agent === 'claude') return claudeModelFetchApiFormat(provider.meta?.apiFormat);
  if (agent === 'gemini') return 'google-generative-ai';
  return provider.meta?.apiFormat;
}

/** 从供应商 settingsConfig 提取 base_url（各应用形态，launchOverrides/providerBaseUrl 同源）。 */
export function providerFetchBaseUrl(agent: AgentId, provider: Provider): string | undefined {
  const settings = provider.settingsConfig as Record<string, unknown>;
  const env = (settings?.env ?? {}) as Record<string, unknown>;
  const envBase = agent === 'gemini' ? env.GOOGLE_GEMINI_BASE_URL : env.ANTHROPIC_BASE_URL;
  if (typeof envBase === 'string' && envBase.trim()) return envBase.trim();
  // Codex 的 TOML config / 其余顶层字段（baseUrl、base_url、options.baseURL 等）。
  return extractProviderBaseUrl(provider.settingsConfig) ?? (agent === 'codex' && typeof settings.config === 'string' ? extractCodexBaseUrl(settings.config) ?? undefined : undefined);
}

/**
 * 面向已保存供应商的一站式拉取：base_url 从 settingsConfig 提取，API Key 经
 * apiKeyRef 解密（凭据托管）；拉不到地址或解不出凭据 → 相应 AorkError。
 */
export async function fetchModelsForProvider(
  agent: AgentId,
  provider: Provider,
  credentials: CredentialResolver,
  options: ProviderModelFetchOptions = {},
): Promise<FetchedModel[]> {
  const baseUrl = options.baseUrlOverride?.trim() || providerFetchBaseUrl(agent, provider);
  if (!baseUrl) {
    throw new AorkError('MODEL_FETCH_INVALID_INPUT', '该供应商没有可拉取的请求地址（Base URL 为空）', 400);
  }
  // 凭据归属粒度是 Agent id（credentials.ts:23-25）：agents.storeCredential 把凭据行
  // 绑定在 'claude'|'codex'|'gemini' 上，供应商记录 id 不是合法归属，拿去解析必被
  // broker 严格相等校验拒绝（agent-profiles/server.ts:96-99）——与 bindings.ts:184
  // 同源传 agent。
  const apiKey = provider.apiKeyRef ? credentials.resolveKey(provider.apiKeyRef, agent) : undefined;
  const apiFormat = providerModelFetchApiFormat(agent, provider, options.apiFormat);
  const models = await fetchModels({
    baseUrl,
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(provider.meta?.isFullUrl === true ? { isFullUrl: true } : {}),
    ...(options.modelsUrl ? { modelsUrl: options.modelsUrl } : {}),
    ...(options.customUserAgent
      ? { customUserAgent: options.customUserAgent }
      : provider.meta?.customUserAgent
        ? { customUserAgent: provider.meta.customUserAgent }
        : {}),
    ...(apiFormat ? { apiFormat } : {}),
    ...(options.requestHeaders ? { requestHeaders: options.requestHeaders } : {}),
    ...(options.includeNonChatModels !== undefined ? { includeNonChatModels: options.includeNonChatModels } : {}),
    ...(options.upstreamProxyUrl ? { upstreamProxyUrl: options.upstreamProxyUrl } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (options.withMetadata !== true) return models;
  const presets: readonly PresetModelSource[] = codexPresetModelSources();
  return models.map(model => {
    const metadata = resolveModelMetadata(model.id, { baseUrl, presets });
    return metadata ? { ...model, metadata } : model;
  });
}

// ---------------------------------------------------------------------------
// models.dev 全量数据（cc-switch lib/modelsDev.ts fetchModelsDev + staleTime 1h 的
// 服务端版）：内存缓存 1 小时，失败即时抛错由 UI 降级为只用预设值补全。
// ---------------------------------------------------------------------------

const MODELS_DEV_URL = 'https://models.dev/api.json';
const MODELS_DEV_TTL_MS = 60 * 60 * 1000;

let modelsDevCache: { data: ModelsDevResponse; fetchedAt: number } | null = null;
let modelsDevInflight: Promise<ModelsDevResponse> | null = null;

/** 拉取 models.dev 全量数据；缓存未过期直接返回，过期或无缓存时（并发去重地）拉新。
 * upstreamProxyUrl：全局出站代理（global-proxy-scope）；缓存命中时不发请求、与代理无关。 */
export async function fetchModelsDev(upstreamProxyUrl?: string): Promise<ModelsDevResponse> {
  if (modelsDevCache !== null && Date.now() - modelsDevCache.fetchedAt < MODELS_DEV_TTL_MS) {
    return modelsDevCache.data;
  }
  if (modelsDevInflight !== null) return modelsDevInflight;
  modelsDevInflight = (async () => {
    try {
      const response = await fetchViaUpstream(upstreamProxyUrl, MODELS_DEV_URL, {
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': FALLBACK_USER_AGENT },
        redirect: 'follow',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_SECONDS * 1000),
      });
      if (!response.ok) {
        throw new AorkError('MODELS_DEV_FETCH_FAILED', `models.dev 数据拉取失败（HTTP ${response.status}）`, 502);
      }
      const data = (await response.json()) as ModelsDevResponse;
      if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        throw new AorkError('MODELS_DEV_FETCH_FAILED', 'models.dev 数据格式无法解析', 502);
      }
      modelsDevCache = { data, fetchedAt: Date.now() };
      return data;
    } finally {
      modelsDevInflight = null;
    }
  })();
  return modelsDevInflight;
}
