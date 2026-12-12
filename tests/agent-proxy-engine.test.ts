import { describe, expect, it, vi } from 'vitest';
import { PROXY_AUTH_PLACEHOLDER } from '../plugins/agent-proxy/src/contracts.js';
import type { Provider } from '../plugins/agent-proxy/src/shared/types.js';
import { fetchModels } from '../plugins/agent-proxy/src/server/modelFetch.js';
import { LOOPBACK_PROBE_HEADER } from '../plugins/agent-proxy/src/server/proxy/server.js';
import { fetchViaUpstream } from '../plugins/agent-proxy/src/server/proxy/upstream.js';
import { startFakeUpstream, startTestEngine, type CapturedRequest, type FakeUpstream, type TestEngine, type TestEngineOptions } from './fixtures/agent-proxy-engine.js';
import type { ServerResponse } from 'node:http';

/** 每个用例一套（假上游 + 引擎实例）：动态端口、互不共享状态、finally 必关。 */
async function withFixture<T>(
  options: {
    agent?: TestEngineOptions['agent'];
    provider: (upstreamPort: number) => Provider;
    responder: (request: CapturedRequest, res: ServerResponse) => void | Promise<void>;
    engine?: Partial<Pick<TestEngineOptions, 'apiKeyRef' | 'apiKey' | 'settings' | 'failoverQueue'>>;
    workspaceId?: string;
  },
  run: (upstream: FakeUpstream, engine: TestEngine) => Promise<T>,
): Promise<T> {
  const upstream = await startFakeUpstream(options.responder);
  let engine: TestEngine | undefined;
  try {
    engine = await startTestEngine({
      workspaceId: options.workspaceId ?? '00000000-0000-4000-8000-000000000001',
      agent: options.agent ?? 'claude',
      provider: options.provider(upstream.port),
      ...(options.engine ?? {}),
    });
    return await run(upstream, engine);
  } finally {
    if (engine !== undefined) await engine.close();
    await upstream.close();
  }
}

const claudeNativeProvider = (upstreamPort: number): Provider => ({
  id: 'claude-relay',
  name: 'Claude 中转',
  settingsConfig: { env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstreamPort}` } },
  meta: { apiFormat: 'anthropic' },
  apiKeyRef: 'ref-claude-1',
});

const codexAnthropicProvider = (upstreamPort: number): Provider => ({
  id: 'codex-relay',
  name: 'Codex Anthropic 中转',
  settingsConfig: {
    auth: {},
    config: `model_provider = "custom"\n\n[model_providers.custom]\nname = "custom"\nbase_url = "http://127.0.0.1:${upstreamPort}"\n`,
  },
  // codex → anthropic 上游的认证字段由 meta.apiKeyField 决定（auth.ts，
  // cc-switch codex.rs extract_auth）：默认 AUTH_TOKEN → Bearer，
  // 选 ANTHROPIC_API_KEY → x-api-key。此 fixture 走 x-api-key 分支。
  meta: { apiFormat: 'anthropic', apiKeyField: 'ANTHROPIC_API_KEY' },
  apiKeyRef: 'ref-codex-1',
});

const claudeChatProvider = (upstreamPort: number): Provider => ({
  id: 'openai-relay',
  name: 'OpenAI 兼容中转',
  settingsConfig: { env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstreamPort}` } },
  meta: { apiFormat: 'openai_chat' },
  apiKeyRef: 'ref-chat-1',
});

function anthropicMessageResponse(): string {
  return JSON.stringify({
    id: 'msg_upstream_1',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: ' pong' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 5, output_tokens: 2 },
  });
}

/** 上游捕获头里绝不出现占位符（禁发红线；无论实现把校验放在入站还是出站）。 */
function expectNoPlaceholderOutbound(request: CapturedRequest | undefined): void {
  expect(request, '上游应收到请求').toBeDefined();
  for (const [name, value] of Object.entries(request!.headers)) {
    expect(value, `请求头 ${name} 携带了占位符`).not.toContain(PROXY_AUTH_PLACEHOLDER);
  }
}

describe('agent-proxy 本地代理引擎核心转发', () => {
  it('fetches Anthropic and Gemini model catalogs with their native endpoints and headers', async () => {
    const anthropicKey = 'fixture-anthropic-key';
    const geminiKey = 'fixture-gemini-key';
    const upstream = await startFakeUpstream(({ path }, response) => {
      const body = path === '/v1/models' ? {
        data: [{ id: 'claude-fixture', owned_by: 'Anthropic' }, { id: `echo-${anthropicKey}` }],
      } : {
        models: [{ name: 'models/gemini-prefixed' }, { name: 'gemini-bare' }],
      };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
    try {
      const baseUrl = `http://127.0.0.1:${upstream.port}`;
      expect(await fetchModels({ baseUrl, apiKey: anthropicKey, apiFormat: 'anthropic-messages' }))
        .toEqual([{ id: 'claude-fixture', ownedBy: 'Anthropic' }]);
      expect(await fetchModels({ baseUrl: `${baseUrl}/v1beta/`, apiKey: geminiKey, apiFormat: 'google-generative-ai' }))
        .toEqual([{ id: 'gemini-bare', ownedBy: null }, { id: 'gemini-prefixed', ownedBy: null }]);
      expect(upstream.requests).toMatchObject([
        { method: 'GET', path: '/v1/models', headers: { 'x-api-key': anthropicKey, 'anthropic-version': '2023-06-01' } },
        { method: 'GET', path: '/v1beta/models?pageSize=1000', headers: { 'x-goog-api-key': geminiKey } },
      ]);
    } finally {
      await upstream.close();
    }
  });

  it('preserves model-fetch headers on same-origin redirects and strips them across origins', async () => {
    const destination = await startFakeUpstream((_request, response) => {
      response.end('models');
    });
    let supplier: FakeUpstream | undefined;
    try {
      supplier = await startFakeUpstream(({ path }, response) => {
        const location = path === '/start' ? '/same-origin' : `http://127.0.0.1:${destination.port}/v1/models`;
        response.writeHead(302, { location }).end();
      });
      const headers = { Authorization: 'Bearer fixture-token', 'X-Supplier-Key': 'fixture-api-key' };
      const result = await fetchViaUpstream(undefined, `http://127.0.0.1:${supplier.port}/start`, {
        headers,
        signal: AbortSignal.timeout(5_000),
      });
      expect(result.status).toBe(200);
      expect(await result.text()).toBe('models');
      const supplierHeaders = { authorization: headers.Authorization, 'x-supplier-key': headers['X-Supplier-Key'] };
      expect(supplier.requests).toMatchObject([
        { path: '/start', headers: supplierHeaders },
        { path: '/same-origin', headers: supplierHeaders },
      ]);
      expect(destination.requests).toMatchObject([{ path: '/v1/models' }]);
      expect(destination.requests[0]!.headers).not.toHaveProperty('authorization');
      expect(destination.requests[0]!.headers).not.toHaveProperty('x-supplier-key');
    } finally {
      await Promise.all([supplier?.close(), destination.close()]);
    }
  });

  it('native 透传：客户端无凭据头时在末尾注入真凭据，anthropic-version 缺省补齐并落库请求日志', async () => {
    await withFixture(
      {
        provider: claudeNativeProvider,
        responder: (_request, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(anthropicMessageResponse());
        },
        engine: { apiKeyRef: 'ref-claude-1', apiKey: 'sk-real-claude-key' },
      },
      async (upstream, engine) => {
        const response = await fetch(`http://127.0.0.1:${engine.port}/b/${engine.bindingId}/claude/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'anthropic-version': '2023-01-01' },
          body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 64, stream: false, messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }] }),
        });
        expect(response.status).toBe(200);
        const clientBody = await response.json() as Record<string, unknown>;
        expect(clientBody['type']).toBe('message');

        expect(upstream.requests).toHaveLength(1);
        const seen = upstream.requests[0]!;
        expect(seen.method).toBe('POST');
        expect(seen.path).toBe('/v1/messages');
        // 真凭据注入 + 客户端原值保留。
        expect(seen.headers['x-api-key']).toBe('sk-real-claude-key');
        expect(seen.headers['authorization']).toBeUndefined();
        expect(seen.headers['anthropic-version']).toBe('2023-01-01');
        expectNoPlaceholderOutbound(seen);
        expect(engine.credentialCalls).toEqual([{ providerId: 'claude-relay', apiKeyRef: 'ref-claude-1' }]);

        // 请求日志（usagePromise → onRequestLog）：非流式整包用量。
        await vi.waitFor(() => expect(engine.logs).toHaveLength(1));
        const record = engine.logs[0]!;
        expect(record.agent).toBe('claude');
        expect(record.providerId).toBe('claude-relay');
        expect(record.bindingId).toBe(engine.bindingId);
        expect(record.model).toBe('claude-sonnet-4-5');
        expect(record.statusCode).toBe(200);
        expect(record.isStreaming).toBe(false);
        expect(record.inputTokens).toBe(5);
        expect(record.outputTokens).toBe(2);
      },
    );
  });

  it('route 客户端携带 PROXY_MANAGED 占位符鉴权头时应原位替换为真凭据', async () => {
    // 契约：route 态启动注入 ANTHROPIC_AUTH_TOKEN = PROXY_MANAGED（tests/
    // agent-proxy-launch-overrides.test.ts 的回归闸门），因此正常 route 流量的鉴权头
    // 就携带占位符，引擎应把它原位替换成真凭据（auth.ts 的原位替换段正是为此而写；
    // findProxyPlaceholder 的出处语义 headers.rs:151-187 只对托管账号上游的**出站**
    // 残留占位符 fail closed，普通上游从不因此拒绝——曾把校验放在入站头导致标准
    // route 请求 401 且永不出站，修复后本用例由 it.fails 转正）。
    await withFixture(
      {
        provider: claudeNativeProvider,
        responder: (_request, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(anthropicMessageResponse());
        },
        engine: { apiKeyRef: 'ref-claude-1', apiKey: 'sk-real-claude-key' },
      },
      async (upstream, engine) => {
        const response = await fetch(`http://127.0.0.1:${engine.port}/b/${engine.bindingId}/claude/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${PROXY_AUTH_PLACEHOLDER}`, 'x-api-key': PROXY_AUTH_PLACEHOLDER },
          body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 64, stream: false, messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }] }),
        });
        expect(response.status).toBe(200);
        expect(upstream.requests).toHaveLength(1);
        const seen = upstream.requests[0]!;
        expect(seen.headers['x-api-key']).toBe('sk-real-claude-key');
        expectNoPlaceholderOutbound(seen);
      },
    );
  });

  it('codex → anthropic 供应商：指纹头全剥离、上游 URL 改写 /v1/messages、出站强制 identity', async () => {
    await withFixture(
      {
        agent: 'codex',
        provider: codexAnthropicProvider,
        responder: (_request, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: 'msg_anthropic',
            type: 'message',
            role: 'assistant',
            model: 'test-model',
            content: [{ type: 'text', text: 'hello from anthropic' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 9, output_tokens: 4 },
          }));
        },
        engine: { apiKeyRef: 'ref-codex-1', apiKey: 'sk-real-codex-key' },
      },
      async (upstream, engine) => {
        const response = await fetch(`http://127.0.0.1:${engine.port}/b/${engine.bindingId}/codex/v1/responses`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            originator: 'codex_cli_rs',
            session_id: 'sess-123',
            'x-stainless-os': 'Linux',
            'x-codex-internal': 'leak-me',
            'chatgpt-account-id': 'acct-9',
            'openai-beta': 'responses=v1',
            authorization: 'Bearer stale-client-token',
          },
          body: JSON.stringify({
            model: 'test-model',
            instructions: 'You are helpful.',
            input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
            stream: true,
            max_output_tokens: 512,
          }),
        });
        expect(response.status).toBe(200);
        const clientBody = await response.json() as Record<string, unknown>;
        expect(clientBody['object']).toBe('response');
        expect(clientBody['status']).toBe('completed');
        const output = clientBody['output'] as Array<Record<string, unknown>>;
        expect(output[0]!['type']).toBe('message');
        const content = output[0]!['content'] as Array<Record<string, unknown>>;
        expect(content[0]!['text']).toBe('hello from anthropic');

        expect(upstream.requests).toHaveLength(1);
        const seen = upstream.requests[0]!;
        // codex Responses 入站 → anthropic 上游：路径改写为 /v1/messages。
        expect(seen.path).toBe('/v1/messages');
        // 指纹头全剥离（codexResponsesToAnthropic 分支，contracts.ts shouldStrip…）。
        for (const stripped of ['originator', 'session_id', 'x-stainless-os', 'x-codex-internal', 'chatgpt-account-id', 'openai-beta']) {
          expect(seen.headers[stripped], `${stripped} 不应出站`).toBeUndefined();
        }
        // codex + anthropic 上游按 meta.apiKeyField 选头（ANTHROPIC_API_KEY → x-api-key）；
        // 转换路径强制 identity 编码。
        expect(seen.headers['x-api-key']).toBe('sk-real-codex-key');
        expect(seen.headers['accept-encoding']).toBe('identity');
        expectNoPlaceholderOutbound(seen);
        // 请求体已转换成 Anthropic Messages 形态。
        const upstreamBody = JSON.parse(seen.bodyText) as Record<string, unknown>;
        expect(upstreamBody['model']).toBe('test-model');
        expect(upstreamBody['system']).toBe('You are helpful.');
        expect(upstreamBody['max_tokens']).toBe(512);
        const messages = upstreamBody['messages'] as Array<Record<string, unknown>>;
        expect(messages[0]!['role']).toBe('user');
      },
    );
  });

  it('native SSE 透传：跨 write 的分帧字节原样送达客户端，用量旁路不破坏响应', async () => {
    const firstChunk = 'event: message_start\n'
      + `data: {"type":"message_start","message":{"id":"msg_sse","usage":{"input_tokens":12,"cache_read_input_tokens":3}}}\n\n`
      + 'event: content_block_delta\n'
      + `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好`;
    const secondChunk = '，世界"}}\n\n'
      + 'event: message_delta\n'
      + `data: {"type":"message_delta","usage":{"output_tokens":34}}\n\n`
      + 'event: message_stop\n'
      + `data: {"type":"message_stop"}\n\n`;
    await withFixture(
      {
        provider: claudeNativeProvider,
        responder: (_request, res) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(firstChunk); // 故意在一个 data 行中间截断
          res.write(secondChunk);
          res.end();
        },
        engine: { apiKeyRef: 'ref-claude-1', apiKey: 'sk-real-claude-key' },
      },
      async (upstream, engine) => {
        const response = await fetch(`http://127.0.0.1:${engine.port}/b/${engine.bindingId}/claude/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 64, stream: true, messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }] }),
        });
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('text/event-stream');
        const text = await response.text();
        // 透传不重组分帧：客户端收到的字节与上游写出的字节完全一致（含截断点）。
        expect(text).toBe(firstChunk + secondChunk);
        // 每个事件帧的 data 行都是合法 JSON。
        const dataLines = text.split('\n').filter(line => line.startsWith('data: '));
        expect(dataLines.length).toBeGreaterThanOrEqual(4);
        for (const line of dataLines) expect(() => JSON.parse(line.slice(6))).not.toThrow();

        // 用量旁路：message_start + message_delta 的 usage 合成进请求日志。
        await vi.waitFor(() => expect(engine.logs).toHaveLength(1));
        const record = engine.logs[0]!;
        expect(record.isStreaming).toBe(true);
        expect(record.inputTokens).toBe(12);
        expect(record.cacheReadTokens).toBe(3);
        expect(record.outputTokens).toBe(34);
        expect(record.firstTokenMs).toBeTypeOf('number');
        expect(upstream.requests).toHaveLength(1);
      },
    );
  });

  it('openai_chat 供应商经适配器转换：URL 改写 /v1/chat/completions、Bearer 策略、响应回转 Anthropic', async () => {
    await withFixture(
      {
        provider: claudeChatProvider,
        responder: (_request, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion',
            model: 'glm-5.3',
            choices: [{ index: 0, message: { role: 'assistant', content: '你好，世界' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 20, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } },
          }));
        },
        engine: { apiKeyRef: 'ref-chat-1', apiKey: 'sk-real-chat-key' },
      },
      async (upstream, engine) => {
        const response = await fetch(`http://127.0.0.1:${engine.port}/b/${engine.bindingId}/claude/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'glm-5.3',
            max_tokens: 128,
            stream: false,
            system: 'You are a helpful assistant.',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          }),
        });
        expect(response.status).toBe(200);
        const clientBody = await response.json() as Record<string, unknown>;
        // Chat 上游响应已回转 Anthropic Messages 形态。
        expect(clientBody['type']).toBe('message');
        expect(clientBody['stop_reason']).toBe('end_turn');
        const content = clientBody['content'] as Array<Record<string, unknown>>;
        expect(content).toEqual([{ type: 'text', text: '你好，世界' }]);
        const usage = clientBody['usage'] as Record<string, number>;
        expect(usage['input_tokens']).toBe(16); // 20 - 4 缓存命中
        expect(usage['output_tokens']).toBe(5);
        expect(usage['cache_read_input_tokens']).toBe(4);

        const seen = upstream.requests[0]!;
        // 端点透传语义（claude.rs build_url：OpenRouter 已有 Claude Code 兼容接口，
        // 默认直接透传 endpoint，不做 /v1/messages → /v1/chat/completions 改写）；
        // apiFormat=openai_chat 的选择体现在请求体转换与 Bearer 策略上。
        expect(seen.path).toBe('/v1/messages');
        // Anthropic 请求已转换成 Chat 形态（system 合并为消息）。
        const upstreamBody = JSON.parse(seen.bodyText) as Record<string, unknown>;
        const messages = upstreamBody['messages'] as Array<Record<string, unknown>>;
        expect(messages[0]).toEqual({ role: 'system', content: 'You are a helpful assistant.' });
        expect(messages[1]).toEqual({ role: 'user', content: 'hi' });
        expect(upstreamBody['max_tokens']).toBe(128);
        // OpenAI Chat 协议只认 Bearer；转换路径强制 identity 编码。
        expect(seen.headers['authorization']).toBe('Bearer sk-real-chat-key');
        expect(seen.headers['x-api-key']).toBeUndefined();
        expect(seen.headers['accept-encoding']).toBe('identity');

        await vi.waitFor(() => expect(engine.logs).toHaveLength(1));
        const record = engine.logs[0]!;
        // 日志里的用量是上游原始口径（parser.parseOpenAiResponse：inputTokens =
        // prompt_tokens 含缓存命中；缓存命中单列 cacheReadTokens）。
        expect(record.inputTokens).toBe(20);
        expect(record.outputTokens).toBe(5);
        expect(record.cacheReadTokens).toBe(4);
      },
    );
  });

  it('凭据托管解出占位符即 fail closed：401 且请求不出站', async () => {
    await withFixture(
      {
        provider: claudeNativeProvider,
        responder: (_request, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(anthropicMessageResponse());
        },
        engine: { apiKeyRef: 'ref-claude-1', apiKey: PROXY_AUTH_PLACEHOLDER },
      },
      async (upstream, engine) => {
        const response = await fetch(`http://127.0.0.1:${engine.port}/b/${engine.bindingId}/claude/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 64, messages: [{ role: 'user', content: 'ping' }] }),
        });
        expect(response.status).toBe(401);
        const body = await response.json() as { error: { type: string; message: string } };
        expect(body.error.type).toBe('authentication_error');
        expect(body.error.message).toContain(PROXY_AUTH_PLACEHOLDER);
        expect(upstream.requests).toHaveLength(0);
      },
    );
  });

  it('引擎面路由：/health 回显探针 nonce，未知路由与未知绑定 404', async () => {
    await withFixture(
      {
        provider: claudeNativeProvider,
        responder: (_request, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(anthropicMessageResponse());
        },
        engine: { apiKeyRef: 'ref-claude-1', apiKey: 'sk-real-claude-key' },
      },
      async (_upstream, engine) => {
        const nonce = 'probe-nonce-123';
        const health = await fetch(`http://127.0.0.1:${engine.port}/health`, { headers: { [LOOPBACK_PROBE_HEADER]: nonce } });
        expect(health.status).toBe(200);
        expect(health.headers.get(LOOPBACK_PROBE_HEADER)).toBe(nonce);
        const healthBody = await health.json() as { status: string };
        expect(healthBody.status).toBe('healthy');

        const unknownRoute = await fetch(`http://127.0.0.1:${engine.port}/nope`);
        expect(unknownRoute.status).toBe(404);
        const unknownBinding = await fetch(`http://127.0.0.1:${engine.port}/b/deadbeef0000/claude/v1/messages`, { method: 'POST', body: '{}' });
        expect(unknownBinding.status).toBe(404);
        const unknownAgent = await fetch(`http://127.0.0.1:${engine.port}/b/${engine.bindingId}/other/v1/messages`, { method: 'POST', body: '{}' });
        expect(unknownAgent.status).toBe(404);
      },
    );
  });
});
