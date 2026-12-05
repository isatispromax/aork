/**
 * Codex Responses 入站 → OpenAI Chat Completions 上游（请求/非流式响应转换）。
 * cc-switch src-tauri/src/proxy/providers/transform_codex_chat.rs 的移植（MVP）。
 *
 * 覆盖：Codex 工具上下文（function/namespace/custom/tool_search 四类工具的
 * 64 字符命名消歧 + sha256 后缀）、input[] 重放为 Chat messages（pending
 * tool calls / reasoning 前向附挂、孤儿工具结果降级 user、system 折叠到头、
 * 空 user 剔除、DeepSeek 相邻性修复、畸形 tool call 保留为文本）、
 * include_usage 注入；响应侧 Chat → Responses（reasoning/message/
 * function_call/custom/tool_search items、finish_reason → status、
 * usage 三源归一、错误信封规整）。
 *
 * reasoning_content 兼容位固定 preserve=false（通用 OpenAI 兼容路径，出口
 * 统一剥离）；跨请求签名缓存（codex_chat_history）超出无状态转换层边界，见 notes。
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
  canonicalizeJsonStringIfParseable,
  canonicalizeToolArguments,
  chatThinkingPartText,
  compactionIncompleteReason,
  compactionItemReplayText,
  compactionOutputItem,
  compactionPromptItem,
  copyToolCallExtraContent,
  extractReasoningFieldText,
  field,
  isCompactionRequest,
  isOpenAiOSeries,
  messageClose,
  messageItemAdded,
  messageContentPartAdded,
  nonEmptyString,
  outputItemAdded,
  outputItemDone,
  outputTextDelta,
  pointer,
  readableFromAsyncIterable,
  reasoningClose,
  reasoningItemAdded,
  reasoningSummaryPartAdded,
  reasoningSummaryTextDelta,
  responseCompleted,
  responseCreated,
  responseFailed,
  responseInProgress,
  shortSha256Hex,
  splitLeadingThinkBlock,
  supportsReasoningEffort,
  unwrapChatCompletionEnvelope,
  userMessageItem,
} from './types.js';
import { injectOpenAiStreamIncludeUsage } from './openaiChat.js';
import { createResponsesSseStreamFromChat } from './codexChatStream.js';
import { SseUsageCollector, parseNonStreaming } from '../usage/collect.js';

const EXTRA_CHAT_PASSTHROUGH_FIELDS = [
  'frequency_penalty',
  'logit_bias',
  'logprobs',
  'metadata',
  'n',
  'parallel_tool_calls',
  'presence_penalty',
  'response_format',
  'seed',
  'service_tier',
  'stop',
  'stream_options',
  'top_logprobs',
  'user',
] as const;

export const TOOL_SEARCH_PROXY_NAME = 'tool_search';
const CUSTOM_TOOL_INPUT_FIELD = 'input';
const ORPHAN_TOOL_OUTPUT_MARKER = '[tool_result without a matching tool_call]';
export const CHAT_TOOL_NAME_MAX_LEN = 64;
const CUSTOM_TOOL_INPUT_DESCRIPTION =
  'Raw string input for the original custom tool. Preserve formatting exactly and follow the original tool definition embedded in the description.';
const CUSTOM_TOOL_PRESERVED_METADATA_HEADING = 'Original tool definition:';

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// CodexToolContext（transform_codex_chat.rs:64-434）
// ---------------------------------------------------------------------------

export type CodexToolKind = 'function' | 'namespace' | 'custom' | 'tool_search';

export interface CodexToolSpec {
  kind: CodexToolKind;
  name: string;
  namespace?: string | undefined;
}

type PendingToolPayload =
  | { kind: 'function'; tool: unknown }
  | { kind: 'custom'; tool: unknown }
  | { kind: 'toolSearch' };

interface PendingCodexTool {
  namespace?: string | undefined;
  name: string;
  specKind: CodexToolKind;
  preferredChatName: string;
  payload: PendingToolPayload;
}

function normalizeToolNamespace(namespace: unknown): string | undefined {
  const text = asString(namespace)?.trim();
  return text !== undefined && text.length > 0 ? text : undefined;
}

function canonicalToolIdentityBytes(namespace: string | undefined, name: string): string {
  return namespace !== undefined ? `${namespace.length}:${namespace}:${name}` : `none::${name}`;
}

function isValidChatToolChar(ch: string): boolean {
  return /[a-zA-Z0-9_-]/.test(ch);
}

function sanitizeChatToolPrefix(raw: string, maxLen: number): string {
  let out = '';
  for (const ch of raw) {
    if (out.length >= maxLen) break;
    out += isValidChatToolChar(ch) ? ch : '_';
  }
  if (out.length === 0 && maxLen > 0) out = 't';
  return out;
}

function disambiguatedChatToolName(namespace: string | undefined, name: string, attempt: number): string {
  const rawCandidate = namespace !== undefined ? `${namespace}__${name}` : name;
  const hash = shortSha256Hex(canonicalToolIdentityBytes(namespace, name));
  const suffix = attempt === 0 ? `__${hash}` : `__${hash}_${attempt}`;
  const prefixLen = Math.max(0, CHAT_TOOL_NAME_MAX_LEN - suffix.length);
  const prefix = sanitizeChatToolPrefix(rawCandidate, prefixLen);
  return `${prefix}${suffix}`;
}

/** flatten_namespace_tool_name：namespace__name 超 64 字符时截前缀+哈希后缀。 */
export function flattenNamespaceToolName(namespace: string, name: string): string {
  const fullName = `${namespace}__${name}`;
  if (fullName.length <= CHAT_TOOL_NAME_MAX_LEN) return fullName;
  const hash = shortSha256Hex(fullName);
  const suffix = `__${hash}`;
  const prefixLen = Math.max(0, CHAT_TOOL_NAME_MAX_LEN - suffix.length);
  let prefix = '';
  for (const ch of fullName) {
    if (prefix.length + ch.length > prefixLen) break;
    prefix += ch;
  }
  return `${prefix}${suffix}`;
}

function responsesToolName(tool: unknown): string | undefined {
  const name = nonEmptyString(pointer(tool, '/function/name')) ?? nonEmptyString(field(tool, 'name'));
  if (name === undefined || name.trim().length === 0) return undefined;
  return name.trim();
}

function responsesCustomToolDescription(tool: unknown): string {
  return `${CUSTOM_TOOL_PRESERVED_METADATA_HEADING}\n\`\`\`json\n${canonicalJsonString(tool)}\n\`\`\``;
}

function normalizeFunctionParameters(params: unknown): Record<string, unknown> {
  const record = asRecord(params);
  const normalized: Record<string, unknown> = record !== undefined ? { ...record } : { type: 'object', properties: {} };
  sanitizeParameterSchema(normalized, true);
  return normalized;
}

/** sanitize_parameter_schema：根补 object、required 修复、剔除 Responses 私有 `encrypted` 标记。 */
function sanitizeParameterSchema(schema: Record<string, unknown>, isRoot: boolean): void {
  delete schema['encrypted'];
  if (isRoot && schema['type'] !== 'object') schema['type'] = 'object';

  const required = schema['required'];
  const invalidRequired = required !== undefined && !Array.isArray(required);
  const strictObjectWithoutRequired = required === undefined && schema['additionalProperties'] === false;
  if (invalidRequired || strictObjectWithoutRequired) schema['required'] = [];

  for (const key of ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependencies']) {
    const children = asRecord(schema[key]);
    if (children !== undefined) {
      for (const childKey of Object.keys(children)) sanitizeParameterValue(children[childKey], false);
    }
  }
  for (const key of [
    'items',
    'additionalItems',
    'contains',
    'propertyNames',
    'additionalProperties',
    'unevaluatedItems',
    'unevaluatedProperties',
    'contentSchema',
    'not',
    'if',
    'then',
    'else',
  ]) {
    if (key in schema) sanitizeParameterValue(schema[key], false);
  }
  for (const key of ['prefixItems', 'allOf', 'anyOf', 'oneOf']) {
    const children = asArray(schema[key]);
    if (children !== undefined) {
      for (const child of children) sanitizeParameterValue(child, false);
    }
  }
}

function sanitizeParameterValue(value: unknown, isRoot: boolean): void {
  const record = asRecord(value);
  if (record !== undefined) {
    sanitizeParameterSchema(record, isRoot);
    return;
  }
  const children = asArray(value);
  if (children !== undefined) {
    for (const child of children) sanitizeParameterValue(child, false);
  }
}

/** responses_function_tool_to_chat_tool（description 缺省省略而非 null）。 */
function responsesFunctionToolToChatTool(tool: unknown, chatName: string): Record<string, unknown> | undefined {
  if (asString(field(tool, 'type')) !== 'function') return undefined;

  const functionObj = asRecord(field(tool, 'function'));
  if (functionObj !== undefined) {
    const chatFunction: Record<string, unknown> = { ...functionObj };
    chatFunction['parameters'] = normalizeFunctionParameters(functionObj['parameters']);
    chatFunction['name'] = chatName;
    const strict = field(tool, 'strict');
    if (strict !== undefined && !('strict' in chatFunction)) chatFunction['strict'] = strict;
    return { type: 'function', function: chatFunction };
  }

  const func: Record<string, unknown> = { name: chatName };
  const description = field(tool, 'description');
  if (description !== undefined && description !== null) func['description'] = description;
  func['parameters'] = normalizeFunctionParameters(field(tool, 'parameters'));
  const strict = field(tool, 'strict');
  if (strict !== undefined) func['strict'] = strict;
  return { type: 'function', function: func };
}

/** build_custom_chat_tool：custom 工具降级为带原始定义描述的 function 工具。 */
function buildCustomChatTool(tool: unknown, chatName: string): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: chatName,
      description: responsesCustomToolDescription(tool),
      parameters: {
        type: 'object',
        properties: {
          [CUSTOM_TOOL_INPUT_FIELD]: { type: 'string', description: CUSTOM_TOOL_INPUT_DESCRIPTION },
        },
        required: [CUSTOM_TOOL_INPUT_FIELD],
      },
    },
  };
}

function buildToolSearchChatTool(chatName: string): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: chatName,
      description: 'Search and load Codex tools, plugins, connectors, and MCP namespaces for the current task.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query for tools or connectors to load.' },
          limit: { type: 'integer', description: 'Maximum number of tool groups to return.' },
        },
        required: ['query'],
      },
    },
  };
}

/** collect_response_tool：枚举 tools 声明的四类工具（identity 去重）。 */
function collectResponseTool(tool: unknown, seenIdentities: Set<string>, out: PendingCodexTool[]): void {
  if (typeof tool === 'string') {
    collectResponseTool({ type: 'custom', name: tool }, seenIdentities, out);
    return;
  }
  const record = asRecord(tool);
  if (record === undefined) return;
  const type = asString(record['type']);
  if (type === 'function' || type === 'custom') {
    const name = responsesToolName(tool);
    if (name === undefined) return;
    const identity = `none::${name}`;
    if (seenIdentities.has(identity)) return;
    seenIdentities.add(identity);
    out.push({
      namespace: undefined,
      preferredChatName: name,
      name,
      specKind: type === 'function' ? 'function' : 'custom',
      payload: type === 'function' ? { kind: 'function', tool } : { kind: 'custom', tool },
    });
    return;
  }
  if (type === 'tool_search') {
    const name = TOOL_SEARCH_PROXY_NAME;
    const identity = `none::${name}`;
    if (seenIdentities.has(identity)) return;
    seenIdentities.add(identity);
    out.push({ namespace: undefined, preferredChatName: name, name, specKind: 'tool_search', payload: { kind: 'toolSearch' } });
    return;
  }
  if (type === 'namespace') {
    const namespace = normalizeToolNamespace(record['name']);
    if (namespace === undefined) return;
    const children = asArray(record['tools'] ?? record['children']);
    if (children === undefined) return;
    for (const child of children) {
      if (asString(field(child, 'type')) !== 'function') continue;
      const name = responsesToolName(child);
      if (name === undefined) continue;
      const identity = `${namespace}::${name}`;
      if (seenIdentities.has(identity)) continue;
      seenIdentities.add(identity);
      out.push({
        namespace,
        name,
        specKind: 'namespace',
        preferredChatName: flattenNamespaceToolName(namespace, name),
        payload: { kind: 'function', tool: child },
      });
    }
  }
}

/** collect_input_declared_tools：从 input[] 里收集 tool_search_output/additional_tools 携带的工具。 */
function collectInputDeclaredTools(value: unknown, seenIdentities: Set<string>, out: PendingCodexTool[]): void {
  const items = asArray(value);
  if (items !== undefined) {
    for (const item of items) collectInputDeclaredTools(item, seenIdentities, out);
    return;
  }
  const record = asRecord(value);
  if (record === undefined) return;
  const type = asString(record['type']);
  if (type === 'tool_search_output' || type === 'additional_tools') {
    const tools = asArray(record['tools']);
    if (tools !== undefined) {
      for (const tool of tools) collectResponseTool(tool, seenIdentities, out);
    }
  }
  for (const child of Object.values(record)) collectInputDeclaredTools(child, seenIdentities, out);
}

export class CodexToolContext {
  private readonly chatTools: unknown[] = [];
  private readonly seenChatNames = new Set<string>();
  private readonly chatNameToSpec = new Map<string, CodexToolSpec>();
  private readonly identityToChatName = new Map<string, string>();
  private compactionRequest = false;

  getChatTools(): readonly unknown[] {
    return this.chatTools;
  }

  isCompactionRequest(): boolean {
    return this.compactionRequest;
  }

  /** compaction_request 判定（buildCodexToolContextFromRequest 收尾时设置）。 */
  setCompactionRequestForBridge(value: boolean): void {
    this.compactionRequest = value;
  }

  lookupChatName(chatName: string): CodexToolSpec | undefined {
    return this.chatNameToSpec.get(chatName);
  }

  isCustomToolChatName(chatName: string): boolean {
    return this.lookupChatName(chatName)?.kind === 'custom';
  }

  /** chat_name_for_response_function：身份表命中优先，其次按 namespace 展平/消歧。 */
  chatNameForResponseFunction(name: string, namespace: unknown): string {
    const normalizedNs = normalizeToolNamespace(namespace);
    const trimmedName = name.trim();
    if (trimmedName.length > 0) {
      const known = this.identityToChatName.get(`${normalizedNs ?? 'none'}::${trimmedName}`);
      if (known !== undefined) return known;
    }
    if (normalizedNs !== undefined) return flattenNamespaceToolName(normalizedNs, trimmedName);
    if (trimmedName.length > CHAT_TOOL_NAME_MAX_LEN) return disambiguatedChatToolName(undefined, trimmedName, 0);
    return name;
  }

  /** register_pending_tools：两轮命名（优先名保留 + 冲突确定性消歧）。 */
  registerPendingTools(pending: PendingCodexTool[]): void {
    const preferredCounts = new Map<string, number>();
    for (const item of pending) preferredCounts.set(item.preferredChatName, (preferredCounts.get(item.preferredChatName) ?? 0) + 1);

    const assignedNames: Array<string | undefined> = new Array(pending.length).fill(undefined);

    for (let idx = 0; idx < pending.length; idx++) {
      const item = pending[idx];
      if (item === undefined) continue;
      const count = preferredCounts.get(item.preferredChatName) ?? 0;
      const keepsPreferred =
        item.preferredChatName.trim().length > 0 &&
        item.preferredChatName.length <= CHAT_TOOL_NAME_MAX_LEN &&
        (count === 1 || item.namespace === undefined) &&
        !this.seenChatNames.has(item.preferredChatName);
      if (keepsPreferred) {
        this.seenChatNames.add(item.preferredChatName);
        assignedNames[idx] = item.preferredChatName;
      }
    }

    for (let idx = 0; idx < pending.length; idx++) {
      const item = pending[idx];
      if (item === undefined || assignedNames[idx] !== undefined) continue;
      let attempt = 0;
      for (;;) {
        const candidate = disambiguatedChatToolName(item.namespace, item.name, attempt);
        if (!this.seenChatNames.has(candidate)) {
          this.seenChatNames.add(candidate);
          assignedNames[idx] = candidate;
          break;
        }
        attempt += 1;
      }
    }

    for (let idx = 0; idx < pending.length; idx++) {
      const chatName = assignedNames[idx];
      const item = pending[idx];
      if (chatName === undefined || item === undefined) continue;
      let chatTool: Record<string, unknown> | undefined;
      switch (item.payload.kind) {
        case 'function':
          chatTool = responsesFunctionToolToChatTool(item.payload.tool, chatName);
          break;
        case 'custom':
          chatTool = buildCustomChatTool(item.payload.tool, chatName);
          break;
        case 'toolSearch':
          chatTool = buildToolSearchChatTool(chatName);
          break;
      }
      if (chatTool === undefined) continue;
      this.identityToChatName.set(`${item.namespace ?? 'none'}::${item.name}`, chatName);
      this.chatNameToSpec.set(chatName, { kind: item.specKind, name: item.name, namespace: item.namespace });
      this.chatTools.push(chatTool);
    }
  }
}

/** build_codex_tool_context_from_request。 */
export function buildCodexToolContextFromRequest(body: unknown): CodexToolContext {
  const context = new CodexToolContext();
  const seenIdentities = new Set<string>();
  const pending: PendingCodexTool[] = [];

  const tools = asArray(field(body, 'tools'));
  if (tools !== undefined) {
    for (const tool of tools) collectResponseTool(tool, seenIdentities, pending);
  }
  const input = field(body, 'input');
  if (input !== undefined) collectInputDeclaredTools(input, seenIdentities, pending);

  context.registerPendingTools(pending);
  context.setCompactionRequestForBridge(isCompactionRequest(body));
  return context;
}

// ---------------------------------------------------------------------------
// 请求：Responses → Chat（responses_to_chat_completions_with_reasoning）
// ---------------------------------------------------------------------------

export function responsesToChatCompletions(body: unknown): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const toolContext = buildCodexToolContextFromRequest(body);
  const model = asString(field(body, 'model')) ?? '';

  const modelValue = field(body, 'model');
  if (modelValue !== undefined) result['model'] = modelValue;

  const messages: unknown[] = [];
  const instructions = field(body, 'instructions');
  if (instructions !== undefined) {
    const text = instructionText(instructions);
    if (text.length > 0) messages.push({ role: 'system', content: text });
  }

  const input = field(body, 'input');
  if (input !== undefined) appendResponsesInputAsChatMessages(input, messages, toolContext);

  preserveInvalidToolCallsAsText(messages);

  // DeepSeek 严格校验 tool-result 相邻性；仅对显式 DeepSeek 模型 ID 修复回放。
  if (isDeepSeekChatModel(model)) coalesceReplayedToolTurnMessages(messages);

  backfillToolCallReasoningPlaceholders(messages);
  // preserve_reasoning_content=false（MVP 固定通用路径）：出口统一剥离。
  stripAssistantReasoningContent(messages);

  const collapsedMessages = collapseSystemMessagesToHead(messages);
  dropEmptyUserMessages(collapsedMessages);
  result['messages'] = collapsedMessages;

  const maxOutputTokens = field(body, 'max_output_tokens');
  if (maxOutputTokens !== undefined) {
    if (isOpenAiOSeries(model)) result['max_completion_tokens'] = maxOutputTokens;
    else result['max_tokens'] = maxOutputTokens;
  }
  if (field(body, 'max_tokens') !== undefined) result['max_tokens'] = field(body, 'max_tokens');
  if (field(body, 'max_completion_tokens') !== undefined) result['max_completion_tokens'] = field(body, 'max_completion_tokens');

  for (const key of ['temperature', 'top_p', 'stream']) {
    const value = field(body, key);
    if (value !== undefined) result[key] = value;
  }

  applyReasoningOptions(result, body, model);

  const compaction = toolContext.isCompactionRequest();
  const chatTools = toolContext.getChatTools();
  if (chatTools.length > 0 && !compaction) result['tools'] = [...chatTools];

  const toolChoice = field(body, 'tool_choice');
  if (toolChoice !== undefined) result['tool_choice'] = responsesToolChoiceToChat(toolChoice, toolContext);

  for (const key of EXTRA_CHAT_PASSTHROUGH_FIELDS) {
    if (compaction && key === 'response_format') continue;
    const value = field(body, key);
    if (value !== undefined) result[key] = value;
  }
  dropResponsesOnlyStreamOptions(result);

  // 严格上游拒绝无 tools 的 tool_choice / parallel_tool_calls。
  const hasTools = (asArray(result['tools'])?.length ?? 0) > 0;
  if (!hasTools) {
    delete result['tool_choice'];
    delete result['parallel_tool_calls'];
  }

  injectOpenAiStreamIncludeUsage(result);
  return result;
}

function dropResponsesOnlyStreamOptions(result: Record<string, unknown>): void {
  const streamOptions = asRecord(result['stream_options']);
  if (streamOptions === undefined) return;
  if ('reasoning_summary_delivery' in streamOptions) {
    delete streamOptions['reasoning_summary_delivery'];
    if (Object.keys(streamOptions).length === 0) delete result['stream_options'];
  }
}

/**
 * apply_reasoning_options：provider 声明的 reasoning 档位（CodexChatReasoningConfig）
 * 依赖 provider meta，aork 的 ConversionContext 未携带；走 cc-switch 的 config=None
 * 默认分支——白名单模型透传 reasoning.effort。
 */
function applyReasoningOptions(result: Record<string, unknown>, body: unknown, model: string): void {
  if (!supportsReasoningEffort(model)) return;
  const effort = pointer(body, '/reasoning/effort');
  if (effort !== undefined) result['reasoning_effort'] = effort;
}

function instructionText(value: unknown): string {
  if (typeof value === 'string') return value;
  const parts = asArray(value);
  if (parts !== undefined) {
    return parts
      .map(part => nonEmptyString(field(part, 'text')) ?? (typeof part === 'string' ? part : undefined) ?? '')
      .filter(text => text.length > 0)
      .join('\n\n');
  }
  return '';
}

// ---------------------------------------------------------------------------
// input[] → Chat messages 状态机（append_responses_input_as_chat_messages）
// ---------------------------------------------------------------------------

const NON_MESSAGE_ITEM_TYPES = new Set([
  'function_call',
  'custom_tool_call',
  'tool_search_call',
  'function_call_output',
  'custom_tool_call_output',
  'tool_search_output',
  'reasoning',
  'compaction_trigger',
  'compaction',
  'compaction_summary',
  'context_compaction',
  'additional_tools',
]);

function isToolResultItem(item: unknown): boolean {
  const type = asString(field(item, 'type'));
  return type === 'function_call_output' || type === 'custom_tool_call_output' || type === 'tool_search_output';
}

function isHoistableSystemMessage(msg: unknown): boolean {
  return asString(field(msg, 'role')) === 'system' && typeof field(msg, 'content') === 'string';
}

function responsesRoleToChatRole(role: string): 'system' | 'assistant' | 'tool' | 'user' {
  switch (role) {
    case 'system':
    case 'developer':
      return 'system';
    case 'assistant':
      return 'assistant';
    case 'tool':
      return 'tool';
    default:
      return 'user';
  }
}

/** hoisted_system_message：折叠到 messages[0] 的 system 消息（工具类条目除外）。 */
function hoistedSystemMessage(item: unknown): Record<string, unknown> | undefined {
  const itemType = asString(field(item, 'type'));
  if (itemType !== undefined && NON_MESSAGE_ITEM_TYPES.has(itemType)) return undefined;
  const role = asString(field(item, 'role'));
  if (role === undefined || responsesRoleToChatRole(role) !== 'system') return undefined;
  const contentSource =
    itemType === 'input_text' || itemType === 'input_image' || itemType === 'input_file' || itemType === 'input_audio'
      ? [item]
      : field(item, 'content');
  if (contentSource === undefined) return undefined;
  const content = responsesContentToChatContent('system', contentSource);
  return typeof content === 'string' ? { role: 'system', content } : undefined;
}

/** 输入转换状态（Rust 版函数参数组的结构化等价物）。 */
class InputConversionState {
  readonly messages: unknown[];
  readonly pendingToolCalls: unknown[] = [];
  readonly pendingMedia: Array<{ id: string; parts: unknown[] }> = [];
  pendingReasoning: string | undefined;
  lastAssistantIndex: number | undefined;
  readonly knownToolCallIds = new Set<string>();
  readonly pendingOrphanResults: unknown[] = [];
  readonly toolContext: CodexToolContext;

  constructor(messages: unknown[], toolContext: CodexToolContext) {
    this.messages = messages;
    this.toolContext = toolContext;
  }

  appendReasoning(reason: string | undefined): void {
    this.pendingReasoning = appendPendingReasoningText(this.pendingReasoning, reason);
  }

  appendReasoningUnique(reason: string | undefined): void {
    this.pendingReasoning = appendUniquePendingReasoningText(this.pendingReasoning, reason);
  }

  takeReasoning(): string | undefined {
    const value = this.pendingReasoning;
    this.pendingReasoning = undefined;
    return value;
  }

  /** update_last_assistant_index：在 push 之后调用（index = 本条位置）。 */
  updateLastAssistantIndex(role: string | undefined): void {
    if (role === 'assistant') this.lastAssistantIndex = this.messages.length - 1;
    else if (role === 'tool') {
      // tool 结果不改变 assistant 归属。
    } else this.lastAssistantIndex = undefined;
  }

  /** attach_pending_reasoning_to_assistant：前向附挂（消费 pending）。 */
  attachReasoningToAssistant(message: Record<string, unknown>): void {
    const reasoning = this.takeReasoning();
    if (reasoning === undefined || reasoning.trim().length === 0) return;
    const existing = asString(message['reasoning_content']);
    message['reasoning_content'] =
      existing !== undefined && existing.length > 0 ? `${existing}\n\n${reasoning.trim()}` : reasoning.trim();
  }

  /** attach_pending_reasoning_to_assistant_unique：去重合并（合并 tool calls 场景）。 */
  attachReasoningToAssistantUnique(message: Record<string, unknown>): void {
    const reasoning = this.takeReasoning();
    const trimmed = reasoning?.trim();
    if (trimmed === undefined || trimmed.length === 0) return;
    const existing = asString(message['reasoning_content']) ?? '';
    const existingSegments = existing.split('\n\n').map(s => s.trim()).filter(s => s.length > 0);
    const missing = trimmed
      .split('\n\n')
      .map(s => s.trim())
      .filter(s => s.length > 0 && !existingSegments.includes(s));
    if (missing.length === 0) return;
    const merged =
      existingSegments.length === 0 ? missing.join('\n\n') : `${existingSegments.join('\n\n')}\n\n${missing.join('\n\n')}`;
    message['reasoning_content'] = merged;
  }

  /** attach_pending_reasoning_to_previous_assistant：回溯附挂（消费 pending）。 */
  attachReasoningToPreviousAssistant(): void {
    const reasoning = this.pendingReasoning?.trim();
    if (reasoning === undefined || reasoning.length === 0) {
      this.pendingReasoning = undefined;
      return;
    }
    const index = this.lastAssistantIndex;
    const message = index === undefined ? undefined : asRecord(this.messages[index]);
    if (index === undefined || message === undefined || asString(message['role']) !== 'assistant') {
      this.pendingReasoning = undefined;
      return;
    }
    const existing = asString(message['reasoning_content']) ?? '';
    message['reasoning_content'] = existing.length > 0 ? `${existing}\n\n${reasoning}` : reasoning;
    this.pendingReasoning = undefined;
  }

  flushPendingOrphanResults(): void {
    for (const item of this.pendingOrphanResults.splice(0, this.pendingOrphanResults.length)) {
      this.appendOrphanToolOutputAsUserMessage(item);
    }
  }

  private appendOrphanToolOutputAsUserMessage(item: unknown): void {
    const callId = asString(field(item, 'call_id')) ?? '';
    const plan = planToolOutputMediaSimple(field(item, 'output'));
    const marker = callId.length === 0 ? ORPHAN_TOOL_OUTPUT_MARKER : `${ORPHAN_TOOL_OUTPUT_MARKER} (call_id: ${callId})`;
    const text = `${marker}\n${plan.toolContent}`;
    const content = plan.mediaParts.length === 0 ? text : [{ type: 'text', text }, ...plan.mediaParts];
    this.messages.push({ role: 'user', content });
  }

  flushPendingToolMedia(): void {
    if (this.pendingMedia.length === 0) return;
    const parts: unknown[] = [];
    for (const media of this.pendingMedia) {
      parts.push({ type: 'text', text: `[media output for tool call ${media.id} attached]` });
      parts.push(...media.parts);
    }
    this.messages.push({ role: 'user', content: parts });
    this.pendingMedia.length = 0;
  }

  /** flush_pending_tool_calls。 */
  flushPendingToolCalls(): void {
    if (this.pendingToolCalls.length === 0) return;

    // 直接相邻的 assistant 文本消息并入 tool_calls（防模型把纯文本回合当完整回合）。
    let index: number | undefined;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (!isHoistableSystemMessage(this.messages[i])) {
        index = i;
        break;
      }
    }
    const adjacent = index === undefined ? undefined : asRecord(this.messages[index]);
    if (adjacent !== undefined && asString(adjacent['role']) === 'assistant') {
      const existingCalls = asArray(adjacent['tool_calls']);
      if (existingCalls === undefined || existingCalls.length === 0) {
        adjacent['tool_calls'] = this.pendingToolCalls.splice(0, this.pendingToolCalls.length);
        this.attachReasoningToAssistantUnique(adjacent);
        this.lastAssistantIndex = index;
        return;
      }
    }

    this.flushPendingToolMedia();
    const message: Record<string, unknown> = {
      role: 'assistant',
      content: null,
      tool_calls: this.pendingToolCalls.splice(0, this.pendingToolCalls.length),
    };
    this.attachReasoningToAssistant(message);
    this.messages.push(message);
    this.lastAssistantIndex = this.messages.length - 1;
  }
}

function appendPendingReasoningText(existing: string | undefined, reason: string | undefined): string | undefined {
  const trimmed = reason?.trim();
  if (trimmed === undefined || trimmed.length === 0) return existing;
  if (existing !== undefined && existing.length > 0) return `${existing}\n\n${trimmed}`;
  return trimmed;
}

function appendUniquePendingReasoningText(existing: string | undefined, reason: string | undefined): string | undefined {
  const trimmed = reason?.trim();
  if (trimmed === undefined || trimmed.length === 0) return existing;
  if (existing !== undefined && existing.includes(trimmed)) return existing;
  return appendPendingReasoningText(existing, trimmed);
}

/** append_responses_input_as_chat_messages 主入口。 */
export function appendResponsesInputAsChatMessages(
  input: unknown,
  messages: unknown[],
  toolContext: CodexToolContext,
): void {
  const state = new InputConversionState(messages, toolContext);

  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else {
    const items = asArray(input);
    if (items !== undefined) {
      for (const item of items) {
        // 非工具结果条目即回合边界：先输出暂存的孤儿结果，保持 role=tool 连续。
        if (!isToolResultItem(item) && hoistedSystemMessage(item) === undefined) {
          state.flushPendingOrphanResults();
        }
        appendResponsesItemAsChatMessage(item, state);
      }
    } else if (asRecord(input) !== undefined) {
      appendResponsesItemAsChatMessage(input, state);
    }
  }

  // 尾部收尾：孤儿结果 → 媒体 → pending tool calls → 尾部 reasoning 回溯。
  state.flushPendingOrphanResults();
  state.flushPendingToolMedia();
  state.flushPendingToolCalls();
  state.attachReasoningToPreviousAssistant();
}

/** append_responses_item_as_chat_message：单个 Responses item → 0..n 条 Chat 消息。 */
function appendResponsesItemAsChatMessage(item: unknown, state: InputConversionState): void {
  const itemType = asString(field(item, 'type'));
  switch (itemType) {
    case 'function_call':
    case 'custom_tool_call':
    case 'tool_search_call': {
      state.appendReasoningUnique(responsesItemReasoningText(item));
      let toolCall: Record<string, unknown>;
      if (itemType === 'function_call') toolCall = responsesFunctionCallToChatToolCall(item, state.toolContext);
      else if (itemType === 'custom_tool_call') toolCall = responsesCustomToolCallToChatToolCall(item, state.toolContext);
      else toolCall = responsesToolSearchCallToChatToolCall(item);
      copyToolCallExtraContent(toolCall, item);
      const id = asString(toolCall['id']);
      if (id !== undefined && id.length > 0) state.knownToolCallIds.add(id);
      state.pendingToolCalls.push(toolCall);
      return;
    }
    case 'function_call_output': {
      const callId = asString(field(item, 'call_id')) ?? '';
      if (callId.length === 0 || !state.knownToolCallIds.has(callId)) {
        state.pendingOrphanResults.push(item);
        return;
      }
      state.flushPendingToolCalls();
      const outputValue = field(item, 'output');
      const plan = planToolOutputMediaSimple(outputValue);
      if (plan.mediaParts.length > 0) state.pendingMedia.push({ id: callId, parts: plan.mediaParts });
      const output =
        plan.mediaParts.length > 0
          ? plan.toolContent
          : typeof outputValue === 'string'
            ? canonicalizeJsonStringIfParseable(outputValue)
            : outputValue === undefined || outputValue === null
              ? ''
              : canonicalJsonString(outputValue);
      state.messages.push({ role: 'tool', tool_call_id: callId, content: output });
      return;
    }
    case 'custom_tool_call_output':
    case 'tool_search_output': {
      const callId = asString(field(item, 'call_id')) ?? '';
      if (callId.length === 0 || !state.knownToolCallIds.has(callId)) {
        state.pendingOrphanResults.push(item);
        return;
      }
      state.flushPendingToolCalls();
      // 保留旧版整 item JSON 形态（媒体精简形态）。
      state.messages.push({ role: 'tool', tool_call_id: callId, content: canonicalJsonString(item) });
      return;
    }
    case 'reasoning': {
      // reasoning 一律先进入 pending，前向附挂到其后的 message / function_call。
      state.appendReasoning(responsesReasoningItemText(item));
      return;
    }
    case 'compaction_trigger': {
      appendResponsesItemAsChatMessage(compactionPromptItem(), state);
      return;
    }
    case 'compaction':
    case 'compaction_summary':
    case 'context_compaction': {
      const text = compactionItemReplayText(item);
      if (text !== undefined) appendResponsesItemAsChatMessage(userMessageItem(text), state);
      return;
    }
    case 'additional_tools': {
      // 工具载体：nested 工具已在 buildCodexToolContextFromRequest 提升，非消息。
      return;
    }
    default: {
      // input_text / input_image / input_file / input_audio / message / 其他带 role 条目
      const systemMessage = hoistedSystemMessage(item);
      if (systemMessage !== undefined) {
        state.flushPendingToolCalls();
        state.messages.push(systemMessage);
        return;
      }
      if (field(item, 'role') !== undefined || field(item, 'content') !== undefined) {
        state.flushPendingToolCalls();
        state.flushPendingToolMedia();
        const message = responsesMessageItemToChatMessage(item, state);
        state.messages.push(message);
        state.updateLastAssistantIndex(asString(message['role']));
        return;
      }
      // 无媒体的惰性条目仅收口 pending tool-call 批次（保持旧版顺序）。
      state.flushPendingToolCalls();
    }
  }
}

function responsesFunctionCallToChatToolCall(item: unknown, toolContext: CodexToolContext): Record<string, unknown> {
  const callId = nonEmptyString(field(item, 'call_id')) ?? nonEmptyString(field(item, 'id')) ?? '';
  const name = asString(field(item, 'name')) ?? '';
  const chatName = toolContext.chatNameForResponseFunction(name, field(item, 'namespace'));
  const args = canonicalizeToolArguments(field(item, 'arguments'));
  return { id: callId, type: 'function', function: { name: chatName, arguments: args } };
}

function responsesCustomToolCallToChatToolCall(item: unknown, toolContext: CodexToolContext): Record<string, unknown> {
  const callId = nonEmptyString(field(item, 'call_id')) ?? nonEmptyString(field(item, 'id')) ?? '';
  const name = asString(field(item, 'name')) ?? '';
  const chatName = toolContext.chatNameForResponseFunction(name, undefined);
  const input = field(item, 'input') ?? '';
  return {
    id: callId,
    type: 'function',
    function: { name: chatName, arguments: canonicalJsonString({ [CUSTOM_TOOL_INPUT_FIELD]: input }) },
  };
}

function responsesToolSearchCallToChatToolCall(item: unknown): Record<string, unknown> {
  const callId = nonEmptyString(field(item, 'call_id')) ?? nonEmptyString(field(item, 'id')) ?? '';
  const rawArgs = field(item, 'arguments');
  const args = rawArgs === undefined ? '{}' : canonicalJsonString(rawArgs);
  return { id: callId, type: 'function', function: { name: TOOL_SEARCH_PROXY_NAME, arguments: args } };
}

/** responses_content_to_chat_content：纯文本坍缩为字符串，含媒体时保留分段数组。 */
export function responsesContentToChatContent(_role: string, content: unknown): unknown {
  if (content === null || typeof content === 'string') return content;
  if (content === undefined) return null;
  const parts = asArray(content);
  if (parts === undefined) return content;

  const chatParts: unknown[] = [];
  let hasNonTextPart = false;
  for (const part of parts) {
    const partType = asString(field(part, 'type')) ?? '';
    switch (partType) {
      case 'input_text':
      case 'output_text':
      case 'text': {
        const text = asString(field(part, 'text'));
        if (text !== undefined && text.length > 0) chatParts.push({ type: 'text', text });
        break;
      }
      case 'refusal': {
        const text = asString(field(part, 'refusal'));
        if (text !== undefined && text.length > 0) chatParts.push({ type: 'text', text });
        break;
      }
      case 'input_image': {
        const imageUrl = field(part, 'image_url');
        if (imageUrl !== undefined) {
          const normalized = asRecord(imageUrl) !== undefined ? imageUrl : { url: asString(imageUrl) ?? '' };
          chatParts.push({ type: 'image_url', image_url: normalized });
          hasNonTextPart = true;
        }
        break;
      }
      case 'input_file': {
        const file = field(part, 'file');
        if (file !== undefined) {
          chatParts.push({ type: 'file', file });
          hasNonTextPart = true;
        }
        break;
      }
      case 'input_audio': {
        const audio = field(part, 'input_audio');
        if (audio !== undefined) {
          chatParts.push({ type: 'input_audio', input_audio: audio });
          hasNonTextPart = true;
        }
        break;
      }
      default:
        break;
    }
  }
  if (!hasNonTextPart) {
    return chatParts
      .map(part => asString(asRecord(part)?.['text']) ?? '')
      .filter(text => text.length > 0)
      .join('\n');
  }
  return chatParts;
}

function responsesMessageItemToChatMessage(item: unknown, state: InputConversionState): Record<string, unknown> {
  const role = asString(field(item, 'role')) ?? 'user';
  const chatRole = responsesRoleToChatRole(role);
  const contentValue = field(item, 'content');
  const content = contentValue !== undefined ? responsesContentToChatContent(chatRole, contentValue) : null;

  const message: Record<string, unknown> = { role: chatRole, content };

  if (chatRole === 'assistant') {
    state.appendReasoning(responsesMessageReasoningText(item));
    state.attachReasoningToAssistant(message);
  } else {
    // 非 assistant 回合边界：pending reasoning 回溯附挂上一条 assistant（防跨回合泄漏）。
    state.attachReasoningToPreviousAssistant();
  }
  return message;
}

function responsesMessageReasoningText(item: unknown): string | undefined {
  return extractReasoningFieldText(item);
}

function responsesItemReasoningText(item: unknown): string | undefined {
  return extractReasoningFieldText(item);
}

function responsesReasoningItemText(item: unknown): string | undefined {
  const summary = asArray(field(item, 'summary'));
  if (summary !== undefined) {
    const text = summary
      .map(part => asString(field(part, 'text')) ?? '')
      .filter(text => text.length > 0)
      .join('');
    if (text.length > 0) return text;
  }
  return extractReasoningFieldText(item);
}

/** plan_chat_tool_output_media 精简形态：文本保留、图片拆出。 */
function planToolOutputMediaSimple(output: unknown): { toolContent: string; mediaParts: unknown[] } {
  const mediaParts: unknown[] = [];
  if (output === undefined || output === null) return { toolContent: '', mediaParts };
  if (typeof output === 'string') return { toolContent: canonicalizeJsonStringIfParseable(output), mediaParts };
  const blocks = asArray(output);
  if (blocks === undefined) return { toolContent: canonicalJsonString(output), mediaParts };
  const texts: string[] = [];
  for (const block of blocks) {
    if (asString(field(block, 'type')) === 'image') {
      const url = asString(field(block, 'image_url')) ?? asString(pointer(block, '/image_url/url'));
      if (url !== undefined && url.length > 0) mediaParts.push({ type: 'image_url', image_url: { url } });
      else mediaParts.push({ type: 'text', text: canonicalJsonString(block) });
      continue;
    }
    const text = asString(field(block, 'text'));
    if (text !== undefined) texts.push(text);
    else texts.push(canonicalJsonString(block));
  }
  return { toolContent: texts.join('\n'), mediaParts };
}

// ---------------------------------------------------------------------------
// 历史修复（codex_chat_tool_history.rs + DeepSeek 相邻性 + system 折叠）
// ---------------------------------------------------------------------------

/** preserve_invalid_tool_calls_as_text：畸形历史 tool call 保留为文本上下文。 */
export function preserveInvalidToolCallsAsText(messages: unknown[]): number {
  let recovered = 0;
  const output: unknown[] = [];
  const invalidOwners = new Map<string, number>();

  for (const original of messages.splice(0, messages.length)) {
    let message = original;
    if (asString(field(message, 'role')) === 'assistant') {
      const notes: string[] = [];
      const calls = asArray(field(message, 'tool_calls'));
      if (calls !== undefined) {
        const kept: unknown[] = [];
        for (const call of calls) {
          const id = asString(field(call, 'id'));
          if (id !== undefined) invalidOwners.delete(id);
          const argsValue = pointer(call, '/function/arguments');
          const argsIsObject =
            asRecord(argsValue) !== undefined ||
            (typeof argsValue === 'string' && asRecord(safeParse(argsValue)) !== undefined);
          if (asString(field(call, 'type')) === 'function' && argsIsObject) {
            kept.push(call);
            continue;
          }
          if (id !== undefined && id.length > 0) invalidOwners.set(id, output.length);
          const name = asString(pointer(call, '/function/name')) ?? '<unknown>';
          const argsText = typeof argsValue === 'string' ? argsValue : argsValue === undefined ? '<missing>' : String(argsValue);
          notes.push(
            `[Historical tool call with invalid arguments; context only, not a new tool invocation]\nname: ${name}\ncall_id: ${id ?? '<missing>'}\narguments: ${argsText}`,
          );
          recovered += 1;
        }
        const record = asRecord(message);
        if (record !== undefined) {
          if (kept.length > 0) record['tool_calls'] = kept;
          else delete record['tool_calls'];
          for (const note of notes) appendContextToMessage(record, note);
        }
      }
    } else if (asString(field(message, 'role')) === 'tool') {
      const toolCallId = asString(field(message, 'tool_call_id'));
      const owner = toolCallId !== undefined ? invalidOwners.get(toolCallId) : undefined;
      if (toolCallId !== undefined && owner !== undefined) {
        const ownerRecord = asRecord(output[owner]);
        if (ownerRecord !== undefined) {
          const result = contextText(field(message, 'content'));
          appendContextToMessage(ownerRecord, `[Historical tool result for invalid call ${toolCallId}; context only]\n${result}`);
          continue;
        }
      }
    }
    output.push(message);
  }
  messages.push(...output);
  return recovered;
}

function contextText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '<missing>';
  return String(value);
}

function appendContextToMessage(message: Record<string, unknown>, text: string): void {
  const content = message['content'];
  if (typeof content === 'string') {
    message['content'] = content.length > 0 ? `${content}\n\n${text}` : text;
    return;
  }
  const parts = asArray(content);
  if (parts !== undefined) {
    parts.push({ type: 'text', text });
    return;
  }
  message['content'] = text;
}

function isDeepSeekChatModel(model: string): boolean {
  const name = (model.split('/').pop() ?? '').toLowerCase();
  return name === 'deepseek' || name.startsWith('deepseek-');
}

/** coalesce_replayed_tool_turn_messages：DeepSeek 回放修复（结果跟随其 tool_calls 消息）。 */
function coalesceReplayedToolTurnMessages(messages: unknown[]): void {
  const normalized: unknown[] = [];
  let pendingToolCallMessage: Record<string, unknown> | undefined;

  const flushPending = (): void => {
    if (pendingToolCallMessage !== undefined) {
      normalized.push(pendingToolCallMessage);
      pendingToolCallMessage = undefined;
    }
  };

  for (const message of messages.splice(0, messages.length)) {
    const role = asString(field(message, 'role'));
    if (role === 'assistant') {
      const calls = asArray(field(message, 'tool_calls'));
      if (calls !== undefined && calls.length > 0) {
        flushPending();
        pendingToolCallMessage = asRecord(message) as Record<string, unknown>;
        continue;
      }
      const content = field(message, 'content');
      const hasText = typeof content === 'string' ? content.length > 0 : asArray(content) !== undefined;
      if (pendingToolCallMessage !== undefined && hasText) {
        // 回放的 assistant 文本并入携带 tool_calls 的消息，直到其结果到达。
        mergeChatAssistantContent(pendingToolCallMessage, content);
        continue;
      }
      flushPending();
      normalized.push(message);
      continue;
    }
    if (role === 'tool') {
      // tool 结果结束当前回放段（不跨越）。
      if (pendingToolCallMessage !== undefined) {
        normalized.push(message);
        pendingToolCallMessage = undefined;
        continue;
      }
      normalized.push(message);
      continue;
    }
    flushPending();
    normalized.push(message);
  }
  flushPending();
  messages.push(...normalized);
}

function mergeChatAssistantContent(target: Record<string, unknown>, content: unknown): void {
  const existing = target['content'];
  if (typeof existing === 'string' && existing.length === 0) {
    target['content'] = content;
    return;
  }
  if (typeof existing === 'string' && typeof content === 'string') {
    target['content'] = `${existing}\n\n${content}`;
    return;
  }
  const existingParts = asArray(existing);
  const incomingParts = asArray(content);
  if (existingParts !== undefined || incomingParts !== undefined) {
    target['content'] = [...(existingParts ?? []), ...(incomingParts ?? [])];
    return;
  }
  target['content'] = content;
}

/** collapse_system_messages_to_head：首条 system 合并；中途紧接 user 的原位改 user。 */
function collapseSystemMessagesToHead(messages: unknown[]): unknown[] {
  const followedByUser: boolean[] = new Array(messages.length).fill(false);
  let nextIsUser = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    followedByUser[i] = nextIsUser;
    if (!isHoistableSystemMessage(messages[i])) {
      nextIsUser = asString(field(messages[i], 'role')) === 'user';
    }
  }

  const systemChunks: string[] = [];
  const rest: unknown[] = [];
  let seenNonSystem = false;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (isHoistableSystemMessage(msg)) {
      const text = asString(field(msg, 'content')) ?? '';
      if (text.trim().length > 0) {
        if (seenNonSystem && followedByUser[i]) rest.push({ role: 'user', content: text });
        else systemChunks.push(text);
      }
      continue;
    }
    seenNonSystem = true;
    rest.push(msg);
  }

  const out: unknown[] = [];
  if (systemChunks.length > 0) out.push({ role: 'system', content: systemChunks.join('\n\n') });
  out.push(...rest);
  return out;
}

/** drop_empty_user_messages：空 content 的 user 消息剔除（Codex 压缩回放产物）。 */
function dropEmptyUserMessages(messages: unknown[]): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (asString(field(message, 'role')) !== 'user') continue;
    const content = field(message, 'content');
    const empty =
      (typeof content === 'string' && content.length === 0) ||
      (Array.isArray(content) && (content as unknown[]).length === 0);
    if (empty) messages.splice(i, 1);
  }
}

/** backfill_tool_call_reasoning_placeholders：缺 reasoning_content 的 assistant tool-call 消息补占位。 */
function backfillToolCallReasoningPlaceholders(messages: unknown[]): void {
  for (const message of messages) {
    const record = asRecord(message);
    if (record === undefined || asString(record['role']) !== 'assistant') continue;
    const calls = asArray(record['tool_calls']);
    if (calls === undefined || calls.length === 0) continue;
    const existing = asString(record['reasoning_content']);
    if (existing === undefined || existing.trim().length === 0) record['reasoning_content'] = 'tool call';
  }
}

/** strip_assistant_reasoning_content：出口统一剥离（严格上游 422 防护）。 */
function stripAssistantReasoningContent(messages: unknown[]): void {
  for (const message of messages) {
    const record = asRecord(message);
    if (record === undefined || asString(record['role']) !== 'assistant') continue;
    delete record['reasoning_content'];
  }
}

/** responses_tool_choice_to_chat。 */
function responsesToolChoiceToChat(toolChoice: unknown, toolContext: CodexToolContext): unknown {
  const record = asRecord(toolChoice);
  if (record === undefined) return toolChoice;
  const type = asString(record['type']);
  if (type === 'function') {
    const chatName = toolContext.chatNameForResponseFunction(asString(record['name']) ?? '', field(record, 'namespace'));
    return { type: 'function', function: { name: chatName } };
  }
  if (type === 'tool_search') {
    return { type: 'function', function: { name: TOOL_SEARCH_PROXY_NAME } };
  }
  if (type === 'custom') {
    const chatName = toolContext.chatNameForResponseFunction(asString(record['name']) ?? '', undefined);
    return { type: 'function', function: { name: chatName } };
  }
  return toolChoice;
}

// ---------------------------------------------------------------------------
// 响应：Chat → Responses（chat_completion_to_response_with_context）
// ---------------------------------------------------------------------------

export function chatCompletionToResponse(body: unknown, toolContext: CodexToolContext): Record<string, unknown> {
  const unwrapped = unwrapChatCompletionEnvelope(body);
  const choices = asArray(field(unwrapped, 'choices'));
  if (choices === undefined) throw new TransformError('No choices in chat response');
  const choice = asRecord(choices[0]);
  if (choice === undefined) throw new TransformError('Empty choices in chat response');
  const message = asRecord(field(choice, 'message'));
  if (message === undefined) throw new TransformError('No message in chat choice');

  const responseId = responseIdFromChatId(asString(field(unwrapped, 'id')));
  const model = asString(field(unwrapped, 'model')) ?? '';
  const createdAt = asNumber(field(unwrapped, 'created')) ?? 0;
  const finishReason = asString(choice['finish_reason']);

  const reasoning = chatReasoningText(message);
  const output: unknown[] = [];
  const reasoningItem = chatReasoningToResponseOutputItem(reasoning, responseId);
  if (reasoningItem !== undefined) output.push(reasoningItem);
  const messageItem = chatMessageToResponseOutputItem(message, responseId);
  if (messageItem !== undefined) output.push(messageItem);
  const toolCallItems = chatToolCallsToResponseOutputItems(message, reasoning, toolContext);

  // 丢弃过工具调用且一个不剩时如实报错（Codex agent loop 否则静默收尾，#4341）。
  if (responseStatusFromFinishReason(finishReason) === 'completed' && toolCallItems.dropped > 0 && toolCallItems.items.length === 0) {
    throw new TransformError(
      `Upstream returned ${toolCallItems.dropped} tool call(s) without a function name, leaving no usable tool call in this turn`,
    );
  }
  output.push(...toolCallItems.items);

  const response: Record<string, unknown> = {
    id: responseId,
    object: 'response',
    created_at: createdAt,
    status: responseStatusFromFinishReason(finishReason),
    model,
    output,
    usage: chatUsageToResponsesUsage(field(unwrapped, 'usage')),
  };
  if (finishReason === 'length') response['incomplete_details'] = { reason: 'max_output_tokens' };
  return response;
}

/** chat_reasoning_item_id：`rs_<回复id>_<序号>`（序号防官方回查 404，#9054）。 */
export function chatReasoningItemId(responseId: string, outputIndex: number): string {
  return `rs_${responseId}_${outputIndex}`;
}

function chatReasoningToResponseOutputItem(reasoning: string | undefined, responseId: string): unknown {
  if (reasoning === undefined || reasoning.length === 0) return undefined;
  return { id: chatReasoningItemId(responseId, 0), type: 'reasoning', summary: [{ type: 'summary_text', text: reasoning }] };
}

/** chat_reasoning_text：reasoning 字段 > thinking 分段 > 内联 <think>。 */
export function chatReasoningText(message: unknown): string | undefined {
  const fromField = extractReasoningFieldText(message);
  if (fromField !== undefined) return fromField;

  const parts = asArray(field(message, 'content'));
  if (parts !== undefined) {
    let reasoning = '';
    for (const part of parts) {
      if (asString(field(part, 'type')) !== 'thinking') continue;
      const text = chatThinkingPartText(part);
      if (text !== undefined) reasoning += text;
    }
    if (reasoning.length > 0) return reasoning;
  }

  const content = asString(field(message, 'content'));
  if (content !== undefined) {
    const split = splitLeadingThinkBlock(content);
    if (split !== undefined && split[0].length > 0) return split[0];
  }
  return undefined;
}

function chatMessageToResponseOutputItem(message: unknown, responseId: string): unknown {
  const content: unknown[] = [];

  const msgContent = field(message, 'content');
  if (typeof msgContent === 'string') {
    const split = splitLeadingThinkBlock(msgContent);
    const text = split !== undefined ? split[1] : msgContent;
    if (text.length > 0) content.push({ type: 'output_text', text, annotations: [] });
  } else {
    const parts = asArray(msgContent);
    if (parts !== undefined) {
      for (const part of parts) {
        const partType = asString(field(part, 'type')) ?? '';
        if (partType === 'text' || partType === 'output_text') {
          const text = asString(field(part, 'text'));
          if (text !== undefined && text.length > 0) content.push({ type: 'output_text', text, annotations: [] });
        } else if (partType === 'refusal') {
          const refusal = asString(field(part, 'refusal'));
          if (refusal !== undefined && refusal.length > 0) content.push({ type: 'refusal', refusal });
        }
      }
    }
  }
  const refusal = asString(field(message, 'refusal'));
  if (refusal !== undefined && refusal.length > 0) content.push({ type: 'refusal', refusal });

  if (content.length === 0) return undefined;
  return { id: responseMessageItemId(responseId), type: 'message', status: 'completed', role: 'assistant', content };
}

interface ChatToolCallItems {
  items: unknown[];
  dropped: number;
}

function chatToolCallsToResponseOutputItems(
  message: unknown,
  reasoning: string | undefined,
  toolContext: CodexToolContext,
): ChatToolCallItems {
  const items: unknown[] = [];
  let dropped = 0;

  const toolCalls = asArray(field(message, 'tool_calls'));
  if (toolCalls !== undefined) {
    for (let index = 0; index < toolCalls.length; index++) {
      const toolCall = toolCalls[index];
      const name = asString(pointer(toolCall, '/function/name')) ?? '';
      if (name.trim().length === 0) {
        // 空名/纯空白名丢弃（结构信息记入 dropped，供完成度判据使用）。
        dropped += 1;
        continue;
      }
      items.push(chatToolCallToResponseItem(toolCall, index, reasoning, toolContext));
    }
    return { items, dropped };
  }

  const functionCall = field(message, 'function_call');
  if (functionCall !== undefined) {
    const item = chatLegacyFunctionCallToResponseItem(functionCall, reasoning, toolContext);
    if (item !== undefined) items.push(item);
    else dropped += 1;
  }
  return { items, dropped };
}

function chatToolCallToResponseItem(
  toolCall: unknown,
  index: number,
  reasoning: string | undefined,
  toolContext: CodexToolContext,
): unknown {
  const callId = nonEmptyString(field(toolCall, 'id')) ?? `call_${index}`;
  const func = asRecord(field(toolCall, 'function'));
  const name = func === undefined ? '' : asString(func['name']) ?? '';
  const args = canonicalizeToolArguments(func === undefined ? undefined : func['arguments']);

  const itemId = responseToolCallItemIdFromChatName(callId, name, toolContext);
  const item = responseToolCallItemFromChatName(itemId, 'completed', callId, name, args, reasoning, toolContext);
  copyToolCallExtraContent(item, toolCall);
  return item;
}

function chatLegacyFunctionCallToResponseItem(
  functionCall: unknown,
  reasoning: string | undefined,
  toolContext: CodexToolContext,
): unknown {
  const callId = nonEmptyString(field(functionCall, 'id')) ?? 'call_0';
  const name = asString(field(functionCall, 'name')) ?? '';
  if (name.trim().length === 0) return undefined;
  const args = canonicalizeToolArguments(field(functionCall, 'arguments'));
  const itemId = responseToolCallItemIdFromChatName(callId, name, toolContext);
  return responseToolCallItemFromChatName(itemId, 'completed', callId, name, args, reasoning, toolContext);
}

/** response_tool_call_item_id_from_chat_name：custom 工具 ctc_ 前缀，其余 fc_。 */
export function responseToolCallItemIdFromChatName(callId: string, chatName: string, toolContext: CodexToolContext): string {
  return toolContext.isCustomToolChatName(chatName) ? `ctc_${callId}` : `fc_${callId}`;
}

/** response_tool_call_item_from_chat_name：按工具类别还原 Responses item。 */
export function responseToolCallItemFromChatName(
  itemId: string,
  status: string,
  callId: string,
  chatName: string,
  args: string,
  reasoning: string | undefined,
  toolContext: CodexToolContext,
): Record<string, unknown> {
  const spec = toolContext.lookupChatName(chatName);
  if (spec !== undefined && spec.kind === 'tool_search') {
    return responseToolSearchCallItem(callId, status, args, reasoning);
  }
  if (spec !== undefined && spec.kind === 'custom') {
    return responseCustomToolCallItem(itemId, status, callId, spec.name, args, reasoning);
  }
  const item: Record<string, unknown> = {
    id: itemId,
    type: 'function_call',
    status,
    call_id: callId,
    name: spec !== undefined ? spec.name : chatName,
    arguments: args,
  };
  attachReasoning(item, reasoning);
  if (spec !== undefined && spec.namespace !== undefined && spec.namespace.length > 0) item['namespace'] = spec.namespace;
  return item;
}

function responseToolSearchCallItem(callId: string, status: string, args: string, reasoning: string | undefined): Record<string, unknown> {
  const item: Record<string, unknown> = {
    type: 'tool_search_call',
    call_id: callId,
    status,
    execution: 'client',
    arguments: parseToolArgumentsObject(args),
  };
  attachReasoning(item, reasoning);
  return item;
}

function responseCustomToolCallItem(
  itemId: string,
  status: string,
  callId: string,
  name: string,
  args: string,
  reasoning: string | undefined,
): Record<string, unknown> {
  const item: Record<string, unknown> = {
    id: itemId,
    type: 'custom_tool_call',
    status,
    call_id: callId,
    name,
    input: customToolInputFromChatArguments(args),
  };
  attachReasoning(item, reasoning);
  return item;
}

function attachReasoning(item: Record<string, unknown>, reasoning: string | undefined): void {
  const trimmed = reasoning?.trim();
  if (trimmed !== undefined && trimmed.length > 0) item['reasoning_content'] = trimmed;
}

function parseToolArgumentsObject(args: string): unknown {
  if (args.trim().length === 0) return {};
  const parsed = safeParse(args);
  return asRecord(parsed) !== undefined ? parsed : { query: args };
}

/** custom_tool_input_from_chat_arguments。 */
export function customToolInputFromChatArguments(args: string): string {
  if (args.trim().length === 0) return '';
  const parsed = safeParse(args);
  const record = asRecord(parsed);
  if (record !== undefined) {
    const input = asString(record[CUSTOM_TOOL_INPUT_FIELD]);
    return input !== undefined ? input : args;
  }
  return args;
}

/** chat_usage_to_responses_usage：Chat usage → Responses usage（三源缓存归一）。 */
export function chatUsageToResponsesUsage(usage: unknown): Record<string, unknown> {
  const record = asRecord(usage);
  if (record === undefined) {
    return {
      input_tokens: 0,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 0,
      total_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
    };
  }

  const inputTokens = asNumber(record['prompt_tokens']) ?? asNumber(record['input_tokens']) ?? 0;
  const outputTokens = asNumber(record['completion_tokens']) ?? asNumber(record['output_tokens']) ?? 0;
  const totalTokens = asNumber(record['total_tokens']) ?? inputTokens + outputTokens;

  const result: Record<string, unknown> = { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: totalTokens };

  // 每环「存在且非 0」链（#8041）：直接字段 → prompt details → input details → DeepSeek 文档字段。
  const cached =
    providedNonzero(record['cache_read_input_tokens']) ??
    providedNonzero(pointer(record, '/prompt_tokens_details/cached_tokens')) ??
    providedNonzero(pointer(record, '/input_tokens_details/cached_tokens')) ??
    providedNonzero(record['prompt_cache_hit_tokens']) ??
    0;
  const cacheWrite =
    asNumber(pointer(record, '/prompt_tokens_details/cache_write_tokens')) ??
    asNumber(pointer(record, '/input_tokens_details/cache_write_tokens')) ??
    asNumber(record['cache_creation_input_tokens']) ??
    0;
  result['input_tokens_details'] =
    cached > 0 || cacheWrite > 0 ? { cached_tokens: cached, cache_write_tokens: cacheWrite } : { cached_tokens: 0 };

  const completionDetails = asRecord(record['completion_tokens_details']);
  if (completionDetails !== undefined) {
    const details = { ...completionDetails };
    if (details['reasoning_tokens'] === undefined) details['reasoning_tokens'] = 0;
    result['output_tokens_details'] = details;
  } else {
    result['output_tokens_details'] = { reasoning_tokens: 0 };
  }

  if (cached > 0) result['cache_read_input_tokens'] = cached;
  if (cacheWrite > 0) result['cache_creation_input_tokens'] = cacheWrite;
  return result;
}

function providedNonzero(value: unknown): number | undefined {
  const n = asNumber(value);
  return n !== undefined && n > 0 ? n : undefined;
}

export function responseIdFromChatId(id: string | undefined): string {
  const value = id ?? 'ccswitch';
  return value.startsWith('resp_') ? value : `resp_${value}`;
}

/** response_message_item_id：`msg_` 前缀保证 Codex 回放合法（#9054）。 */
export function responseMessageItemId(responseId: string): string {
  const suffix = responseId.startsWith('resp_') ? responseId.slice(5) : responseId;
  return `msg_${suffix}`;
}

export function responseMessageItemIdIndexed(responseId: string, outputIndex: number | string): string {
  return `${responseMessageItemId(responseId)}_${outputIndex}`;
}

export function responseStatusFromFinishReason(finishReason: string | undefined): 'incomplete' | 'completed' {
  return finishReason === 'length' ? 'incomplete' : 'completed';
}

/** chat_error_to_response_error：三类错误形态 → OpenAI Responses 风格错误对象。 */
export function chatErrorToResponseError(body: unknown): Record<string, unknown> {
  if (body === undefined || body === null) {
    return {
      error: {
        message: 'Upstream returned an empty error response',
        type: 'upstream_error',
        code: null,
        param: null,
      },
    };
  }
  const source = asRecord(field(body, 'error')) ?? asRecord(body) ?? {};
  const message =
    asString(source['message']) ??
    asString(source['detail']) ??
    asString(source['status_msg']) ??
    asString(pointer(source, '/base_resp/status_msg')) ??
    (typeof body === 'string' ? body : undefined) ??
    JSON.stringify(source);
  const errorType = asString(source['type']) ?? 'upstream_error';
  let code: unknown = 'code' in source ? source['code'] : (pointer(source, '/base_resp/status_code') ?? null);
  if (message !== null && message.toLowerCase().includes('input token count exceeds the maximum number of tokens allowed')) {
    code = 'context_length_exceeded'; // Codex 压缩恢复只认这个码
  }
  const param = 'param' in source ? source['param'] : null;
  return { error: { message, type: errorType, code, param } };
}

// ---------------------------------------------------------------------------
// 适配器入口（types.ts 的 getAdapter 分派到这里）
// ---------------------------------------------------------------------------

/** 请求 → 响应转换之间的工具上下文传递（provider 键缓存最近一次请求构建的上下文）。 */
const lastToolContextByProvider = new Map<string, CodexToolContext>();

export function rememberRequestToolContext(context: ConversionContext, body: unknown): void {
  lastToolContextByProvider.set(`${context.agent}:${context.providerId}`, buildCodexToolContextFromRequest(body));
  if (lastToolContextByProvider.size > 32) {
    const firstKey = lastToolContextByProvider.keys().next().value;
    if (typeof firstKey === 'string') lastToolContextByProvider.delete(firstKey);
  }
}

export function lookupRequestToolContext(context: ConversionContext): CodexToolContext {
  return lastToolContextByProvider.get(`${context.agent}:${context.providerId}`) ?? EMPTY_TOOL_CONTEXT;
}

const EMPTY_TOOL_CONTEXT = new CodexToolContext();

/** Codex Responses 入站 → openai_chat 上游请求体。 */
export function convertResponsesRequestToChat(body: unknown, context: ConversionContext): unknown {
  const converted = responsesToChatCompletions(body);
  rememberRequestToolContext(context, body);
  return converted;
}

/** openai_chat 上游响应 → Codex Responses 客户端响应。 */
export async function convertChatResponseToResponses(
  response: ConversionResponseInput,
  context: ConversionContext,
): Promise<ConversionResponse> {
  if (response.stream !== undefined) {
    const collector = new SseUsageCollector('openai_chat');
    const stream = readableFromAsyncIterable(
      createResponsesSseStreamFromChat(response.stream, collector, lookupRequestToolContext(context)),
    );
    return {
      status: response.status,
      headers: { 'content-type': 'text/event-stream' },
      stream,
      usagePromise: collector.promise,
    };
  }

  const body = await response.json();
  const converted = chatCompletionToResponse(body, lookupRequestToolContext(context));
  return {
    status: response.status,
    headers: { 'content-type': 'application/json' },
    body: converted,
    usagePromise: Promise.resolve(parseNonStreaming('openai_chat', body)),
  };
}
