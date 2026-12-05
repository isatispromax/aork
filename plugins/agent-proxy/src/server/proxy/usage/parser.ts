/**
 * 四协议用量解析（cc-switch src-tauri/src/proxy/usage/parser.rs 的移植）。
 *
 * 支持从非流式整包 JSON 与流式 SSE 事件序列中提取 token 用量：
 * - Anthropic Messages（非流式 / 流式 / 本地转换层生成的流式）
 * - OpenAI Chat Completions（非流式 / 流式，含 data envelope 解包）
 * - Codex Responses（非流式 / 流式 auto：Responses / Images / Chat 三形态）
 * - Gemini（非流式 / 流式，数字与 Vertex 字符串两种 token 计数形态）
 *
 * 缓存字段的「存在且非 0」链语义（parser.rs:13-41）逐环保留：显式 0 按
 * 未上报处理继续向后找（#8041 部分中转把靠前字段硬编码为桩 0）。
 */
import type { UsageSample } from '../transform/types.js';
import { chatCompletionBody, asNumber, asRecord, asString, field, pointer } from '../transform/types.js';

/** 解析产物（parser.rs TokenUsage 的 aork 投影；model/messageId 供引擎日志扩展）。 */
export interface ParsedUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** 1 小时 TTL 缓存写入（cache_creation 的子集；aork 落库暂不单列）。 */
  cacheCreation1hTokens: number;
  model?: string | undefined;
  messageId?: string | undefined;
}

/** has_billable_tokens：全 0 usage 不计费（流式合成终止事件的空行防护）。 */
export function hasBillableTokens(usage: ParsedUsage): boolean {
  return (
    usage.inputTokens > 0 ||
    usage.outputTokens > 0 ||
    usage.cacheReadTokens > 0 ||
    usage.cacheCreationTokens > 0
  );
}

function toUsageSample(usage: ParsedUsage | undefined): UsageSample | undefined {
  if (usage === undefined) return undefined;
  const sample: UsageSample = {};
  if (usage.inputTokens > 0) sample.inputTokens = usage.inputTokens;
  if (usage.outputTokens > 0) sample.outputTokens = usage.outputTokens;
  if (usage.cacheReadTokens > 0) sample.cacheReadTokens = usage.cacheReadTokens;
  if (usage.cacheCreationTokens > 0) sample.cacheCreationTokens = usage.cacheCreationTokens;
  return sample;
}

/** UsageSample 快捷出口（供 SseUsageCollector）。 */
export { toUsageSample };

function responseId(body: unknown, fieldName: string): string | undefined {
  const record = asRecord(body);
  if (record === undefined) return undefined;
  const id = asString(record[fieldName]);
  return id !== undefined && id.length > 0 ? id : undefined;
}

function providedNonzero(value: unknown): number | undefined {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  return n !== undefined && n > 0 ? n : undefined;
}

// ---------------------------------------------------------------------------
// 通用字段链（parser.rs:13-41）
// ---------------------------------------------------------------------------

/** openai_cache_read_tokens：四环「存在且非 0」链。 */
export function openAiCacheReadTokens(usage: unknown): number {
  const record = asRecord(usage);
  if (!record) return 0;
  return (
    providedNonzero(record['cache_read_input_tokens']) ??
    providedNonzero(pointer(record, '/input_tokens_details/cached_tokens')) ??
    providedNonzero(pointer(record, '/prompt_tokens_details/cached_tokens')) ??
    // DeepSeek Chat 文档化缓存命中字段，末位兜底（prompt_tokens 已含命中+未命中）。
    providedNonzero(record['prompt_cache_hit_tokens']) ??
    0
  );
}

/** openai_cache_write_tokens。 */
export function openAiCacheWriteTokens(usage: unknown): number {
  const record = asRecord(usage);
  if (!record) return 0;
  return (
    providedNonzero(record['cache_creation_input_tokens']) ??
    providedNonzero(pointer(record, '/input_tokens_details/cache_write_tokens')) ??
    providedNonzero(pointer(record, '/prompt_tokens_details/cache_write_tokens')) ??
    0
  );
}

/** claude_cache_creation_1h_tokens。 */
export function claudeCacheCreation1hTokens(usage: unknown): number {
  const value = pointer(usage, '/cache_creation/ephemeral_1h_input_tokens');
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

// ---------------------------------------------------------------------------
// Anthropic
// ---------------------------------------------------------------------------

/** from_claude_response：Claude API 非流式响应。 */
export function parseClaudeResponse(body: unknown): ParsedUsage | undefined {
  const usage = field(body, 'usage');
  const usageRecord = asRecord(usage);
  if (!usageRecord) return undefined;
  const inputTokens = asNumber(usageRecord['input_tokens']);
  const outputTokens = asNumber(usageRecord['output_tokens']);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const record = asRecord(body);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: asNumber(usageRecord['cache_read_input_tokens']) ?? 0,
    cacheCreationTokens: asNumber(usageRecord['cache_creation_input_tokens']) ?? 0,
    cacheCreation1hTokens: claudeCacheCreation1hTokens(usageRecord),
    model: record === undefined ? undefined : asString(record['model']),
    messageId: responseId(record, 'id'),
  };
}

/**
 * from_claude_stream_events 的增量状态机（语义与批量版逐条对齐）：
 * - message_start：model/id/input/cache
 * - message_delta：output + 「更小的正数 delta input 采纳」修正逻辑
 */
export class AnthropicStreamUsageAccumulator {
  private usage: ParsedUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    cacheCreation1hTokens: 0,
  };
  private model?: string | undefined;
  private messageId?: string | undefined;
  private inputFromDelta = false;
  private settled = false;

  push(event: unknown): void {
    if (this.settled) return;
    const eventType = asString(field(event, 'type'));
    if (eventType === 'message_start') {
      const message = field(event, 'message');
      if (asRecord(message)) {
        if (this.model === undefined) this.model = asString(field(message, 'model'));
        if (this.messageId === undefined) this.messageId = responseId(message, 'id');
      }
      const msgUsage = asRecord(field(message, 'usage'));
      if (msgUsage) {
        const input = asNumber(msgUsage['input_tokens']);
        if (input !== undefined) this.usage.inputTokens = input;
        this.usage.cacheReadTokens = asNumber(msgUsage['cache_read_input_tokens']) ?? 0;
        this.usage.cacheCreationTokens = asNumber(msgUsage['cache_creation_input_tokens']) ?? 0;
        this.usage.cacheCreation1hTokens = claudeCacheCreation1hTokens(msgUsage);
      }
      return;
    }
    if (eventType === 'message_delta') {
      const deltaUsage = asRecord(field(event, 'usage'));
      if (!deltaUsage) return;
      const output = asNumber(deltaUsage['output_tokens']);
      if (output !== undefined) this.usage.outputTokens = output;

      const deltaInput = asNumber(deltaUsage['input_tokens']);
      const deltaCacheRead = asNumber(deltaUsage['cache_read_input_tokens']);
      const deltaCacheCreation = asNumber(deltaUsage['cache_creation_input_tokens']);

      // 部分 Anthropic-compatible SSE provider 在 message_start 报完整上下文，
      // 在 message_delta 报修正后的 fresh input：更小的正数 delta input 时采用，
      // 同块缓存计数一并同步；delta 缺缓存字段时保留 start 的值。
      if (deltaInput !== undefined) {
        const shouldUseDeltaInput =
          deltaInput > 0 &&
          (this.usage.inputTokens === 0 || deltaInput < this.usage.inputTokens || (this.inputFromDelta && deltaInput <= this.usage.inputTokens));
        if (shouldUseDeltaInput) {
          this.usage.inputTokens = deltaInput;
          this.inputFromDelta = true;
          if (deltaCacheRead !== undefined) this.usage.cacheReadTokens = deltaCacheRead;
          if (deltaCacheCreation !== undefined) {
            this.usage.cacheCreationTokens = deltaCacheCreation;
            this.usage.cacheCreation1hTokens = claudeCacheCreation1hTokens(deltaUsage);
          }
        }
      }
      if (this.usage.cacheReadTokens === 0 && deltaCacheRead !== undefined) {
        this.usage.cacheReadTokens = deltaCacheRead;
      }
      if (this.usage.cacheCreationTokens === 0 && deltaCacheCreation !== undefined) {
        this.usage.cacheCreationTokens = deltaCacheCreation;
        this.usage.cacheCreation1hTokens = claudeCacheCreation1hTokens(deltaUsage);
      }
    }
  }

  /** finish：仅当产生任一计费维度 token 时返回样本（含全缓存命中场景）。 */
  finish(): ParsedUsage | undefined {
    this.settled = true;
    if (!hasBillableTokens(this.usage)) return undefined;
    return { ...this.usage, model: this.model, messageId: this.messageId };
  }
}

/** from_claude_stream_events：Claude API 流式响应（批量版）。 */
export function parseClaudeStreamEvents(events: readonly unknown[]): ParsedUsage | undefined {
  const accumulator = new AnthropicStreamUsageAccumulator();
  for (const event of events) accumulator.push(event);
  return accumulator.finish();
}

/**
 * from_converted_claude_stream_events：本地转换层生成的 Claude SSE 解析。
 * 转换层的 message_delta.usage 是整次请求的最终快照（比首帧权威）：
 * 以最后一个带 input_tokens 的 message_delta 为准覆盖 input/cache_read/output。
 */
export function parseConvertedClaudeStreamEvents(events: readonly unknown[]): ParsedUsage | undefined {
  const usage = parseClaudeStreamEvents(events);
  if (usage === undefined) return undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (asString(field(event, 'type')) !== 'message_delta') continue;
    const finalUsage = asRecord(field(event, 'usage'));
    if (!finalUsage || asNumber(finalUsage['input_tokens']) === undefined) continue;
    const read = (key: string): number | undefined => asNumber(finalUsage[key]);
    usage.inputTokens = read('input_tokens') ?? 0;
    usage.cacheReadTokens = read('cache_read_input_tokens') ?? 0;
    const output = read('output_tokens');
    if (output !== undefined) usage.outputTokens = output;
    break;
  }
  return hasBillableTokens(usage) ? usage : undefined;
}

// ---------------------------------------------------------------------------
// Codex / OpenAI Chat
// ---------------------------------------------------------------------------

/** from_codex_response：Codex Responses API 非流式（input/output_tokens 必填）。 */
export function parseCodexResponse(body: unknown): ParsedUsage | undefined {
  const usage = asRecord(field(body, 'usage'));
  if (!usage) return undefined;
  const inputTokens = asNumber(usage['input_tokens']);
  const outputTokens = asNumber(usage['output_tokens']);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const record = asRecord(body);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: openAiCacheReadTokens(usage),
    cacheCreationTokens: openAiCacheWriteTokens(usage),
    cacheCreation1hTokens: 0,
    model: record === undefined ? undefined : asString(record['model']),
    messageId: responseId(record, 'id'),
  };
}

/** from_openai_response：OpenAI Chat 非流式（prompt/completion_tokens，data envelope 解包）。 */
export function parseOpenAiResponse(body: unknown): ParsedUsage | undefined {
  const unwrapped = chatCompletionBody(body);
  const usage = asRecord(field(unwrapped, 'usage'));
  if (!usage) return undefined;
  const promptTokens = asNumber(usage['prompt_tokens']);
  const completionTokens = asNumber(usage['completion_tokens']);
  if (promptTokens === undefined || completionTokens === undefined) return undefined;
  const record = asRecord(unwrapped);
  return {
    inputTokens: promptTokens,
    outputTokens: completionTokens,
    cacheReadTokens: openAiCacheReadTokens(usage),
    cacheCreationTokens: openAiCacheWriteTokens(usage),
    cacheCreation1hTokens: 0,
    model: record === undefined ? undefined : asString(record['model']),
    messageId: responseId(record, 'id'),
  };
}

/** from_codex_response_auto：自动识别 OpenAI（prompt_tokens）/ Codex（input_tokens）形态。 */
export function parseCodexResponseAuto(body: unknown): ParsedUsage | undefined {
  const unwrapped = chatCompletionBody(body);
  const usage = asRecord(field(unwrapped, 'usage'));
  if (!usage) return undefined;
  if (usage['prompt_tokens'] !== undefined) return parseOpenAiResponse(unwrapped);
  if (usage['input_tokens'] !== undefined) return parseCodexResponse(unwrapped);
  return undefined;
}

/** from_openai_stream_events：OpenAI 流式（最后一个含 usage 的 chunk）。 */
export function parseOpenAiStreamEvents(events: readonly unknown[]): ParsedUsage | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    const usage = field(event, 'usage');
    if (usage === undefined || usage === null) continue;
    const parsed = parseOpenAiResponse(event);
    if (parsed === undefined) continue;
    if (parsed.messageId === undefined) {
      for (const chunk of events) {
        const id = responseId(asRecord(chunk), 'id');
        if (id !== undefined) {
          parsed.messageId = id;
          break;
        }
      }
    }
    return parsed;
  }
  return undefined;
}

/** from_codex_stream_events_auto：Responses completed → Images 顶层 usage → OpenAI 流式。 */
export function parseCodexStreamEventsAuto(events: readonly unknown[]): ParsedUsage | undefined {
  for (const event of events) {
    if (asString(field(event, 'type')) === 'response.completed') {
      const response = field(event, 'response');
      if (response !== undefined) return parseCodexResponseAuto(response);
    }
  }
  // Images API 流式：usage 直接挂事件顶层，倒序取最后一个可解析事件。
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (pointer(event, '/usage/input_tokens') === undefined) continue;
    const parsed = parseCodexResponse(event);
    if (parsed !== undefined) return parsed;
  }
  return parseOpenAiStreamEvents(events);
}

// ---------------------------------------------------------------------------
// Gemini
// ---------------------------------------------------------------------------

/** gemini_token_count：数字与 Vertex 的 int64→string 两种形态都认。 */
function geminiTokenCount(value: unknown): number | undefined {
  const n = asNumber(value);
  if (n !== undefined) return n;
  const text = asString(value)?.trim();
  if (text === undefined || text.length === 0) return undefined;
  const parsed = Number.parseInt(text, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** from_gemini_response：Gemini 非流式（output = total − prompt，含 thoughts）。 */
export function parseGeminiResponse(body: unknown): ParsedUsage | undefined {
  const usage = asRecord(field(body, 'usageMetadata'));
  if (!usage) return undefined;
  const promptTokens = geminiTokenCount(usage['promptTokenCount']);
  const totalTokens = geminiTokenCount(usage['totalTokenCount']);
  if (promptTokens === undefined || totalTokens === undefined) return undefined;
  const record = asRecord(body);
  return {
    inputTokens: promptTokens,
    outputTokens: Math.max(0, totalTokens - promptTokens),
    cacheReadTokens: geminiTokenCount(usage['cachedContentTokenCount']) ?? 0,
    cacheCreationTokens: 0,
    cacheCreation1hTokens: 0,
    model: record === undefined ? undefined : asString(record['modelVersion']),
    messageId: responseId(record, 'responseId'),
  };
}

/** from_gemini_stream_chunks：流式（后帧覆盖计数，model/responseId 取首个非空）。 */
export function parseGeminiStreamChunks(chunks: readonly unknown[]): ParsedUsage | undefined {
  let totalInput = 0;
  let totalTokens = 0;
  let totalCacheRead = 0;
  let model: string | undefined;
  let messageId: string | undefined;

  for (const chunk of chunks) {
    const usage = asRecord(field(chunk, 'usageMetadata'));
    if (usage) {
      totalInput = geminiTokenCount(usage['promptTokenCount']) ?? 0;
      totalTokens = geminiTokenCount(usage['totalTokenCount']) ?? 0;
      totalCacheRead = geminiTokenCount(usage['cachedContentTokenCount']) ?? 0;
    }
    if (model === undefined) model = asString(field(chunk, 'modelVersion')) ?? undefined;
    if (messageId === undefined) messageId = responseId(asRecord(chunk), 'responseId');
  }

  const totalOutput = Math.max(0, totalTokens - totalInput);
  if (totalInput <= 0 && totalOutput <= 0) return undefined;
  return {
    inputTokens: totalInput,
    outputTokens: totalOutput,
    cacheReadTokens: totalCacheRead,
    cacheCreationTokens: 0,
    cacheCreation1hTokens: 0,
    model,
    messageId,
  };
}
