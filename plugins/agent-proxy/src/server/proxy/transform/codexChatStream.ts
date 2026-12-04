/**
 * OpenAI Chat Completions SSE → OpenAI Responses SSE 流式转换。
 * cc-switch src-tauri/src/proxy/providers/streaming_codex_chat.rs 的移植：
 * ChatToResponsesState 状态机（reasoning/text/tool 三类 item 的生命周期、
 * inline <think> 剥离、无 index 的畸形 tool call 归并、缺名 tool call 丢弃
 * 判据 #4341、压缩回合收口、usage 旁路），输出信封与
 * codexAnthropicStream 共用（codex_responses_sse 语义）。
 */
import type { SseUsageCollector } from '../usage/collect.js';
import {
  InlineThinkSplitter,
  SseBuffer,
  asArray,
  asNumber,
  asRecord,
  asString,
  canonicalizeToolArgumentsStr,
  chatContentSegments,
  compactionIncompleteReason,
  compactionOutputItem,
  customToolCallInputDelta,
  customToolCallInputDone,
  extractReasoningFieldText,
  field,
  functionCallArgumentsDelta,
  functionCallArgumentsDone,
  messageClose,
  messageItemAdded,
  messageContentPartAdded,
  outputItemAdded,
  outputItemDone,
  outputTextDelta,
  reasoningClose,
  reasoningItemAdded,
  reasoningSummaryPartAdded,
  reasoningSummaryTextDelta,
  responseCompleted,
  responseCreated,
  responseFailed,
  responseInProgress,
  responseIncomplete,
  stripSseField,
  summaryFromOutputItems,
  toolCallExtraContent,
} from './types.js';
import {
  CodexToolContext,
  chatErrorToResponseError,
  chatReasoningItemId,
  chatUsageToResponsesUsage,
  customToolInputFromChatArguments,
  responseIdFromChatId,
  responseMessageItemId,
  responseStatusFromFinishReason,
  responseToolCallItemFromChatName,
  responseToolCallItemIdFromChatName,
} from './codexChat.js';

interface TextItemState {
  outputIndex: number | undefined;
  itemId: string;
  text: string;
  added: boolean;
  done: boolean;
}

interface ReasoningItemState {
  outputIndex: number | undefined;
  itemId: string;
  text: string;
  added: boolean;
  done: boolean;
}

interface ToolCallState {
  outputIndex: number | undefined;
  itemId: string;
  callId: string;
  name: string;
  arguments: string;
  reasoningContent: string;
  extraContent: unknown | undefined;
  added: boolean;
  done: boolean;
}

/** ChatToResponsesState（streaming_codex_chat.rs:58-762）。 */
class ChatToResponsesState {
  private responseStarted = false;
  private completed = false;
  private responseId = 'resp_ccswitch';
  private model = '';
  private createdAt = 0;
  private nextOutputIndexValue = 0;
  private readonly text: TextItemState = { outputIndex: undefined, itemId: '', text: '', added: false, done: false };
  private readonly reasoning: ReasoningItemState = { outputIndex: undefined, itemId: '', text: '', added: false, done: false };
  private readonly inlineThink = new InlineThinkSplitter();
  /** key 有序迭代保证 flush 顺序（对应 Rust BTreeMap）。 */
  private readonly tools = new Map<number, ToolCallState>();
  private nextToolIndexToAdd = 0;
  private readonly outputItems: Array<{ index: number; item: unknown }> = [];
  private latestUsage: Record<string, unknown> | undefined;
  private finishReason: string | undefined;
  private readonly toolContext: CodexToolContext;
  private droppedToolCalls = 0;

  constructor(toolContext: CodexToolContext) {
    this.toolContext = toolContext;
  }

  /** handle_chat_chunk：单个 Chat chunk → Responses SSE 事件序列。 */
  *handleChatChunk(chunk: unknown): Generator<Uint8Array> {
    const record = asRecord(chunk);
    if (record === undefined) return;

    const id = asString(record['id']);
    if (id !== undefined) this.responseId = responseIdFromChatId(id);
    const model = asString(record['model']);
    if (model !== undefined && model.length > 0) this.model = model;
    const created = asNumber(record['created']);
    if (created !== undefined) this.createdAt = created;

    yield* this.ensureResponseStarted();

    const usage = record['usage'];
    if (usage !== undefined && usage !== null && asRecord(usage) !== undefined) {
      this.latestUsage = chatUsageToResponsesUsage(usage);
    }

    const choices = asArray(record['choices']);
    const choice = asRecord(choices?.[0]);
    if (choice === undefined) return;

    const delta = asRecord(choice['delta']);
    if (delta !== undefined) {
      const reasoning = extractReasoningFieldText(delta);
      if (reasoning !== undefined) {
        yield* this.pushReasoningDelta(reasoning);
        this.appendReasoningToActiveTools(reasoning);
      }

      // content 可能是分段数组（Mistral thinking/text 段交替，#9902）。
      for (const segment of chatContentSegments(delta['content'])) {
        if (segment.kind === 'thinking') {
          yield* this.pushReasoningDelta(segment.text);
          this.appendReasoningToActiveTools(segment.text);
        } else {
          yield* this.pushContentDelta(segment.text);
        }
      }

      const toolCalls = asArray(delta['tool_calls']);
      if (toolCalls !== undefined) {
        // 工具调用边界：冲刷 inline think 残留并收尾 reasoning。
        yield* this.flushInlineThinkAtBoundary();
        const reasoningForToolCall = this.currentReasoningText();
        yield* this.finalizeReasoning();
        for (const toolCall of toolCalls) {
          yield* this.pushToolCallDelta(toolCall, reasoningForToolCall);
        }
      }
    }

    const finishReason = asString(choice['finish_reason']);
    if (finishReason !== undefined) this.finishReason = finishReason;
  }

  private *pushContentDelta(delta: string): Generator<Uint8Array> {
    const [thinking, text] = this.inlineThink.push(delta);
    yield* this.emitInlineThinkParts(thinking, text);
  }

  private *flushInlineThinkAtBoundary(): Generator<Uint8Array> {
    const [thinking, text] = this.inlineThink.flush();
    yield* this.emitInlineThinkParts(thinking, text);
  }

  private *emitInlineThinkParts(
    thinking: string | undefined,
    text: string | undefined,
  ): Generator<Uint8Array> {
    if (thinking !== undefined) yield* this.pushReasoningDelta(thinking);
    if (text !== undefined) {
      yield* this.finalizeReasoning();
      yield* this.pushTextDelta(text);
    }
  }

  private *ensureResponseStarted(): Generator<Uint8Array> {
    if (this.responseStarted) return;
    this.responseStarted = true;
    const response = this.baseResponse('in_progress', []);
    yield responseCreated(response);
    yield responseInProgress(response);
  }

  private *pushReasoningDelta(delta: string): Generator<Uint8Array> {
    if (!this.reasoning.added) {
      const outputIndex = this.nextOutputIndex();
      const itemId = chatReasoningItemId(this.responseId, outputIndex);
      this.reasoning.outputIndex = outputIndex;
      this.reasoning.itemId = itemId;
      this.reasoning.added = true;
      yield reasoningItemAdded(outputIndex, itemId);
      yield reasoningSummaryPartAdded(outputIndex, itemId);
    }
    this.reasoning.text += delta;
    const outputIndex = this.reasoning.outputIndex ?? 0;
    yield reasoningSummaryTextDelta(outputIndex, this.reasoning.itemId, delta);
  }

  private *pushTextDelta(delta: string): Generator<Uint8Array> {
    if (!this.text.added) {
      const outputIndex = this.nextOutputIndex();
      const itemId = responseMessageItemId(this.responseId);
      this.text.outputIndex = outputIndex;
      this.text.itemId = itemId;
      this.text.added = true;
      yield messageItemAdded(outputIndex, itemId);
      yield messageContentPartAdded(outputIndex, itemId);
    }
    this.text.text += delta;
    const outputIndex = this.text.outputIndex ?? 0;
    yield outputTextDelta(outputIndex, this.text.itemId, delta);
  }

  private currentReasoningText(): string | undefined {
    const trimmed = this.reasoning.text.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  /**
   * resolve_tool_key_without_index：index 缺省时只在新调用可确证（新 id）时
   * 分配新 key，其余并入最后一个已知 key（宁可坍缩也不炸开续帧）。
   */
  private resolveToolKeyWithoutIndex(toolCall: unknown): number {
    const keys = [...this.tools.keys()];
    const lastKey = keys.length > 0 ? keys[keys.length - 1] : undefined;
    const id = asString(field(toolCall, 'id'));
    if (id === undefined || id.length === 0) return lastKey ?? 0;
    for (const [key, state] of this.tools) {
      if (state.callId === id) return key;
    }
    return lastKey === undefined ? 0 : lastKey + 1;
  }

  private *pushToolCallDelta(toolCall: unknown, reasoning: string | undefined): Generator<Uint8Array> {
    const record = asRecord(toolCall);
    if (record === undefined) return;
    const chatIndex = asNumber(record['index']) ?? this.resolveToolKeyWithoutIndex(record);
    const idDelta = asString(record['id']);
    const func = asRecord(record['function']);
    const nameDelta = func === undefined ? undefined : asString(func['name']);
    const argsDelta = func === undefined ? '' : asString(func['arguments']) ?? '';

    let state = this.tools.get(chatIndex);
    if (state === undefined) {
      state = {
        outputIndex: undefined,
        itemId: '',
        callId: '',
        name: '',
        arguments: '',
        reasoningContent: '',
        extraContent: undefined,
        added: false,
        done: false,
      };
      this.tools.set(chatIndex, state);
    }
    if (idDelta !== undefined && idDelta.length > 0) state.callId = idDelta;
    if (nameDelta !== undefined && nameDelta.length > 0) state.name = nameDelta;
    if (argsDelta.length > 0) state.arguments += argsDelta;
    const extra = toolCallExtraContent(record);
    if (extra !== undefined) state.extraContent = extra;
    if (state.reasoningContent.length === 0) {
      const trimmed = reasoning?.trim();
      if (trimmed !== undefined && trimmed.length > 0) state.reasoningContent = trimmed;
    }

    const outputIndex = state.added ? state.outputIndex : undefined;
    const itemId = state.itemId;
    const isCustomTool = this.toolContext.isCustomToolChatName(state.name);

    if (argsDelta.length > 0 && !isCustomTool && outputIndex !== undefined) {
      yield functionCallArgumentsDelta(outputIndex, itemId, argsDelta);
    }

    yield* this.flushReadyToolCalls();
  }

  /** flush_ready_tool_calls：连续 index 就绪即发 output_item.added（防迟到片段乱序）。 */
  private *flushReadyToolCalls(): Generator<Uint8Array> {
    for (;;) {
      const key = this.nextToolIndexToAdd;
      const state = this.tools.get(key);
      if (state === undefined) break;
      if (state.added || state.done) {
        this.nextToolIndexToAdd += 1;
        continue;
      }
      if (state.callId.length === 0 || state.name.length === 0) break;

      const assigned = this.nextOutputIndex();
      state.added = true;
      state.outputIndex = assigned;
      state.itemId = responseToolCallItemIdFromChatName(state.callId, state.name, this.toolContext);

      const item = responseToolCallItemFromChatName(
        state.itemId,
        'in_progress',
        state.callId,
        state.name,
        '',
        state.reasoningContent.length > 0 ? state.reasoningContent : undefined,
        this.toolContext,
      );
      yield outputItemAdded(assigned, item);

      if (state.arguments.length > 0 && !this.toolContext.isCustomToolChatName(state.name)) {
        yield functionCallArgumentsDelta(assigned, state.itemId, state.arguments);
      }
      this.nextToolIndexToAdd += 1;
    }
  }

  private appendReasoningToActiveTools(delta: string): void {
    if (delta.trim().length === 0) return;
    for (const state of this.tools.values()) {
      if (state.done) continue;
      if (state.reasoningContent.length === 0) state.reasoningContent = delta.trimStart();
      else state.reasoningContent += delta;
    }
  }

  hasSubstantiveOutput(): boolean {
    return (
      this.text.text.trim().length > 0 ||
      this.reasoning.text.trim().length > 0 ||
      this.inlineThink.hasPendingContent() ||
      this.outputItems.length > 0 ||
      [...this.tools.values()].some(
        state =>
          state.added ||
          state.callId.trim().length > 0 ||
          state.name.trim().length > 0 ||
          state.arguments.trim().length > 0 ||
          state.reasoningContent.trim().length > 0,
      )
    );
  }

  private hasEmittedToolCall(): boolean {
    return this.outputItems.some(({ item }) => {
      const type = asString(asRecord(item)?.['type']);
      return type === 'function_call' || type === 'custom_tool_call' || type === 'tool_search_call';
    });
  }

  /** finalize：终止边界收口（finish_reason 处理或流末尾）。 */
  *finalize(): Generator<Uint8Array> {
    if (this.completed) return;
    yield* this.ensureResponseStarted();
    yield* this.flushInlineThinkAtBoundary();
    yield* this.finalizeReasoning();
    yield* this.finalizeText();
    yield* this.finalizeTools();

    if (this.toolContext.isCompactionRequest()) {
      yield* this.finishCompaction();
      return;
    }

    const status = responseStatusFromFinishReason(this.finishReason);

    // 丢弃过工具调用且一个不剩 → 如实报错（#4341）。
    if (status === 'completed' && this.droppedToolCalls > 0 && !this.hasEmittedToolCall()) {
      const message = `Upstream returned ${this.droppedToolCalls} tool call(s) without a function name, leaving no usable tool call in this turn`;
      yield this.failedEvent(message, 'upstream_tool_call_dropped');
      return;
    }

    const response = this.baseResponse(status, this.completedOutputItems());
    if (status === 'incomplete') response['incomplete_details'] = { reason: 'max_output_tokens' };
    yield responseCompleted(response);
    this.completed = true;
  }

  private *finishCompaction(): Generator<Uint8Array> {
    const reason = compactionIncompleteReason(this.finishReason);
    if (reason !== undefined) {
      const response = this.baseResponse('incomplete', this.completedOutputItems());
      response['incomplete_details'] = { reason };
      yield responseIncomplete(response);
      this.completed = true;
      return;
    }
    const summary = summaryFromOutputItems(this.completedOutputItems());
    if (summary.length === 0) {
      yield this.failedEvent('Upstream returned no summary text for the compaction turn', 'compaction_summary_empty');
      return;
    }
    const item = compactionOutputItem(summary);
    const outputIndex = this.nextOutputIndex();
    yield outputItemDone(outputIndex, item);
    this.outputItems.push({ index: outputIndex, item });
    yield responseCompleted(this.baseResponse('completed', this.completedOutputItems()));
    this.completed = true;
  }

  private *finalizeReasoning(): Generator<Uint8Array> {
    if (!this.reasoning.added || this.reasoning.done) return;
    const outputIndex = this.reasoning.outputIndex ?? 0;
    const itemId = this.reasoning.itemId;
    const text = this.reasoning.text;
    const [events, item] = reasoningClose(outputIndex, itemId, text);
    this.outputItems.push({ index: outputIndex, item });
    this.reasoning.done = true;
    yield* events;
  }

  private *finalizeText(): Generator<Uint8Array> {
    if (!this.text.added || this.text.done) return;
    const outputIndex = this.text.outputIndex ?? 0;
    const itemId = this.text.itemId;
    const text = this.text.text;
    const [events, item] = messageClose(outputIndex, itemId, text);
    this.outputItems.push({ index: outputIndex, item });
    this.text.done = true;
    yield* events;
  }

  private *finalizeTools(): Generator<Uint8Array> {
    for (const [key, state] of [...this.tools.entries()]) {
      if (state.done) continue;

      // 缺名（含纯空白名）tool call 丢弃并计数（#4341 判据）。
      if (state.name.trim().length === 0) {
        state.done = true;
        this.droppedToolCalls += 1;
        continue;
      }

      if (!state.added) {
        const assigned = this.nextOutputIndex();
        state.added = true;
        if (state.callId.length === 0) state.callId = `call_${key}`;
        state.outputIndex = assigned;
        state.itemId = responseToolCallItemIdFromChatName(state.callId, state.name, this.toolContext);
        const item = responseToolCallItemFromChatName(
          state.itemId,
          'in_progress',
          state.callId,
          state.name,
          '',
          state.reasoningContent.length > 0 ? state.reasoningContent : undefined,
          this.toolContext,
        );
        yield outputItemAdded(assigned, item);
      }

      const outputIndex = state.outputIndex ?? 0;
      const args = canonicalizeToolArgumentsStr(state.arguments);
      const isCustomTool = this.toolContext.isCustomToolChatName(state.name);
      const item = responseToolCallItemFromChatName(
        state.itemId,
        'completed',
        state.callId,
        state.name,
        args,
        state.reasoningContent.length > 0 ? state.reasoningContent : undefined,
        this.toolContext,
      );
      if (state.extraContent !== undefined && asRecord(item) !== undefined) {
        (item as Record<string, unknown>)['extra_content'] = state.extraContent;
      }
      state.done = true;
      this.outputItems.push({ index: outputIndex, item });

      if (isCustomTool) {
        const input = customToolInputFromChatArguments(args);
        if (input.length > 0) yield customToolCallInputDelta(outputIndex, state.itemId, input);
        yield customToolCallInputDone(outputIndex, state.itemId, input);
      } else {
        yield functionCallArgumentsDone(outputIndex, state.itemId, args);
      }
      yield outputItemDone(outputIndex, item);
    }
  }

  private completedOutputItems(): unknown[] {
    return [...this.outputItems].sort((a, b) => a.index - b.index).map(entry => entry.item);
  }

  private baseResponse(status: string, output: unknown[]): Record<string, unknown> {
    return {
      id: this.responseId,
      object: 'response',
      created_at: this.createdAt,
      status,
      model: this.model,
      output,
      usage: this.latestUsage ?? chatUsageToResponsesUsage(undefined),
    };
  }

  private nextOutputIndex(): number {
    const index = this.nextOutputIndexValue;
    this.nextOutputIndexValue += 1;
    return index;
  }

  private failedEvent(message: string, errorType?: string): Uint8Array {
    const error: Record<string, unknown> = { message };
    if (errorType !== undefined && errorType.length > 0) error['type'] = errorType;
    return this.failedEventWithError(error);
  }

  private failedEventWithError(error: Record<string, unknown>): Uint8Array {
    // Codex 期望 code 为字符串/null；其他 JSON 类型会隐藏上游消息。
    const code = error['code'];
    if (code !== undefined && typeof code !== 'string' && code !== null) {
      error['code'] = JSON.stringify(code);
    }
    this.completed = true;
    const response = this.baseResponse('failed', this.completedOutputItems());
    response['error'] = error;
    return responseFailed(response);
  }

  isCompleted(): boolean {
    return this.completed;
  }

  hasFinishReason(): boolean {
    return this.finishReason !== undefined;
  }

  /** 处理上游 error 事件：规整为 Responses 错误并终止流。 */
  failedFromUpstreamError(chunk: unknown): Uint8Array {
    const normalized = chatErrorToResponseError(chunk);
    const errorRecord = asRecord(normalized['error']) ?? {};
    return this.failedEventWithError(errorRecord);
  }

  failedFromStreamError(message: string): Uint8Array {
    return this.failedEvent(message, 'stream_error');
  }
}

const DONE = '[DONE]';

/**
 * create_responses_sse_stream_from_chat_with_context：消费上游 Chat SSE 字节流，
 * 产出 Codex Responses SSE 字节流；每个 data JSON 同步喂 collector（用量旁路）。
 */
export async function* createResponsesSseStreamFromChat(
  upstream: ReadableStream<Uint8Array>,
  collector: SseUsageCollector,
  toolContext: CodexToolContext,
): AsyncGenerator<Uint8Array, void, unknown> {
  const sse = new SseBuffer();
  const state = new ChatToResponsesState(toolContext);
  const reader = upstream.getReader();
  let streamFailed = false;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      try {
        sse.tryPushBytes(value);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        yield state.failedFromStreamError(message);
        return;
      }

      for (;;) {
        const block = sse.nextBlock();
        if (block === undefined) break;
        if (block.trim().length === 0) continue;

        let eventName: string | undefined;
        const dataParts: string[] = [];
        for (const line of block.split(/\r\n|\n|\r/)) {
          const event = stripSseField(line.trimEnd(), 'event');
          if (event !== undefined) eventName = event.trim();
          const data = stripSseField(line.trimEnd(), 'data');
          if (data !== undefined) dataParts.push(data);
        }
        if (dataParts.length === 0) continue;

        const data = dataParts.join('\n');
        if (data.trim() === DONE) {
          yield* state.finalize();
          // [DONE] 终端（含 failed/incomplete 收口）。
          return;
        }

        let chunk: unknown;
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
        }
        collector.pushEvent(chunk);

        if (eventName === 'error' || asRecord(chunk)?.['error'] !== undefined) {
          yield state.failedFromUpstreamError(chunk);
          streamFailed = true;
          break;
        }

        yield* state.handleChatChunk(chunk);
      }
      if (streamFailed) break;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    yield state.failedFromStreamError(`Stream error: ${message}`);
    streamFailed = true;
  } finally {
    reader.releaseLock();
    collector.finish();
  }

  if (streamFailed) return;

  // 流自然结束：有 finish_reason 或已收口 → 正常 finalize；有实质输出但无
  // 终止信号 → 合成 length 截断；什么都没有 → 不发终止事件（沿用 Rust 语义）。
  if (state.isCompleted() || state.hasFinishReason()) {
    yield* state.finalize();
  } else if (state.hasSubstantiveOutput()) {
    yield* state.finalize();
  }
}
