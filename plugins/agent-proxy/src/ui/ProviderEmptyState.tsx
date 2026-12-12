/**
 * 供应商页空状态（源：/home/isatis/gh/cc-switch/src/components/providers/ProviderEmptyState.tsx
 * 裁剪移植）：列表区居中，标题 + 「添加供应商」按钮 + 辅助说明。
 */
import type { ReactNode } from 'react';
import { joinClasses } from './shared.js';
import styles from './proxy.module.css';

export interface ProviderEmptyStateProps {
  onCreate?: (() => void) | undefined;
  hint?: string | undefined;
}

export function ProviderEmptyState({ onCreate, hint = '从预设添加一家，或直接填一份自定义配置。添加后可以直连使用，也可以加入本地路由与故障转移队列。' }: ProviderEmptyStateProps): ReactNode {
  return (
    <div className={styles.emptyState}>
      <div className={styles.emptyGlyph} aria-hidden="true">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="4" width="18" height="7" rx="2" />
          <rect x="3" y="13" width="18" height="7" rx="2" />
          <path d="M7 7.5h.01M7 16.5h.01" />
        </svg>
      </div>
      <h2 className={styles.emptyTitle}>还没有供应商</h2>
      <p className={styles.emptyHint}>{hint}</p>
      {onCreate && (
        <div className={styles.emptyActions}>
          {/* v7「一个视图只有一个实心」：空状态入口走中性描边（cc-switch 同位按钮） */}
          <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)} onClick={onCreate}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
              <path d="M12 5v14M5 12h14" />
            </svg>
            添加供应商
          </button>
        </div>
      )}
    </div>
  );
}
