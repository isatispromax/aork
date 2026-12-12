/**
 * 卡片右侧操作区（源：/home/isatis/gh/cc-switch/src/components/providers/ProviderCardActions.tsx
 * 裁剪移植）：主操作位（状态文字或按钮）→ 队列上下移 → 编辑 → ⋯菜单。
 * Radix DropdownMenu → 原生 details/summary（shared.tsx DropdownMenu，role=menu）；
 * lucide 图标 → 内联 SVG；「删除」destructive 红、生效项禁用并写原因。
 */
import type { ReactNode } from 'react';
import { DropdownMenu, HoverIcon, joinClasses, MenuItem, PROXY_UI_TEXT, type CardButton, type CardMenuItem, type CardPresentation } from './shared.js';
import styles from './proxy.module.css';

/** 主操作位图标（key 见 shared.tsx buildSwitchSections 的 button.key）。 */
function ButtonGlyph({ buttonKey }: { buttonKey: string }): ReactNode {
  const path = (() => {
    switch (buttonKey) {
      case 'switch': // Play
        return 'M8 5.5v13l11-6.5z';
      case 'exitAndUse': // Plug（回到直连）
        return 'M12 3v6m-5 3a5 5 0 0 0 10 0V9H7zM12 17v4';
      case 'routeHere': // Route
        return 'M4 17c4 0 4-10 8-10m0 0h8m0 0-3-3m3 3-3 3M4 17h3m0 0-2-2m2 2-2 2';
      case 'queueAdd': // ListPlus
        return 'M4 6h12M4 11h12M4 16h7m7-4v6m3-3h-6';
      case 'queueRemove': // ListMinus
        return 'M4 6h12M4 11h12M4 16h7m4-3h6';
      case 'blocked':
        return 'M12 5v6m0 4h.01';
      default: // CircleDot
        return 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z';
    }
  })();
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={path} />
    </svg>
  );
}

export interface ProviderCardActionsProps {
  providerName: string;
  presentation: CardPresentation;
  onEdit: () => void;
  onDelete?: (() => void) | undefined;
  onDuplicate?: (() => void) | undefined;
  onTest?: (() => void) | undefined;
  isTesting?: boolean | undefined;
}

/**
 * 次要操作都收在 ⋯ 里：复制、检测连通、删除（destructive 红 + 禁用原因）。
 * 按钮一律纯图标：名字走 HoverTip 反色胶囊；有禁用原因时经 DisabledReason 报原因
 * （aria-disabled 可聚焦 + 悬停/聚焦说明卡）。
 */
export function ProviderCardActions({ providerName, presentation, onEdit, onDelete, onDuplicate, onTest, isTesting }: ProviderCardActionsProps): ReactNode {
  const { status, buttons, move, menuItems = [] } = presentation;
  const hasExtra = Boolean(onDuplicate || onTest);

  return (
    <div className={styles.cardActions}>
      {/* 主操作位定宽：图标按钮和「● 使用中」这类状态文字宽度不同，不定宽的话切换后
          左边的用量会被推开、跟其他卡片对不齐。按最长的常见状态留宽，靠右对齐 */}
      <div className={styles.primarySlot}>
        {status && (
          <span className={styles.statusLabel}>
            <span aria-hidden="true" className={joinClasses(styles.statusDot, status.dot === 'direct' && styles.dotDirect, status.dot === 'route' && styles.dotRoute, status.dot === 'muted' && styles.dotMuted)} />
            {status.label}
          </span>
        )}
        {buttons.map(button => (
          <PrimaryButton key={button.key} button={button} />
        ))}
      </div>

      {move && (
        <div className={styles.moveGroup}>
          <HoverIcon tip={PROXY_UI_TEXT.cardAction.moveUp(providerName)} disabledReason={move.onUp ? undefined : '已在队列顶部'}>
            <button
              type="button"
              className={styles.iconButton}
              aria-label={PROXY_UI_TEXT.cardAction.moveUp(providerName)}
              disabled={!move.onUp}
              onClick={move.onUp}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m5 12 7-7 7 7M12 5v14" />
              </svg>
            </button>
          </HoverIcon>
          <HoverIcon tip={PROXY_UI_TEXT.cardAction.moveDown(providerName)} disabledReason={move.onDown ? undefined : '已在队列末尾'}>
            <button
              type="button"
              className={styles.iconButton}
              aria-label={PROXY_UI_TEXT.cardAction.moveDown(providerName)}
              disabled={!move.onDown}
              onClick={move.onDown}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m19 12-7 7-7-7M12 5v14" />
              </svg>
            </button>
          </HoverIcon>
        </div>
      )}

      <HoverIcon tip={PROXY_UI_TEXT.cardAction.edit(providerName)} disabledReason={presentation.editDisabledReason}>
        <button type="button" className={styles.iconButton} aria-label={PROXY_UI_TEXT.cardAction.edit(providerName)} disabled={Boolean(presentation.editDisabledReason)} onClick={onEdit}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M17 4l3 3L8 19l-4 1 1-4z" />
          </svg>
        </button>
      </HoverIcon>

      {(onDelete || hasExtra || menuItems.length > 0) && <DropdownMenu label={<MoreGlyph />} ariaLabel={PROXY_UI_TEXT.cardAction.more(providerName)}>
        {({ close }) => (
          <>
            {menuItems.map(item => (
              <MenuItem
                key={item.key}
                item={{
                  ...item,
                  onSelect: () => {
                    close();
                    item.onSelect();
                  },
                }}
              />
            ))}
            {menuItems.length > 0 && hasExtra && <div className={styles.menuSeparator} role="separator" />}
            {onDuplicate && (
              <MenuItem
                item={{
                  key: 'duplicate',
                  label: '复制',
                  onSelect: () => {
                    close();
                    onDuplicate();
                  },
                }}
              />
            )}
            {onTest && (
              <MenuItem
                item={{
                  key: 'test',
                  label: '检测连通',
                  busy: isTesting,
                  disabled: isTesting,
                  onSelect: () => {
                    close();
                    onTest();
                  },
                }}
              />
            )}
            {hasExtra && onDelete && <div className={styles.menuSeparator} role="separator" />}
            {onDelete && <MenuItem
              item={{
                key: 'delete',
                label: '删除',
                danger: true,
                disabledReason: presentation.deleteDisabledReason,
                onSelect: () => {
                  close();
                  onDelete();
                },
              }}
            />}
          </>
        )}
      </DropdownMenu>}
    </div>
  );
}

function MoreGlyph(): ReactNode {
  return (
    <span className={styles.moreGlyph} aria-hidden="true">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
        <circle cx="5" cy="12" r="1.6" />
        <circle cx="12" cy="12" r="1.6" />
        <circle cx="19" cy="12" r="1.6" />
      </svg>
    </span>
  );
}

function PrimaryButton({ button }: { button: CardButton }): ReactNode {
  return (
    <HoverIcon tip={button.label} disabledReason={button.disabledReason}>
      <button type="button" className={styles.iconButton} aria-label={button.label} disabled={Boolean(button.disabledReason)} onClick={button.onClick}>
        <ButtonGlyph buttonKey={button.key} />
      </button>
    </HoverIcon>
  );
}
