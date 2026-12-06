/**
 * 模型行（目录行）的「思考等级」多选下拉（源：cc-switch forms/shared/
 * ReasoningLevelsPicker.tsx 裁剪；Radix Popover/Command → 原生 details + checkbox 清单）。
 * levels 按 canonical 升序存储（客户端选择器与生成的模型目录都按数组序消费）；
 * 给了 onDefaultLevelChange 才显示「默认等级」。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Checkbox, PROXY_UI_TEXT, joinClasses } from '../shared.js';
import styles from '../proxy.module.css';

/** 思考档位（Codex 词汇，按深浅升序；其它应用取其连续子集）。 */
export const REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

/** 触发按钮的档位标签（cc formatReasoningLevelsLabel 同规则）：规范序里连续 ≥3 档
 * 折叠为「首 → 尾」（范围不跨空档，不会暗示没选的档）；非规范序原样罗列。 */
export function formatReasoningLevelsLabel(levels: string[]): string {
  const canonical = REASONING_LEVELS as readonly string[];
  const positions = levels.map(level => canonical.indexOf(level));
  const ordered = positions.every((position, index) => {
    if (index === 0) return position >= 0;
    const previous = positions[index - 1];
    return previous !== undefined && position >= 0 && position > previous;
  });
  if (!ordered) return levels.join(', ');
  const parts: string[] = [];
  let runStart = 0;
  for (let index = 1; index <= levels.length; index++) {
    const previous = positions[index - 1];
    if (index < levels.length && previous !== undefined && positions[index] === previous + 1) continue;
    const run = levels.slice(runStart, index);
    if (run.length >= 3) {
      parts.push(`${run[0]} → ${run[run.length - 1]}`);
    } else {
      parts.push(...run);
    }
    runStart = index;
  }
  return parts.join(', ');
}

export function ReasoningLevelsPicker({
  options = REASONING_LEVELS,
  levels,
  defaultLevel,
  onLevelsChange,
  onDefaultLevelChange,
  ariaLabel,
}: {
  options?: readonly string[];
  levels?: string[] | undefined;
  defaultLevel?: string | undefined;
  onLevelsChange: (levels: string[] | undefined) => void;
  onDefaultLevelChange?: ((level: string | undefined) => void) | undefined;
  ariaLabel?: string | undefined;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDetailsElement>(null);
  const selected = (levels ?? []).filter(level => (options as readonly string[]).includes(level));

  // 打开时才挂外部点击 / ESC 监听（shared.tsx DropdownMenu 同规则）。
  useEffect(() => {
    if (!open) return;
    const onDocPointerDown = (event: PointerEvent) => {
      if (rootRef.current && event.target instanceof Node && !rootRef.current.contains(event.target)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // ESC 被本下拉消费：拦下冒泡，别让底下挂着 ESC 监听的面板（表单、测速面板）跟着关
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDocPointerDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDocPointerDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const toggleLevel = (level: string): void => {
    const picked = selected.includes(level) ? selected.filter(item => item !== level) : [...selected, level];
    // 存 canonical 升序（非点击序）；全部取消即删键。
    const next = options.filter(item => picked.includes(item));
    onLevelsChange(next.length > 0 ? [...next] : undefined);
    if (defaultLevel !== undefined && !next.includes(defaultLevel)) onDefaultLevelChange?.(undefined);
  };

  const label = ariaLabel ?? PROXY_UI_TEXT.reasoningLevels.label;
  const triggerText = selected.length > 0 ? formatReasoningLevelsLabel(selected) : PROXY_UI_TEXT.reasoningLevels.notSet;

  return (
    <details
      ref={rootRef}
      className={styles.menu}
      open={open}
    >
      <summary
        role="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={label}
        className={styles.levelsTrigger}
        onClick={event => {
          event.preventDefault();
          setOpen(previous => !previous);
        }}
      >
        <span className={selected.length === 0 ? styles.levelsTriggerPlaceholder : undefined} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{triggerText}</span>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      </summary>
      {open && (
        <div role="listbox" aria-label={label} className={joinClasses(styles.menuContent, styles.levelsContent)}>
          {options.map(option => (
            <label key={option} className={styles.levelsOption}>
              <Checkbox checked={selected.includes(option)} onCheckedChange={() => toggleLevel(option)} ariaLabel={option} />
              <span>{option}</span>
            </label>
          ))}
          {onDefaultLevelChange && selected.length > 0 && (
            <div className={styles.levelsDefault}>
              <span className={styles.fieldLabel}>{PROXY_UI_TEXT.reasoningLevels.defaultLabel}</span>
              <select
                value={defaultLevel ?? ''}
                aria-label={PROXY_UI_TEXT.reasoningLevels.defaultLabel}
                className={styles.selectInput}
                onChange={event => onDefaultLevelChange(event.target.value === '' ? undefined : event.target.value)}
              >
                <option value="">{PROXY_UI_TEXT.reasoningLevels.defaultPlaceholder}</option>
                {selected.map(level => (
                  <option key={level} value={level}>
                    {level}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      )}
    </details>
  );
}
