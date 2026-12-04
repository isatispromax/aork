/**
 * Codex Responses 入站 → Anthropic Messages 上游（请求/非流式响应转换）。
 * cc-switch src-tauri/src/proxy/providers/transform_codex_anthropic.rs 的移植（MVP）。
 *
 * 覆盖：thinking 判定全套（effort→budget、adaptive 模型表、签名历史有效性、
 * forced tool_choice 关 thinking）、max_tokens 缺省 32000、system/developer
 * 折叠、input[] → messages（tool_use/tool_result 相邻配对修复、签名 thinking
 * 经 encrypted_content 密封回放、图片/文档块、压缩条目）、响应侧 Anthropic →
 * Responses（tool_use → function_call item、thinking → reasoning item、
 * usage 三桶合并、stop_reason → status/incomplete_details）。
 */
import type { ConversionContext, ConversionResponse, ConversionResponseInput } from './types.js';
import {
  COMPACT_PROMPT,
  TransformError,
  acceptsUnsignedToolHistory,
  adaptiveThinkingIsDefault,
  asArray,
  asRecord,
  asString,
  asBool,
  asNumber,
  canonicalJsonString,
  compactionItemReplayText,
  decodeAnthropicThinkingBlock,
  field,
  mapAnthropicStopReasonToStatus,
  buildResponsesUsageFromAnthropic,
  nonEmptyString,
  pointer,
  readableFromAsyncIterable,
  responsesReasoningItemFromAnthropicBlock,
  sanitizeAnthropicToolUseInput,
  splitLeadingThinkBlock,
  thinkingCannotBeDisabled,
  usesAdaptiveThinking,
} from './types.js';
import {
  CodexToolContext,
  TOOL_SEARCH_PROXY_NAME,
  buildCodexToolContextFromRequest,
  lookupRequestToolContext,
  rememberRequestToolContext,
  responseMessageItemIdIndexed,
  responseToolCallItemFromChatName,
  responseToolCallItemIdFromChatName,
} from './codexChat.js';
import { createResponsesSseStreamFromAnthropic } from './codexAnthropicStream.js';
import { SseUsageCollector, parseNonStreaming } from '../usage/collect.js';

/** Anthropic max_tokens 缺省（thinking 计入 max_tokens，32000 覆盖全部 Claude 4+ 输出上限）。 */
export const DEFAULT_CODEX_ANTHROPIC_MAX_TOKENS = 32000;

/** effort_to_thinking_budget。 */
export function effortToThinkingBudget(effort: string): number | undefined {
  switch (effort.trim().toLowerCase()) {
    case 'minimal':
    case 'low':
      return 2048;
    case 'medium':
      return 8192;
    case 'high':
      return 16384;
    case 'xhigh':
    case 'max':
    case 'ultra':
      return 24576;
    default:
      return undefined;
  }
}

function codexEffortToAnthropic(effort: string): 'low' | 'medium' | 'high' | 'max' | undefined {
  switch (effort.trim().toLowerCase()) {
    case 'minimal':
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
      return 'high';
    case 'xhigh':
    case 'max':
    case 'ultra':
      return 'max';
    default:
      return undefined;
  }
}

function reasoningExplicitlyDisabled(effort: string | undefined): boolean {
  const normalized = effort?.trim().toLowerCase();
  return normalized === 'none' || normalized === 'off' || normalized === 'disabled';
}

function isMeaningfulText(text: string): boolean {
  return text.trim().length > 0;
}

/** responses_system_text：system/developer 消息的文本集合。 */
function responsesSystemText(item: unknown): string[] {
  const content = field(item, 'content');
  if (typeof content === 'string') {
    return isMeaningfulText(content) ? [content.trim()] : [];
  }
  const parts = asArray(content);
  if (parts !== undefined) {
    const out: string[] = [];
    for (const part of parts) {
      const type = asString(field(part, 'type'));
      if (type !== 'input_text' && type !== 'output_text' && type !== 'text') continue;
      const text = asString(field(part, 'text'));
      if (text !== undefined && isMeaningfulText(text)) out.push(text.trim());
    }
    return out;
  }
  return [];
}

// ---------------------------------------------------------------------------
// 请求：Responses → Anthropic（responses_request_to_anthropic）
// ---------------------------------------------------------------------------

export function responsesRequestToAnthropic(body: unknown, defaultMaxTokens: number = DEFAULT_CODEX_ANTHROPIC_MAX_TOKENS): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const toolContext = buildCodexToolContextFromRequest(body);
  const model = asString(field(body, 'model')) ?? '';

  if (model.length > 0) result['model'] = model;

  // instructions 与历史 system/developer 消息 → Anthropic system。
  const systemParts: string[] = [];
  const instructions = asString(field(body, 'instructions'));
  if (instructions !== undefined && isMeaningfulText(instructions)) systemParts.push(instructions.trim());
  const items = asArray(field(body, 'input'));
  if (items !== undefined) {
    for (const item of items) {
      const role = asString(field(item, 'role'));
      if (role === 'system' || role === 'developer') systemParts.push(...responsesSystemText(item));
    }
  }
  if (systemParts.length > 0) result['system'] = systemParts.join('\n\n');

  // input → messages（随后做完整性修复）。
  let messages: unknown[] = [];
  if (items !== undefined) {
    messages = convertInputToMessages(items, toolContext);
  } else {
    const textInput = asString(field(body, 'input'));
    if (textInput !== undefined && isMeaningfulText(textInput)) {
      messages = [{ role: 'user', content: [{ type: 'text', text: textInput }] }];
    }
  }
  // Anthropic /v1/messages 要求非空且首条为 user。
  dropIncompleteToolTurns(messages);
  dropEmptyMessages(messages);
  ensureLeadingUserMessage(messages);
  if (messages.length === 0) throw new TransformError('cannot convert Codex request: empty messages');
  trimTrailingAssistantText(messages);
  dropEmptyMessages(messages);
  if (messages.length === 0) throw new TransformError('cannot convert Codex request: empty messages');
  let thinkingHistoryIsValid = trailingTurnSupportsThinking(messages);
  result['messages'] = messages;

  const reasoningEffort = asString(pointer(body, '/reasoning/effort'));
  const adaptiveModel = usesAdaptiveThinking(model);
  const adaptiveByDefault = adaptiveThinkingIsDefault(model);
  const cannotDisableThinking = thinkingCannotBeDisabled(model);
  // Opus 5.5 / Sonnet 5.5 等接受无签名 tool history 保留 adaptive thinking。
  thinkingHistoryIsValid = thinkingHistoryIsValid || acceptsUnsignedToolHistory(model);

  // max_output_tokens → max_tokens（必填）。
  const requestedMaxTokens = asNumber(field(body, 'max_output_tokens'));
  const maxTokens = requestedMaxTokens !== undefined && requestedMaxTokens > 0 ? requestedMaxTokens : defaultMaxTokens;
  let thinkingEnabled = false;
  let thinkingBudget = reasoningEffort !== undefined ? (effortToThinkingBudget(reasoningEffort) ?? 0) : 0;
  const explicitlyDisabled = reasoningExplicitlyDisabled(reasoningEffort);
  const mappedEffort = reasoningEffort !== undefined ? codexEffortToAnthropic(reasoningEffort) : undefined;
  const adaptiveShouldThink = adaptiveModel && (adaptiveByDefault || mappedEffort !== undefined);

  if (!thinkingHistoryIsValid) {
    if (cannotDisableThinking) {
      throw new TransformError('Anthropic model requires thinking, but the tool history has no signed thinking block to replay');
    }
    if (adaptiveShouldThink) result['thinking'] = { type: 'disabled' };
  } else if (adaptiveShouldThink && (!explicitlyDisabled || cannotDisableThinking)) {
    thinkingEnabled = true;
    result['thinking'] = { type: 'adaptive' };
    if (mappedEffort !== undefined) result['output_config'] = { effort: mappedEffort };
    else if (explicitlyDisabled && cannotDisableThinking) result['output_config'] = { effort: 'low' };
  } else if (explicitlyDisabled) {
    result['thinking'] = { type: 'disabled' };
  } else if (thinkingBudget > 0) {
    thinkingEnabled = true;
    // Anthropic 要求 max_tokens > budget_tokens 且 budget >= 1024：预算钳到
    // max_tokens 的一半，剩余低于 1024 时关 thinking 恢复普通采样。
    const ceiling = Math.floor(maxTokens / 2);
    thinkingBudget = Math.min(thinkingBudget, ceiling);
    if (thinkingBudget < 1024) thinkingEnabled = false;
  }
  result['max_tokens'] = maxTokens;

  if (thinkingEnabled && !adaptiveModel) {
    result['thinking'] = { type: 'enabled', budget_tokens: thinkingBudget };
  }

  // thinking 关闭时才透传采样参数（Anthropic thinking 模式下禁止 temperature/top_p）。
  if (!thinkingEnabled) {
    const temperature = field(body, 'temperature');
    if (temperature !== undefined) result['temperature'] = temperature;
    const topP = field(body, 'top_p');
    if (topP !== undefined) result['top_p'] = topP;
  }

  const stream = field(body, 'stream');
  if (stream !== undefined) result['stream'] = stream;

  // 工具：压缩回合不带工具（与 Codex 本地压缩请求同形）。
  const anthTools: unknown[] =
    toolContext.isCompactionRequest()
      ? []
      : toolContext
          .getChatTools()
          .map(chatTool => chatToolToAnthropicTool(chatTool))
          .filter((tool): tool is Record<string, unknown> => tool !== undefined);
  const hasTools = anthTools.length > 0;
  if (hasTools) result['tools'] = anthTools;

  // tool_choice 仅在有 tools 时转发（Anthropic 无 tools 的 tool_choice 400 且不可重试）。
  if (hasTools) {
    const toolChoice = field(body, 'tool_choice');
    if (toolChoice !== undefined) {
      const mapped = mapToolChoiceToAnthropic(toolChoice, toolContext);
      const mappedType = asString(asRecord(mapped)?.['type']);
      const forced = mappedType === 'any' || mappedType === 'tool';
      if (thinkingEnabled && forced) {
        if (cannotDisableThinking) {
          throw new TransformError('Anthropic model requires adaptive thinking and cannot honor a forced tool_choice');
        }
        // 保留显式工具约束，本轮关闭 thinking（不静默弱化 required/具名选择）。
        result['thinking'] = { type: 'disabled' };
        delete result['output_config'];
        const temperature = field(body, 'temperature');
        if (temperature !== undefined) result['temperature'] = temperature;
        const topP = field(body, 'top_p');
        if (topP !== undefined) result['top_p'] = topP;
      }
      result['tool_choice'] = mapped;
    }

    if (asBool(field(body, 'parallel_tool_calls')) === false) {
      if (result['tool_choice'] === undefined) result['tool_choice'] = { type: 'auto' };
      const toolChoiceRecord = asRecord(result['tool_choice']);
      if (toolChoiceRecord !== undefined) toolChoiceRecord['disable_parallel_tool_use'] = true;
    }
  }

  return result;
}

/** chat_tool_to_anthropic_tool：Chat 形态工具 → Anthropic 工具（strict 不转发）。 */
function chatToolToAnthropicTool(chatTool: unknown): Record<string, unknown> | undefined {
  const func = asRecord(field(chatTool, 'function'));
  if (func === undefined) return undefined;
  const name = asString(func['name'])?.trim();
  if (name === undefined || name.length === 0) return undefined;
  const paramsRecord = asRecord(func['parameters']);
  let inputSchema: Record<string, unknown> =
    paramsRecord !== undefined && Object.keys(paramsRecord).length > 0 ? { ...paramsRecord } : { type: 'object', properties: {} };
  if (inputSchema['type'] !== 'object') inputSchema['type'] = 'object';
  const tool: Record<string, unknown> = { name, input_schema: inputSchema };
  const description = asString(func['description']);
  if (description !== undefined) tool['description'] = description;
  return tool;
}

/** map_tool_choice_to_anthropic（未识别形态降级 auto 防 400）。 */
function mapToolChoiceToAnthropic(toolChoice: unknown, toolContext: CodexToolContext): unknown {
  if (typeof toolChoice === 'string') {
    switch (toolChoice) {
      case 'required':
        return { type: 'any' };
      case 'auto':
        return { type: 'auto' };
      case 'none':
        return { type: 'none' };
      default:
        return { type: 'auto' };
    }
  }
  const record = asRecord(toolChoice);
  if (record === undefined) return { type: 'auto' };
  const type = asString(record['type']);
  if (type === 'function') {
    const name = asString(record['name']) ?? '';
    const upstreamName = toolContext.chatNameForResponseFunction(name, field(record, 'namespace'));
    return { type: 'tool', name: upstreamName };
  }
  if (type === 'custom') {
    const upstreamName = toolContext.chatNameForResponseFunction(asString(record['name']) ?? '', undefined);
    return { type: 'tool', name: upstreamName };
  }
  if (type === 'tool_search') {
    return { type: 'tool', name: TOOL_SEARCH_PROXY_NAME };
  }
  return { type: 'auto' };
}

// ---------------------------------------------------------------------------
// input[] → Anthropic messages（convert_input_to_messages）
// ---------------------------------------------------------------------------

function pushBlock(messages: unknown[], role: 'user' | 'assistant', block: unknown): void {
  const last = asRecord(messages[messages.length - 1]);
  if (last !== undefined && asString(last['role']) === role) {
    const content = asArray(last['content']);
    if (content !== undefined) {
      content.push(block);
      return;
    }
  }
  messages.push({ role, content: [block] });
}

/** push_tool_result_block：tool_result 必须先于同 user 轮的 text/image 块。 */
function pushToolResultBlock(messages: unknown[], block: unknown): void {
  const last = asRecord(messages[messages.length - 1]);
  if (last !== undefined && asString(last['role']) === 'user') {
    const content = asArray(last['content']);
    if (content !== undefined) {
      let insertAt = content.length;
      for (let i = 0; i < content.length; i++) {
        if (asString(field(content[i], 'type')) !== 'tool_result') {
          insertAt = i;
          break;
        }
      }
      content.splice(insertAt, 0, block);
      return;
    }
  }
  messages.push({ role: 'user', content: [block] });
}

function pushAssistantThinkingBlock(messages: unknown[], block: unknown): void {
  const last = asRecord(messages[messages.length - 1]);
  if (last !== undefined && asString(last['role']) === 'assistant') {
    const content = asArray(last['content']);
    if (content !== undefined) {
      let index = 0;
      while (index < content.length) {
        const type = asString(field(content[index], 'type'));
        if (type === 'thinking' || type === 'redacted_thinking') index += 1;
        else break;
      }
      content.splice(index, 0, block);
      return;
    }
  }
  pushBlock(messages, 'assistant', block);
}

/** Responses input_image → Anthropic image block（data: base64 或 http(s) URL）。 */
function imageBlockFromInputImage(part: unknown): Record<string, unknown> | undefined {
  const imageUrl = field(part, 'image_url');
  const url =
    typeof imageUrl === 'string'
      ? imageUrl
      : asString(asRecord(imageUrl)?.['url']);
  if (url === undefined || url.length === 0) return undefined;

  const lowerPrefix5 = url.slice(0, 5).toLowerCase();
  if (lowerPrefix5 === 'data:') {
    const rest = url.slice(5);
    const commaAt = rest.indexOf(',');
    if (commaAt < 0) return undefined;
    const meta = rest.slice(0, commaAt);
    const data = rest.slice(commaAt + 1);
    const mediaType = meta.split(';')[0] || 'image/png';
    return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
  }
  const lowerPrefix7 = url.slice(0, 7).toLowerCase();
  const lowerPrefix8 = url.slice(0, 8).toLowerCase();
  if (lowerPrefix7 === 'http://' || lowerPrefix8 === 'https://') {
    return { type: 'image', source: { type: 'url', url } };
  }
  return undefined;
}

/** Responses input_file → Anthropic document block。 */
function documentBlockFromInputFile(part: unknown): Record<string, unknown> | undefined {
  const filename = nonEmptyString(field(part, 'filename'));

  let block: Record<string, unknown>;
  const fileUrl = asString(field(part, 'file_url'));
  if (fileUrl !== undefined && (fileUrl.startsWith('http://') || fileUrl.startsWith('https://'))) {
    block = { type: 'document', source: { type: 'url', url: fileUrl } };
  } else {
    const fileData = asString(field(part, 'file_data'));
    if (fileData === undefined) return undefined;
    if (!fileData.startsWith('data:')) return undefined;
    const rest = fileData.slice(5);
    const commaAt = rest.indexOf(',');
    if (commaAt < 0) return undefined;
    const meta = rest.slice(0, commaAt);
    const data = rest.slice(commaAt + 1);
    if (data.length === 0) return undefined;
    const mediaType = meta.split(';')[0] || 'application/pdf';
    block = { type: 'document', source: { type: 'base64', media_type: mediaType, data } };
  }
  if (filename !== undefined) block['title'] = filename;
  return block;
}

const TOOL_RESULT_ERROR_MARKER = '[tool output reported as an error]';

interface ToolResultContent {
  content: unknown;
  isError: boolean;
}

/** tool_result_content_from_responses_item：output 字段 → Anthropic tool_result content。 */
function toolResultContentFromResponsesItem(item: unknown): ToolResultContent {
  const output = field(item, 'output');
  if (typeof output === 'string') {
    return { content: output, isError: false };
  }
  const parts = asArray(output);
  if (parts !== undefined) {
    const content: unknown[] = [];
    let isError = false;
    for (const part of parts) {
      const type = asString(field(part, 'type'));
      if (type === 'input_text' || type === 'output_text') {
        const text = asString(field(part, 'text'));
        if (text !== undefined) {
          if (text === TOOL_RESULT_ERROR_MARKER) isError = true;
          else content.push({ type: 'text', text });
        }
      } else if (type === 'input_image') {
        const image = imageBlockFromInputImage(part);
        content.push(image !== undefined ? image : { type: 'text', text: canonicalJsonString(part) });
      } else if (type === 'input_file') {
        const document = documentBlockFromInputFile(part);
        content.push(document !== undefined ? document : { type: 'text', text: canonicalJsonString(part) });
      } else {
        content.push({ type: 'text', text: canonicalJsonString(part) });
      }
    }
    return { content, isError };
  }
  if (output !== undefined && output !== null) {
    return { content: canonicalJsonString(output), isError: false };
  }
  return { content: canonicalJsonString(item), isError: false };
}

/** convert_input_to_messages：Responses input[] 重嵌为 Anthropic messages。 */
function convertInputToMessages(items: unknown[], toolContext: CodexToolContext): unknown[] {
  const messages: unknown[] = [];

  for (const item of items) {
    const itemType = asString(field(item, 'type'));
    if (
      (itemType === 'function_call' || itemType === 'custom_tool_call' || itemType === 'tool_search_call') &&
      asString(field(item, 'status')) === 'incomplete'
    ) {
      // 截断残留的不完整历史 tool call 丢弃（Anthropic 会 400）。
      continue;
    }

    switch (itemType) {
      case 'function_call': {
        const callId = nonEmptyString(field(item, 'call_id')) ?? nonEmptyString(field(item, 'id')) ?? '';
        const name = asString(field(item, 'name')) ?? '';
        const upstreamName = toolContext.chatNameForResponseFunction(name, field(item, 'namespace'));
        const argsStr = asString(field(item, 'arguments')) ?? '';
        let input: unknown = {};
        if (argsStr.trim().length > 0) {
          try {
            input = JSON.parse(argsStr);
          } catch {
            throw new TransformError(`Invalid function_call arguments for '${name}'`);
          }
        }
        if (asRecord(input) === undefined) {
          throw new TransformError(`Function call arguments for '${name}' must be a JSON object`);
        }
        input = sanitizeAnthropicToolUseInput(name, input);
        pushBlock(messages, 'assistant', { type: 'tool_use', id: callId, name: upstreamName, input });
        break;
      }
      case 'custom_tool_call': {
        const callId = nonEmptyString(field(item, 'call_id')) ?? nonEmptyString(field(item, 'id')) ?? '';
        const name = asString(field(item, 'name')) ?? '';
        const upstreamName = toolContext.chatNameForResponseFunction(name, undefined);
        const input = field(item, 'input') ?? '';
        pushBlock(messages, 'assistant', {
          type: 'tool_use',
          id: callId,
          name: upstreamName,
          input: { input },
        });
        break;
      }
      case 'tool_search_call': {
        const callId = nonEmptyString(field(item, 'call_id')) ?? nonEmptyString(field(item, 'id')) ?? '';
        const rawInput = asRecord(field(item, 'arguments'));
        pushBlock(messages, 'assistant', {
          type: 'tool_use',
          id: callId,
          name: TOOL_SEARCH_PROXY_NAME,
          input: rawInput ?? {},
        });
        break;
      }
      case 'function_call_output':
      case 'custom_tool_call_output':
      case 'tool_search_output': {
        const callId = asString(field(item, 'call_id')) ?? '';
        const output = toolResultContentFromResponsesItem(item);
        const block: Record<string, unknown> = {
          type: 'tool_result',
          tool_use_id: callId,
          content: output.content,
        };
        if (output.isError) block['is_error'] = true;
        pushToolResultBlock(messages, block);
        break;
      }
      case 'input_text': {
        const text = asString(field(item, 'text'));
        if (text !== undefined && isMeaningfulText(text)) {
          pushBlock(messages, 'user', { type: 'text', text });
        }
        break;
      }
      case 'input_image': {
        const block = imageBlockFromInputImage(item);
        if (block !== undefined) pushBlock(messages, 'user', block);
        break;
      }
      case 'reasoning': {
        // Anthropic 来源的签名 thinking 原样恢复（Codex 回放的 encrypted_content）。
        const encryptedContent = asString(field(item, 'encrypted_content'));
        if (encryptedContent !== undefined) {
          const block = decodeAnthropicThinkingBlock(encryptedContent);
          if (block !== undefined) pushAssistantThinkingBlock(messages, block);
        }
        break;
      }
      case 'compaction_trigger': {
        pushBlock(messages, 'user', { type: 'text', text: COMPACT_PROMPT });
        break;
      }
      case 'compaction':
      case 'compaction_summary':
      case 'context_compaction': {
        const text = compactionItemReplayText(item);
        if (text !== undefined) pushBlock(messages, 'user', { type: 'text', text });
        break;
      }
      default: {
        // message 或带 role 的条目；system/developer 已折叠进 system。
        const role = asString(field(item, 'role')) ?? 'user';
        if (role === 'system' || role === 'developer') continue;
        const anthRole = role === 'assistant' ? 'assistant' : 'user';
        const content = field(item, 'content');
        if (typeof content === 'string') {
          if (isMeaningfulText(content)) {
            const split = anthRole === 'assistant' ? splitLeadingThinkBlock(content) : undefined;
            pushBlock(messages, anthRole, { type: 'text', text: split !== undefined ? split[1] : content });
          }
          break;
        }
        const parts = asArray(content);
        if (parts === undefined) break;
        for (const part of parts) {
          const partType = asString(field(part, 'type')) ?? '';
          if (partType === 'input_text' || partType === 'output_text') {
            const text = asString(field(part, 'text'));
            if (text !== undefined && isMeaningfulText(text)) {
              pushBlock(messages, anthRole, { type: 'text', text });
            }
          } else if (partType === 'refusal') {
            const text = asString(field(part, 'refusal'));
            if (text !== undefined && isMeaningfulText(text)) {
              pushBlock(messages, anthRole, { type: 'text', text });
            }
          } else if (partType === 'input_image') {
            const block = imageBlockFromInputImage(part);
            if (block !== undefined) pushBlock(messages, anthRole, block);
          } else if (partType === 'input_file') {
            const block = documentBlockFromInputFile(part);
            if (block !== undefined) pushBlock(messages, anthRole, block);
          }
        }
      }
    }
  }

  return messages;
}

/** ensure_leading_user_message：非 user 开头时插入续话占位（Anthropic 400 防护）。 */
function ensureLeadingUserMessage(messages: unknown[]): void {
  const first = asRecord(messages[0]);
  const leadsWithUser = first !== undefined && asString(first['role']) === 'user';
  if (messages.length > 0 && !leadsWithUser) {
    messages.unshift({ role: 'user', content: [{ type: 'text', text: '(continuing the conversation)' }] });
  }
}

function messageBlockIds(message: unknown, blockType: string, idField: string): string[] {
  const content = asArray(field(message, 'content'));
  if (content === undefined) return [];
  const ids: string[] = [];
  for (const block of content) {
    if (asString(field(block, 'type')) === blockType) {
      ids.push(asString(field(block, idField)) ?? '');
    }
  }
  return ids;
}

function dropToolResultBlocks(message: unknown): void {
  const record = asRecord(message);
  const content = record === undefined ? undefined : asArray(record['content']);
  if (record === undefined || content === undefined) return;
  record['content'] = content.filter(block => asString(field(block, 'type')) !== 'tool_result');
}

function messageHasContent(message: unknown): boolean {
  const content = asArray(field(message, 'content'));
  return content === undefined || content.length > 0;
}

/** drop_incomplete_tool_turns：不成对的 assistant tool_use → user tool_result 整轮丢弃。 */
function dropIncompleteToolTurns(messages: unknown[]): void {
  const original = messages.splice(0, messages.length);
  const sanitized: unknown[] = [];
  let index = 0;

  while (index < original.length) {
    const message = original[index];
    const isAssistant = asString(field(message, 'role')) === 'assistant';
    const toolUseIds = isAssistant ? messageBlockIds(message, 'tool_use', 'id') : [];

    if (toolUseIds.length > 0) {
      const pairedUser = asRecord(original[index + 1]);
      const validPair =
        pairedUser !== undefined && asString(pairedUser['role']) === 'user' ? pairedUser : undefined;
      const toolResultIds = validPair !== undefined ? messageBlockIds(validPair, 'tool_result', 'tool_use_id') : [];
      const uniqueToolUses = new Set(toolUseIds);
      const uniqueToolResults = new Set(toolResultIds);
      const complete =
        toolUseIds.every(id => id.length > 0) &&
        toolResultIds.every(id => id.length > 0) &&
        uniqueToolUses.size === toolUseIds.length &&
        uniqueToolResults.size === toolResultIds.length &&
        uniqueToolUses.size === uniqueToolResults.size &&
        [...uniqueToolUses].every(id => uniqueToolResults.has(id));

      if (complete && validPair !== undefined) {
        sanitized.push(message);
        sanitized.push(validPair);
      } else if (validPair !== undefined) {
        const user = validPair;
        dropToolResultBlocks(user);
        if (messageHasContent(user)) sanitized.push(user);
      }

      index += validPair !== undefined ? 2 : 1;
      continue;
    }

    const record = asRecord(message);
    if (record !== undefined && asString(record['role']) === 'user') {
      dropToolResultBlocks(message);
    }
    if (messageHasContent(message)) sanitized.push(message);
    index += 1;
  }

  messages.push(...sanitized);
}

/** trailing_turn_supports_thinking：tool-result 续轮须带配对签名 thinking 才能开 thinking。 */
function trailingTurnSupportsThinking(messages: unknown[]): boolean {
  const last = asRecord(messages[messages.length - 1]);
  if (last === undefined || asString(last['role']) !== 'user') return false;
  const blocks = asArray(last['content']);
  const toolResultIds: string[] = [];
  if (blocks !== undefined) {
    for (const block of blocks) {
      if (asString(field(block, 'type')) !== 'tool_result') continue;
      const id = nonEmptyString(field(block, 'tool_use_id'));
      if (id === undefined) return false;
      toolResultIds.push(id);
    }
  }
  if (toolResultIds.length === 0) return true;

  // tool-result 轮回答的是紧邻其前的 assistant tool-use 轮（更远处的签名不采信）。
  const pairedAssistant = asRecord(messages[messages.length - 2]);
  if (pairedAssistant === undefined || asString(pairedAssistant['role']) !== 'assistant') return false;
  const assistantBlocks = asArray(pairedAssistant['content']);
  if (assistantBlocks === undefined) return false;
  const hasSignedThinking = assistantBlocks.some(block => {
    const type = asString(field(block, 'type'));
    return type === 'thinking' || type === 'redacted_thinking';
  });
  if (!hasSignedThinking) return false;

  const pairedToolUseIds = new Set(
    assistantBlocks
      .filter(block => asString(field(block, 'type')) === 'tool_use')
      .map(block => asString(field(block, 'id')))
      .filter((id): id is string => id !== undefined),
  );
  return toolResultIds.every(id => pairedToolUseIds.has(id));
}

/** trim_trailing_assistant_text：assistant prefill 尾部空白剥离（Anthropic 400 防护）。 */
function trimTrailingAssistantText(messages: unknown[]): void {
  const last = asRecord(messages[messages.length - 1]);
  if (last === undefined || asString(last['role']) !== 'assistant') return;
  const blocks = asArray(last['content']);
  if (blocks === undefined || blocks.length === 0) return;
  const lastBlock = asRecord(blocks[blocks.length - 1]);
  if (lastBlock === undefined || asString(lastBlock['type']) !== 'text') return;
  const text = asString(lastBlock['text']);
  if (text === undefined) return;
  const trimmed = text.trimEnd();
  if (trimmed.length === 0) {
    blocks.pop();
  } else if (trimmed.length !== text.length) {
    lastBlock['text'] = trimmed;
  }
}

function dropEmptyMessages(messages: unknown[]): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = asArray(field(messages[i], 'content'));
    if (content !== undefined && content.length === 0) messages.splice(i, 1);
  }
}

// ---------------------------------------------------------------------------
// 响应：Anthropic → Responses（anthropic_response_to_responses_with_context）
// ---------------------------------------------------------------------------

export function anthropicResponseToResponses(body: unknown, toolContext: CodexToolContext): Record<string, unknown> {
  if (asString(field(body, 'type')) === 'error' || field(body, 'error') !== undefined) {
    const error = field(body, 'error') ?? body;
    const message = asString(asRecord(error)?.['message']) ?? (typeof error === 'string' ? error : 'Anthropic upstream returned an error envelope');
    const errorType = asString(asRecord(error)?.['type']) ?? 'error';
    throw new TransformError(`Anthropic upstream ${errorType}: ${message}`);
  }

  const id = asString(field(body, 'id')) ?? '';
  const responseId = id.length === 0 ? 'resp_ccswitch' : id.startsWith('resp_') ? id : `resp_${id}`;
  const model = asString(field(body, 'model')) ?? '';

  const output: unknown[] = [];
  const textParts: unknown[] = [];

  const flushText = (): void => {
    if (textParts.length === 0) return;
    const idx = output.length;
    output.push({
      id: responseMessageItemIdIndexed(responseId, idx),
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: textParts.splice(0, textParts.length),
    });
  };

  const blocks = asArray(field(body, 'content'));
  for (const block of blocks ?? []) {
    const blockType = asString(field(block, 'type')) ?? '';
    if (blockType === 'text') {
      const text = asString(field(block, 'text'));
      if (text !== undefined) textParts.push({ type: 'output_text', text, annotations: [] });
    } else if (blockType === 'tool_use') {
      flushText();
      const callId = asString(field(block, 'id')) ?? '';
      const name = asString(field(block, 'name')) ?? '';
      const input = sanitizeAnthropicToolUseInput(name, field(block, 'input') ?? {});
      const itemId = responseToolCallItemIdFromChatName(callId, name, toolContext);
      output.push(
        responseToolCallItemFromChatName(itemId, 'completed', callId, name, canonicalJsonString(input), undefined, toolContext),
      );
    } else if (blockType === 'thinking' || blockType === 'redacted_thinking') {
      flushText();
      const idx = output.length;
      const item = responsesReasoningItemFromAnthropicBlock(`rs_${responseId}_${idx}`, block);
      if (item !== undefined) output.push(item);
    }
  }
  flushText();

  const stopReason = asString(field(body, 'stop_reason'));
  const [status, incompleteReason] = mapAnthropicStopReasonToStatus(stopReason);
  const usage = buildResponsesUsageFromAnthropic(field(body, 'usage'));

  const result: Record<string, unknown> = {
    id: responseId,
    object: 'response',
    created_at: 0,
    status,
    model,
    output,
    usage,
  };
  if (incompleteReason !== undefined) result['incomplete_details'] = { reason: incompleteReason };
  return result;
}

// ---------------------------------------------------------------------------
// 适配器入口（types.ts 的 getAdapter 分派到这里）
// ---------------------------------------------------------------------------

/** Codex Responses 入站 → anthropic 上游请求体。 */
export function convertResponsesRequestToAnthropic(body: unknown, context: ConversionContext): unknown {
  const converted = responsesRequestToAnthropic(body);
  rememberRequestToolContext(context, body);
  return converted;
}

/** anthropic 上游响应 → Codex Responses 客户端响应（流式/非流式分派 + 用量旁路）。 */
export async function convertAnthropicResponseToResponses(
  response: ConversionResponseInput,
  context: ConversionContext,
): Promise<ConversionResponse> {
  if (response.stream !== undefined) {
    const collector = new SseUsageCollector('anthropic');
    const stream = readableFromAsyncIterable(
      createResponsesSseStreamFromAnthropic(response.stream, collector, lookupRequestToolContext(context)),
    );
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
    body: anthropicResponseToResponses(body, lookupRequestToolContext(context)),
    usagePromise: Promise.resolve(parseNonStreaming('anthropic', body)),
  };
}

// anthropic SSE → message JSON 聚合（上游 stream:false 却返回 SSE 的 fallback；供引擎按请求 stream 标志选用）。
export { anthropicSseToMessageValue } from './codexAnthropicStream.js';
