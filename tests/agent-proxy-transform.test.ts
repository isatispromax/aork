import { describe, expect, it } from 'vitest';
import { getAdapter } from '../plugins/agent-proxy/src/server/proxy/transform/types.js';
import type { ConversionContext, ConversionResponseInput } from '../plugins/agent-proxy/src/contracts.js';
import type { UsageSample } from '../plugins/agent-proxy/src/contracts.js';

// ---------------------------------------------------------------------------
// 进程内 SSE 工具（无网络、无定时器；分帧切点由测试显式控制）
// ---------------------------------------------------------------------------

function streamFrom(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index]!);
      index += 1;
    },
  });
}

async function readAllText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

interface SseEvent { event: string; data: Record<string, unknown> }

/** 按 \n\n 切事件帧；每帧取 event: 与 data:（data 必须是合法 JSON）。 */
function parseSse(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of text.split('\n\n')) {
    if (block.trim().length === 0) continue;
    let event = 'message';
    let data: Record<string, unknown> | undefined;
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice(7);
      else if (line.startsWith('data: ')) data = JSON.parse(line.slice(6)) as Record<string, unknown>;
    }
    expect(data, `事件帧缺 data 或 data 非 JSON：${block.slice(0, 80)}`).toBeDefined();
    events.push({ event, data: data! });
  }
  return events;
}

const encoder = new TextEncoder();
/** 按 UTF-8 字节流切成若干块（可落在多字节字符中间），模拟真实 TCP 分片。 */
function splitBytes(text: string, offsets: number[]): Uint8Array[] {
  const bytes = encoder.encode(text);
  const bounds = [0, ...offsets.filter(offset => offset > 0 && offset < bytes.length), bytes.length];
  return bounds.slice(1).map((end, index) => bytes.subarray(bounds[index]!, end));
}

function contextOf(agent: 'claude' | 'codex', providerId: string): ConversionContext {
  return { agent, providerId };
}

function jsonInput(body: unknown): ConversionResponseInput {
  return { status: 200, headers: { 'content-type': 'application/json' }, json: async () => body };
}
function streamInput(chunks: Uint8Array[]): ConversionResponseInput {
  return {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    json: async () => {
      throw new Error('流式响应没有整包 JSON');
    },
    stream: streamFrom(chunks),
  };
}

async function usageOf(promise: Promise<UsageSample | undefined>): Promise<UsageSample | undefined> {
  return await promise;
}

// ---------------------------------------------------------------------------
// openai_chat：Anthropic 入站 ↔ OpenAI Chat 上游
// ---------------------------------------------------------------------------

describe('openai_chat 适配器（Anthropic 入站 → Chat 上游）', () => {
  it('convertRequest：system 合并、tool_use/tool_result 拆分、thinking 剔除、include_usage 注入', () => {
    const adapter = getAdapter('openai_chat')!;
    const converted = adapter.convertRequest(
      {
        model: 'glm-5.3',
        max_tokens: 512,
        stream: true,
        system: 'You are helpful.',
        tool_choice: 'any',
        tools: [
          { name: 'shell', description: 'run a command', input_schema: { properties: { cmd: { type: 'string' } } } },
          { type: 'BatchTool', name: 'batch', input_schema: {} },
        ],
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'list files' }] },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'use shell' },
              { type: 'tool_use', id: 'tu_1', name: 'shell', input: { cmd: 'ls' } },
            ],
          },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: [{ type: 'text', text: 'a.txt' }] }] },
        ],
      },
      contextOf('claude', 'p1'),
    ) as Record<string, unknown>;

    const messages = converted['messages'] as Array<Record<string, unknown>>;
    expect(messages[0]).toEqual({ role: 'system', content: 'You are helpful.' });
    expect(messages[1]).toEqual({ role: 'user', content: 'list files' });
    // thinking 块不转发；tool_use 转 tool_calls；单段文本坍缩为字符串。
    expect(messages[2]).toMatchObject({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'tu_1', type: 'function', function: { name: 'shell', arguments: '{"cmd":"ls"}' } }],
    });
    // tool_result → 独立 tool 消息。
    expect(messages[3]).toEqual({ role: 'tool', tool_call_id: 'tu_1', content: 'a.txt' });
    expect(converted['max_tokens']).toBe(512);
    expect(converted['tool_choice']).toBe('required');
    // BatchTool 过滤 + cleanSchema 根 schema 补 type: object。
    const tools = converted['tools'] as Array<Record<string, unknown>>;
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ type: 'function', function: { name: 'shell', description: 'run a command' } });
    expect((tools[0]!['function'] as Record<string, unknown>)['parameters']).toMatchObject({ type: 'object' });
    // 流式请求显式声明 include_usage（否则上游默认不发 usage chunk）。
    expect(converted['stream_options']).toEqual({ include_usage: true });
  });

  it('convertResponse 非流式：reasoning_content + 内联 <think> + tool_calls → Anthropic message', async () => {
    const adapter = getAdapter('openai_chat')!;
    const converted = await adapter.convertResponse(
      jsonInput({
        id: 'chatcmpl-9',
        model: 'glm-5.3',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            reasoning_content: 'step one',
            content: '<think>inner</think>final answer',
            tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'shell', arguments: '{"cmd":"ls -l"}' } }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 30, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 5 } },
      }),
      contextOf('claude', 'p1'),
    ) as { body: Record<string, unknown>; usagePromise: Promise<UsageSample | undefined> };

    const body = converted.body;
    expect(body['type']).toBe('message');
    expect(body['stop_reason']).toBe('tool_use');
    const content = body['content'] as Array<Record<string, unknown>>;
    expect(content.map(block => block['type'])).toEqual(['thinking', 'thinking', 'text', 'tool_use']);
    expect(content[0]).toEqual({ type: 'thinking', thinking: 'step one' });
    expect(content[1]).toEqual({ type: 'thinking', thinking: 'inner' });
    expect(content[2]).toEqual({ type: 'text', text: 'final answer' });
    expect(content[3]).toMatchObject({ type: 'tool_use', id: 'tc_1', name: 'shell', input: { cmd: 'ls -l' } });
    // prompt_tokens 含缓存命中：Anthropic 口径拆三桶。
    expect(body['usage']).toEqual({ input_tokens: 25, output_tokens: 9, cache_read_input_tokens: 5 });
    // usagePromise 是引擎落库的唯一出口：原始上游口径。
    expect(await usageOf(converted.usagePromise)).toEqual({ inputTokens: 30, outputTokens: 9, cacheReadTokens: 5 });
  });

  it('convertResponse 流式：UTF-8 字节中段切分不破坏分帧，事件生命周期与 usage 完整', async () => {
    const adapter = getAdapter('openai_chat')!;
    const sseText = 'data: {"id":"c1","model":"glm-5.3","choices":[{"index":0,"delta":{"role":"assistant","content":"你好"},"finish_reason":null}]}\n\n'
      + 'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"，世界"},"finish_reason":null}]}\n\n'
      + 'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
      + 'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":5}}}\n\n'
      + 'data: [DONE]\n\n';
    // 三段字节切点：第一段落在「你」的三字节中间。
    const converted = await adapter.convertResponse(streamInput(splitBytes(sseText, [8, 40])), contextOf('claude', 'p1')) as { stream: ReadableStream<Uint8Array>; usagePromise: Promise<UsageSample | undefined> };
    const events = parseSse(await readAllText(converted.stream));

    expect(events[0]!.event).toBe('message_start');
    expect(events[0]!.data['message']).toMatchObject({ id: 'c1', model: 'glm-5.3' });
    const deltas = events.filter(item => item.event === 'content_block_delta');
    expect(deltas.map(item => (item.data['delta'] as Record<string, unknown>)['text'])).toEqual(['你好', '，世界']);
    const finalDelta = events.find(item => item.event === 'message_delta');
    // 三桶换算：input = 10 - 5 缓存命中，output 7。
    expect(finalDelta!.data['usage']).toEqual({ input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 5 });
    expect(events[events.length - 1]!.event).toBe('message_stop');
    expect(events[events.length - 1]!.data).toEqual({ type: 'message_stop' });
    // 每帧（含中途字节切分处）都重组出了合法 JSON —— 分帧未被破坏。
    expect(events.every(item => typeof item.data['type'] === 'string')).toBe(true);
    expect(await usageOf(converted.usagePromise)).toEqual({ inputTokens: 10, outputTokens: 7, cacheReadTokens: 5 });
  });
});

// ---------------------------------------------------------------------------
// anthropic：Codex Responses 入站 ↔ Anthropic 上游
// ---------------------------------------------------------------------------

describe('anthropic 适配器（Codex Responses 入站 → Anthropic 上游）', () => {
  it('convertRequest：instructions → system、input → messages、function 工具 → input_schema', () => {
    const adapter = getAdapter('anthropic')!;
    const context = contextOf('codex', 'p2');
    const converted = adapter.convertRequest(
      {
        model: 'glm-4.6',
        instructions: 'Be terse.',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'list files' }] }],
        tools: [{ type: 'function', name: 'shell', description: 'run a command', strict: false, parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } }],
        stream: true,
        max_output_tokens: 256,
      },
      context,
    ) as Record<string, unknown>;

    expect(converted['model']).toBe('glm-4.6');
    expect(converted['system']).toBe('Be terse.');
    expect(converted['max_tokens']).toBe(256);
    expect(converted['stream']).toBe(true);
    const messages = converted['messages'] as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'list files' }] });
    const tools = converted['tools'] as Array<Record<string, unknown>>;
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ name: 'shell', description: 'run a command' });
    expect(tools[0]!['input_schema']).toEqual({ type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] });
    expect(converted['thinking']).toBeUndefined();
  });

  it('convertResponse 非流式：text/tool_use → message/function_call 输出，缓存合并计账', async () => {
    const adapter = getAdapter('anthropic')!;
    const context = contextOf('codex', 'p2');
    // 先走一次请求转换注册工具上下文（adapter 的请求→响应上下文传递）。
    adapter.convertRequest(
      {
        model: 'glm-4.6',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'list files' }] }],
        tools: [{ type: 'function', name: 'shell', parameters: { type: 'object', properties: {} } }],
      },
      context,
    );
    const converted = await adapter.convertResponse(
      jsonInput({
        id: 'msg_anth_1',
        type: 'message',
        role: 'assistant',
        model: 'glm-4.6',
        content: [
          { type: 'text', text: 'here you go' },
          { type: 'tool_use', id: 'toolu_9', name: 'shell', input: { cmd: 'ls' } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 11, output_tokens: 6, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
      }),
      context,
    ) as { body: Record<string, unknown>; usagePromise: Promise<UsageSample | undefined> };

    const body = converted.body;
    expect(body['id']).toBe('resp_msg_anth_1');
    expect(body['object']).toBe('response');
    expect(body['status']).toBe('completed');
    const output = body['output'] as Array<Record<string, unknown>>;
    expect(output).toHaveLength(2);
    expect(output[0]).toMatchObject({ type: 'message', role: 'assistant', status: 'completed' });
    expect((output[0]!['content'] as Array<Record<string, unknown>>)[0]).toEqual({ type: 'output_text', text: 'here you go', annotations: [] });
    expect(output[1]).toMatchObject({
      type: 'function_call',
      status: 'completed',
      call_id: 'toolu_9',
      name: 'shell',
      arguments: '{"cmd":"ls"}',
    });
    // fresh + cache_read + cache_creation 合并计账，缓存明细挂 input_tokens_details。
    expect(body['usage']).toMatchObject({
      input_tokens: 16,
      output_tokens: 6,
      total_tokens: 22,
      input_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 },
    });
    // usagePromise 保持上游 Anthropic 口径（三桶）。
    expect(await usageOf(converted.usagePromise)).toEqual({ inputTokens: 11, outputTokens: 6, cacheReadTokens: 3, cacheCreationTokens: 2 });
  });

  it('convertResponse 流式：Anthropic SSE → Responses SSE 生命周期，字节中段切分不破坏分帧', async () => {
    const adapter = getAdapter('anthropic')!;
    const context = contextOf('codex', 'p2');
    const sseText = 'event: message_start\n'
      + `data: {"type":"message_start","message":{"id":"msg_s2","type":"message","role":"assistant","model":"glm-4.6","usage":{"input_tokens":10}}}\n\n`
      + 'event: content_block_start\n'
      + `data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n`
      + 'event: content_block_delta\n'
      + `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好`;
    const sseText2 = '，世界"}}\n\n'
      + 'event: content_block_stop\n'
      + `data: {"type":"content_block_stop","index":0}\n\n`
      + 'event: message_delta\n'
      + `data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\n\n`
      + 'event: message_stop\n'
      + `data: {"type":"message_stop"}\n\n`;
    const converted = await adapter.convertResponse(
      streamInput([...splitBytes(sseText, [30]), ...splitBytes(sseText2, [12])]),
      context,
    ) as { stream: ReadableStream<Uint8Array>; usagePromise: Promise<UsageSample | undefined> };
    const events = parseSse(await readAllText(converted.stream));

    expect(events[0]!.event).toBe('response.created');
    const textDeltas = events.filter(item => item.event === 'response.output_text.delta');
    // 上游两个 text_delta 在 Responses 侧被合并成一个增量（状态机按块缓冲）；
    // 断言拼接文本逐字节一致即可，不锁增量粒度。
    expect(textDeltas.map(item => item.data['delta']).join('')).toBe('你好，世界');
    expect(textDeltas.length).toBeGreaterThanOrEqual(1);
    const completed = events[events.length - 1]!;
    expect(completed.event).toBe('response.completed');
    const responsePayload = completed.data['response'] as Record<string, unknown>;
    expect(responsePayload['status']).toBe('completed');
    expect(responsePayload['usage']).toMatchObject({ input_tokens: 10, output_tokens: 7, total_tokens: 17 });
    expect(await usageOf(converted.usagePromise)).toEqual({ inputTokens: 10, outputTokens: 7 });
  });
});
