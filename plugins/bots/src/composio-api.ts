import { TOOL_LIMITS } from '@aork/contracts/tools';
import { AorkError, SDK_VERSION } from '@aork/sdk';
import { z } from 'zod';

// Only an owner-provided Composio session may receive the project key.
export const composioSessionUrl = /^https:\/\/backend\.composio\.dev\/tool_router\/([\w-]+)\/mcp$/;
export const composioOperation = /^[A-Za-z0-9._-]{1,128}$/;
const versions = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
const object = z.record(z.string(), z.unknown());
const tool = z.object({
  name: z.string().regex(composioOperation), description: z.string().default(''),
  inputSchema: object.refine(schema => schema.type === 'object'),
});
const page = z.object({ tools: z.array(tool).max(512), nextCursor: z.string().max(4096).nullish() });
const envelope = z.object({ jsonrpc: z.literal('2.0'), id: z.number(), result: object, error: z.never().optional() });
class Failure extends AorkError {}
const invalid = () => new Failure('BOT_COMPOSIO_RESPONSE', 'Composio 返回的内容不可用，请检查会话和工具设置。', 502);
const tooLarge = () => new Failure('BOT_COMPOSIO_LIMIT', 'Composio 返回的内容过大，请缩小范围。', 502);

/** Streamable HTTP may keep sending notifications after the matching response. End
 * the read at that event, counting decoded body bytes even for chunked responses. */
async function reply(response: Response, id: number, signal: AbortSignal, charge: (bytes: number) => void) {
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (!response.body || (type !== 'application/json' && type !== 'text/event-stream')) throw invalid();
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let line = '', cr = false;
  const data: string[] = [];
  function message(text: string) {
    const raw = JSON.parse(text);
    if (type === 'text/event-stream' && raw?.id === undefined && typeof raw?.method === 'string') return;
    const rpc = envelope.parse(raw);
    if (rpc.id !== id) throw invalid();
    return rpc.result;
  }
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      charge(value.byteLength);
      const chunk = decoder.decode(value, { stream: true });
      if (type === 'application/json') { line += chunk; continue; }
      let start = 0;
      for (const match of chunk.matchAll(/[\r\n]/g)) {
        const skip = cr && match.index === start && match[0] === '\n';
        cr = match[0] === '\r';
        line += chunk.slice(start, match.index);
        start = match.index + 1;
        if (skip) continue;
        if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        if (!line && data.length) {
          const text = data.join('\n');
          data.length = 0;
          const result = text && message(text);
          if (result) return result;
        }
        line = '';
      }
      line += chunk.slice(start);
      if (line.length) cr = false;
    }
    if (type === 'application/json') return message(line + decoder.decode())!;
    throw invalid();
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

type Request = (method: 'tools/list' | 'tools/call', params: object) => Promise<Record<string, unknown>>;
async function session<T>(url: string, token: string, caller: AbortSignal, work: (request: Request) => Promise<T>) {
  if (typeof url !== 'string' || url.length > 2048 || !composioSessionUrl.test(url)
      || typeof token !== 'string' || !/^[!-~]{1,4096}$/.test(token))
    throw new Failure('BOT_COMPOSIO_CONFIG', '请检查 Composio 会话地址和项目密钥。');
  const signal = AbortSignal.any([caller, AbortSignal.timeout(15_000)]);
  const headers: Record<string, string> = {
    accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'x-api-key': token,
  };
  let sequence = 0, remaining = 2 * 1024 * 1024;
  async function send(method: string, params: object) {
    signal.throwIfAborted();
    const notify = method === 'notifications/initialized';
    const id = notify ? undefined : ++sequence;
    const response = await fetch(url, {
      method: 'POST', headers: { ...headers }, credentials: 'omit', redirect: 'error', signal,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    if (!response.ok || response.redirected || !id) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 401 || response.status === 403)
        throw new Failure('BOT_COMPOSIO_AUTH', 'Composio 拒绝访问，请检查项目密钥和权限。', 403);
      if (!response.ok || response.redirected) throw invalid();
      return {};
    }
    try {
      const result = await reply(response, id, signal, bytes => {
        remaining -= bytes;
        if (remaining < 0) throw tooLarge();
      });
      if (method === 'initialize') {
        const sessionId = response.headers.get('mcp-session-id');
        if (sessionId !== null) headers['mcp-session-id'] = z.string().regex(/^[!-~]{1,1024}$/).parse(sessionId);
        headers['mcp-protocol-version'] = z.enum(versions).parse(result.protocolVersion);
      }
      return result;
    } finally {
      if (!response.body?.locked) void response.body?.cancel().catch(() => undefined);
    }
  }
  try {
    await send('initialize', { protocolVersion: versions[0], capabilities: {}, clientInfo: { name: 'Aork', version: SDK_VERSION } });
    await send('notifications/initialized', {});
    const result = await work(send);
    signal.throwIfAborted();
    // Neither raw transport errors nor credentials echoed by an upstream tool belong in an Agent response.
    const encoded = JSON.stringify(result);
    if ([token, url, headers['mcp-session-id']].some(value => value && encoded.includes(JSON.stringify(value).slice(1, -1))))
      throw invalid();
    return result;
  } catch (error) {
    if (signal.aborted) throw new Failure('BOT_COMPOSIO_ABORTED', 'Composio 请求已取消或超时。', 504);
    if (error instanceof Failure) throw error;
    throw invalid();
  }
}

export async function composioList(url: string, token: string, signal: AbortSignal): Promise<z.infer<typeof tool>[]> {
  return session(url, token, signal, async request => {
    const tools = new Map<string, z.infer<typeof tool>>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const result = page.parse(await request('tools/list', { cursor }));
      for (const entry of result.tools) {
        if (tools.has(entry.name)) throw invalid();
        if (tools.size === 512) throw tooLarge();
        tools.set(entry.name, entry);
      }
      if (!result.nextCursor) return [...tools.values()];
      cursor = result.nextCursor;
      if (seen.has(cursor)) throw invalid();
      seen.add(cursor);
    }
    throw tooLarge();
  });
}

/** A write may already have reached the provider on transport failure. Never retry. */
export async function composioCall(url: string, token: string, operation: string, args: Record<string, unknown>,
  signal: AbortSignal): Promise<unknown> {
  if (!composioOperation.test(operation) || !object.safeParse(args).success)
    throw new Failure('BOT_COMPOSIO_ARGUMENTS', '请检查工具名称和参数。');
  let params;
  try {
    const encoded = JSON.stringify({ name: operation, arguments: args });
    if (Buffer.byteLength(encoded) > TOOL_LIMITS.argumentBytes) throw tooLarge();
    params = JSON.parse(encoded);
  } catch {
    throw new Failure('BOT_COMPOSIO_ARGUMENTS', '工具参数无效或过大。');
  }
  return session(url, token, signal, async request => {
    const result = await request('tools/call', params);
    if (result.isError) throw new Failure('BOT_COMPOSIO_CALL', 'Composio 工具执行失败，请检查授权和参数。', 502);
    const value = z.object({ content: z.array(object), structuredContent: object.optional() }).parse(result);
    if (Buffer.byteLength(JSON.stringify(value)) > TOOL_LIMITS.resultBytes) throw tooLarge();
    return value;
  });
}
