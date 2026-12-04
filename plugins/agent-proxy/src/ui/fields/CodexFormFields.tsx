/**
 * Codex 表单字段（源：/home/isatis/gh/cc-switch/src/components/providers/forms/
 * CodexFormFields.tsx 裁剪）：auth.OPENAI_API_KEY、API 格式、Base URL + 测速入口、
 * 顶层 model；保留「第三方上游经本地代理协议转换」归一提示（wire_api 统一 responses，
 * 第三方上游由本地代理按 apiFormat 转换）。托管 OAuth（ChatGPT / Copilot / xAI）段裁掉。
 */
import { type ReactNode } from 'react';
import type { ProviderCategory, CodexApiFormat } from '../../shared/types.js';
import { ApiKeyInput } from './ApiKeyInput.js';
import { ModelInputWithFetch, type FetchedModel } from './ModelInputWithFetch.js';
import { ChoiceField, TextField, ToggleField, joinClasses } from '../shared.js';
import styles from '../proxy.module.css';

export interface CodexFormFieldsProps {
  category?: ProviderCategory | undefined;
  // auth.OPENAI_API_KEY
  codexApiKey: string;
  onApiKeyChange: (value: string) => void;
  // API 格式
  apiFormat: CodexApiFormat;
  onApiFormatChange: (format: CodexApiFormat) => void;
  // Base URL + 测速
  codexBaseUrl: string;
  onBaseUrlChange: (url: string) => void;
  shouldShowSpeedTest: boolean;
  onOpenSpeedTest: () => void;
  isFullUrl: boolean;
  onFullUrlChange: (checked: boolean) => void;
  // 模型（TOML 顶层 model）
  codexModel: string;
  onModelChange: (value: string) => void;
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
  { value: 'openai_responses', label: 'OpenAI Responses（原生，直连可用）' },
  { value: 'openai_chat', label: 'OpenAI Chat（需本地路由转换）' },
  { value: 'anthropic', label: 'Anthropic Messages（需本地路由转换）' },
];

export function CodexFormFields(props: CodexFormFieldsProps): ReactNode {
  const { category, codexApiKey, onApiKeyChange, apiFormat, onApiFormatChange, codexBaseUrl, onBaseUrlChange, shouldShowSpeedTest, onOpenSpeedTest, isFullUrl, onFullUrlChange, codexModel, onModelChange, fetchedModels, isFetchingModels, onFetchModels, billingMultiplier, onBillingMultiplierChange, customUserAgent, onCustomUserAgentChange } = props;

  const isOfficial = category === 'official';
  const isChatOrAnthropic = apiFormat === 'openai_chat' || apiFormat === 'anthropic';
  const uaInvalid = customUserAgent.trim() !== '' && /[\r\n\u0000-\u001f\u007f]/.test(customUserAgent);
  const billingInvalid = billingMultiplier.trim() !== '' && !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(billingMultiplier.trim());

  return (
    <div className={styles.fieldsGroup}>
      {!isOfficial && (
        <>
          <ChoiceField id="codex-api-format" label="接口格式" value={apiFormat} options={API_FORMAT_OPTIONS} onChange={value => onApiFormatChange(value as CodexApiFormat)} />
          {isChatOrAnthropic && (
            <div className={joinClasses(styles.notice, styles.notice_info)} role="note">
              <div>
                <p className={styles.noticeTitle}>第三方上游将经本地代理做协议转换</p>
                <p className={styles.fieldHint}>
                  Codex CLI 始终对本地代理讲 Responses 协议（config.toml 的 wire_api 会归一为 responses）；本地代理按上面的接口格式把请求转换后发给第三方上游。该供应商必须路由才能使用。
                </p>
              </div>
            </div>
          )}
          <ApiKeyInput id="codex-api-key" label="API Key" value={codexApiKey} onChange={onApiKeyChange} required placeholder="sk-…" hint="写入 auth.json 的 OPENAI_API_KEY。" />
          {shouldShowSpeedTest && (
            <TextField
              id="codex-base-url"
              label="API 端点"
              value={codexBaseUrl}
              onChange={onBaseUrlChange}
              required
              placeholder="https://your-api-endpoint.com/v1"
              hint="Responses 上游一般以 /v1 结尾；填完整接口地址时开启「完整 URL 模式」。"
              aside={
                <button type="button" className={joinClasses(styles.buttonNeutral, styles.buttonCompact)} onClick={onOpenSpeedTest}>
                  多端点测速
                </button>
              }
            />
          )}
          <ToggleField id="codex-full-url" label="完整 URL 模式（把端点当作完整接口地址，不拼接路径）" checked={isFullUrl} onChange={onFullUrlChange} hint="开启后本地代理直接使用该 URL 转发；需要路由转换才能使用。" />
          <div className={styles.modelRow}>
            <label className={styles.modelRowLabel} htmlFor="codex-model">
              模型
            </label>
            <div className={styles.modelRowInputs}>
              <ModelInputWithFetch id="codex-model" value={codexModel} onChange={onModelChange} placeholder="gpt-5.6-sol" fetchedModels={fetchedModels} isLoading={isFetchingModels} onFetch={onFetchModels} />
            </div>
          </div>
          <p className={styles.fieldHint}>模型写入 config.toml 顶层 model；从拉取列表选择后按需核对。</p>
          <TextField id="codex-billing-multiplier" label="供应商费用倍率" value={billingMultiplier} onChange={onBillingMultiplierChange} placeholder="1" ariaInvalid={billingInvalid} hint="估算经本地路由请求花费的参考倍率；留空为 1 倍。只在路由下生效。" />
          {billingInvalid && (
            <p role="alert" className={styles.formError}>
              请输入 0 到 1000 的数字，或留空使用 1 倍。
            </p>
          )}
          <TextField id="codex-custom-ua" label="自定义 User-Agent" value={customUserAgent} onChange={onCustomUserAgentChange} placeholder="Mozilla/5.0 …" ariaInvalid={uaInvalid} hint="本地代理转发该供应商的请求时使用；留空保持默认。只在路由下生效。" />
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
