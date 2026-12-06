// 供应商路由能力判定（官方身份、故障转移资格、连通性资格、是否必须路由）。
// 适配副本（源：/home/isatis/gh/cc-switch/src/utils/providerCapabilities.ts +
// src/utils/routingReason.ts，后者以中文常量表内联）：
// - AppId 统一替换为本插件 contracts 的 AgentId（'claude'|'codex'|'gemini'）
// - 裁掉 Copilot（@/config/copilotConfig）与托管账号（@/lib/authBinding）依赖：
//   managed_account 身份在 aork MVP 不存在，身份判定收敛为 native_login/api_key
// - needsRouting/官方身份判定保留 claude/codex/gemini 三分支
import type { AgentId } from "../contracts.js";
import type { Provider } from "./types.js";
import { isOAuthProviderType } from "./constants.js";
import {
  extractCodexBaseUrl,
  extractCodexExperimentalBearerToken,
  extractCodexWireApi,
  hasExplicitNonOpenAiCodexModelProvider,
  isCodexAnthropicWireApi,
  isCodexChatWireApi,
} from "./codex/toml.js";

export const CODEX_OFFICIAL_PROVIDER_ID = "codex-official";

export type CodexOfficialIdentity = "native_login" | "api_key";

const nonEmptyString = (value: unknown): boolean =>
  typeof value === "string" && value.trim().length > 0;

function hasExplicitCodexThirdPartyUpstream(
  settings: Record<string, unknown>,
): boolean {
  const config = typeof settings.config === "string" ? settings.config : "";

  return (
    nonEmptyString(settings.baseUrl) ||
    nonEmptyString(settings.baseURL) ||
    nonEmptyString(settings.base_url) ||
    Boolean(extractCodexExperimentalBearerToken(config)) ||
    Boolean(extractCodexBaseUrl(config)) ||
    hasExplicitNonOpenAiCodexModelProvider(config)
  );
}

function hasStoredCodexApiKey(settings: Record<string, unknown>): boolean {
  const auth = settings.auth as Record<string, unknown> | undefined;
  return nonEmptyString(auth?.OPENAI_API_KEY);
}

export function resolveCodexOfficialIdentity(
  agent: AgentId,
  provider: Pick<Provider, "id" | "category" | "meta" | "settingsConfig">,
): CodexOfficialIdentity | null {
  if (agent !== "codex") return null;

  const hasFixedOfficialId = provider.id === CODEX_OFFICIAL_PROVIDER_ID;
  if (hasFixedOfficialId && provider.category === "official") {
    return "native_login";
  }

  const settings = provider.settingsConfig as Record<string, unknown>;
  const auth = settings?.auth;
  const config = settings?.config;
  if (
    !auth ||
    typeof auth !== "object" ||
    Array.isArray(auth) ||
    (config != null && typeof config !== "string")
  ) {
    return null;
  }

  if (hasExplicitCodexThirdPartyUpstream(settings)) {
    return null;
  }

  if (hasStoredCodexApiKey(settings)) {
    return provider.category === "official" ? "api_key" : null;
  }
  return hasFixedOfficialId || provider.category === "official"
    ? "native_login"
    : null;
}

/**
 * 官方账号卡（对应后端 `codex_direct::is_official`）：Codex 绑定官方身份的卡片
 * 没有 category，按身份认。
 */
export function isOfficialAccount(
  agent: AgentId,
  provider: Pick<Provider, "id" | "category" | "meta" | "settingsConfig">,
): boolean {
  return (
    provider.category === "official" ||
    resolveCodexOfficialIdentity(agent, provider) !== null
  );
}

/**
 * 能进故障转移队列（对应后端 `provider_router::provider_supports_failover`）：
 * Codex 官方账号卡靠客户端自己的登录走路由，不能和别家轮换。
 */
export function supportsFailover(
  agent: AgentId,
  provider: Pick<Provider, "id" | "category" | "meta" | "settingsConfig">,
): boolean {
  return !supportsOfficialProxyTakeover(agent, provider);
}

/**
 * 能否做「检测连通」（对 base_url 的可达性探测）。
 *
 * 探测需要一个真实的上游地址，所以官方账号卡不参与：
 * 它们的 base_url 故意留空，走客户端默认 / OAuth 端点。
 */
export function supportsConnectivityCheck(
  agent: AgentId,
  provider: Pick<Provider, "category">,
): boolean {
  void agent;
  return (
    provider.category !== "official" &&
    provider.category !== "omo" &&
    provider.category !== "omo-slim"
  );
}

/** Keep the UI capability rule aligned with the proxy takeover policy. */
export function supportsOfficialProxyTakeover(
  agent: AgentId,
  provider: Pick<Provider, "id" | "category" | "meta" | "settingsConfig">,
): boolean {
  const identity = resolveCodexOfficialIdentity(agent, provider);
  if (!identity || identity === "api_key") return false;
  return true;
}

/**
 * 供应商在指定 Agent 下是否必须开启路由接管才能正常工作（badge 与切换警告共用的权威谓词）。
 *
 * 权威信号是 `providerType`：托管 OAuth 供应商的凭据由本地代理按请求注入
 * （注入发生在转发路径上，请求必须经过代理 = 接管当前 Agent），且按 providerType
 * 强制托管认证/格式而**无视 apiFormat**。因此 apiFormat 只是可能被用户改动或旧
 * 数据缺省的次要信号，OAuth 供应商一律以 providerType 判定。
 *
 * - claude / codex 的托管 OAuth 恒需路由；非 OAuth 则按各自原生格式及完整 URL
 *   模式判断是否需要本地处理。
 * - gemini 恒不需路由（与 cc-switch 对 gemini 的处理一致：恒 false）。
 */
export function providerNeedsRouting(
  agent: AgentId,
  provider: Provider,
): boolean {
  if (isOfficialAccount(agent, provider)) return false;

  const isManagedOAuth = isOAuthProviderType(provider.meta?.providerType);

  // 仅 claude / codex 参与判定；gemini 恒不需路由（对齐 cc-switch）。
  if (agent !== "claude" && agent !== "codex") {
    return false;
  }

  // 托管 OAuth：凭据由代理注入，与 apiFormat 无关，必须接管。
  if (isManagedOAuth) return true;

  if (agent === "claude") {
    const fmt = provider.meta?.apiFormat;
    // Claude 原生是 Anthropic 格式，任何非 anthropic 格式都需要代理转换。
    return provider.meta?.isFullUrl === true || (!!fmt && fmt !== "anthropic");
  }

  if (agent === "codex") {
    const fmt = provider.meta?.apiFormat;
    // Codex 原生是 Responses，仅 Chat / Anthropic 需要转换（Responses 直连）。
    if (
      provider.meta?.isFullUrl === true ||
      fmt === "openai_chat" ||
      fmt === "anthropic"
    )
      return true;
    const config = (provider.settingsConfig as Record<string, unknown>)?.config;
    return (
      typeof config === "string" &&
      (isCodexChatWireApi(extractCodexWireApi(config)) ||
        isCodexAnthropicWireApi(extractCodexWireApi(config)))
    );
  }

  return false;
}

// ---------------------------------------------------------------------------
// 路由原因（并入自 src/utils/routingReason.ts；TFunction → 中文常量表）
// ---------------------------------------------------------------------------

/**
 * 这家为什么需要路由（「需要路由」徽标的说明、直连切换时的提示、切换确认正文都用它）。
 * 不需要路由时返回 null。
 */
export function getRoutingReason(
  agent: AgentId,
  provider: Provider,
): string | null {
  const isCopilotProvider =
    agent === "claude" && provider.meta?.providerType === "github_copilot";
  const settingsConfig = provider.settingsConfig as Record<string, any>;
  const config = typeof settingsConfig?.config === "string" ? settingsConfig.config : undefined;
  const wireApi = config !== undefined ? extractCodexWireApi(config) : undefined;
  const isCodexChatFormat =
    agent === "codex" &&
    (provider.meta?.apiFormat === "openai_chat" ||
      (wireApi !== undefined && isCodexChatWireApi(wireApi)));
  const isCodexAnthropicFormat =
    agent === "codex" &&
    (provider.meta?.apiFormat === "anthropic" ||
      (wireApi !== undefined && isCodexAnthropicWireApi(wireApi)));

  // Determine why this provider requires the proxy.
  let proxyRequiredReason: string | null = null;
  if (providerNeedsRouting(agent, provider)) {
    if (isCopilotProvider) {
      proxyRequiredReason = "使用 GitHub Copilot 作为 Claude 供应商";
    } else if (isOAuthProviderType(provider.meta?.providerType)) {
      // 托管 OAuth（codex_oauth / xai_oauth 等）：凭据由本地代理注入，
      // 是否需路由由 providerType 权威决定，不看 apiFormat——避免被改成
      // anthropic / 旧数据缺省 apiFormat 时漏判。Claude 下的 Copilot
      // 保留上面的专属文案。
      proxyRequiredReason = "使用托管 OAuth 登录（令牌由本地路由注入）";
    } else if (provider.meta?.apiFormat === "openai_chat" && agent === "claude") {
      proxyRequiredReason = "使用 OpenAI Chat 接口格式";
    } else if (
      provider.meta?.apiFormat === "openai_responses" &&
      agent === "claude"
    ) {
      proxyRequiredReason = "使用 OpenAI Responses 接口格式";
    } else if (isCodexChatFormat) {
      proxyRequiredReason = "使用 OpenAI Chat 接口格式";
    } else if (isCodexAnthropicFormat) {
      proxyRequiredReason = "使用 Anthropic Messages 接口格式";
    } else if (
      provider.meta?.isFullUrl &&
      (agent === "claude" || agent === "codex")
    ) {
      proxyRequiredReason = "开启了完整 URL 连接模式";
    } else {
      proxyRequiredReason = "需要本地路由处理请求";
    }
  }
  return proxyRequiredReason;
}
