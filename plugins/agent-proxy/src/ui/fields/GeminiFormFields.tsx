/**
 * Gemini 表单字段（源：/home/isatis/gh/cc-switch/src/components/providers/forms/
 * GeminiFormFields.tsx 移植）：GEMINI_API_KEY、GOOGLE_GEMINI_BASE_URL + 测速入口、
 * GEMINI_MODEL + 模型列表拉取（v1beta / x-goog-api-key 形态由服务端 fetchModels 承担）。
 * Google 官方 OAuth 卡免填 Key；auth.selectedType / model.name 等其余字段在
 * GeminiConfigEditor 的 config.json 里编辑。
 */
import { type ReactNode } from 'react';
import type { ProviderCategory } from '../../shared/types.js';
import { ApiKeyInput } from './ApiKeyInput.js';
import { ModelInputWithFetch, type FetchedModel } from './ModelInputWithFetch.js';
import { TextField, joinClasses } from '../shared.js';
import styles from '../proxy.module.css';

export interface GeminiFormFieldsProps {
  providerId?: string | undefined;
  category?: ProviderCategory | undefined;
  shouldShowApiKey: boolean;
  apiKey: string;
  onApiKeyChange: (value: string) => void;
  apiKeyUrl?: string | undefined;
  baseUrl: string;
  onBaseUrlChange: (value: string) => void;
  shouldShowSpeedTest: boolean;
  onOpenSpeedTest: () => void;
  model: string;
  onModelChange: (value: string) => void;
  fetchedModels: FetchedModel[];
  isFetchingModels: boolean;
  onFetchModels: () => void;
}

export function GeminiFormFields(props: GeminiFormFieldsProps): ReactNode {
  const { category, shouldShowApiKey, apiKey, onApiKeyChange, apiKeyUrl, baseUrl, onBaseUrlChange, shouldShowSpeedTest, onOpenSpeedTest, model, onModelChange, fetchedModels, isFetchingModels, onFetchModels } = props;

  const isOfficial = category === 'official';
  // 检测是否为 Google 官方（使用 OAuth）
  const isGoogleOfficial = isOfficial;

  return (
    <div className={styles.fieldsGroup}>
      {isGoogleOfficial && (
        <div className={joinClasses(styles.notice, styles.notice_info)} role="note">
          <div>
            <p className={styles.noticeTitle}>OAuth 认证模式</p>
            <p className={styles.fieldHint}>Google 官方使用 OAuth 个人认证，无需填写 API Key。首次使用时会自动打开浏览器进行登录。</p>
          </div>
        </div>
      )}

      {/* API Key 输入框 */}
      {shouldShowApiKey && !isGoogleOfficial && (
        <ApiKeyInput
          id="gemini-api-key"
          label="API Key"
          value={apiKey}
          onChange={onApiKeyChange}
          required
          placeholder="AIza…"
          hint="写入环境变量 GEMINI_API_KEY。"
          labelAside={
            apiKeyUrl ? (
              <a href={apiKeyUrl} target="_blank" rel="noreferrer" className={styles.linkButton}>
                获取 API Key ↗
              </a>
            ) : undefined
          }
        />
      )}

      {/* Base URL 输入框（统一使用与 Codex 相同的样式与交互） */}
      {shouldShowSpeedTest && !isGoogleOfficial && (
        <TextField
          id="gemini-base-url"
          label="API 端点"
          value={baseUrl}
          onChange={value => onBaseUrlChange(value.replace(/\/+$/, ''))}
          placeholder="https://your-gemini-gateway.com"
          hint="留空使用 Google 默认 API；写入 GOOGLE_GEMINI_BASE_URL（自动去掉末尾斜杠）。"
          aside={
            <button type="button" className={joinClasses(styles.buttonNeutral, styles.buttonCompact)} onClick={onOpenSpeedTest}>
              多端点测速
            </button>
          }
        />
      )}

      {/* Model 输入框 */}
      <div className={styles.modelGroup}>
        <div className={styles.modelGroupHeader}>
          <span className={styles.modelGroupTitle}>模型</span>
          <button type="button" className={joinClasses(styles.buttonNeutral, styles.buttonCompact)} onClick={onFetchModels} disabled={isFetchingModels || (!isGoogleOfficial && (!baseUrl.trim() || !apiKey.trim()))} title={!baseUrl.trim() || !apiKey.trim() ? '先填写 API 端点与 Key 再拉取' : '从该端点拉取模型列表（Gemini 原生 v1beta 协议）'}>
            {isFetchingModels ? '拉取中…' : '获取模型列表'}
          </button>
        </div>
        <ModelInputWithFetch id="gemini-model" value={model} onChange={onModelChange} placeholder="gemini-3.6-flash" fetchedModels={fetchedModels} isLoading={isFetchingModels} />
        <p className={styles.fieldHint}>写入 GEMINI_MODEL；其余配置（auth.selectedType、model.name 等）在下方 config.json 编辑器里维护。</p>
      </div>
    </div>
  );
}
