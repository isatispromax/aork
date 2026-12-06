/**
 * 供应商表单主体（源：/home/isatis/gh/cc-switch/src/components/providers/forms/
 * ProviderForm.tsx 的 claude/codex/gemini 三分支裁剪移植）：
 * - 两步预设选择器 + 基本信息（名称/官网/备注/图标选择器）+ 按 Agent 分发字段 + 配置编辑器；
 * - 预设应用走 applyTemplateValues（模板变量）与各 Agent 的结构化投影；
 * - JSON/TOML 双向同步：字段编辑写回 settingsConfig 文本，编辑器改动回填结构化字段；
 * - 提交软校验（空名/空端点/空 Key → 确认框「仍要保存」）；zod providerSchema 校验
 *   settingsConfig JSON（错误含中文定位）；
 * - meta 组装：apiFormat / apiKeyField / isFullUrl / billingMultiplier / customUserAgent /
 *   endpointAutoSelect / custom_endpoints（与 upstreamFormatFor 的数据源契约一致）；
 * - react-hook-form / TanStack 不可用（无依赖）：表单为受控 state + zod 提交校验。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { providerSchema, type ProviderFormData } from '../shared/schemas/providerForm.js';
import type { AgentId } from '../contracts.js';
import { AGENT_LABELS, PROXY_AUTH_PLACEHOLDER } from '../contracts.js';
import { AGENT_PROXY } from '../contracts.js';
import type { ClaudeApiKeyField, CodexApiFormat, CodexCatalogModel, CodexChatEffortParam, CodexChatReasoning, CustomEndpoint, EndpointCandidate, PromptCacheRoutingMode, Provider, ProviderCategory, ProviderMeta } from '../shared/types.js';
import { providerPresets, type ProviderPreset, type TemplateValueConfig } from '../shared/presets/claudeProviderPresets.js';
import { codexProviderPresets, type CodexProviderPreset } from '../shared/presets/codexProviderPresets.js';
import { geminiProviderPresets, type GeminiProviderPreset } from '../shared/presets/geminiProviderPresets.js';
import { getCodexCustomTemplate } from '../shared/presets/codexTemplates.js';
import { applyTemplateValues, applyTemplateValuesToConfigString, getApiKeyFromConfig, hasApiKeyField, setApiKeyInConfig } from '../shared/providerConfigUtils.js';
import {
  codexApiFormatFromWireApi,
  extractCodexAgentsMaxThreads,
  extractCodexAgentsString,
  extractCodexBaseUrl,
  extractCodexExperimentalBearerToken,
  extractCodexModelName,
  extractCodexMultiAgentV2Total,
  extractCodexWireApi,
  setCodexAgentsMaxThreads,
  setCodexAgentsString,
  setCodexBaseUrl as setCodexBaseUrlInConfig,
  setCodexModelName,
  setCodexWireApi,
  updateCodexExperimentalBearerToken,
} from '../shared/codex/toml.js';
import { normalizeTomlText } from '../shared/codex/textNormalization.js';
import { extractProviderBaseUrl } from '../shared/codex/toml.js';
import { buildLocalProxyRequestOverrides, formatRequestOverrideObject, parseHeaderOverrideJson } from '../shared/requestOverrides.js';
import { resolveModelMetadata } from '../shared/modelMetadata.js';
import type { ModelsDevResponse } from '../shared/modelsDev.js';
import { codexPresetModelSources } from '../shared/presets/presetModelMetadata.js';
import { fillCodexCatalogModel, metadataFilledAnything } from './modelMetadataFill.js';
import { ChoiceField, ConfirmDialog, FieldLabel, FullScreenPanel, HoverTip, ImeSafeInput, PROXY_UI_TEXT, TextField, joinClasses, toast, type ConfirmDialogState, type PresetEntry } from './shared.js';
import { PARTNER_PROMOTIONS, presetDisplayName } from './text.js';
import { ProviderPresetSelector } from './ProviderPresetSelector.js';
import { BrandIcon } from './brandIcons.js';
import { IconPicker } from './IconPicker.js';
import { ClaudeFormFields, type ClaudeModelEnvField, type ClaudeReasoningEffortChoice } from './fields/ClaudeFormFields.js';
import { CodexFormFields } from './fields/CodexFormFields.js';
import { GeminiFormFields } from './fields/GeminiFormFields.js';
import { REASONING_LEVELS } from './fields/ReasoningLevelsPicker.js';
import { EndpointSpeedTest } from './EndpointSpeedTest.js';
import { ClaudeConfigEditor, CodexConfigEditor, GeminiConfigEditor } from './ConfigEditors.js';
import type { FetchedModel } from './fields/ModelInputWithFetch.js';
import type { UiRuntime } from '@aork/sdk/client';
import styles from './proxy.module.css';

// ---------------------------------------------------------------------------
// 默认配置模板（helpers/opencodeFormUtils 的 claude/codex/gemini 段）
// ---------------------------------------------------------------------------

const CLAUDE_DEFAULT_CONFIG = JSON.stringify({ env: {} }, null, 2);
const GEMINI_DEFAULT_CONFIG = JSON.stringify({ env: {}, config: {} }, null, 2);

/** auto mode 的服务端检查只有官方端点支持，经网关时 Claude Code 每个会话都会弹一次
 * 需要确认的提示；设成 "0" 改用 Claude Code 自己的检查（cc claudeEditorOverlay.ts
 * withClaudeGatewayDefaults 同源）：除官方和云厂商外默认补上，预设自己写了的以预设为准。 */
const CLAUDE_AUTO_MODE_SERVER_ENV = 'CLAUDE_CODE_AUTO_MODE_SERVER';
function withClaudeGatewayDefaults(fields: Record<string, unknown>, category: ProviderCategory | undefined): Record<string, unknown> {
  if (category === 'official' || category === 'cloud_provider') return fields;
  const env = fields.env !== null && typeof fields.env === 'object' && !Array.isArray(fields.env) ? (fields.env as Record<string, unknown>) : {};
  if (CLAUDE_AUTO_MODE_SERVER_ENV in env) return fields;
  return { ...fields, env: { ...env, [CLAUDE_AUTO_MODE_SERVER_ENV]: '0' } };
}

/** 编辑时已托管 Key 的输入框占位（目标文案：框内留空，填新值才新建凭据）。 */
const SAVED_KEY_PLACEHOLDER = '已保存，留空则保持不变';

/** 表单提交值：ProviderFormData 之外带预设来源与组装好的 meta。 */
export interface ProviderFormValues extends ProviderFormData {
  presetId?: string | undefined;
  presetCategory?: ProviderCategory | undefined;
  /** 组装后的供应商元数据（apiFormat 等，upstreamFormatFor 的数据源）。 */
  meta?: ProviderMeta | undefined;
  category?: ProviderCategory | undefined;
  /** 编辑时的原 id（改名即换 id 的语义由服务端处理）。 */
  originalId?: string | undefined;
  selectedCredentialRef?: string;
}

export interface ProviderFormInitialData {
  id?: string;
  name?: string;
  websiteUrl?: string;
  notes?: string;
  settingsConfig?: Record<string, unknown>;
  apiKeyRef?: string;
  category?: ProviderCategory;
  meta?: ProviderMeta;
  icon?: string;
  iconColor?: string;
}

export interface ProviderFormProps {
  agent: AgentId;
  runtime: UiRuntime;
  credentials?: ReadonlyArray<{ id: string; label: string }>;
  /** 编辑时传原行投影；新增不传。 */
  initialData?: ProviderFormInitialData | undefined;
  /** 打开表单时正在看的模式格（页头「添加供应商」带进来；cc formModeView 语义）。
   * 聚合未落地、直连/路由布局相同：先透传不分支，聚合引擎落地后按它选布局。 */
  modeView?: 'direct' | 'route' | undefined;
  /** 应用实际处于直连且选中了非 anthropic 格式时的后果提示（cc directModeFormatNotice）：
   * 'inUse'=正在直连用的这张卡，'switch'=别的卡；路由模式不传。 */
  directModeFormatNotice?: 'inUse' | 'switch' | undefined;
  /** form 元素 id：底栏主按钮经 form 属性跨树提交（cc Add/EditProviderDialog 同款）。 */
  formId: string;
  /** 提交中的对外上报（含软校验确认框里的提交）：外壳据此禁用底栏主按钮并显示旋转图标。 */
  onSubmittingChange?: ((busy: boolean) => void) | undefined;
  /** 新增时选预设步 / 表单步变化上报：外壳据此切换正文内边距与未保存登记（cc pick 步同语义）。 */
  onPresetStepChange?: ((step: 'pick' | 'form') => void) | undefined;
  /** 外壳请求回第 1 步（新增第 2 步的顶栏返回 / ESC，cc AddProviderDialog handlePanelClose
   * 先回 pick 不丢状态）：信号自增一次回一步，表单与选择器一起回到选预设。 */
  backToPickSignal?: number | undefined;
  onSubmit: (values: ProviderFormValues) => Promise<void> | void;
}

type AnyAgentPreset = ProviderPreset | CodexProviderPreset | GeminiProviderPreset;

/** zod 字段级错误（key = providerSchema 的 path[0]）。 */
type FieldErrors = Partial<Record<'name' | 'websiteUrl' | 'notes' | 'settingsConfig', string>>;

/** 倍率合法：留空（=1 倍）或 0–1000 的数字（cc BillingMultiplierField.isValidBillingMultiplier）。 */
function isValidBillingMultiplier(raw: string): boolean {
  const value = raw.trim();
  return value === '' || (/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) && Number(value) >= 0 && Number(value) <= 1000);
}

/** 入库占位符不回显：PROXY_MANAGED → 空串（模板值原样保留显示）。 */
function hideManagedApiKey(raw: string): string {
  return raw.trim() === PROXY_AUTH_PLACEHOLDER ? '' : raw;
}

/** auth.json 缺 OPENAI_API_KEY 时回退 config.toml 的 experimental_bearer_token
 * （cc useCodexConfigState.pickCodexApiKey：Mobile 兼容形态，保留 ChatGPT 登录态但用第三方 token）。 */
function pickCodexApiKey(authText: string, configText: string): string {
  try {
    const auth = JSON.parse(authText || '{}') as Record<string, unknown>;
    const key = auth.OPENAI_API_KEY;
    if (typeof key === 'string' && key) return key;
  } catch {
    // auth.json 解析失败直接走 TOML 回退
  }
  return extractCodexExperimentalBearerToken(configText) ?? '';
}

/** 目录行 load 映射（cc mapCodexCatalogModelForForm）：隐藏能力字段 load→save 原样保留，
 * 否则编辑保存会静默清空逐模型声明（baseInstructions / 并行工具 / 图像模态）；
 * DB SSOT 为 camelCase、导入的 cc-switch 记录可能是 snake_case，双格式兼容。 */
function mapCodexCatalogModelForForm(item: unknown): CodexCatalogModel {
  const row = (item ?? {}) as Record<string, unknown>;
  const bool = (camel: string, snake: string): boolean | undefined => {
    if (typeof row[camel] === 'boolean') return row[camel] as boolean;
    if (typeof row[snake] === 'boolean') return row[snake] as boolean;
    return undefined;
  };
  const str = (camel: string, snake: string): string | undefined => {
    if (typeof row[camel] === 'string') return row[camel] as string;
    if (typeof row[snake] === 'string') return row[snake] as string;
    return undefined;
  };
  const strArray = (camel: string, snake: string): string[] | undefined => {
    if (Array.isArray(row[camel])) return row[camel] as string[];
    if (Array.isArray(row[snake])) return row[snake] as string[];
    return undefined;
  };
  const contextWindowRaw = row.contextWindow ?? row.context_window;
  const contextWindow = typeof contextWindowRaw === 'string' || typeof contextWindowRaw === 'number' ? contextWindowRaw : undefined;
  const supportsParallelToolCalls = bool('supportsParallelToolCalls', 'supports_parallel_tool_calls');
  const inputModalities = strArray('inputModalities', 'input_modalities');
  const baseInstructions = str('baseInstructions', 'base_instructions');
  const reasoningLevels = strArray('reasoningLevels', 'reasoning_levels');
  const defaultReasoningLevel = str('defaultReasoningLevel', 'default_reasoning_level');
  return {
    model: typeof row.model === 'string' ? row.model : '',
    ...(typeof row.displayName === 'string' ? { displayName: row.displayName } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(typeof row.fast === 'boolean' ? { fast: row.fast } : {}),
    ...(typeof row.lite === 'boolean' ? { lite: row.lite } : {}),
    ...(supportsParallelToolCalls !== undefined ? { supportsParallelToolCalls } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(baseInstructions ? { baseInstructions } : {}),
    ...(reasoningLevels && reasoningLevels.length > 0 ? { reasoningLevels } : {}),
    ...(defaultReasoningLevel ? { defaultReasoningLevel } : {}),
  };
}

/** 目录行保存归一（cc normalizeCodexCatalogModelsForSave）：trim 模型名、去重、丢空行，
 * 隐藏能力字段原样保留。 */
function normalizeCodexCatalogModelsForSave(models: CodexCatalogModel[]): CodexCatalogModel[] {
  const seen = new Set<string>();
  const normalized: CodexCatalogModel[] = [];
  for (const item of models) {
    const model = item.model.trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    const displayName = item.displayName?.trim();
    const rawContextWindow = String(item.contextWindow ?? '').replace(/[^\d]/g, '');
    const contextWindow = rawContextWindow ? Number.parseInt(rawContextWindow, 10) : undefined;
    const inputModalities = item.inputModalities?.filter(modality => typeof modality === 'string' && modality.trim());
    const baseInstructions = item.baseInstructions?.trim();
    const reasoningLevels = item.reasoningLevels?.filter(level => typeof level === 'string' && level.trim()).map(level => level.trim());
    const defaultReasoningLevel = item.defaultReasoningLevel?.trim();
    normalized.push({
      model,
      ...(displayName ? { displayName } : {}),
      ...(contextWindow !== undefined && contextWindow > 0 ? { contextWindow } : {}),
      ...(typeof item.fast === 'boolean' ? { fast: item.fast } : {}),
      ...(typeof item.lite === 'boolean' ? { lite: item.lite } : {}),
      ...(typeof item.supportsParallelToolCalls === 'boolean' ? { supportsParallelToolCalls: item.supportsParallelToolCalls } : {}),
      ...(inputModalities && inputModalities.length > 0 ? { inputModalities } : {}),
      ...(baseInstructions ? { baseInstructions } : {}),
      ...(reasoningLevels && reasoningLevels.length > 0 ? { reasoningLevels } : {}),
      ...(defaultReasoningLevel ? { defaultReasoningLevel } : {}),
    });
  }
  return normalized;
}

/** Chat 思考能力开启时的 effort 参数归一（cc helpers/codexChatReasoning）：
 * 认 reasoning.effort 就保留对象形态，其余一律落顶层 reasoning_effort。 */
const normalizeEnabledCodexChatEffortParam = (effortParam?: string): CodexChatEffortParam => (effortParam === 'reasoning.effort' ? 'reasoning.effort' : 'reasoning_effort');

/** 思考能力保存归一（cc ProviderForm.normalizeCodexChatReasoningForSave）：显式配置过
 * （哪怕全关）落显式关断对象，从未配置（{}）不落键。 */
function normalizeCodexChatReasoningForSave(value?: CodexChatReasoning): CodexChatReasoning | undefined {
  const supportsEffort = value?.supportsEffort === true;
  const supportsThinking = value?.supportsThinking === true || supportsEffort;
  const hasExplicitConfig = value !== undefined && Object.keys(value).length > 0;
  if (!supportsThinking && !supportsEffort) {
    return hasExplicitConfig
      ? { supportsThinking: false, supportsEffort: false, thinkingParam: 'none', effortParam: 'none', outputFormat: value?.outputFormat ?? 'auto' }
      : undefined;
  }
  return {
    supportsThinking,
    supportsEffort,
    thinkingParam: supportsThinking ? (value?.thinkingParam ?? 'thinking') : 'none',
    effortParam: supportsEffort ? normalizeEnabledCodexChatEffortParam(value?.effortParam) : 'none',
    ...(supportsEffort ? { effortValueMode: value?.effortValueMode ?? 'passthrough' } : {}),
    outputFormat: value?.outputFormat ?? 'auto',
  };
}

/** 编辑初值没有 meta.apiKeyField 时按 env 推断（cc ProviderForm 608-618）：配置里
 * 只有 ANTHROPIC_API_KEY 就认 API_KEY，否则 AUTH_TOKEN。 */
function claudeApiKeyFieldFromEnv(settingsConfigText: string, agent: AgentId): ClaudeApiKeyField | undefined {
  if (agent !== 'claude') return undefined;
  try {
    const env = (JSON.parse(settingsConfigText || '{}')?.env ?? {}) as Record<string, unknown>;
    return env.ANTHROPIC_API_KEY !== undefined && env.ANTHROPIC_AUTH_TOKEN === undefined ? 'ANTHROPIC_API_KEY' : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// 预设清单（先编号再过滤 hidden：id 里的序号是原数组下标，回查靠它）
// ---------------------------------------------------------------------------

function buildPresetEntries(agent: AgentId): PresetEntry[] {
  if (agent === 'codex') {
    return codexProviderPresets
      .map<PresetEntry>((preset, index) => ({ id: `codex-${index}`, preset: preset as unknown as PresetEntry['preset'] }))
      .filter(entry => !(entry.preset as unknown as CodexProviderPreset).hidden);
  }
  if (agent === 'gemini') {
    return geminiProviderPresets.map<PresetEntry>((preset, index) => ({ id: `gemini-${index}`, preset: preset as unknown as PresetEntry['preset'] }));
  }
  return providerPresets
    .map<PresetEntry>((preset, index) => ({ id: `claude-${index}`, preset: preset as unknown as PresetEntry['preset'] }))
    .filter(entry => !(entry.preset as unknown as ProviderPreset).hidden);
}

/** Claude 模型字段解析（useModelState.parseModelsFromConfig 全段）：各档回落链镜像
 * 运行时映射链（Haiku=HAIKU‖SMALL_FAST‖主模型、Sonnet/Opus=档位‖主模型‖SMALL_FAST、
 * Fable=FABLE‖Opus），保证 UI 展示与代理实际转发的模型一致。 */
interface ClaudeModelState {
  model: string;
  haiku: string;
  haikuName: string;
  sonnet: string;
  sonnetName: string;
  opus: string;
  opusName: string;
  fable: string;
  fableName: string;
  subagent: string;
}
const CLAUDE_ONE_M_MARKER = '[1m]';
function stripClaudeOneMMarker(model: string): string {
  const trimmedEnd = model.trimEnd();
  if (!trimmedEnd.toLowerCase().endsWith(CLAUDE_ONE_M_MARKER)) return model;
  return trimmedEnd.slice(0, -CLAUDE_ONE_M_MARKER.length).trimEnd();
}
function parseClaudeModels(settingsConfig: string): ClaudeModelState {
  try {
    const env = (JSON.parse(settingsConfig || '{}')?.env ?? {}) as Record<string, unknown>;
    const text = (key: string) => (typeof env[key] === 'string' ? (env[key] as string) : '');
    const model = text('ANTHROPIC_MODEL');
    const small = text('ANTHROPIC_SMALL_FAST_MODEL');
    const haiku = text('ANTHROPIC_DEFAULT_HAIKU_MODEL') || small || model;
    const sonnet = text('ANTHROPIC_DEFAULT_SONNET_MODEL') || model || small;
    const opus = text('ANTHROPIC_DEFAULT_OPUS_MODEL') || model || small;
    const fable = text('ANTHROPIC_DEFAULT_FABLE_MODEL') || opus;
    return {
      model,
      haiku,
      haikuName: text('ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME') || stripClaudeOneMMarker(haiku),
      sonnet,
      sonnetName: text('ANTHROPIC_DEFAULT_SONNET_MODEL_NAME') || stripClaudeOneMMarker(sonnet),
      opus,
      opusName: text('ANTHROPIC_DEFAULT_OPUS_MODEL_NAME') || stripClaudeOneMMarker(opus),
      fable,
      fableName: text('ANTHROPIC_DEFAULT_FABLE_MODEL_NAME') || stripClaudeOneMMarker(fable),
      subagent: text('CLAUDE_CODE_SUBAGENT_MODEL'),
    };
  } catch {
    return { model: '', haiku: '', haikuName: '', sonnet: '', sonnetName: '', opus: '', opusName: '', fable: '', fableName: '', subagent: '' };
  }
}

/** Gemini .env 文本 ↔ 对象（cc useGeminiConfigState 同语义）：解析不剥 export、不剥
 * 成对引号；生成时三键排前（空串不输出），其余键只收字符串、按对象原序。 */
function envStringToObj(envText: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of envText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const index = trimmed.indexOf('=');
    if (index <= 0) continue;
    const key = trimmed.slice(0, index).trim();
    if (key) result[key] = trimmed.slice(index + 1).trim();
  }
  return result;
}

/** 生成时排前的三键（cc useGeminiConfigState.envObjToString priorityKeys 同序）。 */
const GEMINI_ENV_PRIORITY_KEYS: readonly string[] = ['GOOGLE_GEMINI_BASE_URL', 'GEMINI_API_KEY', 'GEMINI_MODEL'];

function envObjToString(env: Record<string, unknown>): string {
  const lines: string[] = [];
  const addedKeys = new Set<string>();
  for (const key of GEMINI_ENV_PRIORITY_KEYS) {
    const value = env[key];
    if (typeof value === 'string' && value) {
      lines.push(`${key}=${value}`);
      addedKeys.add(key);
    }
  }
  for (const [key, value] of Object.entries(env)) {
    if (!addedKeys.has(key) && typeof value === 'string') lines.push(`${key}=${value}`);
  }
  return lines.join('\n');
}

/** 各 Agent 预设的请求地址放的位置（cc useApiKeyLink.presetBaseUrl 的三应用裁剪）：
 * codex 在 config.toml、gemini 在 baseURL（缺席回 env.GOOGLE_GEMINI_BASE_URL）、
 * claude 在 env.ANTHROPIC_BASE_URL。统一 trim / 小写 / 去尾斜杠供地址反查比对。 */
function presetRequestBaseUrl(agent: AgentId, preset: AnyAgentPreset): string {
  if (agent === 'codex') return (extractCodexBaseUrl((preset as CodexProviderPreset).config ?? '') ?? '').trim().toLowerCase().replace(/\/+$/, '');
  if (agent === 'gemini') {
    const geminiPreset = preset as GeminiProviderPreset;
    const raw = typeof geminiPreset.baseURL === 'string' && geminiPreset.baseURL ? geminiPreset.baseURL : (geminiPreset.settingsConfig as { env?: Record<string, unknown> } | undefined)?.env?.GOOGLE_GEMINI_BASE_URL;
    return typeof raw === 'string' ? raw.trim().toLowerCase().replace(/\/+$/, '') : '';
  }
  const settings = (preset as ProviderPreset).settingsConfig as { env?: Record<string, unknown> } | undefined;
  const url = settings?.env?.ANTHROPIC_BASE_URL;
  return typeof url === 'string' ? url.trim().toLowerCase().replace(/\/+$/, '') : '';
}

// ---------------------------------------------------------------------------

export function ProviderForm({ agent, runtime, credentials = [], initialData, modeView, directModeFormatNotice, formId, onSubmittingChange, onPresetStepChange, backToPickSignal, onSubmit }: ProviderFormProps): ReactNode {
  void modeView; // 透传位：聚合引擎落地后按它选布局（cc AddProviderDialog modeView 同缝）。
  const isEditMode = Boolean(initialData);

  // ESC / 滚动锁 / 未保存登记都归外壳（EditorFullScreenPanel）管：表单只管字段与校验。

  // ── 预设 ────────────────────────────────────────────────────────────────
  const presetEntries = useMemo(() => buildPresetEntries(agent), [agent]);
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(isEditMode ? null : 'custom');
  const [activePreset, setActivePreset] = useState<{ id: string; category?: ProviderCategory; isPartner?: boolean } | null>(null);
  // 两步外壳状态对齐（cc presetStep）：新增从选预设步进表单；变化上报给外壳切内边距与登记。
  const [presetStep, setPresetStep] = useState<'pick' | 'form'>(isEditMode ? 'form' : 'pick');
  useEffect(() => {
    onPresetStepChange?.(presetStep);
  }, [presetStep, onPresetStepChange]);
  // 外壳的返回信号（顶栏返回 / ESC 在第 2 步）：表单回第 1 步，已填内容保留（display:none）
  useEffect(() => {
    if ((backToPickSignal ?? 0) > 0) setPresetStep('pick');
  }, [backToPickSignal]);

  // ── 基本信息 ────────────────────────────────────────────────────────────
  const [name, setName] = useState(initialData?.name ?? '');
  const [websiteUrl, setWebsiteUrl] = useState(initialData?.websiteUrl ?? '');
  const [notes, setNotes] = useState(initialData?.notes ?? '');
  const [category, setCategory] = useState<ProviderCategory | undefined>(initialData?.category);
  // 图标（icon-picker）：内置品牌图标名，经选择器改；iconColor 不设编辑入口，随预设
  // 载入（cc form.reset icon/iconColor 同口径）、随提交写入记录。
  const [icon, setIcon] = useState(initialData?.icon ?? '');
  const [iconColor, setIconColor] = useState(initialData?.iconColor ?? '');
  const [iconPickerOpen, setIconPickerOpen] = useState(false);

  // ── settingsConfig（三 Agent 各自的结构化投影 + 文本真相）───────────────
  const initialConfigText = useMemo(() => (initialData?.settingsConfig ? JSON.stringify(initialData.settingsConfig, null, 2) : agent === 'codex' ? '' : agent === 'gemini' ? GEMINI_DEFAULT_CONFIG : CLAUDE_DEFAULT_CONFIG), [initialData, agent]);
  // claude：settingsConfig 即 settings.json 文本
  const [claudeConfig, setClaudeConfig] = useState(initialConfigText);
  // codex：auth.json 文本 + config.toml 文本
  const [codexAuth, setCodexAuth] = useState(() => {
    if (initialData?.settingsConfig && typeof (initialData.settingsConfig as Record<string, unknown>).auth === 'object') {
      return JSON.stringify((initialData.settingsConfig as Record<string, unknown>).auth, null, 2);
    }
    return JSON.stringify({ OPENAI_API_KEY: '' }, null, 2);
  });
  const [codexConfig, setCodexConfig] = useState(() => {
    const config = initialData?.settingsConfig ? (initialData.settingsConfig as Record<string, unknown>).config : undefined;
    return typeof config === 'string' ? config : getCodexCustomTemplate().config;
  });
  // gemini：.env 文本 + config.json 文本
  const [geminiEnv, setGeminiEnv] = useState(() => {
    const env = initialData?.settingsConfig ? (initialData.settingsConfig as Record<string, unknown>).env : undefined;
    return env && typeof env === 'object' ? envObjToString(env as Record<string, unknown>) : '';
  });
  const [geminiConfig, setGeminiConfig] = useState(() => {
    const config = initialData?.settingsConfig ? (initialData.settingsConfig as Record<string, unknown>).config : undefined;
    return config && typeof config === 'object' ? JSON.stringify(config, null, 2) : '{}';
  });

  // ── API Key / Base URL（与 settingsConfig 双向同步）─────────────────────
  const appTypeOf = agent === 'codex' ? 'codex' : agent === 'gemini' ? 'gemini' : undefined;
  // 编辑时入库 Key 是 PROXY_MANAGED 占位符：框内留空（占位「已保存，留空则保持不变」），
  // 模板值（${...}）不是秘密，原样显示；填了新值才会新建凭据（client.tsx 抽取段）。
  const [hasSavedApiKey, setHasSavedApiKey] = useState(() => Boolean(initialData?.apiKeyRef) || getApiKeyFromConfig(initialConfigText, appTypeOf).trim() === PROXY_AUTH_PLACEHOLDER);
  const [selectedCredentialRef, setSelectedCredentialRef] = useState('');
  const [apiKeyTouched, setApiKeyTouched] = useState(false);
  const [claudeApiKey, setClaudeApiKey] = useState(() => hideManagedApiKey(getApiKeyFromConfig(initialConfigText, appTypeOf)));
  const [geminiApiKey, setGeminiApiKey] = useState(() => hideManagedApiKey(getApiKeyFromConfig(initialConfigText, 'gemini')));

  const [claudeBaseUrl, setClaudeBaseUrl] = useState(() => {
    try {
      const env = (JSON.parse(initialConfigText || '{}')?.env ?? {}) as Record<string, unknown>;
      // 初值 trim（cc useBaseUrlState readEnvUrl 同口径）
      return typeof env.ANTHROPIC_BASE_URL === 'string' ? env.ANTHROPIC_BASE_URL.trim() : '';
    } catch {
      return '';
    }
  });

  // 编辑前已有的 Key（auth 缺失回 experimental_bearer_token）；PROXY_MANAGED 占位符不回显
  const [codexApiKey, setCodexApiKey] = useState(() => hideManagedApiKey(pickCodexApiKey(codexAuth, codexConfig)));
  const [codexBaseUrl, setCodexBaseUrl] = useState(() => extractCodexBaseUrl(codexConfig) ?? '');
  const [codexModel, setCodexModel] = useState(() => extractCodexModelName(codexConfig) ?? '');
  // 用户正在改地址/模型的那次跳过回填（cc useCodexConfigState isUpdatingCodex*Ref 同语义：
  // 置位后由 setTimeout(0) 复位，回填 effect 按值相等自然短路）
  const skipCodexBaseUrlSyncRef = useRef(false);
  const skipCodexModelSyncRef = useRef(false);

  // 编辑前已有的 modelCatalog（settingsConfig.modelCatalog）：目录行编辑器的初始行；
  // 隐藏能力字段经 mapCodexCatalogModelForForm 原样保留，空模型行丢弃。
  const initialCatalogModels = useMemo<CodexCatalogModel[]>(() => {
    const models = (initialData?.settingsConfig as { modelCatalog?: { models?: unknown } } | undefined)?.modelCatalog?.models;
    if (!Array.isArray(models)) return [];
    return models.map(mapCodexCatalogModelForForm).filter(item => item.model.trim() !== '');
  }, [initialData]);
  // 自动审批模型（modelCatalog.autoReviewModel；空串 = 用 Codex 的默认）。
  const initialAutoReviewModel = useMemo(() => {
    const value = (initialData?.settingsConfig as { modelCatalog?: { autoReviewModel?: unknown } } | undefined)?.modelCatalog?.autoReviewModel;
    return typeof value === 'string' ? value.trim() : '';
  }, [initialData]);
  const [codexCatalogModels, setCodexCatalogModels] = useState<CodexCatalogModel[]>(initialCatalogModels);
  const [codexAutoReviewModel, setCodexAutoReviewModel] = useState(initialAutoReviewModel);

  const [geminiBaseUrl, setGeminiBaseUrl] = useState(() => {
    try {
      const env = (JSON.parse(initialConfigText || '{}')?.env ?? {}) as Record<string, unknown>;
      return typeof env.GOOGLE_GEMINI_BASE_URL === 'string' ? env.GOOGLE_GEMINI_BASE_URL : '';
    } catch {
      return '';
    }
  });
  const [geminiModel, setGeminiModel] = useState(() => {
    try {
      const env = (JSON.parse(initialConfigText || '{}')?.env ?? {}) as Record<string, unknown>;
      return typeof env.GEMINI_MODEL === 'string' ? env.GEMINI_MODEL : '';
    } catch {
      return '';
    }
  });
  const claudeModels = useMemo(() => parseClaudeModels(claudeConfig), [claudeConfig]);
  const updateClaudeEnv = useCallback(
    (key: string, value: string | undefined) => {
      setClaudeConfig(previous => {
        try {
          const config = JSON.parse(previous || '{}') as Record<string, any>;
          if (!config.env) config.env = {};
          if (value === undefined || value === '') delete config.env[key];
          else config.env[key] = value;
          return JSON.stringify(config, null, 2);
        } catch {
          return previous;
        }
      });
    },
    [],
  );

  // meta 草稿（apiFormat 等路由侧元数据）
  const [meta, setMetaState] = useState<MetaDraft>(() => ({
    // 编辑加载：meta.apiFormat 缺席时按 config.toml 的 wire_api 推导（旧数据 wire_api=chat
    // 无 meta 时不再误显示成 Responses；cc ProviderForm initialCodexApiFormat 同口径）
    apiFormat: initialData?.meta?.apiFormat ?? (agent === 'claude' ? 'anthropic' : agent === 'codex' ? (codexApiFormatFromWireApi(extractCodexWireApi(codexConfig)) ?? 'openai_responses') : undefined),
    // 初值：meta.apiKeyField → env 里实际存在的字段推断 → AUTH_TOKEN（cc ProviderForm 608-618）
    apiKeyField: initialData?.meta?.apiKeyField ?? claudeApiKeyFieldFromEnv(initialConfigText, agent) ?? 'ANTHROPIC_AUTH_TOKEN',
    isFullUrl: initialData?.meta?.isFullUrl ?? false,
    claudeReasoningEffort: initialData?.meta?.claudeReasoningEffort ?? 'auto',
    billingMultiplier: initialData?.meta?.billingMultiplier ?? '',
    customUserAgent: initialData?.meta?.customUserAgent ?? '',
    endpointAutoSelect: initialData?.meta?.endpointAutoSelect ?? true,
    // Codex anthropic 上游专有项（cc anthropicAuthField/impersonateClaudeCode/maxOutputTokens）
    codexImpersonateClaudeCode: initialData?.meta?.impersonateClaudeCode === true,
    codexMaxOutputTokens: initialData?.meta?.maxOutputTokens !== undefined ? String(initialData.meta.maxOutputTokens) : '',
    // Codex Chat 格式思考能力与提示词缓存路由（预设值随之载入）
    codexChatReasoning: initialData?.meta?.codexChatReasoning ?? {},
    promptCacheRouting: initialData?.meta?.promptCacheRouting ?? 'auto',
    // 本地代理请求覆盖的编辑态文本（cc localProxyHeadersOverride/localProxyBodyOverride）
    localProxyHeadersOverride: formatRequestOverrideObject(initialData?.meta?.localProxyRequestOverrides?.headers),
    localProxyBodyOverride: formatRequestOverrideObject(initialData?.meta?.localProxyRequestOverrides?.body),
  }));
  const metaRef = useRef(meta);
  metaRef.current = meta;

  const handleClaudeApiKeyChange = useCallback(
    (value: string) => {
      // 写入前 trim（cc useApiKeyState/useCodexConfigState 语义）：状态与配置同用去空白的值
      const trimmed = value.trim();
      setApiKeyTouched(true);
      setClaudeApiKey(trimmed);
      // 补建字段只在非官方/非云厂商类目（cc useApiKeyState.ts:73-74：云厂商走专用鉴权字段、
      // 官方输入框禁用，都不自动创建 Anthropic key 字段）
      setClaudeConfig(previous =>
        setApiKeyInConfig(previous, trimmed, {
          createIfMissing: category !== 'official' && category !== 'cloud_provider',
          apiKeyField: metaRef.current.apiKeyField,
        }),
      );
    },
    [category],
  );

  const handleClaudeBaseUrlChange = useCallback(
    (value: string) => {
      // state 与配置同存 trim 后的值（cc useBaseUrlState.handleClaudeBaseUrlChange 同口径：
      // 输入框显示 trim 值，配置→state 回填 effect 因此与 state 恒一致、不回环）
      const sanitized = value.trim();
      setClaudeBaseUrl(sanitized);
      updateClaudeEnv('ANTHROPIC_BASE_URL', sanitized);
    },
    [updateClaudeEnv],
  );

  const handleClaudeModelChange = useCallback(
    (field: ClaudeModelEnvField, value: string) => {
      // 写入前 trim、空值删键；改任一模型字段都删除旧键 ANTHROPIC_SMALL_FAST_MODEL
      // （cc useModelState.handleModelChange 同口径：新键仅写入、旧键不再保留）
      const trimmed = value.trim();
      setClaudeConfig(previous => {
        try {
          const config = JSON.parse(previous || '{}') as Record<string, any>;
          if (!config.env) config.env = {};
          if (trimmed) config.env[field] = trimmed;
          else delete config.env[field];
          delete config.env.ANTHROPIC_SMALL_FAST_MODEL;
          return JSON.stringify(config, null, 2);
        } catch {
          return previous;
        }
      });
    },
    [],
  );

  const handleClaudeReasoningEffortChange = useCallback((choice: ClaudeReasoningEffortChoice) => {
    setMetaState(current => ({ ...current, claudeReasoningEffort: choice }));
  }, []);

  const handleApiKeyFieldChange = useCallback(
    (field: ClaudeApiKeyField) => {
      const previous = metaRef.current.apiKeyField;
      setMetaState(current => ({ ...current, apiKeyField: field }));
      // 交换 env 里的字段名（值跟着走）
      setClaudeConfig(raw => {
        try {
          const config = JSON.parse(raw || '{}') as Record<string, any>;
          if (config?.env && previous in config.env) {
            config.env[field] = config.env[previous];
            delete config.env[previous];
          }
          return JSON.stringify(config, null, 2);
        } catch {
          return raw;
        }
      });
    },
    [],
  );

  const handleCodexApiKeyChange = useCallback(
    (value: string) => {
      // 写入前 trim（cc useCodexConfigState.handleCodexApiKeyChange 同语义）；config.toml
      // 里已有 experimental_bearer_token（Mobile 兼容形态）时同步更新/清除——否则清空输入
      // 会被回读回退又填回去
      const trimmed = value.trim();
      setApiKeyTouched(true);
      setCodexApiKey(trimmed);
      setCodexAuth(previous => {
        try {
          const auth = JSON.parse(previous || '{}') as Record<string, any>;
          auth.OPENAI_API_KEY = trimmed;
          return JSON.stringify(auth, null, 2);
        } catch {
          return previous;
        }
      });
      setCodexConfig(previous => updateCodexExperimentalBearerToken(previous, trimmed));
    },
    [],
  );

  const handleCodexBaseUrlChange = useCallback(
    (value: string) => {
      // state 与配置同存 trim 后的值（cc handleCodexBaseUrlChange 同口径）
      const sanitized = value.trim();
      setCodexBaseUrl(sanitized);
      skipCodexBaseUrlSyncRef.current = true;
      setCodexConfig(previous => setCodexBaseUrlInConfig(previous, sanitized));
      setTimeout(() => {
        skipCodexBaseUrlSyncRef.current = false;
      }, 0);
    },
    [],
  );

  const handleCodexModelChange = useCallback(
    (value: string) => {
      // 剥控制字符再 trim（值可能来自 /models 下拉的远端数据，换行会破坏单行 TOML 语义；
      // cc handleCodexModelChange 同口径）
      const sanitized = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
      setCodexModel(sanitized);
      skipCodexModelSyncRef.current = true;
      setCodexConfig(previous => setCodexModelName(previous, sanitized));
      setTimeout(() => {
        skipCodexModelSyncRef.current = false;
      }, 0);
    },
    [],
  );

  const handleCodexApiFormatChange = useCallback((format: CodexApiFormat) => {
    // Codex 总是对本地代理讲 Responses：切换格式时归一 wire_api（ensureCodexResponsesWireApi）
    setMetaState(current => ({ ...current, apiFormat: format as ProviderMeta['apiFormat'] }));
    setCodexConfig(previous => setCodexWireApi(previous, 'responses'));
  }, []);

  // 子代理的默认模型与推理强度（[agents] 表）：直接从 TOML 读，改动实时写回，清空删键
  // （cc useCodexConfigState:326-357；toml.ts 的 extract/setCodexAgentsString 在此接线）。
  const codexSubagentModel = useMemo(() => (agent === 'codex' ? (extractCodexAgentsString(codexConfig, 'default_subagent_model') ?? '') : ''), [agent, codexConfig]);
  const codexSubagentReasoningEffort = useMemo(() => (agent === 'codex' ? (extractCodexAgentsString(codexConfig, 'default_subagent_reasoning_effort') ?? '') : ''), [agent, codexConfig]);
  const handleCodexSubagentModelChange = useCallback((model: string) => {
    const sanitized = model.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    setCodexConfig(previous => setCodexAgentsString(previous, 'default_subagent_model', sanitized));
  }, []);
  const handleCodexSubagentReasoningEffortChange = useCallback((effort: string) => {
    setCodexConfig(previous => setCodexAgentsString(previous, 'default_subagent_reasoning_effort', effort));
  }, []);

  // 子代理并发上限（[agents] max_threads）：Codex 全局设置，只收数字（截 4 位），
  // 清空删键回 Codex 默认（cc useCodexConfigState:359-378）。
  const codexAgentMaxThreads = useMemo(() => (agent === 'codex' ? (extractCodexAgentsMaxThreads(codexConfig)?.toString() ?? '') : ''), [agent, codexConfig]);
  const codexMultiAgentV2Total = useMemo(() => (agent === 'codex' ? extractCodexMultiAgentV2Total(codexConfig) : undefined), [agent, codexConfig]);
  const handleCodexAgentMaxThreadsChange = useCallback((value: string) => {
    const digits = value.replace(/\D/g, '').slice(0, 4);
    setCodexConfig(previous => setCodexAgentsMaxThreads(previous, digits ? Number(digits) : undefined));
  }, []);

  /** 编辑器改动：先把语法位的弯/全角引号归一成 ASCII 再入 state（cc
   * handleCodexConfigChange：中文输入法先打的左引号能被识别闭合，不等手改就报 TOML 错）。 */
  const handleCodexConfigChange = useCallback((value: string) => {
    setCodexConfig(normalizeTomlText(value));
  }, []);

  const handleClaudeApiFormatChange = useCallback((format: ProviderMeta['apiFormat']) => {
    setMetaState(current => ({ ...current, apiFormat: format }));
  }, []);

  const updateGeminiEnvField = useCallback((key: 'GEMINI_API_KEY' | 'GOOGLE_GEMINI_BASE_URL' | 'GEMINI_MODEL', value: string) => {
    setGeminiEnv(previous => {
      const obj = envStringToObj(previous);
      obj[key] = value;
      return envObjToString(obj);
    });
  }, []);

  const handleGeminiApiKeyChange = useCallback(
    (value: string) => {
      const trimmed = value.trim();
      setApiKeyTouched(true);
      setGeminiApiKey(trimmed);
      updateGeminiEnvField('GEMINI_API_KEY', trimmed);
    },
    [updateGeminiEnvField],
  );

  const handleApiKeyChange = agent === 'claude' ? handleClaudeApiKeyChange : agent === 'codex' ? handleCodexApiKeyChange : handleGeminiApiKeyChange;
  const editApiKey = (value: string) => {
    setSelectedCredentialRef('');
    handleApiKeyChange(value);
  };
  const selectCredential = (reference: string) => {
    setSelectedCredentialRef(reference);
    handleApiKeyChange(reference || hasSavedApiKey ? PROXY_AUTH_PLACEHOLDER : '');
    setApiKeyTouched(false);
  };
  const handleGeminiBaseUrlChange = useCallback(
    (value: string) => {
      // state 与 env 同存 trim 去尾斜杠后的值（cc handleGeminiBaseUrlChange 同口径：
      // 输入框显示的就是 sanitized 值，env→字段回填 effect 因此与 state 恒一致）
      const sanitized = value.trim().replace(/\/+$/, '');
      setGeminiBaseUrl(sanitized);
      updateGeminiEnvField('GOOGLE_GEMINI_BASE_URL', sanitized);
    },
    [updateGeminiEnvField],
  );
  const handleGeminiModelChange = useCallback(
    (value: string) => {
      const trimmed = value.trim();
      setGeminiModel(trimmed);
      updateGeminiEnvField('GEMINI_MODEL', trimmed);
    },
    [updateGeminiEnvField],
  );

  // 配置编辑器 → 模型字段回填（cc useCodexConfigState:209-216）：config.toml 可解析时
  // 把顶层 model 回填字段；编辑器里改模型后字段跟着更新。字段写入方向由
  // skipCodexModelSyncRef 短路（setTimeout(0) 复位），值相等时 setState 自身 bail out。
  useEffect(() => {
    if (skipCodexModelSyncRef.current) return;
    const extracted = extractCodexModelName(codexConfig) ?? '';
    setCodexModel(previous => (previous === extracted ? previous : extracted));
  }, [codexConfig]);

  // 配置编辑器 → 请求地址回填（cc useCodexConfigState:200-206）：config.toml 的
  // base_url 实时回填地址框，字段、测速、拉模型与编辑器共享同一份 TOML 真相。
  useEffect(() => {
    if (skipCodexBaseUrlSyncRef.current) return;
    const extracted = extractCodexBaseUrl(codexConfig) ?? '';
    setCodexBaseUrl(previous => (previous === extracted ? previous : extracted));
  }, [codexConfig]);

  // 配置编辑器 → API Key 回填（cc useCodexConfigState:228-237）：auth.json 的
  // OPENAI_API_KEY 为空时回读 config.toml 的 experimental_bearer_token 回退；
  // PROXY_MANAGED 占位符不回显（模板值原样保留显示，与 claude 同口径）。
  useEffect(() => {
    const extracted = hideManagedApiKey(pickCodexApiKey(codexAuth, codexConfig));
    setCodexApiKey(previous => (previous === extracted ? previous : extracted));
  }, [codexAuth, codexConfig]);

  // .env 编辑器 → 三字段回填（cc useGeminiConfigState:105-140）：env 文本一变就解析
  // GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL / GEMINI_MODEL 回填上方输入框（缺键置空；
  // 值相等时 setState 自身 bail out，字段→env 的写入方向不回环）。PROXY_MANAGED
  // 占位符不回显（其余 Agent 的 Key 回填同口径）。
  useEffect(() => {
    const envObj = envStringToObj(geminiEnv);
    const extractedKey = hideManagedApiKey(envObj.GEMINI_API_KEY ?? '');
    const extractedBaseUrl = envObj.GOOGLE_GEMINI_BASE_URL ?? '';
    const extractedModel = envObj.GEMINI_MODEL ?? '';
    setGeminiApiKey(previous => (previous === extractedKey ? previous : extractedKey));
    setGeminiBaseUrl(previous => (previous === extractedBaseUrl ? previous : extractedBaseUrl));
    setGeminiModel(previous => (previous === extractedModel ? previous : extractedModel));
  }, [geminiEnv]);

  // 配置编辑器 → 请求地址回填（cc useBaseUrlState:69-85）：claudeConfig 可解析时把
  // env.ANTHROPIC_BASE_URL（trim）回填输入框；写入方向 state 与配置同存 trim 值，
  // effect 读到相同值时 setState 原值 bail out，自身写入不回环。
  useEffect(() => {
    try {
      const env = (JSON.parse(claudeConfig || '{}')?.env ?? {}) as Record<string, unknown>;
      const nextUrl = typeof env.ANTHROPIC_BASE_URL === 'string' ? env.ANTHROPIC_BASE_URL.trim() : '';
      setClaudeBaseUrl(previous => (previous === nextUrl ? previous : nextUrl));
    } catch {
      // 解析失败不回填（校验红字已提示；cc 同口径 ignore）
    }
  }, [claudeConfig]);

  // 配置编辑器 → API Key 回填（cc useApiKeyState:43-59）：claudeConfig 可解析且外部
  // 变化时从 env 重新读取回填输入框（AUTH_TOKEN 优先）；PROXY_MANAGED 占位符不回显。
  useEffect(() => {
    try {
      JSON.parse(claudeConfig || '{}');
    } catch {
      return;
    }
    const extracted = hideManagedApiKey(getApiKeyFromConfig(claudeConfig, appTypeOf));
    setClaudeApiKey(previous => (previous === extracted ? previous : extracted));
  }, [claudeConfig, appTypeOf]);

  // ── 端点测速（cc ClaudeFormFields:895-907 条件挂载语义：每次打开按当时的值重建）──
  const [isSpeedTestOpen, setIsSpeedTestOpen] = useState(false);
  const [draftCustomEndpoints, setDraftCustomEndpoints] = useState<string[]>([]);
  const [speedTestEndpoints, setSpeedTestEndpoints] = useState<EndpointCandidate[]>([]);
  // 编辑模式的端点基线：初始取打开时的 meta.custom_endpoints，面板差量保存成功后
  // 同步增删——随后的表单保存按这份基线沿用，不会把面板刚落库的端点覆盖回旧集合。
  const [savedCustomEndpoints, setSavedCustomEndpoints] = useState<Record<string, CustomEndpoint> | undefined>(initialData?.meta?.custom_endpoints);
  const currentBaseUrl = agent === 'claude' ? claudeBaseUrl : agent === 'codex' ? codexBaseUrl : geminiBaseUrl;
  const currentApiKey = agent === 'claude' ? claudeApiKey : agent === 'codex' ? codexApiKey : geminiApiKey;
  const handleCustomEndpointsDiff = useCallback((added: readonly string[], removed: readonly string[]): void => {
    setSavedCustomEndpoints(current => {
      const base: Record<string, CustomEndpoint> = { ...(current ?? initialData?.meta?.custom_endpoints ?? {}) };
      const now = Date.now();
      for (const url of added) if (!(url in base)) base[url] = { url, addedAt: now };
      for (const url of removed) delete base[url];
      return base;
    });
  }, [initialData]);
  /** 打开面板那一刻汇总候选（cc useSpeedTestEndpoints.ts:45-157 的来源裁剪）：
   * 当前请求地址 → 编辑态初始配置里的地址 → 预设自身地址与 endpointCandidates →
   * 已存自定义端点 → 新建模式面板里增删的草稿；全部去末尾斜杠并去重。 */
  const buildSpeedTestCandidates = useCallback((): EndpointCandidate[] => {
    const map = new Map<string, EndpointCandidate>();
    const add = (raw: string | undefined, isCustom = false): void => {
      const url = (raw ?? '').trim().replace(/\/+$/, '');
      if (!url) return;
      const existing = map.get(url);
      if (existing !== undefined) {
        // 同一 URL 既是请求地址/预设地址又是已存自定义端点：isCustom 升级为 true
        // （cc EndpointSpeedTest 合并已存端点时的同规则，否则保存差量会误删）
        if (isCustom && existing.isCustom !== true) map.set(url, { ...existing, isCustom: true });
        return;
      }
      map.set(url, isCustom ? { url, isCustom: true } : { url });
    };
    add(currentBaseUrl);
    // 编辑态：初始配置里的地址（claude/gemini 的 env 与 codex 的 TOML 两形态）
    const settings = initialData?.settingsConfig;
    if (settings !== undefined) {
      const record = settings as Record<string, unknown>;
      if (agent === 'codex') {
        add(extractCodexBaseUrl(typeof record.config === 'string' ? record.config : '') ?? undefined);
      } else {
        const env = (record.env ?? {}) as Record<string, unknown>;
        add(typeof env.ANTHROPIC_BASE_URL === 'string' ? env.ANTHROPIC_BASE_URL : undefined);
        add(typeof env.GOOGLE_GEMINI_BASE_URL === 'string' ? env.GOOGLE_GEMINI_BASE_URL : undefined);
      }
    }
    // 预设自身地址与候选端点
    const preset = selectedPresetEntrySafe(presetEntries, selectedPresetId);
    if (preset) {
      const presetEnv = ((preset as unknown as { settingsConfig?: Record<string, unknown> }).settingsConfig?.env ?? {}) as Record<string, unknown>;
      add(typeof presetEnv.ANTHROPIC_BASE_URL === 'string' ? presetEnv.ANTHROPIC_BASE_URL : undefined);
      add(typeof presetEnv.GOOGLE_GEMINI_BASE_URL === 'string' ? presetEnv.GOOGLE_GEMINI_BASE_URL : undefined);
      if (agent === 'codex') {
        add(extractCodexBaseUrl((preset as unknown as CodexProviderPreset).config ?? '') ?? undefined);
      }
      for (const url of ((preset.endpointCandidates ?? []) as string[])) add(url);
    }
    // 已存自定义端点 / 新建模式面板里增删的草稿（都标 isCustom，编辑模式保存按差量落库）
    if (savedCustomEndpoints !== undefined) for (const endpoint of Object.values(savedCustomEndpoints)) add(endpoint.url, true);
    for (const url of draftCustomEndpoints) add(url, true);
    return [...map.values()];
  }, [agent, currentBaseUrl, initialData, presetEntries, selectedPresetId, draftCustomEndpoints, savedCustomEndpoints]);

  const openSpeedTest = useCallback((): void => {
    setSpeedTestEndpoints(buildSpeedTestCandidates());
    setIsSpeedTestOpen(true);
  }, [buildSpeedTestCandidates]);

  // ── 模型列表拉取（AGENT_PROXY.commands.fetchModels）────────────────────
  const [fetchedModels, setFetchedModels] = useState<FetchedModel[]>([]);
  const [isFetchingModels, setIsFetchingModels] = useState(false);
  const modelsDevRef = useRef<ModelsDevResponse | undefined>(undefined);
  // 拉取请求序号：请求身份（地址 / 完整 URL 开关 / Key / 自定义 UA / Header 覆盖）一变
  // 即自增，清空旧列表并作废在途响应——/models 结果可能按 Key 的模型授权或请求头身份
  // 返回，换号/换 Header 后残留旧列表会误导选择（cc CodexFormFields:506-529 同款）。
  const fetchModelsSeqRef = useRef(0);
  useEffect(() => {
    fetchModelsSeqRef.current += 1;
    setFetchedModels(previous => (previous.length === 0 ? previous : []));
    setIsFetchingModels(false);
  }, [currentBaseUrl, meta.isFullUrl, currentApiKey, selectedCredentialRef, meta.customUserAgent, meta.localProxyHeadersOverride]);

  /** 编辑态且 Key 框未改动：走 providerId 路径（服务端按凭据引用解密），用户填了
   * 新 Key 才走明文参数路径（表单里的 PROXY_MANAGED 是占位符，拿去请求必失败）。 */
  const savedKeyUsable = isEditMode && hasSavedApiKey && !apiKeyTouched && !selectedCredentialRef && initialData?.id !== undefined;

  /** 按缺失项弹三种提示之一（cc model-fetch.ts showFetchModelsError 的前端预检段）。 */
  const precheckFetchModels = useCallback((): boolean => {
    if (selectedCredentialRef) {
      toast.error('请先保存所选凭据，再拉取模型。');
      return false;
    }
    const hasBaseUrl = currentBaseUrl.trim() !== '';
    const hasKey = currentApiKey.trim() !== '' || savedKeyUsable;
    if (!hasBaseUrl && !hasKey) {
      toast.error('请先填写 API 端点和 API Key');
      return false;
    }
    if (!hasKey) {
      toast.error('请先填写 API Key');
      return false;
    }
    if (!hasBaseUrl) {
      toast.error('请先填写 API 端点');
      return false;
    }
    return true;
  }, [currentBaseUrl, currentApiKey, selectedCredentialRef, savedKeyUsable]);

  /** 拉取模型的接口格式（cc claudeModelFetchApiFormat + Gemini 固定原生协议 #8546：
   * 只有 Gemini Native / Gemini 走 google-generative-ai，其余保持 Bearer）。 */
  const fetchApiFormat = useCallback((): string | undefined => {
    if (agent === 'gemini') return 'google-generative-ai';
    if (agent === 'claude' && metaRef.current.apiFormat === 'gemini_native') return 'google-generative-ai';
    return undefined;
  }, [agent]);

  /** Claude 地址命中某预设时带该预设的 modelsUrl（cc ClaudeFormFields:354-381：
   * 免得多走一次失败的候选请求，如 DeepSeek 把 /models 挂在根而非 /anthropic 子路径）。 */
  const matchedPresetModelsUrl = useCallback(
    (baseUrl: string): string | undefined => {
      if (agent !== 'claude') return undefined;
      const trimmed = baseUrl.trim();
      if (!trimmed) return undefined;
      const matched = providerPresets.find(preset => {
        const env = (preset.settingsConfig as { env?: Record<string, unknown> } | undefined)?.env;
        return env?.ANTHROPIC_BASE_URL === trimmed;
      });
      return matched?.modelsUrl?.trim() || undefined;
    },
    [agent],
  );

  /** 错误分类映射（cc model-fetch.ts:171-203）：401/403/API_KEY_INVALID → Key 无效；
   * 候选全败 / 404 / 405 → 端点未找到；超时、解析失败各一句；兜底不带原始错误拼接。 */
  const showFetchModelsError = useCallback((error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    if (/HTTP 401|HTTP 403|API_KEY_INVALID/.test(message)) {
      toast.error('API Key 无效或无权限');
      return;
    }
    if (message.includes('所有候选端点均失败') || /HTTP 404|HTTP 405/.test(message)) {
      toast.error('未找到可用的模型列表端点，请检查 Base URL 或确认供应商是否开放该接口');
      return;
    }
    if (/timeout|timed out|超时/.test(message)) {
      toast.error('请求超时，请检查网络连接');
      return;
    }
    if (message.includes('解析失败') || message.includes('Failed to parse')) {
      toast.error('该供应商不支持获取模型列表');
      return;
    }
    toast.error('获取模型列表失败');
  }, []);

  const handleFetchModels = useCallback(() => {
    if (!precheckFetchModels()) return;
    const baseUrl = currentBaseUrl.trim();
    const modelsUrl = matchedPresetModelsUrl(baseUrl);
    // Header 覆盖随请求发送（cc modelFetchRequestHeaders：解析失败静默回退不带覆盖）
    const requestHeaders = parseHeaderOverrideJson(metaRef.current.localProxyHeadersOverride).headers;
    setIsFetchingModels(true);
    const payload = savedKeyUsable
      ? {
          agent,
          providerId: initialData!.id,
          baseUrl,
          ...(modelsUrl !== undefined ? { modelsUrl } : {}),
          ...(metaRef.current.customUserAgent.trim() ? { customUserAgent: metaRef.current.customUserAgent.trim() } : {}),
          ...(requestHeaders !== undefined ? { requestHeaders } : {}),
        }
      : {
          agent,
          baseUrl,
          apiKey: currentApiKey,
          isFullUrl: metaRef.current.isFullUrl,
          ...(modelsUrl !== undefined ? { modelsUrl } : {}),
          ...(metaRef.current.customUserAgent.trim() ? { customUserAgent: metaRef.current.customUserAgent.trim() } : {}),
          ...(fetchApiFormat() !== undefined ? { apiFormat: fetchApiFormat() } : {}),
          ...(requestHeaders !== undefined ? { requestHeaders } : {}),
        };
    const fetchSeq = ++fetchModelsSeqRef.current;
    runtime
      .command<FetchedModel[]>(AGENT_PROXY.commands.fetchModels, payload, `agentProxy.fetchModels:${agent}:${baseUrl}`)
      .then(models => {
        // 请求身份已变：作废这次在途响应（cc runModelFetch 序号校验同款）
        if (fetchSeq !== fetchModelsSeqRef.current) return;
        setFetchedModels(models);
        if (models.length === 0) toast.info('未找到可用模型');
        else toast.success(`获取到 ${models.length} 个模型`);
        // models.dev 预取（cc useModelMetadataFill prefetch：拉过列表后提前下载数据供补全）
        void runtime
          .command<ModelsDevResponse>(AGENT_PROXY.commands.modelsDev, {}, 'agentProxy.modelsDev')
          .then(data => {
            modelsDevRef.current = data;
          })
          .catch(() => undefined);
      })
      .catch(error => {
        if (fetchSeq !== fetchModelsSeqRef.current) return;
        console.warn('[ModelFetch] Failed:', error);
        showFetchModelsError(error);
      })
      .finally(() => {
        if (fetchSeq === fetchModelsSeqRef.current) setIsFetchingModels(false);
      });
  }, [agent, runtime, currentBaseUrl, currentApiKey, savedKeyUsable, initialData, precheckFetchModels, matchedPresetModelsUrl, fetchApiFormat, showFetchModelsError]);

  // ── 模型参数自动补全（cc useModelMetadataFill：同地址预设 → models.dev 同厂商 → 原厂；
  // 只补空着的字段，补了才提示核对；填充目标是目录里模型名相同的那一行，与 cc 的
  // 行归属校验同语义：行已改名/删行就作废这次补全）────
  const codexCatalogRef = useRef(codexCatalogModels);
  codexCatalogRef.current = codexCatalogModels;

  const fillCatalogMetadata = useCallback(
    (modelId: string): void => {
      const trimmedId = modelId.trim();
      if (!trimmedId) return;
      const run = (modelsDev: ModelsDevResponse | undefined): void => {
        const current = codexCatalogRef.current.find(row => row.model.trim() === trimmedId);
        if (!current) return;
        const metadata = resolveModelMetadata(trimmedId, {
          baseUrl: currentBaseUrl.trim(),
          presets: codexPresetModelSources(),
          ...(modelsDev !== undefined ? { modelsDev } : {}),
        });
        if (!metadata) return;
        const filled = fillCodexCatalogModel(current, metadata, REASONING_LEVELS as readonly string[]);
        if (!metadataFilledAnything(current, filled)) return;
        setCodexCatalogModels(rows => rows.map(row => (row.model.trim() === trimmedId ? filled : row)));
        const fromPreset = metadata.sources.includes('preset');
        const fromModelsDev = metadata.sources.includes('models-dev');
        const source = fromPreset && fromModelsDev ? '预设和 models.dev' : fromPreset ? '预设' : 'models.dev';
        toast.info(`已补全 ${trimmedId} 的上下文等参数（来源：${source}），请核对`);
      };
      run(modelsDevRef.current);
      if (modelsDevRef.current !== undefined) return;
      void runtime
        .command<ModelsDevResponse>(AGENT_PROXY.commands.modelsDev, {}, 'agentProxy.modelsDev')
        .then(data => {
          modelsDevRef.current = data;
          run(data);
        })
        .catch(() => undefined);
    },
    [runtime, currentBaseUrl],
  );

  // ── 模板变量（cc useTemplateValues 裁剪：claude 预设的 templateValues 输入组）──
  // 预设套用时先按预设自带值做一次替换（handlePresetChange，cc ProviderForm 2718-2722
  // 同口径），输入组改值时只回写占位路径（applyTemplateValuesToConfigString）。
  const [templateValues, setTemplateValues] = useState<Record<string, TemplateValueConfig>>({});
  // 模板变量来自当前选中的 claude 预设（codex/gemini 预设无 templateValues）
  const templatePreset = useMemo(() => {
    if (agent !== 'claude') return null;
    const preset = selectedPresetEntrySafe(presetEntries, selectedPresetId);
    return preset?.templateValues ? (preset as ProviderPreset) : null;
  }, [agent, presetEntries, selectedPresetId]);
  const templateValueEntries = useMemo(() => Object.entries(templatePreset?.templateValues ?? {}) as Array<[string, TemplateValueConfig]>, [templatePreset]);

  /** 输入组改值（cc useTemplateValues.handleTemplateValueChange）：基于预设原始配置
   * 重新替换，只把占位路径的值写进当前配置——用户对其它字段的修改原样保留。 */
  const handleTemplateValueChange = useCallback(
    (key: string, value: string): void => {
      const preset = templatePreset;
      const config = preset?.templateValues?.[key];
      if (!preset || !config) return;
      const prevEntry = templateValues[key];
      const nextValues: Record<string, TemplateValueConfig> = {
        ...templateValues,
        [key]: { ...config, ...(prevEntry ?? {}), editorValue: value },
      };
      setTemplateValues(nextValues);
      setClaudeConfig(applyTemplateValuesToConfigString(preset.settingsConfig, claudeConfig, nextValues));
    },
    [templatePreset, templateValues, claudeConfig],
  );

  /** 提交前的空值软校验（cc useTemplateValues.validateTemplateValues + ProviderForm
   * 1560-1573）：第一个未填的变量返回它的 label（「请填写 {label}」）。 */
  const validateTemplateValues = useCallback((): { key: string; label: string } | null => {
    for (const [key, config] of templateValueEntries) {
      const resolved = (templateValues[key]?.editorValue ?? config.editorValue ?? config.defaultValue ?? '').trim();
      if (!resolved) return { key, label: config.label };
    }
    return null;
  }, [templateValueEntries, templateValues]);

  // ── 预设应用 ────────────────────────────────────────────────────────────
  const handlePresetChange = useCallback(
    (value: string) => {
      setSelectedPresetId(value);
      setDraftCustomEndpoints([]);
      setApiKeyTouched(false);
      setSelectedCredentialRef('');
      if (value === 'custom') {
        setActivePreset(null);
        setCategory(undefined);
        // 自定义没有模板变量（cc useTemplateValues：selectedPreset=null 清空）
        setTemplateValues({});
        setName('');
        setWebsiteUrl('');
        // 自定义分支走 form.reset(defaultValues)：notes/icon 同样回到 defaultValues
        // （编辑态=打开时的值；新增态=空）。编辑态没有选择器、实际到不了，与 cc 一致。
        setNotes(isEditMode ? (initialData?.notes ?? '') : '');
        setIcon(isEditMode ? (initialData?.icon ?? '') : '');
        setIconColor(isEditMode ? (initialData?.iconColor ?? '') : '');
        if (agent === 'codex') {
          const template = getCodexCustomTemplate();
          setCodexAuth(JSON.stringify(template.auth, null, 2));
          setCodexConfig(template.config);
          setCodexApiKey('');
          setCodexBaseUrl(extractCodexBaseUrl(template.config) ?? '');
          setCodexModel(extractCodexModelName(template.config) ?? '');
          setCodexCatalogModels([]);
          setCodexAutoReviewModel('');
          setMetaState(current => ({
            ...current,
            apiFormat: codexApiFormatFromWireApi(extractCodexWireApi(template.config)) ?? 'openai_responses',
            codexChatReasoning: {},
            promptCacheRouting: 'auto',
            codexImpersonateClaudeCode: false,
            codexMaxOutputTokens: '',
          }));
        } else if (agent === 'gemini') {
          setGeminiEnv('');
          setGeminiConfig('{}');
          setGeminiApiKey('');
          setGeminiBaseUrl('');
          setGeminiModel('');
        } else {
          // 自定义默认也套网关默认值（cc ProviderForm 552-563：CLAUDE_DEFAULT_CONFIG={env:{}} 之外
          // 还过 withClaudeGatewayDefaults(fields, 'custom')）
          setClaudeConfig(JSON.stringify(withClaudeGatewayDefaults(JSON.parse(CLAUDE_DEFAULT_CONFIG) as Record<string, unknown>, undefined), null, 2));
          setClaudeApiKey('');
          setClaudeBaseUrl('');
          setMetaState(current => ({ ...current, apiFormat: 'anthropic', apiKeyField: 'ANTHROPIC_AUTH_TOKEN', isFullUrl: false, claudeReasoningEffort: 'auto' }));
        }
        return;
      }

      const entry = presetEntries.find(item => item.id === value);
      if (!entry) return;
      const preset = entry.preset as unknown as AnyAgentPreset;
      setActivePreset({
        id: value,
        ...(preset.category !== undefined ? { category: preset.category } : {}),
        ...(preset.isPartner === true ? { isPartner: true } : {}),
      });
      // 分类随预设（cc useProviderCategory.ts:61,67-69 同构：claude/codex 有
      // `category || (isOfficial ? 'official' : undefined)` 兜底，gemini 直取）
      const claudeOrCodexPreset = preset as ProviderPreset | CodexProviderPreset;
      setCategory(agent === 'gemini' ? preset.category : claudeOrCodexPreset.category || (claudeOrCodexPreset.isOfficial ? 'official' : undefined));
      // 名称取 nameKey 的中文翻译（cc form.reset name: preset.nameKey ? t(nameKey) : name 同规则）；
      // 图标与图标色随预设载入、随提交写入记录（cc form.reset icon/iconColor 同口径）
      setName(presetDisplayName(preset));
      setIcon(preset.icon ?? '');
      setIconColor(preset.iconColor ?? '');
      setWebsiteUrl(preset.websiteUrl ?? '');
      // cc ProviderForm 2735-2751：切预设 form.reset 只带 name/websiteUrl/settingsConfig/icon，
      // 不含 notes → notes 恢复 defaultValues（编辑态=打开时的备注，新增态=空）
      setNotes(isEditMode ? (initialData?.notes ?? '') : '');

      if (agent === 'codex') {
        const codexPreset = preset as CodexProviderPreset;
        const auth = codexPreset.auth ?? {};
        const config = codexPreset.config ?? '';
        setCodexAuth(JSON.stringify(auth, null, 2));
        setCodexConfig(config);
        // 预设自带 Key 走同一条回读链（auth 缺失回 experimental_bearer_token）；占位符不回显
        setCodexApiKey(hideManagedApiKey(pickCodexApiKey(JSON.stringify(auth, null, 2), config)));
        setCodexBaseUrl(extractCodexBaseUrl(config) ?? '');
        setCodexModel(extractCodexModelName(config) ?? '');
        // 预设应用重置范围（cc ProviderForm 2576-2590 + resetCodexConfig）：目录行、
        // 自动审批模型、思考能力、缓存路由一并载入预设值
        setCodexCatalogModels((codexPreset.modelCatalog ?? []).map(mapCodexCatalogModelForForm).filter(item => item.model.trim() !== ''));
        setCodexAutoReviewModel('');
        setMetaState(current => ({
          ...current,
          apiFormat: codexPreset.apiFormat ?? codexApiFormatFromWireApi(extractCodexWireApi(config)) ?? 'openai_responses',
          codexChatReasoning: codexPreset.codexChatReasoning ?? {},
          promptCacheRouting: codexPreset.promptCacheRouting ?? 'auto',
          codexImpersonateClaudeCode: false,
          codexMaxOutputTokens: '',
        }));
        // config 归一 responses（保存路径同样会归一，这里预览一致）
        setCodexConfig(previous => setCodexWireApi(previous, 'responses'));
        return;
      }
      if (agent === 'gemini') {
        const settings = ((preset as GeminiProviderPreset).settingsConfig ?? {}) as Record<string, any>;
        const env = settings.env ?? {};
        const config = settings.config ?? {};
        // resetGeminiConfig 同口径：三字段只认 env 里的键（预设 env 都带 GEMINI_MODEL，
        // env→字段回填 effect 也按 env 为真相）
        setGeminiEnv(envObjToString(env));
        setGeminiConfig(JSON.stringify(config, null, 2));
        setGeminiApiKey(typeof env.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY : '');
        setGeminiBaseUrl(typeof env.GOOGLE_GEMINI_BASE_URL === 'string' ? env.GOOGLE_GEMINI_BASE_URL : '');
        setGeminiModel(typeof env.GEMINI_MODEL === 'string' ? env.GEMINI_MODEL : '');
        return;
      }
      // claude
      const claudePreset = preset as ProviderPreset;
      // 模板变量初值（cc useTemplateValues 初始化 effect：editorValue 取预设自带值，
      // 缺了落 defaultValue，再缺落空串）；输入组随后接手占位路径的回写
      setTemplateValues(
        claudePreset.templateValues
          ? Object.fromEntries(Object.entries(claudePreset.templateValues).map(([key, config]) => [key, { ...config, editorValue: config.editorValue || config.defaultValue || '' }]))
          : {},
      );
      const templated = applyTemplateValues(claudePreset.settingsConfig, claudePreset.templateValues) as Record<string, unknown>;
      // 非官方/非云厂商预设补网关默认值（AUTO_MODE_SERVER=0）；预设自己写了的以预设为准
      // （cc ProviderForm 2718-2733 withClaudeGatewayDefaults 同口径）
      const withDefaults = withClaudeGatewayDefaults(templated, claudePreset.category);
      setClaudeConfig(JSON.stringify(withDefaults, null, 2));
      setClaudeApiKey(getApiKeyFromConfig(JSON.stringify(withDefaults), undefined));
      const presetEnv = (withDefaults.env ?? {}) as Record<string, unknown>;
      setClaudeBaseUrl(typeof presetEnv.ANTHROPIC_BASE_URL === 'string' ? (presetEnv.ANTHROPIC_BASE_URL as string).trim() : '');
      setMetaState(current => ({
        ...current,
        apiFormat: claudePreset.apiFormat ?? 'anthropic',
        apiKeyField: claudePreset.apiKeyField ?? 'ANTHROPIC_AUTH_TOKEN',
        isFullUrl: false,
        // 切预设把思考档位设回 auto（cc ProviderForm 2740）
        claudeReasoningEffort: 'auto',
      }));
    },
    [agent, presetEntries, isEditMode, initialData],
  );

  // ── 提交（zod 字段级校验 → 倍率硬校验 → 软校验确认框 → performSubmit）───
  const [softIssues, setSoftIssues] = useState<string[] | null>(null);
  const [pendingValues, setPendingValues] = useState<ProviderFormData | null>(null);
  const [submitBusy, setSubmitBusy] = useState(false);
  /** zod 字段级错误（提交校验落位到各字段正下方；首次提交后修正即时消错）。 */
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const everSubmitted = useRef(false);
  /** 提交态上报（含软校验确认框里的「仍要保存」）：外壳底栏主按钮禁用 + 旋转图标。 */
  const changeSubmitBusy = useCallback((busy: boolean) => {
    setSubmitBusy(busy);
    onSubmittingChange?.(busy);
  }, [onSubmittingChange]);

  const buildSettingsConfig = useCallback((): { text: string; error?: string } => {
    if (agent === 'codex') {
      try {
        const authJson = JSON.parse(codexAuth || '{}') as Record<string, unknown>;
        // 非官方供应商统一归一 wire_api=responses：Codex 对本地代理只讲 Responses 协议；
        // 用户清空 config.toml 时不注入（cc codexConfigForSave.trim() 守卫：空配置保持为空）
        let normalizedConfig = category !== 'official' && codexConfig.trim() ? setCodexWireApi(codexConfig, 'responses') : codexConfig;
        // 目录行（settingsConfig.modelCatalog）：非官方卡填了就持久化，留空不写键
        //（cc normalizeCodexCatalogModelsForSave 同口径：trim、去重、丢空行）
        const catalogModels = category !== 'official' ? normalizeCodexCatalogModelsForSave(codexCatalogModels) : [];
        // 只填了目录、没填顶层 model 时补第一行（「只填映射」保留旧行为；cc ProviderForm 同段）
        if (catalogModels.length > 0 && !extractCodexModelName(normalizedConfig)) {
          normalizedConfig = setCodexModelName(normalizedConfig, catalogModels[0]!.model);
        }
        const settings: Record<string, unknown> = { auth: authJson, config: normalizedConfig };
        if (catalogModels.length > 0) {
          const modelCatalog: { models: CodexCatalogModel[]; autoReviewModel?: string } = { models: catalogModels };
          // 自动审批模型只能是列表里的：列表里删掉了就不再存（cc ProviderForm 2033-2045）
          const autoReview = codexAutoReviewModel.trim();
          if (autoReview && catalogModels.some(model => model.model === autoReview)) modelCatalog.autoReviewModel = autoReview;
          settings.modelCatalog = modelCatalog;
        }
        return { text: JSON.stringify(settings) };
      } catch {
        return { text: codexAuth, error: 'auth.json 不是合法 JSON，请修正后再保存' };
      }
    }
    if (agent === 'gemini') {
      const envObj = envStringToObj(geminiEnv);
      // settings.json 解析失败不拦提交：沿用表单装载时的初值（cc performSubmit 2069-2071
      // 失败回退 values.settingsConfig 同口径）；红字只在编辑器下方即时提示
      try {
        const configObj = geminiConfig.trim() ? (JSON.parse(geminiConfig) as Record<string, unknown>) : {};
        return { text: JSON.stringify({ env: envObj, config: configObj }) };
      } catch {
        return { text: initialConfigText };
      }
    }
    return { text: claudeConfig.trim() };
  }, [agent, codexAuth, codexConfig, geminiEnv, geminiConfig, claudeConfig, initialConfigText, category, codexCatalogModels, codexAutoReviewModel]);

  /** 提交时从当前配置 JSON 现读地址与 Key（cc readSubmitTimeCredentials：编辑器刚改过
   * 的内容立即生效，不等下一轮渲染；解析失败退回输入框 state）。 */
  const readSubmitTimeCredentials = useCallback((): { baseUrl: string; apiKey: string } => {
    if (agent === 'codex') return { baseUrl: codexBaseUrl, apiKey: codexApiKey };
    if (agent === 'gemini') return { baseUrl: geminiBaseUrl, apiKey: geminiApiKey };
    const raw = claudeConfig;
    let parsedBaseUrl: string | null = null;
    try {
      const parsed = JSON.parse(raw || '{}') as { env?: Record<string, unknown> };
      const candidate = parsed.env?.ANTHROPIC_BASE_URL;
      parsedBaseUrl = typeof candidate === 'string' ? candidate.trim() : '';
    } catch {
      parsedBaseUrl = null;
    }
    return {
      baseUrl: parsedBaseUrl ?? claudeBaseUrl,
      apiKey: parsedBaseUrl === null ? claudeApiKey : hideManagedApiKey(getApiKeyFromConfig(raw, appTypeOf)),
    };
  }, [agent, claudeConfig, claudeBaseUrl, claudeApiKey, codexBaseUrl, codexApiKey, geminiBaseUrl, geminiApiKey, appTypeOf]);

  const collectIssues = useCallback((): string[] => {
    const issues: string[] = [];
    // 模板变量未填（cc ProviderForm 1560-1573：软校验首项「请填写 {label}」）
    const missingTemplate = agent === 'claude' && templateValueEntries.length > 0 ? validateTemplateValues() : null;
    if (missingTemplate) issues.push(`请填写 ${missingTemplate.label}`);
    // 编辑态已托管 Key 且框未改动：框内是留空（回显隐藏），不算「未填」
    const savedKeyCounts = Boolean(selectedCredentialRef) || (isEditMode && hasSavedApiKey && !apiKeyTouched);
    const submitted = readSubmitTimeCredentials();
    if (!name.trim()) issues.push('请填写供应商名称');
    if (category !== 'official' && category !== 'cloud_provider') {
      // claude 的地址与 Key 从现读配置取（编辑器改过立即生效）；codex/gemini 保持 state
      if (agent === 'claude' && !submitted.baseUrl.trim()) issues.push('非官方供应商请填写 API 端点');
      if (agent === 'claude' && !submitted.apiKey.trim() && !savedKeyCounts) issues.push('非官方供应商请填写 API Key');
      if (agent === 'codex' && !codexBaseUrl.trim()) issues.push('非官方供应商请填写 API 端点');
      if (agent === 'codex' && !codexApiKey.trim() && !savedKeyCounts) issues.push('非官方供应商请填写 API Key');
      if (agent === 'gemini' && !geminiBaseUrl.trim()) issues.push('非官方供应商请填写 API 端点');
      if (agent === 'gemini' && !geminiApiKey.trim() && !savedKeyCounts) issues.push('非官方供应商请填写 API Key');
    }
    return issues;
  }, [agent, name, category, readSubmitTimeCredentials, codexBaseUrl, codexApiKey, geminiBaseUrl, geminiApiKey, selectedCredentialRef, isEditMode, hasSavedApiKey, apiKeyTouched, templateValueEntries, validateTemplateValues]);

  /** 新增时的 custom_endpoints 登记（cc Add 362-502 二选一）：测速面板已有新增端点时
   * 只存那些；否则登记预设 endpointCandidates ∪ 当前请求地址（去尾斜杠、http 开头、
   * 带 addedAt）；两者皆空则不写该键。 */
  const seedCustomEndpointsForCreate = useCallback((): Record<string, CustomEndpoint> | undefined => {
    if (draftCustomEndpoints.length > 0) {
      const now = Date.now();
      return draftCustomEndpoints.reduce<Record<string, CustomEndpoint>>((acc, url) => {
        acc[url] = { url, addedAt: now };
        return acc;
      }, {});
    }
    const urlSet = new Set<string>();
    const addUrl = (raw: string | undefined): void => {
      const url = (raw || '').trim().replace(/\/+$/, '');
      if (url && url.startsWith('http')) urlSet.add(url);
    };
    const preset = selectedPresetEntrySafe(presetEntries, selectedPresetId);
    for (const url of ((preset?.endpointCandidates ?? []) as string[])) addUrl(url);
    addUrl(currentBaseUrl);
    if (urlSet.size === 0) return undefined;
    const now = Date.now();
    return [...urlSet].reduce<Record<string, CustomEndpoint>>((acc, url) => {
      acc[url] = { url, addedAt: now };
      return acc;
    }, {});
  }, [draftCustomEndpoints, presetEntries, selectedPresetId, currentBaseUrl]);

  const performSubmit = useCallback(
    async (values: ProviderFormData): Promise<void> => {
      const built = buildSettingsConfig();
      if (built.error) {
        toast.error(built.error);
        return;
      }
      // meta 以原 meta 为底展开、只覆盖表单管理的键，清空的键显式删除；其余键
      // （providerType 等路由权威信号）原样保留（cc ProviderForm 2240-2403 同语义）。
      const nextMeta: ProviderMeta = { ...(initialData?.meta ?? {}) };
      if ((agent === 'claude' || agent === 'codex') && category !== 'official' && metaRef.current.apiFormat !== undefined) {
        nextMeta.apiFormat = metaRef.current.apiFormat;
      } else {
        delete nextMeta.apiFormat;
      }
      // 认证字段：claude 非默认时写；codex 仅 anthropic 上游且非默认时写
      //（cc ProviderForm 2342-2352：ANTHROPIC_AUTH_TOKEN 默认不发请求头分歧键）
      if (agent === 'claude' && category !== 'official' && metaRef.current.apiKeyField !== 'ANTHROPIC_AUTH_TOKEN') {
        nextMeta.apiKeyField = metaRef.current.apiKeyField;
      } else if (agent === 'codex' && category !== 'official' && metaRef.current.apiFormat === 'anthropic' && metaRef.current.apiKeyField !== 'ANTHROPIC_AUTH_TOKEN') {
        nextMeta.apiKeyField = metaRef.current.apiKeyField;
      } else {
        delete nextMeta.apiKeyField;
      }
      if (metaRef.current.isFullUrl && category !== 'official') {
        nextMeta.isFullUrl = true;
      } else {
        delete nextMeta.isFullUrl;
      }
      // 思考档位：claude 且非官方、上游格式是 openai_* 且非 auto 才写该键，否则删键
      // （cc ProviderForm 2311-2318 同口径；auto=「按上游支持的档位发」不落 meta）
      if (agent === 'claude' && category !== 'official' && (metaRef.current.apiFormat === 'openai_chat' || metaRef.current.apiFormat === 'openai_responses') && metaRef.current.claudeReasoningEffort !== 'auto') {
        nextMeta.claudeReasoningEffort = metaRef.current.claudeReasoningEffort;
      } else {
        delete nextMeta.claudeReasoningEffort;
      }
      // Codex Chat 格式思考能力（cc ProviderForm 2300-2303）：经归一后才写，从未配置不落键
      if (agent === 'codex' && category !== 'official' && metaRef.current.apiFormat === 'openai_chat') {
        const normalizedReasoning = normalizeCodexChatReasoningForSave(metaRef.current.codexChatReasoning);
        if (normalizedReasoning !== undefined) nextMeta.codexChatReasoning = normalizedReasoning;
        else delete nextMeta.codexChatReasoning;
      } else {
        delete nextMeta.codexChatReasoning;
      }
      // 提示词缓存路由：Chat 格式且非 auto 才写该键（cc ProviderForm 2304-2310）
      if (agent === 'codex' && category !== 'official' && metaRef.current.apiFormat === 'openai_chat' && metaRef.current.promptCacheRouting !== 'auto') {
        nextMeta.promptCacheRouting = metaRef.current.promptCacheRouting;
      } else {
        delete nextMeta.promptCacheRouting;
      }
      // 模拟 Claude Code：anthropic 上游且显式打开才写 true（cc ProviderForm 2353-2360）
      if (agent === 'codex' && category !== 'official' && metaRef.current.apiFormat === 'anthropic' && metaRef.current.codexImpersonateClaudeCode) {
        nextMeta.impersonateClaudeCode = true;
      } else {
        delete nextMeta.impersonateClaudeCode;
      }
      // 最大输出 tokens：anthropic 上游且 >0 才写（cc ProviderForm 2361-2369）
      if (agent === 'codex' && category !== 'official' && metaRef.current.apiFormat === 'anthropic' && metaRef.current.codexMaxOutputTokens.trim() !== '' && Number(metaRef.current.codexMaxOutputTokens) > 0) {
        nextMeta.maxOutputTokens = Number(metaRef.current.codexMaxOutputTokens);
      } else {
        delete nextMeta.maxOutputTokens;
      }
      if (metaRef.current.billingMultiplier.trim()) {
        nextMeta.billingMultiplier = metaRef.current.billingMultiplier.trim();
      } else {
        delete nextMeta.billingMultiplier;
      }
      if (metaRef.current.customUserAgent.trim() && category !== 'official') {
        nextMeta.customUserAgent = metaRef.current.customUserAgent.trim();
      } else {
        delete nextMeta.customUserAgent;
      }
      // 本地代理请求覆盖（cc shouldApplyLocalProxyRequestOverrides：claude/codex 且非官方）
      const overrides = buildLocalProxyRequestOverrides(metaRef.current.localProxyHeadersOverride, metaRef.current.localProxyBodyOverride).overrides;
      if (overrides !== undefined && (agent === 'claude' || agent === 'codex') && category !== 'official') {
        nextMeta.localProxyRequestOverrides = overrides;
      } else {
        delete nextMeta.localProxyRequestOverrides;
      }
      nextMeta.endpointAutoSelect = metaRef.current.endpointAutoSelect;
      // 端点成员：编辑沿用端点基线（打开时的 meta.custom_endpoints ∪ 面板差量保存的
      // 增删；增删本身由面板的 updateCustomEndpoints 专门命令落库，表单保存原样带出
      // ——saveProvider 会按 meta 同步 provider_endpoints 行，不带或带旧值都会把面板
      // 刚落库的端点清掉/回退）；新增按二选一登记（面板草稿优先，否则预设
      // endpointCandidates ∪ 当前请求地址）。
      if (isEditMode) {
        if (savedCustomEndpoints !== undefined) nextMeta.custom_endpoints = savedCustomEndpoints;
      } else {
        const seeded = seedCustomEndpointsForCreate();
        if (seeded) nextMeta.custom_endpoints = seeded;
      }

      const payload: ProviderFormValues = {
        ...values,
        name: values.name.trim(),
        websiteUrl: values.websiteUrl?.trim() ?? '',
        // 备注同样 trim；trim 后为空的不写记录（cc Add 329-331 / Edit 348-351）
        ...(values.notes ? { notes: values.notes.trim() } : {}),
        settingsConfig: built.text,
        ...(Object.keys(nextMeta).length > 0 ? { meta: nextMeta } : {}),
        ...(category !== undefined ? { category } : {}),
        ...(activePreset ? { presetId: activePreset.id, ...(activePreset.category !== undefined ? { presetCategory: activePreset.category } : {}) } : {}),
        ...(initialData?.id !== undefined ? { originalId: initialData.id } : {}),
        ...(selectedCredentialRef ? { selectedCredentialRef } : {}),
      };
      await onSubmit(payload);
    },
    [agent, buildSettingsConfig, category, isEditMode, initialData, activePreset, selectedCredentialRef, savedCustomEndpoints, seedCustomEndpointsForCreate, onSubmit],
  );

  /** zod 字段级校验（错误归属各字段；settingsConfig 错误紧跟配置编辑器）。 */
  const validateFields = useCallback(
    (settingsConfigText: string): { errors: FieldErrors; data?: ProviderFormData } => {
      const parsed = providerSchema.safeParse({
        name,
        websiteUrl,
        notes: notes || undefined,
        settingsConfig: settingsConfigText,
        icon,
        iconColor,
      });
      if (parsed.success) return { errors: {}, data: parsed.data };
      const errors: FieldErrors = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0];
        if ((key === 'name' || key === 'websiteUrl' || key === 'notes' || key === 'settingsConfig') && !errors[key]) errors[key] = issue.message;
      }
      return { errors };
    },
    [name, websiteUrl, notes, icon, iconColor],
  );

  const handleSubmit = useCallback(async () => {
    const built = buildSettingsConfig();
    if (built.error) {
      // 组装阶段的结构错误（codex auth.json / gemini config.json 非法 JSON）落在配置编辑器下方
      setFieldErrors({ settingsConfig: built.error });
      return;
    }
    everSubmitted.current = true;
    // zod 校验（settingsConfig 的 JSON 语法与中文定位错误来自 providerSchema）
    const { errors, data } = validateFields(built.text);
    setFieldErrors(errors);
    if (!data) return;
    // 倍率不合法是硬校验：toast 并中止提交，不进确认框（cc ProviderForm 1508-1520）
    if (!isValidBillingMultiplier(metaRef.current.billingMultiplier)) {
      toast.error(PROXY_UI_TEXT.form.billingMultiplierInvalid);
      return;
    }
    // 本地代理请求覆盖格式错误同样是硬校验：toast 并中止提交（cc ProviderForm 1521-1535）
    const overridesError = buildLocalProxyRequestOverrides(metaRef.current.localProxyHeadersOverride, metaRef.current.localProxyBodyOverride).error;
    if (overridesError !== undefined) {
      toast.error(`本地代理请求覆盖格式错误：${overridesError}`);
      return;
    }
    const issues = collectIssues();
    if (issues.length > 0) {
      setPendingValues(data);
      setSoftIssues(issues);
      return;
    }
    changeSubmitBusy(true);
    try {
      await performSubmit(data);
    } catch {
      // 失败已由上层 toast（useProviderActions / client 组装段）；表单保持打开可重试，
      // 这里吞掉 rejection 免得冒成 unhandled（确认框路径靠自己 catch 保留待提交值）
    } finally {
      changeSubmitBusy(false);
    }
  }, [buildSettingsConfig, validateFields, collectIssues, performSubmit, changeSubmitBusy]);

  // 提交过一次后修正字段即时消错/更新（cc react-hook-form reValidateMode 默认 onChange 等价）
  const builtTextForRevalidate = useMemo(() => buildSettingsConfig().text, [buildSettingsConfig]);
  useEffect(() => {
    if (!everSubmitted.current) return;
    setFieldErrors(validateFields(builtTextForRevalidate).errors);
  }, [name, websiteUrl, notes, builtTextForRevalidate, validateFields]);

  const [softConfirm, setSoftConfirm] = useState<ConfirmDialogState | null>(null);
  useEffect(() => {
    if (softIssues && pendingValues) {
      setSoftConfirm({
        open: true,
        variant: 'info',
        title: '配置存在以下问题',
        message: (
          <div>
            {softIssues.map(issue => (
              <p key={issue}>• {issue}</p>
            ))}
            <p className={styles.dialogNoteText}>仍要保存吗？保存后切换此供应商时可能失败，可以之后再补全。</p>
          </div>
        ),
        confirmText: '仍要保存',
        onConfirm: async () => {
          const values = pendingValues;
          if (!values) {
            setSoftIssues(null);
            setPendingValues(null);
            setSoftConfirm(null);
            return;
          }
          changeSubmitBusy(true);
          try {
            await performSubmit(values);
            // 成功才收掉确认框与待提交值
            setSoftIssues(null);
            setPendingValues(null);
            setSoftConfirm(null);
          } catch {
            // 失败保留确认框和待提交值，可重试或取消（cc ProviderForm 3637-3643）
          } finally {
            changeSubmitBusy(false);
          }
        },
        onCancel: () => {
          setSoftIssues(null);
          setPendingValues(null);
          setSoftConfirm(null);
        },
      });
    } else {
      setSoftConfirm(null);
    }
  }, [softIssues, pendingValues, performSubmit, changeSubmitBusy]);

  const shouldShowApiKey = useMemo(() => {
    if (agent !== 'claude') return true;
    const hasField = hasApiKeyField(claudeConfig, 'claude');
    // 云厂商不自动建 Key 字段：配置里确实有才显示（cc ProviderForm 3048-3050 前半）
    if (category === 'cloud_provider' && !hasField) return false;
    // 显示开关（cc useApiKeyState.showApiKey）：新增（已选预设/自定义）恒显示；编辑只在
    // 非官方、或配置确实带 Key 字段时显示（官方无字段=官方登录，整段不渲染）
    if (selectedPresetId !== null) return true;
    return isEditMode && (category !== 'official' || hasField);
  }, [agent, category, claudeConfig, selectedPresetId, isEditMode]);

  // gemini 的 Key 显示（cc useApiKeyState.showApiKey gemini appType 同规则）：新增
  // （已选预设/自定义）恒显示；编辑态非官方非云厂商显示，官方卡只有 env 确实带
  // GEMINI_API_KEY 才显示（禁用框，占位「官方登录无需填写 API Key」），否则整段隐藏。
  const geminiShouldShowApiKey = useMemo(() => {
    if (selectedPresetId !== null) return true;
    return isEditMode && ((category !== 'official' && category !== 'cloud_provider') || 'GEMINI_API_KEY' in envStringToObj(geminiEnv));
  }, [selectedPresetId, category, geminiEnv, isEditMode]);

  const isOfficial = category === 'official';
  const keyPlaceholder = selectedCredentialRef ? '使用所选凭据' : isEditMode && hasSavedApiKey ? SAVED_KEY_PLACEHOLDER : undefined;
  const canChooseCredential = !isOfficial && credentials.length > 0 && (agent === 'claude' ? shouldShowApiKey : agent === 'gemini' ? geminiShouldShowApiKey : true);

  // 请求地址与测速入口的显示规则（cc ProviderForm 2408-2409）：官方与云厂商类目都不显示
  const shouldShowSpeedTest = category !== 'official' && category !== 'cloud_provider';

  // 「获取 API Key ↗」链接（cc useApiKeyLink.ts 规则）：cn_official/aggregator/third_party
  // 三类才显示；链接取选中预设 apiKeyUrl‖websiteUrl；编辑态没选预设时按请求地址
  // 反查预设（地址一致的预设链接一致才取），否则退回表单官网。claude/codex/gemini
  // 三表单共用，预设地址按应用从 env（claude/gemini）或 config.toml（codex）抽取。
  const apiKeyLinkUrl = useMemo((): string | undefined => {
    const LINK_CATEGORIES: ReadonlyArray<ProviderCategory> = ['cn_official', 'aggregator', 'third_party'];
    if (category === undefined || !LINK_CATEGORIES.includes(category)) return undefined;
    const presetLinkUrl = (p: AnyAgentPreset): string => (LINK_CATEGORIES.includes(p.category as ProviderCategory) ? p.apiKeyUrl || p.websiteUrl || '' : p.websiteUrl || '');
    const formWebsite = websiteUrl.trim();
    const entry = selectedPresetId && selectedPresetId !== 'custom' ? presetEntries.find(item => item.id === selectedPresetId) : undefined;
    if (entry) {
      const url = presetLinkUrl(entry.preset as unknown as AnyAgentPreset);
      return url || undefined;
    }
    const fallback = formWebsite || undefined;
    const currentBase = (agent === 'codex' ? codexBaseUrl : agent === 'gemini' ? geminiBaseUrl : claudeBaseUrl).trim().toLowerCase().replace(/\/+$/, '');
    if (!currentBase) return fallback;
    const matches = presetEntries.map(item => item.preset as unknown as AnyAgentPreset).filter(preset => presetRequestBaseUrl(agent, preset) === currentBase);
    const first = matches[0];
    if (!first) return fallback;
    const firstUrl = presetLinkUrl(first);
    if (!firstUrl) return fallback;
    const consistent = matches.every(preset => presetLinkUrl(preset) === firstUrl);
    return consistent ? firstUrl : fallback;
  }, [agent, category, presetEntries, selectedPresetId, websiteUrl, claudeBaseUrl, codexBaseUrl, geminiBaseUrl]);

  // Gemini OAuth 提示卡的触发键（cc GeminiFormFields:128-130 partnerPromotionKey）：
  // 新增态取所选预设的 partnerPromotionKey；编辑态按规范化请求地址反查（cc
  // useApiKeyLink.matchedPreset 同规则：命中多个且推广键不一致时不猜）。Google 官方
  // 预设没有地址，编辑态自然反查不到、提示卡不显示。
  const geminiPartnerPromotionKey = useMemo((): string | undefined => {
    if (agent !== 'gemini') return undefined;
    const entry = selectedPresetId && selectedPresetId !== 'custom' ? presetEntries.find(item => item.id === selectedPresetId) : undefined;
    if (entry) return (entry.preset as unknown as { partnerPromotionKey?: string }).partnerPromotionKey;
    const target = geminiBaseUrl.trim().toLowerCase().replace(/\/+$/, '');
    if (!target) return undefined;
    const matches = presetEntries.map(item => item.preset as unknown as AnyAgentPreset).filter(preset => presetRequestBaseUrl(agent, preset) === target);
    const first = matches[0];
    if (!first) return undefined;
    const firstKey = (first as unknown as { partnerPromotionKey?: string }).partnerPromotionKey;
    if (firstKey === undefined) return undefined;
    const consistent = matches.every(preset => (preset as unknown as { partnerPromotionKey?: string }).partnerPromotionKey === firstKey);
    return consistent ? firstKey : undefined;
  }, [agent, presetEntries, selectedPresetId, geminiBaseUrl]);

  // 合作伙伴推广语（cc ApiKeySection 62-67,94）：isPartner 且展示了「获取 API Key」链接时，
  // 输入框说明换成该预设的推广语文案（键取 cc zh.json partnerPromotion 表）。
  const activePartnerPromotion = useMemo((): string | undefined => {
    if (!apiKeyLinkUrl) return undefined;
    const entry = selectedPresetId && selectedPresetId !== 'custom' ? presetEntries.find(item => item.id === selectedPresetId) : undefined;
    const preset = entry?.preset as unknown as { isPartner?: boolean; partnerPromotionKey?: string } | undefined;
    if (preset?.isPartner !== true || !preset.partnerPromotionKey) return undefined;
    return PARTNER_PROMOTIONS[preset.partnerPromotionKey];
  }, [apiKeyLinkUrl, presetEntries, selectedPresetId]);

  return (
    <form
      id={formId}
      noValidate
      className={joinClasses(styles.providerForm, !isEditMode && presetStep === 'pick' && styles.providerFormPick)}
      onSubmit={event => {
        event.preventDefault();
        void handleSubmit();
      }}
    >
      {!isEditMode && (
        <ProviderPresetSelector agent={agent} selectedPresetId={selectedPresetId} presetEntries={presetEntries} onPresetChange={handlePresetChange} onStepChange={setPresetStep} backToPickSignal={backToPickSignal} />
      )}

      {/* 表单主体（cc AddProviderDialog：pick 步表单 div hidden，选择器是唯一可见内容；
          display:none 保状态，回第 2 步已填内容不丢） */}
      <div className={joinClasses(styles.formFieldsGroup, !isEditMode && presetStep === 'pick' && styles.formFieldsGroupHidden)}>
        {/* 基础信息（cc BasicFormFields 两列网格）：左列图标块+名称、右列备注；下一行整行官网链接。
         名称只标星号与 aria-required、不设原生 required（空名走软校验，不被浏览器气泡抢先），
         官网不设 type=url（非法网址走字段红字）。图标块是选择器入口（cc iconButton 同位）：
         未选图标画供应商名首字母兜底，点了开「选择图标」面板 */}
      <div className={styles.basicGrid}>
        <div className={styles.field}>
          <FieldLabel htmlFor="provider-name" required error={Boolean(fieldErrors.name)}>
            名称
          </FieldLabel>
          <div className={styles.basicNameCell}>
            <HoverTip content={icon ? PROXY_UI_TEXT.iconPicker.clickToChange : PROXY_UI_TEXT.iconPicker.clickToSelect}>
              <button
                type="button"
                className={styles.basicIconButton}
                aria-label={PROXY_UI_TEXT.iconPicker.change}
                onClick={() => setIconPickerOpen(true)}
              >
                <span className={styles.basicIconBox} aria-hidden="true">
                  <BrandIcon name={icon} fallbackName={name || AGENT_LABELS[agent]} size={20} />
                </span>
              </button>
            </HoverTip>
            <ImeSafeInput id="provider-name" value={name} onValueChange={setName} placeholder="例如：Claude 官方" ariaRequired ariaInvalid={Boolean(fieldErrors.name)} />
          </div>
          {fieldErrors.name && (
            <p role="alert" className={styles.fieldErrorText}>
              {fieldErrors.name}
            </p>
          )}
        </div>
        <TextField id="provider-notes" label="备注" value={notes} onChange={setNotes} error={fieldErrors.notes} placeholder="例如：公司专用账号" />
      </div>

      <TextField id="provider-website" label="官网链接" value={websiteUrl} onChange={setWebsiteUrl} error={fieldErrors.websiteUrl} placeholder="https://example.com（可选）" />

      {canChooseCredential && <ChoiceField
        id="agent-proxy-credential"
        label="复用服务器凭据"
        value={selectedCredentialRef}
        options={[
          { value: '', label: hasSavedApiKey ? '保留当前凭据或填写新 API Key' : '填写新 API Key' },
          ...credentials.map(credential => ({ value: credential.id, label: credential.label })),
        ]}
        onChange={selectCredential}
      />}

      {/* 图标选择器（cc BasicFormFields 的 FullScreenPanel + IconPicker 同构）：点选即选好并关面板 */}
      <FullScreenPanel open={iconPickerOpen} title={PROXY_UI_TEXT.iconPicker.selectTitle} onClose={() => setIconPickerOpen(false)}>
        <IconPicker
          value={icon}
          onValueChange={value => {
            setIcon(value);
            setIconPickerOpen(false);
          }}
        />
      </FullScreenPanel>

      {agent === 'claude' && (
        <ClaudeFormFields
          category={category}
          apiKey={claudeApiKey}
          onApiKeyChange={editApiKey}
          shouldShowApiKey={shouldShowApiKey}
          apiKeyPlaceholder={keyPlaceholder}
          apiKeyField={(meta.apiKeyField ?? 'ANTHROPIC_AUTH_TOKEN') as ClaudeApiKeyField}
          onApiKeyFieldChange={handleApiKeyFieldChange}
          apiKeyUrl={apiKeyLinkUrl}
          apiFormat={(meta.apiFormat ?? 'anthropic') as 'anthropic' | 'openai_chat' | 'openai_responses' | 'gemini_native'}
          onApiFormatChange={handleClaudeApiFormatChange}
          reasoningEffort={meta.claudeReasoningEffort}
          onReasoningEffortChange={handleClaudeReasoningEffortChange}
          directModeFormatNotice={directModeFormatNotice}
          templateValueEntries={templateValueEntries}
          templateValues={templateValues}
          templatePresetName={templatePreset?.name ?? ''}
          onTemplateValueChange={handleTemplateValueChange}
          baseUrl={claudeBaseUrl}
          onBaseUrlChange={handleClaudeBaseUrlChange}
          shouldShowSpeedTest={shouldShowSpeedTest}
          onOpenSpeedTest={openSpeedTest}
          isFullUrl={meta.isFullUrl}
          onFullUrlChange={checked => setMetaState(current => ({ ...current, isFullUrl: checked }))}
          shouldShowModelSelector={!isOfficial}
          claudeModel={claudeModels.model}
          defaultHaikuModel={claudeModels.haiku}
          defaultHaikuModelName={claudeModels.haikuName}
          defaultSonnetModel={claudeModels.sonnet}
          defaultSonnetModelName={claudeModels.sonnetName}
          defaultOpusModel={claudeModels.opus}
          defaultOpusModelName={claudeModels.opusName}
          defaultFableModel={claudeModels.fable}
          defaultFableModelName={claudeModels.fableName}
          subagentModel={claudeModels.subagent}
          onModelChange={handleClaudeModelChange}
          fetchedModels={fetchedModels}
          isFetchingModels={isFetchingModels}
          onFetchModels={handleFetchModels}
          billingMultiplier={meta.billingMultiplier}
          onBillingMultiplierChange={value => setMetaState(current => ({ ...current, billingMultiplier: value }))}
          customUserAgent={meta.customUserAgent}
          onCustomUserAgentChange={value => setMetaState(current => ({ ...current, customUserAgent: value }))}
          localProxyHeadersOverride={meta.localProxyHeadersOverride}
          onLocalProxyHeadersOverrideChange={value => setMetaState(current => ({ ...current, localProxyHeadersOverride: value }))}
          localProxyBodyOverride={meta.localProxyBodyOverride}
          onLocalProxyBodyOverrideChange={value => setMetaState(current => ({ ...current, localProxyBodyOverride: value }))}
        />
      )}

      {agent === 'codex' && (
        <CodexFormFields
          category={category}
          codexApiKey={codexApiKey}
          onApiKeyChange={editApiKey}
          apiKeyPlaceholder={keyPlaceholder}
          apiKeyUrl={apiKeyLinkUrl}
          partnerPromotion={activePartnerPromotion}
          apiFormat={(meta.apiFormat as CodexApiFormat | undefined) ?? 'openai_responses'}
          onApiFormatChange={handleCodexApiFormatChange}
          directModeFormatNotice={directModeFormatNotice}
          codexBaseUrl={codexBaseUrl}
          onBaseUrlChange={handleCodexBaseUrlChange}
          shouldShowSpeedTest={shouldShowSpeedTest}
          onOpenSpeedTest={openSpeedTest}
          isFullUrl={meta.isFullUrl}
          onFullUrlChange={checked => setMetaState(current => ({ ...current, isFullUrl: checked }))}
          codexModel={codexModel}
          onModelChange={handleCodexModelChange}
          onModelSelect={fillCatalogMetadata}
          catalogModels={codexCatalogModels}
          onCatalogModelsChange={setCodexCatalogModels}
          autoReviewModel={codexAutoReviewModel}
          onAutoReviewModelChange={setCodexAutoReviewModel}
          subagentModel={codexSubagentModel}
          onSubagentModelChange={handleCodexSubagentModelChange}
          subagentReasoningEffort={codexSubagentReasoningEffort}
          onSubagentReasoningEffortChange={handleCodexSubagentReasoningEffortChange}
          agentMaxThreads={codexAgentMaxThreads}
          multiAgentV2Total={codexMultiAgentV2Total}
          onAgentMaxThreadsChange={handleCodexAgentMaxThreadsChange}
          anthropicAuthField={meta.apiKeyField}
          onAnthropicAuthFieldChange={handleApiKeyFieldChange}
          impersonateClaudeCode={meta.codexImpersonateClaudeCode}
          onImpersonateClaudeCodeChange={checked => setMetaState(current => ({ ...current, codexImpersonateClaudeCode: checked }))}
          maxOutputTokens={meta.codexMaxOutputTokens}
          onMaxOutputTokensChange={value => setMetaState(current => ({ ...current, codexMaxOutputTokens: value }))}
          codexChatReasoning={meta.codexChatReasoning}
          onCodexChatReasoningChange={reasoning => setMetaState(current => ({ ...current, codexChatReasoning: reasoning }))}
          promptCacheRouting={meta.promptCacheRouting}
          onPromptCacheRoutingChange={routing => setMetaState(current => ({ ...current, promptCacheRouting: routing }))}
          fetchedModels={fetchedModels}
          isFetchingModels={isFetchingModels}
          onFetchModels={handleFetchModels}
          billingMultiplier={meta.billingMultiplier}
          onBillingMultiplierChange={value => setMetaState(current => ({ ...current, billingMultiplier: value }))}
          customUserAgent={meta.customUserAgent}
          onCustomUserAgentChange={value => setMetaState(current => ({ ...current, customUserAgent: value }))}
          localProxyHeadersOverride={meta.localProxyHeadersOverride}
          onLocalProxyHeadersOverrideChange={value => setMetaState(current => ({ ...current, localProxyHeadersOverride: value }))}
          localProxyBodyOverride={meta.localProxyBodyOverride}
          onLocalProxyBodyOverrideChange={value => setMetaState(current => ({ ...current, localProxyBodyOverride: value }))}
        />
      )}

      {agent === 'gemini' && (
        <GeminiFormFields
          category={category}
          shouldShowApiKey={geminiShouldShowApiKey}
          apiKey={geminiApiKey}
          onApiKeyChange={editApiKey}
          apiKeyPlaceholder={keyPlaceholder}
          apiKeyUrl={apiKeyLinkUrl}
          partnerPromotion={activePartnerPromotion}
          partnerPromotionKey={geminiPartnerPromotionKey}
          baseUrl={geminiBaseUrl}
          onBaseUrlChange={handleGeminiBaseUrlChange}
          shouldShowSpeedTest={shouldShowSpeedTest}
          onOpenSpeedTest={openSpeedTest}
          model={geminiModel}
          onModelChange={handleGeminiModelChange}
          fetchedModels={fetchedModels}
          isFetchingModels={isFetchingModels}
          onFetchModels={handleFetchModels}
          billingMultiplier={meta.billingMultiplier}
          onBillingMultiplierChange={value => setMetaState(current => ({ ...current, billingMultiplier: value }))}
        />
      )}

      {/* 配置编辑器：接管提示只在路由模式下显示（直连=directModeFormatNotice 有值）；
          远程压缩复选仅非官方卡（cc CodexConfigEditor isProxyTakeover / CodexConfigSections
          showRemoteCompaction 同口径） */}
      {agent === 'codex' ? (
        <CodexConfigEditor
          authValue={codexAuth}
          configValue={codexConfig}
          onAuthChange={setCodexAuth}
          onConfigChange={handleCodexConfigChange}
          showProxyTakeoverNotice={directModeFormatNotice === undefined}
          showRemoteCompaction={category !== 'official'}
        />
      ) : agent === 'gemini' ? (
        <GeminiConfigEditor envValue={geminiEnv} configValue={geminiConfig} onEnvChange={setGeminiEnv} onConfigChange={setGeminiConfig} />
      ) : (
        <ClaudeConfigEditor value={claudeConfig} onChange={setClaudeConfig} />
      )}

      {/* settingsConfig 的校验错误紧跟配置编辑器（cc settingsConfigErrorField 同位） */}
      {fieldErrors.settingsConfig && (
        <p role="alert" className={styles.fieldErrorText}>
          {fieldErrors.settingsConfig}
        </p>
      )}
      </div>

      {/* 覆盖层不进隐藏组：原生 dialog / fixed 面板在有 display:none 祖先时画不出来；
          pick 步只是藏字段，弹层该开还得开 */}
      <EndpointSpeedTest
        agent={agent}
        runtime={runtime}
        providerId={initialData?.id}
        value={currentBaseUrl}
        onChange={url => {
          if (agent === 'claude') handleClaudeBaseUrlChange(url);
          else if (agent === 'codex') handleCodexBaseUrlChange(url);
          else handleGeminiBaseUrlChange(url);
        }}
        initialEndpoints={speedTestEndpoints}
        visible={isSpeedTestOpen}
        onClose={() => setIsSpeedTestOpen(false)}
        autoSelect={meta.endpointAutoSelect}
        onAutoSelectChange={checked => setMetaState(current => ({ ...current, endpointAutoSelect: checked }))}
        onCustomEndpointsChange={isEditMode ? undefined : setDraftCustomEndpoints}
        onCustomEndpointsDiff={isEditMode ? handleCustomEndpointsDiff : undefined}
      />

      {softConfirm && <ConfirmDialog {...softConfirm} />}
    </form>
  );
}

function selectedPresetEntrySafe(entries: PresetEntry[], selectedPresetId: string | null): (ProviderPreset & { endpointCandidates?: string[] }) | null {
  if (!selectedPresetId || selectedPresetId === 'custom') return null;
  const entry = entries.find(item => item.id === selectedPresetId);
  return entry ? (entry.preset as unknown as ProviderPreset & { endpointCandidates?: string[] }) : null;
}

interface MetaDraft {
  apiFormat?: ProviderMeta['apiFormat'];
  apiKeyField: ClaudeApiKeyField;
  isFullUrl: boolean;
  /** 思考档位（auto 不落 meta）：openai_* 格式下「经路由怎么发客户端的思考档位」。 */
  claudeReasoningEffort: ClaudeReasoningEffortChoice;
  billingMultiplier: string;
  customUserAgent: string;
  endpointAutoSelect: boolean;
  /** Codex anthropic 上游：模拟 Claude Code 客户端（显式 true 才落 meta）。 */
  codexImpersonateClaudeCode: boolean;
  /** Codex anthropic 上游：最大输出 tokens 的编辑态文本（>0 落 meta）。 */
  codexMaxOutputTokens: string;
  /** Codex Chat 格式思考能力组（openai_chat 才落 meta，经归一）。 */
  codexChatReasoning: CodexChatReasoning;
  /** Codex Chat 格式提示词缓存路由（auto 不落 meta）。 */
  promptCacheRouting: PromptCacheRoutingMode;
  /** 本地代理请求覆盖的编辑态文本（Header / Body JSON；提交时统一解析）。 */
  localProxyHeadersOverride: string;
  localProxyBodyOverride: string;
}
