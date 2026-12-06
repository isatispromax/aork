/**
 * 本地代理请求覆盖（Header / Body JSON）的解析与校验规则。
 * 移植自 /home/isatis/gh/cc-switch/src/lib/requestOverrides.ts（裁剪：类型 import 改指
 * ../shared/types 的 LocalProxyRequestOverrides；无 Rust 侧对齐注释里的宿主依赖）。
 * 表单实时校验、提交拦截与转发层共用同一份规则（headers.rs / request_body.rs 语义：
 * Header 名 RFC 9110 token、值除 tab 外禁控制字符、受保护头不可覆盖、Body 顶层
 * 禁覆盖 stream、深合并）。
 */
import type { LocalProxyRequestOverrides } from './types.js';

export interface RequestOverrideJsonResult {
  value?: Record<string, unknown>;
  error?: string;
}

export interface HeaderOverrideValidationResult {
  headers?: Record<string, string>;
  error?: string;
}

/** RFC 9110 HTTP field-name token。 */
export function isValidHttpHeaderName(name: string): boolean {
  return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name);
}

/** 本地代理自己管理的头：覆盖会被忽略（headers.rs 的 protected 集合）。 */
export const PROTECTED_LOCAL_PROXY_HEADER_NAMES = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'proxy-authorization',
  'proxy-authenticate',
  'te',
  'trailer',
  'upgrade',
  'accept-encoding',
  'content-type',
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'chatgpt-account-id',
  'session_id',
  'x-client-request-id',
  'x-codex-window-id',
  'x-forwarded-host',
  'x-forwarded-port',
  'x-forwarded-proto',
  'forwarded',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'true-client-ip',
  'fastly-client-ip',
  'x-azure-clientip',
  'x-azure-fdid',
  'x-azure-ref',
  'akamai-origin-hop',
  'x-akamai-config-log-detail',
  'x-request-id',
  'x-correlation-id',
  'x-trace-id',
  'x-amzn-trace-id',
  'x-b3-traceid',
  'x-b3-spanid',
  'x-b3-parentspanid',
  'x-b3-sampled',
  'traceparent',
  'tracestate',
]);

export function isProtectedLocalProxyHeaderName(name: string): boolean {
  return PROTECTED_LOCAL_PROXY_HEADER_NAMES.has(name.toLowerCase());
}

/** 只有 tab 之外的控制字符被拒（对齐 Rust http::HeaderValue 运行时守卫）。 */
export function isValidHttpHeaderValue(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return !/[\x00-\x08\x0a-\x1f\x7f]/.test(value);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseRequestOverrideJson(raw: string): RequestOverrideJsonResult {
  const trimmed = raw.trim();
  if (!trimmed) return {};

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isPlainObject(parsed)) {
      return { error: 'JSON must be an object' };
    }
    return { value: parsed };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Invalid JSON',
    };
  }
}

/** Body 覆盖：必须是对象，且不得包含协议字段 stream（顶层）。 */
export function parseBodyOverrideJson(raw: string): RequestOverrideJsonResult {
  const parsed = parseRequestOverrideJson(raw);
  if (parsed.error || !parsed.value) {
    return parsed;
  }
  if (Object.prototype.hasOwnProperty.call(parsed.value, 'stream')) {
    return { error: 'Body override must not include protocol field "stream"' };
  }
  return parsed;
}

export function parseHeaderOverrideJson(raw: string): HeaderOverrideValidationResult {
  const parsed = parseRequestOverrideJson(raw);
  if (parsed.error || !parsed.value) {
    return parsed.error ? { error: parsed.error } : {};
  }

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed.value)) {
    const headerName = name.trim();
    if (!headerName) {
      return { error: 'Header name must not be empty' };
    }
    if (!isValidHttpHeaderName(headerName)) {
      return { error: `Header "${name}" name is not a valid HTTP token` };
    }
    if (typeof value !== 'string') {
      return { error: `Header "${name}" value must be a string` };
    }
    if (!isValidHttpHeaderValue(value)) {
      return { error: `Header "${name}" value contains control characters` };
    }
    const normalizedHeaderName = headerName.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(headers, normalizedHeaderName)) {
      return {
        error: `Header "${name}" duplicates another header after case normalization`,
      };
    }
    if (isProtectedLocalProxyHeaderName(normalizedHeaderName)) {
      return {
        error: `Header "${name}" is managed by the local proxy and cannot be overridden`,
      };
    }
    headers[normalizedHeaderName] = value;
  }

  return { headers };
}

/** 覆盖对象 → 编辑框文本（空对象 = 空串）。 */
export function formatRequestOverrideObject(value: Record<string, unknown> | undefined): string {
  if (!value || Object.keys(value).length === 0) return '';
  return JSON.stringify(value, null, 2);
}

/** 两侧文本 → meta.localProxyRequestOverrides（都为空 = 无覆盖）；任一侧格式错误带 error。 */
export function buildLocalProxyRequestOverrides(
  headersJson: string,
  bodyJson: string,
): { overrides?: LocalProxyRequestOverrides; error?: string } {
  const headerResult = parseHeaderOverrideJson(headersJson);
  if (headerResult.error) {
    return { error: headerResult.error };
  }

  const bodyResult = parseBodyOverrideJson(bodyJson);
  if (bodyResult.error) {
    return { error: bodyResult.error };
  }

  const overrides: LocalProxyRequestOverrides = {};
  if (headerResult.headers && Object.keys(headerResult.headers).length > 0) {
    overrides.headers = headerResult.headers;
  }
  if (bodyResult.value && Object.keys(bodyResult.value).length > 0) {
    overrides.body = bodyResult.value;
  }

  return Object.keys(overrides).length > 0 ? { overrides } : {};
}

/**
 * 深合并覆盖（request_body.rs merge_json_override 语义）：对象递归合并，其余值
 * 整体替换；顶层 stream 键受保护被忽略（协议字段不给改）。返回是否发生了变化。
 */
export function mergeJsonOverride(target: Record<string, unknown>, patch: Record<string, unknown>, isTopLevel = true): boolean {
  let changed = false;
  for (const [key, patchValue] of Object.entries(patch)) {
    if (isTopLevel && key === 'stream') continue;
    const targetValue = target[key];
    if (isPlainObject(targetValue) && isPlainObject(patchValue)) {
      changed = mergeJsonOverride(targetValue, patchValue, false) || changed;
    } else if (!deepEqual(targetValue, patchValue)) {
      target[key] = patchValue;
      changed = true;
    }
  }
  return changed;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) {
      if (!deepEqual(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}
