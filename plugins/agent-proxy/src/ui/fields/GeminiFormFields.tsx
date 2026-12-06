/**
 * Gemini 表单字段（源：/home/isatis/gh/cc-switch/src/components/providers/forms/
 * GeminiFormFields.tsx + shared/ApiKeySection.tsx + shared/EndpointField.tsx +
 * BillingMultiplierField.tsx 移植）：字段为扁平 fragment 直接挂在表单列上（cc 无
 * 分组容器）。结构依次为——Google 官方 OAuth 提示卡（仅所选预设
 * partnerPromotionKey=google-official 时显示）、API Key（官方卡禁用、占位
 * 「官方登录无需填写 API Key」）、请求地址 + 「管理与测速」文字按钮、模型 +
 * 「获取模型列表」outline 小按钮、供应商费用倍率（非官方卡）。
 * GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL / GEMINI_MODEL 经表单与 .env 双向同步；
 * auth.selectedType / model.name 等其余字段在 GeminiConfigEditor 的 settings.json 里编辑。
 */
import { type ReactNode } from 'react';
import type { ProviderCategory } from '../../shared/types.js';
import { ApiKeyInput } from './ApiKeyInput.js';
import { ModelInputWithFetch, type FetchedModel } from './ModelInputWithFetch.js';
import { FieldLabel, HelpTip, ImeSafeInput, PROXY_UI_TEXT, Spinner, joinClasses } from '../shared.js';
import styles from '../proxy.module.css';

/** 倍率合法（cc BillingMultiplierField.isValidBillingMultiplier 同口径）：留空（=1 倍）或 0–1000。 */
export function isValidBillingMultiplier(raw: string): boolean {
  const value = raw.trim();
  return value === '' || (/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) && Number(value) >= 0 && Number(value) <= 1000);
}

export interface GeminiFormFieldsProps {
  providerId?: string | undefined;
  category?: ProviderCategory | undefined;
  shouldShowApiKey: boolean;
  apiKey: string;
  onApiKeyChange: (value: string) => void;
  /** 编辑时已托管 Key 的占位（「已保存，留空则保持不变」）；未传用默认占位。 */
  apiKeyPlaceholder?: string | undefined;
  /** 「获取 API Key ↗」链接（cc ApiKeySection showLink：非空才显示）。 */
  apiKeyUrl?: string | undefined;
  /** 合作伙伴推广语（cc ApiKeySection hint：链接显示时替换输入框说明行）。 */
  partnerPromotion?: string | undefined;
  /** 所选预设的 partnerPromotionKey：google-official → OAuth 提示卡（cc isGoogleOfficial）。 */
  partnerPromotionKey?: string | undefined;
  baseUrl: string;
  onBaseUrlChange: (value: string) => void;
  shouldShowSpeedTest: boolean;
  onOpenSpeedTest: () => void;
  model: string;
  onModelChange: (value: string) => void;
  fetchedModels: FetchedModel[];
  isFetchingModels: boolean;
  onFetchModels: () => void;
  /** 供应商费用倍率（cc ProviderForm 3282-3289：Gemini 非官方卡在模型下方单独渲染）。 */
  billingMultiplier: string;
  onBillingMultiplierChange: (value: string) => void;
}

export function GeminiFormFields(props: GeminiFormFieldsProps): ReactNode {
  const { category, shouldShowApiKey, apiKey, onApiKeyChange, apiKeyPlaceholder, apiKeyUrl, partnerPromotion, partnerPromotionKey, baseUrl, onBaseUrlChange, shouldShowSpeedTest, onOpenSpeedTest, model, onModelChange, fetchedModels, isFetchingModels, onFetchModels, billingMultiplier, onBillingMultiplierChange } = props;

  // 检测是否为 Google 官方（使用 OAuth）：cc GeminiFormFields:128-130 只认推广键，
  // 不看 category——编辑态反查不到官方预设，提示卡不显示
  const isGoogleOfficial = partnerPromotionKey?.toLowerCase() === 'google-official';
  const billingInvalid = !isValidBillingMultiplier(billingMultiplier);

  return (
    <>
      {/* Google 官方「OAuth 认证模式」提示卡（cc GeminiFormFields:135-154：圆角、
          1px 强描边、中性底、Info 20px、标题与正文 14px） */}
      {isGoogleOfficial && (
        <div className={styles.noticeInfo} role="note">
          <svg className={styles.noticeInfoIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="10" />
            <path d="M12 16v-4" />
            <path d="M12 8h.01" />
          </svg>
          <div className={styles.noticeInfoBody}>
            <p className={styles.noticeInfoTitle}>OAuth 认证模式</p>
            <p className={styles.noticeInfoText}>Google 官方使用 OAuth 个人认证，无需填写 API Key。首次使用时会自动打开浏览器进行登录。</p>
          </div>
        </div>
      )}

      {/* API Key 输入框（cc ApiKeySection：官方卡禁用 + 「官方登录无需填写 API Key」占位；
          必填星只标非官方非云厂商；推广语替换说明行） */}
      {shouldShowApiKey && !isGoogleOfficial && (
        <ApiKeyInput
          id="gemini-api-key"
          label="API Key"
          value={apiKey}
          onChange={onApiKeyChange}
          disabled={category === 'official'}
          required={category !== 'official' && category !== 'cloud_provider'}
          placeholder={category === 'official' ? PROXY_UI_TEXT.form.officialNoApiKey : (apiKeyPlaceholder ?? PROXY_UI_TEXT.apiKey.autoFillPlaceholder)}
          labelAside={
            apiKeyUrl ? (
              <a href={apiKeyUrl} target="_blank" rel="noreferrer" className={styles.linkPrimary}>
                获取 API Key ↗
              </a>
            ) : undefined
          }
          hint={partnerPromotion}
        />
      )}

      {/* 请求地址（cc EndpointField 形态）：标签「请求地址」+必填星 + 右侧「管理与测速」
          文字按钮（闪电图标）开测速弹窗。官方与云厂商都不显示。 */}
      {shouldShowSpeedTest && (
        <div className={styles.field}>
          <div className={styles.endpointLabelRow}>
            <FieldLabel htmlFor="gemini-base-url" required>
              {PROXY_UI_TEXT.form.apiEndpoint}
            </FieldLabel>
            <button type="button" className={styles.endpointManageBtn} onClick={onOpenSpeedTest}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
              </svg>
              {PROXY_UI_TEXT.form.manageAndTest}
            </button>
          </div>
          <ImeSafeInput id="gemini-base-url" value={baseUrl} onValueChange={onBaseUrlChange} placeholder={PROXY_UI_TEXT.form.apiEndpointPlaceholder} ariaRequired />
        </div>
      )}

      {/* Model 输入框（cc GeminiFormFields:188-235：标签行左「模型」右按钮，无分组框） */}
      <div className={styles.field}>
        <div className={styles.modelGroupHeader}>
          <FieldLabel htmlFor="gemini-model">模型</FieldLabel>
          {/* 不因缺地址 / Key 禁用（cc GeminiFormFields:206-220）：点击时按缺失项弹
              toast（ProviderForm 的前置检查）；只有加载中禁用并转圈。 */}
          <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral, styles.buttonCompact)} onClick={onFetchModels} disabled={isFetchingModels}>
            {isFetchingModels ? (
              <Spinner size={14} label="获取中" />
            ) : (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <path d="m7 10 5 5 5-5" />
                <path d="M12 15V3" />
              </svg>
            )}
            {PROXY_UI_TEXT.form.fetchModels}
          </button>
        </div>
        <ModelInputWithFetch id="gemini-model" value={model} onChange={onModelChange} placeholder="gemini-3.6-flash" fetchedModels={fetchedModels} isLoading={isFetchingModels} />
      </div>

      {/* 供应商费用倍率（cc BillingMultiplierField：「?」说明卡悬停 300ms；占位 1；
          非法时 aria-invalid 与 role=alert 红字） */}
      {category !== 'official' && (
        <div className={styles.field}>
          <div className={styles.fieldLabelRow}>
            <span className={styles.labelHelpCluster}>
              <FieldLabel htmlFor="gemini-billing-multiplier">{PROXY_UI_TEXT.form.billingMultiplier}</FieldLabel>
              <HelpTip title={PROXY_UI_TEXT.form.billingMultiplier}>{PROXY_UI_TEXT.form.billingMultiplierHelp}</HelpTip>
            </span>
          </div>
          <input
            id="gemini-billing-multiplier"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            placeholder="1"
            value={billingMultiplier}
            onChange={event => onBillingMultiplierChange(event.target.value)}
            aria-invalid={billingInvalid || undefined}
            className={styles.textInput}
          />
          {billingInvalid && (
            <p role="alert" className={styles.formError}>
              {PROXY_UI_TEXT.form.billingMultiplierInvalid}
            </p>
          )}
        </div>
      )}
    </>
  );
}
