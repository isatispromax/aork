/**
 * 转发管线（监听器背后的每次请求），移植自 cc-switch proxy/forwarder.rs:74-260、
 * :800-1059 与 forwarder/headers.rs 的出站头规划。
 *
 * 管线：绑定解析（server.ts）→ 熔断放行（router）→ 模型映射（modelMapper）→
 * resolveAdapter 取适配器（native 透传；二期格式 fail closed）→ 鉴权头原位替换
 * （auth，禁发占位符）→ 上游分发（upstream：HTTP/SOCKS 代理、回环直连、防回打）→
 * 响应处理（responseProcessor：hop-by-hop、解压限额、三段超时）→ await usagePromise
 * → onRequestLog 落库。
 *
 * 出处（/home/isatis/gh/cc-switch）：
 * - max_retries+1 尝试预算（forwarder.rs:195-200, :859-868）；每家只试一次，重试由
 *   客户端控制（:921）。
 * - 三段超时（handler_context.rs:357-370）：故障转移关闭时全部禁用（0）。
 * - 错误分桶（forwarder.rs:2695-2740 categorize_proxy_error）：400/405/406/413/414/
 *   415/422/501 不可重试（换家也没用），其余上游状态与网络/超时/鉴权错误均可重试。
 * - 请求头剥离（forwarder/headers.rs:417-672）：content-length/逐跳/CDN/追踪头无条件
 *   跳过、accept-encoding 转换路径强制 identity、impersonate 注入 x-app: cli 与
 *   application/json Accept、指纹头按 contracts 两组规则剥离。
 * - 禁发占位符（forwarder/headers.rs:151-187）与用量挂点（response_processor.rs:213-215）
 *   分别由 auth / responseProcessor 承担。
 */
import {
  upstreamFormatFor,
  failoverEnabledFor,
  tuningFor,
  shouldStripCodexClientFingerprintHeader,
  type AgentId,
  type ConversionContext,
  type ConversionResponseInput,
  type ProtocolAdapter,
  type ProxyEngineSettings,
  type RequestLogRecord,
  type UpstreamFormat,
  type UsageSample,
} from '../../shared/../contracts.js';
import { providerBaseUrl } from '../../shared/launchOverrides.js';
import { isProtectedLocalProxyHeaderName, mergeJsonOverride } from '../../shared/requestOverrides.js';
import type { Provider } from '../../shared/types.js';
import { applyAuthHeaders, AuthError, resolveAuthPlan } from './auth.js';
import { mapRequestModel } from './modelMapper.js';
import {
  collectUsageFromSseStream,
  contentTypeOf,
  extractUsageFromJson,
  isSseResponse,
  readBodyWithTimeout,
  readDecodedBody,
  stripEntityHeaders,
  stripHopByHopResponseHeaders,
  withFirstToken,
  type ByteBody,
} from './responseProcessor.js';
import { AllProvidersCircuitOpenError, NoProvidersConfiguredError, type ProviderRouter } from './router.js';
import { UpstreamError, type UpstreamDispatcher, type UpstreamResponse } from './upstream.js';
import type { ResolvedBinding } from './server.js';

/** 单个入站请求体上限（handlers.rs:65 MAX_REQUEST_BODY_BYTES = 200MiB）。 */
export const MAX_REQUEST_BODY_BYTES = 200 * 1024 * 1024;

/** error_message 落库截断（usage/logger.rs:17）。 */
const ERROR_MESSAGE_LIMIT = 4096;

/** 请求侧无条件跳过的头（forwarder/headers.rs:443-475 的通用段）。 */
const REQUEST_SKIP_HEADERS = new Set([
  // 逐跳
  'connection', 'keep-alive', 'te', 'trailer', 'trailers', 'transfer-encoding', 'upgrade',
  'proxy-authorization', 'proxy-authenticate', 'proxy-connection',
  // 重建后失真（host 由 dispatcher 按上游 authority 重写）
  'content-length', 'host',
  // 代理链 / CDN / 追踪指纹
  'x-forwarded-host', 'x-forwarded-port', 'x-forwarded-proto', 'forwarded',
  'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor', 'true-client-ip', 'fastly-client-ip',
  'x-azure-clientip', 'x-azure-fdid', 'x-azure-ref', 'akamai-origin-hop', 'x-akamai-config-log-detail',
  'x-request-id', 'x-correlation-id', 'x-trace-id', 'x-amzn-trace-id',
  'x-b3-traceid', 'x-b3-spanid', 'x-b3-parentspanid', 'x-b3-sampled', 'traceparent', 'tracestate',
]);

/** 换供应商也无法解决的上游状态码（forwarder.rs:2719-2729）。 */
const NON_RETRYABLE_STATUSES = new Set([400, 405, 406, 413, 414, 415, 422, 501]);

/** 每次尝试的失败；retryable 决定是否继续候选链。 */
export class AttemptError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly upstreamStatus?: number) {
    super(message);
    this.name = 'AttemptError';
  }
}

/** 二期上游格式 / 缺适配器：fail closed（规格要求 503 中文错误）。 */
export class UnsupportedFormatError extends AttemptError {
  constructor(format: UpstreamFormat, providerName: string) {
    super(`供应商「${providerName}」的上游格式（${format}）暂不支持本地代理转换（二期接入）；请更换该供应商的 API 格式或恢复直连`, true);
    this.name = 'UnsupportedFormatError';
  }
}

export interface ForwarderDeps {
  /** 实时设置（hotUpdate 后即刻生效）。 */
  settings(): ProxyEngineSettings;
  /** pkg-protocol 适配器注册表注入缝（contracts.ts 锁定签名）。 */
  resolveAdapter(upstream: UpstreamFormat): ProtocolAdapter | undefined;
  onRequestLog(record: RequestLogRecord): void;
  onFailoverSwitch(agent: AgentId, fromProviderId: string, toProviderId: string): void;
  credentials: { resolveApiKey(providerId: string, apiKeyRef: string): string };
  router: ProviderRouter;
  dispatcher: UpstreamDispatcher;
  /** 故障转移队列（inFailoverQueue 按 sort_index 排序的完整队列；见模块 notes）。 */
  resolveFailoverQueue?(agent: AgentId): Provider[];
}

export interface InboundRequest {
  requestId: string;
  agent: AgentId;
  bindingId: string;
  binding: ResolvedBinding;
  method: string;
  /** 路由前缀后的路径+查询串（如 /v1/messages、/v1beta/models/x:generateContent?alt=sse）。 */
  pathWithQuery: string;
  /** 保序入站头（node req.rawHeaders）。 */
  rawHeaders: ReadonlyArray<readonly [string, string]>;
  body: Uint8Array;
  /** 客户端断开信号：中止上游、归还探测名额、停止故障转移。 */
  abortSignal: AbortSignal;
}

export interface ForwardOutcome {
  providerId: string;
  status: number;
  headers: Array<readonly [string, string]>;
  body?: Uint8Array | undefined;
  stream?: ByteBody | undefined;
  requestModel?: string | undefined;
  outboundModel?: string | undefined;
  firstTokenMs?: number | undefined;
  isStreaming: boolean;
  errorMessage?: string | undefined;
  usagePromise: Promise<UsageSample | undefined>;
}

interface ForwardContext {
  request: InboundRequest;
  startedAt: number;
  requestModel: string | undefined;
  requestWantsStream: boolean;
  codexResponsesInbound: boolean;
}

export class Forwarder {
  constructor(private readonly deps: ForwarderDeps) {}

  async forward(request: InboundRequest): Promise<ForwardOutcome> {
    const startedAt = Date.now();
    const settings = this.deps.settings();
    const parsedInbound = parseRequestBody(request.body);
    const context: ForwardContext = {
      request,
      startedAt,
      requestModel: typeof parsedInbound.body['model'] === 'string' ? parsedInbound.body['model'] : undefined,
      requestWantsStream: computeRequestWantsStream(request, parsedInbound),
      codexResponsesInbound: request.agent === 'codex' && /\/responses(\/compact)?(?:\?|$)/.test(request.pathWithQuery),
    };

    let chain;
    try {
      chain = this.deps.router.candidateChain({
        bindingId: request.bindingId,
        agent: request.agent,
        routeProvider: request.binding.provider,
        failoverEnabled: failoverEnabledFor(settings, request.agent),
        ...(this.deps.resolveFailoverQueue !== undefined ? { queueProviders: this.deps.resolveFailoverQueue(request.agent) } : {}),
      });
    } catch (error) {
      return this.failAll(context, error, request.binding.provider);
    }

    // forwarder.rs:847-848：单候选或非链路时旁路熔断器。
    const bypass = chain.providers.length <= 1 || !chain.failoverChain;
    // 九项按请求的 Agent 取值（cc-switch 每 appType 独立参数；tuningByAgent 覆盖全局）。
    const tuning = tuningFor(settings, request.agent);
    const maxAttempts = tuning.maxRetries + 1;
    let attempted = 0;
    let lastError: unknown = undefined;
    let lastProvider: Provider | undefined = undefined;

    for (const provider of chain.providers) {
      if (attempted >= maxAttempts) break;
      const permit = this.deps.router.allowProviderRequest(request.agent, provider.id, bypass);
      if (!permit.allowed) continue; // 熔断未放行：跳过，不发请求、不记失败（forwarder.rs:884-893）
      attempted += 1;
      try {
        const outcome = await this.attemptOnce(provider, context, chain.failoverChain, settings);
        this.deps.router.recordResult(request.agent, provider.id, permit.usedHalfOpenPermit, true, bypass);
        permit.permit?.release();
        if (provider.id !== chain.currentProviderId) {
          // 切换成功：只更新内存路由指针 + 回调（不写库）。
          this.deps.router.setPointer(request.bindingId, provider.id);
          this.deps.onFailoverSwitch(request.agent, chain.currentProviderId, provider.id);
        }
        this.scheduleLog(context, provider.id, outcome);
        return outcome;
      } catch (error) {
        permit.permit?.release(); // 中途丢弃也要归还名额（HalfOpenPermitGuard Drop 语义）
        if (request.abortSignal.aborted) {
          const outcome: ForwardOutcome = {
            providerId: provider.id,
            status: 499,
            headers: [['content-type', 'application/json']],
            isStreaming: false,
            errorMessage: '客户端已取消请求',
            usagePromise: Promise.resolve(undefined),
            body: Buffer.from(JSON.stringify({ error: { type: 'cancelled', message: '客户端已取消请求' } }), 'utf8'),
          };
          this.scheduleLog(context, provider.id, outcome);
          return outcome;
        }
        this.deps.router.recordResult(request.agent, provider.id, permit.usedHalfOpenPermit, false, bypass);
        lastError = error;
        lastProvider = provider;
        if (error instanceof AttemptError) {
          if (!error.retryable) break;
        } else {
          break; // 引擎内部异常：不盲目换家
        }
      }
    }

    return this.failAll(context, lastError, lastProvider ?? request.binding.provider);
  }

  // -------------------------------------------------------------------------
  // 单供应商一次尝试
  // -------------------------------------------------------------------------

  private async attemptOnce(provider: Provider, context: ForwardContext, failoverChain: boolean, settings: ProxyEngineSettings): Promise<ForwardOutcome> {
    const { request } = context;
    const agent = request.agent;
    const format = upstreamFormatFor(agent, provider);

    // 二期格式 fail closed；MVP 适配器只覆盖 openai_chat 与 anthropic。
    if (format !== 'native' && format !== 'openai_chat' && format !== 'anthropic') {
      throw new UnsupportedFormatError(format, provider.name);
    }
    const adapter = format === 'native' ? undefined : this.deps.resolveAdapter(format);
    if (format !== 'native' && adapter === undefined) {
      throw new UnsupportedFormatError(format, provider.name);
    }

    const baseUrl = providerBaseUrl(agent, provider);
    if (baseUrl === null) {
      throw new AttemptError(`供应商「${provider.name}」缺少 Base URL 配置，无法转发`, true);
    }
    const url = buildUpstreamUrl(agent, format, baseUrl, request.pathWithQuery, provider.meta?.isFullUrl === true);

    // 路由与故障转移按本次候选供应商读取凭据。
    const apiKeyRef = request.binding.mode === 'route' || provider.id !== request.binding.provider.id
      ? provider.apiKeyRef
      : request.binding.apiKeyRef;
    let apiKey: string | undefined;
    if (apiKeyRef) {
      try {
        apiKey = this.deps.credentials.resolveApiKey(provider.id, apiKeyRef);
      } catch (error) {
        throw new AttemptError(`供应商「${provider.name}」凭据解析失败：${error instanceof Error ? error.message : String(error)}`, true);
      }
    }
    const plan = resolveAuthPlan(agent, provider, apiKey);
    const authApplied = applyAuthHeaders(buildPreAuthHeaders(request), plan, {
      upstreamFormat: format,
      agent,
      // 托管 OAuth 直通：aork 当前仅 codex_oauth 一类托管账号（shared/constants.ts 语义）。
      // 仅此情形出站残留占位符才 fail closed（headers.rs:151-187）；普通上游不拒绝。
      ...(provider.meta?.providerType === 'codex_oauth' ? { managedAccountUpstream: true } : {}),
    });
    const outboundHeaders = postProcessHeaders(authApplied.headers, {
      agent,
      provider,
      format,
      codexResponsesInbound: context.codexResponsesInbound,
      forceIdentityEncoding: format !== 'native',
    });
    // 本地代理请求覆盖（headers.rs apply_local_proxy_header_overrides）：按名插入/替换，
    // 受保护头与非法值跳过（入库前已校验，这里只兜底）。
    applyLocalProxyHeaderOverrides(outboundHeaders, provider.meta?.localProxyRequestOverrides?.headers);

    // 模型映射：Claude 档位 / Codex 换家（只在故障转移链上换）。
    const parsed = parseRequestBody(request.body);
    let outboundBody: Uint8Array | undefined;
    let requestModel = context.requestModel;
    let outboundModel: string | undefined;
    if (format === 'native') {
      if (parsed.ok) {
        const mapping = mapRequestModel(parsed.body, provider, agent, failoverChain);
        outboundModel = mapping.outboundModel;
        outboundBody = Buffer.from(JSON.stringify(mapping.body), 'utf8');
      } else {
        outboundBody = request.body.length > 0 ? request.body : undefined;
      }
    } else if (adapter !== undefined) {
      if (!parsed.ok) {
        throw new AttemptError('请求体不是合法 JSON，无法进行协议转换', false, 400);
      }
      const mapping = mapRequestModel(parsed.body, provider, agent, failoverChain);
      requestModel = mapping.originalModel ?? requestModel;
      outboundModel = mapping.outboundModel;
      const conversionContext: ConversionContext = { agent, providerId: provider.id, signal: request.abortSignal };
      let convertedRequestBody: unknown;
      try {
        convertedRequestBody = adapter.convertRequest(mapping.body, conversionContext);
      } catch (error) {
        throw new AttemptError(`请求协议转换失败：${error instanceof Error ? error.message : String(error)}`, true);
      }
      outboundBody = Buffer.from(JSON.stringify(convertedRequestBody ?? {}), 'utf8');
    }

    // 本地代理请求覆盖（request_body.rs apply_local_proxy_body_overrides）：对最终
    // 出站体深合并；顶层 stream 受保护。体不可解析（非 JSON）时跳过，不拦请求。
    const bodyOverrides = provider.meta?.localProxyRequestOverrides?.body;
    if (bodyOverrides !== undefined && outboundBody !== undefined && outboundBody.length > 0) {
      try {
        const outboundJson: unknown = JSON.parse(Buffer.from(outboundBody).toString('utf8'));
        if (outboundJson !== null && typeof outboundJson === 'object' && !Array.isArray(outboundJson)) {
          const target = outboundJson as Record<string, unknown>;
          if (mergeJsonOverride(target, bodyOverrides)) {
            outboundBody = Buffer.from(JSON.stringify(target), 'utf8');
          }
        }
      } catch {
        // 覆盖只对 JSON 请求体有意义；其余形态原样转发。
      }
    }

    // 三段超时之一：首字节（响应头等待）；故障转移关闭时禁用（handler_context.rs:357-370）。
    // 超时三参按请求的 Agent 取值（tuningByAgent 覆盖全局）。
    const tuning = tuningFor(settings, agent);
    const firstByteTimeoutMs = failoverEnabledFor(settings, agent) && tuning.firstByteTimeoutSeconds > 0 ? tuning.firstByteTimeoutSeconds * 1000 : 0;
    let upstream: UpstreamResponse;
    try {
      upstream = await this.deps.dispatcher.dispatch(url, {
        method: request.method,
        headers: finalizeOutboundHeaders(outboundHeaders, outboundBody),
        body: outboundBody,
        firstByteTimeoutMs,
        signal: request.abortSignal,
      });
    } catch (error) {
      throw this.mapDispatchError(error, provider);
    }

    const firstTokenMs = Date.now() - context.startedAt;
    const status = upstream.status;
    if (status < 200 || status >= 300) {
      // 非 2xx：读一小段错误体用于中文错误信息，交由 categorize 决定是否换家。
      throw await this.upstreamError(upstream, provider, status);
    }

    const contentType = contentTypeOf(upstream.headers);
    const streaming = isSseResponse(contentType, status, context.requestWantsStream);
    const streamIdleTimeoutMs = failoverEnabledFor(settings, agent) && tuning.streamIdleTimeoutSeconds > 0 ? tuning.streamIdleTimeoutSeconds * 1000 : 0;
    const nonStreamingTimeoutMs = failoverEnabledFor(settings, agent) && tuning.nonStreamingTimeoutSeconds > 0 ? tuning.nonStreamingTimeoutSeconds * 1000 : 0;

    if (format !== 'native' && adapter !== undefined) {
      return this.adaptedResponse(adapter, provider, upstream, context, {
        streaming,
        nonStreamingTimeoutMs,
        streamIdleTimeoutMs,
        firstTokenMs,
        ...(requestModel !== undefined ? { requestModel } : {}),
        ...(outboundModel !== undefined ? { outboundModel } : {}),
      });
    }
    return this.nativeResponse(provider, upstream, context, {
      streaming,
      nonStreamingTimeoutMs,
      streamIdleTimeoutMs,
      firstTokenMs,
      ...(requestModel !== undefined ? { requestModel } : {}),
      ...(outboundModel !== undefined ? { outboundModel } : {}),
    });
  }

  /** 非 native：经适配器转换；usagePromise 直通（contracts.ts 的唯一运行时出口）。 */
  private async adaptedResponse(
    adapter: ProtocolAdapter,
    provider: Provider,
    upstream: UpstreamResponse,
    context: ForwardContext,
    meta: { streaming: boolean; nonStreamingTimeoutMs: number; streamIdleTimeoutMs: number; firstTokenMs: number; requestModel?: string | undefined; outboundModel?: string | undefined },
  ): Promise<ForwardOutcome> {
    const headers = recordFromPairs(stripHopByHopResponseHeaders(upstream.headers));
    const conversionContext: ConversionContext = { agent: context.request.agent, providerId: provider.id, signal: context.request.abortSignal };
    let stream: ByteBody | undefined;
    let jsonBody: (() => Promise<unknown>) | undefined;
    if (meta.streaming) {
      stream = meta.streamIdleTimeoutMs > 0 ? idleTimeoutStream(upstream.stream, meta.streamIdleTimeoutMs) : upstream.stream;
    } else {
      const decoded = await readDecodedBody(upstream.headers, upstream.stream, meta.nonStreamingTimeoutMs);
      const body = decoded.body;
      jsonBody = async (): Promise<unknown> => JSON.parse(Buffer.from(body).toString('utf8'));
    }
    const input: ConversionResponseInput = {
      status: upstream.status,
      headers,
      ...(jsonBody !== undefined ? { json: jsonBody } : { json: async () => { throw new Error('流式响应没有整包 JSON'); } }),
      ...(stream !== undefined ? { stream } : {}),
    };
    let converted;
    try {
      converted = await adapter.convertResponse(input, conversionContext);
    } catch (error) {
      // 转换失败：上游流（或其 idleTimeout 包装层）无人再消费，立即取消以中止
      // 上游连接——否则上游会跑到自然结束，白耗带宽与计费 token。
      try { void upstream.stream.cancel(); } catch { /* 已被消费或锁定 */ }
      if (stream !== undefined && stream !== upstream.stream) {
        try { void stream.cancel(); } catch { /* 已取消 */ }
      }
      throw new AttemptError(`响应协议转换失败：${error instanceof Error ? error.message : String(error)}`, true);
    }
    const clientHeaders: Array<readonly [string, string]> = Object.entries(converted.headers).map(([name, value]) => [name, value] as const);
    return {
      providerId: provider.id,
      status: converted.status,
      headers: meta.streaming ? stripEntityHeaders(stripHopByHopResponseHeaders(clientHeaders)) : clientHeaders,
      ...(converted.body !== undefined ? { body: Buffer.from(JSON.stringify(converted.body), 'utf8') } : {}),
      ...(converted.stream !== undefined ? { stream: converted.stream } : {}),
      requestModel: meta.requestModel,
      outboundModel: meta.outboundModel,
      firstTokenMs: meta.firstTokenMs,
      isStreaming: meta.streaming,
      usagePromise: converted.usagePromise,
    };
  }

  /** native 透传：内置收集器提供同形 usagePromise（contracts.ts 的 native 语义）。 */
  private async nativeResponse(
    provider: Provider,
    upstream: UpstreamResponse,
    context: ForwardContext,
    meta: { streaming: boolean; nonStreamingTimeoutMs: number; streamIdleTimeoutMs: number; firstTokenMs: number; requestModel?: string | undefined; outboundModel?: string | undefined },
  ): Promise<ForwardOutcome> {
    const encodingHeader = upstream.headers.find(([name]) => name.toLowerCase() === 'content-encoding');
    if (meta.streaming) {
      let source: ByteBody = upstream.stream;
      if (meta.streamIdleTimeoutMs > 0) source = idleTimeoutStream(source, meta.streamIdleTimeoutMs);
      // tee：客户端消费一份、用量收集器旁路消费一份（create_usage_collector 挂点）。
      // tee 源只在全部分支取消时才取消：客户端断开只 cancel 客户端分支（server.ts
      // respond 的 res 'close'），旁路分支必须随 request.abortSignal 一并取消，
      // 否则收集器继续拉上游、上游跑到自然结束。
      const [clientStream, tapStream] = source.tee();
      const collector = encodingHeader === undefined ? collectUsageFromSseStream(tapStream, context.startedAt, context.request.abortSignal) : undefined;
      if (collector === undefined) tapStream.cancel().catch(() => undefined);
      return {
        providerId: provider.id,
        status: upstream.status,
        headers: stripEntityHeaders(stripHopByHopResponseHeaders(upstream.headers)),
        stream: clientStream,
        requestModel: meta.requestModel,
        outboundModel: meta.outboundModel,
        firstTokenMs: meta.firstTokenMs,
        isStreaming: true,
        usagePromise: collector !== undefined
          ? collector.usagePromise.then(sample => withFirstToken(sample, meta.firstTokenMs))
          : Promise.resolve(withFirstToken(undefined, meta.firstTokenMs)),
      };
    }
    // 非流式：整包读取（三段超时之三）+ 解压限额 + JSON 用量抽取。
    const decoded = await readDecodedBody(upstream.headers, upstream.stream, meta.nonStreamingTimeoutMs);
    let usage: UsageSample | undefined;
    try {
      const json: unknown = JSON.parse(Buffer.from(decoded.body).toString('utf8'));
      usage = extractUsageFromJson(json);
    } catch {
      // 非 JSON 响应体：无用量。
    }
    return {
      providerId: provider.id,
      status: upstream.status,
      headers: decoded.headers,
      body: decoded.body,
      requestModel: meta.requestModel,
      outboundModel: meta.outboundModel,
      firstTokenMs: meta.firstTokenMs,
      isStreaming: false,
      usagePromise: Promise.resolve(withFirstToken(usage, meta.firstTokenMs)),
    };
  }

  // -------------------------------------------------------------------------
  // 失败汇总 / 错误体 / 日志
  // -------------------------------------------------------------------------

  private async upstreamError(upstream: UpstreamResponse, provider: Provider, status: number): Promise<AttemptError> {
    let detail = '';
    try {
      const body = await readBodyWithTimeout(upstream.stream, 10_000, 64 * 1024);
      detail = extractErrorMessage(Buffer.from(body).toString('utf8'));
    } catch {
      // 错误体读不到：只报状态码。
    }
    return new AttemptError(`上游「${provider.name}」返回 ${status}${detail === '' ? '' : `：${detail}`}`, !NON_RETRYABLE_STATUSES.has(status), status);
  }

  private mapDispatchError(error: unknown, provider: Provider): AttemptError {
    if (error instanceof AttemptError) return error;
    if (error instanceof UpstreamError) {
      if (error.kind === 'self_loop') return new AttemptError(error.message, false);
      if (error.kind === 'timeout') return new AttemptError(`上游「${provider.name}」超时：${error.message}`, true);
      if (error.kind === 'proxy') return new AttemptError(`上游代理失败：${error.message}`, true);
      return new AttemptError(`连接上游「${provider.name}」失败：${error.message}`, true);
    }
    return new AttemptError(`连接上游「${provider.name}」失败：${error instanceof Error ? error.message : String(error)}`, true);
  }

  private failAll(context: ForwardContext, error: unknown, provider: Provider): ForwardOutcome {
    const { status, type, message } = clientErrorPresentation(error);
    const outcome: ForwardOutcome = {
      providerId: provider.id,
      status,
      headers: [['content-type', 'application/json']],
      requestModel: context.requestModel,
      isStreaming: false,
      errorMessage: message,
      usagePromise: Promise.resolve(undefined),
      body: Buffer.from(JSON.stringify({ error: { type, message } }), 'utf8'),
    };
    this.scheduleLog(context, provider.id, outcome);
    return outcome;
  }

  /** 用量挂点：await usagePromise（与客户端中断竞速）后经 onRequestLog 落库
   * （response_processor.rs:213-215 create_usage_collector 语义）。 */
  private scheduleLog(context: ForwardContext, providerId: string, outcome: ForwardOutcome): void {
    const { request, startedAt } = context;
    const emit = (usage: UsageSample | undefined): void => {
      const firstTokenMs = outcome.firstTokenMs ?? usage?.firstTokenMs;
      const record: RequestLogRecord = {
        requestId: request.requestId,
        agent: request.agent,
        providerId,
        bindingId: request.bindingId,
        ...(outcome.requestModel !== undefined ? { model: outcome.requestModel } : context.requestModel !== undefined ? { model: context.requestModel } : {}),
        ...(outcome.outboundModel !== undefined ? { outboundModel: outcome.outboundModel } : {}),
        statusCode: outcome.status,
        latencyMs: Date.now() - startedAt,
        ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
        ...(usage?.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
        ...(usage?.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
        ...(usage?.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
        isStreaming: outcome.isStreaming,
        ...(outcome.errorMessage !== undefined ? { errorMessage: truncateErrorMessage(outcome.errorMessage) } : {}),
        createdAt: Date.now(),
      };
      try {
        this.deps.onRequestLog(record);
      } catch {
        // 日志通道异常不影响响应。
      }
    };
    const abortRace = new Promise<undefined>(resolve => {
      if (request.abortSignal.aborted) resolve(undefined);
      else request.abortSignal.addEventListener('abort', () => resolve(undefined), { once: true });
    });
    void Promise.race([outcome.usagePromise, abortRace])
      .then(usage => emit(usage))
      .catch(() => emit(undefined));
  }
}

// ---------------------------------------------------------------------------
// 头部构建（headers.rs:417-672 的顺序化出站头规划）
// ---------------------------------------------------------------------------

/** 认证处理之前的通用头过滤（逐跳/追踪/失真头）。 */
function buildPreAuthHeaders(request: InboundRequest): Array<readonly [string, string]> {
  const headers: Array<readonly [string, string]> = [];
  for (const [name, value] of request.rawHeaders) {
    if (REQUEST_SKIP_HEADERS.has(name.toLowerCase())) continue;
    headers.push([name, value]);
  }
  return headers;
}

interface PostProcessOptions {
  agent: AgentId;
  provider: Provider;
  format: UpstreamFormat;
  codexResponsesInbound: boolean;
  forceIdentityEncoding: boolean;
}

/** 指纹剥离 / identity / impersonate 附加段（headers.rs:503-630）。 */
function postProcessHeaders(headers: ReadonlyArray<readonly [string, string]>, options: PostProcessOptions): Array<readonly [string, string]> {
  const codexResponsesToAnthropic = options.agent === 'codex' && options.codexResponsesInbound && options.format === 'anthropic';
  // 托管 OAuth 直通：aork 当前仅 codex_oauth 一类托管账号（shared/constants.ts 语义）。
  const codexOfficialAuthPassthrough = options.agent === 'codex' && options.provider.meta?.providerType === 'codex_oauth';
  const codexUnmanagedUpstream = options.agent === 'codex' && !codexOfficialAuthPassthrough;
  const impersonate = options.provider.meta?.impersonateClaudeCode === true && codexResponsesToAnthropic;
  const nativeAnthropicUpstream = options.format === 'anthropic' || (options.agent === 'claude' && options.format === 'native');

  const result: Array<readonly [string, string]> = [];
  let sawAcceptEncoding = false;
  let sawAccept = false;
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (shouldStripCodexClientFingerprintHeader(lower, { codexResponsesToAnthropic, codexOfficialAuthPassthrough, codexUnmanagedUpstream })) continue;
    if (lower === 'accept-encoding') {
      if (!sawAcceptEncoding) {
        sawAcceptEncoding = true;
        result.push(['accept-encoding', options.forceIdentityEncoding ? 'identity' : value]);
      }
      continue;
    }
    if (impersonate && lower === 'accept') {
      if (!sawAccept) {
        sawAccept = true;
        result.push(['accept', 'application/json']); // Codex→Anthropic 强制 JSON Accept（headers.rs:520-534）
      }
      continue;
    }
    result.push([name, value]);
  }
  if (!sawAcceptEncoding && options.forceIdentityEncoding) result.push(['accept-encoding', 'identity']);
  if (impersonate && !sawAccept) result.push(['accept', 'application/json']);
  if (impersonate) result.push(['x-app', 'cli']); // headers.rs:627-630
  if (nativeAnthropicUpstream) {
    // anthropic-beta 缺省补 claude-code 标记（headers.rs:335-373）。
    const betaIndex = result.findIndex(([name]) => name.toLowerCase() === 'anthropic-beta');
    if (betaIndex === -1) result.push(['anthropic-beta', 'claude-code-20250219']);
    else {
      const existing = result[betaIndex];
      if (existing !== undefined && !existing[1].includes('claude-code-20250219')) {
        result[betaIndex] = ['anthropic-beta', `claude-code-20250219,${existing[1]}`];
      }
    }
  }
  return result;
}

/**
 * 本地代理请求覆盖的出站头应用（headers.rs apply_local_proxy_header_overrides）：
 * 同名小写替换插入；空名 / 非法值 / 受保护头跳过。原地修改传入数组。
 */
function applyLocalProxyHeaderOverrides(headers: Array<readonly [string, string]>, overrides: Readonly<Record<string, string>> | undefined): void {
  if (overrides === undefined) return;
  for (const [rawName, rawValue] of Object.entries(overrides)) {
    const name = rawName.trim().toLowerCase();
    if (!name) continue;
    if (isProtectedLocalProxyHeaderName(name)) continue;
    if (/[\r\n\0]/.test(rawValue)) continue;
    const index = headers.findIndex(([existing]) => existing.toLowerCase() === name);
    if (index >= 0) headers[index] = [headers[index]![0], rawValue];
    else headers.push([rawName.trim(), rawValue]);
  }
}

/** 写出前重算 content-length（有体时）。 */
function finalizeOutboundHeaders(headers: ReadonlyArray<readonly [string, string]>, body: Uint8Array | undefined): Array<readonly [string, string]> {
  const result = headers.filter(([name]) => name.toLowerCase() !== 'content-length');
  if (body !== undefined && body.length > 0) result.push(['content-length', String(body.length)]);
  return result;
}

function recordFromPairs(pairs: ReadonlyArray<readonly [string, string]>): Readonly<Record<string, string>> {
  const record: Record<string, string> = {};
  for (const [name, value] of pairs) {
    const lower = name.toLowerCase();
    if (!(lower in record)) record[lower] = value;
  }
  return record;
}

// ---------------------------------------------------------------------------
// URL 构建（claude.rs:886-923 / codex.rs:1262-1292 / gemini.rs:178-194）
// ---------------------------------------------------------------------------

export function buildUpstreamUrl(agent: AgentId, format: UpstreamFormat, baseUrl: string, pathWithQuery: string, isFullUrl: boolean): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (isFullUrl) return base; // meta.isFullUrl：Base URL 即完整端点，不拼接路径
  const [rawPath, query] = splitPathQuery(pathWithQuery);
  if (agent === 'codex' && format === 'anthropic') return joinClaudeStyle(base, '/v1/messages');
  if (format === 'anthropic') return joinClaudeStyle(base, pathWithQuery);
  if (agent === 'codex' || format === 'openai_chat') return joinOpenAiStyle(base, stripLeadingV1(rawPath), query);
  if (agent === 'gemini') return joinGeminiStyle(base, pathWithQuery);
  return joinClaudeStyle(base, pathWithQuery);
}

function splitPathQuery(pathWithQuery: string): [string, string] {
  const question = pathWithQuery.indexOf('?');
  if (question === -1) return [pathWithQuery, ''];
  return [pathWithQuery.slice(0, question), pathWithQuery.slice(question + 1)];
}

function stripLeadingV1(path: string): string {
  return path.startsWith('/v1/') ? path.slice(3) : path;
}

function joinClaudeStyle(base: string, endpoint: string): string {
  let url = `${base}/${endpoint.replace(/^\/+/, '')}`;
  while (url.includes('/v1/v1/')) url = url.replace('/v1/v1/', '/v1/');
  return url;
}

/** codex.rs:1262-1292：纯 origin 补 /v1；已含 /v1 直接拼；自定义前缀直接拼。 */
function joinOpenAiStyle(base: string, endpoint: string, query: string): string {
  let pathname = '';
  try {
    pathname = new URL(base).pathname;
  } catch {
    pathname = '/';
  }
  const originOnly = pathname === '/' || pathname === '';
  const alreadyHasV1 = base.endsWith('/v1');
  const trimmedEndpoint = endpoint.replace(/^\/+/, '');
  let url: string;
  if (alreadyHasV1 || !originOnly) url = `${base}/${trimmedEndpoint}`;
  else url = `${base}/v1/${trimmedEndpoint}`;
  while (url.includes('/v1/v1/')) url = url.replace('/v1/v1/', '/v1/');
  return query === '' ? url : `${url}?${query}`;
}

function joinGeminiStyle(base: string, pathWithQuery: string): string {
  let url = `${base}/${pathWithQuery.replace(/^\/+/, '')}`;
  for (const pattern of ['/v1beta', '/v1']) {
    const duplicate = `${pattern}${pattern}`;
    if (url.includes(duplicate)) url = url.replace(duplicate, pattern);
  }
  return url;
}

// ---------------------------------------------------------------------------
// 辅助
// ---------------------------------------------------------------------------

interface ParsedBodyResult {
  ok: boolean;
  body: Record<string, unknown>;
}

function parseRequestBody(bodyBytes: Uint8Array): ParsedBodyResult {
  if (bodyBytes.length === 0) return { ok: false, body: {} };
  try {
    const parsed: unknown = JSON.parse(Buffer.from(bodyBytes).toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, body: {} };
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, body: {} };
  }
}

function computeRequestWantsStream(request: InboundRequest, parsed: ParsedBodyResult): boolean {
  if (parsed.ok && parsed.body['stream'] === true) return true;
  if (request.agent === 'gemini' && request.pathWithQuery.includes(':streamGenerateContent')) return true;
  if (request.agent === 'codex' && /\/responses(?:\/compact)?(?:\?|$)/.test(request.pathWithQuery)) return true;
  return /(?:^|[?&])alt=sse(?=&|$)/.test(request.pathWithQuery);
}

/** 流静默超时：超过 timeoutMs 没有任何字节即断流（streaming_idle_timeout）。 */
function idleTimeoutStream(source: ByteBody, timeoutMs: number): ByteBody {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const reader = source.getReader();
      let closed = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const stopTimer = (): void => {
        if (timer !== null) clearTimeout(timer);
        timer = null;
      };
      const armTimer = (): void => {
        stopTimer();
        timer = setTimeout(() => {
          if (closed) return;
          closed = true;
          void reader.cancel().catch(() => undefined);
          controller.error(new Error(`流式响应静默超过 ${Math.round(timeoutMs / 1000)}s，已中止`));
        }, timeoutMs);
      };
      const pump = (): void => {
        armTimer();
        reader.read().then(
          result => {
            if (result.done) {
              closed = true;
              stopTimer();
              controller.close();
              return;
            }
            controller.enqueue(result.value);
            pump();
          },
          error => {
            closed = true;
            stopTimer();
            controller.error(error instanceof Error ? error : new Error(String(error)));
          },
        );
      };
      pump();
    },
    cancel() {
      void source.cancel().catch(() => undefined);
    },
  });
}

function extractErrorMessage(rawBody: string): string {
  const trimmed = rawBody.trim();
  if (trimmed === '') return '';
  try {
    const json: unknown = JSON.parse(trimmed);
    if (json !== null && typeof json === 'object') {
      const error = (json as Record<string, unknown>)['error'];
      if (typeof error === 'string') return error;
      if (error !== null && typeof error === 'object') {
        const message = (error as Record<string, unknown>)['message'];
        if (typeof message === 'string' && message !== '') return message;
      }
      const message = (json as Record<string, unknown>)['message'];
      if (typeof message === 'string' && message !== '') return message;
    }
  } catch {
    // 非 JSON 错误体。
  }
  return trimmed.slice(0, 200);
}

/** 最终给客户端的错误呈现（状态码 + Anthropic/OpenAI 兼容的 error envelope）。 */
function clientErrorPresentation(error: unknown): { status: number; type: string; message: string } {
  if (error instanceof AllProvidersCircuitOpenError) return { status: 503, type: 'overloaded_error', message: error.message };
  if (error instanceof NoProvidersConfiguredError) return { status: 503, type: 'invalid_request_error', message: error.message };
  if (error instanceof UnsupportedFormatError) return { status: 503, type: 'invalid_request_error', message: error.message };
  if (error instanceof AuthError) return { status: 401, type: 'authentication_error', message: error.message };
  if (error instanceof AttemptError) {
    if (error.upstreamStatus !== undefined) return { status: error.upstreamStatus, type: 'api_error', message: error.message };
    return { status: 502, type: 'api_error', message: error.message };
  }
  return { status: 502, type: 'api_error', message: error instanceof Error ? error.message : String(error) };
}

function truncateErrorMessage(message: string): string {
  return message.length > ERROR_MESSAGE_LIMIT ? message.slice(0, ERROR_MESSAGE_LIMIT) : message;
}
