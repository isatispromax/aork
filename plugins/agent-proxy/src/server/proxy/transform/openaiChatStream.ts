/**
 * OpenAI Chat SSE → Anthropic SSE 流式转换。
 * cc-switch src-tauri/src/proxy/providers/streaming.rs（create_anthropic_sse_stream）
 * 的移植：块生命周期（message_start / content_block_* / message_delta / message_stop）、
 * tool_call 增量状态机（含无限空白 bug 中止）、内联 <think> 剥离、
 * pending message_delta 延迟到终止边界保证 usage 完整、
 * 「每个 content_block_start 必有配对 content_block_stop」不变量。
 *
 * 用量旁路：上游每个 data JSON 同步喂给 SseUsageCollector（usagePromise 出口），
 * 与发给客户端的 Anthropic SSE（同样携带换算后的 usage）互不影响。
 */
import type { SseUsageCollector } from '../usage/collect.js';
import {
  InlineThinkSplitter,
  SseBuffer,
  asArray,
  asNumber,
  asRecord,
  asString,
  chatContentSegments,
  field,
  stripSseField,
} from './types.js';
import { buildAnthropicUsageJsonFromChatUsage } from './openaiChat.js';

/** 无限空白 bug 的连续空白字符阈值（Copilot 检测）。 */
const INFINITE_WHITESPACE_THRESHOLD = 500;

interface ToolBlockState {
  anthropicIndex: number;
  id: string;
  name: string;
  started: boolean;
  pendingArgs: string;
  consecutiveWhitespace: number;
  aborted: boolean;
}

type NonToolBlockType = 'thinking' | 'text';

/** 生成一个 thinking/text 增量所需的 Anthropic SSE 事件序列（必要时先关旧块再开新块）。 */
function nonToolBlockEvents(
  blockType: NonToolBlockType,
  delta: string,
  nextContentIndex: { value: number },
  currentType: { value: NonToolBlockType | undefined },
  currentIndex: { value: number | undefined },
): string[] {
  const events: string[] = [];
  if (currentType.value !== blockType) {
    if (currentIndex.value !== undefined) {
      events.push(sseData({ type: 'content_block_stop', index: currentIndex.value }, 'content_block_stop'));
    }
    const index = nextContentIndex.value;
    nextContentIndex.value += 1;
    const contentBlock = blockType === 'thinking' ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' };
    events.push(sseData({ type: 'content_block_start', index, content_block: contentBlock }, 'content_block_start'));
    currentType.value = blockType;
    currentIndex.value = index;
  }
  const index = currentIndex.value;
  if (index !== undefined) {
    const deltaPayload =
      blockType === 'thinking' ? { type: 'thinking_delta', thinking: delta } : { type: 'text_delta', text: delta };
    events.push(sseData({ type: 'content_block_delta', index, delta: deltaPayload }, 'content_block_delta'));
  }
  return events;
}

/** 终止边界为仍开着的块补齐配对 content_block_stop（index 升序）。 */
function openBlockStopEvents(
  currentNonToolBlockIndex: { value: number | undefined },
  currentNonToolBlockType: { value: NonToolBlockType | undefined },
  openToolBlockIndices: Set<number>,
): string[] {
  const events: string[] = [];
  const index = currentNonToolBlockIndex.value;
  if (index !== undefined) {
    events.push(sseData({ type: 'content_block_stop', index }, 'content_block_stop'));
    currentNonToolBlockIndex.value = undefined;
  }
  currentNonToolBlockType.value = undefined;
  for (const toolIndex of [...openToolBlockIndices].sort((a, b) => a - b)) {
    events.push(sseData({ type: 'content_block_stop', index: toolIndex }, 'content_block_stop'));
  }
  openToolBlockIndices.clear();
  return events;
}

function buildMessageDeltaEvent(stopReason: string | undefined, usageJson: Record<string, unknown> | undefined): Record<string, unknown> {
  const usage =
    usageJson ??
    ({
      input_tokens: 0,
      output_tokens: 0,
    } as Record<string, unknown>);
  return {
    type: 'message_delta',
    delta: { stop_reason: stopReason ?? null, stop_sequence: null },
    usage,
  };
}

function sseData(event: Record<string, unknown>, eventName: string): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(event)}\n\n`;
}

function sseErrorData(message: string): string {
  return sseData({ type: 'error', error: { type: 'stream_error', message } }, 'error');
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * create_anthropic_sse_stream：消费上游 Chat SSE 字节流，产出 Anthropic SSE 字节流。
 * 每个上游 data JSON 先喂 collector（用量旁路），再进入转换状态机。
 */
export async function* createAnthropicSseStreamFromChat(
  upstream: ReadableStream<Uint8Array>,
  collector: SseUsageCollector,
): AsyncGenerator<Uint8Array, void, unknown> {
  const sse = new SseBuffer();
  const reader = upstream.getReader();
  let message_id: string | undefined;
  let currentModel: string | undefined;
  const nextContentIndex = { value: 0 };
  let hasSentMessageStart = false;
  // 部分上游（OpenRouter kimi-k2.6 等）在 tool_use 后发多个 finish_reason chunk；
  // Anthropic 协议每流只允许一个 message_delta，缓存到 [DONE] 再发保证 usage 完整。
  let hasEmittedMessageDelta = false;
  let pendingMessageDelta: { stopReason: string | undefined; usageJson: Record<string, unknown> | undefined } | undefined;
  let streamEndedWithError = false;
  let latestUsage: Record<string, unknown> | undefined;
  const currentNonToolBlockType = { value: undefined as NonToolBlockType | undefined };
  const currentNonToolBlockIndex = { value: undefined as number | undefined };
  const inlineThink = new InlineThinkSplitter();
  const toolBlocksByIndex = new Map<number, ToolBlockState>();
  const openToolBlockIndices = new Set<number>();

  const flushInlineThink = function* (): Generator<string> {
    const [thinking, text] = inlineThink.flush();
    for (const [blockType, delta] of [['thinking', thinking], ['text', text]] as const) {
      if (delta === undefined) continue;
      yield* nonToolBlockEvents(blockType, delta, nextContentIndex, currentNonToolBlockType, currentNonToolBlockIndex);
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const bytes = value;
      try {
        sse.tryPushBytes(bytes);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        yield encode(sseErrorData(message));
        return;
      }

      for (;;) {
        const block = sse.nextBlock();
        if (block === undefined) break;
        if (block.trim().length === 0) continue;

        for (const line of block.split(/\r\n|\n|\r/)) {
          const data = stripSseField(line.trimEnd(), 'data');
          if (data === undefined) continue;
          if (data.trim() === '[DONE]') {
            // [DONE] 终端：冲刷 inline think 残留 → 补关开着的块 →
            // 发送缓存的 message_delta → message_stop。
            const events: string[] = [];
            for (const ev of flushInlineThink()) events.push(ev);
            events.push(...openBlockStopEvents(currentNonToolBlockIndex, currentNonToolBlockType, openToolBlockIndices));
            if (pendingMessageDelta !== undefined) {
              const pending = pendingMessageDelta;
              pendingMessageDelta = undefined;
              const event = buildMessageDeltaEvent(pending.stopReason, pending.usageJson);
              events.push(sseData(event, 'message_delta'));
            }
            events.push(sseData({ type: 'message_stop' }, 'message_stop'));
            for (const ev of events) yield encode(ev);
            // [DONE] 之后不再读取或产出任何事件。
            return;
          }

          let chunk: unknown;
          try {
            chunk = JSON.parse(data);
          } catch {
            continue;
          }
          collector.pushEvent(chunk);

          for (const ev of handleChatChunk(chunk)) {
            yield encode(ev);
          }
        }
      }
    }
  } catch (error) {
    // 上游读取错误：先下发已收到的载荷，再以 error 事件收尾（不伪造成功终止）。
    streamEndedWithError = true;
    const events: string[] = [];
    for (const ev of flushInlineThink()) events.push(ev);
    const message = error instanceof Error ? error.message : String(error);
    events.push(sseErrorData(`Stream error: ${message}`));
    for (const ev of events) yield encode(ev);
  } finally {
    reader.releaseLock();
    collector.finish();
  }

  if (streamEndedWithError) return;

  // 流自然结束（含上游截断、无 finish_reason/[DONE]）：冲刷 inline think 残留。
  {
    const events: string[] = [];
    for (const ev of flushInlineThink()) events.push(ev);
    for (const ev of events) yield encode(ev);
  }

  // 未收到 [DONE] 时补发缓存的 message_delta + message_stop；纯截断不发终止事件。
  if (pendingMessageDelta !== undefined) {
    const pending = pendingMessageDelta;
    pendingMessageDelta = undefined;
    const events = openBlockStopEvents(currentNonToolBlockIndex, currentNonToolBlockType, openToolBlockIndices);
    for (const ev of events) yield encode(ev);
    const event = buildMessageDeltaEvent(pending.stopReason, pending.usageJson);
    yield encode(sseData(event, 'message_delta'));
    yield encode(sseData({ type: 'message_stop' }, 'message_stop'));
  }

  /** 单个 Chat chunk 的转换状态机。 */
  function* handleChatChunk(chunk: unknown): Generator<string> {
    const record = asRecord(chunk);
    if (record === undefined) return;

    const id = asString(record['id']);
    if (id !== undefined && id.length > 0 && message_id === undefined) message_id = id;
    const model = asString(record['model']);
    if (model !== undefined && model.length > 0 && currentModel === undefined) currentModel = model;

    const usageJson = chatUsageJsonOf(record['usage']);
    if (usageJson !== undefined) {
      latestUsage = usageJson;
      if (pendingMessageDelta !== undefined) pendingMessageDelta.usageJson = usageJson;
    }

    const choices = asArray(record['choices']);
    const choice = asRecord(choices?.[0]);
    if (choice === undefined) return;

    // 首个 choice：发 message_start（start_usage 从首 chunk usage 拆三桶）。
    if (!hasSentMessageStart) {
      const startUsage: Record<string, unknown> = { input_tokens: 0, output_tokens: 0 };
      const usage = asRecord(record['usage']);
      if (usage !== undefined) {
        const split = buildAnthropicUsageJsonFromChatUsage(usage);
        startUsage['input_tokens'] = split.inputTokens;
        if (split.cacheRead > 0) startUsage['cache_read_input_tokens'] = split.cacheRead;
        if (split.cacheCreation > 0) startUsage['cache_creation_input_tokens'] = split.cacheCreation;
      }
      const event = {
        type: 'message_start',
        message: {
          id: message_id ?? '',
          type: 'message',
          role: 'assistant',
          model: currentModel ?? '',
          usage: startUsage,
        },
      };
      hasSentMessageStart = true;
      yield sseData(event, 'message_start');
    }

    const delta = asRecord(choice['delta']) ?? {};

    // reasoning（thinking）：空串过滤（避免 text/thinking 块反复关闭重开）。
    const reasoning =
      asString(delta['reasoning_content']) ??
      asString(delta['reasoning']) ??
      undefined;
    if (reasoning !== undefined && reasoning.length > 0) {
      yield* nonToolBlockEvents('thinking', reasoning, nextContentIndex, currentNonToolBlockType, currentNonToolBlockIndex);
    }

    // content：字符串或分段数组（Mistral thinking/text 段交替）。
    for (const segment of chatContentSegments(delta['content'])) {
      if (segment.kind === 'thinking') {
        yield* nonToolBlockEvents('thinking', segment.text, nextContentIndex, currentNonToolBlockType, currentNonToolBlockIndex);
      } else {
        const [thinking, text] = inlineThink.push(segment.text);
        for (const [blockType, deltaText] of [['thinking', thinking], ['text', text]] as const) {
          if (deltaText === undefined) continue;
          yield* nonToolBlockEvents(blockType, deltaText, nextContentIndex, currentNonToolBlockType, currentNonToolBlockIndex);
        }
      }
    }

    // tool_calls：边界先冲刷 inline think 残留再关当前非工具块。
    const toolCalls = asArray(delta['tool_calls']);
    if (toolCalls !== undefined && toolCalls.length > 0) {
      for (const ev of flushInlineThink()) yield ev;
      const currentIndex = currentNonToolBlockIndex.value;
      if (currentIndex !== undefined) {
        yield sseData({ type: 'content_block_stop', index: currentIndex }, 'content_block_stop');
        currentNonToolBlockIndex.value = undefined;
      }
      currentNonToolBlockType.value = undefined;

      for (const toolCall of toolCalls) {
        yield* handleToolCallDelta(toolCall);
      }
    }

    // finish_reason：缓存 message_delta，等 [DONE] 或流末尾统一发出。
    const finishReason = asString(choice['finish_reason']);
    if (finishReason !== undefined) {
      const usageJsonAtFinish = usageJson ?? latestUsage;
      if (hasEmittedMessageDelta) {
        if (pendingMessageDelta !== undefined && usageJsonAtFinish !== undefined) {
          pendingMessageDelta.usageJson = usageJsonAtFinish;
        }
        return;
      }
      hasEmittedMessageDelta = true;
      for (const ev of flushInlineThink()) yield ev;
      const currentIndex = currentNonToolBlockIndex.value;
      if (currentIndex !== undefined) {
        yield sseData({ type: 'content_block_stop', index: currentIndex }, 'content_block_stop');
        currentNonToolBlockIndex.value = undefined;
      }
      currentNonToolBlockType.value = undefined;

      // 迟到的 tool call（id/name 到齐前累积了 args）在此补开块并下发。
      const lateToolStarts: Array<{ index: number; id: string; name: string; pending: string }> = [];
      for (const [toolIdx, state] of toolBlocksByIndex) {
        if (state.started) continue;
        const hasPayload = state.pendingArgs.length > 0 || state.id.length > 0 || state.name.length > 0;
        if (!hasPayload) continue;
        const fallbackId = state.id.length > 0 ? state.id : `tool_call_${toolIdx}`;
        const fallbackName = state.name.length > 0 ? state.name : 'unknown_tool';
        state.started = true;
        const pending = state.pendingArgs;
        state.pendingArgs = '';
        lateToolStarts.push({ index: state.anthropicIndex, id: fallbackId, name: fallbackName, pending });
      }
      lateToolStarts.sort((a, b) => a.index - b.index);
      for (const start of lateToolStarts) {
        yield sseData(
          { type: 'content_block_start', index: start.index, content_block: { type: 'tool_use', id: start.id, name: start.name } },
          'content_block_start',
        );
        openToolBlockIndices.add(start.index);
        if (start.pending.length > 0) {
          yield sseData(
            { type: 'content_block_delta', index: start.index, delta: { type: 'input_json_delta', partial_json: start.pending } },
            'content_block_delta',
          );
        }
      }
      if (openToolBlockIndices.size > 0) {
        for (const index of [...openToolBlockIndices].sort((a, b) => a - b)) {
          yield sseData({ type: 'content_block_stop', index }, 'content_block_stop');
        }
        openToolBlockIndices.clear();
      }

      pendingMessageDelta = { stopReason: mapStopReason(finishReason), usageJson: usageJsonAtFinish };
    }
  }

  function* handleToolCallDelta(toolCall: unknown): Generator<string> {
    const record = asRecord(toolCall);
    if (record === undefined) return;
    const chatIndex = asNumber(record['index']) ?? resolveToolKeyWithoutIndex(record);
    const idDelta = asString(record['id']);
    const func = asRecord(record['function']);
    const nameDelta = func === undefined ? undefined : asString(func['name']);
    const argsDelta = func === undefined ? '' : asString(func['arguments']) ?? '';

    let state = toolBlocksByIndex.get(chatIndex);
    if (state === undefined) {
      state = {
        anthropicIndex: nextContentIndex.value,
        id: '',
        name: '',
        started: false,
        pendingArgs: '',
        consecutiveWhitespace: 0,
        aborted: false,
      };
      nextContentIndex.value += 1;
      toolBlocksByIndex.set(chatIndex, state);
    }
    if (state.aborted) return;

    if (idDelta !== undefined && idDelta.length > 0) state.id = idDelta;
    if (nameDelta !== undefined && nameDelta.length > 0) state.name = nameDelta;
    if (argsDelta.length > 0) {
      // 无限空白 bug 检测（Copilot）。
      for (const ch of argsDelta) {
        if (/\s/.test(ch)) state.consecutiveWhitespace += 1;
        else state.consecutiveWhitespace = 0;
      }
      if (state.consecutiveWhitespace >= INFINITE_WHITESPACE_THRESHOLD) {
        state.aborted = true;
      } else if (state.started) {
        // 立即下发
      } else {
        state.pendingArgs += argsDelta;
      }
    }

    const shouldStart = !state.started && state.id.length > 0 && state.name.length > 0;
    if (shouldStart) state.started = true;
    const pendingAfterStart = shouldStart && state.pendingArgs.length > 0 ? state.pendingArgs : undefined;
    if (pendingAfterStart !== undefined) state.pendingArgs = '';
    const immediateDelta = state.started && argsDelta.length > 0 && !state.aborted ? argsDelta : undefined;

    if (shouldStart) {
      yield sseData(
        { type: 'content_block_start', index: state.anthropicIndex, content_block: { type: 'tool_use', id: state.id, name: state.name } },
        'content_block_start',
      );
      openToolBlockIndices.add(state.anthropicIndex);
    }
    if (pendingAfterStart !== undefined && pendingAfterStart.length > 0) {
      yield sseData(
        { type: 'content_block_delta', index: state.anthropicIndex, delta: { type: 'input_json_delta', partial_json: pendingAfterStart } },
        'content_block_delta',
      );
    }
    if (immediateDelta !== undefined) {
      yield sseData(
        { type: 'content_block_delta', index: state.anthropicIndex, delta: { type: 'input_json_delta', partial_json: immediateDelta } },
        'content_block_delta',
      );
    }
  }

  function resolveToolKeyWithoutIndex(toolCall: unknown): number {
    let lastKey: number | undefined;
    for (const key of toolBlocksByIndex.keys()) lastKey = key;
    const id = asString(field(toolCall, 'id'));
    if (id === undefined || id.length === 0) return lastKey ?? 0;
    for (const [key, state] of toolBlocksByIndex) {
      if (state.id === id) return key;
    }
    return lastKey === undefined ? 0 : lastKey + 1;
  }
}

/** chat chunk.usage → Anthropic 三桶 usage JSON（build_anthropic_usage_json）。 */
function chatUsageJsonOf(usage: unknown): Record<string, unknown> | undefined {
  const record = asRecord(usage);
  if (record === undefined) return undefined;
  const split = buildAnthropicUsageJsonFromChatUsage(record);
  const usageJson: Record<string, unknown> = { input_tokens: split.inputTokens, output_tokens: split.outputTokens };
  if (split.cacheRead > 0) usageJson['cache_read_input_tokens'] = split.cacheRead;
  if (split.cacheCreation > 0) usageJson['cache_creation_input_tokens'] = split.cacheCreation;
  return usageJson;
}

/** map_stop_reason。 */
function mapStopReason(finishReason: string): string {
  switch (finishReason) {
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'stop':
      return 'end_turn';
    case 'length':
      return 'max_tokens';
    case 'content_filter':
      return 'end_turn';
    default:
      return 'end_turn';
  }
}
