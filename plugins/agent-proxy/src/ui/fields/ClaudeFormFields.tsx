/**
 * Claude 表单字段（源：/home/isatis/gh/cc-switch/src/components/providers/forms/
 * ClaudeFormFields.tsx 裁剪）：API Key 掩码 + 字段名切换、API 格式、Base URL + 测速入口、
 * Full URL 开关、主模型 / Haiku / Sonnet / Opus（+显示名）模型行（ModelInputWithFetch 拉取）、
 * 计费倍率、自定义 User-Agent。托管 OAuth（Copilot/xAI/账号选择）段随宿主能力裁掉。
 */
import { type ReactNode } from 'react';
import type { ProviderCategory, ClaudeApiKeyField } from '../../shared/types.js';
import { ApiKeyInput } from './ApiKeyInput.js';
import { ModelInputWithFetch, type FetchedModel } from './ModelInputWithFetch.js';
import { ChoiceField, TextField, ToggleField, joinClasses } from '../shared.js';
import styles from '../proxy.module.css';

/** Claude 模型 env 字段（useModelState 的 ClaudeModelEnvField，去掉 Fable/Subagent/显示名之外保持一致）。 */
export type ClaudeModelEnvField =
  | 'ANTHROPIC_MODEL'
  | 'ANTHROPIC_DEFAULT_HAIKU_MODEL'
  | 'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME'
  | 'ANTHROPIC_DEFAULT_SONNET_MODEL'
  | 'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME'
  | 'ANTHROPIC_DEFAULT_OPUS_MODEL'
  | 'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME';

export interface ClaudeFormFieldsProps {
  providerId?: string | undefined;
  category?: ProviderCategory | undefined;
  // API Key
  apiKey: string;
  onApiKeyChange: (value: string) => void;
  shouldShowApiKey: boolean;
  apiKeyField: ClaudeApiKeyField;
  onApiKeyFieldChange: (field: ClaudeApiKeyField) => void;
  apiKeyUrl?: string | undefined;
  // API 格式
  apiFormat: 'anthropic' | 'openai_chat' | 'openai_responses' | 'gemini_native';
  onApiFormatChange: (format: ClaudeFormFieldsProps['apiFormat']) => void;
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
  onModelChange: (field: ClaudeModelEnvField, value: string) => void;
  fetchedModels: FetchedModel[];
  isFetchingModels: boolean;
  onFetchModels: () => void;
  // 路由侧 meta
  billingMultiplier: string;
  onBillingMultiplierChange: (value: string) => void;
  customUserAgent: string;
  onCustomUserAgentChange: (value: string) => void;
}

const API_FORMAT_OPTIONS = [
  { value: 'anthropic', label: 'Anthropic（原生，直连可用）' },
  { value: 'openai_chat', label: 'OpenAI Chat（需本地路由转换）' },
  { value: 'openai_responses', label: 'OpenAI Responses（需本地路由转换）' },
];

export function ClaudeFormFields(props: ClaudeFormFieldsProps): ReactNode {
  const {
    category,
    apiKey,
    onApiKeyChange,
    shouldShowApiKey,
    apiKeyField,
    onApiKeyFieldChange,
    apiKeyUrl,
    apiFormat,
    onApiFormatChange,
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
    onModelChange,
    fetchedModels,
    isFetchingModels,
    onFetchModels,
    billingMultiplier,
    onBillingMultiplierChange,
    customUserAgent,
    onCustomUserAgentChange,
  } = props;

  const isOfficial = category === 'official';
  const uaInvalid = customUserAgent.trim() !== '' && /[\r\n\u0000-\u001f\u007f]/.test(customUserAgent);
  const billingInvalid = billingMultiplier.trim() !== '' && !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(billingMultiplier.trim());

  const modelRow = (label: string, idSuffix: string, modelValue: string, modelField: ClaudeModelEnvField, nameValue: string | undefined, nameField: ClaudeModelEnvField | undefined, placeholder?: string): ReactNode => (
    <div className={styles.modelRow} key={idSuffix}>
      <label className={styles.modelRowLabel} htmlFor={`claude-model-${idSuffix}`}>
        {label}
      </label>
      <div className={styles.modelRowInputs}>
        <ModelInputWithFetch id={`claude-model-${idSuffix}`} value={modelValue} onChange={value => onModelChange(modelField, value)} placeholder={placeholder} fetchedModels={fetchedModels} isLoading={isFetchingModels} />
        {nameField && (
          <input
            type="text"
            id={`claude-model-name-${idSuffix}`}
            value={nameValue ?? ''}
            onChange={event => onModelChange(nameField, event.target.value)}
            placeholder='显示名（可选）'
            aria-label={`${label} 显示名`}
            autoComplete="off"
            className={joinClasses(styles.textInput, styles.modelRowName)}
          />
        )}
      </div>
    </div>
  );

  return (
    <div className={styles.fieldsGroup}>
      {!isOfficial && (
        <ChoiceField id="claude-api-format" label="接口格式" value={apiFormat} options={API_FORMAT_OPTIONS} onChange={value => onApiFormatChange(value as ClaudeFormFieldsProps['apiFormat'])} />
      )}

      {shouldShowApiKey && !isOfficial && (
        <ApiKeyInput
          id="claude-api-key"
          label="API Key"
          value={apiKey}
          onChange={onApiKeyChange}
          required
          placeholder="sk-…"
          hint={
            <span className={styles.apiFieldSwitch}>
              写入字段：
              <select value={apiKeyField} aria-label="API Key 写入字段" className={styles.selectInput} onChange={event => onApiKeyFieldChange(event.target.value as ClaudeApiKeyField)}>
                <option value="ANTHROPIC_AUTH_TOKEN">ANTHROPIC_AUTH_TOKEN</option>
                <option value="ANTHROPIC_API_KEY">ANTHROPIC_API_KEY</option>
              </select>
            </span>
          }
          labelAside={
            apiKeyUrl ? (
              <a href={apiKeyUrl} target="_blank" rel="noreferrer" className={styles.linkButton}>
                获取 API Key ↗
              </a>
            ) : undefined
          }
        />
      )}

      {shouldShowSpeedTest && !isOfficial && (
        <TextField
          id="claude-base-url"
          label="API 端点"
          value={baseUrl}
          onChange={onBaseUrlChange}
          required
          placeholder="https://your-api-endpoint.com"
          hint="可自动补全 /v1/messages 等路径；填完整接口地址时开启下面的「完整 URL 模式」。"
          aside={
            <button type="button" className={joinClasses(styles.buttonNeutral, styles.buttonCompact)} onClick={onOpenSpeedTest}>
              多端点测速
            </button>
          }
        />
      )}

      {!isOfficial && (
        <ToggleField id="claude-full-url" label="完整 URL 模式（把端点当作完整接口地址，不拼接路径）" checked={isFullUrl} onChange={onFullUrlChange} hint="开启后本地代理直接使用该 URL 转发；需要路由转换才能使用。" />
      )}

      {shouldShowModelSelector && !isOfficial && (
        <div className={styles.modelGroup}>
          <div className={styles.modelGroupHeader}>
            <span className={styles.modelGroupTitle}>模型映射</span>
            <button type="button" className={joinClasses(styles.buttonNeutral, styles.buttonCompact)} onClick={onFetchModels} disabled={isFetchingModels || !baseUrl.trim() || !apiKey.trim()} title={!baseUrl.trim() || !apiKey.trim() ? '先填写 API 端点与 Key 再拉取' : '从该端点拉取模型列表'}>
              {isFetchingModels ? '拉取中…' : '获取模型列表'}
            </button>
          </div>
          {modelRow('主模型', 'main', claudeModel, 'ANTHROPIC_MODEL', undefined, undefined, 'claude-sonnet-4-5')}
          {modelRow('Haiku 档', 'haiku', defaultHaikuModel, 'ANTHROPIC_DEFAULT_HAIKU_MODEL', defaultHaikuModelName, 'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME')}
          {modelRow('Sonnet 档', 'sonnet', defaultSonnetModel, 'ANTHROPIC_DEFAULT_SONNET_MODEL', defaultSonnetModelName, 'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME')}
          {modelRow('Opus 档', 'opus', defaultOpusModel, 'ANTHROPIC_DEFAULT_OPUS_MODEL', defaultOpusModelName, 'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME')}
          <p className={styles.fieldHint}>留空的档位回落到主模型；「编辑」提供的供应商只保存这里写了的字段。选择拉取列表里的模型不会自动改这里，请按需复制。</p>
        </div>
      )}

      {!isOfficial && (
        <>
          <TextField
            id="claude-billing-multiplier"
            label="供应商费用倍率"
            value={billingMultiplier}
            onChange={onBillingMultiplierChange}
            placeholder="1"
            ariaInvalid={billingInvalid}
            hint="该供应商所有模型的参考价都乘以这个值，用于估算经本地路由的请求花费；0.5 即半价，留空为 1 倍。只在路由下生效。"
          />
          {billingInvalid && (
            <p role="alert" className={styles.formError}>
              请输入 0 到 1000 的数字，或留空使用 1 倍。
            </p>
          )}
          <TextField
            id="claude-custom-ua"
            label="自定义 User-Agent"
            value={customUserAgent}
            onChange={onCustomUserAgentChange}
            placeholder="Mozilla/5.0 …"
            ariaInvalid={uaInvalid}
            hint="本地代理转发该供应商的请求时使用；留空保持默认。只在路由下生效。"
          />
          {uaInvalid && (
            <p role="alert" className={styles.formError}>
              User-Agent 不能包含控制字符（如换行符），否则将被忽略。
            </p>
          )}
        </>
      )}
    </div>
  );
}
