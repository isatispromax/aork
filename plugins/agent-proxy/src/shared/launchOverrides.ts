/**
 * 启动环境覆写的纯决策层（浏览器/Node 双端可用，零宿主依赖）。
 *
 * 服务装配层（server/overrides.ts，后续包）是它的薄适配器：从插件表解析
 * 生效绑定（工作区覆盖 → 全局默认）、经 CREDENTIAL_BROKER 解密凭据，然后调用
 * resolveLaunchOverridesForBinding 并把 LaunchOverrideError 映射为 AorkError。
 * 把决策放在共享层，契约级测试（tests/agent-proxy-launch-overrides.test.ts）
 * 无需宿主即可验证白名单、解析优先级与 api-key 限制。
 *
 * 失败语义（fail closed）：
 * - route 态引擎未监听 → AGENT_PROXY_UNAVAILABLE(503)
 * - 绑定解析产物缺 provider → LAUNCH_OVERRIDE_INVALID
 * - api-key 档案直连态凭据缺失 → CREDENTIAL_UNREADABLE(503)
 * 全部输出仅使用 @aork/contracts/agent PROVIDER_LAUNCH_ENVIRONMENT_NAMES 内的变量。
 */
import type { AuthenticationMethod } from "@aork/contracts/agent";
import {
  PROXY_AUTH_PLACEHOLDER,
  proxyRouteUrl,
  type AgentId,
  type EffectiveBinding,
} from "../contracts.js";
import { extractCodexBaseUrl } from "./codex/toml.js";
import type { ClaudeApiKeyField, Provider } from "./types.js";

export type LaunchOverrideErrorCode =
  | "AGENT_PROXY_UNAVAILABLE"
  | "LAUNCH_OVERRIDE_INVALID"
  | "CREDENTIAL_UNREADABLE";

/** 共享层错误：服务装配层原样映射为同 code 的 AorkError。 */
export class LaunchOverrideError extends Error {
  constructor(
    readonly code: LaunchOverrideErrorCode,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "LaunchOverrideError";
  }
}

/** 供应商 settingsConfig 里的上游 base URL（按 Agent 各自的落点）。 */
export function providerBaseUrl(agent: AgentId, provider: Provider): string | null {
  const settings = provider.settingsConfig as Record<string, unknown>;
  const env = (settings?.env ?? {}) as Record<string, unknown>;
  const pick = (value: unknown): string | null =>
    typeof value === "string" && value.trim() ? value.trim() : null;
  if (agent === "claude") return pick(env.ANTHROPIC_BASE_URL);
  if (agent === "codex") {
    const fromToml =
      typeof settings.config === "string" ? pick(extractCodexBaseUrl(settings.config)) : null;
    if (fromToml) return fromToml;
    return (
      pick(settings.baseUrl) ??
      pick(settings.baseURL) ??
      pick(settings.base_url) ??
      pick(env.OPENAI_BASE_URL)
    );
  }
  return pick(env.GOOGLE_GEMINI_BASE_URL);
}

/** 供应商声明的模型注入键（Anthropic 档位模型与主模型；Gemini 主模型）。 */
export function providerModelEnvironment(
  agent: AgentId,
  provider: Provider,
): Record<string, string> {
  const settings = provider.settingsConfig as Record<string, unknown>;
  const env = (settings?.env ?? {}) as Record<string, unknown>;
  const modelEnvironment: Record<string, string> = {};
  const copy = (name: string): void => {
    const value = env[name];
    if (typeof value === "string" && value) modelEnvironment[name] = value;
  };
  if (agent === "claude") {
    for (const name of [
      "ANTHROPIC_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_SMALL_FAST_MODEL",
    ]) copy(name);
  } else if (agent === "gemini") {
    copy("GEMINI_MODEL");
    if (!("GEMINI_MODEL" in modelEnvironment)) {
      const model = settings.model;
      if (typeof model === "string" && model) modelEnvironment.GEMINI_MODEL = model;
      else if (model && typeof model === "object" && typeof (model as Record<string, unknown>).name === "string") {
        modelEnvironment.GEMINI_MODEL = (model as Record<string, unknown>).name as string;
      }
    }
  } else if (agent === "codex") {
    copy("OPENAI_BASE_URL");
  }
  return modelEnvironment;
}

export interface LaunchOverridesInput {
  agent: AgentId;
  authentication: AuthenticationMethod;
  /** 解析后的生效绑定（inherit 已由调用方回落到全局默认）。 */
  binding: EffectiveBinding;
  /** 本地代理引擎监听端口；undefined = 引擎未监听。 */
  listenPort?: number;
  bindingId: string;
  /** 写给客户端的代理主机（proxy-client-host；cc-switch clientHost 语义：空 = 回环推导）。 */
  clientHost?: string;
  /** 已解密的 API Key（api-key 档案直连态使用）；route 态不需要。 */
  apiKey?: string;
}

/**
 * 按生效绑定计算要注入的启动环境覆写。非 api-key 档案一律零注入（native-oauth /
 * host-login 档案持有自身登录态；'none' 无凭据），供应商绑定对它们不生效。
 * route 态把 base URL 指向回环代理并把凭据名占位。Claude 的占位符只落
 * ANTHROPIC_AUTH_TOKEN、绝不落 ANTHROPIC_API_KEY（cc-switch claude.rs:1107-1129
 * route_mode_always_places_the_placeholder_in_auth_token）：占位符落在 API_KEY 上会被
 * Claude Code 当成用户自定义 API key 弹确认框（#8104），两键同值还会触发
 * 「Both ANTHROPIC_AUTH_TOKEN and ANTHROPIC_API_KEY set」警告（#4919）。直连态注入
 * 供应商 base URL 与已解密凭据。
 */
export function resolveLaunchOverridesForBinding(
  input: LaunchOverridesInput,
): Record<string, string | null> {
  const { agent, authentication, binding, listenPort, bindingId, clientHost } = input;
  // 非 api-key 档案：自身登录态，任何绑定都不生效。
  if (authentication !== "api-key") return {};

  if (binding.mode === "route") {
    if (listenPort === undefined) {
      throw new LaunchOverrideError(
        "AGENT_PROXY_UNAVAILABLE",
        "本地代理服务未运行：请在「设置 → Agent 配置」启动路由，或将该工作区恢复直连",
        503,
      );
    }
    // Keep model hints from the selected supplier, then apply the local endpoint.
    const overrides: Record<string, string | null> = binding.provider ? providerModelEnvironment(agent, binding.provider) : {};
    if (agent === "claude") {
      overrides.ANTHROPIC_BASE_URL = proxyRouteUrl(listenPort, bindingId, "claude", clientHost);
      // cc-switch claude.rs:1107-1129：用 AUTH_TOKEN 承载占位符，并清除 Profile 的 API Key，
      // 让 Claude 只发送一种认证头。上游凭据由代理引擎注入。
      overrides.ANTHROPIC_AUTH_TOKEN = PROXY_AUTH_PLACEHOLDER;
      overrides.ANTHROPIC_API_KEY = null;
    } else if (agent === "codex") {
      overrides.OPENAI_BASE_URL = proxyRouteUrl(listenPort, bindingId, "codex", clientHost);
      overrides.OPENAI_API_KEY = PROXY_AUTH_PLACEHOLDER;
    } else {
      overrides.GOOGLE_GEMINI_BASE_URL = proxyRouteUrl(listenPort, bindingId, "gemini", clientHost);
      overrides.GEMINI_API_KEY = PROXY_AUTH_PLACEHOLDER;
    }
    return overrides;
  }

  // 直连指定供应商。
  const provider = binding.provider;
  if (!provider) {
    throw new LaunchOverrideError(
      "LAUNCH_OVERRIDE_INVALID",
      "供应商绑定缺少供应商记录；请重新保存该绑定",
    );
  }
  const overrides: Record<string, string | null> = providerModelEnvironment(agent, provider);
  const baseUrl = providerBaseUrl(agent, provider);
  if (input.apiKey && !baseUrl && provider.category !== 'official') {
    throw new LaunchOverrideError('LAUNCH_OVERRIDE_INVALID', '指定供应商直连需要供应商的请求地址');
  }
  if (baseUrl) {
    if (agent === "claude") overrides.ANTHROPIC_BASE_URL = baseUrl;
    else if (agent === "codex") overrides.OPENAI_BASE_URL = baseUrl;
    else overrides.GOOGLE_GEMINI_BASE_URL = baseUrl;
  }
  if (input.apiKey !== undefined && input.apiKey !== "") {
    if (agent === "claude") {
      const field: ClaudeApiKeyField = provider.meta?.apiKeyField ?? "ANTHROPIC_AUTH_TOKEN";
      overrides[field] = input.apiKey;
      overrides[field === "ANTHROPIC_AUTH_TOKEN" ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN"] = null;
    } else if (agent === "codex") {
      overrides.OPENAI_API_KEY = input.apiKey;
    } else {
      overrides.GEMINI_API_KEY = input.apiKey;
    }
  } else {
    throw new LaunchOverrideError(
      "CREDENTIAL_UNREADABLE",
      "指定供应商直连需要该供应商的凭据，请在供应商设置中选择 API Key",
      503,
    );
  }
  return overrides;
}
