/**
 * 端点测速（pkg-store，纯外部 I/O，不落库）。
 *
 * 语义移植 cc-switch src-tauri/src/services/speedtest.rs:8-142：
 * - 超时常量 DEFAULT/MAX/MIN_TIMEOUT_SECS = 8/30/2，入参钳制到 [2,30]（:120-123）；
 * - URL 先 trim，空串报「URL 不能为空」、解析失败报「URL 无效」（:40-48）；
 * - 每个端点先发一次热身请求（结果忽略，复用连接/绕过首包惩罚，:74-79），
 *   第二次请求才开始计时（:82-87）；
 * - 错误分类：超时 → 「请求超时」、连接失败 → 「连接失败：…」、其余原样（:92-105）；
 * - 全部端点并发执行，结果顺序与入参一致（:34, :70-117）。
 *
 * Node 实现差异：reqwest 的热身/计时两次请求改用 fetchViaUpstream + AbortSignal；
 * 全局出站代理（global-proxy-scope，http_client::get_for_url 语义）经
 * SpeedtestOptions.upstreamProxyUrl 接入，回环目标由 fetchViaUpstream 直连。
 */
import { fetchViaUpstream } from './proxy/upstream.js';

export const SPEEDTEST_TIMEOUT_SECONDS = { DEFAULT: 8, MAX: 30, MIN: 2 } as const;

/** 单端点测速结果（EndpointLatency 的 TS 形态）。 */
export interface EndpointLatency {
  url: string;
  latency?: number;
  status?: number;
  error?: string;
}

export interface SpeedtestOptions {
  timeoutSeconds?: number;
  /** 全局出站代理 URL；缺省 = 直连（回环目标恒直连）。 */
  upstreamProxyUrl?: string;
  signal?: AbortSignal;
}

/** 钳制到 [2,30]，缺省 8（speedtest.rs:120-123）。 */
export function sanitizeSpeedtestTimeout(timeoutSeconds: number | undefined): number {
  const secs = timeoutSeconds ?? SPEEDTEST_TIMEOUT_SECONDS.DEFAULT;
  if (!Number.isFinite(secs)) return SPEEDTEST_TIMEOUT_SECONDS.DEFAULT;
  return Math.min(Math.max(Math.trunc(secs), SPEEDTEST_TIMEOUT_SECONDS.MIN), SPEEDTEST_TIMEOUT_SECONDS.MAX);
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const name = (error as { name?: string }).name;
  return name === 'TimeoutError' || name === 'AbortError' || /timed?\s*out|timeout/i.test(error.message);
}

function describeFetchError(error: unknown): string {
  if (isTimeoutError(error)) return '请求超时';
  const cause = (error as { cause?: { code?: string; message?: string } }).cause;
  const haystack = `${cause?.code ?? ''} ${cause?.message ?? ''}`;
  if (/ECONNREFUSED|ECONNRESET|EPIPE|EHOSTUNREACH|ENETUNREACH/.test(haystack)) {
    return `连接失败: ${cause?.code ?? 'ECONNREFUSED'}`;
  }
  if (/ENOTFOUND|EAI_AGAIN/.test(haystack)) {
    return `连接失败: DNS 解析失败（${cause?.code ?? ''}）`;
  }
  return error instanceof Error ? error.message : String(error);
}

/** 是否为调用方主动取消（区别于超时）：直接上抛，不折算成失败结果。 */
function isCallerAbort(options: SpeedtestOptions, error: unknown): boolean {
  return Boolean(options.signal?.aborted) && error instanceof Error
    && ((error as { name?: string }).name === 'AbortError' || (error as { name?: string }).name === 'TimeoutError');
}

type ProbeOutcome = { ok: true; status: number } | { ok: false; error: string };

async function probeOnce(url: string, timeoutMs: number, upstreamProxyUrl: string | undefined, signal?: AbortSignal): Promise<ProbeOutcome> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const composite = signal ? AbortSignal.any([timeout, signal]) : timeout;
  try {
    const response = await fetchViaUpstream(upstreamProxyUrl, url, {
      method: 'GET',
      redirect: 'follow',
      headers: { accept: '*/*' },
      signal: composite,
    });
    void response.body?.cancel().catch(() => undefined);
    return { ok: true, status: response.status };
  } catch (error) {
    return { ok: false, error: describeFetchError(error) };
  }
}

export async function runSpeedtest(urls: readonly string[], options: SpeedtestOptions = {}): Promise<EndpointLatency[]> {
  const timeoutMs = sanitizeSpeedtestTimeout(options.timeoutSeconds) * 1000;
  const upstreamProxyUrl = options.upstreamProxyUrl;

  const targets = urls.map((rawUrl, index): { index: number; url: string; parsed: string } | { index: number; url: string; error: string } => {
    const trimmed = rawUrl.trim();
    if (!trimmed) return { index, url: rawUrl, error: 'URL 不能为空' };
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { index, url: trimmed, error: `URL 无效: 不支持的协议 ${parsed.protocol}` };
      }
      return { index, url: trimmed, parsed: trimmed };
    } catch (error) {
      return { index, url: trimmed, error: `URL 无效: ${error instanceof Error ? error.message : String(error)}` };
    }
  });

  const results: EndpointLatency[] = new Array(urls.length);
  for (const target of targets) {
    if ('error' in target) results[target.index] = { url: target.url, error: target.error };
  }

  await Promise.all(targets
    .filter((target): target is { index: number; url: string; parsed: string } => !('error' in target))
    .map(async target => {
      // 热身：结果忽略（speedtest.rs:74-79）。
      const warmup = await probeOnce(target.parsed, timeoutMs, upstreamProxyUrl, options.signal);
      if (!warmup.ok) {
        results[target.index] = { url: target.url, error: warmup.error };
        return;
      }
      // 计时请求（speedtest.rs:82-107）。
      const startedAt = Date.now();
      const timed = await probeOnce(target.parsed, timeoutMs, upstreamProxyUrl, options.signal);
      if (!timed.ok) {
        results[target.index] = { url: target.url, error: timed.error };
        return;
      }
      results[target.index] = { url: target.url, latency: Date.now() - startedAt, status: timed.status };
    }));

  return results;
}
