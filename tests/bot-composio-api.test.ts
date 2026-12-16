import { afterEach, expect, test, vi } from 'vitest';
import { composioCall, composioList } from '../plugins/bots/src/composio-api.js';

const url = 'https://backend.composio.dev/tool_router/abc-123_xyz/mcp';
const token = 'mock-project-key';
const signal = new AbortController().signal;
const sessionId = 'transport-session-1';
const tool = { name: 'NOTES_READ', description: '读取笔记', inputSchema: { type: 'object', properties: {} } };
const rpc = (id: number, result: unknown) => ({ jsonrpc: '2.0', id, result });
const list = () => composioList(url, token, signal);
const call = (abort = signal) => composioCall(url, token, tool.name, { folder: '进度' }, abort);
afterEach(() => { vi.unstubAllGlobals(); });

function transport() {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json(rpc(1, { protocolVersion: '2025-06-18', capabilities: { tools: {} } }),
      { headers: { 'mcp-session-id': sessionId } }))
    .mockResolvedValueOnce(new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

test('only an exact project session URL and valid arguments admit a request', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  for (const target of [
    'http:' + url.slice(6), url + '#x', url + '/', url + '?a=1', url.replace('abc-', '%2F'),
    url.replace('.dev/', '.dev.bad.test/'), url.replace('backend.', 'user:pass@backend.'),
    url.replace('abc-', '../'), url.replace('tool_router', 'api/v3.1'), url.replace('.dev/', '.dev:8443/'),
  ]) await expect(composioList(target, token, signal)).rejects.toMatchObject({ code: 'BOT_COMPOSIO_CONFIG' });
  for (const key of ['', 'key\r\nother: value']) await expect(composioList(url, key, signal)).rejects.toThrow();
  await expect(composioCall(url, token, 'tools/call', {}, signal)).rejects.toThrow();
  await expect(composioCall(url, token, tool.name, { text: 'a'.repeat(400_000) }, signal)).rejects.toThrow();
  await expect(call(AbortSignal.abort())).rejects.toMatchObject({ code: 'BOT_COMPOSIO_ABORTED' });
  expect(fetcher).not.toHaveBeenCalled();
});

test('lists all pages on the negotiated session, with the key only in x-api-key and no cookies or redirects', async () => {
  const fetcher = transport()
    .mockResolvedValueOnce(Response.json(rpc(2, { tools: [{ ...tool, _meta: { private: true } }], nextCursor: 'next' })))
    .mockResolvedValueOnce(Response.json(rpc(3, { tools: [{ name: 'NOTES_LIST', inputSchema: { type: 'object' } }] })));
  expect(await list()).toEqual([tool, { name: 'NOTES_LIST', description: '', inputSchema: { type: 'object' } }]);
  const requests = fetcher.mock.calls.map(([endpoint, options]) => {
    expect(endpoint).toBe(url);
    expect(options).toMatchObject({
      method: 'POST', credentials: 'omit', redirect: 'error',
      headers: { 'x-api-key': token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    });
    expect(options.body).not.toContain(token);
    return JSON.parse(options.body);
  });
  expect(requests).toMatchObject([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'Aork' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/list', params: { cursor: 'next' } },
  ]);
  expect(requests[1]).not.toHaveProperty('id');
  expect(fetcher.mock.calls[0]![1].headers).not.toHaveProperty('mcp-session-id');
  for (const [, options] of fetcher.mock.calls.slice(1)) {
    expect(options.headers).toMatchObject({ 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-06-18' });
  }
});

test('accepts a split UTF-8 SSE result, skips notifications and immediately closes an open stream', async () => {
  const value = { content: [{ type: 'text', text: '测试进度' }], structuredContent: { count: 2 } };
  const frame = ': keepalive\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n'
    + 'event: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":2,"result":' + JSON.stringify(value) + '}\r\n\r\n';
  const cancel = vi.fn();
  const stream = new ReadableStream({
    start(controller) { for (const byte of Buffer.from(frame)) controller.enqueue(Uint8Array.of(byte)); },
    cancel,
  });
  const fetcher = transport().mockResolvedValueOnce(new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } }));
  expect(await call()).toEqual(value);
  expect(cancel).toHaveBeenCalledOnce();
  expect(JSON.parse(fetcher.mock.calls[2]![1].body)).toEqual({
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool.name, arguments: { folder: '进度' } },
  });
});

test('never retries or discloses a credential after an uncertain or invalid call', async () => {
  const secret = [url, token, sessionId].join(' ');
  for (const response of [
    new Error(secret), Response.redirect('https://outside.test/'), new Response(secret, { status: 403 }),
    Response.json({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: secret } }),
    Response.json(rpc(8, { content: [] })), Response.json(rpc(2, { isError: true, content: [] })),
    ...[token, sessionId, url].map(text => Response.json(rpc(2, { content: [{ type: 'text', text }] }))),
  ]) {
    const fetcher = transport();
    if (response instanceof Error) fetcher.mockRejectedValueOnce(response);
    else fetcher.mockResolvedValueOnce(response);
    await expect(call()).rejects.toMatchObject({ code: expect.stringMatching(/^BOT_COMPOSIO_/),
      message: expect.not.stringMatching(/backend\.composio|mock-project-key|transport-session-1/) });
    expect(fetcher).toHaveBeenCalledTimes(3);
  }
});

test('rejects duplicate names, looping cursors, unbounded payloads and echoed secrets in discovery', async () => {
  transport().mockResolvedValueOnce(Response.json(rpc(2, { tools: [tool, tool] })));
  await expect(list()).rejects.toThrow();
  const fetcher = transport()
    .mockResolvedValueOnce(Response.json(rpc(2, { tools: [], nextCursor: 'same' })))
    .mockResolvedValueOnce(Response.json(rpc(3, { tools: [], nextCursor: 'same' })));
  await expect(list()).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(4);
  transport().mockResolvedValueOnce(Response.json(rpc(2, { tools: [{ ...tool, description: token }] })));
  await expect(list()).rejects.toMatchObject({ code: 'BOT_COMPOSIO_RESPONSE' });
  transport().mockResolvedValueOnce(Response.json(rpc(2, { tools: [{ ...tool, description: '大'.repeat(750_000) }] })));
  await expect(list()).rejects.toMatchObject({ code: 'BOT_COMPOSIO_LIMIT' });
});

test('revocation interrupts an in-flight response and releases the reader', async () => {
  const abort = new AbortController();
  const cancel = vi.fn();
  const stream = new ReadableStream({ pull() { abort.abort(); }, cancel }, { highWaterMark: 0 });
  transport().mockResolvedValueOnce(new Response(stream, { headers: { 'content-type': 'application/json' } }));
  await expect(call(abort.signal)).rejects.toMatchObject({ code: 'BOT_COMPOSIO_ABORTED' });
  expect(cancel).toHaveBeenCalledOnce();
});
