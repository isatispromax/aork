/**
 * 供应商连通性检查（reachability，pkg-store）。
 *
 * 不变量移植 cc-switch src-tauri/src/services/stream_check.rs:1-366：
 * - 只探测供应商 base_url 是否可达，不发送真实大模型请求；收到任意 HTTP 响应
 *   （200/3xx/4xx/5xx）即「可达」，仅 DNS / 连接拒绝 / TLS / 超时判不可达（:1-8）；
 * - 可达 ≠ 配置正确：刻意不验证鉴权与模型（:8-12）；
 * - 绝不触碰故障转移熔断器：本文件不写 provider_health、不调熔断器——熔断只由
 *   转发真实流量的成败驱动（:13-17；探测调用方也不得把结果喂给熔断）；
 * - 探测不跟随重定向（redirect:'manual'）：3xx 本身就是 HTTP 响应，已证明可达；
 *   跟随会被 `/v1` ↔ `/v1/` 互跳拖进重定向循环误判不可达（#5747，:153-157, :253-259）；
 * - 固定默认值：timeout 8s、超时类失败最多重试 1 次、降级阈值 6000ms（:53-64）；
 *   降级阈值沿用旧尺度，避免把 1 秒多的正常延迟误判为「较慢」（:53-58）；
 * - 仅超时/abort 类网络抖动值得重试；连接被拒、DNS 失败等立即返回（:117-121, :329-337）；
 * - 连不上的原因分类（errorKind）对齐 proxy/error.rs:213-262：优先级 dns > blocked >
 *   refused > timeout > tls > other；blocked = 系统拒绝发起连接（那边 io
 *   PermissionDenied，Node 侧 EACCES/EPERM，另含 ECONNABORTED），前端据此挑
 *   「防火墙拦截」提示（useStreamCheck 的 unreachableHint）；
 * - 复用供应商自定义 UA（meta.customUserAgent，部分网关按 UA 白名单放行，:277-282, :359-366）；
 * - 官方供应商 base_url 故意留空，无探测目标：调用方以 supportsConnectivityCheck
 *   （shared/providerCapabilities.ts，前端按钮同款谓词）拦截，此处再兜底报错（:176-183）。
 *
 * base_url 提取复用 shared/codex/toml.ts 的 extractProviderBaseUrl（覆盖 Claude/Gemini
 * env、Codex TOML、baseUrl/base_url/options.baseURL 等各应用形态，toml.ts:920-959）。
 */
import { AorkError } from '@aork/sdk';
import type { AgentId } from '../contracts.js';
import type { Provider } from '../shared/types.js';
import { extractProviderBaseUrl } from '../shared/codex/toml.js';
import { supportsConnectivityCheck } from '../shared/providerCapabilities.js';
import { fetchViaUpstream } from './proxy/upstream.js';

export const STREAM_CHECK_CONFIG = {
  /** 单次探测超时（秒）；探测只读响应头，远小于真实请求检查的旧尺度。 */
  timeoutSeconds: 8,
  /** 超时类失败的最大重试次数。 */
  maxRetries: 1,
  /** 降级阈值（毫秒）：可达但 TTFB 超过该值判「较慢」。 */
  degradedThresholdMs: 6000,
} as const;

export type StreamCheckStatus = 'operational' | 'degraded' | 'failed';

/** 连不上时的原因分类（cc-switch proxy/error.rs NetworkErrorKind 的裁剪子集），前端据此挑提示。 */
export type StreamCheckErrorKind = 'timeout' | 'dns' | 'blocked' | 'refused' | 'tls' | 'other';

export interface StreamCheckResult {
  status: StreamCheckStatus;
  success: boolean;
  message: string;
  responseTimeMs?: number;
  httpStatus?: number;
  testedAt: number;
  retryCount: number;
  errorKind?: StreamCheckErrorKind;
}

export interface ConnectivityCheckOptions {
  baseUrlOverride?: string;
  timeoutSeconds?: number;
  /** 全局出站代理（global-proxy-scope）；配置时探测经它发出，回环目标直连。 */
  upstreamProxyUrl?: string;
  signal?: AbortSignal;
}

/**
 * 沿错误码/文本判连不上的原因。cc-switch proxy/error.rs:213-262 classify_error_chain 的
 * Node 侧对应物：那边按 io::ErrorKind::PermissionDenied → blocked（Windows 10013、Unix
 * EACCES/EPERM），Node 把 PermissionDenied 落成 EACCES/EPERM，另按施工包 target 把连接
 * 中途被本机软件掐断的 ECONNABORTED 一并归入 blocked。判定优先级照抄那边：
 * dns > blocked > refused > timeout > tls > other。
 */
function classifyCause(code: string | undefined, detail: string, error: unknown): StreamCheckErrorKind {
  const haystack = `${code ?? ''} ${detail}`;
  if (/ENOTFOUND|EAI_AGAIN/.test(haystack)) return 'dns';
  if (/EACCES|EPERM|ECONNABORTED/.test(haystack)) return 'blocked';
  if (/ECONNREFUSED/.test(haystack)) return 'refused';
  const message = `${error instanceof Error ? error.message : ''} ${detail}`;
  if (/timed?\s*out|timeout|abort/i.test(message)) return 'timeout';
  if (/CERT|TLS|SSL/.test(haystack.toUpperCase())) return 'tls';
  return 'other';
}

function describeProbeError(error: unknown): { message: string; kind: StreamCheckErrorKind } {
  const cause = (error as { cause?: { code?: string; message?: string } }).cause;
  const kind = classifyCause(cause?.code, cause?.message ?? '', error);
  if (kind === 'timeout') return { message: '请求超时', kind };
  if (kind === 'dns') return { message: `连接失败: DNS 解析失败（${cause?.code ?? ''}）`, kind };
  if (kind === 'blocked') return { message: `连接失败: 被系统拦截（${cause?.code ?? cause?.message ?? 'EACCES'}）`, kind };
  if (kind === 'refused') return { message: `连接失败: ${cause?.code ?? cause?.message ?? 'ECONNREFUSED'}`, kind };
  if (kind === 'tls') return { message: `连接失败: TLS 证书错误（${cause?.code ?? ''}）`, kind };
  return { message: error instanceof Error ? error.message : String(error), kind };
}

function isTimeoutKind(kind: StreamCheckErrorKind | undefined): boolean {
  return kind === 'timeout';
}

/** Provider 级自定义 UA（meta.customUserAgent）：trim、空串视为未设置（stream_check.rs:359-366）。 */
function customUserAgent(provider: Provider): string | undefined {
  const raw = provider.meta?.customUserAgent;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  // 非法值（含控制字符/换行）静默忽略，与转发路径口径一致。
  if (!trimmed || /[\r\n\0]/.test(trimmed) || trimmed.length > 512) return undefined;
  return trimmed;
}

/** 解析探测目标 base_url；官方供应商无探测目标 → 报错（stream_check.rs:176-183）。 */
export function resolveProbeBaseUrl(provider: Provider, baseUrlOverride?: string): string {
  if (baseUrlOverride !== undefined) {
    const trimmed = baseUrlOverride.trim();
    if (trimmed) return trimmed;
  }
  const baseUrl = extractProviderBaseUrl(provider.settingsConfig);
  if (!baseUrl || !baseUrl.trim()) {
    throw new AorkError('CONNECTIVITY_CHECK_NO_TARGET', '该供应商没有可探测的请求地址（Base URL 为空）；官方供应商请在客户端默认端点上直接使用', 400);
  }
  return baseUrl.trim();
}

async function probeOnce(url: string, timeoutSeconds: number, userAgent: string | undefined, upstreamProxyUrl: string | undefined, signal?: AbortSignal): Promise<{ httpStatus?: number; failure?: { message: string; kind: StreamCheckErrorKind } }> {
  const timeout = AbortSignal.timeout(timeoutSeconds * 1000);
  const composite = signal ? AbortSignal.any([timeout, signal]) : timeout;
  try {
    // 不跟随重定向：3xx 已证明可达（#5747）。
    const response = await fetchViaUpstream(upstreamProxyUrl, url, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        accept: '*/*',
        'accept-encoding': 'identity',
        ...(userAgent ? { 'user-agent': userAgent } : {}),
      },
      signal: composite,
    });
    // 只读状态头，不读 body。
    try { await response.body?.cancel(); } catch { /* 已关闭则忽略 */ }
    return { httpStatus: response.status };
  } catch (error) {
    return { failure: describeProbeError(error) };
  }
}

/**
 * 执行连通性检查（仅对超时类失败重试一次）。纯外部探测：绝不触熔断、不写健康表。
 */
export async function checkProviderConnectivity(
  agent: AgentId,
  provider: Provider,
  options: ConnectivityCheckOptions = {},
): Promise<StreamCheckResult> {
  if (!supportsConnectivityCheck(agent, provider)) {
    throw new AorkError('CONNECTIVITY_CHECK_UNSUPPORTED', '官方供应商不暴露可探测端点；连通性检测仅适用于配置了 Base URL 的第三方供应商', 400);
  }
  const baseUrl = resolveProbeBaseUrl(provider, options.baseUrlOverride);
  const timeoutSeconds = options.timeoutSeconds ?? STREAM_CHECK_CONFIG.timeoutSeconds;
  const userAgent = customUserAgent(provider);
  const testedAt = Date.now();

  let lastFailure: { message: string; kind: StreamCheckErrorKind } | undefined;
  for (let attempt = 0; attempt <= STREAM_CHECK_CONFIG.maxRetries; attempt += 1) {
    const startedAt = Date.now();
    const probe = await probeOnce(baseUrl, timeoutSeconds, userAgent, options.upstreamProxyUrl, options.signal);
    const responseTimeMs = Date.now() - startedAt;
    if (probe.httpStatus !== undefined) {
      // 任何 HTTP 状态都算可达；慢响应标「较慢」（determine_status，:291-327）。
      const status: StreamCheckStatus = responseTimeMs <= STREAM_CHECK_CONFIG.degradedThresholdMs ? 'operational' : 'degraded';
      return {
        status,
        success: true,
        message: '可达',
        responseTimeMs,
        httpStatus: probe.httpStatus,
        testedAt,
        retryCount: attempt,
      };
    }
    lastFailure = probe.failure;
    // 仅超时类失败值得重试；连接被拒、DNS 失败等立即返回（should_retry，:329-337）。
    if (!isTimeoutKind(lastFailure?.kind) || attempt >= STREAM_CHECK_CONFIG.maxRetries) break;
  }

  const failure = lastFailure ?? { message: '探测失败', kind: 'other' as const };
  const attemptsUsed = lastFailure === undefined ? 0 : STREAM_CHECK_CONFIG.maxRetries;
  return {
    status: 'failed',
    success: false,
    message: failure.message,
    testedAt,
    retryCount: attemptsUsed,
    errorKind: failure.kind,
  };
}
