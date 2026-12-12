/**
 * agent-proxy 引擎级测试夹具：进程内假上游（node:http）+ startProxyServer 装配。
 * 全部监听 127.0.0.1 动态端口，不发真实外网请求；两个夹具各自的 close 必须 await。
 */
import { createServer, type ServerResponse } from 'node:http';
import {
  bindingIdFor,
  PROXY_ENGINE_SETTINGS_DEFAULTS,
  type AgentId,
  type ProxyEngineSettings,
  type RequestLogRecord,
} from '../../plugins/agent-proxy/src/contracts.js';
import { getAdapter as resolveAdapter } from '../../plugins/agent-proxy/src/server/proxy/transform/types.js';
import { startProxyServer } from '../../plugins/agent-proxy/src/server/proxy/server.js';
import type { Provider } from '../../plugins/agent-proxy/src/shared/types.js';

export interface CapturedRequest {
  method: string;
  path: string;
  /** 小写化的请求头（同名头逗号合并）。 */
  headers: Record<string, string>;
  bodyText: string;
}

export interface FakeUpstream {
  port: number;
  requests: CapturedRequest[];
  close(): Promise<void>;
}

/** 每个请求先聚合 body 再交给 respond；respond 里 writeHead/write/end。 */
export async function startFakeUpstream(respond: (request: CapturedRequest, res: ServerResponse) => void | Promise<void>): Promise<FakeUpstream> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const headers: Record<string, string> = {};
      for (let index = 0; index + 1 < req.rawHeaders.length; index += 2) {
        const name = req.rawHeaders[index]!.toLowerCase();
        const value = req.rawHeaders[index + 1]!;
        headers[name] = name in headers ? `${headers[name]}, ${value}` : value;
      }
      const captured: CapturedRequest = {
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        headers,
        bodyText: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(captured);
      // Promise.resolve().then 包一层：respond 同步抛错也走同一拒绝路径（responder
      // 里的断言失败要变成 500 回给引擎，而不是 unhandledRejection 打挂进程）。
      void Promise.resolve().then(() => respond(captured, res)).catch(error => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }));
      });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = address !== null && typeof address === 'object' ? address.port : 0;
  return {
    port,
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

export interface TestEngineOptions {
  workspaceId: string;
  agent: AgentId;
  /** 绑定指向的供应商（route 链的当前供应商）。 */
  provider: Provider;
  mode?: 'provider' | 'route';
  /** 写入绑定的 apiKeyRef；缺省 = 绑定不带凭据引用。 */
  apiKeyRef?: string;
  /** credentials.resolveApiKey 的返回真值。 */
  apiKey?: string;
  settings?: Partial<ProxyEngineSettings>;
  /** 故障转移队列（已按队列序排好）。 */
  failoverQueue?: Provider[];
}

export interface TestEngine {
  port: number;
  bindingId: string;
  logs: RequestLogRecord[];
  switches: Array<{ agent: AgentId; from: string; to: string }>;
  credentialCalls: Array<{ providerId: string; apiKeyRef: string }>;
  close(): Promise<void>;
}

/** 绑定 id 与生产总装同源（bindingIdFor(workspaceId, agent)），路由 /b/<id>/<agent>/。 */
export async function startTestEngine(options: TestEngineOptions): Promise<TestEngine> {
  const bindingId = await bindingIdFor(options.workspaceId, options.agent);
  const logs: RequestLogRecord[] = [];
  const switches: Array<{ agent: AgentId; from: string; to: string }> = [];
  const credentialCalls: Array<{ providerId: string; apiKeyRef: string }> = [];
  const apiKeyRef = options.apiKeyRef;
  const running = await startProxyServer({
    config: { ...PROXY_ENGINE_SETTINGS_DEFAULTS, ...options.settings },
    resolveBinding: id => {
      if (id !== bindingId) return undefined;
      return {
        agent: options.agent,
        provider: options.provider,
        bindingId: id,
        mode: options.mode ?? 'provider',
        ...(apiKeyRef !== undefined ? { apiKeyRef } : {}),
      };
    },
    resolveAdapter: upstream => resolveAdapter(upstream),
    onRequestLog: record => logs.push(record),
    onFailoverSwitch: (agent, from, to) => switches.push({ agent, from, to }),
    credentials: {
      resolveApiKey: (providerId, reference) => {
        credentialCalls.push({ providerId, apiKeyRef: reference });
        return options.apiKey ?? 'sk-real-test-key';
      },
    },
    ...(options.failoverQueue !== undefined ? { resolveFailoverQueue: () => options.failoverQueue! } : {}),
  });
  return {
    port: running.port,
    bindingId,
    logs,
    switches,
    credentialCalls,
    async close() {
      await running.close(200);
    },
  };
}

export { bindingIdFor };
