/**
 * 供应商表单主体（源：/home/isatis/gh/cc-switch/src/components/providers/forms/
 * ProviderForm.tsx 的 claude/codex/gemini 三分支裁剪移植）：
 * - 两步预设选择器 + 基本信息（名称/官网/备注）+ 按 Agent 分发字段 + 配置编辑器；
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
import { AGENT_LABELS } from '../contracts.js';
import type { ClaudeApiKeyField, CodexApiFormat, CustomEndpoint, Provider, ProviderCategory, ProviderMeta } from '../shared/types.js';
import { providerPresets, type ProviderPreset } from '../shared/presets/claudeProviderPresets.js';
import { codexProviderPresets, type CodexProviderPreset } from '../shared/presets/codexProviderPresets.js';
import { geminiProviderPresets, type GeminiProviderPreset } from '../shared/presets/geminiProviderPresets.js';
import { getCodexCustomTemplate } from '../shared/presets/codexTemplates.js';
import { applyTemplateValues, getApiKeyFromConfig, hasApiKeyField, setApiKeyInConfig } from '../shared/providerConfigUtils.js';
import { codexApiFormatFromWireApi, extractCodexBaseUrl, extractCodexModelName, extractCodexWireApi, setCodexBaseUrl as setCodexBaseUrlInConfig, setCodexModelName, setCodexWireApi } from '../shared/codex/toml.js';
import { extractProviderBaseUrl } from '../shared/codex/toml.js';
import { ConfirmDialog, TextField, joinClasses, toast, type ConfirmDialogState, type PresetEntry } from './shared.js';
import { ProviderPresetSelector } from './ProviderPresetSelector.js';
import { ClaudeFormFields, type ClaudeModelEnvField } from './fields/ClaudeFormFields.js';
import { CodexFormFields } from './fields/CodexFormFields.js';
import { GeminiFormFields } from './fields/GeminiFormFields.js';
import { EndpointSpeedTest } from './EndpointSpeedTest.js';
import { ClaudeConfigEditor, CodexConfigEditor, GeminiConfigEditor } from './ConfigEditors.js';
import type { FetchedModel } from './fields/ModelInputWithFetch.js';
import type { UiRuntime } from '@aork/sdk/client';
import { AGENT_PROXY } from '../contracts.js';
import styles from './proxy.module.css';

// ---------------------------------------------------------------------------
// 默认配置模板（helpers/opencodeFormUtils 的 claude/codex/gemini 段）
// ---------------------------------------------------------------------------

const CLAUDE_DEFAULT_CONFIG = JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_BASE_URL: '' } }, null, 2);
const GEMINI_DEFAULT_CONFIG = JSON.stringify({ env: {}, config: {} }, null, 2);

/** 表单提交值：ProviderFormData 之外带预设来源与组装好的 meta。 */
export interface ProviderFormValues extends ProviderFormData {
  presetId?: string | undefined;
  presetCategory?: ProviderCategory | undefined;
  /** 组装后的供应商元数据（apiFormat 等，upstreamFormatFor 的数据源）。 */
  meta?: ProviderMeta | undefined;
  category?: ProviderCategory | undefined;
  /** 编辑时的原 id（改名即换 id 的语义由服务端处理）。 */
  originalId?: string | undefined;
}

export interface ProviderFormInitialData {
  id?: string;
  name?: string;
  websiteUrl?: string;
  notes?: string;
  settingsConfig?: Record<string, unknown>;
  category?: ProviderCategory;
  meta?: ProviderMeta;
  icon?: string;
  iconColor?: string;
}

export interface ProviderFormProps {
  agent: AgentId;
  runtime: UiRuntime;
  /** 编辑时传原行投影；新增不传。 */
  initialData?: ProviderFormInitialData | undefined;
  submitLabel: string;
  onSubmit: (values: ProviderFormValues) => Promise<void> | void;
  onCancel: () => void;
}

type AnyAgentPreset = ProviderPreset | CodexProviderPreset | GeminiProviderPreset;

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

/** Claude 模型字段解析（useModelState.parseModelsFromConfig 的 Haiku/Sonnet/Opus/主模型段）。 */
interface ClaudeModelState {
  model: string;
  haiku: string;
  haikuName: string;
  sonnet: string;
  sonnetName: string;
  opus: string;
  opusName: string;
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
    return {
      model,
      haiku: text('ANTHROPIC_DEFAULT_HAIKU_MODEL') || model,
      haikuName: text('ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME') || stripClaudeOneMMarker(text('ANTHROPIC_DEFAULT_HAIKU_MODEL') || model),
      sonnet: text('ANTHROPIC_DEFAULT_SONNET_MODEL') || model,
      sonnetName: text('ANTHROPIC_DEFAULT_SONNET_MODEL_NAME') || stripClaudeOneMMarker(text('ANTHROPIC_DEFAULT_SONNET_MODEL') || model),
      opus: text('ANTHROPIC_DEFAULT_OPUS_MODEL') || model,
      opusName: text('ANTHROPIC_DEFAULT_OPUS_MODEL_NAME') || stripClaudeOneMMarker(text('ANTHROPIC_DEFAULT_OPUS_MODEL') || model),
    };
  } catch {
    return { model: '', haiku: '', haikuName: '', sonnet: '', sonnetName: '', opus: '', opusName: '' };
  }
}

/** Gemini .env 文本 ↔ 对象（GeminiConfigSections 的 envStringToObj 语义）。 */
function envStringToObj(envText: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of envText.split('\n')) {
    const trimmed = line.trim().replace(/^export\s+/, '');
    if (!trimmed || trimmed.startsWith('#')) continue;
    const index = trimmed.indexOf('=');
    if (index <= 0) continue;
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (key) result[key] = value;
  }
  return result;
}
function envObjToString(env: Record<string, unknown>): string {
  return Object.entries(env)
    .map(([key, value]) => `${key}=${String(value ?? '')}`)
    .join('\n');
}

// ---------------------------------------------------------------------------

export function ProviderForm({ agent, runtime, initialData, submitLabel, onSubmit, onCancel }: ProviderFormProps): ReactNode {
  const agentLabel = AGENT_LABELS[agent];
  const isEditMode = Boolean(initialData);

  // ── 预设 ────────────────────────────────────────────────────────────────
  const presetEntries = useMemo(() => buildPresetEntries(agent), [agent]);
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(isEditMode ? null : 'custom');
  const [activePreset, setActivePreset] = useState<{ id: string; category?: ProviderCategory; isPartner?: boolean } | null>(null);

  // ── 基本信息 ────────────────────────────────────────────────────────────
  const [name, setName] = useState(initialData?.name ?? '');
  const [websiteUrl, setWebsiteUrl] = useState(initialData?.websiteUrl ?? '');
  const [notes, setNotes] = useState(initialData?.notes ?? '');
  const [category, setCategory] = useState<ProviderCategory | undefined>(initialData?.category);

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
  const [claudeApiKey, setClaudeApiKey] = useState(() => getApiKeyFromConfig(initialConfigText, appTypeOf));
  const [geminiApiKey, setGeminiApiKey] = useState(() => getApiKeyFromConfig(initialConfigText, 'gemini'));

  const [claudeBaseUrl, setClaudeBaseUrl] = useState(() => {
    try {
      const env = (JSON.parse(initialConfigText || '{}')?.env ?? {}) as Record<string, unknown>;
      return typeof env.ANTHROPIC_BASE_URL === 'string' ? env.ANTHROPIC_BASE_URL : '';
    } catch {
      return '';
    }
  });

  const [codexApiKey, setCodexApiKey] = useState(() => {
    try {
      const auth = JSON.parse(codexAuth || '{}') as Record<string, unknown>;
      return typeof auth.OPENAI_API_KEY === 'string' ? auth.OPENAI_API_KEY : '';
    } catch {
      return '';
    }
  });
  const [codexBaseUrl, setCodexBaseUrl] = useState(() => extractCodexBaseUrl(codexConfig) ?? '');
  const [codexModel, setCodexModel] = useState(() => extractCodexModelName(codexConfig) ?? '');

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
    apiFormat: initialData?.meta?.apiFormat ?? (agent === 'claude' ? 'anthropic' : undefined),
    apiKeyField: initialData?.meta?.apiKeyField ?? 'ANTHROPIC_AUTH_TOKEN',
    isFullUrl: initialData?.meta?.isFullUrl ?? false,
    billingMultiplier: initialData?.meta?.billingMultiplier ?? '',
    customUserAgent: initialData?.meta?.customUserAgent ?? '',
    endpointAutoSelect: initialData?.meta?.endpointAutoSelect ?? true,
  }));
  const metaRef = useRef(meta);
  metaRef.current = meta;

  const handleClaudeApiKeyChange = useCallback(
    (value: string) => {
      setClaudeApiKey(value);
      // 写回时用当前 apiKeyField（切换字段名后新值落在新字段）
      setClaudeConfig(previous => setApiKeyInConfig(previous, value, { createIfMissing: true, apiKeyField: metaRef.current.apiKeyField }));
    },
    [],
  );

  const handleClaudeBaseUrlChange = useCallback((value: string) => {
    setClaudeBaseUrl(value);
    updateClaudeEnv('ANTHROPIC_BASE_URL', value.trim());
  }, [updateClaudeEnv]);

  const handleClaudeModelChange = useCallback(
    (field: ClaudeModelEnvField, value: string) => {
      updateClaudeEnv(field, value);
    },
    [updateClaudeEnv],
  );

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
      setCodexApiKey(value);
      setCodexAuth(previous => {
        try {
          const auth = JSON.parse(previous || '{}') as Record<string, any>;
          auth.OPENAI_API_KEY = value;
          return JSON.stringify(auth, null, 2);
        } catch {
          return previous;
        }
      });
    },
    [],
  );

  const handleCodexBaseUrlChange = useCallback(
    (value: string) => {
      setCodexBaseUrl(value);
      setCodexConfig(previous => setCodexBaseUrlInConfig(previous, value));
    },
    [],
  );

  const handleCodexModelChange = useCallback(
    (value: string) => {
      setCodexModel(value);
      setCodexConfig(previous => setCodexModelName(previous, value));
    },
    [],
  );

  const handleCodexApiFormatChange = useCallback((format: CodexApiFormat) => {
    // Codex 总是对本地代理讲 Responses：切换格式时归一 wire_api（ensureCodexResponsesWireApi）
    setMetaState(current => ({ ...current, apiFormat: format as ProviderMeta['apiFormat'] }));
    setCodexConfig(previous => setCodexWireApi(previous, 'responses'));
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
      setGeminiApiKey(value);
      updateGeminiEnvField('GEMINI_API_KEY', value.trim());
    },
    [updateGeminiEnvField],
  );
  const handleGeminiBaseUrlChange = useCallback(
    (value: string) => {
      setGeminiBaseUrl(value);
      updateGeminiEnvField('GOOGLE_GEMINI_BASE_URL', value.trim().replace(/\/+$/, ''));
    },
    [updateGeminiEnvField],
  );
  const handleGeminiModelChange = useCallback(
    (value: string) => {
      setGeminiModel(value);
      updateGeminiEnvField('GEMINI_MODEL', value.trim());
    },
    [updateGeminiEnvField],
  );

  // ── 端点测速 ────────────────────────────────────────────────────────────
  const [isSpeedTestOpen, setIsSpeedTestOpen] = useState(false);
  const [draftCustomEndpoints, setDraftCustomEndpoints] = useState<string[]>([]);
  const speedTestCandidates = useMemo(() => {
    const preset = selectedPresetEntrySafe(presetEntries, selectedPresetId);
    const candidates = (preset?.endpointCandidates ?? []) as string[] | undefined;
    const list: { url: string; isCustom?: boolean }[] = (candidates ?? []).map(url => ({ url, isCustom: false }));
    for (const url of draftCustomEndpoints) list.push({ url, isCustom: true });
    const saved = initialData?.meta?.custom_endpoints;
    if (saved) for (const endpoint of Object.values(saved)) list.push({ url: endpoint.url, isCustom: true });
    return list;
  }, [presetEntries, selectedPresetId, draftCustomEndpoints, initialData]);

  // ── 模型列表拉取（AGENT_PROXY.commands.fetchModels）────────────────────
  const [fetchedModels, setFetchedModels] = useState<FetchedModel[]>([]);
  const [isFetchingModels, setIsFetchingModels] = useState(false);
  const currentBaseUrl = agent === 'claude' ? claudeBaseUrl : agent === 'codex' ? codexBaseUrl : geminiBaseUrl;
  const currentApiKey = agent === 'claude' ? claudeApiKey : agent === 'codex' ? codexApiKey : geminiApiKey;
  const handleFetchModels = useCallback(() => {
    if (!currentBaseUrl.trim() || !currentApiKey.trim()) {
      toast.error('请先填写 API 端点与 API Key 再拉取模型列表');
      return;
    }
    setIsFetchingModels(true);
    runtime
      .command<FetchedModel[]>(
        AGENT_PROXY.commands.fetchModels,
        {
          agent,
          baseUrl: currentBaseUrl.trim(),
          apiKey: currentApiKey,
          isFullUrl: metaRef.current.isFullUrl,
          userAgent: metaRef.current.customUserAgent || undefined,
          apiFormat: metaRef.current.apiFormat,
        },
        `agentProxy.fetchModels:${agent}:${currentBaseUrl.trim()}`,
      )
      .then(models => {
        setFetchedModels(models);
        if (models.length === 0) toast.info('端点没有返回任何模型');
        else toast.success(`已获取 ${models.length} 个模型`);
      })
      .catch(error => {
        console.warn('[ModelFetch] Failed:', error);
        toast.error(`拉取模型列表失败：${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => setIsFetchingModels(false));
  }, [agent, runtime, currentBaseUrl, currentApiKey]);

  // ── 预设应用 ────────────────────────────────────────────────────────────
  const handlePresetChange = useCallback(
    (value: string) => {
      setSelectedPresetId(value);
      setDraftCustomEndpoints([]);
      if (value === 'custom') {
        setActivePreset(null);
        setCategory(undefined);
        setName('');
        setWebsiteUrl('');
        setNotes('');
        if (agent === 'codex') {
          const template = getCodexCustomTemplate();
          setCodexAuth(JSON.stringify(template.auth, null, 2));
          setCodexConfig(template.config);
          setCodexApiKey('');
          setCodexBaseUrl(extractCodexBaseUrl(template.config) ?? '');
          setCodexModel(extractCodexModelName(template.config) ?? '');
          setMetaState(current => ({ ...current, apiFormat: codexApiFormatFromWireApi(extractCodexWireApi(template.config)) ?? 'openai_responses' }));
        } else if (agent === 'gemini') {
          setGeminiEnv('');
          setGeminiConfig('{}');
          setGeminiApiKey('');
          setGeminiBaseUrl('');
          setGeminiModel('');
        } else {
          setClaudeConfig(CLAUDE_DEFAULT_CONFIG);
          setClaudeApiKey('');
          setClaudeBaseUrl('');
          setMetaState(current => ({ ...current, apiFormat: 'anthropic', apiKeyField: 'ANTHROPIC_AUTH_TOKEN', isFullUrl: false }));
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
      setCategory(preset.category);
      setName(preset.name);
      setWebsiteUrl(preset.websiteUrl ?? '');

      if (agent === 'codex') {
        const codexPreset = preset as CodexProviderPreset;
        const auth = codexPreset.auth ?? {};
        const config = codexPreset.config ?? '';
        setCodexAuth(JSON.stringify(auth, null, 2));
        setCodexConfig(config);
        setCodexApiKey(typeof (auth as Record<string, unknown>).OPENAI_API_KEY === 'string' ? ((auth as Record<string, unknown>).OPENAI_API_KEY as string) : '');
        setCodexBaseUrl(extractCodexBaseUrl(config) ?? '');
        setCodexModel(extractCodexModelName(config) ?? '');
        setMetaState(current => ({
          ...current,
          apiFormat: codexPreset.apiFormat ?? codexApiFormatFromWireApi(extractCodexWireApi(config)) ?? 'openai_responses',
        }));
        // config 归一 responses（保存路径同样会归一，这里预览一致）
        setCodexConfig(previous => setCodexWireApi(previous, 'responses'));
        return;
      }
      if (agent === 'gemini') {
        const geminiPreset = preset as GeminiProviderPreset;
        const settings = (geminiPreset.settingsConfig ?? {}) as Record<string, any>;
        const env = settings.env ?? {};
        const config = settings.config ?? {};
        setGeminiEnv(envObjToString(env));
        setGeminiConfig(JSON.stringify(config, null, 2));
        setGeminiApiKey(typeof env.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY : '');
        setGeminiBaseUrl(typeof env.GOOGLE_GEMINI_BASE_URL === 'string' ? env.GOOGLE_GEMINI_BASE_URL : '');
        setGeminiModel(typeof env.GEMINI_MODEL === 'string' ? env.GEMINI_MODEL : geminiPreset.model ?? '');
        return;
      }
      // claude
      const claudePreset = preset as ProviderPreset;
      const templated = applyTemplateValues(claudePreset.settingsConfig, claudePreset.templateValues) as Record<string, unknown>;
      setClaudeConfig(JSON.stringify(templated, null, 2));
      setClaudeApiKey(getApiKeyFromConfig(JSON.stringify(templated), undefined));
      setClaudeBaseUrl(typeof templated.env === 'object' && templated.env !== null && typeof (templated.env as Record<string, unknown>).ANTHROPIC_BASE_URL === 'string' ? ((templated.env as Record<string, unknown>).ANTHROPIC_BASE_URL as string) : '');
      setMetaState(current => ({
        ...current,
        apiFormat: claudePreset.apiFormat ?? 'anthropic',
        apiKeyField: claudePreset.apiKeyField ?? 'ANTHROPIC_AUTH_TOKEN',
        isFullUrl: false,
      }));
    },
    [agent, presetEntries],
  );

  // ── 提交（软校验 → 确认框 → performSubmit）─────────────────────────────
  const [softIssues, setSoftIssues] = useState<string[] | null>(null);
  const [pendingValues, setPendingValues] = useState<ProviderFormData | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const buildSettingsConfig = useCallback((): { text: string; error?: string } => {
    if (agent === 'codex') {
      try {
        const authJson = JSON.parse(codexAuth || '{}') as Record<string, unknown>;
        // 非官方供应商统一归一 wire_api=responses：Codex 对本地代理只讲 Responses 协议
        const normalizedConfig = category !== 'official' ? setCodexWireApi(codexConfig, 'responses') : codexConfig;
        return { text: JSON.stringify({ auth: authJson, config: normalizedConfig }) };
      } catch {
        return { text: codexAuth, error: 'auth.json 不是合法 JSON，请修正后再保存' };
      }
    }
    if (agent === 'gemini') {
      try {
        const envObj = envStringToObj(geminiEnv);
        const configObj = geminiConfig.trim() ? JSON.parse(geminiConfig) : {};
        return { text: JSON.stringify({ env: envObj, config: configObj }) };
      } catch (error) {
        return { text: geminiConfig, error: `config.json 解析失败：${error instanceof Error ? error.message : String(error)}` };
      }
    }
    return { text: claudeConfig.trim() };
  }, [agent, codexAuth, codexConfig, geminiEnv, geminiConfig, claudeConfig, category]);

  const collectIssues = useCallback((): string[] => {
    const issues: string[] = [];
    if (!name.trim()) issues.push('请填写供应商名称');
    if (category !== 'official' && category !== 'cloud_provider') {
      if (agent === 'claude' && !claudeBaseUrl.trim()) issues.push('非官方供应商请填写 API 端点');
      if (agent === 'claude' && !claudeApiKey.trim()) issues.push('非官方供应商请填写 API Key');
      if (agent === 'codex' && !codexBaseUrl.trim()) issues.push('非官方供应商请填写 API 端点');
      if (agent === 'codex' && !codexApiKey.trim()) issues.push('非官方供应商请填写 API Key');
      if (agent === 'gemini' && !geminiBaseUrl.trim()) issues.push('非官方供应商请填写 API 端点');
      if (agent === 'gemini' && !geminiApiKey.trim()) issues.push('非官方供应商请填写 API Key');
    }
    if (metaRef.current.billingMultiplier.trim() && !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(metaRef.current.billingMultiplier.trim())) {
      issues.push('供应商费用倍率请输入 0 到 1000 的数字，或留空使用 1 倍');
    }
    return issues;
  }, [agent, name, category, claudeBaseUrl, claudeApiKey, codexBaseUrl, codexApiKey, geminiBaseUrl, geminiApiKey]);

  const performSubmit = useCallback(
    async (values: ProviderFormData): Promise<void> => {
      const built = buildSettingsConfig();
      if (built.error) {
        toast.error(built.error);
        return;
      }
      const nextMeta: ProviderMeta = {};
      if ((agent === 'claude' || agent === 'codex') && category !== 'official' && metaRef.current.apiFormat !== undefined) {
        nextMeta.apiFormat = metaRef.current.apiFormat;
      }
      if (agent === 'claude' && category !== 'official' && metaRef.current.apiKeyField !== 'ANTHROPIC_AUTH_TOKEN') nextMeta.apiKeyField = metaRef.current.apiKeyField;
      if (metaRef.current.isFullUrl && category !== 'official') nextMeta.isFullUrl = true;
      if (metaRef.current.billingMultiplier.trim()) nextMeta.billingMultiplier = metaRef.current.billingMultiplier.trim();
      if (metaRef.current.customUserAgent.trim() && category !== 'official') nextMeta.customUserAgent = metaRef.current.customUserAgent.trim();
      nextMeta.endpointAutoSelect = metaRef.current.endpointAutoSelect;
      // 新增模式记录测速面板里添加的自定义端点（编辑模式的端点成员只由卡片操作管理）
      if (!isEditMode && draftCustomEndpoints.length > 0) {
        const now = Date.now();
        nextMeta.custom_endpoints = draftCustomEndpoints.reduce<Record<string, CustomEndpoint>>((acc, url) => {
          acc[url] = { url, addedAt: now };
          return acc;
        }, {});
      } else if (initialData?.meta?.custom_endpoints) {
        nextMeta.custom_endpoints = initialData.meta.custom_endpoints;
      }

      const payload: ProviderFormValues = {
        ...values,
        name: values.name.trim(),
        websiteUrl: values.websiteUrl?.trim() ?? '',
        settingsConfig: built.text,
        ...(Object.keys(nextMeta).length > 0 ? { meta: nextMeta } : {}),
        ...(category !== undefined ? { category } : {}),
        ...(activePreset ? { presetId: activePreset.id, ...(activePreset.category !== undefined ? { presetCategory: activePreset.category } : {}) } : {}),
        ...(initialData?.id !== undefined ? { originalId: initialData.id } : {}),
      };
      await onSubmit(payload);
    },
    [agent, buildSettingsConfig, category, draftCustomEndpoints, isEditMode, initialData, activePreset, onSubmit],
  );

  const handleSubmit = useCallback(async () => {
    setFormError(null);
    const built = buildSettingsConfig();
    // zod 校验（settingsConfig 的 JSON 语法与中文定位错误来自 providerSchema）
    const parsed = providerSchema.safeParse({
      name: name,
      websiteUrl: websiteUrl,
      notes: notes || undefined,
      settingsConfig: built.text,
      icon: initialData?.icon ?? '',
      iconColor: initialData?.iconColor ?? '',
    });
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      setFormError(first ? `${first.path.join('.') || '表单'}：${first.message}` : '表单校验失败');
      return;
    }
    const issues = collectIssues();
    if (issues.length > 0) {
      setPendingValues(parsed.data);
      setSoftIssues(issues);
      return;
    }
    setIsSubmitting(true);
    try {
      await performSubmit(parsed.data);
    } finally {
      setIsSubmitting(false);
    }
  }, [buildSettingsConfig, name, websiteUrl, notes, initialData, collectIssues, performSubmit]);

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
          setSoftIssues(null);
          setPendingValues(null);
          setSoftConfirm(null);
          if (values) {
            setIsSubmitting(true);
            try {
              await performSubmit(values);
            } finally {
              setIsSubmitting(false);
            }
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
  }, [softIssues, pendingValues, performSubmit]);

  const shouldShowApiKey = useMemo(() => {
    if (agent === 'claude') return category !== 'cloud_provider' || hasApiKeyField(claudeConfig, 'claude');
    return true;
  }, [agent, category, claudeConfig]);

  const isOfficial = category === 'official';

  return (
    <form
      className={styles.providerForm}
      onSubmit={event => {
        event.preventDefault();
        void handleSubmit();
      }}
    >
      {!isEditMode && (
        <ProviderPresetSelector agent={agent} selectedPresetId={selectedPresetId} presetEntries={presetEntries} onPresetChange={handlePresetChange} />
      )}

      <div className={styles.fieldsGroup}>
        <TextField id="provider-name" label="供应商名称" value={name} onChange={setName} required placeholder={agentLabel === 'Codex' ? '例如：OpenRouter' : '例如：DeepSeek'} />
        <TextField id="provider-website" label="官网（可选）" value={websiteUrl} onChange={setWebsiteUrl} type="url" placeholder="https://" />
        <TextField id="provider-notes" label="备注（可选）" value={notes} onChange={setNotes} placeholder="显示在卡片副标题；留空显示请求地址" />
      </div>

      {agent === 'claude' && (
        <ClaudeFormFields
          category={category}
          apiKey={claudeApiKey}
          onApiKeyChange={handleClaudeApiKeyChange}
          shouldShowApiKey={shouldShowApiKey}
          apiKeyField={(meta.apiKeyField ?? 'ANTHROPIC_AUTH_TOKEN') as ClaudeApiKeyField}
          onApiKeyFieldChange={handleApiKeyFieldChange}
          apiKeyUrl={undefined}
          apiFormat={(meta.apiFormat ?? 'anthropic') as 'anthropic' | 'openai_chat' | 'openai_responses' | 'gemini_native'}
          onApiFormatChange={handleClaudeApiFormatChange}
          baseUrl={claudeBaseUrl}
          onBaseUrlChange={handleClaudeBaseUrlChange}
          shouldShowSpeedTest
          onOpenSpeedTest={() => setIsSpeedTestOpen(true)}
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
          onModelChange={handleClaudeModelChange}
          fetchedModels={fetchedModels}
          isFetchingModels={isFetchingModels}
          onFetchModels={handleFetchModels}
          billingMultiplier={meta.billingMultiplier}
          onBillingMultiplierChange={value => setMetaState(current => ({ ...current, billingMultiplier: value }))}
          customUserAgent={meta.customUserAgent}
          onCustomUserAgentChange={value => setMetaState(current => ({ ...current, customUserAgent: value }))}
        />
      )}

      {agent === 'codex' && (
        <CodexFormFields
          category={category}
          codexApiKey={codexApiKey}
          onApiKeyChange={handleCodexApiKeyChange}
          apiFormat={(meta.apiFormat as CodexApiFormat | undefined) ?? 'openai_responses'}
          onApiFormatChange={handleCodexApiFormatChange}
          codexBaseUrl={codexBaseUrl}
          onBaseUrlChange={handleCodexBaseUrlChange}
          shouldShowSpeedTest
          onOpenSpeedTest={() => setIsSpeedTestOpen(true)}
          isFullUrl={meta.isFullUrl}
          onFullUrlChange={checked => setMetaState(current => ({ ...current, isFullUrl: checked }))}
          codexModel={codexModel}
          onModelChange={handleCodexModelChange}
          fetchedModels={fetchedModels}
          isFetchingModels={isFetchingModels}
          onFetchModels={handleFetchModels}
          billingMultiplier={meta.billingMultiplier}
          onBillingMultiplierChange={value => setMetaState(current => ({ ...current, billingMultiplier: value }))}
          customUserAgent={meta.customUserAgent}
          onCustomUserAgentChange={value => setMetaState(current => ({ ...current, customUserAgent: value }))}
        />
      )}

      {agent === 'gemini' && (
        <GeminiFormFields
          category={category}
          shouldShowApiKey={shouldShowApiKey}
          apiKey={geminiApiKey}
          onApiKeyChange={handleGeminiApiKeyChange}
          baseUrl={geminiBaseUrl}
          onBaseUrlChange={handleGeminiBaseUrlChange}
          shouldShowSpeedTest={!isOfficial}
          onOpenSpeedTest={() => setIsSpeedTestOpen(true)}
          model={geminiModel}
          onModelChange={handleGeminiModelChange}
          fetchedModels={fetchedModels}
          isFetchingModels={isFetchingModels}
          onFetchModels={handleFetchModels}
        />
      )}

      {/* 配置编辑器 */}
      {agent === 'codex' ? (
        <CodexConfigEditor authValue={codexAuth} configValue={codexConfig} onAuthChange={setCodexAuth} onConfigChange={setCodexConfig} showProxyTakeoverNotice />
      ) : agent === 'gemini' ? (
        <GeminiConfigEditor envValue={geminiEnv} configValue={geminiConfig} onEnvChange={setGeminiEnv} onConfigChange={setGeminiConfig} />
      ) : (
        <ClaudeConfigEditor value={claudeConfig} onChange={setClaudeConfig} />
      )}

      {formError && (
        <p role="alert" className={styles.formError}>
          {formError}
        </p>
      )}

      <div className={styles.formActions}>
        <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)} onClick={onCancel} disabled={isSubmitting}>
          取消
        </button>
        <button type="submit" className={styles.buttonPrimary} disabled={isSubmitting}>
          {isSubmitting ? '保存中…' : submitLabel}
        </button>
      </div>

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
        initialEndpoints={speedTestCandidates}
        visible={isSpeedTestOpen}
        onClose={() => setIsSpeedTestOpen(false)}
        autoSelect={meta.endpointAutoSelect}
        onAutoSelectChange={checked => setMetaState(current => ({ ...current, endpointAutoSelect: checked }))}
        onCustomEndpointsChange={isEditMode ? undefined : setDraftCustomEndpoints}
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
  billingMultiplier: string;
  customUserAgent: string;
  endpointAutoSelect: boolean;
}
