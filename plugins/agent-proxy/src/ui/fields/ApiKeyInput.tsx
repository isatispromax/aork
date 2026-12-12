/**
 * API Key 掩码输入（源：/home/isatis/gh/cc-switch/src/components/providers/forms/ApiKeyInput.tsx
 * 移植）：显示/隐藏切换、复制（剪贴板 API，无 Tauri）；toast 提示；required 只标给读屏。
 */
import { useState, type ReactNode } from 'react';
import { joinClasses, toast, FieldLabel, PROXY_UI_TEXT } from '../shared.js';
import styles from '../proxy.module.css';

export interface ApiKeyInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  label?: string;
  id?: string;
  maxLength?: number;
  /** 标签行右侧（「获取 API Key ↗」）。 */
  labelAside?: ReactNode;
  /** 输入框下方的说明文字。 */
  hint?: ReactNode;
}

async function copyText(text: string): Promise<void> {
  const clipboard = navigator.clipboard;
  if (!clipboard) throw new Error('clipboard unavailable');
  await clipboard.writeText(text);
}

export const ApiKeyInput = ({
  value,
  onChange,
  placeholder,
  disabled = false,
  required = false,
  label = 'API Key',
  id = 'apiKey',
  maxLength,
  labelAside,
  hint,
}: ApiKeyInputProps): ReactNode => {
  const [showKey, setShowKey] = useState(false);
  // 复制和显示条件都按 trim 后判断，与表单「是否已填」的校验保持一致
  const trimmedValue = value.trim();

  const handleCopy = async () => {
    try {
      await copyText(trimmedValue);
      toast.success(PROXY_UI_TEXT.apiKey.copied);
    } catch {
      toast.error(PROXY_UI_TEXT.apiKey.copyFailed);
    }
  };

  return (
    <div className={styles.field}>
      <div className={styles.fieldLabelRow}>
        <FieldLabel htmlFor={id} required={required}>
          {label}
        </FieldLabel>
        {/* 复制在前、获取链接在后：Key 为空时复制按钮消失，链接不跳位。
            复制是灰色动作钮（cc ApiKeyInput text-fg-2），不是行内链接的蓝色档。 */}
        <div className={styles.fieldAside}>
          {!disabled && trimmedValue && (
            <button type="button" onClick={() => void handleCopy()} className={styles.copyButton}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                <rect x="9" y="9" width="11" height="11" rx="2" />
                <path d="M5 15V5a2 2 0 0 1 2-2h10" />
              </svg>
              复制
            </button>
          )}
          {labelAside}
        </div>
      </div>
      <div className={styles.apiKeyWrap}>
        <input
          type={showKey ? 'text' : 'password'}
          id={id}
          value={value}
          onChange={event => onChange(event.target.value)}
          placeholder={placeholder ?? '请输入 API Key'}
          maxLength={maxLength}
          disabled={disabled}
          // 只标给读屏，不用原生 required：空 Key 由表单校验弹「仍要保存」确认，
          // 原生校验会抢先拦下提交
          aria-required={required || undefined}
          autoComplete="off"
          // 切成明文后手打 Key，macOS 会把首字母改成大写
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          className={joinClasses(styles.textInput, styles.apiKeyInput)}
        />
        {!disabled && value && (
          <button
            type="button"
            onClick={() => setShowKey(!showKey)}
            className={styles.apiKeyToggle}
            aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}
          >
            {showKey ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                <path d="M3 3l18 18M10.6 10.6a2 2 0 0 0 2.8 2.8" />
                <path d="M6.7 6.9C4.9 8.1 3.4 9.9 2.5 12c1.7 3.9 5.5 6.5 9.5 6.5 1.6 0 3.2-.4 4.6-1.1M14 5.7A9.8 9.8 0 0 0 12 5.5c-1 0-2 .2-2.9.4" />
              </svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                <path d="M2.5 12c1.7-3.9 5.5-6.5 9.5-6.5s7.8 2.6 9.5 6.5c-1.7 3.9-5.5 6.5-9.5 6.5S4.2 15.9 2.5 12z" />
                <circle cx="12" cy="12" r="2.5" />
              </svg>
            )}
          </button>
        )}
      </div>
      {hint && <p className={styles.fieldHint}>{hint}</p>}
    </div>
  );
};

export default ApiKeyInput;
