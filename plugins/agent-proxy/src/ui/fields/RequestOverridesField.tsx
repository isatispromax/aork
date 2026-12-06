/**
 * 本地代理请求覆盖（Header / Body）两列文本域（源：/home/isatis/gh/cc-switch/src/
 * components/providers/forms/LocalProxyRequestOverridesField.tsx 移植）：
 * 两列等宽（等宽 12px 字体、最小高 132px），实时校验并在字段下红字报错；
 * 提交时的硬拦截在 ProviderForm（buildLocalProxyRequestOverrides + toast）。
 */
import type { ReactNode } from 'react';
import { parseBodyOverrideJson, parseHeaderOverrideJson } from '../../shared/requestOverrides.js';
import { FieldLabel, HelpTip } from '../shared.js';
import styles from '../proxy.module.css';

export interface RequestOverridesFieldProps {
  headersJson: string;
  bodyJson: string;
  onHeadersJsonChange: (value: string) => void;
  onBodyJsonChange: (value: string) => void;
  /** 字段名后「?」里的说明；「只在路由、聚合模式下生效」由调用方在分组开头说一次。 */
  help: string;
}

export function RequestOverridesField({ headersJson, bodyJson, onHeadersJsonChange, onBodyJsonChange, help }: RequestOverridesFieldProps): ReactNode {
  const label = '本地代理请求覆盖';
  const headerError = parseHeaderOverrideJson(headersJson).error;
  const bodyError = parseBodyOverrideJson(bodyJson).error;

  return (
    <div className={styles.fieldsGroup}>
      <div className={styles.fieldLabelRow}>
        <FieldLabel>{label}</FieldLabel>
        <HelpTip title={label}>{help}</HelpTip>
      </div>

      <div className={styles.overridesGrid}>
        <div className={styles.fieldsGroup}>
          <FieldLabel>Header 覆盖</FieldLabel>
          <textarea
            value={headersJson}
            onChange={event => onHeadersJsonChange(event.target.value)}
            placeholder={'{\n  "X-Provider": "aork"\n}'}
            aria-invalid={Boolean(headerError) || undefined}
            className={joinTextareaClass(Boolean(headerError))}
          />
          {headerError && (
            <p role="alert" className={styles.overridesErrorText}>
              Header 覆盖格式错误：{headerError}
            </p>
          )}
        </div>

        <div className={styles.fieldsGroup}>
          <FieldLabel>Body 覆盖</FieldLabel>
          <textarea
            value={bodyJson}
            onChange={event => onBodyJsonChange(event.target.value)}
            placeholder={'{\n  "temperature": 0.2\n}'}
            aria-invalid={Boolean(bodyError) || undefined}
            className={joinTextareaClass(Boolean(bodyError))}
          />
          {bodyError && (
            <p role="alert" className={styles.overridesErrorText}>
              Body 覆盖格式错误：{bodyError}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

function joinTextareaClass(invalid: boolean): string {
  return [styles.textInput, styles.overridesArea, invalid ? styles.overridesAreaInvalid : ''].filter(Boolean).join(' ');
}
