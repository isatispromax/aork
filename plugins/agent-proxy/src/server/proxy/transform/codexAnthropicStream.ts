/**
 * Anthropic Messages SSE → OpenAI Responses SSE 流式转换。
 * cc-switch src-tauri/src/proxy/providers/streaming_codex_anthropic.rs 的移植：
 * AnthropicToResponsesState（content_block 生命周期 → Responses item 生命周期、
 * thinking 签名经 encrypted_content 密封、tool input start 兜底、usage 合并、
 * JSON fallback document 处理、截断/无输出语义），输出信封与 codexChatStream 共用。
 */
import type { SseUsageCollector } from '../usage/collect.js';
import {
  SseBuffer,
  asArray,
  asNumber,
  asRecord,
  asString,
  buildResponsesUsageFromAnthropic,
  field,
  mapAnthropicStopReasonToStatus,
  pointer,
  reasoningCloseWithItem,
  reasoningItemAdded,
  reasoningSummaryPartAdded,
  reasoningSummaryTextDelta,
  responseCompleted,
  responseCreated,
  responseFailed,
  responseInProgress,
  sanitizeAnthropicToolUseInputJson,
  stripSseField,
  summaryFromOutputItems,
  compactionOutputItem,
  compactionIncompleteReason,
  responsesReasoningItemFromAnthropicBlock,
  canonicalizeToolArgumentsStr,
  customToolCallInputDone,
  functionCallArgumentsDelta,
  functionCallArgumentsDone,
  messageClose,
  messageItemAdded,
  messageContentPartAdded,
  outputItemAdded,
  outputItemDone,
  outputTextDelta,
  responseIncomplete,
} from './types.js';
import {
  CodexToolContext,
  responseMessageItemIdIndexed,
  responseToolCallItemFromChatName,
  responseToolCallItemIdFromChatName,
} from './codexChat.js';

type BlockKind = 'text' | 'tool' | 'thinking';

interface BlockState {
  kind: BlockKind;
  outputIndex: number;
  itemId: string;
  callId: string;
  name: string;
  accum: string;
  /** tool_use：content_block_start 携带的完整 input（无 input_json_delta 的网关兜底）。 */
  startInput: string;
  sourceBlock: Record<string, unknown>;
  hasVisibleSummary: boolean;
  done: boolean;
}

/** AnthropicToResponsesState（streaming_codex_anthropic.rs:55-548）。 */
class AnthropicToResponsesState {
  private responseStarted = false;
  private completed = false;
  private responseId = 'resp_ccswitch';
  private model = '';
  private nextOutputIndexValue = 0;
  /** index 有序迭代（对应 Rust BTreeMap）。 */
  private readonly blocks = new Map<number, BlockState>();
  private readonly outputItems: Array<{ index: number; item: unknown }> = [];
  private readonly anthropicUsage = new Map<string, unknown>();
  private stopReason: string | undefined;
  private streamTruncated = false;
  private readonly toolContext: CodexToolContext;

  constructor(toolContext: CodexToolContext) {
    this.toolContext = toolContext;
  }

  private nextOutputIndex(): number {
    const index = this.nextOutputIndexValue;
    this.nextOutputIndexValue += 1;
    return index;
  }

  private responsesUsage(): Record<string, unknown> {
    if (this.anthropicUsage.size === 0) {
      return buildResponsesUsageFromAnthropic(undefined);
    }
    return buildResponsesUsageFromAnthropic(Object.fromEntries(this.anthropicUsage));
  }

  private baseResponse(status: string, output: unknown[]): Record<string, unknown> {
    return {
      id: this.responseId,
      object: 'response',
      created_at: 0,
      status,
      model: this.model,
      output,
      usage: this.responsesUsage(),
    };
  }

  /** merge_usage：message_start 与 message_delta 的 usage 逐字段合并（非 null 覆盖）。 */
  private mergeUsage(usage: unknown): void {
    const record = asRecord(usage);
    if (record === undefined) return;
    for (const [key, value] of Object.entries(record)) {
      if (value === null) continue;
      this.anthropicUsage.set(key, value);
    }
  }

  private *ensureResponseStarted(): Generator<Uint8Array> {
    if (this.responseStarted) return;
    this.responseStarted = true;
    const response = this.baseResponse('in_progress', []);
    yield responseCreated(response);
    yield responseInProgress(response);
  }

  *handleMessageStart(data: unknown): Generator<Uint8Array> {
    const message = field(data, 'message');
    if (asRecord(message) !== undefined) {
      const id = asString(field(message, 'id'));
      if (id !== undefined) this.responseId = id.startsWith('resp_') ? id : `resp_${id}`;
      const model = asString(field(message, 'model'));
      if (model !== undefined && model.length > 0) this.model = model;
      const usage = field(message, 'usage');
      if (usage !== undefined) this.mergeUsage(usage);
    }
    yield* this.ensureResponseStarted();
  }

  *handleContentBlockStart(data: unknown): Generator<Uint8Array> {
    const events: Uint8Array[] = [];
    for (const event of this.ensureResponseStarted()) events.push(event);
    const index = asNumber(field(data, 'index'));
    if (index === undefined) return events;
    const block = asRecord(field(data, 'content_block')) ?? {};
    const blockType = asString(block['type']) ?? '';

    if (blockType === 'text') {
      const outputIndex = this.nextOutputIndex();
      const itemId = responseMessageItemIdIndexed(this.responseId, outputIndex);
      events.push(messageItemAdded(outputIndex, itemId));
      events.push(messageContentPartAdded(outputIndex, itemId));
      this.blocks.set(index, {
        kind: 'text',
        outputIndex,
        itemId,
        callId: '',
        name: '',
        accum: asString(block['text']) ?? '',
        startInput: '',
        sourceBlock: { ...block },
        hasVisibleSummary: false,
        done: false,
      });
      return events;
    }
    if (blockType === 'tool_use') {
      const outputIndex = this.nextOutputIndex();
      const callId = asString(block['id']) ?? '';
      const name = asString(block['name']) ?? '';
      // 某些网关把完整 input 放 content_block_start 且不发 input_json_delta：兜底留存。
      const inputRecord = asRecord(block['input']);
      const startInput = inputRecord !== undefined && Object.keys(inputRecord).length > 0 ? JSON.stringify(inputRecord) : '';
      const itemId = responseToolCallItemIdFromChatName(callId, name, this.toolContext);
      const item = responseToolCallItemFromChatName(itemId, 'in_progress', callId, name, '', undefined, this.toolContext);
      events.push(outputItemAdded(outputIndex, item));
      this.blocks.set(index, {
        kind: 'tool',
        outputIndex,
        itemId,
        callId,
        name,
        accum: '',
        startInput,
        sourceBlock: { ...block },
        hasVisibleSummary: false,
        done: false,
      });
      return events;
    }
    if (blockType === 'thinking' || blockType === 'redacted_thinking') {
      const outputIndex = this.nextOutputIndex();
      const itemId = `rs_${this.responseId}_${outputIndex}`;
      events.push(reasoningItemAdded(outputIndex, itemId));
      const hasVisibleSummary = blockType === 'thinking';
      if (hasVisibleSummary) events.push(reasoningSummaryPartAdded(outputIndex, itemId));
      this.blocks.set(index, {
        kind: 'thinking',
        outputIndex,
        itemId,
        callId: '',
        name: '',
        accum: asString(block['thinking']) ?? '',
        startInput: '',
        sourceBlock: { ...block },
        hasVisibleSummary,
        done: false,
      });
      return events;
    }
    return events;
  }

  *handleContentBlockDelta(data: unknown): Generator<Uint8Array> {
    const index = asNumber(field(data, 'index'));
    if (index === undefined) return;
    const delta = asRecord(field(data, 'delta'));
    if (delta === undefined) return;
    const block = this.blocks.get(index);
    if (block === undefined) return;
    const deltaType = asString(delta['type']) ?? '';

    switch (deltaType) {
      case 'text_delta': {
        const text = asString(delta['text']) ?? '';
        block.accum += text;
        yield outputTextDelta(block.outputIndex, block.itemId, text);
        return;
      }
      case 'input_json_delta': {
        const partial = asString(delta['partial_json']) ?? '';
        block.accum += partial;
        // Read 工具在 close 时净化（避免中途下发 pages:"" delta）。
        if (block.name === 'Read' || this.toolContext.isCustomToolChatName(block.name)) return;
        yield functionCallArgumentsDelta(block.outputIndex, block.itemId, partial);
        return;
      }
      case 'thinking_delta': {
        const text = asString(delta['thinking']) ?? '';
        block.accum += text;
        block.sourceBlock['thinking'] = block.accum;
        yield reasoningSummaryTextDelta(block.outputIndex, block.itemId, text);
        return;
      }
      case 'signature_delta': {
        const signature = asString(delta['signature']);
        if (signature !== undefined) block.sourceBlock['signature'] = signature;
        return;
      }
      default:
        return;
    }
  }

  *handleContentBlockStop(data: unknown): Generator<Uint8Array> {
    const index = asNumber(field(data, 'index'));
    if (index === undefined) return;
    yield* this.closeBlock(index);
  }

  private *closeBlock(index: number): Generator<Uint8Array> {
    const block = this.blocks.get(index);
    if (block === undefined || block.done) return;
    block.done = true;

    if (block.kind === 'text') {
      const [events, item] = messageClose(block.outputIndex, block.itemId, block.accum);
      this.outputItems.push({ index: block.outputIndex, item });
      yield* events;
      return;
    }

    if (block.kind === 'tool') {
      // 优先流式 input_json_delta；无 delta 时回落 content_block_start 的完整 input。
      const rawInput = block.accum.trim().length === 0 ? block.startInput : block.accum;
      const args =
        rawInput.trim().length === 0
          ? '{}'
          : block.name === 'Read'
            ? sanitizeAnthropicToolUseInputJson('Read', rawInput)
            : canonicalizeToolArgumentsStr(rawInput);
      const isCustomTool = this.toolContext.isCustomToolChatName(block.name);
      const item = responseToolCallItemFromChatName(
        block.itemId,
        this.streamTruncated ? 'incomplete' : 'completed',
        block.callId,
        block.name,
        args,
        undefined,
        this.toolContext,
      );
      if (!this.streamTruncated) {
        if (isCustomTool) {
          const input = asString(item['input']) ?? '';
          yield customToolCallInputDone(block.outputIndex, block.itemId, input);
        } else {
          yield functionCallArgumentsDone(block.outputIndex, block.itemId, args);
        }
      }
      yield outputItemDone(block.outputIndex, item);
      this.outputItems.push({ index: block.outputIndex, item });
      return;
    }

    // thinking / redacted_thinking：签名块经 encrypted_content 密封回放。
    const sourceBlock = block.sourceBlock;
    if (asString(sourceBlock['type']) === 'thinking') {
      sourceBlock['thinking'] = block.accum;
    }
    const item = responsesReasoningItemFromAnthropicBlock(block.itemId, sourceBlock);
    if (item === undefined) return;
    yield* reasoningCloseWithItem(block.outputIndex, block.itemId, block.accum, item, block.hasVisibleSummary);
    this.outputItems.push({ index: block.outputIndex, item });
  }

  *handleMessageDelta(data: unknown): Generator<Uint8Array> {
    const reason = asString(pointer(data, '/delta/stop_reason'));
    if (reason !== undefined) this.stopReason = reason;
    const usage = field(data, 'usage');
    if (usage !== undefined) this.mergeUsage(usage);
  }

  hasSubstantiveOutput(): boolean {
    return (
      this.outputItems.length > 0 ||
      [...this.blocks.values()].some(
        block => block.accum.trim().length > 0 || block.callId.trim().length > 0 || block.name.trim().length > 0,
      )
    );
  }

  *finalize(): Generator<Uint8Array> {
    if (this.completed) return;
    yield* this.ensureResponseStarted();

    // 关闭仍开着的块。
    const open = [...this.blocks.entries()].filter(([, block]) => !block.done).map(([index]) => index);
    for (const index of open) yield* this.closeBlock(index);

    if (this.toolContext.isCompactionRequest()) {
      yield* this.finishCompaction();
      return;
    }

    const [status, incompleteReason] = mapAnthropicStopReasonToStatus(this.stopReason);
    const response = this.baseResponse(status, this.sortedOutputItems());
    if (incompleteReason !== undefined) response['incomplete_details'] = { reason: incompleteReason };
    yield responseCompleted(response);
    this.completed = true;
  }

  private *finishCompaction(): Generator<Uint8Array> {
    const reason = compactionIncompleteReason(this.stopReason);
    if (reason !== undefined) {
      const response = this.baseResponse('incomplete', this.sortedOutputItems());
      response['incomplete_details'] = { reason };
      yield responseIncomplete(response);
      this.completed = true;
      return;
    }
    const summary = summaryFromOutputItems(this.sortedOutputItems());
    if (summary.length === 0) {
      const failed = this.failedEvent('Upstream returned no summary text for the compaction turn', 'compaction_summary_empty');
      if (failed !== undefined) yield failed;
      return;
    }
    const item = compactionOutputItem(summary);
    const outputIndex = this.nextOutputIndex();
    yield outputItemDone(outputIndex, item);
    this.outputItems.push({ index: outputIndex, item });
    yield responseCompleted(this.baseResponse('completed', this.sortedOutputItems()));
    this.completed = true;
  }

  private sortedOutputItems(): unknown[] {
    return [...this.outputItems].sort((a, b) => a.index - b.index).map(entry => entry.item);
  }

  private failedEvent(message: string, errorType?: string): Uint8Array | undefined {
    if (this.completed) return undefined;
    this.completed = true;
    const error: Record<string, unknown> = { message };
    if (errorType !== undefined && errorType.length > 0) error['type'] = errorType;
    const response = this.baseResponse('failed', this.sortedOutputItems());
    response['error'] = error;
    return responseFailed(response);
  }

  failedFromUpstream(data: unknown): Uint8Array | undefined {
    // extract_anthropic_sse_error：error 字段或事件本体（字符串/对象皆可）。
    const error = field(data, 'error') ?? data;
    const message =
      typeof error === 'string'
        ? error
        : asString(asRecord(error)?.['message']) ?? (error === undefined ? 'upstream error' : JSON.stringify(error));
    const errorType = asString(asRecord(error)?.['type']);
    return this.failedEvent(message, errorType ?? undefined);
  }

  failedFromStreamError(message: string): Uint8Array | undefined {
    return this.failedEvent(message, 'stream_error');
  }

  isCompleted(): boolean {
    return this.completed;
  }

  hasStopReason(): boolean {
    return this.stopReason !== undefined;
  }

  hasStarted(): boolean {
    return this.responseStarted;
  }

  setStreamTruncated(): void {
    this.streamTruncated = true;
  }

  setStopReason(reason: string): void {
    this.stopReason = reason;
  }
}

/** json_document_candidate：pending 是否像一个 JSON 文档（网关无视 stream:true 的回退形态）。 */
function jsonDocumentCandidate(input: string): string | undefined {
  const trimmed = input.replace(/^[\s\u{feff}]+/u, '');
  const first = trimmed[0];
  return first === '{' || first === '[' ? trimmed : undefined;
}

/** process_anthropic_sse_block：单个 SSE 事件 → 事件序列与是否失败。 */
function* processAnthropicSseBlock(
  state: AnthropicToResponsesState,
  block: string,
  collector: SseUsageCollector,
): Generator<Uint8Array, boolean, unknown> {
  if (block.trim().length === 0) return false;
  let eventName: string | undefined;
  const dataParts: string[] = [];
  for (const line of block.split(/\r\n|\n|\r/)) {
    const event = stripSseField(line.trimEnd(), 'event');
    if (event !== undefined) eventName = event.trim();
    const data = stripSseField(line.trimEnd(), 'data');
    if (data !== undefined) dataParts.push(data);
  }
  if (dataParts.length === 0) return false;

  let data: unknown;
  try {
    data = JSON.parse(dataParts.join('\n'));
  } catch {
    return false;
  }
  // 用量旁路：与转换状态机并行收集（response_processor.rs create_usage_collector 语义）。
  collector.pushEvent(data);
  const msgType = asString(field(data, 'type')) ?? eventName ?? '';

  switch (msgType) {
    case 'message_start':
      yield* state.handleMessageStart(data);
      return false;
    case 'content_block_start':
      yield* state.handleContentBlockStart(data);
      return false;
    case 'content_block_delta':
      yield* state.handleContentBlockDelta(data);
      return false;
    case 'content_block_stop':
      yield* state.handleContentBlockStop(data);
      return false;
    case 'message_delta':
      yield* state.handleMessageDelta(data);
      return false;
    case 'message_stop':
      yield* state.finalize();
      return false;
    case 'error': {
      const failed = state.failedFromUpstream(data);
      if (failed !== undefined) yield failed;
      return true;
    }
    default:
      return false;
  }
}

/**
 * responses_sse_events_from_anthropic_message：完整非流式 Anthropic message →
 * 同形 Responses SSE 生命周期（网关无视 stream:true 返回 JSON 200 的回退）。
 */
export function responsesSseEventsFromAnthropicMessage(
  body: unknown,
  toolContext: CodexToolContext,
): Uint8Array[] {
  const state = new AnthropicToResponsesState(toolContext);
  const events: Uint8Array[] = [];

  if (asRecord(body) === undefined) {
    const failed = state.failedFromStreamError('upstream returned a non-object Anthropic message body');
    return failed !== undefined ? [failed] : [];
  }

  if (asString(field(body, 'type')) === 'error' || field(body, 'error') !== undefined) {
    const failed = state.failedFromUpstream(body);
    return failed !== undefined ? [failed] : [];
  }

  const messageStart = JSON.parse(JSON.stringify(body)) as Record<string, unknown>;
  messageStart['content'] = [];
  for (const event of state.handleMessageStart({ type: 'message_start', message: messageStart })) events.push(event);

  const content = asArray(field(body, 'content'));
  if (content !== undefined) {
    for (let index = 0; index < content.length; index++) {
      const block = content[index];
      const blockType = asString(field(block, 'type')) ?? '';
      const startBlock = JSON.parse(JSON.stringify(block)) as Record<string, unknown>;
      if (blockType === 'text') startBlock['text'] = '';
      else if (blockType === 'thinking') startBlock['thinking'] = '';
      for (const event of state.handleContentBlockStart({ type: 'content_block_start', index, content_block: startBlock })) {
        events.push(event);
      }

      if (blockType === 'text') {
        const text = asString(field(block, 'text'));
        if (text !== undefined) {
          for (const event of state.handleContentBlockDelta({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } })) {
            events.push(event);
          }
        }
      } else if (blockType === 'thinking') {
        const thinking = asString(field(block, 'thinking'));
        if (thinking !== undefined) {
          for (const event of state.handleContentBlockDelta({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking } })) {
            events.push(event);
          }
        }
      }

      for (const event of state.handleContentBlockStop({ type: 'content_block_stop', index })) events.push(event);
    }
  }

  for (const event of state.handleMessageDelta({ type: 'message_delta', delta: { stop_reason: field(body, 'stop_reason') ?? null } })) {
    events.push(event);
  }
  for (const event of state.finalize()) events.push(event);
  return events;
}

/**
 * create_responses_sse_stream_from_anthropic_with_context：消费上游 Anthropic SSE
 * 字节流，产出 Codex Responses SSE 字节流；data JSON 同步喂 collector（用量旁路）。
 */
export async function* createResponsesSseStreamFromAnthropic(
  upstream: ReadableStream<Uint8Array>,
  collector: SseUsageCollector,
  toolContext: CodexToolContext,
): AsyncGenerator<Uint8Array, void, unknown> {
  const sse = new SseBuffer();
  const state = new AnthropicToResponsesState(toolContext);
  const reader = upstream.getReader();
  let streamFailed = false;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      try {
        sse.tryPushBytes(value);
        // JSON fallback 文档（含空行的 pretty-print）必须整体容纳。
        const candidate = jsonDocumentCandidate(sse.pending());
        if (candidate !== undefined && candidate.length > 64 * 1024 * 1024) {
          throw new Error('Upstream JSON fallback document exceeds limit');
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const failed = state.failedFromStreamError(message);
        if (failed !== undefined) yield failed;
        return;
      }

      // pending 像 JSON 文档时保持完整等待 EOF，不按 SSE 分帧丢弃。
      if (jsonDocumentCandidate(sse.pending()) === undefined) {
        for (;;) {
          const block = sse.nextBlock();
          if (block === undefined) break;
          const failed = yield* processAnthropicSseBlock(state, block, collector);
          if (failed) {
            streamFailed = true;
            break;
          }
        }
      }

      if (streamFailed) break;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failed = state.failedFromStreamError(`Stream error: ${message}`);
    if (failed !== undefined) yield failed;
    streamFailed = true;
  } finally {
    reader.releaseLock();
    collector.finish();
  }

  if (streamFailed) return;

  // 末尾残余：可能缺失尾随空行的最后一个事件，或整体 JSON 文档。
  const pending = sse.takeTail();
  if (pending.trim().length > 0) {
    if (!state.hasStarted()) {
      const candidate = jsonDocumentCandidate(pending);
      if (candidate !== undefined) {
        try {
          const body = JSON.parse(candidate);
          for (const event of responsesSseEventsFromAnthropicMessage(body, toolContext)) yield event;
          return;
        } catch {
          // 非法 JSON：继续按单事件处理。
        }
      }
    }
    if (!state.isCompleted()) {
      const failed = yield* processAnthropicSseBlock(state, pending, collector);
      streamFailed = failed;
    }
  }

  if (!streamFailed && !state.isCompleted()) {
    if (state.hasStopReason()) {
      // message_delta（stop_reason + 终值 usage）已到但 message_stop 缺失：语义完整，正常收口。
      yield* state.finalize();
    } else if (state.hasSubstantiveOutput()) {
      // 截断但有部分输出：报 incomplete，Codex 不会把截断输出当正常完成。
      state.setStopReason('max_tokens');
      state.setStreamTruncated();
      yield* state.finalize();
    } else {
      const failed = state.failedFromStreamError('Upstream Anthropic stream ended before message_stop');
      if (failed !== undefined) yield failed;
    }
  }
}

// ---------------------------------------------------------------------------
// anthropic SSE → message JSON 聚合（transform_codex_anthropic.rs:1429+ 的
// anthropic_sse_to_message_value）：上游对 stream:false 请求却返回 SSE body 且无
// text/event-stream 头时的 fallback。容忍最后一个事件缺尾随空行（截断流）。
// ---------------------------------------------------------------------------

/** 聚合 Anthropic SSE 字节流为单个 Anthropic message JSON。 */
export async function anthropicSseToMessageValue(upstream: ReadableStream<Uint8Array>): Promise<unknown> {
  const sse = new SseBuffer();
  const reader = upstream.getReader();
  let message: Record<string, unknown> | undefined;
  const blocks = new Map<number, Record<string, unknown>>();
  const jsonAccum = new Map<number, string>();
  let stopReason: string | undefined;
  let deltaUsage: Record<string, unknown> | undefined;
  let sawMessageStop = false;

  const processBlock = (block: string): void => {
    let data = '';
    for (const line of block.split(/\r\n|\n|\r/)) {
      const chunk = stripSseField(line.trimEnd(), 'data');
      if (chunk !== undefined) {
        if (data.length > 0) data += '\n';
        data += chunk;
      }
    }
    const trimmed = data.trim();
    if (trimmed.length === 0 || trimmed === '[DONE]') return;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return; // 跳过 ping 等不可解析事件
    }
    const msgType = asString(field(value, 'type')) ?? '';

    switch (msgType) {
      case 'message_start': {
        const msg = asRecord(field(value, 'message'));
        if (msg !== undefined) message = { ...msg };
        return;
      }
      case 'content_block_start': {
        const index = asNumber(field(value, 'index'));
        if (index === undefined) return;
        const incoming = asRecord(field(value, 'content_block'));
        if (incoming !== undefined) {
          blocks.set(index, { ...incoming });
        } else {
          // 畸形非对象块替换为空 text 块（后续 delta 通常良好，避免整体丢弃）。
          blocks.set(index, { type: 'text', text: '' });
        }
        return;
      }
      case 'content_block_delta': {
        const index = asNumber(field(value, 'index'));
        const delta = asRecord(field(value, 'delta'));
        if (index === undefined || delta === undefined) return;
        const block = blocks.get(index);
        const deltaType = asString(delta['type']) ?? '';
        if (block !== undefined) {
          if (deltaType === 'text_delta') {
            block['text'] = (asString(block['text']) ?? '') + (asString(delta['text']) ?? '');
          } else if (deltaType === 'thinking_delta') {
            block['thinking'] = (asString(block['thinking']) ?? '') + (asString(delta['thinking']) ?? '');
          } else if (deltaType === 'signature_delta') {
            const signature = asString(delta['signature']);
            if (signature !== undefined) block['signature'] = signature;
          }
        }
        if (deltaType === 'input_json_delta') {
          const partial = asString(delta['partial_json']) ?? '';
          jsonAccum.set(index, (jsonAccum.get(index) ?? '') + partial);
        }
        return;
      }
      case 'content_block_stop': {
        const index = asNumber(field(value, 'index'));
        if (index === undefined) return;
        const block = blocks.get(index);
        const accumulated = jsonAccum.get(index);
        if (block !== undefined && asString(block['type']) === 'tool_use' && accumulated !== undefined) {
          const name = asString(block['name']) ?? '';
          if (accumulated.trim().length > 0) {
            const sanitized = sanitizeAnthropicToolUseInputJson(name, accumulated);
            try {
              block['input'] = JSON.parse(sanitized);
            } catch {
              block['input'] = {};
            }
          } else if (block['input'] === undefined) {
            block['input'] = {};
          }
        }
        return;
      }
      case 'message_delta': {
        const reason = asString(pointer(value, '/delta/stop_reason'));
        if (reason !== undefined) stopReason = reason;
        const usage = asRecord(field(value, 'usage'));
        if (usage !== undefined) deltaUsage = usage;
        return;
      }
      case 'message_stop': {
        sawMessageStop = true;
        return;
      }
      default:
        return;
    }
  };

  const applyDeltaUsage = (): void => {
    const target = message;
    const usage = deltaUsage;
    if (target === undefined || usage === undefined) return;
    const merged = asRecord(target['usage']) ?? {};
    for (const [key, val] of Object.entries(usage)) {
      if (val === null) continue;
      merged[key] = val;
    }
    target['usage'] = merged;
  };

  const finish = (): unknown => {
    if (message === undefined) return undefined;
    const contentBlocks = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block);
    message['content'] = contentBlocks;
    if (stopReason !== undefined) message['stop_reason'] = stopReason;
    applyDeltaUsage();
    return message;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      sse.tryPushBytes(value);
      for (;;) {
        const block = sse.nextBlock();
        if (block === undefined) break;
        if (block.trim().length === 0) continue;
        processBlock(block);
        if (sawMessageStop) return finish();
      }
    }
  } finally {
    reader.releaseLock();
  }

  // 截断流：把残余缓冲作为最后一个事件处理。
  const tail = sse.takeTail();
  if (tail.trim().length > 0 && !sawMessageStop) processBlock(tail);
  return finish();
}
