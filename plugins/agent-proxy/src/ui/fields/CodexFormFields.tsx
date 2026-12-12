/**
 * Codex 表单字段（源：/home/isatis/gh/cc-switch/src/components/providers/forms/
 * CodexFormFields.tsx 裁剪移植；拖拽沿用插件既有 @dnd-kit 依赖，选择弹窗用
 * 原生 details + checkbox 清单）：
 * - API Key（标签行右「获取 API Key ↗」外链、合作伙伴推广语换 hint）；
 * - 模型列表目录编辑器：四列行（菜单显示名 / 实际请求模型 / 上下文窗口 / 思考等级）+
 *   上下拖拽排序（首行 = 默认模型联动）+ 从拉取列表勾选增删 + GPT 272K 窗口警示 +
 *   行内 Fast / Lite 速度档（仅原生 Responses）；
 * - 默认模型（有列表时隐藏、首行即默认）、子代理模型 / 推理强度、子代理并发上限、
 *   自动审批模型（只能选目录行）；
 * - 「高级选项」折叠卡（任一有值自动展开、只展不收）：上游格式（直连后果两档警示）/
 *   Anthropic 认证字段 / 模拟 Claude Code / 最大输出 tokens / 完整 URL / Chat 思考
 *   能力组（含提示词缓存路由）/ 费用倍率 / 自定义 User-Agent（预设下拉）/ 请求覆盖；
 * - 托管 OAuth（ChatGPT / Copilot / xAI）段与 Stack 布局裁掉（aork 聚合未落地）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent, type Modifier } from '@dnd-kit/core';
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import type { ClaudeApiKeyField, CodexApiFormat, CodexCatalogModel, CodexChatReasoning, PromptCacheRoutingMode, ProviderCategory } from '../../shared/types.js';
import { GPT_CONTEXT_WINDOW_CAP, isGptModelId, positiveInteger } from '../../shared/modelMetadata.js';
import { ApiKeyInput } from './ApiKeyInput.js';
import { ModelDropdown, type FetchedModel } from './ModelInputWithFetch.js';
import { REASONING_LEVELS, ReasoningLevelsPicker } from './ReasoningLevelsPicker.js';
import { RequestOverridesField } from './RequestOverridesField.js';
import { UaPresetMenu } from './ClaudeFormFields.js';
import { Checkbox, HelpTip, ImeSafeInput, PROXY_UI_TEXT, TextField, ToggleField, joinClasses } from '../shared.js';
import styles from '../proxy.module.css';

const TEXT = PROXY_UI_TEXT.codexConfig;

export interface CodexFormFieldsProps {
  category?: ProviderCategory | undefined;
  // auth.OPENAI_API_KEY
  codexApiKey: string;
  onApiKeyChange: (value: string) => void;
  /** 编辑时已托管 Key 的占位（「已保存，留空则保持不变」）；未传用默认占位。 */
  apiKeyPlaceholder?: string | undefined;
  /** 「获取 API Key ↗」外链（cc useApiKeyLink 的解析结果；空 = 不显示）。 */
  apiKeyUrl?: string | undefined;
  /** 合作伙伴推广语（isPartner 且有链接时换掉 Key 框说明；cc ApiKeySection 同语义）。 */
  partnerPromotion?: string | undefined;
  // API 格式（上游格式）
  apiFormat: CodexApiFormat;
  onApiFormatChange: (format: CodexApiFormat) => void;
  /** 应用实际在直连时传：选了要靠路由转换的格式就在格式下面提示后果（cc DirectModeFormatNotice）。 */
  directModeFormatNotice?: 'inUse' | 'switch' | undefined;
  // Base URL + 测速
  codexBaseUrl: string;
  onBaseUrlChange: (url: string) => void;
  /** 官方与云厂商都不显示端点字段 / 测速入口 / 完整 URL 开关（cc ProviderForm 2408-2409）。 */
  shouldShowSpeedTest: boolean;
  onOpenSpeedTest: () => void;
  isFullUrl: boolean;
  onFullUrlChange: (checked: boolean) => void;
  // 默认模型（config.toml 顶层 model）
  codexModel: string;
  onModelChange: (value: string) => void;
  /** 从下拉选中模型时回调（模型参数自动补全的挂点）。 */
  onModelSelect?: ((modelId: string) => void) | undefined;
  // 模型列表目录（settingsConfig.modelCatalog.models；首行 = 默认模型）
  catalogModels: CodexCatalogModel[];
  onCatalogModelsChange?: ((models: CodexCatalogModel[]) => void) | undefined;
  // 自动审批模型（modelCatalog.autoReviewModel；空串 = 用 Codex 默认）
  autoReviewModel: string;
  onAutoReviewModelChange?: ((model: string) => void) | undefined;
  // 子代理（config.toml [agents]）
  subagentModel: string;
  onSubagentModelChange: (model: string) => void;
  subagentReasoningEffort: string;
  onSubagentReasoningEffortChange: (effort: string) => void;
  agentMaxThreads: string;
  multiAgentV2Total?: number | undefined;
  onAgentMaxThreadsChange: (value: string) => void;
  // Anthropic 上游专有项（apiFormat === 'anthropic' 时显示）
  anthropicAuthField: ClaudeApiKeyField;
  onAnthropicAuthFieldChange: (field: ClaudeApiKeyField) => void;
  impersonateClaudeCode: boolean;
  onImpersonateClaudeCodeChange: (checked: boolean) => void;
  /** 最大输出 tokens 的编辑态文本（只收数字；>0 才入库 meta.maxOutputTokens）。 */
  maxOutputTokens: string;
  onMaxOutputTokensChange: (value: string) => void;
  // Chat 格式思考能力组（模式 / 等级联动）与提示词缓存路由
  codexChatReasoning: CodexChatReasoning;
  onCodexChatReasoningChange: (value: CodexChatReasoning) => void;
  promptCacheRouting: PromptCacheRoutingMode;
  onPromptCacheRoutingChange: (value: PromptCacheRoutingMode) => void;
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

/** 上游格式选项文案（cc zh.json codexConfig.upstreamFormat*）。 */
const API_FORMAT_OPTIONS: { value: CodexApiFormat; label: string }[] = [
  { value: 'openai_chat', label: TEXT.upstreamFormatChat },
  { value: 'openai_responses', label: TEXT.upstreamFormatResponses },
  { value: 'anthropic', label: TEXT.upstreamFormatAnthropic },
];

/** 目录行的 Fast / Lite 速度档（cc CATALOG_TIERS：不选就不写键，两个都默认关）。 */
const CATALOG_TIERS = ['fast', 'lite'] as const;
type CatalogTier = (typeof CATALOG_TIERS)[number];
const TIER_DEFAULT = '__default__';
// Codex 不写覆盖时用的审批模型（codex-rs DEFAULT_APPROVAL_REVIEW_PREFERRED_MODEL）。
const CODEX_AUTO_REVIEW_MODEL = 'codex-auto-review';

type CodexCatalogRow = CodexCatalogModel & { rowId: string };

function createCatalogRow(seed?: Partial<CodexCatalogModel>): CodexCatalogRow {
  return {
    rowId: crypto.randomUUID(),
    model: seed?.model ?? '',
    ...(seed?.displayName !== undefined ? { displayName: seed.displayName } : {}),
    ...(seed?.contextWindow !== undefined ? { contextWindow: seed.contextWindow } : {}),
    ...(typeof seed?.fast === 'boolean' ? { fast: seed.fast } : {}),
    ...(typeof seed?.lite === 'boolean' ? { lite: seed.lite } : {}),
    // 原生 Responses profile 的隐藏覆盖原样带上（行 UI 不编辑，load→save 不能丢）
    ...(seed?.supportsParallelToolCalls !== undefined ? { supportsParallelToolCalls: seed.supportsParallelToolCalls } : {}),
    ...(seed?.inputModalities ? { inputModalities: seed.inputModalities } : {}),
    ...(seed?.baseInstructions ? { baseInstructions: seed.baseInstructions } : {}),
    ...(seed?.reasoningLevels && seed.reasoningLevels.length > 0 ? { reasoningLevels: seed.reasoningLevels } : {}),
    ...(seed?.defaultReasoningLevel ? { defaultReasoningLevel: seed.defaultReasoningLevel } : {}),
  };
}

/** 有模型列表时第一行就是默认模型（`model`）。旧数据里默认模型可以是列表的任意一行，
 * 这样的行挪到最前面显示；不在列表里时不动（cc withDefaultModelFirst 同款）。 */
function withDefaultModelFirst<T extends CodexCatalogModel>(models: T[], defaultModel: string): T[] {
  const target = defaultModel.trim();
  const index = target ? models.findIndex(model => model.model.trim() === target) : -1;
  if (index <= 0) return models;
  return [models[index]!, ...models.filter((_, i) => i !== index)];
}

/** 拖动行首手柄换行序。`currentDefault` 是第一行代表的默认模型（`model`），为 null 时第一行
 * 不代表它（没填、或不在列表里）；否则换到最前面的那一行成为新的默认模型，和删行一样取
 * 第一个填了名字的行（cc reorderCatalogRows 同款）。 */
function reorderCatalogRows<T extends { rowId: string; model: string }>(rows: T[], activeId: string, overId: string, currentDefault: string | null): { rows: T[]; defaultModel?: string } | null {
  const from = rows.findIndex(row => row.rowId === activeId);
  const to = rows.findIndex(row => row.rowId === overId);
  if (from === -1 || to === -1 || from === to) return null;
  const next = arrayMove(rows, from, to);
  if (currentDefault === null) return { rows: next };
  const first = next.map(row => row.model.trim()).find(Boolean);
  return first && first !== currentDefault ? { rows: next, defaultModel: first } : { rows: next };
}

// 模型列表只能上下拖（cc verticalOnly 同款；ProviderList 同一写法）。
const verticalOnly: Modifier[] = [({ transform }) => ({ ...transform, x: 0 })];

/** 目录行拖拽包装（cc SortableCatalogRow 同构；CSS.Translate 不在插件依赖里，等价手写）。 */
function SortableCatalogRow({ id, canDrag, children }: { id: string; canDrag: boolean; children: ReactNode }): ReactNode {
  const { setNodeRef, setActivatorNodeRef, attributes, listeners, transform, transition, isDragging } = useSortable({ id, disabled: !canDrag });
  const translate = transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined;
  return (
    <div
      ref={setNodeRef}
      style={{ transform: translate, transition, position: 'relative', zIndex: isDragging ? 10 : undefined }}
      className={joinClasses(styles.catalogRowWrapper, isDragging && styles.catalogRowDragging)}
    >
      {/* 只有一行时没东西可换，手柄隐藏但留着位置，各列照旧和表头对齐 */}
      <button
        ref={setActivatorNodeRef}
        type="button"
        disabled={!canDrag}
        className={styles.catalogDragHandle}
        aria-label={TEXT.dragHandle}
        {...attributes}
        {...listeners}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <circle cx="9" cy="6" r="1" />
          <circle cx="15" cy="6" r="1" />
          <circle cx="9" cy="12" r="1" />
          <circle cx="15" cy="12" r="1" />
          <circle cx="9" cy="18" r="1" />
          <circle cx="15" cy="18" r="1" />
        </svg>
      </button>
      <div className={styles.catalogRowMain}>{children}</div>
    </div>
  );
}

/** 比较行（带 rowId）与传入模型（不带）的数据字段（含隐藏能力字段），两个同步 effect
 * 共用同一相等定义（cc catalogRowsMatchModels 同款）。 */
function catalogRowsMatchModels(rows: CodexCatalogModel[], models: CodexCatalogModel[]): boolean {
  if (rows.length !== models.length) return false;
  return rows.every((row, i) => {
    const incoming = models[i];
    return (
      row.model === (incoming?.model ?? '') &&
      (row.displayName ?? '') === (incoming?.displayName ?? '') &&
      String(row.contextWindow ?? '') === String(incoming?.contextWindow ?? '') &&
      (row.fast ?? null) === (incoming?.fast ?? null) &&
      (row.lite ?? null) === (incoming?.lite ?? null) &&
      (row.supportsParallelToolCalls ?? null) === (incoming?.supportsParallelToolCalls ?? null) &&
      (row.baseInstructions ?? '') === (incoming?.baseInstructions ?? '') &&
      JSON.stringify(row.inputModalities ?? []) === JSON.stringify(incoming?.inputModalities ?? []) &&
      JSON.stringify(row.reasoningLevels ?? []) === JSON.stringify(incoming?.reasoningLevels ?? []) &&
      (row.defaultReasoningLevel ?? '') === (incoming?.defaultReasoningLevel ?? '')
    );
  });
}

/** GPT 模型的窗口填得比订阅窗口大时，在行下提醒一句（cc GptContextWindowHint：
 * 手填的值照用不拦，只是中转站的 GPT 多半来自订阅，写大了要等上游拒收才失败）。 */
function GptContextWindowHint({ modelId, contextWindow }: { modelId: string | undefined; contextWindow: unknown }): ReactNode {
  const window = positiveInteger(contextWindow);
  if (!modelId || !isGptModelId(modelId) || window === undefined || window <= GPT_CONTEXT_WINDOW_CAP) return null;
  return (
    <p role="note" className={joinClasses(styles.catalogTiers, styles.warningNote)}>
      {TEXT.gptContextWindowHint}
    </p>
  );
}

/** 从拉取列表勾选增删（cc FetchedModelPicker 裁剪）：勾选状态就是「在不在列表里」，
 * 已配置的模型都勾着，取消勾选即移除；点「应用」才把增删交给调用方。无数据时按钮
 * 就是「获取模型列表」，成功后自动展开；在弹层中刷新时保留当前勾选。 */
function FetchedModelPicker({ models, configuredModelIds, onApply, onFetch, isFetching }: { models: FetchedModel[]; configuredModelIds: string[]; onApply: (selection: { add: string[]; remove: string[] }) => void; onFetch: () => void; isFetching: boolean }): ReactNode {
  const [open, setOpen] = useState(false);
  const [awaitingModels, setAwaitingModels] = useState<FetchedModel[] | null>(null);
  const rootRef = useRef<HTMLDetailsElement>(null);
  // 打开时按当时的列表重新起草勾选（弹窗内容只在打开时挂载，同 cc）
  const [draft, setDraft] = useState<string[]>([]);
  useEffect(() => {
    if (awaitingModels === null || isFetching) return;
    setAwaitingModels(null);
    // 预检失败、请求失败和返回空列表都不展开。
    if (models !== awaitingModels && models.length > 0) setOpen(true);
  }, [awaitingModels, isFetching, models]);

  useEffect(() => {
    if (!open) return;
    setDraft([...configuredModelIds]);
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && event.target instanceof Node && !rootRef.current.contains(event.target)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // ESC 被本下拉消费：拦下冒泡，别让底下挂着 ESC 监听的面板（表单、测速面板）跟着关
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 打开那一刻起草勾选
  }, [open]);

  // 已配置但供应商没返回的模型单独列在最前面（cc FetchedModelPickerBody 同序）
  const providerIds = models.map(model => model.id);
  const extraIds = configuredModelIds.filter(id => !providerIds.includes(id));
  const list = [...extraIds, ...providerIds];

  const toggle = (id: string): void => {
    setDraft(previous => (previous.includes(id) ? previous.filter(item => item !== id) : [...previous, id]));
  };
  const apply = (): void => {
    const add = providerIds.filter(id => draft.includes(id) && !configuredModelIds.includes(id));
    const remove = configuredModelIds.filter(id => !draft.includes(id));
    if (add.length > 0 || remove.length > 0) onApply({ add, remove });
    setOpen(false);
  };

  const hasModels = models.length > 0;
  return (
    <details ref={rootRef} className={styles.menu} open={open}>
      <summary
        role="button"
        aria-expanded={open}
        aria-disabled={isFetching}
        className={joinClasses(styles.buttonNeutral, styles.buttonCompact, styles.catalogPickerTrigger)}
        onClick={event => {
          event.preventDefault();
          if (isFetching) return;
          if (open || hasModels) {
            setOpen(previous => !previous);
          } else {
            setAwaitingModels(models);
            onFetch();
          }
        }}
      >
        {isFetching ? (
          <svg className={styles.spin} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M12 3a9 9 0 1 0 9 9" strokeLinecap="round" />
          </svg>
        ) : (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {hasModels ? (
              <path d="m3 7 2 2 4-5m0 8-2 2-4-5M21 7l-2 2-4-5m4 11-2-2" />
            ) : (
              <path d="M12 3v12m0 0 4-4m-4 4-4-4M4 21h16" />
            )}
          </svg>
        )}
        {isFetching ? PROXY_UI_TEXT.form.fetchModels : hasModels ? TEXT.modelPickerTitle : PROXY_UI_TEXT.form.fetchModels}
      </summary>
      {open && (
        <div role="group" aria-label={TEXT.modelPickerTitle} className={joinClasses(styles.menuContent, styles.fetchedPickerPanel)} onClick={event => event.stopPropagation()}>
          <p className={styles.fieldHint}>{TEXT.modelPickerLead}</p>
          <div className={styles.fetchedPickerList}>
            {list.map(id => (
              <label key={id} className={styles.levelsOption}>
                <Checkbox checked={draft.includes(id)} onCheckedChange={() => toggle(id)} ariaLabel={id} />
                <span className={styles.fetchedPickerId}>{id}</span>
              </label>
            ))}
          </div>
          <div className={styles.fetchedPickerActions}>
            <button type="button" className={joinClasses(styles.buttonNeutral, styles.buttonCompact)} disabled={isFetching} onClick={onFetch}>
              {isFetching ? '正在刷新模型列表…' : '刷新模型列表'}
            </button>
            <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonCompact)} onClick={apply}>
              {TEXT.modelPickerApply}
            </button>
          </div>
        </div>
      )}
    </details>
  );
}

export function CodexFormFields(props: CodexFormFieldsProps): ReactNode {
  const {
    category,
    codexApiKey,
    onApiKeyChange,
    apiKeyPlaceholder,
    apiKeyUrl,
    partnerPromotion,
    apiFormat,
    onApiFormatChange,
    directModeFormatNotice,
    codexBaseUrl,
    onBaseUrlChange,
    shouldShowSpeedTest,
    onOpenSpeedTest,
    isFullUrl,
    onFullUrlChange,
    codexModel,
    onModelChange,
    onModelSelect,
    catalogModels,
    onCatalogModelsChange,
    autoReviewModel,
    onAutoReviewModelChange,
    subagentModel,
    onSubagentModelChange,
    subagentReasoningEffort,
    onSubagentReasoningEffortChange,
    agentMaxThreads,
    multiAgentV2Total,
    onAgentMaxThreadsChange,
    anthropicAuthField,
    onAnthropicAuthFieldChange,
    impersonateClaudeCode,
    onImpersonateClaudeCodeChange,
    maxOutputTokens,
    onMaxOutputTokensChange,
    codexChatReasoning,
    onCodexChatReasoningChange,
    promptCacheRouting,
    onPromptCacheRoutingChange,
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
  const isChatFormat = apiFormat === 'openai_chat';
  const isAnthropicFormat = apiFormat === 'anthropic';
  const uaInvalid = customUserAgent.trim() !== '' && /[\r\n\u0000-\u001f\u007f]/.test(customUserAgent);
  const billingInvalid = billingMultiplier.trim() !== '' && !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(billingMultiplier.trim());

  const canEditCatalog = Boolean(onCatalogModelsChange);
  // 有模型列表的卡：列表第一行就是默认模型，没有单独的默认模型框；列表为空时才显示。
  const firstRowIsDefault = canEditCatalog && !isOfficial;
  const canEditReasoning = Boolean(onCodexChatReasoningChange);
  const supportsThinking = codexChatReasoning.supportsThinking === true || codexChatReasoning.supportsEffort === true;
  const supportsEffort = codexChatReasoning.supportsEffort === true;

  // 高级区在有任何可见配置时自动展开（仅折叠→展开，不会自动折叠；cc 553-582 同款）：
  // 自定义 UA / 倍率 / 请求覆盖 / 非默认上游格式 / 已配置思考能力 / 缓存路由 / 输出上限 / 完整 URL。
  const hasRequestOverrides = Boolean(localProxyHeadersOverride.trim() || localProxyBodyOverride.trim());
  const hasAnyAdvancedValue = Boolean(customUserAgent) || Boolean(billingMultiplier) || hasRequestOverrides || isAnthropicFormat || supportsThinking || promptCacheRouting !== 'auto' || Boolean(maxOutputTokens) || isFullUrl;
  const [advancedExpanded, setAdvancedExpanded] = useState(hasAnyAdvancedValue);
  useEffect(() => {
    if (hasAnyAdvancedValue) setAdvancedExpanded(true);
  }, [hasAnyAdvancedValue]);

  // ── 目录行状态（cc 593-644：父→子按数据重建、子→父剥 rowId 回传、model 晚到挪行）──
  // 显示用的顺序。挪动默认那一行不算修改：没动过列表时保存仍是原来的顺序。
  const orderCatalogModels = useCallback((models: CodexCatalogModel[]) => (firstRowIsDefault ? withDefaultModelFirst(models, codexModel) : models), [firstRowIsDefault, codexModel]);

  const [catalogRows, setCatalogRows] = useState<CodexCatalogRow[]>(() => orderCatalogModels(catalogModels).map(createCatalogRow));
  // 记录上次发送给父组件的数据，避免重复触发
  const lastSentModelsRef = useRef<CodexCatalogModel[]>(orderCatalogModels(catalogModels));
  const catalogRowsRef = useRef(catalogRows);
  catalogRowsRef.current = catalogRows;

  // 父 → 子：仅当 prop 数据真的变化（预设切换 / 编辑加载 / 补全写回）时才重建 rowId；
  // 同 shape 时保留现有 rowId，避免编辑过程中焦点丢失。
  useEffect(() => {
    const models = orderCatalogModels(catalogModels);
    setCatalogRows(current => {
      if (catalogRowsMatchModels(current, models)) return current;
      return models.map(createCatalogRow);
    });
    lastSentModelsRef.current = models;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只随父数据变化重建
  }, [catalogModels]);

  // 子 → 父：rowId 是视图层概念，不应进入持久化数据；剥离后再回传。
  useEffect(() => {
    if (!onCatalogModelsChange) return;
    const next: CodexCatalogModel[] = catalogRows.map(({ rowId: _rowId, ...rest }) => rest);
    if (catalogRowsMatchModels(catalogRows, lastSentModelsRef.current)) return;
    lastSentModelsRef.current = next;
    onCatalogModelsChange(next);
  }, [catalogRows, onCatalogModelsChange]);

  // `model` 比列表晚到（编辑加载时父组件先给列表、再从 TOML 读出 `model`）：在当前行上把它
  // 挪到第一行，行 id 不变，也不回传父组件。
  useEffect(() => {
    if (!firstRowIsDefault) return;
    const ordered = withDefaultModelFirst(catalogRows, codexModel);
    if (ordered === catalogRows) return;
    lastSentModelsRef.current = ordered.map(({ rowId: _rowId, ...rest }) => rest);
    setCatalogRows(ordered);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只随 model / 开关变化挪行
  }, [codexModel, firstRowIsDefault]);

  // 第一行就是 `model`（加载时已挪到最前面）：它不在列表里时没有这样的行；没填时保存会用第一行。
  const trimmedDefaultModel = codexModel.trim();
  const defaultRowIndex = trimmedDefaultModel ? catalogRows.findIndex(row => row.model.trim() === trimmedDefaultModel) : 0;
  const linkedDefaultIndex = firstRowIsDefault && trimmedDefaultModel ? defaultRowIndex : -1;

  // 列表从空变成有行时，当前默认模型排第一行（已在新增的行里就挪到最前，否则补一行），
  // 默认模型框随之隐藏，默认值不会悄悄换掉（cc seedWithDefaultModel 同款）。
  const seedWithDefaultModel = useCallback(
    (additions: CodexCatalogRow[]): CodexCatalogRow[] => {
      if (!firstRowIsDefault || !trimmedDefaultModel) return additions;
      const ordered = withDefaultModelFirst(additions, trimmedDefaultModel);
      if (ordered[0]?.model.trim() === trimmedDefaultModel) return ordered;
      return [createCatalogRow({ model: trimmedDefaultModel, displayName: trimmedDefaultModel }), ...additions];
    },
    [firstRowIsDefault, trimmedDefaultModel],
  );

  const commitCatalogRows = useCallback(
    (rows: CodexCatalogRow[]): void => {
      setCatalogRows(rows);
      catalogRowsRef.current = rows;
    },
    [],
  );

  const handleAddCatalogRow = useCallback(() => {
    if (!onCatalogModelsChange) return;
    const rows = catalogRowsRef.current;
    const added = rows.length === 0 ? seedWithDefaultModel([createCatalogRow()]) : [createCatalogRow()];
    commitCatalogRows([...rows, ...added]);
  }, [commitCatalogRows, onCatalogModelsChange, seedWithDefaultModel]);

  const handleUpdateCatalogRow = useCallback(
    (index: number, patch: { [K in keyof CodexCatalogModel]?: CodexCatalogModel[K] | undefined }) => {
      if (patch.model !== undefined && index === linkedDefaultIndex) {
        onModelChange(patch.model);
      }
      // 展开会把可选键加宽成 | undefined：显式 undefined = 删键语义，落库前由
      // normalizeCodexCatalogModelsForSave 丢弃（视图行立即收敛回 CodexCatalogRow）。
      commitCatalogRows(catalogRowsRef.current.map((row, i) => (i === index ? ({ ...row, ...patch } as CodexCatalogRow) : row)));
    },
    [commitCatalogRows, linkedDefaultIndex, onModelChange],
  );

  const handleSelectFetchedCatalogModel = useCallback(
    (rowId: string, modelId: string) => {
      const rows = catalogRowsRef.current;
      if (rows.findIndex(row => row.rowId === rowId) === linkedDefaultIndex) {
        onModelChange(modelId);
      }
      commitCatalogRows(
        rows.map(row =>
          row.rowId === rowId
            ? {
                ...row,
                model: modelId,
                ...(row.displayName?.trim() ? {} : { displayName: modelId }),
              }
            : row,
        ),
      );
      // 行内从拉取列表选中：参数补全挂点（cc fillCatalogRowMetadata 同位）
      onModelSelect?.(modelId);
    },
    [commitCatalogRows, linkedDefaultIndex, onModelChange, onModelSelect],
  );

  const handleRemoveCatalogRow = useCallback(
    (index: number) => {
      const rows = catalogRowsRef.current;
      if (index === linkedDefaultIndex) {
        const next = rows
          .filter((_, i) => i !== index)
          .map(row => row.model.trim())
          .find(Boolean);
        // 删光了就留着 `model`：列表为空时发布的正是它。
        if (next) onModelChange(next);
      }
      commitCatalogRows(rows.filter((_, i) => i !== index));
    },
    [commitCatalogRows, linkedDefaultIndex, onModelChange],
  );

  const catalogDragSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  // 拖动换行序：第一行就是默认模型，换到最前面的那一行当场成为新的 `model`。
  const handleCatalogDragEnd = useCallback(
    ({ active, over }: DragEndEvent) => {
      if (!over) return;
      const result = reorderCatalogRows(catalogRowsRef.current, String(active.id), String(over.id), linkedDefaultIndex >= 0 ? trimmedDefaultModel : null);
      if (!result) return;
      if (result.defaultModel) onModelChange(result.defaultModel);
      commitCatalogRows(result.rows);
    },
    [commitCatalogRows, linkedDefaultIndex, onModelChange, trimmedDefaultModel],
  );

  // 按勾选增删列表行：留下的行原样不动，新勾的追加到末尾（cc handleApplyFetchedCatalogRows）。
  const handleApplyFetchedCatalogRows = useCallback(
    ({ add, remove }: { add: string[]; remove: string[] }) => {
      const current = catalogRowsRef.current;
      const removed = new Set(remove);
      const kept = current.filter(row => !removed.has(row.model.trim()));
      const configured = new Set(kept.map(row => row.model.trim()));
      const picked = add.filter(id => !configured.has(id)).map(id => createCatalogRow({ model: id, displayName: id }));
      const additions = current.length === 0 ? seedWithDefaultModel(picked) : picked;
      const next = [...kept, ...additions];
      // 默认模型那一行被取消：和删行一样改用新的第一行；删光了就留着 `model`。
      if (linkedDefaultIndex >= 0 && removed.has(trimmedDefaultModel)) {
        const first = next.map(row => row.model.trim()).find(Boolean);
        if (first) onModelChange(first);
      }
      commitCatalogRows(next);
      // 新增行的参数补全（等子→父 effect 把行写回父 state 后再触发）
      for (const row of additions) {
        if (row.model) window.setTimeout(() => onModelSelect?.(row.model), 0);
      }
    },
    [commitCatalogRows, linkedDefaultIndex, onModelChange, onModelSelect, seedWithDefaultModel, trimmedDefaultModel],
  );

  // 默认模型下拉建议 = 模型列表的「实际请求模型」列 ∪ 拉取到的 /models 列表（cc 1094-1123）。
  const defaultModelSuggestions = useMemo<FetchedModel[]>(() => {
    const seen = new Set<string>();
    const suggestions: FetchedModel[] = [];
    for (const row of catalogRows) {
      const id = row.model.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      suggestions.push({ id, ownedBy: TEXT.modelListTitle });
    }
    for (const model of fetchedModels) {
      if (seen.has(model.id)) continue;
      seen.add(model.id);
      suggestions.push(model);
    }
    return suggestions;
  }, [catalogRows, fetchedModels]);

  // 填了列表时才提示「默认模型不在列表里」（无列表的供应商本来就直接请求任意模型名）。
  const isDefaultModelOutsideCatalog = catalogRows.length > 0 && Boolean(trimmedDefaultModel) && !catalogRows.some(row => row.model.trim() === trimmedDefaultModel);

  const handleAddDefaultModelToCatalog = useCallback(() => {
    if (!onCatalogModelsChange || !trimmedDefaultModel) return;
    const row = createCatalogRow({ model: trimmedDefaultModel, displayName: trimmedDefaultModel });
    const rows = catalogRowsRef.current;
    // 默认模型排第一位。
    commitCatalogRows(firstRowIsDefault ? [row, ...rows] : [...rows, row]);
    window.setTimeout(() => onModelSelect?.(trimmedDefaultModel), 0);
  }, [commitCatalogRows, firstRowIsDefault, onCatalogModelsChange, onModelSelect, trimmedDefaultModel]);

  // 自动审批模型只能选列表里的：审批请求和主对话发给同一家，后端也只写目录里有的模型。
  const autoReviewChoices = useMemo(() => {
    const seen = new Set<string>();
    const choices: { model: string; label: string }[] = [];
    for (const row of catalogRows) {
      const model = row.model.trim();
      if (!model || seen.has(model)) continue;
      seen.add(model);
      choices.push({ model, label: row.displayName?.trim() || model });
    }
    return choices;
  }, [catalogRows]);
  const trimmedAutoReviewModel = autoReviewModel.trim();
  const autoReviewSelectValue = autoReviewChoices.some(choice => choice.model === trimmedAutoReviewModel) ? trimmedAutoReviewModel : '';
  // 不写覆盖时 Codex 先找目录里的 codex-auto-review：没有列表（用 Codex 自带的列表）或列表里
  // 就有它时用它，否则由主模型自己审批。
  const autoReviewDefaultIsCodex = autoReviewChoices.length === 0 || autoReviewChoices.some(choice => choice.model === CODEX_AUTO_REVIEW_MODEL);

  // 子代理模型不在模型映射里：Codex 拿不到它的窗口和推理档位；经路由转成 Chat / Anthropic
  // 协议时还会被换成默认模型。没有列表、走原生 Responses 的供应商直接请求任意模型名，不提示。
  const trimmedSubagentModel = subagentModel.trim();
  const isSubagentModelOutsideCatalog = Boolean(trimmedSubagentModel) && (catalogRows.length > 0 || isChatFormat || isAnthropicFormat) && !catalogRows.some(row => row.model.trim() === trimmedSubagentModel);

  const handleAddSubagentModelToCatalog = useCallback(() => {
    if (!onCatalogModelsChange || !trimmedSubagentModel) return;
    const rows = catalogRowsRef.current;
    const added: CodexCatalogRow[] = [];
    // 列表原本为空时默认模型也一起加进去，不然加完它就成了列表外的模型。
    if (rows.length === 0 && trimmedDefaultModel && trimmedDefaultModel !== trimmedSubagentModel) {
      added.push(createCatalogRow({ model: trimmedDefaultModel, displayName: trimmedDefaultModel }));
    }
    added.push(createCatalogRow({ model: trimmedSubagentModel, displayName: trimmedSubagentModel }));
    commitCatalogRows([...rows, ...added]);
    window.setTimeout(() => onModelSelect?.(trimmedSubagentModel), 0);
  }, [commitCatalogRows, onCatalogModelsChange, onModelSelect, trimmedDefaultModel, trimmedSubagentModel]);

  // 思考能力联动（cc handleReasoningThinkingChange / handleReasoningEffortChange）：
  // 开等级强制开模式、关模式清等级、effortParam 归一 reasoning.effort / reasoning_effort。
  const handleReasoningThinkingChange = useCallback(
    (checked: boolean) => {
      onCodexChatReasoningChange({
        ...codexChatReasoning,
        supportsThinking: checked,
        supportsEffort: checked ? codexChatReasoning.supportsEffort === true : false,
      });
    },
    [codexChatReasoning, onCodexChatReasoningChange],
  );
  const handleReasoningEffortChange = useCallback(
    (checked: boolean) => {
      onCodexChatReasoningChange({
        ...codexChatReasoning,
        supportsThinking: checked ? true : codexChatReasoning.supportsThinking === true,
        supportsEffort: checked,
        effortParam: checked ? (codexChatReasoning.effortParam === 'reasoning.effort' ? 'reasoning.effort' : 'reasoning_effort') : 'none',
      });
    },
    [codexChatReasoning, onCodexChatReasoningChange],
  );

  /** 字段名后的「?」说明卡（cc labelWithHelp 同形态：规则收进 ?，后果留在页面）。 */
  const labelWithHelp = (label: string, help: ReactNode, htmlFor?: string): ReactNode => (
    <div className={styles.fieldLabelRow}>
      <label htmlFor={htmlFor} className={styles.fieldLabel}>
        {label}
      </label>
      <HelpTip title={label}>{help}</HelpTip>
    </div>
  );

  // 目录行每档的速度档下拉（cc renderCatalogTierSelect）：默认（关）不写键。
  const renderCatalogTierSelect = (row: CodexCatalogRow, index: number, tier: CatalogTier): ReactNode => {
    const label = tier === 'fast' ? PROXY_UI_TEXT.form.catalogFastLabel : PROXY_UI_TEXT.form.catalogLiteLabel;
    const hint = tier === 'fast' ? PROXY_UI_TEXT.form.catalogFastHint : PROXY_UI_TEXT.form.catalogLiteHint;
    const value = row[tier];
    return (
      <span key={tier} className={styles.catalogTierItem}>
        <span className={styles.catalogTierLabel}>
          {label}
          <HelpTip title={label}>{hint}</HelpTip>
        </span>
        <select
          value={value === undefined ? TIER_DEFAULT : String(value)}
          aria-label={label}
          className={joinClasses(styles.selectInput, styles.catalogTierSelect)}
          onChange={event => {
            const next = event.target.value;
            handleUpdateCatalogRow(index, { [tier]: next === TIER_DEFAULT ? undefined : next === 'true' } as { [K in keyof CodexCatalogModel]?: CodexCatalogModel[K] | undefined });
          }}
        >
          <option value={TIER_DEFAULT}>{PROXY_UI_TEXT.form.tierOff}</option>
          <option value="true">{PROXY_UI_TEXT.form.tierOn}</option>
          <option value="false">{PROXY_UI_TEXT.form.tierOffExplicit}</option>
        </select>
      </span>
    );
  };

  // 模型列表的行。
  const renderCatalogRows = (): ReactNode => (
    <div className={styles.catalogRows}>
      {/* 列头：宽屏显示 */}
      <div className={styles.catalogHeadRow} aria-hidden="true">
        <span>{TEXT.catalogColumnDisplay}</span>
        <span>{TEXT.catalogColumnModel}</span>
        <span>{TEXT.catalogColumnContext}</span>
        <span>{TEXT.catalogColumnReasoning}</span>
        <span />
      </div>
      <DndContext sensors={catalogDragSensors} modifiers={verticalOnly} collisionDetection={closestCenter} onDragEnd={handleCatalogDragEnd}>
        <SortableContext items={catalogRows.map(row => row.rowId)} strategy={verticalListSortingStrategy}>
          <div className={styles.catalogRows}>
            {catalogRows.map((row, index) => (
              <SortableCatalogRow key={row.rowId} id={row.rowId} canDrag={catalogRows.length > 1}>
                <div className={styles.catalogRowGrid}>
                  <input
                    value={row.displayName ?? ''}
                    onChange={event => handleUpdateCatalogRow(index, { displayName: event.target.value })}
                    placeholder={TEXT.catalogDisplayNamePlaceholder}
                    aria-label={TEXT.catalogColumnDisplay}
                    autoComplete="off"
                    className={styles.textInput}
                  />
                  <div className={styles.inlineGroup}>
                    <input
                      value={row.model}
                      onChange={event => handleUpdateCatalogRow(index, { model: event.target.value })}
                      placeholder={TEXT.catalogModelPlaceholder}
                      aria-label={TEXT.catalogColumnModel}
                      autoComplete="off"
                      className={joinClasses(styles.textInput, styles.inlineGrow)}
                    />
                    {fetchedModels.length > 0 && <ModelDropdown models={fetchedModels} onSelect={id => handleSelectFetchedCatalogModel(row.rowId, id)} />}
                  </div>
                  <input
                    type="number"
                    min={1}
                    inputMode="numeric"
                    value={row.contextWindow ?? ''}
                    onChange={event => handleUpdateCatalogRow(index, { contextWindow: event.target.value.replace(/[^\d]/g, '') })}
                    placeholder={TEXT.contextWindowPlaceholder}
                    aria-label={TEXT.catalogColumnContext}
                    className={styles.textInput}
                  />
                  <ReasoningLevelsPicker
                    ariaLabel={TEXT.catalogColumnReasoning}
                    levels={row.reasoningLevels}
                    defaultLevel={row.defaultReasoningLevel}
                    onLevelsChange={levels => handleUpdateCatalogRow(index, { reasoningLevels: levels })}
                    onDefaultLevelChange={level => handleUpdateCatalogRow(index, { defaultReasoningLevel: level })}
                  />
                  <button type="button" aria-label="删除" className={joinClasses(styles.linkButton, styles.catalogDeleteButton)} onClick={() => handleRemoveCatalogRow(index)}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14" />
                    </svg>
                  </button>
                  {/* Fast / Lite 速度档：只给原生 Responses（转换协议不认这些字段）。 */}
                  {apiFormat === 'openai_responses' && (
                    <div className={styles.catalogTiers}>
                      {CATALOG_TIERS.map(tier => renderCatalogTierSelect(row, index, tier))}
                    </div>
                  )}
                  <GptContextWindowHint modelId={row.model} contextWindow={row.contextWindow} />
                </div>
              </SortableCatalogRow>
            ))}
          </div>
        </SortableContext>
      </DndContext>
    </div>
  );

  // 默认模型 —— config.toml 顶层 model，Codex 启动时默认请求的模型。实时写回 TOML；
  // 有模型列表时第一行就是它，不显示这个框；列表为空时显示。
  const defaultModelField =
    !isOfficial &&
    (!firstRowIsDefault || catalogRows.length === 0) && (
      <div className={styles.field}>
        {labelWithHelp(TEXT.defaultModelLabel, TEXT.defaultModelHint, 'codex-default-model')}
        <div className={styles.inlineGroup}>
          <ImeSafeInput id="codex-default-model" value={codexModel} onValueChange={onModelChange} placeholder={TEXT.defaultModelPlaceholder} ariaLabel={TEXT.defaultModelLabel} className={joinClasses(styles.textInput, styles.inlineGrow)} />
          {defaultModelSuggestions.length > 0 && (
            <ModelDropdown
              models={defaultModelSuggestions}
              onSelect={id => {
                onModelChange(id);
                onModelSelect?.(id);
              }}
            />
          )}
        </div>
      </div>
    );

  // 上游格式 + Anthropic 专有项（经典布局都在高级选项里；cc 1258-1425,2395-2403）。
  const upstreamFormatSelect = (
    <div className={styles.field}>
      {labelWithHelp(TEXT.upstreamFormatLabel, TEXT.upstreamFormatHint, 'codex-upstream-format')}
      <select id="codex-upstream-format" value={apiFormat} className={styles.selectInput} onChange={event => onApiFormatChange(event.target.value as CodexApiFormat)}>
        {API_FORMAT_OPTIONS.map(option => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {/* 直连下 Chat / Anthropic 发不出请求，按实际模式提示后果（cc DirectModeFormatWarning：
          正在直连用的这张卡 = 保存即失败；别的卡 = 切路由才能用；路由模式不显示）。 */}
      {directModeFormatNotice && (isChatFormat || isAnthropicFormat) && (
        <p role="alert" className={styles.directModeWarning}>
          {directModeFormatNotice === 'inUse' ? PROXY_UI_TEXT.form.directModeFormatInUse : PROXY_UI_TEXT.form.directModeFormatSwitch}
        </p>
      )}
    </div>
  );

  const anthropicAuthFieldSelect = (
    <div className={styles.field}>
      {labelWithHelp(TEXT.anthropicAuthFieldLabel, TEXT.anthropicAuthFieldHint, 'codex-anthropic-auth-field')}
      <select id="codex-anthropic-auth-field" value={anthropicAuthField} className={styles.selectInput} onChange={event => onAnthropicAuthFieldChange(event.target.value as ClaudeApiKeyField)}>
        <option value="ANTHROPIC_AUTH_TOKEN">{TEXT.anthropicAuthFieldAuthToken}</option>
        <option value="ANTHROPIC_API_KEY">{TEXT.anthropicAuthFieldApiKey}</option>
      </select>
    </div>
  );

  const maxOutputTokensField = (
    <div className={styles.field}>
      {labelWithHelp(TEXT.maxOutputTokensLabel, TEXT.maxOutputTokensHint, 'codex-anthropic-max-output-tokens')}
      <ImeSafeInput
        id="codex-anthropic-max-output-tokens"
        value={maxOutputTokens}
        onValueChange={value => onMaxOutputTokensChange(value.replace(/[^\d]/g, ''))}
        placeholder={TEXT.maxOutputTokensPlaceholder}
        ariaLabel={TEXT.maxOutputTokensLabel}
        className={styles.textInput}
      />
      <p className={styles.fieldHint}>{TEXT.maxOutputTokensWarning}</p>
    </div>
  );

  const chatReasoningFields = (
    <>
      <div className={styles.field}>
        {labelWithHelp(TEXT.promptCacheRoutingLabel, TEXT.promptCacheRoutingHint, 'codex-prompt-cache-routing')}
        <select id="codex-prompt-cache-routing" value={promptCacheRouting} className={styles.selectInput} onChange={event => onPromptCacheRoutingChange(event.target.value as PromptCacheRoutingMode)}>
          <option value="auto">{TEXT.promptCacheRoutingAuto}</option>
          <option value="enabled">{TEXT.promptCacheRoutingEnabled}</option>
          <option value="disabled">{TEXT.promptCacheRoutingDisabled}</option>
        </select>
      </div>
      <p className={styles.fieldLabel}>{TEXT.reasoningGroupTitle}</p>
      <ToggleField id="codex-chat-reasoning-mode" label={TEXT.reasoningModeToggle} checked={supportsThinking} onChange={handleReasoningThinkingChange} hint={TEXT.reasoningModeHint} />
      <ToggleField id="codex-chat-reasoning-effort" label={TEXT.reasoningEffortToggle} checked={supportsEffort} onChange={handleReasoningEffortChange} hint={TEXT.reasoningEffortHint} />
    </>
  );

  // 子代理推理强度下拉：第一项是不写这个键；值不在已知档位里时原样列出，
  // 免得手写的值被下拉吞掉（cc renderEffortSelect 同款）。
  const renderSubagentEffortSelect = (): ReactNode => (
    <select
      value={subagentReasoningEffort}
      aria-label={TEXT.subagentReasoningEffortLabel}
      className={joinClasses(styles.selectInput, styles.subagentEffortSelect)}
      onChange={event => onSubagentReasoningEffortChange(event.target.value)}
    >
      <option value="">{TEXT.subagentReasoningEffortDefault}</option>
      {subagentReasoningEffort && !(REASONING_LEVELS as readonly string[]).includes(subagentReasoningEffort) && <option value={subagentReasoningEffort}>{subagentReasoningEffort}</option>}
      {REASONING_LEVELS.map(level => (
        <option key={level} value={level}>
          {level}
        </option>
      ))}
    </select>
  );

  return (
    <div className={styles.fieldsGroup}>
      {!isOfficial && (
        <>
          {/* API Key（标签行右「获取 API Key ↗」外链；合作伙伴推广语换 hint） */}
          <ApiKeyInput
            id="codex-api-key"
            label="API Key"
            value={codexApiKey}
            onChange={onApiKeyChange}
            required
            placeholder={apiKeyPlaceholder ?? 'sk-…'}
            labelAside={
              apiKeyUrl ? (
                <a href={apiKeyUrl} target="_blank" rel="noreferrer" className={styles.linkPrimary}>
                  获取 API Key ↗
                </a>
              ) : undefined
            }
            hint={partnerPromotion ?? '写入 auth.json 的 OPENAI_API_KEY。'}
          />
          {shouldShowSpeedTest && (
            <TextField
              id="codex-base-url"
              label="API 端点"
              value={codexBaseUrl}
              onChange={onBaseUrlChange}
              ariaRequired
              placeholder="https://your-api-endpoint.com/v1"
              hint="Responses 上游一般以 /v1 结尾；填完整接口地址时开启「完整 URL 模式」。"
              aside={
                <button type="button" className={joinClasses(styles.buttonNeutral, styles.buttonCompact)} onClick={onOpenSpeedTest}>
                  多端点测速
                </button>
              }
            />
          )}

          {/* 模型列表 —— 生成 Codex 的模型目录：/model 菜单列哪些模型，各自的窗口和
              思考等级。第一行是默认模型，子代理也从这里选（cc 2161-2201）。 */}
          {canEditCatalog && (
            <div className={styles.catalogSection}>
              <div className={styles.catalogHeaderRow}>
                <span className={styles.catalogTitleRow}>
                  <span className={styles.fieldLabel}>{TEXT.modelListTitle}</span>
                  <HelpTip title={TEXT.modelListTitle}>{TEXT.modelListDefaultHelp}</HelpTip>
                </span>
                <span className={styles.catalogActions}>
                  <FetchedModelPicker models={fetchedModels} configuredModelIds={catalogRows.map(row => row.model)} onApply={handleApplyFetchedCatalogRows} onFetch={onFetchModels} isFetching={isFetchingModels} />
                  <button type="button" className={joinClasses(styles.buttonNeutral, styles.buttonCompact)} onClick={handleAddCatalogRow}>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                      <path d="M12 5v14M5 12h14" />
                    </svg>
                    {TEXT.addCatalogModel}
                  </button>
                </span>
              </div>
              <p className={styles.fieldHint}>{TEXT.modelListHint}</p>
              {/* 默认模型（`model`）不在列表里：没有哪一行是默认，提示并给出加入列表。 */}
              {isDefaultModelOutsideCatalog && (
                <p className={styles.catalogNotice}>
                  {TEXT.defaultModelNotInList.replace('{{model}}', trimmedDefaultModel)}
                  <button type="button" className={styles.linkButton} onClick={handleAddDefaultModelToCatalog}>
                    {TEXT.addToModelList}
                  </button>
                </p>
              )}
              {catalogRows.length > 0 ? renderCatalogRows() : <p className={styles.fieldHint}>{TEXT.modelListEmpty}</p>}
            </div>
          )}

          {/* 默认模型：列表为空（或没有列表）时才显示 */}
          {defaultModelField}

          {/* 子代理 —— config.toml 的 [agents] default_subagent_model / default_subagent_reasoning_effort。
              留空删键，子代理跟随主模型（cc 2206-2271；聚合说明按 aork 语境裁掉）。 */}
          <div className={styles.field}>
            {labelWithHelp(TEXT.subagentModelLabel, TEXT.subagentModelHint, 'codex-subagent-model')}
            <div className={styles.inlineGroup}>
              <ImeSafeInput id="codex-subagent-model" value={subagentModel} onValueChange={onSubagentModelChange} placeholder={TEXT.subagentModelPlaceholder} ariaLabel={TEXT.subagentModelLabel} className={joinClasses(styles.textInput, styles.inlineGrow)} />
              {defaultModelSuggestions.length > 0 && <ModelDropdown models={defaultModelSuggestions} onSelect={onSubagentModelChange} />}
              {renderSubagentEffortSelect()}
            </div>
            {isSubagentModelOutsideCatalog && (
              <p className={styles.catalogNotice}>
                {TEXT.subagentModelNotInCatalog}
                {canEditCatalog && (
                  <button type="button" className={styles.linkButton} onClick={handleAddSubagentModelToCatalog}>
                    {TEXT.addToModelList}
                  </button>
                )}
              </p>
            )}
          </div>

          {/* 子代理并发上限 —— config.toml 的 [agents] max_threads，Codex 的全局设置，
              保存时写进 live。留空删键，回到 Codex 默认值（cc 2273-2306）。 */}
          <TextField id="codex-agent-max-threads" label={TEXT.agentMaxThreadsLabel} value={agentMaxThreads} onChange={onAgentMaxThreadsChange} placeholder={TEXT.agentMaxThreadsPlaceholder} hint={TEXT.agentMaxThreadsHint} />
          {multiAgentV2Total !== undefined && <p className={styles.fieldHint}>{TEXT.agentMaxThreadsV2Override.replace('{{total}}', String(multiAgentV2Total))}</p>}

          {/* 自动审批 —— 写进模型目录每一行的 auto_review_model_override，Codex 按主模型
              那一行选审批模型。只能选列表里的模型（cc 2308-2366）。 */}
          <div className={styles.field}>
            {labelWithHelp(TEXT.autoReviewModelLabel, TEXT.autoReviewModelHint, 'codex-auto-review-model')}
            <select
              id="codex-auto-review-model"
              value={autoReviewSelectValue}
              disabled={autoReviewChoices.length === 0}
              aria-label={TEXT.autoReviewModelLabel}
              className={styles.selectInput}
              onChange={event => onAutoReviewModelChange?.(event.target.value)}
            >
              <option value="">{autoReviewDefaultIsCodex ? TEXT.autoReviewModelCodexDefault : TEXT.autoReviewModelMainDefault}</option>
              {autoReviewChoices.map(choice => (
                <option key={choice.model} value={choice.model}>
                  {choice.label}
                </option>
              ))}
            </select>
            {autoReviewChoices.length === 0 && <p className={styles.fieldHint}>{TEXT.autoReviewModelNoList}</p>}
          </div>

          {/* 高级选项 —— 上游格式 / Anthropic 专有项 / Chat 思考能力 / 倍率 / UA / 请求覆盖；
              任一有值自动展开（cc classic 2368-2429）。 */}
          <div className={styles.advancedCard}>
            <button type="button" className={styles.advancedTriggerBtn} aria-expanded={advancedExpanded} onClick={() => setAdvancedExpanded(open => !open)}>
              <span aria-hidden="true" className={styles.advancedTriggerCaret}>{advancedExpanded ? '▾' : '▸'}</span>
              {PROXY_UI_TEXT.form.advancedOptions}
            </button>
            {advancedExpanded && (
              <div className={styles.advancedCardBody}>
                <div className={styles.advancedSection}>
                  {upstreamFormatSelect}
                  {isAnthropicFormat && anthropicAuthFieldSelect}
                  {isAnthropicFormat && (
                    <ToggleField
                      id="codex-impersonate-claude-code"
                      label={TEXT.impersonateClaudeCodeLabel}
                      checked={impersonateClaudeCode}
                      onChange={onImpersonateClaudeCodeChange}
                      hint={TEXT.impersonateClaudeCodeHint}
                    />
                  )}
                  {isAnthropicFormat && maxOutputTokensField}
                  {shouldShowSpeedTest && (
                    <ToggleField id="codex-full-url" label="完整 URL 模式（把端点当作完整接口地址，不拼接路径）" checked={isFullUrl} onChange={onFullUrlChange} hint="开启后本地代理直接使用该 URL 转发；需要路由转换才能使用。" />
                  )}
                </div>

                {isChatFormat && canEditReasoning && <div className={styles.advancedSection}>{chatReasoningFields}</div>}

                <div className={styles.advancedSection}>
                  {/* 这一组都只在路由模式下生效：在分组开头说一次，各自的作用收进「?」。 */}
                  <p className={styles.routeOnlyHint}>以下设置只在路由、聚合模式下生效。</p>
                  <div className={styles.field}>
                    {labelWithHelp(PROXY_UI_TEXT.form.billingMultiplier, PROXY_UI_TEXT.form.billingMultiplierHelp, 'codex-billing-multiplier')}
                    <ImeSafeInput id="codex-billing-multiplier" value={billingMultiplier} onValueChange={onBillingMultiplierChange} placeholder="1" ariaInvalid={billingInvalid} ariaLabel={PROXY_UI_TEXT.form.billingMultiplier} className={styles.textInput} />
                    {billingInvalid && (
                      <p role="alert" className={styles.formError}>
                        {PROXY_UI_TEXT.form.billingMultiplierInvalid}
                      </p>
                    )}
                  </div>
                  <div className={styles.field}>
                    {labelWithHelp(PROXY_UI_TEXT.form.customUserAgent, PROXY_UI_TEXT.form.customUserAgentHelp, 'codex-custom-ua')}
                    <div className={styles.inlineGroup}>
                      <ImeSafeInput id="codex-custom-ua" value={customUserAgent} onValueChange={onCustomUserAgentChange} placeholder="Mozilla/5.0 …" ariaInvalid={uaInvalid} ariaLabel={PROXY_UI_TEXT.form.customUserAgent} className={joinClasses(styles.textInput, styles.inlineGrow)} />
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
        </>
      )}
    </div>
  );
}
