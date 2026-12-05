/**
 * SSE 用量旁路收集器（对应 cc-switch response_processor.rs:213-215 的
 * create_usage_collector 语义）。
 *
 * 与协议适配器的唯一数据出口：转换器在消费上游 SSE 时把每个 data JSON
 * 事件同步喂给 collector（pushEvent），流终止（完成 / 出错 / 被取消）时
 * 调 finish()；usagePromise 由引擎 await 后经 onRequestLog 落库。
 * 非流式路径直接用 parseNonStreaming 从整包 JSON 提取。
 *
 * 全 0 / 无 usage 时 resolve undefined（等价于 parser.rs 的
 * has_billable_tokens 闸门——上游省略 usage 时转换器合成的空终止事件
 * 不落库）。
 */
import type { UpstreamFormat, UsageSample } from '../transform/types.js';
import {
  AnthropicStreamUsageAccumulator,
  parseCodexResponseAuto,
  parseCodexStreamEventsAuto as parseCodexStreamEventsAutoImpl,
  parseClaudeResponse,
  parseClaudeStreamEvents,
  parseConvertedClaudeStreamEvents,
  parseGeminiResponse,
  parseGeminiStreamChunks,
  parseCodexResponse,
  parseOpenAiResponse,
  parseOpenAiStreamEvents,
  toUsageSample,
} from './parser.js';
import { asRecord, field } from '../transform/types.js';

/** 非流式整包 JSON 的用量提取（按上游线格式分派）。 */
export function parseNonStreaming(upstream: UpstreamFormat, body: unknown): UsageSample | undefined {
  switch (upstream) {
    case 'anthropic':
      return toUsageSample(parseClaudeResponse(body));
    case 'openai_chat':
      // Chat 上游对 Codex（Responses 入站）与 Claude（Anthropic 入站）同形：
      // prompt_tokens / completion_tokens，auto 兜底 input_tokens 形态。
      return toUsageSample(parseOpenAiResponse(body) ?? parseCodexResponse(body));
    case 'openai_responses':
      // 二期（Responses 上游）；复用 Codex 解析的 auto 形态。
      return toUsageSample(parseCodexResponseAuto(body));
    case 'gemini_native':
      return toUsageSample(parseGeminiResponse(body));
    default:
      return undefined;
  }
}

/** 批量事件序列的用量提取（测试与 JSON fallback 路径）。 */
export function parseStreamEvents(upstream: UpstreamFormat, events: readonly unknown[], converted = false): UsageSample | undefined {
  switch (upstream) {
    case 'anthropic':
      return toUsageSample(converted ? parseConvertedClaudeStreamEvents(events) : parseClaudeStreamEvents(events));
    case 'openai_chat':
      return toUsageSample(parseOpenAiStreamEvents(events) ?? parseCodexStreamEventsAuto(events));
    case 'openai_responses':
      return toUsageSample(parseCodexStreamEventsAuto(events));
    case 'gemini_native':
      return toUsageSample(parseGeminiStreamChunks(events));
    default:
      return undefined;
  }
}

function parseCodexStreamEventsAuto(events: readonly unknown[]): ReturnType<typeof parseCodexResponseAuto> {
  return parseCodexStreamEventsAutoImpl(events);
}

/**
 * SseUsageCollector：增量收集 + 终值 promise。
 * usagePromise 永不悬挂：finish() 幂等，转换器在流终止的 finally 中调用。
 */
export class SseUsageCollector {
  readonly promise: Promise<UsageSample | undefined>;
  private upstream: UpstreamFormat;
  private anthropicAccumulator: AnthropicStreamUsageAccumulator | undefined;
  private latestChatChunkWithUsage: unknown | undefined;
  private latestResponsesCompleted: unknown | undefined;
  private latestOpenAiEventWithUsage: unknown | undefined;
  private geminiChunks: unknown[] = [];
  private settled = false;
  private resolvePromise!: (sample: UsageSample | undefined) => void;

  constructor(upstream: UpstreamFormat) {
    this.upstream = upstream;
    if (upstream === 'anthropic') {
      this.anthropicAccumulator = new AnthropicStreamUsageAccumulator();
    }
    this.promise = new Promise<UsageSample | undefined>(resolve => {
      this.resolvePromise = resolve;
    });
  }

  /** 每个上游 SSE data JSON（或非流式整包）到达时调用；同步、无 I/O。 */
  pushEvent(data: unknown): void {
    if (this.settled) return;
    switch (this.upstream) {
      case 'anthropic': {
        this.anthropicAccumulator?.push(data);
        return;
      }
      case 'openai_chat': {
        const usage = field(data, 'usage');
        if (usage !== undefined && usage !== null) this.latestOpenAiEventWithUsage = data;
        return;
      }
      case 'openai_responses': {
        if (field(data, 'type') === 'response.completed') {
          this.latestResponsesCompleted = field(data, 'response');
        } else if (asRecord(field(data, 'usage')) !== undefined) {
          // Images 流式（usage 挂事件顶层）兜底。
          this.latestOpenAiEventWithUsage = data;
        }
        return;
      }
      case 'gemini_native': {
        if (field(data, 'usageMetadata') !== undefined) this.geminiChunks.push(data);
        return;
      }
      default:
        return;
    }
  }

  /** 流终止（完成/错误/取消）时调用；幂等，之后 pushEvent 不再生效。 */
  finish(): void {
    if (this.settled) return;
    this.settled = true;
    this.resolvePromise(this.collect());
  }

  private collect(): UsageSample | undefined {
    switch (this.upstream) {
      case 'anthropic':
        return toUsageSample(this.anthropicAccumulator?.finish());
      case 'openai_chat':
        return toUsageSample(
          this.latestOpenAiEventWithUsage !== undefined ? parseOpenAiResponse(this.latestOpenAiEventWithUsage) : undefined,
        );
      case 'openai_responses':
        if (this.latestResponsesCompleted !== undefined) return toUsageSample(parseCodexResponseAuto(this.latestResponsesCompleted));
        if (this.latestOpenAiEventWithUsage !== undefined) return toUsageSample(parseCodexResponse(this.latestOpenAiEventWithUsage));
        return undefined;
      case 'gemini_native':
        return toUsageSample(parseGeminiStreamChunks(this.geminiChunks));
      default:
        return undefined;
    }
  }
}

/** parseOpenAiResponse 的返回类型别名引用（保持 import 面完整）。 */
export type { ParsedUsage } from './parser.js';
