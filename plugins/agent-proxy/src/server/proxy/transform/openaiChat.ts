/**
 * Anthropic Messages 入站 ↔ OpenAI Chat Completions 上游（非流式请求/响应转换）。
 * cc-switch src-tauri/src/proxy/providers/transform.rs 的移植（MVP：Claude Code
 * 接入 OpenRouter 等 Chat 兼容上游）。
 *
 * 模型映射由引擎统一处理（model_mapper 语义），本层只做结构转换。
 * reasoning_content 兼容位：cc-switch 按 provider meta 决定 preserve；aork 的
 * ConversionContext 只有 agent/providerId，MVP 固定走通用 OpenAI 兼容路径
 * （preserve=false，即 cc-switch 的默认转换），DeepSeek/MiMo 特化见模块 notes。
 */
import type { ConversionContext, ConversionResponse, ConversionResponseInput } from './types.js';
import {
  TransformError,
  asArray,
  asBool,
  asNumber,
  asRecord,
  asString,
  canonicalJsonString,
  chatContentSegments,
  cleanSchema,
  field,
  isOpenAiOSeries,
  mapToolChoiceToChat,
  pointer,
  readableFromAsyncIterable,
  resolveReasoningEffort,
  splitLeadingThinkBlock,
  stripLeadingAnthropicBillingHeader,
  supportsReasoningEffort,
  unwrapChatCompletionEnvelope,
} from './types.js';
import { createAnthropicSseStreamFromChat } from './openaiChatStream.js';
import { SseUsageCollector, parseNonStreaming } from '../usage/collect.js';

// ---------------------------------------------------------------------------
// 请求：Anthropic → OpenAI Chat（transform.rs anthropic_to_openai_with_reasoning_content）
// ---------------------------------------------------------------------------

/** inject_openai_stream_include_usage：流式请求显式声明 include_usage，否则上游默认不发 usage chunk。 */
export function injectOpenAiStreamIncludeUsage(result: Record<string, unknown>): void {
  if (asBool(result['stream']) !== true) return;
  const existing = asRecord(result['stream_options']);
  if (existing) {
    existing['include_usage'] = true;
  } else {
    result['stream_options'] = { include_usage: true };
  }
}

export function anthropicToOpenAi(body: unknown): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  // 模型名透传（映射归引擎）。
  const model = asString(field(body, 'model'));
  if (model !== undefined) result['model'] = model;

  const messages: unknown[] = [];

  // system prompt：字符串或数组合并为一条 system 消息（跨轮字节稳定、前缀缓存友好）。
  const system = field(body, 'system');
  if (typeof system === 'string') {
    const text = stripLeadingAnthropicBillingHeader(system);
    if (text.length > 0) messages.push({ role: 'system', content: text });
  } else {
    const systemParts = asArray(system);
    if (systemParts) {
      const parts: string[] = [];
      for (const msg of systemParts) {
        const text = asString(field(msg, 'text'));
        if (text === undefined) continue;
        const stripped = stripLeadingAnthropicBillingHeader(text);
        if (stripped.length > 0) parts.push(stripped);
      }
      if (parts.length > 0) messages.push({ role: 'system', content: parts.join('\n') });
    }
  }

  // messages 转换（一条 Anthropic 消息可能产出多条 Chat 消息：tool_result 拆独立 tool 消息）。
  const msgs = asArray(field(body, 'messages'));
  if (msgs) {
    for (const msg of msgs) {
      const role = asString(field(msg, 'role')) ?? 'user';
      messages.push(...convertMessageToOpenAi(role, field(msg, 'content')));
    }
  }

  result['messages'] = messages;

  // 参数转换：o-series 需要 max_completion_tokens。
  const modelName = model ?? '';
  const maxTokens = field(body, 'max_tokens');
  if (maxTokens !== undefined) {
    if (isOpenAiOSeries(modelName)) result['max_completion_tokens'] = maxTokens;
    else result['max_tokens'] = maxTokens;
  }
  for (const key of ['temperature', 'top_p', 'stream']) {
    const value = field(body, key);
    if (value !== undefined) result[key] = value;
  }
  const stopSequences = field(body, 'stop_sequences');
  if (stopSequences !== undefined) result['stop'] = stopSequences;

  // Anthropic thinking → OpenAI reasoning_effort。
  if (supportsReasoningEffort(modelName)) {
    const effort = resolveReasoningEffort(body);
    if (effort !== undefined) result['reasoning_effort'] = effort;
  }

  // tools（过滤 BatchTool；description 缺省时省略而非 null——严格上游对 null 整条拒绝）。
  const tools = asArray(field(body, 'tools'));
  if (tools) {
    const openaiTools = tools
      .filter(t => asString(field(t, 'type')) !== 'BatchTool')
      .map(t => {
        const func: Record<string, unknown> = { name: asString(field(t, 'name')) ?? '' };
        const description = field(t, 'description');
        if (description !== undefined && description !== null) func['description'] = description;
        func['parameters'] = cleanSchema(field(t, 'input_schema') ?? {});
        return { type: 'function', function: func };
      });
    if (openaiTools.length > 0) result['tools'] = openaiTools;
  }

  const toolChoice = field(body, 'tool_choice');
  if (toolChoice !== undefined) result['tool_choice'] = mapToolChoiceToChat(toolChoice);

  injectOpenAiStreamIncludeUsage(result);
  return result;
}

/** 转换单条 Anthropic 消息为 0..n 条 Chat 消息（convert_message_to_openai）。 */
function convertMessageToOpenAi(role: string, content: unknown): unknown[] {
  const result: unknown[] = [];

  if (content === undefined || content === null) {
    result.push({ role, content: null });
    return result;
  }

  if (typeof content === 'string') {
    result.push({ role, content });
    return result;
  }

  const blocks = asArray(content);
  if (blocks) {
    const contentParts: unknown[] = [];
    const toolCalls: unknown[] = [];
    const pendingToolMedia: Array<{ id: string; parts: unknown[] }> = [];

    for (const block of blocks) {
      const blockType = asString(field(block, 'type')) ?? '';
      switch (blockType) {
        case 'text': {
          const text = asString(field(block, 'text'));
          if (text !== undefined) contentParts.push({ type: 'text', text });
          break;
        }
        case 'image': {
          const media = chatMediaPartFromAnthropicImage(block);
          if (media !== undefined) contentParts.push(media);
          break;
        }
        case 'tool_use': {
          const id = asString(field(block, 'id')) ?? '';
          const name = asString(field(block, 'name')) ?? '';
          const input = field(block, 'input') ?? {};
          toolCalls.push({
            id,
            type: 'function',
            function: { name, arguments: canonicalJsonString(input) },
          });
          break;
        }
        case 'tool_result': {
          // tool_result 变成单独的 tool role 消息；媒体拆到紧随的 user 消息
          // （Chat tool 消息不能携带 image parts）。
          const toolUseId = asString(field(block, 'tool_use_id')) ?? '';
          const plan = planToolOutputMedia(field(block, 'content'));
          if (plan.mediaParts.length > 0) pendingToolMedia.push({ id: toolUseId, parts: plan.mediaParts });
          result.push({ role: 'tool', tool_call_id: toolUseId, content: plan.toolContent });
          break;
        }
        case 'thinking':
        case 'redacted_thinking':
          // 通用 OpenAI 兼容路径不发送 reasoning_content（preserve=false）。
          break;
        default:
          break;
      }
    }

    // 平行 tool result 保持相邻，媒体合成 user 消息插在其后、同轮正文之前。
    flushPendingToolMedia(result, pendingToolMedia);

    if (contentParts.length > 0 || toolCalls.length > 0) {
      const msg: Record<string, unknown> = { role };
      if (contentParts.length === 0) {
        msg['content'] = null;
      } else if (contentParts.length === 1) {
        const text = asString(field(contentParts[0], 'text'));
        msg['content'] = text !== undefined ? text : contentParts;
      } else {
        msg['content'] = contentParts;
      }
      if (toolCalls.length > 0) msg['tool_calls'] = toolCalls;
      result.push(msg);
    }

    return result;
  }

  // 其他情况直接透传。
  result.push({ role, content });
  return result;
}

function flushPendingToolMedia(result: unknown[], pendingToolMedia: Array<{ id: string; parts: unknown[] }>): void {
  if (pendingToolMedia.length === 0) return;
  const parts: unknown[] = [];
  for (const media of pendingToolMedia) {
    parts.push({ type: 'text', text: `[media output for tool call ${media.id} moved to the following parts]` });
    parts.push(...media.parts);
  }
  result.push({ role: 'user', content: parts });
  pendingToolMedia.length = 0;
}

/** chat_media_part_from_tool_part：Anthropic image block → OpenAI image_url part。 */
function chatMediaPartFromAnthropicImage(block: unknown): unknown {
  const source = field(block, 'source');
  const sourceType = asString(field(source, 'type'));
  if (sourceType === 'base64') {
    const mediaType = asString(field(source, 'media_type')) ?? 'image/png';
    const data = asString(field(source, 'data'));
    if (data === undefined) return undefined;
    return { type: 'image_url', image_url: { url: `data:${mediaType};base64,${data}` } };
  }
  if (sourceType === 'url') {
    const url = asString(field(source, 'url'));
    if (url === undefined || url.length === 0) return undefined;
    return { type: 'image_url', image_url: { url } };
  }
  return undefined;
}

/** plan_chat_tool_output_media 的精简形态：文本进 tool content，图片拆到后续 user 消息。 */
function planToolOutputMedia(contentValue: unknown): { toolContent: string; mediaParts: unknown[] } {
  const mediaParts: unknown[] = [];
  if (contentValue === undefined || contentValue === null) return { toolContent: '', mediaParts };
  if (typeof contentValue === 'string') return { toolContent: contentValue, mediaParts };
  const blocks = asArray(contentValue);
  if (!blocks) return { toolContent: canonicalJsonString(contentValue), mediaParts };
  const texts: string[] = [];
  for (const block of blocks) {
    if (asString(field(block, 'type')) === 'image') {
      const media = chatMediaPartFromAnthropicImage(block);
      if (media !== undefined) mediaParts.push(media);
      continue;
    }
    const text = asString(field(block, 'text'));
    if (text !== undefined) texts.push(text);
    else texts.push(canonicalJsonString(block));
  }
  return { toolContent: texts.join('\n'), mediaParts };
}

// ---------------------------------------------------------------------------
// 响应：OpenAI Chat → Anthropic（transform.rs openai_to_anthropic）
// ---------------------------------------------------------------------------

export function openAiToAnthropic(body: unknown): Record<string, unknown> {
  const unwrapped = unwrapChatCompletionEnvelope(body);
  const choices = asArray(field(unwrapped, 'choices'));
  if (!choices || choices.length === 0) {
    throw new TransformError(choices ? 'Empty choices array' : 'No choices in response');
  }
  const choice = asRecord(choices[0]);
  const messageRecord = asRecord(choice === undefined ? undefined : field(choice, 'message'));
  if (messageRecord === undefined) throw new TransformError('No message in choice');

  const content: unknown[] = [];
  let hasToolUse = false;

  // DeepSeek 等把思考放在 message.reasoning_content（空值过滤与流式路径一致）。
  const reasoningContent = asString(messageRecord['reasoning_content']);
  if (reasoningContent !== undefined && reasoningContent.length > 0) {
    content.push({ type: 'thinking', thinking: reasoningContent });
  }

  // 文本/拒绝内容；正文开头的内联 <think> 块拆成 thinking（只看第一段文本）。
  let leadingText = true;
  const pushText = (text: string): void => {
    const split = leadingText ? splitLeadingThinkBlock(text) : undefined;
    leadingText = false;
    if (split === undefined) {
      content.push({ type: 'text', text });
      return;
    }
    const [thinking, answer] = split;
    if (thinking.length > 0) content.push({ type: 'thinking', thinking });
    if (answer.length > 0) content.push({ type: 'text', text: answer });
  };

  const msgContent = messageRecord['content'];
  if (typeof msgContent === 'string') {
    if (msgContent.length > 0) pushText(msgContent);
  } else {
    const parts = asArray(msgContent);
    if (parts) {
      for (const part of parts) {
        const partType = asString(field(part, 'type')) ?? '';
        if (partType === 'text' || partType === 'output_text') {
          const text = asString(field(part, 'text'));
          if (text !== undefined && text.length > 0) pushText(text);
        } else if (partType === 'thinking') {
          for (const seg of chatContentSegments([part])) {
            if (seg.kind === 'thinking') content.push({ type: 'thinking', thinking: seg.text });
          }
        } else if (partType === 'refusal') {
          const refusal = asString(field(part, 'refusal'));
          if (refusal !== undefined && refusal.length > 0) content.push({ type: 'text', text: refusal });
        }
      }
    }
  }
  const refusal = asString(messageRecord['refusal']);
  if (refusal !== undefined && refusal.length > 0) content.push({ type: 'text', text: refusal });

  // tool_calls → tool_use blocks。
  const toolCalls = asArray(messageRecord['tool_calls']);
  if (toolCalls !== undefined && toolCalls.length > 0) hasToolUse = true;
  for (const tc of toolCalls ?? []) {
    const id = asString(field(tc, 'id')) ?? '';
    const func = asRecord(field(tc, 'function'));
    const name = func === undefined ? '' : asString(func['name']) ?? '';
    const argsStr = func === undefined ? '{}' : asString(func['arguments']) ?? '{}';
    let input: unknown = {};
    try {
      input = JSON.parse(argsStr);
    } catch {
      input = {};
    }
    content.push({ type: 'tool_use', id, name, input });
  }

  // 兼容旧格式 function_call。
  if (!hasToolUse) {
    const functionCall = asRecord(messageRecord['function_call']);
    if (functionCall) {
      const id = asString(functionCall['id']) ?? '';
      const name = asString(functionCall['name']) ?? '';
      const rawArgs = functionCall['arguments'];
      let input: unknown = {};
      if (typeof rawArgs === 'string') {
        try {
          input = JSON.parse(rawArgs);
        } catch {
          input = {};
        }
      } else if (asRecord(rawArgs) !== undefined || asArray(rawArgs) !== undefined) {
        input = rawArgs;
      }
      if (name.length > 0 || rawArgs !== undefined) {
        content.push({ type: 'tool_use', id, name, input });
        hasToolUse = true;
      }
    }
  }

  // finish_reason → stop_reason。
  const finishReason = choice === undefined ? undefined : asString(choice['finish_reason']);
  const stopReason = mapFinishReasonToStopReason(finishReason) ?? (hasToolUse ? 'tool_use' : undefined);

  // usage：OpenAI prompt_tokens 含缓存，Anthropic input_tokens 不含 → 拆三桶
  // （input + cache_read + cache_creation == prompt_tokens）。每环「存在且非 0」。
  const usage = field(unwrapped, 'usage') ?? {};
  const cached =
    providedNonzero(field(usage, 'cache_read_input_tokens')) ??
    providedNonzero(pointer(usage, '/prompt_tokens_details/cached_tokens')) ??
    providedNonzero(field(usage, 'prompt_cache_hit_tokens')) ??
    0;
  const cacheCreation =
    asNumber(field(usage, 'cache_creation_input_tokens')) ??
    asNumber(pointer(usage, '/prompt_tokens_details/cache_write_tokens')) ??
    asNumber(pointer(usage, '/input_tokens_details/cache_write_tokens')) ??
    0;
  const promptTokens = asNumber(field(usage, 'prompt_tokens')) ?? 0;
  const completionTokens = asNumber(field(usage, 'completion_tokens')) ?? 0;
  const inputTokens = Math.max(0, promptTokens - cached - cacheCreation);

  const usageJson: Record<string, unknown> = { input_tokens: inputTokens, output_tokens: completionTokens };
  if (cached > 0) usageJson['cache_read_input_tokens'] = cached;
  if (cacheCreation > 0) usageJson['cache_creation_input_tokens'] = cacheCreation;

  const record = asRecord(unwrapped);
  return {
    id: record === undefined ? '' : asString(record['id']) ?? '',
    type: 'message',
    role: 'assistant',
    content,
    model: record === undefined ? '' : asString(record['model']) ?? '',
    stop_reason: stopReason,
    stop_sequence: null,
    usage: usageJson,
  };
}

function providedNonzero(value: unknown): number | undefined {
  const n = asNumber(value);
  return n !== undefined && n > 0 ? n : undefined;
}

function mapFinishReasonToStopReason(finishReason: string | undefined): string | undefined {
  if (finishReason === undefined) return undefined;
  switch (finishReason) {
    case 'stop':
      return 'end_turn';
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'content_filter':
      return 'end_turn';
    default:
      return 'end_turn';
  }
}

// ---------------------------------------------------------------------------
// 适配器入口（types.ts 的 getAdapter 分派到这里）
// ---------------------------------------------------------------------------

/** Anthropic 入站 → openai_chat 上游请求体。 */
export function convertAnthropicRequestToChat(body: unknown, _context: ConversionContext): unknown {
  return anthropicToOpenAi(body);
}

/** openai_chat 上游响应 → Anthropic 客户端响应（流式/非流式分派 + 用量旁路）。 */
export async function convertChatResponseToAnthropic(
  response: ConversionResponseInput,
  _context: ConversionContext,
): Promise<ConversionResponse> {
  if (response.stream !== undefined) {
    const collector = new SseUsageCollector('openai_chat');
    const stream = readableFromAsyncIterable(createAnthropicSseStreamFromChat(response.stream, collector));
    return {
      status: response.status,
      headers: { 'content-type': 'text/event-stream' },
      stream,
      usagePromise: collector.promise,
    };
  }

  const body = await response.json();
  return {
    status: response.status,
    headers: { 'content-type': 'application/json' },
    body: openAiToAnthropic(body),
    usagePromise: Promise.resolve(parseNonStreaming('openai_chat', body)),
  };
}

// 供 openaiChatStream 复用的 usage 三桶拆分（build_anthropic_usage_json）。
export function buildAnthropicUsageJsonFromChatUsage(
  usage: unknown,
): { inputTokens: number; outputTokens: number; cacheRead: number; cacheCreation: number } {
  const cached =
    providedNonzero(field(usage, 'cache_read_input_tokens')) ??
    providedNonzero(pointer(usage, '/prompt_tokens_details/cached_tokens')) ??
    providedNonzero(field(usage, 'prompt_cache_hit_tokens')) ??
    0;
  const cacheCreation =
    asNumber(field(usage, 'cache_creation_input_tokens')) ??
    providedNonzero(pointer(usage, '/prompt_tokens_details/cache_write_tokens')) ??
    0;
  const promptTokens = asNumber(field(usage, 'prompt_tokens')) ?? 0;
  const completionTokens = asNumber(field(usage, 'completion_tokens')) ?? 0;
  return {
    inputTokens: Math.max(0, promptTokens - cached - cacheCreation),
    outputTokens: completionTokens,
    cacheRead: cached,
    cacheCreation,
  };
}
