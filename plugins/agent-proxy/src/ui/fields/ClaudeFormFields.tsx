/**
 * Claude 表单字段（源：/home/isatis/gh/cc-switch/src/components/providers/forms/
 * ClaudeFormFields.tsx 经典布局裁剪）：API Key（官方=禁用灰底、云厂商不标星）→
 * 请求地址（标签「请求地址」+必填星 + 「?」说明随上游格式切换 + 右侧「管理与测速」
 * 文字按钮）→「高级选项」可折叠卡（圆角 12px、描边、内边距 16px，任一高级项有值
 * 自动展开、不自动收起）：上游格式（直连模式下格式不可用的后果提示）→ 思考档位 →
 * 完整 URL（一行两端 + 「?」Gemini Native 变体）→ 认证字段（仅 anthropic）→
 * 模型映射（「一键设置」+「获取模型列表」+ 四列表格五行：Sonnet/Opus/Fable/Haiku/
 * Subagent，每行 1M 勾选写回 [1m] 后缀）→ 默认兜底模型（独立区块 + 1M + 缺失警告）→
 * 路由专属组（费用倍率 / 自定义 User-Agent + 预设菜单 / 本地代理请求覆盖），
 * 组首灰字「以下设置只在路由、聚合模式下生效。」；官方类目只渲染禁用态 API Key。
 * 托管 OAuth（Copilot/xAI/账号选择）段随宿主能力裁掉。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { ProviderCategory, ClaudeApiKeyField } from '../../shared/types.js';
import type { TemplateValueConfig } from '../../shared/presets/claudeProviderPresets.js';
import { ApiKeyInput } from './ApiKeyInput.js';
import { ModelInputWithFetch, type FetchedModel } from './ModelInputWithFetch.js';
import { RequestOverridesField } from './RequestOverridesField.js';
import { HelpTip, ImeSafeInput, PROXY_UI_TEXT, Spinner, Switch, joinClasses, toast } from '../shared.js';
import styles from '../proxy.module.css';

/** Claude 模型 env 字段（useModelState 的 ClaudeModelEnvField：含 Fable/Subagent 全集）。 */
export type ClaudeModelEnvField =
  | 'ANTHROPIC_MODEL'
  | 'ANTHROPIC_DEFAULT_HAIKU_MODEL'
  | 'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME'
  | 'ANTHROPIC_DEFAULT_SONNET_MODEL'
  | 'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME'
  | 'ANTHROPIC_DEFAULT_OPUS_MODEL'
  | 'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME'
  | 'ANTHROPIC_DEFAULT_FABLE_MODEL'
  | 'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME'
  | 'CLAUDE_CODE_SUBAGENT_MODEL';

/** 思考档位选择（cc ClaudeReasoningEffortField 的 ClaudeReasoningEffortChoice；auto 不落 meta）。 */
export type ClaudeReasoningEffortChoice = 'auto' | 'passthrough' | 'off';

export interface ClaudeFormFieldsProps {
  providerId?: string | undefined;
  category?: ProviderCategory | undefined;
  // API Key
  apiKey: string;
  onApiKeyChange: (value: string) => void;
  shouldShowApiKey: boolean;
  /** 编辑时已托管 Key 的占位（「已保存，留空则保持不变」）；未传用默认自动填充占位。 */
  apiKeyPlaceholder?: string | undefined;
  apiKeyField: ClaudeApiKeyField;
  onApiKeyFieldChange: (field: ClaudeApiKeyField) => void;
  /** 「获取 API Key ↗」链接地址（cc useApiKeyLink 算好的最终 URL；不显示时不传）。 */
  apiKeyUrl?: string | undefined;
  // API 格式
  apiFormat: 'anthropic' | 'openai_chat' | 'openai_responses' | 'gemini_native';
  onApiFormatChange: (format: ClaudeFormFieldsProps['apiFormat']) => void;
  // 思考档位（openai_* 格式下显示）
  reasoningEffort: ClaudeReasoningEffortChoice;
  onReasoningEffortChange: (choice: ClaudeReasoningEffortChoice) => void;
  // 直连模式下格式不可用的后果提示（cc directModeFormatNotice；路由模式不传）
  directModeFormatNotice?: 'inUse' | 'switch' | undefined;
  // 模板变量输入组（cc ClaudeFormFields templateSection：带 templateValues 的预设，
  // 如 Azure 的 AZURE_RESOURCE_NAME）；entries 为空整组不渲染
  templateValueEntries?: Array<[string, TemplateValueConfig]> | undefined;
  templateValues?: Record<string, TemplateValueConfig> | undefined;
  /** 组标题里的预设名（cc templatePreset?.name）。 */
  templatePresetName?: string | undefined;
  onTemplateValueChange?: ((key: string, value: string) => void) | undefined;
  // Base URL + 测速
  baseUrl: string;
  onBaseUrlChange: (url: string) => void;
  shouldShowSpeedTest: boolean;
  onOpenSpeedTest: () => void;
  isFullUrl: boolean;
  onFullUrlChange: (checked: boolean) => void;
  // 模型
  shouldShowModelSelector: boolean;
  claudeModel: string;
  defaultHaikuModel: string;
  defaultHaikuModelName: string;
  defaultSonnetModel: string;
  defaultSonnetModelName: string;
  defaultOpusModel: string;
  defaultOpusModelName: string;
  defaultFableModel: string;
  defaultFableModelName: string;
  subagentModel: string;
  onModelChange: (field: ClaudeModelEnvField, value: string) => void;
  fetchedModels: FetchedModel[];
  isFetchingModels: boolean;
  onFetchModels: () => void;
  // 路由侧 meta
  billingMultiplier: string;
  onBillingMultiplierChange: (value: string) => void;
  customUserAgent: string;
  onCustomUserAgentChange: (value: string) => void;
  // 本地代理请求覆盖（Header / Body JSON）
  localProxyHeadersOverride: string;
  onLocalProxyHeadersOverrideChange: (value: string) => void;
  localProxyBodyOverride: string;
  onLocalProxyBodyOverrideChange: (value: string) => void;
}

/** 上游格式四项（cc zh.json providerForm.apiFormat*：原生直连，其余三种需开启路由）。 */
const API_FORMAT_OPTIONS = [
  { value: 'anthropic', label: PROXY_UI_TEXT.form.apiFormatAnthropic },
  { value: 'openai_chat', label: PROXY_UI_TEXT.form.apiFormatOpenAIChat },
  { value: 'openai_responses', label: PROXY_UI_TEXT.form.apiFormatOpenAIResponses },
  { value: 'gemini_native', label: PROXY_UI_TEXT.form.apiFormatGeminiNative },
];

/** 思考档位三选项（cc ClaudeReasoningEffortField CHOICES 同序同文案）。 */
const REASONING_EFFORT_OPTIONS: Array<{ value: ClaudeReasoningEffortChoice; label: string }> = [
  { value: 'auto', label: PROXY_UI_TEXT.form.reasoningEffortAuto },
  { value: 'passthrough', label: PROXY_UI_TEXT.form.reasoningEffortPassthrough },
  { value: 'off', label: PROXY_UI_TEXT.form.reasoningEffortOff },
];

/** UA 预设（cc config/userAgentPresets.ts USER_AGENT_PRESETS 同款 5 条）。 */
const USER_AGENT_PRESETS: readonly string[] = ['claude-cli/2.1.161 (external, cli)', 'claude-cli/2.1.161', 'claude-code/1.0.0', 'claude-code/0.1.0', 'Kilo-Code/1.0'];

const CLAUDE_ONE_M_MARKER = '[1m]';
function hasClaudeOneMMarker(model: string): boolean {
  return model.trimEnd().toLowerCase().endsWith(CLAUDE_ONE_M_MARKER);
}
function stripClaudeOneMMarker(model: string): string {
  const trimmedEnd = model.trimEnd();
  if (!trimmedEnd.toLowerCase().endsWith(CLAUDE_ONE_M_MARKER)) return model;
  return trimmedEnd.slice(0, -CLAUDE_ONE_M_MARKER.length).trimEnd();
}
function setClaudeOneMMarker(model: string, enabled: boolean): string {
  const base = stripClaudeOneMMarker(model).trim();
  if (!base) return '';
  return enabled ? `${base}${CLAUDE_ONE_M_MARKER}` : base;
}

/** UA 合法性（cc lib/userAgent.ts isValidUserAgentHeader 同口径）：trim 后仅排除
 * 除 Tab 外的控制字符与 DEL；空串视为未设置，合法。 */
function isValidUserAgentHeader(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === '') return true;
  return !/[\u0000-\u0008\u000a-\u001f\u007f]/.test(trimmed);
}

/** 倍率合法（cc BillingMultiplierField.isValidBillingMultiplier 同口径）：空或 0–1000。 */
function isValidBillingMultiplier(raw: string): boolean {
  const value = raw.trim();
  return value === '' || (/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) && Number(value) >= 0 && Number(value) <= 1000);
}

/** UA 预设下拉（cc CustomUserAgentField DropdownMenu 的原生等价：portal 固定定位菜单，
 * 点击外部 / Esc 关闭，条目等宽小字）。Codex 表单复用同一组件与预设清单。 */
export function UaPresetMenu({ onSelect }: { onSelect: (ua: string) => void }): ReactNode {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number }>();

  const place = () => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    setPos({ top: rect.bottom + 6, left: Math.max(8, rect.right - 260) });
  };

  useEffect(() => {
    if (!open) return;
    place();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && !buttonRef.current?.contains(target) && !menuRef.current?.contains(target)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={joinClasses(styles.buttonPrimary, styles.buttonNeutral, styles.buttonCompact)}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen(value => !value)}
      >
        {PROXY_UI_TEXT.form.customUserAgentPresets}
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ opacity: 0.6 }}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open &&
        createPortal(
          <div ref={menuRef} role="menu" className={styles.uaMenu} style={pos}>
            {USER_AGENT_PRESETS.map(preset => (
              <button
                key={preset}
                type="button"
                role="menuitem"
                className={styles.uaMenuItem}
                onClick={() => {
                  onSelect(preset);
                  setOpen(false);
                }}
              >
                {preset}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}

interface ModelRoleRow {
  role: 'sonnet' | 'opus' | 'fable' | 'haiku' | 'subagent';
  label: string;
  model: string;
  displayName?: string | undefined;
  modelField: ClaudeModelEnvField;
  displayNameField?: ClaudeModelEnvField | undefined;
  inputId: string;
}

export function ClaudeFormFields(props: ClaudeFormFieldsProps): ReactNode {
  const {
    category,
    apiKey,
    onApiKeyChange,
    shouldShowApiKey,
    apiKeyPlaceholder,
    apiKeyField,
    onApiKeyFieldChange,
    apiKeyUrl,
    apiFormat,
    onApiFormatChange,
    reasoningEffort,
    onReasoningEffortChange,
    directModeFormatNotice,
    templateValueEntries,
    templateValues,
    templatePresetName,
    onTemplateValueChange,
    baseUrl,
    onBaseUrlChange,
    shouldShowSpeedTest,
    onOpenSpeedTest,
    isFullUrl,
    onFullUrlChange,
    shouldShowModelSelector,
    claudeModel,
    defaultHaikuModel,
    defaultHaikuModelName,
    defaultSonnetModel,
    defaultSonnetModelName,
    defaultOpusModel,
    defaultOpusModelName,
    defaultFableModel,
    defaultFableModelName,
    subagentModel,
    onModelChange,
    fetchedModels,
    isFetchingModels,
    onFetchModels,
    billingMultiplier,
    onBillingMultiplierChange,
    customUserAgent,
    onCustomUserAgentChange,
    localProxyHeadersOverride,
    onLocalProxyHeadersOverrideChange,
    localProxyBodyOverride,
    onLocalProxyBodyOverrideChange,
  } = props;

  const isOfficial = category === 'official';
  const usesThirdPartyEndpoint = category !== 'official' && category !== 'cloud_provider';
  const uaInvalid = !isValidUserAgentHeader(customUserAgent);
  const billingInvalid = !isValidBillingMultiplier(billingMultiplier);
  const hasRequestOverrides = localProxyHeadersOverride.trim() !== '' || localProxyBodyOverride.trim() !== '';

  /** 字段名后的「?」说明卡（cc labelWithHelp 同形态：规则收进 ?，后果留在页面）；
   * required 时带必填星（只标读屏语义的星号，原生 required 由软校验兜底）。 */
  const labelWithHelp = (label: string, help: ReactNode, htmlFor?: string, required = false): ReactNode => (
    <span className={styles.labelHelpCluster}>
      <label htmlFor={htmlFor} className={styles.fieldLabel}>
        {label}
        {required && (
          <span className={styles.fieldRequired} aria-hidden="true">
            *
          </span>
        )}
      </label>
      <HelpTip title={label}>{help}</HelpTip>
    </span>
  );

  // 模板变量输入组（cc ClaudeFormFields.tsx:823-860 templateSection）：组标题
  // 「{预设名} 参数配置」+ 每变量一项（label/placeholder/必填星）；改值即时回写
  // 占位路径（onTemplateValueChange），空值走提交软校验「请填写 {label}」。
  const templateSection: ReactNode =
    templateValueEntries && templateValueEntries.length > 0 ? (
      <div className={styles.templateGroup}>
        <p className={styles.templateGroupTitle}>{`${templatePresetName} 参数配置`}</p>
        {templateValueEntries.map(([key, config]) => (
          <div key={key} className={styles.field}>
            <label htmlFor={`template-${key}`} className={styles.fieldLabel}>
              {config.label}
              <span className={styles.fieldRequired} aria-hidden="true">
                *
              </span>
            </label>
            <ImeSafeInput
              id={`template-${key}`}
              value={templateValues?.[key]?.editorValue ?? config.editorValue ?? config.defaultValue ?? ''}
              onValueChange={next => onTemplateValueChange?.(key, next)}
              placeholder={config.placeholder || config.label}
              required
              ariaRequired
            />
          </div>
        ))}
      </div>
    ) : null;

  // ── 模型角色行（cc ClaudeFormFields:677-723 五行同序：Sonnet、Opus、Fable、Haiku、Subagent）──
  const modelRoleRows: ModelRoleRow[] = [
    { role: 'sonnet', label: PROXY_UI_TEXT.form.modelRoleSonnet, model: defaultSonnetModel, displayName: defaultSonnetModelName, modelField: 'ANTHROPIC_DEFAULT_SONNET_MODEL', displayNameField: 'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME', inputId: 'claudeDefaultSonnetModel' },
    { role: 'opus', label: PROXY_UI_TEXT.form.modelRoleOpus, model: defaultOpusModel, displayName: defaultOpusModelName, modelField: 'ANTHROPIC_DEFAULT_OPUS_MODEL', displayNameField: 'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME', inputId: 'claudeDefaultOpusModel' },
    { role: 'fable', label: PROXY_UI_TEXT.form.modelRoleFable, model: defaultFableModel, displayName: defaultFableModelName, modelField: 'ANTHROPIC_DEFAULT_FABLE_MODEL', displayNameField: 'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME', inputId: 'claudeDefaultFableModel' },
    { role: 'haiku', label: PROXY_UI_TEXT.form.modelRoleHaiku, model: defaultHaikuModel, displayName: defaultHaikuModelName, modelField: 'ANTHROPIC_DEFAULT_HAIKU_MODEL', displayNameField: 'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME', inputId: 'claudeDefaultHaikuModel' },
    { role: 'subagent', label: PROXY_UI_TEXT.form.modelRoleSubagent, model: subagentModel, modelField: 'CLAUDE_CODE_SUBAGENT_MODEL', inputId: 'claudeCodeSubagentModel' },
  ];

  /** 模型名变更（cc handleRoleModelChange 同规则）：显示名留空或就是旧模型名时跟随新
   * 模型名（[1m] 标记不进显示名）；用户自定义过的显示名不动。 */
  const handleRoleModelChange = (row: ModelRoleRow, value: string): void => {
    const oldModelBase = stripClaudeOneMMarker(row.model).trim();
    const nextModelBase = stripClaudeOneMMarker(value).trim();
    const displayName = row.displayName?.trim() ?? '';
    const shouldSyncDisplayName = !displayName || displayName === oldModelBase;
    onModelChange(row.modelField, value);
    if (row.displayNameField && shouldSyncDisplayName) onModelChange(row.displayNameField, nextModelBase);
  };
  const handleRoleOneMChange = (row: ModelRoleRow, enabled: boolean): void => {
    handleRoleModelChange(row, setClaudeOneMMarker(row.model, enabled));
  };

  /** 一键设置（cc ClaudeFormFields:1222-1244）：按面板从上到下取值、默认兜底模型最后使用，
   * 写到全部角色（显示名写去标记模型名）并 toast；全空禁用。 */
  const quickSetValue = defaultSonnetModel || defaultOpusModel || defaultFableModel || defaultHaikuModel || subagentModel || claudeModel;
  const handleQuickSet = (): void => {
    if (!quickSetValue) return;
    for (const row of modelRoleRows) {
      onModelChange(row.modelField, quickSetValue);
      if (row.displayNameField) onModelChange(row.displayNameField, stripClaudeOneMMarker(quickSetValue));
    }
    toast.success(PROXY_UI_TEXT.form.quickSetSuccess);
  };

  // 高级选项折叠卡（cc ClaudeFormFields:284-310 hasAnyAdvancedValue 同规则）：模型映射、
  // 上游格式、思考档位、认证字段、完整 URL、UA、倍率、请求覆盖任一有值时自动展开（仅
  // 折叠→展开，不自动收起）。
  const hasAnyAdvancedValue = !!(claudeModel || defaultHaikuModel || defaultSonnetModel || defaultOpusModel || defaultFableModel || subagentModel || (category !== 'cloud_provider' && apiFormat !== 'anthropic') || reasoningEffort !== 'auto' || apiKeyField !== 'ANTHROPIC_AUTH_TOKEN' || isFullUrl || customUserAgent || billingMultiplier || hasRequestOverrides);
  const [advancedExpanded, setAdvancedExpanded] = useState(hasAnyAdvancedValue);
  useEffect(() => {
    if (hasAnyAdvancedValue) setAdvancedExpanded(true);
  }, [hasAnyAdvancedValue]);

  // 请求地址说明随上游格式四选一（cc ClaudeFormFields:862-870，💡 已剥）
  const endpointHint = apiFormat === 'openai_responses' ? PROXY_UI_TEXT.form.apiHintResponses : apiFormat === 'openai_chat' ? PROXY_UI_TEXT.form.apiHintOAI : apiFormat === 'gemini_native' ? PROXY_UI_TEXT.form.apiHintGeminiNative : PROXY_UI_TEXT.form.apiHint;

  // 兜底模型：直连时它是 Claude Code 的主模型（后台任务另用 Haiku 档），路由时才是回落
  const fallbackUsesOneM = hasClaudeOneMMarker(claudeModel);
  const fallbackModelBase = stripClaudeOneMMarker(claudeModel);
  const fallbackModelMissing = usesThirdPartyEndpoint && !(directModeFormatNotice ? defaultHaikuModel : claudeModel).trim();

  const modelCellInput = (row: ModelRoleRow): ReactNode => {
    const modelBase = stripClaudeOneMMarker(row.model);
    const usesOneM = hasClaudeOneMMarker(row.model);
    return (
      <ModelInputWithFetch
        id={row.inputId}
        value={modelBase}
        onChange={value => handleRoleModelChange(row, setClaudeOneMMarker(value, usesOneM))}
        fetchedModels={fetchedModels}
        isLoading={isFetchingModels}
      />
    );
  };

  return (
    <div className={styles.fieldsGroup}>
      {/* API Key：官方=禁用灰底、占位「官方登录无需填写…」、无眼睛与复制；云厂商不标星
         （cc ApiKeySection:53-58 + ApiKeyInput:63,98 禁用时不渲染眼睛与复制） */}
      {shouldShowApiKey && (
        <ApiKeyInput
          id="claude-api-key"
          label="API Key"
          value={apiKey}
          onChange={onApiKeyChange}
          disabled={isOfficial}
          required={!isOfficial && category !== 'cloud_provider'}
          placeholder={isOfficial ? PROXY_UI_TEXT.form.officialNoApiKey : (apiKeyPlaceholder ?? PROXY_UI_TEXT.apiKey.autoFillPlaceholder)}
          labelAside={
            !isOfficial && apiKeyUrl ? (
              <a href={apiKeyUrl} target="_blank" rel="noreferrer" className={styles.linkPrimary}>
                获取 API Key ↗
              </a>
            ) : undefined
          }
        />
      )}

      {/* 模板变量（cc templateSection 同位：apiKeySection 之后、endpointSection 之前） */}
      {templateSection}

      {/* 请求地址（cc EndpointField 形态）：标签「请求地址」+必填星（只标 aria-required）+
          「?」随格式切换；右侧「管理与测速」文字按钮开测速弹窗。官方与云厂商都不显示。 */}
      {shouldShowSpeedTest && (
        <div className={styles.field}>
          <div className={styles.endpointLabelRow}>
            {labelWithHelp(PROXY_UI_TEXT.form.apiEndpoint, endpointHint, 'claude-base-url', true)}
            <button type="button" className={styles.endpointManageBtn} onClick={onOpenSpeedTest}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
              </svg>
              {PROXY_UI_TEXT.form.manageAndTest}
            </button>
          </div>
          <ImeSafeInput id="claude-base-url" value={baseUrl} onValueChange={onBaseUrlChange} placeholder={PROXY_UI_TEXT.form.apiEndpointPlaceholder} ariaRequired />
        </div>
      )}

      {/* 高级选项折叠区（官方不渲染；cc rounded-lg=12px + border + p-4） */}
      {shouldShowModelSelector && (
        <div className={styles.advancedCard}>
          <button type="button" className={styles.advancedTriggerBtn} aria-expanded={advancedExpanded} onClick={() => setAdvancedExpanded(open => !open)}>
            <span aria-hidden="true" className={styles.advancedTriggerCaret}>{advancedExpanded ? '▾' : '▸'}</span>
            {PROXY_UI_TEXT.form.advancedOptions}
          </button>
          {advancedExpanded && (
            <div className={styles.advancedCardBody}>
              {/* 上游格式（云厂商不显示；cc ProviderForm 923-988） */}
              {category !== 'cloud_provider' && (
                <div className={styles.field}>
                  {labelWithHelp(PROXY_UI_TEXT.form.upstreamFormat, PROXY_UI_TEXT.form.upstreamFormatHelp, 'claude-api-format')}
                  <select
                    id="claude-api-format"
                    value={apiFormat}
                    className={styles.selectInput}
                    onChange={event => onApiFormatChange(event.target.value as ClaudeFormFieldsProps['apiFormat'])}
                  >
                    {API_FORMAT_OPTIONS.map(option => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  {/* 直连模式下格式不可用的后果提示（cc DirectModeFormatWarning：警告色小字） */}
                  {directModeFormatNotice && apiFormat !== 'anthropic' && (
                    <p role="alert" className={styles.directModeWarning}>
                      {directModeFormatNotice === 'inUse' ? PROXY_UI_TEXT.form.directModeFormatInUse : PROXY_UI_TEXT.form.directModeFormatSwitch}
                    </p>
                  )}
                </div>
              )}

              {/* 思考档位（仅 openai_chat / openai_responses；cc ClaudeFormFields:977-987） */}
              {category !== 'cloud_provider' && (apiFormat === 'openai_chat' || apiFormat === 'openai_responses') && (
                <div className={styles.field}>
                  {labelWithHelp(PROXY_UI_TEXT.form.reasoningEffort, PROXY_UI_TEXT.form.reasoningEffortHelp, 'claude-reasoning-effort')}
                  <select
                    id="claude-reasoning-effort"
                    value={reasoningEffort}
                    className={styles.selectInput}
                    onChange={event => onReasoningEffortChange(event.target.value as ClaudeReasoningEffortChoice)}
                  >
                    {REASONING_EFFORT_OPTIONS.map(option => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {/* 完整 URL（跟地址框显示；一行两端：左标签+「?」（Gemini Native 换说明）、右开关） */}
              {shouldShowSpeedTest && (
                <div className={styles.fullUrlRow}>
                  <span className={styles.labelHelpCluster}>
                    <label className={styles.fieldLabel} htmlFor="claude-full-url">
                      {PROXY_UI_TEXT.form.fullUrlLabel}
                    </label>
                    <HelpTip title={PROXY_UI_TEXT.form.fullUrlLabel}>{apiFormat === 'gemini_native' ? PROXY_UI_TEXT.form.fullUrlHelpGeminiNative : PROXY_UI_TEXT.form.fullUrlHelp}</HelpTip>
                  </span>
                  <Switch id="claude-full-url" checked={isFullUrl} onCheckedChange={onFullUrlChange} ariaLabel={PROXY_UI_TEXT.form.fullUrlLabel} />
                </div>
              )}

              {/* 认证字段只对 Anthropic 格式上游有意义（cc ClaudeFormFields:1198-1203） */}
              {apiFormat === 'anthropic' && (
                <div className={styles.field}>
                  {labelWithHelp(PROXY_UI_TEXT.form.authField, PROXY_UI_TEXT.form.authFieldHint, 'claude-api-key-field')}
                  <select
                    id="claude-api-key-field"
                    value={apiKeyField}
                    className={styles.selectInput}
                    onChange={event => onApiKeyFieldChange(event.target.value as ClaudeApiKeyField)}
                  >
                    <option value="ANTHROPIC_AUTH_TOKEN">{PROXY_UI_TEXT.form.authFieldAuthToken}</option>
                    <option value="ANTHROPIC_API_KEY">{PROXY_UI_TEXT.form.authFieldApiKey}</option>
                  </select>
                </div>
              )}

              {/* 模型映射（cc ClaudeFormFields:1206-1278）：标题+「?」，右侧一键设置与
                  获取模型列表两个 outline 小按钮（获取列表仅拉取中禁用） */}
              <div className={styles.modelMappingBlock}>
                <div className={styles.modelMappingHeader}>
                  {labelWithHelp(PROXY_UI_TEXT.form.modelMappingLabel, PROXY_UI_TEXT.form.modelMappingHint)}
                  <div className={styles.modelMappingActions}>
                    <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral, styles.buttonCompact)} onClick={handleQuickSet} disabled={!quickSetValue.trim()}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="m21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72" />
                        <path d="m14 7 3 3" />
                        <path d="M5 6v4" />
                        <path d="M19 14v4" />
                        <path d="M10 2v2" />
                        <path d="M7 8H3" />
                        <path d="M21 16h-4" />
                        <path d="M11 3H9" />
                      </svg>
                      {PROXY_UI_TEXT.form.quickSetModels}
                    </button>
                    {/* 不因缺地址 / Key 禁用（cc ClaudeFormFields:1261-1275）：点击时按缺失项弹
                        toast（ProviderForm 的前置检查）；只有加载中禁用。 */}
                    <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral, styles.buttonCompact)} onClick={onFetchModels} disabled={isFetchingModels} title={PROXY_UI_TEXT.form.fetchModels}>
                      {isFetchingModels ? (
                        <Spinner size={14} label="获取中" />
                      ) : (
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                          <polyline points="7 10 12 15 17 10" />
                          <line x1="12" x2="12" y1="15" y2="3" />
                        </svg>
                      )}
                      {PROXY_UI_TEXT.form.fetchModels}
                    </button>
                  </div>
                </div>

                {/* 四列表格（cc ClaudeFormFields:1280-1373）：表头 + 角色格灰底描边圆角块 +
                    Subagent 名称格灰底；列宽 120px/1fr/minmax(0,1fr)/104px */}
                <div className={styles.modelTableBody}>
                  <div className={joinClasses(styles.modelTableGrid, styles.modelTableHeader)}>
                    <span>{PROXY_UI_TEXT.form.modelRoleLabel}</span>
                    <span>{PROXY_UI_TEXT.form.modelDisplayNameLabel}</span>
                    <span>{PROXY_UI_TEXT.form.requestModelLabel}</span>
                    <span>{PROXY_UI_TEXT.form.modelOneMHeader}</span>
                  </div>
                  {modelRoleRows.map(row => {
                    const modelBase = stripClaudeOneMMarker(row.model);
                    const usesOneM = hasClaudeOneMMarker(row.model);
                    return (
                      <div key={row.role} className={styles.modelTableGrid}>
                        <div className={styles.modelRoleCell}>{row.label}</div>
                        {row.displayNameField ? (
                          <ImeSafeInput
                            value={row.displayName ?? ''}
                            onValueChange={next => onModelChange(row.displayNameField!, next)}
                            placeholder={modelBase || PROXY_UI_TEXT.form.modelDisplayNamePlaceholder}
                            ariaLabel={`${row.label} ${PROXY_UI_TEXT.form.modelDisplayNameLabel}`}
                          />
                        ) : (
                          <div className={joinClasses(styles.modelRoleCell, styles.modelRoleCellPlain)}>{PROXY_UI_TEXT.form.modelNoDisplayName}</div>
                        )}
                        {modelCellInput(row)}
                        <label className={styles.oneMLabel}>
                          <input
                            type="checkbox"
                            className={styles.oneMCheckbox}
                            checked={usesOneM}
                            disabled={!modelBase.trim()}
                            onChange={event => handleRoleOneMChange(row, event.target.checked)}
                          />
                          {PROXY_UI_TEXT.form.modelOneMLabel}
                        </label>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* 默认兜底模型（cc ClaudeFormFields:1385-1454 独立区块：标签+「?」两种说明、
                  输入+1M 复选、第三方端点未填警告） */}
              <div className={styles.fallbackBlock}>
                {labelWithHelp(PROXY_UI_TEXT.form.fallbackModelLabel, directModeFormatNotice ? PROXY_UI_TEXT.form.fallbackModelHelpDirect : PROXY_UI_TEXT.form.fallbackModelHelp, 'claudeModel')}
                <div className={styles.fallbackGrid}>
                  <ModelInputWithFetch
                    id="claudeModel"
                    value={fallbackModelBase}
                    onChange={value => onModelChange('ANTHROPIC_MODEL', setClaudeOneMMarker(value, fallbackUsesOneM))}
                    fetchedModels={fetchedModels}
                    isLoading={isFetchingModels}
                  />
                  <label className={styles.oneMLabel}>
                    <input
                      type="checkbox"
                      className={styles.oneMCheckbox}
                      checked={fallbackUsesOneM}
                      disabled={!fallbackModelBase.trim()}
                      onChange={event => {
                        const base = stripClaudeOneMMarker(claudeModel).trim();
                        if (!base) return;
                        onModelChange('ANTHROPIC_MODEL', setClaudeOneMMarker(base, event.target.checked));
                      }}
                    />
                    {PROXY_UI_TEXT.form.modelOneMLabel}
                  </label>
                </div>
                {fallbackModelMissing && (
                  <p role="alert" className={styles.directModeWarning}>
                    {directModeFormatNotice ? PROXY_UI_TEXT.form.fallbackModelHaikuMissing : PROXY_UI_TEXT.form.fallbackModelMissing}
                  </p>
                )}
              </div>

              {/* 路由侧分组（cc userAgentAndOverrides）：组首一句灰字说明 + 段间上边线 */}
              <div className={styles.advancedSection}>
                <p className={styles.routeOnlyHint}>以下设置只在路由、聚合模式下生效。</p>
                <div className={styles.field}>
                  {labelWithHelp(PROXY_UI_TEXT.form.billingMultiplier, PROXY_UI_TEXT.form.billingMultiplierHelp, 'claude-billing-multiplier')}
                  <ImeSafeInput id="claude-billing-multiplier" value={billingMultiplier} onValueChange={onBillingMultiplierChange} placeholder="1" ariaInvalid={billingInvalid} />
                  {billingInvalid && (
                    <p role="alert" className={styles.formError}>
                      {PROXY_UI_TEXT.form.billingMultiplierInvalid}
                    </p>
                  )}
                </div>
                <div className={styles.field}>
                  {labelWithHelp(PROXY_UI_TEXT.form.customUserAgent, PROXY_UI_TEXT.form.customUserAgentHelp, 'claude-custom-ua')}
                  <div className={styles.uaRow}>
                    <ImeSafeInput id="claude-custom-ua" value={customUserAgent} onValueChange={onCustomUserAgentChange} placeholder="Mozilla/5.0 …" ariaInvalid={uaInvalid} className={styles.inlineGrow} />
                    <UaPresetMenu onSelect={onCustomUserAgentChange} />
                  </div>
                  {uaInvalid && (
                    <p role="alert" className={styles.formError}>
                      {PROXY_UI_TEXT.form.customUserAgentInvalid}
                    </p>
                  )}
                </div>
                <div className={styles.advancedSection}>
                  <RequestOverridesField headersJson={localProxyHeadersOverride} bodyJson={localProxyBodyOverride} onHeadersJsonChange={onLocalProxyHeadersOverrideChange} onBodyJsonChange={onLocalProxyBodyOverrideChange} help="作用于格式转换后发给上游的请求。" />
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
