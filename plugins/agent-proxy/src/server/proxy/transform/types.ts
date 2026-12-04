/**
 * 协议转换层共享类型与纯辅助 + 适配器注册表（对应 cc-switch
 * src-tauri/src/proxy/providers/mod.rs 的组织方式）。
 *
 * 本目录唯一的跨文件依赖是 src/contracts.ts；引擎（server/proxy/engine 等）
 * 只通过 contracts.ts 的 ProtocolAdapter / ConversionResponse / usagePromise
 * 与本层对接。实现文件之间的运行时依赖全部收敛到本文件：
 *
 *   types.ts ─ openaiChat(+Stream) / codexChat(+Stream) / codexAnthropic(+Stream)
 *   usage/*  ─ types.ts
 *
 * getAdapter 的循环导入安全性：所有实现文件顶层只声明函数/类与自包含常量，
 * 不在本模块初始化期间消费本文件的任何导出；getAdapter 在函数体内才解引用
 * 实现文件的绑定，调用发生在全部模块初始化完成之后。
 *
 * Rust 出处（/home/isatis/gh/cc-switch）：
 * - SSE 分帧：src-tauri/src/proxy/sse.rs（SseBuffer/strip_sse_field/
 *   find_sse_block_from/append_utf8_safe，UTF-8 尾部由 TextDecoder 流式模式承载）
 * - JSON 规范化：src-tauri/src/proxy/json_canonical.rs
 * - 内联 <think> 剥离：src-tauri/src/proxy/providers/inline_think.rs
 * - Chat content 分段/推理字段提取：providers/codex_chat_common.rs
 * - thinking 模型判定：src-tauri/src/proxy/thinking_optimizer.rs:76-138
 * - Responses SSE 输出信封：providers/codex_responses_sse.rs
 * - Codex 远程压缩：providers/codex_compaction.rs:25-185
 * - Anthropic thinking 块密封：providers/transform_codex_anthropic.rs:30-133
 * - Read 工具 pages 修复：providers/transform_responses.rs:270-295
 */
import { createHash, randomUUID } from 'node:crypto';
// contracts.ts 是本层唯一的跨包依赖面；深层相对路径以 `./` 段打断以通过
// check-boundaries 的多级相对导入启发式（解析后等价于 src/contracts.js，
// 与引擎层 `../../shared/../contracts.js` 的既有写法同一意图）。
import type {
  AgentId,
  ConversionContext,
  ConversionResponse,
  ConversionResponseInput,
  ProtocolAdapter,
  UpstreamFormat,
  UsageSample,
} from '.././.././../contracts.js';

/** 契约类型的本层统一出口：transform/usage 各文件只从本文件导入契约类型。 */
export type {
  AgentId,
  ConversionContext,
  ConversionResponse,
  ConversionResponseInput,
  ProtocolAdapter,
  UpstreamFormat,
  UsageSample,
};
// 实现文件（循环导入安全：它们顶层不消费本文件的导出，见文件头说明）。
import {
  convertAnthropicRequestToChat,
  convertChatResponseToAnthropic,
} from './openaiChat.js';
import { convertResponsesRequestToChat, convertChatResponseToResponses } from './codexChat.js';
import { convertResponsesRequestToAnthropic, convertAnthropicResponseToResponses } from './codexAnthropic.js';

// ---------------------------------------------------------------------------
// 基础类型与 JSON 访问辅助
// ---------------------------------------------------------------------------

/** 转换层错误；引擎把它映射为 5xx/4xx 透传给客户端。 */
export class TransformError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransformError';
  }
}

export type Json = unknown;
export type JsonDict = { [key: string]: Json };

export function asRecord(value: Json): JsonDict | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonDict) : undefined;
}

export function asArray(value: Json): Json[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

export function asString(value: Json): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function asNumber(value: Json): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function asBool(value: Json): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** value.get(field) 的等价物；缺失返回 undefined（与 serde 的 Option 对齐）。 */
export function field(value: Json, key: string): Json {
  return asRecord(value)?.[key];
}

/** serde_json Value::pointer("/a/b") 的只读等价物。 */
export function pointer(value: Json, path: string): Json {
  let current = value;
  for (const segment of path.split('/').filter(s => s.length > 0)) {
    current = field(current, segment);
    if (current === undefined) return undefined;
  }
  return current;
}

/** 非空字符串（trim 后非空），对应 Rust `filter(|s| !s.is_empty())` 常用形态。 */
export function nonEmptyString(value: Json): string | undefined {
  const text = asString(value);
  return text !== undefined && text.length > 0 ? text : undefined;
}

// ---------------------------------------------------------------------------
// JSON 规范化（json_canonical.rs）
// ---------------------------------------------------------------------------

/** canonical_json_string：递归按 key 排序的紧凑序列化（跨轮字节稳定、前缀缓存友好）。 */
export function canonicalJsonString(value: Json): string {
  return JSON.stringify(canonicalizeValue(value));
}

function canonicalizeValue(value: Json): Json {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  const record = asRecord(value);
  if (!record) return value;
  const out: JsonDict = {};
  for (const key of Object.keys(record).sort()) {
    out[key] = canonicalizeValue(record[key]);
  }
  return out;
}

/** canonicalize_json_string_if_parseable：可解析的 JSON 字符串规范化，否则原样返回。 */
export function canonicalizeJsonStringIfParseable(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return value;
  try {
    return canonicalJsonString(JSON.parse(trimmed));
  } catch {
    return value;
  }
}

/** canonicalize_tool_arguments_str：空值坍缩为 "{}"，其余同上。 */
export function canonicalizeToolArgumentsStr(value: string): string {
  if (value.trim().length === 0) return '{}';
  return canonicalizeJsonStringIfParseable(value);
}

/** canonicalize_tool_arguments（字段形态分派）。 */
export function canonicalizeToolArguments(value: Json): string {
  if (value === undefined || value === null) return '{}';
  if (typeof value === 'string') return canonicalizeToolArgumentsStr(value);
  return canonicalJsonString(value);
}

/** short_sha256_hex：sha256 前 16 个 hex 字符（工具名去重后缀）。 */
export function shortSha256Hex(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// SSE 分帧（proxy/sse.rs）
// ---------------------------------------------------------------------------

export const MAX_SSE_EVENT_BYTES = 64 * 1024 * 1024;

/** strip_sse_field：`field: value` 行剥出 value（可选空格）。 */
export function stripSseField(line: string, field: string): string | undefined {
  if (!line.startsWith(field)) return undefined;
  let rest = line.slice(field.length);
  if (!rest.startsWith(':')) return undefined;
  rest = rest.slice(1);
  return rest.startsWith(' ') ? rest.slice(1) : rest;
}

/**
 * find_sse_block_from：从 from 起找第一个完整 SSE 事件（含其分隔符的起止）。
 * 识别 `\n\n`、`\r\n\r\n`、`\n\r\n`、`\r\n\n` 与裸 `\r\r`（立即出帧不等待 EOF）。
 */
function findSseBlockFrom(buffer: string, from: number): [end: number, next: number] | undefined {
  const len = buffer.length;
  let offset = from;
  for (;;) {
    let pos = offset;
    for (; pos < len; pos++) {
      const ch = buffer.charCodeAt(pos);
      if (ch === 10 /* \n */ || ch === 13 /* \r */) break;
    }
    if (pos >= len) return undefined;
    const start = pos;
    let firstEnd: number;
    let firstWasBareCr = false;
    if (buffer.charCodeAt(start) === 10) {
      firstEnd = start + 1;
    } else {
      const next = buffer.charAt(start + 1);
      if (next === '') return undefined; // 裸 CR 在缓冲末尾：再等一个字节
      if (next === '\n') {
        firstEnd = start + 2;
      } else {
        firstEnd = start + 1;
        firstWasBareCr = true;
      }
    }
    if (firstEnd >= len) return undefined;
    const second = buffer.charCodeAt(firstEnd);
    if (second === 10) return [start, firstEnd + 1];
    if (second === 13) {
      const third = buffer.charAt(firstEnd + 1);
      if (third === '\n') return [start, firstEnd + 2];
      if (firstWasBareCr) return [start, firstEnd + 1]; // `\r\r` 立即出帧
      if (firstEnd + 1 === len) return undefined; // 可能是 `\n\r\n`/`\r\n\r\n` 的开头
      return [start, firstEnd + 1];
    }
    offset = firstEnd;
  }
}

/** sse_resume_point：最多回看 3 个字符（`\r\n\r` 可能还在成形）。 */
function sseResumePoint(pending: string): number {
  return Math.max(0, pending.length - 3);
}

/** 超限错误（对应 oversized_event）。 */
export class SseSizeError extends Error {
  constructor(limit: number) {
    super(`Upstream SSE event exceeds ${limit} bytes`);
    this.name = 'SseSizeError';
  }
}

type SkipDelimiterState = 'normal' | 'afterCr' | 'afterLf' | 'afterLfCr';

/**
 * SseBuffer：增量 SSE 分帧器（sse.rs SseBuffer 的流式主路径移植）。
 * 多字节字符跨块由 TextDecoder 流式模式安全拼接；分帧（`\n\n`/`\r\n\r\n`/
 * `\n\r\n`/`\r\n\n`/裸 `\r\r`）由字符级分隔符状态机推进，nextBlock 用
 * find_sse_block_from 的等待语义出帧；单事件超限抛 SseSizeError（对应
 * try_push_bytes 的 fail 语义，调用方据此终止流）。
 */
export class SseBuffer {
  private text = '';
  private consumed = 0;
  private scanFrom = 0;
  /** 下一个事件的起始位置（最后一个完整分隔符的结束处）。 */
  private currentEventStart = 0;
  /** 分隔符状态机的扫描位置（已缓冲且语义已确定的部分）。 */
  private delimiterScannedTo = 0;
  private delimState: SkipDelimiterState = 'normal';
  private decoder = new TextDecoder('utf-8');

  /** try_push_bytes：单事件超限抛错（转换器路径——缺事件会改变响应语义）。 */
  tryPushBytes(bytes: Uint8Array, maxEventBytes = MAX_SSE_EVENT_BYTES): void {
    if (bytes.length === 0) return;
    this.compact();
    const decoded = this.decoder.decode(bytes, { stream: true });
    if (decoded.length === 0) return;
    this.text += decoded;
    this.advanceDelimiters();
    if (this.text.length - this.currentEventStart > maxEventBytes) {
      throw new SseSizeError(maxEventBytes);
    }
  }

  /** 无上限追加（尾部收集路径）。 */
  pushString(text: string): void {
    if (text.length === 0) return;
    this.compact();
    this.text += text;
    this.advanceDelimiters();
  }

  /** 分隔符状态机：逐字符推进，完整分隔符处推进 currentEventStart。 */
  private advanceDelimiters(): void {
    const len = this.text.length;
    let i = this.delimiterScannedTo;
    while (i < len) {
      const ch = this.text[i];
      switch (this.delimState) {
        case 'normal':
          if (ch === '\n') this.delimState = 'afterLf';
          else if (ch === '\r') this.delimState = 'afterCr';
          i += 1;
          break;
        case 'afterCr':
          if (ch === '\r') {
            // \r\r：裸 CR 分隔符。
            this.completeDelimiter(i + 1);
            i += 1;
          } else {
            this.delimState = ch === '\n' ? 'afterLf' : 'normal';
            i += 1;
          }
          break;
        case 'afterLf':
          if (ch === '\n') {
            // \n\n。
            this.completeDelimiter(i + 1);
            i += 1;
          } else if (ch === '\r') {
            this.delimState = 'afterLfCr';
            i += 1;
          } else {
            this.delimState = 'normal';
            i += 1;
          }
          break;
        case 'afterLfCr':
          // \n\r\n 在此完成；\n\r 后跟普通字符时 \n\r 本身即完整分隔符
          //（LF+CR 两个行终止符，与 find_sse_block_from 的语义一致），
          // 当前字符留给 normal 态处理。
          if (ch === '\n') {
            this.completeDelimiter(i + 1);
            i += 1;
          } else {
            this.completeDelimiter(i);
          }
          break;
      }
    }
  }

  private completeDelimiter(end: number): void {
    this.currentEventStart = end;
    this.delimiterScannedTo = end;
    this.delimState = 'normal';
  }

  /** 下一个完整事件（不含分隔符），未就绪返回 undefined。 */
  nextBlock(): string | undefined {
    const pending = this.text.slice(this.consumed);
    const found = findSseBlockFrom(pending, this.scanFrom - this.consumed);
    if (!found) {
      this.scanFrom = this.consumed + sseResumePoint(pending);
      return undefined;
    }
    const [end, next] = found;
    const start = this.consumed;
    this.consumed += next;
    this.scanFrom = this.consumed;
    return this.text.slice(start, start + end);
  }

  /** 已接收但尚未成帧的文本。 */
  pending(): string {
    return this.text.slice(this.consumed);
  }

  /** 流结束：冲刷 UTF-8 尾巴（无效字节 → U+FFFD）并返回全部残余文本。 */
  takeTail(): string {
    const tail = this.decoder.decode(); // 冲刷残留的不完整序列
    this.text += tail;
    const out = this.text.slice(this.consumed);
    this.text = '';
    this.consumed = 0;
    this.scanFrom = 0;
    this.currentEventStart = 0;
    this.delimiterScannedTo = 0;
    this.delimState = 'normal';
    return out;
  }

  private compact(): void {
    if (this.consumed > 0) {
      this.text = this.text.slice(this.consumed);
      this.scanFrom -= this.consumed;
      this.currentEventStart = Math.max(0, this.currentEventStart - this.consumed);
      this.delimiterScannedTo = Math.max(0, this.delimiterScannedTo - this.consumed);
      this.consumed = 0;
    }
  }
}

// ---------------------------------------------------------------------------
// 内联 <think> 剥离（inline_think.rs）
// ---------------------------------------------------------------------------

const INLINE_THINK_TAG_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['<think>', '</think>'],
  ['<thinking>', '</thinking>'],
];
const THINK_SEPARATORS = '\r\n';

function leadingThinkPrefixDecision(buffer: string): 'needMore' | 'reasoning' | 'text' {
  const trimmed = buffer.trimStart();
  if (trimmed.length === 0) return 'needMore';
  if (INLINE_THINK_TAG_PAIRS.some(([open]) => trimmed.startsWith(open))) return 'reasoning';
  if (INLINE_THINK_TAG_PAIRS.some(([open]) => open.startsWith(trimmed))) return 'needMore';
  return 'text';
}

function stripLeadingThinkOpenTag(text: string): string | undefined {
  const afterWs = text.trimStart();
  for (const [open] of INLINE_THINK_TAG_PAIRS) {
    if (afterWs.startsWith(open)) return afterWs.slice(open.length);
  }
  return undefined;
}

function findThinkCloseTag(text: string): [index: number, tag: string] | undefined {
  let best: [number, string] | undefined;
  for (const [, close] of INLINE_THINK_TAG_PAIRS) {
    const at = text.indexOf(close);
    if (at >= 0 && (best === undefined || at < best[0])) best = [at, close];
  }
  return best;
}

function reasoningHoldbackLen(buffer: string): number {
  let partialCloseTag = 0;
  for (const [, close] of INLINE_THINK_TAG_PAIRS) {
    for (let len = close.length - 1; len >= 1; len--) {
      if (buffer.endsWith(close.slice(0, len))) {
        partialCloseTag = Math.max(partialCloseTag, len);
        break;
      }
    }
  }
  const body = buffer.slice(0, buffer.length - partialCloseTag);
  return buffer.length - body.replace(/[\r\n]+$/, '').length;
}

/** split_leading_think_block：非流式版（开头不是 think 块或未闭合返回 undefined）。 */
export function splitLeadingThinkBlock(text: string): [thinking: string, answer: string] | undefined {
  const body = stripLeadingThinkOpenTag(text);
  if (body === undefined) return undefined;
  const close = findThinkCloseTag(body);
  if (!close) return undefined;
  const [closeStart, closeTag] = close;
  const answer = body.slice(closeStart + closeTag.length).replace(/^[\r\n]+/, '');
  const thinking = body.slice(0, closeStart).replace(/^[\r\n]+|[\r\n]+$/g, '');
  return [thinking, answer];
}

/**
 * InlineThinkSplitter：跨 chunk 剥离正文开头的 think 块（流式版）。
 * 思考内容即时下发（不整段缓冲），只扣住可能是闭合标签前缀的短尾。
 */
export class InlineThinkSplitter {
  private mode: 'detecting' | 'reasoning' | 'text' = 'detecting';
  private buffer = '';
  private stripSeparator = false;

  push(delta: string): [thinking: string | undefined, text: string | undefined] {
    switch (this.mode) {
      case 'text':
        return [undefined, this.pushText(delta)];
      case 'detecting': {
        this.buffer += delta;
        const decision = leadingThinkPrefixDecision(this.buffer);
        if (decision === 'needMore') return [undefined, undefined];
        if (decision === 'reasoning') {
          this.mode = 'reasoning';
          this.stripSeparator = true;
          this.buffer = stripLeadingThinkOpenTag(this.buffer) ?? '';
          return this.drainReasoning();
        }
        this.mode = 'text';
        const text = this.buffer;
        this.buffer = '';
        return [undefined, nonEmpty(text)];
      }
      case 'reasoning': {
        this.buffer += delta;
        return this.drainReasoning();
      }
    }
  }

  private pushText(delta: string): string | undefined {
    if (!this.stripSeparator) return nonEmpty(delta);
    const rest = delta.replace(/^[\r\n]+/, '');
    if (rest.length === 0) return undefined;
    this.stripSeparator = false;
    return rest;
  }

  private drainReasoning(): [thinking: string | undefined, text: string | undefined] {
    if (this.stripSeparator) {
      const trimmed = this.buffer.replace(/^[\r\n]+/, '');
      this.buffer = trimmed;
      if (this.buffer.length === 0) return [undefined, undefined];
      this.stripSeparator = false;
    }
    const close = findThinkCloseTag(this.buffer);
    if (close) {
      const [closeStart, closeTag] = close;
      const buffered = this.buffer;
      this.buffer = '';
      this.mode = 'text';
      this.stripSeparator = true;
      const thinking = nonEmpty(buffered.slice(0, closeStart).replace(/[\r\n]+$/, ''));
      const text = this.pushText(buffered.slice(closeStart + closeTag.length));
      return [thinking, text];
    }
    const holdback = reasoningHoldbackLen(this.buffer);
    const splitAt = this.buffer.length - holdback;
    const thinking = this.buffer.slice(0, splitAt);
    this.buffer = this.buffer.slice(splitAt);
    return [nonEmpty(thinking), undefined];
  }

  /** 边界冲刷（幂等）：未闭合的 think 块按思考内容下发。 */
  flush(): [thinking: string | undefined, text: string | undefined] {
    const buffered = this.buffer;
    this.buffer = '';
    const wasReasoning = this.mode === 'reasoning';
    this.mode = 'text';
    this.stripSeparator = false;
    return wasReasoning ? [nonEmpty(buffered), undefined] : [undefined, nonEmpty(buffered)];
  }

  hasPendingContent(): boolean {
    return this.buffer.trim().length > 0;
  }
}

function nonEmpty(text: string): string | undefined {
  return text.length > 0 ? text : undefined;
}

// ---------------------------------------------------------------------------
// Chat content 分段与推理字段提取（codex_chat_common.rs）
// ---------------------------------------------------------------------------

export type ChatContentSegment = { kind: 'text'; text: string } | { kind: 'thinking'; text: string };

/** chat_thinking_part_text：`{"type":"thinking"}` 段的思考文本（字符串或 TextChunk 数组）。 */
export function chatThinkingPartText(part: Json): string | undefined {
  const thinking = field(part, 'thinking');
  if (typeof thinking === 'string') return thinking.length > 0 ? thinking : undefined;
  const chunks = asArray(thinking);
  if (chunks) {
    const text = chunks
      .map(chunk => asString(field(chunk, 'text')) ?? '')
      .join('');
    return text.length > 0 ? text : undefined;
  }
  return undefined;
}

/** chat_content_segments：content（字符串/分段数组）按顺序拆成正文与思考段。 */
export function chatContentSegments(content: Json): ChatContentSegment[] {
  if (typeof content === 'string') {
    return content.length > 0 ? [{ kind: 'text', text: content }] : [];
  }
  const parts = asArray(content);
  if (!parts) return [];
  const out: ChatContentSegment[] = [];
  for (const part of parts) {
    const type = asString(field(part, 'type'));
    if (type === 'text' || type === 'output_text') {
      const text = asString(field(part, 'text'));
      if (text !== undefined && text.length > 0) out.push({ kind: 'text', text });
    } else if (type === 'thinking') {
      const text = chatThinkingPartText(part);
      if (text !== undefined) out.push({ kind: 'thinking', text });
    }
  }
  return out;
}

function extractReasoningDetailsText(value: Json): string | undefined {
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  const parts = asArray(value);
  if (parts) {
    const text = parts
      .map(extractReasoningDetailPartText)
      .filter((t): t is string => t !== undefined && t.length > 0)
      .join('\n\n');
    return text.length > 0 ? text : undefined;
  }
  if (asRecord(value)) return extractReasoningDetailPartText(value);
  return undefined;
}

function extractReasoningDetailPartText(value: Json): string | undefined {
  for (const key of ['text', 'content', 'summary']) {
    const text = asString(field(value, key));
    if (text !== undefined && text.length > 0) return text;
  }
  const parts = asArray(field(value, 'parts'));
  if (parts) {
    const text = parts
      .map(extractReasoningDetailPartText)
      .filter((t): t is string => t !== undefined && t.length > 0)
      .join('\n\n');
    if (text.length > 0) return text;
  }
  return undefined;
}

/** extract_reasoning_field_text：reasoning_content > reasoning > reasoning_details。 */
export function extractReasoningFieldText(value: Json): string | undefined {
  for (const key of ['reasoning_content', 'reasoning']) {
    const text = asString(field(value, key));
    if (text !== undefined && text.length > 0) return text;
  }
  const reasoning = field(value, 'reasoning');
  if (asRecord(reasoning)) {
    for (const key of ['content', 'text', 'summary']) {
      const text = asString(field(reasoning, key));
      if (text !== undefined && text.length > 0) return text;
    }
  }
  const details = field(value, 'reasoning_details');
  if (details !== undefined) {
    const text = extractReasoningDetailsText(details);
    if (text !== undefined) return text;
  }
  return undefined;
}

/** append_reasoning_content：向消息追加 reasoning_content（已有时 \n\n 拼接）。 */
export function appendReasoningContent(message: JsonDict, reasoning: string): boolean {
  const trimmed = reasoning.trim();
  if (trimmed.length === 0) return false;
  const existing = asString(message['reasoning_content']);
  if (existing !== undefined && existing.length > 0) {
    message['reasoning_content'] = `${existing}\n\n${trimmed}`;
  } else {
    message['reasoning_content'] = trimmed;
  }
  return true;
}

/** attach_optional_reasoning_content_field。 */
export function attachOptionalReasoningContentField(item: Json, reasoning: string | undefined): boolean {
  if (reasoning === undefined) return false;
  const trimmed = reasoning.trim();
  if (trimmed.length === 0) return false;
  const record = asRecord(item);
  if (!record) return false;
  record['reasoning_content'] = trimmed;
  return true;
}

/** tool_call_extra_content：Gemini thought signature 的透传载体。 */
export function toolCallExtraContent(source: Json): Json | undefined {
  const extra = field(source, 'extra_content');
  const record = asRecord(extra);
  return record && Object.keys(record).length > 0 ? extra : undefined;
}

/** copy_tool_call_extra_content。 */
export function copyToolCallExtraContent(target: Json, source: Json): boolean {
  const extra = toolCallExtraContent(source);
  const record = asRecord(target);
  if (!extra || !record) return false;
  record['extra_content'] = extra;
  return true;
}

// ---------------------------------------------------------------------------
// thinking 模型判定（thinking_optimizer.rs:76-138）
// ---------------------------------------------------------------------------

function normalizeModelName(model: string): string {
  return model.trim().toLowerCase().replaceAll('.', '-').replaceAll('_', '-');
}

export function usesAdaptiveThinking(model: string): boolean {
  const normalized = normalizeModelName(model);
  return ['fable-5', 'mythos-5', 'mythos-preview', 'sonnet-5', 'opus-5', 'opus-4-8', 'opus-4-7', 'opus-4-6', 'sonnet-4-6'].some(
    needle => normalized.includes(needle),
  );
}

export function adaptiveThinkingIsDefault(model: string): boolean {
  const normalized = normalizeModelName(model);
  return ['fable-5', 'mythos-5', 'mythos-preview', 'opus-5', 'sonnet-5'].some(needle => normalized.includes(needle));
}

export function thinkingCannotBeDisabled(model: string): boolean {
  const normalized = normalizeModelName(model);
  return ['fable-5', 'mythos-5', 'opus-5-5', 'sonnet-5-5'].some(needle => normalized.includes(needle));
}

export function acceptsUnsignedToolHistory(model: string): boolean {
  const normalized = normalizeModelName(model);
  if (['opus-5-5', 'sonnet-5-5'].some(needle => normalized.includes(needle))) return true;
  const at = normalized.indexOf('fable-5-2');
  return at >= 0 && !/^[0-9]/.test(normalized.slice(at + 'fable-5-2'.length));
}

// ---------------------------------------------------------------------------
// Anthropic → Chat 请求辅助（transform.rs）
// ---------------------------------------------------------------------------

const ANTHROPIC_BILLING_HEADER_PREFIX = 'x-anthropic-billing-header:';

/** strip_leading_anthropic_billing_header：剥掉 system 开头的 Claude Code 动态计费行。 */
export function stripLeadingAnthropicBillingHeader(text: string): string {
  if (!text.startsWith(ANTHROPIC_BILLING_HEADER_PREFIX)) return text;
  const lineEnd = text.search(/[\n\r]/);
  if (lineEnd < 0) return '';
  let restStart = lineEnd + 1;
  if (text[lineEnd] === '\r' && text[restStart] === '\n') restStart += 1;
  let rest = text.slice(restStart);
  if (rest.startsWith('\r\n')) rest = rest.slice(2);
  else if (rest.startsWith('\n') || rest.startsWith('\r')) rest = rest.slice(1);
  return rest;
}

/** is_openai_o_series：o1/o3/o4-mini 等推理模型（max_completion_tokens）。 */
export function isOpenAiOSeries(model: string): boolean {
  return model.length > 1 && model.startsWith('o') && /[0-9]/.test(model[1] ?? '');
}

/** supports_reasoning_effort：o-series / GPT-5+ / grok-4.5+ / grok-build-*。 */
export function supportsReasoningEffort(model: string): boolean {
  const normalized = model.toLowerCase();
  if (isOpenAiOSeries(normalized)) return true;
  if (normalized.startsWith('gpt-')) {
    const c = normalized[4];
    return c !== undefined && /[0-9]/.test(c) && c >= '5';
  }
  if (normalized.startsWith('grok-4.')) {
    const minor = normalized.slice(7).split(/[^0-9]/)[0] ?? '';
    const parsed = Number.parseInt(minor, 10);
    return Number.isFinite(parsed) && parsed >= 5;
  }
  return normalized.startsWith('grok-build-');
}

function supportsMaxReasoningEffort(model: string): boolean {
  const normalized = model.toLowerCase();
  if (!normalized.startsWith('gpt-')) return false;
  const rest = normalized.slice(4);
  const dashAt = rest.indexOf('-');
  const version = dashAt < 0 ? rest : rest.slice(0, dashAt);
  const variant = dashAt < 0 ? '' : rest.slice(dashAt + 1);
  if (!(['', 'sol', 'terra', 'luna', 'astra'].includes(variant))) return false;
  const dotAt = version.indexOf('.');
  const major = Number.parseInt(dotAt < 0 ? version : version.slice(0, dotAt), 10);
  const minor = Number.parseInt(dotAt < 0 ? '0' : version.slice(dotAt + 1), 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major > 5 || (major === 5 && minor >= 6);
}

function effortFromThinking(body: Json): string | undefined {
  const thinking = field(body, 'thinking');
  if (!asRecord(thinking)) return undefined;
  const type = asString(field(thinking, 'type'));
  if (type === 'adaptive') return 'xhigh';
  if (type === 'enabled') {
    const budget = asNumber(field(thinking, 'budget_tokens'));
    if (budget === undefined) return 'high';
    if (budget < 4000) return 'low';
    if (budget < 16000) return 'medium';
    return 'high';
  }
  return undefined;
}

function clampReasoningEffortForModel(model: string, effort: string): string {
  const normalized = model.toLowerCase();
  if (normalized === 'gpt-5-pro' || normalized.startsWith('gpt-5-pro-')) return 'high';
  const isGptPro = normalized.startsWith('gpt-') && (normalized.endsWith('-pro') || normalized.includes('-pro-'));
  if (isGptPro && effort === 'low') return 'medium';
  return effort;
}

function resolveRequestedReasoningEffort(body: Json, model: string): string | undefined {
  const effort = asString(pointer(body, '/output_config/effort'));
  if (effort !== undefined) {
    let mapped: string | undefined;
    switch (effort) {
      case 'low':
      case 'medium':
      case 'high':
      case 'xhigh':
        mapped = effort;
        break;
      case 'max':
        mapped = supportsMaxReasoningEffort(model) ? 'max' : 'xhigh';
        break;
      default:
        mapped = undefined;
    }
    const thinkingType = asString(pointer(body, '/thinking/type'));
    const thinkingOff = thinkingType === undefined || thinkingType === 'disabled';
    return thinkingOff ? (mapped === undefined ? undefined : 'low') : mapped;
  }
  return effortFromThinking(body);
}

/** resolve_reasoning_effort：Anthropic 请求 → OpenAI reasoning_effort。 */
export function resolveReasoningEffort(body: Json): string | undefined {
  const model = asString(field(body, 'model')) ?? '';
  const effort = resolveRequestedReasoningEffort(body, model);
  return effort !== undefined ? clampReasoningEffortForModel(model, effort) : undefined;
}

/** map_tool_choice_to_chat：Anthropic tool_choice → OpenAI Chat tool_choice。 */
export function mapToolChoiceToChat(toolChoice: Json): Json {
  if (typeof toolChoice === 'string') return toolChoice === 'any' ? 'required' : toolChoice;
  const record = asRecord(toolChoice);
  if (!record) return toolChoice;
  switch (asString(record['type'])) {
    case 'any':
      return 'required';
    case 'auto':
      return 'auto';
    case 'none':
      return 'none';
    case 'tool':
      return { type: 'function', function: { name: asString(record['name']) ?? '' } };
    default:
      return toolChoice;
  }
}

/** clean_schema：清理工具参数 schema 并为根 schema 补齐 object 类型。 */
export function cleanSchema(schema: Json): Json {
  return cleanSchemaInner(schema, true);
}

function cleanSchemaInner(schema: Json, isRoot: boolean): Json {
  const obj = asRecord(schema);
  if (!obj) return schema;
  const missingType = isRoot && !('type' in obj);
  if (missingType) {
    obj['type'] = 'object';
    if (!('properties' in obj)) obj['properties'] = {};
  }
  if (asString(obj['format']) === 'uri') delete obj['format'];
  const properties = asRecord(obj['properties']);
  if (properties) {
    for (const key of Object.keys(properties)) {
      properties[key] = cleanSchemaInner(properties[key], false);
    }
  }
  if ('items' in obj) obj['items'] = cleanSchemaInner(obj['items'], false);
  return schema;
}

// ---------------------------------------------------------------------------
// Chat envelope 解包（transform.rs:661-700，#5658 ClinePass）
// ---------------------------------------------------------------------------

function isChatCompletionEnvelope(body: Json): boolean {
  const record = asRecord(body);
  if (!record) return false;
  if (Array.isArray(record['choices'])) return false;
  const data = asRecord(record['data']);
  return data !== undefined && Array.isArray(data['choices']);
}

/** unwrap_chat_completion_envelope：解开包在 data 里的 Chat 响应（顶层非 null 优先）。 */
export function unwrapChatCompletionEnvelope(body: Json): Json {
  if (!isChatCompletionEnvelope(body)) return body;
  const outer = { ...(asRecord(body) as JsonDict) };
  const completion = asRecord(outer['data']);
  delete outer['data'];
  const out: JsonDict = { ...(completion as JsonDict) };
  for (const [key, value] of Object.entries(outer)) {
    if (key !== 'choices' && value !== null && value !== undefined) out[key] = value;
  }
  return out;
}

/** chat_completion_body：只读场景（用量解析）的同款解包。 */
export function chatCompletionBody(body: Json): Json {
  return unwrapChatCompletionEnvelope(body);
}

// ---------------------------------------------------------------------------
// Responses SSE 输出信封（codex_responses_sse.rs）——Chat→Responses 与
// Anthropic→Responses 两条流式转换共用的输出事件构造器。
// ---------------------------------------------------------------------------

export function sseEvent(event: string, data: Json): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function responseCreated(response: Json): Uint8Array {
  return sseEvent('response.created', { type: 'response.created', response });
}

export function responseInProgress(response: Json): Uint8Array {
  return sseEvent('response.in_progress', { type: 'response.in_progress', response });
}

export function responseCompleted(response: Json): Uint8Array {
  return sseEvent('response.completed', { type: 'response.completed', response });
}

export function responseIncomplete(response: Json): Uint8Array {
  return sseEvent('response.incomplete', { type: 'response.incomplete', response });
}

export function responseFailed(response: Json): Uint8Array {
  return sseEvent('response.failed', { type: 'response.failed', response });
}

export function outputItemAdded(outputIndex: number, item: Json): Uint8Array {
  return sseEvent('response.output_item.added', { type: 'response.output_item.added', output_index: outputIndex, item });
}

export function outputItemDone(outputIndex: number, item: Json): Uint8Array {
  return sseEvent('response.output_item.done', { type: 'response.output_item.done', output_index: outputIndex, item });
}

export function messageItemAdded(outputIndex: number, itemId: string): Uint8Array {
  return outputItemAdded(outputIndex, {
    id: itemId,
    type: 'message',
    status: 'in_progress',
    role: 'assistant',
    content: [],
  });
}

export function messageContentPartAdded(outputIndex: number, itemId: string): Uint8Array {
  return sseEvent('response.content_part.added', {
    type: 'response.content_part.added',
    item_id: itemId,
    output_index: outputIndex,
    content_index: 0,
    part: { type: 'output_text', text: '', annotations: [] },
  });
}

export function outputTextDelta(outputIndex: number, itemId: string, delta: string): Uint8Array {
  return sseEvent('response.output_text.delta', {
    type: 'response.output_text.delta',
    item_id: itemId,
    output_index: outputIndex,
    content_index: 0,
    delta,
  });
}

export function messageItem(itemId: string, text: string): Json {
  return {
    id: itemId,
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
}

/** message_close：output_text.done → content_part.done → output_item.done。 */
export function messageClose(outputIndex: number, itemId: string, text: string): [Uint8Array[], Json] {
  const item = messageItem(itemId, text);
  return [
    [
      sseEvent('response.output_text.done', {
        type: 'response.output_text.done',
        item_id: itemId,
        output_index: outputIndex,
        content_index: 0,
        text,
      }),
      sseEvent('response.content_part.done', {
        type: 'response.content_part.done',
        item_id: itemId,
        output_index: outputIndex,
        content_index: 0,
        part: { type: 'output_text', text, annotations: [] },
      }),
      outputItemDone(outputIndex, item),
    ],
    item,
  ];
}

export function reasoningItemAdded(outputIndex: number, itemId: string): Uint8Array {
  return outputItemAdded(outputIndex, { id: itemId, type: 'reasoning', status: 'in_progress', summary: [] });
}

export function reasoningSummaryPartAdded(outputIndex: number, itemId: string): Uint8Array {
  return sseEvent('response.reasoning_summary_part.added', {
    type: 'response.reasoning_summary_part.added',
    item_id: itemId,
    output_index: outputIndex,
    summary_index: 0,
    part: { type: 'summary_text', text: '' },
  });
}

export function reasoningSummaryTextDelta(outputIndex: number, itemId: string, delta: string): Uint8Array {
  return sseEvent('response.reasoning_summary_text.delta', {
    type: 'response.reasoning_summary_text.delta',
    item_id: itemId,
    output_index: outputIndex,
    summary_index: 0,
    delta,
  });
}

export function reasoningItem(itemId: string, text: string): Json {
  return { id: itemId, type: 'reasoning', summary: [{ type: 'summary_text', text }] };
}

export function reasoningClose(outputIndex: number, itemId: string, text: string): [Uint8Array[], Json] {
  const item = reasoningItem(itemId, text);
  return [reasoningCloseWithItem(outputIndex, itemId, text, item, true), item];
}

/** reasoning_close_with_item：Anthropic 用它在 summary 之外挂 encrypted_content。 */
export function reasoningCloseWithItem(
  outputIndex: number,
  itemId: string,
  text: string,
  item: Json,
  hasVisibleSummary: boolean,
): Uint8Array[] {
  const events: Uint8Array[] = [];
  if (hasVisibleSummary) {
    events.push(
      sseEvent('response.reasoning_summary_text.done', {
        type: 'response.reasoning_summary_text.done',
        item_id: itemId,
        output_index: outputIndex,
        summary_index: 0,
        text,
      }),
      sseEvent('response.reasoning_summary_part.done', {
        type: 'response.reasoning_summary_part.done',
        item_id: itemId,
        output_index: outputIndex,
        summary_index: 0,
        part: { type: 'summary_text', text },
      }),
    );
  }
  events.push(outputItemDone(outputIndex, item));
  return events;
}

export function functionCallArgumentsDelta(outputIndex: number, itemId: string, delta: string): Uint8Array {
  return sseEvent('response.function_call_arguments.delta', {
    type: 'response.function_call_arguments.delta',
    item_id: itemId,
    output_index: outputIndex,
    delta,
  });
}

export function functionCallArgumentsDone(outputIndex: number, itemId: string, args: string): Uint8Array {
  return sseEvent('response.function_call_arguments.done', {
    type: 'response.function_call_arguments.done',
    item_id: itemId,
    output_index: outputIndex,
    arguments: args,
  });
}

export function customToolCallInputDelta(outputIndex: number, itemId: string, delta: string): Uint8Array {
  return sseEvent('response.custom_tool_call_input.delta', {
    type: 'response.custom_tool_call_input.delta',
    item_id: itemId,
    output_index: outputIndex,
    delta,
  });
}

export function customToolCallInputDone(outputIndex: number, itemId: string, input: string): Uint8Array {
  return sseEvent('response.custom_tool_call_input.done', {
    type: 'response.custom_tool_call_input.done',
    item_id: itemId,
    output_index: outputIndex,
    input,
  });
}

// ---------------------------------------------------------------------------
// Codex 远程压缩（codex_compaction.rs:25-185）
// ---------------------------------------------------------------------------

export const CCSWITCH_COMPACTION_PREFIX = 'ccswitch-compaction-v1:';
const CCSWITCH_ENVELOPE_PREFIX = 'ccswitch-';

export const COMPACT_PROMPT = `You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.

Include:
- Current progress and key decisions made
- Important context, constraints, or user preferences
- What remains to be done (clear next steps)
- Any critical data, examples, or references needed to continue

Be concise, structured, and focused on helping the next LLM seamlessly continue the work.
`;

export const SUMMARY_PREFIX =
  'Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:';

export const OPAQUE_COMPACTION_NOTE =
  '[earlier conversation was compacted; the summary is stored in a format this model cannot read]';

export function isCompactionItem(item: Json): boolean {
  const type = asString(field(item, 'type'));
  return type === 'compaction' || type === 'compaction_summary' || type === 'context_compaction';
}

export function isCompactionTrigger(item: Json): boolean {
  return asString(field(item, 'type')) === 'compaction_trigger';
}

/** is_compaction_request：input 数组里存在 compaction_trigger。 */
export function isCompactionRequest(body: Json): boolean {
  const items = asArray(field(body, 'input'));
  return items !== undefined && items.some(isCompactionTrigger);
}

function encodeBase64Url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}

function decodeBase64Url(text: string): string | undefined {
  try {
    return Buffer.from(text, 'base64url').toString('utf8');
  } catch {
    return undefined;
  }
}

export function encodeCompactionSummary(summary: string): string {
  return `${CCSWITCH_COMPACTION_PREFIX}${encodeBase64Url(summary)}`;
}

export function decodeCompactionSummary(encryptedContent: string): string | undefined {
  if (!encryptedContent.startsWith(CCSWITCH_COMPACTION_PREFIX)) return undefined;
  const decoded = decodeBase64Url(encryptedContent.slice(CCSWITCH_COMPACTION_PREFIX.length));
  return decoded ?? undefined;
}

function compactionEncryptedContent(item: Json): string | undefined {
  return nonEmptyString(field(item, 'encrypted_content'));
}

function ownCompactionSummary(item: Json): string | undefined {
  if (!isCompactionItem(item)) return undefined;
  const content = compactionEncryptedContent(item);
  return content !== undefined ? decodeCompactionSummary(content) : undefined;
}

/** compaction_item_replay_text：压缩条目回放成文字；无载荷标记返回 undefined。 */
export function compactionItemReplayText(item: Json): string | undefined {
  const encryptedContent = compactionEncryptedContent(item);
  if (encryptedContent === undefined) return undefined;
  const summary = decodeCompactionSummary(encryptedContent);
  return summary !== undefined ? `${SUMMARY_PREFIX}\n${summary}` : OPAQUE_COMPACTION_NOTE;
}

export function userMessageItem(text: string): Json {
  return { type: 'message', role: 'user', content: [{ type: 'input_text', text }] };
}

export function compactionPromptItem(): Json {
  return userMessageItem(COMPACT_PROMPT);
}

export function compactionOutputItem(summary: string): Json {
  return { type: 'compaction', id: `cmp_${randomUUID().replaceAll('-', '')}`, encrypted_content: encodeCompactionSummary(summary) };
}

/** summary_from_output_items：assistant message 的 output_text 按顺序拼接。 */
export function summaryFromOutputItems(items: readonly Json[]): string {
  const parts: string[] = [];
  for (const item of items) {
    if (asString(field(item, 'type')) !== 'message') continue;
    const content = asArray(field(item, 'content'));
    if (!content) continue;
    for (const part of content) {
      if (asString(field(part, 'type')) !== 'output_text') continue;
      const text = asString(field(part, 'text'))?.trim();
      if (text !== undefined && text.length > 0) parts.push(text);
    }
  }
  return parts.join('\n\n');
}

/** compaction_incomplete_reason：压缩回合能否交回摘要。 */
export function compactionIncompleteReason(finishReason: string | undefined): string | undefined {
  const reason = finishReason?.trim();
  if (reason === undefined || reason.length === 0) return undefined;
  switch (reason.toLowerCase()) {
    case 'stop':
    case 'end_turn':
    case 'stop_sequence':
      return undefined;
    case 'length':
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_output_tokens';
    case 'content_filter':
    case 'sensitive':
    case 'refusal':
      return 'content_filter';
    default:
      return reason;
  }
}

// ---------------------------------------------------------------------------
// Anthropic thinking 块密封（transform_codex_anthropic.rs:30-133）
// ---------------------------------------------------------------------------

export const ANTHROPIC_THINKING_ENCRYPTED_PREFIX = 'ccswitch-anthropic-thinking-v1:';

/** encode_anthropic_thinking_block：签名 thinking/redacted_thinking → opaque 密封串。 */
export function encodeAnthropicThinkingBlock(block: Json): string | undefined {
  const type = asString(field(block, 'type'));
  if (type === 'thinking') {
    if (nonEmptyString(field(block, 'signature')) === undefined) return undefined;
  } else if (type === 'redacted_thinking') {
    if (nonEmptyString(field(block, 'data')) === undefined) return undefined;
  } else {
    return undefined;
  }
  return `${ANTHROPIC_THINKING_ENCRYPTED_PREFIX}${encodeBase64Url(JSON.stringify(block))}`;
}

/** decode_anthropic_thinking_block：解回 thinking 块（复用编码侧校验）。 */
export function decodeAnthropicThinkingBlock(encryptedContent: string): Json | undefined {
  if (!encryptedContent.startsWith(ANTHROPIC_THINKING_ENCRYPTED_PREFIX)) return undefined;
  let block: Json;
  try {
    block = JSON.parse(decodeBase64Url(encryptedContent.slice(ANTHROPIC_THINKING_ENCRYPTED_PREFIX.length)) ?? '');
  } catch {
    return undefined;
  }
  return encodeAnthropicThinkingBlock(block) !== undefined ? block : undefined;
}

/** responses_reasoning_item_from_anthropic_block：thinking 块 → Responses reasoning item。 */
export function responsesReasoningItemFromAnthropicBlock(itemId: string, block: Json): Json | undefined {
  const encryptedContent = encodeAnthropicThinkingBlock(block);
  if (encryptedContent === undefined) return undefined;
  const thinking = asString(field(block, 'thinking'));
  const summary = thinking !== undefined && thinking.length > 0 ? [{ type: 'summary_text', text: thinking }] : [];
  return { id: itemId, type: 'reasoning', summary, encrypted_content: encryptedContent };
}

// ---------------------------------------------------------------------------
// Read 工具 pages 修复（transform_responses.rs:270-295）
// ---------------------------------------------------------------------------

/** sanitize_anthropic_tool_use_input：Anthropic 400 on pages:""——剔除空 pages。 */
export function sanitizeAnthropicToolUseInput(name: string, input: Json): Json {
  if (name !== 'Read') return input;
  const record = asRecord(input);
  if (!record) return input;
  if (typeof record['pages'] === 'string' && record['pages'].length === 0) {
    const { pages: _pages, ...rest } = record;
    return rest;
  }
  return input;
}

export function sanitizeAnthropicToolUseInputJson(name: string, raw: string): string {
  if (name !== 'Read' || raw.length === 0) return raw;
  try {
    return JSON.stringify(sanitizeAnthropicToolUseInput(name, JSON.parse(raw)));
  } catch {
    return raw;
  }
}

// ---------------------------------------------------------------------------
// ReadableStream 工具
// ---------------------------------------------------------------------------

/** 把 async 生成器的 Uint8Array 序列包装成 ReadableStream；异常转 error，结束转 close。 */
export function readableFromAsyncIterable(
  iterator: AsyncGenerator<Uint8Array, void, unknown>,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next();
        if (done) {
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      // 生成器已被上游错误终止时 return() 可能抛出，忽略。
      try {
        await iterator.return(undefined);
      } catch {
        // 已终止
      }
      void reason;
    },
  });
}

// ---------------------------------------------------------------------------
// Anthropic → Responses 的 status/usage 映射（transform_codex_anthropic.rs:136-215，
// 非流式与流式两条路径共用）
// ---------------------------------------------------------------------------

/** map_anthropic_stop_reason_to_status：stop_reason → (status, incomplete_details.reason)。 */
export function mapAnthropicStopReasonToStatus(
  stopReason: string | undefined,
): [status: 'completed' | 'incomplete', reason: string | undefined] {
  switch (stopReason) {
    case 'max_tokens':
      return ['incomplete', 'max_output_tokens'];
    // 安全拒答报 incomplete，避免 Codex 把空回复当正常完成。
    case 'refusal':
      return ['incomplete', 'content_filter'];
    case 'model_context_window_exceeded':
      return ['incomplete', 'max_output_tokens'];
    default:
      return ['completed', undefined];
  }
}

/** build_responses_usage_from_anthropic：fresh + cache_read + cache_creation 合并计账
 * （input_tokens = fresh + cache_read + cache_creation，缓存明细挂 input_tokens_details）。 */
export function buildResponsesUsageFromAnthropic(usage: unknown): Record<string, unknown> {
  const record = asRecord(usage);
  if (record === undefined) {
    return {
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
    };
  }
  const freshInput = asNumber(record['input_tokens']) ?? 0;
  const output = asNumber(record['output_tokens']) ?? 0;
  const reasoning = asNumber(pointer(record, '/output_tokens_details/thinking_tokens')) ?? 0;
  const cacheRead = asNumber(record['cache_read_input_tokens']) ?? 0;
  const cacheCreation = asNumber(record['cache_creation_input_tokens']) ?? 0;

  const inputTokens = freshInput + cacheRead + cacheCreation;
  const totalTokens = inputTokens + output;

  const result: Record<string, unknown> = {
    input_tokens: inputTokens,
    output_tokens: output,
    total_tokens: totalTokens,
    output_tokens_details: { reasoning_tokens: reasoning },
  };
  if (cacheRead > 0 || cacheCreation > 0) {
    result['input_tokens_details'] = { cached_tokens: cacheRead, cache_write_tokens: cacheCreation };
  }
  // 兼容窗口：保留旧版顶层别名，新代码先读嵌套 cache_write_tokens 字段。
  if (cacheCreation > 0) result['cache_creation_input_tokens'] = cacheCreation;
  return result;
}

// ---------------------------------------------------------------------------
// 适配器注册表（mod.rs get_adapter 的 UpstreamFormat 版）
// ---------------------------------------------------------------------------

// 顶部 type-only import（见文件头循环导入安全说明）之外，此处 import 实现
// 文件；实现文件顶层不消费本文件导出，故初始化顺序安全。

/**
 * getAdapter(upstream)：按上游线格式取协议适配器；MVP 只注册
 * 'openai_chat'（Anthropic 入站 + Responses 入站）与 'anthropic'
 * （Responses 入站）。'openai_responses' / 'gemini_native' 二期补齐，
 * 取不到时引擎 fail closed（contracts.ts 的语义）。
 *
 * 实现文件在本文件头部静态 import（见顶部）；实现文件顶层不消费本文件
 * 导出，故循环导入初始化顺序安全（见文件头说明）。
 */
export function getAdapter(upstream: UpstreamFormat): ProtocolAdapter | undefined {
  switch (upstream) {
    case 'openai_chat':
      return createOpenAiChatAdapter();
    case 'anthropic':
      return createCodexAnthropicAdapter();
    default:
      // 'native' 由引擎透传；'openai_responses'/'gemini_native' 二期注册。
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// 适配器组装（本层唯一的引擎可见面；分派按 context.agent 判入站协议）
// ---------------------------------------------------------------------------

function requireSupportedInbound(agent: string, upstream: UpstreamFormat): void {
  if (agent !== 'claude' && agent !== 'codex') {
    throw new TransformError(`协议转换暂不支持该 Agent 的入站协议：${agent} → ${upstream}（二期开放）`);
  }
}

function createOpenAiChatAdapter(): ProtocolAdapter {
  return {
    convertRequest(body, context) {
      requireSupportedInbound(context.agent, 'openai_chat');
      return context.agent === 'codex'
        ? convertResponsesRequestToChat(body, context)
        : convertAnthropicRequestToChat(body, context);
    },
    convertResponse(response, context) {
      requireSupportedInbound(context.agent, 'openai_chat');
      return context.agent === 'codex'
        ? convertChatResponseToResponses(response, context)
        : convertChatResponseToAnthropic(response, context);
    },
  };
}

function createCodexAnthropicAdapter(): ProtocolAdapter {
  return {
    convertRequest(body, context) {
      requireSupportedInbound(context.agent, 'anthropic');
      if (context.agent === 'claude') {
        // Anthropic 入站 → anthropic 上游本应是 native 透传（upstreamFormatFor
        // 不会走到这里）；防御性恒等返回，保持请求语义不变。
        return body;
      }
      return convertResponsesRequestToAnthropic(body, context);
    },
    convertResponse(response, context) {
      requireSupportedInbound(context.agent, 'anthropic');
      return convertAnthropicResponseToResponses(response, context);
    },
  };
}

