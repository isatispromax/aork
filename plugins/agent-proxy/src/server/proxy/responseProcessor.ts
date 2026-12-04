/**
 * 响应处理器，移植自 cc-switch proxy/response_processor.rs:37-139 与
 * proxy/content_encoding.rs 的解压限额。
 *
 * 出处（/home/isatis/gh/cc-switch）：
 * - HOP_BY_HOP_RESPONSE_HEADERS（response_processor.rs:37-48）+ Connection 点名
 *   扩展头剥离（:51-69）；重建 body 后失真的实体头剥离（:72-76）。
 * - read_decoded_body（:83-139）：整包超时（timeout 为 0 表示不限——故障转移关闭时
 *   handler_context.rs:357-370 同一开关也关掉流式超时）、解压限额
 *   MAX_RESPONSE_BODY_BYTES = 128MiB（hyper_client.rs:90）、不支持编码原样透传。
 * - is_sse_response（:153-159）：上游标 text/event-stream 即流；客户端要流且上游
 *   2xx 却缺 Content-Type 时也按流（chatgpt.com 的 Codex Responses 回包不带该头）。
 * - 用量挂点（:213-215 create_usage_collector 语义）：native 透传由内置收集器从
 *   SSE 事件 / 整包 JSON 旁路提取 usage，供引擎 await 后落库（UsageSample）。
 *   覆盖 Anthropic（message_start/message_delta 的 usage）、OpenAI Chat
 *   （prompt/completion_tokens + cached_tokens）、Responses（input/output_tokens）
 *   三个家族。
 */
import { createBrotliDecompress, createDeflate, createGunzip } from 'node:zlib';
import { sseBlocks, stripSseField } from './sse.js';
import type { UsageSample } from '../../shared/../contracts.js';

/** 字节流主体（引擎内统一使用 Web ReadableStream）。 */
export type ByteBody = ReadableStream<Uint8Array>;

/** 非流式整包读取与解压预算（hyper_client.rs:90）。 */
export const MAX_RESPONSE_BODY_BYTES = 128 * 1024 * 1024;

const HOP_BY_HOP_RESPONSE_HEADERS = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'trailers', 'transfer-encoding', 'upgrade'] as const;

function concatChunks(chunks: Buffer[]): Uint8Array {
  return Buffer.concat(chunks);
}

/** strip_hop_by_hop_response_headers（response_processor.rs:51-69）。 */
export function stripHopByHopResponseHeaders(headers: ReadonlyArray<readonly [string, string]>): Array<readonly [string, string]> {
  const connectionListed = new Set<string>();
  for (const [name, value] of headers) {
    if (name.toLowerCase() !== 'connection') continue;
    for (const listed of value.split(',')) {
      const trimmed = listed.trim().toLowerCase();
      if (trimmed !== '') connectionListed.add(trimmed);
    }
  }
  const result: Array<readonly [string, string]> = [];
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if ((HOP_BY_HOP_RESPONSE_HEADERS as readonly string[]).includes(lower) || connectionListed.has(lower)) continue;
    result.push([name, value]);
  }
  return result;
}

/** strip_entity_headers_for_rebuilt_body（response_processor.rs:72-76）。 */
export function stripEntityHeaders(headers: ReadonlyArray<readonly [string, string]>): Array<readonly [string, string]> {
  return headers.filter(([name]) => {
    const lower = name.toLowerCase();
    return lower !== 'content-encoding' && lower !== 'content-length' && lower !== 'transfer-encoding';
  });
}

export function contentEncodingOf(headers: ReadonlyArray<readonly [string, string]>): string | null {
  for (const [name, value] of headers) {
    if (name.toLowerCase() === 'content-encoding') {
      const encoding = value.trim().toLowerCase();
      return encoding === '' ? null : encoding;
    }
  }
  return null;
}

export function contentTypeOf(headers: ReadonlyArray<readonly [string, string]>): string | null {
  for (const [name, value] of headers) {
    if (name.toLowerCase() === 'content-type') return value;
  }
  return null;
}

export class DecompressError extends Error {
  constructor(message: string, readonly tooLarge: boolean) {
    super(message);
    this.name = 'DecompressError';
  }
}

/** content_encoding.rs decompress_body_with_limit：gzip/deflate/br，预算内截停。 */
export async function decompressBody(encoding: string, body: Uint8Array, limitBytes: number = MAX_RESPONSE_BODY_BYTES): Promise<Uint8Array | null> {
  const normalized = encoding.trim().toLowerCase();
  if (normalized === 'identity' || normalized === '') return body;
  if (normalized !== 'gzip' && normalized !== 'x-gzip' && normalized !== 'deflate' && normalized !== 'br') return null;
  const zlibStream = normalized === 'br' ? createBrotliDecompress() : normalized === 'deflate' ? createDeflate() : createGunzip();
  return new Promise<Uint8Array | null>((resolve, reject) => {
    const received: Buffer[] = [];
    let total = 0;
    zlibStream.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > limitBytes) {
        zlibStream.destroy();
        reject(new DecompressError(`解压后的响应体超过 ${limitBytes} 字节预算`, true));
        return;
      }
      received.push(chunk);
    });
    zlibStream.on('error', error => {
      reject(new DecompressError(`解压失败（${normalized}）：${error.message}`, false));
    });
    zlibStream.on('end', () => {
      resolve(concatChunks(received));
    });
    zlibStream.write(Buffer.from(body));
    zlibStream.end();
  });
}

export interface DecodedBody {
  headers: Array<readonly [string, string]>;
  body: Uint8Array;
}

/** read_decoded_body（response_processor.rs:83-139）：整包 + 超时 + 解压 + 实体头处理。 */
export async function readDecodedBody(headers: ReadonlyArray<readonly [string, string]>, stream: ByteBody, bodyTimeoutMs: number): Promise<DecodedBody> {
  const encoding = contentEncodingOf(headers);
  if (encoding === null || encoding === 'identity') {
    const body = await readBodyWithTimeout(stream, bodyTimeoutMs);
    return { headers: [...headers], body };
  }
  const raw = await readBodyWithTimeout(stream, bodyTimeoutMs);
  const decompressed = await decompressBody(encoding, raw);
  if (decompressed === null) {
    // 不支持的编码：原样透传且保留 content-encoding 头（response_processor.rs:122-124）。
    return { headers: [...headers], body: raw };
  }
  return { headers: stripEntityHeaders(headers), body: decompressed };
}

/** 整包读取，带可禁用（0 = 不限）的超时与硬上限。 */
export async function readBodyWithTimeout(stream: ByteBody, timeoutMs: number, limitBytes: number = MAX_RESPONSE_BODY_BYTES): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  const read = async (): Promise<void> => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      total += value.length;
      if (total > limitBytes) {
        throw new DecompressError(`响应体超过 ${limitBytes} 字节上限`, true);
      }
      chunks.push(Buffer.from(value));
    }
  };
  if (timeoutMs > 0) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new DecompressError(`响应体读取超时：${Math.round(timeoutMs / 1000)}s（上游发完响应头后 body 未到达）`, false)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
      await reader.cancel().catch(() => undefined);
    }
  } else {
    try {
      await read();
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }
  return concatChunks(chunks);
}

/**
 * is_sse_response（response_processor.rs:153-159）：上游标了 text/event-stream 就是
 * 流；客户端要流、上游 2xx 却完全没有 Content-Type 时也按流。
 */
export function isSseResponse(contentType: string | null, status: number, requestWantsStream: boolean): boolean {
  if (contentType !== null && contentType.toLowerCase().includes('text/event-stream')) return true;
  return requestWantsStream && status >= 200 && status < 300 && contentType === null;
}

// ---------------------------------------------------------------------------
// 内置用量收集器（native 透传路径；create_usage_collector 的 TS 等价）
// ---------------------------------------------------------------------------

interface RawUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

function pickNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** 从任意 JSON 里挖 usage 对象（顶层 / .response / .message 事件负载——
 * Anthropic message_start 的 usage 挂在 message.usage 下）。 */
function extractUsageObject(json: unknown): RawUsage | undefined {
  if (json === null || typeof json !== 'object') return undefined;
  const record = json as Record<string, unknown>;
  const usage = record['usage'];
  if (usage !== null && typeof usage === 'object') return usageFromShape(usage as Record<string, unknown>);
  for (const nestedKey of ['response', 'message']) {
    const nested = record[nestedKey];
    if (nested !== null && typeof nested === 'object') {
      const nestedUsage = (nested as Record<string, unknown>)['usage'];
      if (nestedUsage !== null && typeof nestedUsage === 'object') return usageFromShape(nestedUsage as Record<string, unknown>);
    }
  }
  return undefined;
}

/** 三大家族字段归一（Anthropic / OpenAI Chat / Responses）。 */
function usageFromShape(usage: Record<string, unknown>): RawUsage {
  const sample: RawUsage = {};
  const inputTokens = pickNumber(usage['input_tokens']) ?? pickNumber(usage['prompt_tokens']);
  if (inputTokens !== undefined) sample.inputTokens = inputTokens;
  const outputTokens = pickNumber(usage['output_tokens']) ?? pickNumber(usage['completion_tokens']);
  if (outputTokens !== undefined) sample.outputTokens = outputTokens;
  const cacheDetails = usage['prompt_tokens_details'];
  const inputDetails = usage['input_tokens_details'];
  const cacheRead = pickNumber(usage['cache_read_input_tokens'])
    ?? (cacheDetails !== null && typeof cacheDetails === 'object' ? pickNumber((cacheDetails as Record<string, unknown>)['cached_tokens']) : undefined)
    ?? (inputDetails !== null && typeof inputDetails === 'object' ? pickNumber((inputDetails as Record<string, unknown>)['cached_tokens']) : undefined);
  if (cacheRead !== undefined) sample.cacheReadTokens = cacheRead;
  const cacheCreation = pickNumber(usage['cache_creation_input_tokens']);
  if (cacheCreation !== undefined) sample.cacheCreationTokens = cacheCreation;
  return sample;
}

function mergeUsage(target: UsageSample, incoming: RawUsage): void {
  if (incoming.inputTokens !== undefined) target.inputTokens = incoming.inputTokens;
  if (incoming.outputTokens !== undefined) target.outputTokens = incoming.outputTokens;
  if (incoming.cacheReadTokens !== undefined) target.cacheReadTokens = incoming.cacheReadTokens;
  if (incoming.cacheCreationTokens !== undefined) target.cacheCreationTokens = incoming.cacheCreationTokens;
}

/** 整包 JSON 用量抽取（response_processor.rs:277-285 非流式分支）。 */
export function extractUsageFromJson(json: unknown): UsageSample | undefined {
  const usage = extractUsageObject(json);
  if (usage === undefined) return undefined;
  const sample: UsageSample = {};
  mergeUsage(sample, usage);
  return Object.keys(sample).length > 0 ? sample : undefined;
}

export interface NativeUsageCollector {
  /** 流结束/出错后必然 settle（中途断开时以当前累计值兑现）。 */
  usagePromise: Promise<UsageSample | undefined>;
}

/**
 * 流式透传的用量旁路收集器（create_usage_collector 语义）：在每个 SSE 事件块里找
 * usage 并合并；首个事件块到达即记 firstTokenMs（相对请求起点）。压缩流无法解析
 * ——调用方应跳过收集（response_processor.rs:177-185 的警告语义）。解析绝不阻塞
 * 透传：失败只影响统计，不影响响应字节。
 * until：客户端断开信号。tee 源只在全部分支取消时才取消——客户端断开只 cancel
 * 客户端分支，必须同时取消旁路分支，否则收集器会继续拉上游、上游跑到自然结束
 * （白耗带宽与计费 token）。取消后以已收集到的部分用量兑现。
 */
export function collectUsageFromSseStream(stream: ByteBody, startedAtMs: number, until?: AbortSignal | undefined): NativeUsageCollector {
  if (until) {
    const stop = (): void => {
      try { void stream.cancel().catch(() => undefined); } catch { /* 已被消费或锁定 */ }
    };
    if (until.aborted) stop();
    else until.addEventListener('abort', stop, { once: true });
  }
  const sample: UsageSample = {};
  let sawFirstToken = false;
  let settled = false;
  const promise = new Promise<UsageSample | undefined>(resolve => {
    const finish = (): void => {
      if (settled) return;
      settled = true;
      const hasTokens = sample.inputTokens !== undefined || sample.outputTokens !== undefined || sample.cacheReadTokens !== undefined || sample.cacheCreationTokens !== undefined;
      resolve(hasTokens || sample.firstTokenMs !== undefined ? sample : undefined);
    };
    void (async () => {
      try {
        for await (const block of sseBlocks(stream)) {
          if (!sawFirstToken) {
            sawFirstToken = true;
            sample.firstTokenMs = Date.now() - startedAtMs;
          }
          for (const rawLine of splitBlockLines(block)) {
            const data = stripSseField(rawLine, 'data');
            if (data === null || data === '[DONE]') continue;
            try {
              const json: unknown = JSON.parse(data);
              const usage = extractUsageObject(json);
              if (usage !== undefined) mergeUsage(sample, usage);
            } catch {
              // 非 JSON 的 data 行（注释/心跳）：跳过。
            }
          }
        }
        finish();
      } catch {
        // 流中途出错：以已收集到的部分兑现。
        finish();
      }
    })();
  });
  return { usagePromise: promise };
}

/** 事件块切行（块内不会再出现跨行结束符歧义，直接按 \r\n|\n|\r 切）。 */
function splitBlockLines(block: string): string[] {
  return block.split(/\r\n|\n|\r/);
}

/** 用量样本补挂引擎测得的 TTFB（usage.firstTokenMs 由引擎计时后随样本落库）。 */
export function withFirstToken(sample: UsageSample | undefined, firstTokenMs: number | undefined): UsageSample | undefined {
  if (sample === undefined) {
    return firstTokenMs === undefined ? undefined : { firstTokenMs };
  }
  if (sample.firstTokenMs === undefined && firstTokenMs !== undefined) {
    return { ...sample, firstTokenMs };
  }
  return sample;
}
