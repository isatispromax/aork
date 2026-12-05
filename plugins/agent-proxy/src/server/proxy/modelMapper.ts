/**
 * 模型映射，移植自 cc-switch proxy/model_mapper.rs:10-215。
 *
 * 出处（/home/isatis/gh/cc-switch）：
 * - Claude 档位映射（model_mapper.rs:69-123）：按模型名包含 fable/haiku/opus/sonnet
 *   依次匹配档位模型；fable 未单独配置时归入 opus 档；子代理模型等值（剥 [1M] 比较）
 *   原样放行；否则默认 ANTHROPIC_MODEL；无映射保持原样。
 * - [1M] 后缀剥离（model_mapper.rs:157-169）：Claude Code 用 [1M] 声明百万上下文，
 *   上游不认这个本地标记，转发前剥离（大小写不敏感、允许尾随空白）。
 * - Codex 故障转移换家（model_mapper.rs:171-205）：请求的模型不在这一家的目录里时
 *   改用这一行 config.toml 顶层 model；只在故障转移开启时调用。
 */
import { type AgentId } from '../../shared/../contracts.js';
import { providerModelEnvironment } from '../../shared/launchOverrides.js';
import type { Provider } from '../../shared/types.js';
import { parse as parseToml } from 'smol-toml';

/** cc-switch claude_desktop_config::ONE_M_CONTEXT_MARKER 的等价剥离。 */
export function stripOneMSuffixForUpstream(model: string): string {
  const trimmed = model.trimEnd();
  const lower = trimmed.toLowerCase();
  return lower.endsWith('[1m]') ? trimmed.slice(0, -4).trimEnd() : model;
}

export function stripOneMSuffixFromBody(body: Record<string, unknown>): Record<string, unknown> {
  const model = body['model'];
  if (typeof model !== 'string') return body;
  const stripped = stripOneMSuffixForUpstream(model);
  if (stripped === model) return body;
  return { ...body, model: stripped };
}

export interface ModelMapping {
  haikuModel?: string;
  sonnetModel?: string;
  opusModel?: string;
  fableModel?: string;
  subagentModel?: string;
  defaultModel?: string;
}

function envString(env: Record<string, unknown>, name: string): string | undefined {
  const value = env[name];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** ModelMapping::from_provider（model_mapper.rs:21-56）。 */
export function buildModelMapping(provider: Provider): ModelMapping {
  const settings = provider.settingsConfig as Record<string, unknown>;
  const env = (settings?.env ?? {}) as Record<string, unknown>;
  // 档位主键沿用 shared/launchOverrides.providerModelEnvironment 的键位，fable 与
  // 子代理模型按 model_mapper.rs 原字段名补齐（launchOverrides 不裁这两个键）。
  const environment = providerModelEnvironment('claude', provider);
  const mapping: ModelMapping = {};
  const assign = (key: keyof ModelMapping, value: string | undefined): void => {
    if (value !== undefined) mapping[key] = value;
  };
  assign('haikuModel', environment['ANTHROPIC_DEFAULT_HAIKU_MODEL']);
  assign('sonnetModel', environment['ANTHROPIC_DEFAULT_SONNET_MODEL']);
  assign('opusModel', environment['ANTHROPIC_DEFAULT_OPUS_MODEL']);
  assign('fableModel', envString(env, 'ANTHROPIC_DEFAULT_FABLE_MODEL'));
  assign('subagentModel', envString(env, 'CLAUDE_CODE_SUBAGENT_MODEL'));
  assign('defaultModel', environment['ANTHROPIC_MODEL']);
  return mapping;
}

export function hasModelMapping(mapping: ModelMapping): boolean {
  return mapping.haikuModel !== undefined || mapping.sonnetModel !== undefined || mapping.opusModel !== undefined || mapping.fableModel !== undefined || mapping.subagentModel !== undefined || mapping.defaultModel !== undefined;
}

/** ModelMapping::map_model（model_mapper.rs:69-123）。 */
export function mapModelWithMapping(originalModel: string, mapping: ModelMapping): string {
  const modelLower = originalModel.toLowerCase();
  if (modelLower.includes('fable')) {
    if (mapping.fableModel !== undefined) return mapping.fableModel;
    // 未单独配置 fable 档归入 opus 档（与官方分类器降级方向一致）。
    if (mapping.opusModel !== undefined) return mapping.opusModel;
  }
  if (modelLower.includes('haiku') && mapping.haikuModel !== undefined) return mapping.haikuModel;
  if (modelLower.includes('opus') && mapping.opusModel !== undefined) return mapping.opusModel;
  if (modelLower.includes('sonnet') && mapping.sonnetModel !== undefined) return mapping.sonnetModel;
  if (mapping.subagentModel !== undefined) {
    if (stripOneMSuffixForUpstream(originalModel) === stripOneMSuffixForUpstream(mapping.subagentModel)) {
      return originalModel;
    }
  }
  if (mapping.defaultModel !== undefined) return mapping.defaultModel;
  return originalModel;
}

export interface ModelMappingResult {
  body: Record<string, unknown>;
  /** 客户端请求的原始模型名（body.model 剥 [1M] 前）。 */
  originalModel?: string | undefined;
  /** 映射后的出站模型名；未映射时为 undefined。 */
  outboundModel?: string | undefined;
}

/** apply_model_mapping（model_mapper.rs:129-155）：Claude 请求体档位映射 + [1M] 剥离。 */
export function mapClaudeModelForRequest(inputBody: Record<string, unknown>, provider: Provider): ModelMappingResult {
  let body = stripOneMSuffixFromBody(inputBody);
  const originalModel = typeof body['model'] === 'string' ? body['model'] : undefined;
  const mapping = buildModelMapping(provider);
  if (!hasModelMapping(mapping) || originalModel === undefined) {
    return originalModel === undefined ? { body } : { body, originalModel };
  }
  const mapped = mapModelWithMapping(originalModel, mapping);
  if (mapped !== originalModel) {
    body = { ...body, model: mapped };
    return { body, originalModel, outboundModel: mapped };
  }
  return { body, originalModel };
}

/** codex_top_level_model（codex_config.rs:140-146）：config.toml 顶层 model 字段。 */
export function codexOwnModel(provider: Provider): string | undefined {
  const settings = provider.settingsConfig as Record<string, unknown>;
  const configText = settings?.config;
  if (typeof configText !== 'string' || !configText.trim()) return undefined;
  try {
    const doc = parseToml(configText) as unknown;
    if (doc === null || typeof doc !== 'object') return undefined;
    const model = (doc as Record<string, unknown>)['model'];
    return typeof model === 'string' && model.trim() ? model.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * map_codex_failover_model（model_mapper.rs:171-205）：故障转移换家时，请求的模型
 * 这一家不认（不在其发布目录里）就换成这一行 config.toml 顶层 model。
 * aork 引擎侧无 Stack 目录数据源，发布集 = 该行自己的 model；官方卡等无 model 的行
 * 原样放行（与 cc-switch「行里没有模型：不知道该换成什么」分支一致）。
 */
export function mapCodexFailoverModel(body: Record<string, unknown>, provider: Provider, agent: AgentId): Record<string, unknown> {
  if (agent !== 'codex') return body;
  const requested = body['model'];
  if (typeof requested !== 'string') return body;
  const own = codexOwnModel(provider);
  if (own === undefined) return body;
  if (requested === own) return body;
  return { ...body, model: own };
}

/** 按 Agent 生成入站请求体的模型映射（Claude 档位 / Codex 换家）。 */
export function mapRequestModel(body: Record<string, unknown>, provider: Provider, agent: AgentId, failoverChain: boolean): ModelMappingResult {
  if (agent === 'claude') return mapClaudeModelForRequest(body, provider);
  const originalModel = typeof body['model'] === 'string' ? body['model'] : undefined;
  if (agent === 'codex' && failoverChain) {
    const mapped = mapCodexFailoverModel(body, provider, agent);
    const outboundModel = typeof mapped['model'] === 'string' ? mapped['model'] : undefined;
    if (originalModel !== undefined && outboundModel !== undefined && outboundModel !== originalModel) {
      return { body: mapped, originalModel, outboundModel };
    }
    return { body: mapped, originalModel };
  }
  return originalModel === undefined ? { body } : { body, originalModel };
}
