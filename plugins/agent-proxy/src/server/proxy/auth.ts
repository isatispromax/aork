/**
 * 上游鉴权头原位替换，移植自 cc-switch providers/auth.rs + providers/adapter.rs +
 * forwarder/headers.rs 的认证段。
 *
 * 出处（/home/isatis/gh/cc-switch）：
 * - 四种鉴权策略（providers/auth.rs:42-70）：Anthropic（x-api-key）、Bearer/ClaudeAuth
 *   （Authorization: Bearer）、Google（x-goog-api-key）、GoogleOAuth（Bearer +
 *   x-goog-api-client: GeminiCLI/1.0）。
 * - 策略推断（providers/claude.rs:864-883）：OpenAI Chat/Responses 协议只认 Bearer；
 *   Anthropic Messages 上游按 apiKeyField 推断（AUTH_TOKEN→Bearer、API_KEY→x-api-key、
 *   直填默认 x-api-key）。Codex（providers/codex.rs:1240-1260）：anthropic 上游按
 *   meta.apiKeyField 选头（API_KEY→x-api-key、默认 AUTH_TOKEN→Bearer），其余 Bearer。
 *   Gemini（providers/gemini.rs:160-176）：x-goog-api-key。
 * - 原位替换（forwarder/headers.rs:477-501,604-609）：认证头在客户端原始位置被替换；
 *   客户端没发认证头时追加在末尾；三种认证头互斥，只发策略对应的那一组。
 * - CR/LF 校验（providers/adapter.rs:53-63）：凭据里出现控制字符/CR/LF 时报 AuthError，
 *   表面成 401 而不是打崩转发。
 * - 禁发占位符（forwarder/headers.rs:151-187）：PROXY_MANAGED 值本身绝不出站。
 * - anthropic-version 缺省补 contracts.ANTHROPIC_VERSION（forwarder/headers.rs:651-663）；
 *   impersonateClaudeCode 时 UA 换 CLAUDE_CODE_USER_AGENT（headers.rs:66-68）。
 */
import {
  ANTHROPIC_VERSION,
  CLAUDE_CODE_USER_AGENT,
  PROXY_AUTH_PLACEHOLDER,
  type AgentId,
} from '../../shared/../contracts.js';
import type { Provider } from '../../shared/types.js';

export type AuthStrategy = 'anthropic' | 'bearer' | 'google' | 'google_oauth';

/** auth_header_value（adapter.rs:53-63）的等价校验：头值里的控制字符/CR/LF 一律拒绝。 */
export function headerValueIsSafe(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u001f\u007f]/.test(value);
}

/** 凭据错误：表面成 401，计入熔断失败（categorize_proxy_error：AuthError → Retryable）。 */
export class AuthError extends Error {
  constructor(message: string, readonly status = 401) {
    super(message);
    this.name = 'AuthError';
  }
}

export interface AuthPlan {
  strategy: AuthStrategy;
  /** undefined = 该供应商无需凭据（官方登录态卡等），不发认证头。 */
  apiKey?: string;
  /** meta.impersonateClaudeCode（Codex→Anthropic 模拟，headers.rs:66-68）。 */
  impersonate: boolean;
  /** meta.customUserAgent：仅本地代理生效的自定义 UA。 */
  customUserAgent?: string;
}

/**
 * 从供应商行 + 已解密 Key 推断鉴权计划（claude.rs:864-883 / codex.rs:1240-1260 /
 * gemini.rs:160-176）。apiKeyRef 缺失（官方卡）时 apiKey 为 undefined，不发认证头。
 */
export function resolveAuthPlan(agent: AgentId, provider: Provider, apiKey: string | undefined): AuthPlan {
  const settings = provider.settingsConfig as Record<string, unknown>;
  const env = (settings?.env ?? {}) as Record<string, unknown>;
  const format = provider.meta?.apiFormat;
  let strategy: AuthStrategy;
  if (agent === 'gemini') {
    strategy = 'google';
  } else if (agent === 'codex') {
    // Anthropic 上游：认证字段由用户在 UI 里选（meta.apiKeyField，codex.rs:1240-1260）：
    // ANTHROPIC_API_KEY → x-api-key（anthropic），默认 ANTHROPIC_AUTH_TOKEN → Bearer；
    // 两者互斥，免得网关同时收到两组认证头打 401。其余 Codex 上游一律纯 Bearer。
    strategy = format === 'anthropic' && provider.meta?.apiKeyField === 'ANTHROPIC_API_KEY' ? 'anthropic' : 'bearer';
  } else {
    // Claude：OpenAI Chat/Responses 协议只认 Bearer（claude.rs:866-873）。
    if (format === 'openai_chat' || format === 'openai_responses') {
      strategy = 'bearer';
    } else if (env['ANTHROPIC_AUTH_TOKEN'] !== undefined || provider.meta?.apiKeyField === 'ANTHROPIC_AUTH_TOKEN') {
      strategy = 'bearer';
    } else {
      strategy = 'anthropic';
    }
  }
  const plan: AuthPlan = {
    strategy,
    impersonate: provider.meta?.impersonateClaudeCode === true,
  };
  if (apiKey !== undefined && apiKey !== '') {
    plan.apiKey = apiKey;
  }
  if (typeof provider.meta?.customUserAgent === 'string' && provider.meta.customUserAgent.trim()) {
    plan.customUserAgent = provider.meta.customUserAgent.trim();
  }
  return plan;
}

/** auth 头的出站键值对（原位替换用）。 */
export function authHeaderPairs(plan: AuthPlan): Array<readonly [string, string]> {
  if (plan.apiKey === undefined) return [];
  const key = plan.apiKey;
  // 禁发占位符（forwarder/headers.rs:151-187 语义的凭据侧）：解密结果等于
  // PROXY_MANAGED 说明凭据托管层把占位符当了真值，绝不送出站。
  if (key === PROXY_AUTH_PLACEHOLDER) {
    throw new AuthError('供应商凭据是代理占位符（PROXY_MANAGED），未解析出真实凭据；请重新保存该供应商的 API Key');
  }
  if (!headerValueIsSafe(key)) {
    throw new AuthError('供应商凭据含有非法字符（控制字符或 CR/LF），请重新保存凭据');
  }
  switch (plan.strategy) {
    case 'anthropic':
      return [['x-api-key', key]];
    case 'bearer':
      return [['authorization', `Bearer ${key}`]];
    case 'google':
      return [['x-goog-api-key', key]];
    case 'google_oauth':
      return [
        ['authorization', `Bearer ${key}`],
        ['x-goog-api-client', 'GeminiCLI/1.0'],
      ];
  }
}

/** headers_contain_proxy_placeholder（headers.rs:180-187）：任何头值带占位符都禁止出站。 */
export function findProxyPlaceholder(headers: ReadonlyArray<readonly [string, string]>): string | null {
  for (const [name, value] of headers) {
    if (value.includes(PROXY_AUTH_PLACEHOLDER)) return name;
  }
  return null;
}

export interface ApplyAuthOptions {
  /** 上游线格式：anthropic 上游需要 anthropic-version 缺省补齐。 */
  upstreamFormat: 'native' | 'openai_chat' | 'openai_responses' | 'anthropic' | 'gemini_native';
  agent: AgentId;
  /** 上游是否为托管账号直通（aork 当前仅 codex_oauth，shared/constants.ts 语义；
   * cc-switch is_managed_account_upstream_url 的对应物）。仅此情形才对出站头残留
   * 占位符 fail closed（headers.rs:151-187）；普通上游从不因此拒绝。 */
  managedAccountUpstream?: boolean;
}

export interface AppliedAuthHeaders {
  /** 保序出站头（原位替换 + 追加），尚未做指纹剥离。 */
  headers: Array<readonly [string, string]>;
  /** 是否已写入认证头。 */
  authApplied: boolean;
}

/**
 * 对保序 rawHeaders 做认证头原位替换（headers.rs:417-672 的认证/UA/anthropic-version 段）：
 * - authorization / x-api-key / x-goog-api-key 首次出现的位置替换为策略头组；
 * - 客户端没发认证头时追加在末尾；
 * - anthropic 上游缺 anthropic-version 时补默认值；
 * - impersonate（或自定义 UA）时替换 user-agent。
 * 占位符语义对齐 headers.rs:151-187 reject_proxy_placeholder_for_managed_account_upstream：
 * 该检查发生在认证头原位替换**之后**的出站头上，且只对托管账号上游（aork 当前仅
 * codex_oauth）生效——路由模式客户端正是带着 PROXY_MANAGED 占位符请求本地代理的
 * （launchOverrides route 态注入），有凭据计划的请求会被真实凭据原位覆盖
 * （headers.rs:477-501），绝不能对入站头无条件拒绝；只有托管账号上游在替换后仍残留
 * 占位符（托管 OAuth 凭据未能解析）才拒绝出站。
 */
export function applyAuthHeaders(rawHeaders: ReadonlyArray<readonly [string, string]>, plan: AuthPlan, options: ApplyAuthOptions): AppliedAuthHeaders {
  const authPairs = authHeaderPairs(plan);
  const needsAnthropicVersion = options.upstreamFormat === 'anthropic' || (options.agent === 'claude' && options.upstreamFormat === 'native');
  const wantsUserAgent = plan.customUserAgent ?? (plan.impersonate ? CLAUDE_CODE_USER_AGENT : null);

  const headers: Array<readonly [string, string]> = [];
  let authApplied = false;
  let sawUserAgent = false;
  let sawAnthropicVersion = false;

  for (const [name, value] of rawHeaders) {
    const lower = name.toLowerCase();
    // 认证头原位替换：三种认证头统一在第一次出现处换成策略头组（headers.rs:477-501）。
    if (lower === 'authorization' || lower === 'x-api-key' || lower === 'x-goog-api-key') {
      if (!authApplied) {
        authApplied = true;
        headers.push(...authPairs);
      }
      continue;
    }
    if (lower === 'user-agent' && wantsUserAgent !== null) {
      if (!sawUserAgent) {
        sawUserAgent = true;
        headers.push(['user-agent', wantsUserAgent]);
      }
      continue;
    }
    if (lower === 'anthropic-version') {
      if (!sawAnthropicVersion) {
        sawAnthropicVersion = true;
        if (needsAnthropicVersion) headers.push(['anthropic-version', value]);
      }
      continue;
    }
    headers.push([name, value]);
  }

  if (!authApplied && authPairs.length > 0) headers.push(...authPairs);
  if (!sawUserAgent && wantsUserAgent !== null) headers.push(['user-agent', wantsUserAgent]);
  if (!sawAnthropicVersion && needsAnthropicVersion) headers.push(['anthropic-version', ANTHROPIC_VERSION]);

  // 禁发占位符（headers.rs:151-187）：对**出站**头检查，且仅限托管账号上游——
  // 被原位替换覆盖的占位符已消失，路由模式正常流量不受影响；仍残留即「托管账号
  // 代理鉴权未解析」，绝不出站。普通上游从不因此拒绝（cc-switch 原语义）。
  if (options.managedAccountUpstream === true) {
    const placeholderHeader = findProxyPlaceholder(headers);
    if (placeholderHeader) {
      throw new AuthError(`请求头「${placeholderHeader}」携带代理占位符，已被拦截；请重启客户端获取新的会话环境`);
    }
  }

  return { headers, authApplied: authPairs.length > 0 };
}
