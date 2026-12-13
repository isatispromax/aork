/** The shared 24px process row, after deepseek-harness ui-primitives `DisclosureRow` (MIT):
 * tertiary text and icons, secondary on hover. */
import { memo, useRef, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import css from './disclosure-row.module.css';
import { ChevronDownIcon, ChevronUpIcon } from './icons.js';
import { TextShimmer } from './TextShimmer.js';
import { cx } from './cx.js';

export interface DisclosureRowProps {
  icon: ReactNode;
  title: string;
  open: boolean;
  expandable: boolean;
  onToggle: () => void;
  /** Animate the complete header while its owning operation is running. */
  running?: boolean | undefined;
  /** Makes the title row the disclosure target; with an accessory, it shrinks to its content width. */
  expandOnRowClick?: boolean | undefined;
  /** Replaces the collapsed icon with a chevron while the row is hovered. */
  previewChevron?: boolean | undefined;
  /** Keeps the leading icon visible through hover and expansion. */
  keepLeadingIcon?: boolean | undefined;
  /** Keeps `collapsedContent` inline while open. */
  keepContentWhenOpen?: boolean | undefined;
  collapsedContent?: ReactNode;
  /** An independently scrolling preview inside the click target, outside the shimmer's decorative copy. */
  collapsedPreview?: ReactNode;
  /** Independent action beside the title, outside the disclosure target and shimmer. */
  headerAccessory?: ReactNode;
  children?: ReactNode;
  className?: string | undefined;
  rowClassName?: string | undefined;
  /** Sizing class for the header text area, beside the leading icon. */
  contentClassName?: string | undefined;
  /** Layout class shared by the header text and its decorative copy. */
  contentLayoutClassName?: string | undefined;
  leadingClassName?: string | undefined;
  chevronClassName?: string | undefined;
  titleClassName?: string | undefined;
}

/** Render one disclosure header and its controlled expanded content.
 * Shallow prop comparison requires stable callbacks and React nodes to skip unchanged renders. */
export const DisclosureRow = memo(function DisclosureRow({
  icon,
  title,
  open,
  expandable,
  onToggle,
  running = false,
  expandOnRowClick = false,
  previewChevron = expandable,
  keepLeadingIcon = false,
  keepContentWhenOpen = false,
  collapsedContent,
  collapsedPreview,
  headerAccessory,
  children,
  className,
  rowClassName,
  contentClassName,
  contentLayoutClassName,
  leadingClassName,
  chevronClassName,
  titleClassName,
}: DisclosureRowProps) {
  const rowExpands = expandable && expandOnRowClick;
  // After its first expansion the content stays mounted: closing folds the wrapper (and that
  // fold animates) instead of unmounting, and a row never opened still renders nothing. A ref,
  // not state: the flag flips during the same render `open` does, so the content mounts with the
  // expansion rather than a frame later.
  const openedOnce = useRef(false);
  if (open) openedOnce.current = true;
  const toggleFromLeading = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onToggle();
  };
  const toggleFromKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!rowExpands || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    onToggle();
  };
  const collapsedLeading = previewChevron
    ? (
      <>
        <span className={css.iconIdle}>{icon}</span>
        <ChevronDownIcon className={cx(chevronClassName, css.chevronHover)} />
      </>
    )
    : icon;
  const leading = keepLeadingIcon ? icon : open ? <ChevronUpIcon className={chevronClassName} /> : collapsedLeading;

  return (
    <div className={cx(css.root, className)} data-open={open || undefined}>
      <div className={css.header} data-disclosure-header data-has-accessory={!!headerAccessory || undefined}>
        <div
          className={cx(css.row, rowClassName)}
          data-disclosure-row
          data-expandable={rowExpands || undefined}
          role={rowExpands ? 'button' : undefined}
          tabIndex={rowExpands ? 0 : undefined}
          aria-expanded={rowExpands ? open : undefined}
          onClick={rowExpands ? onToggle : undefined}
          onKeyDown={rowExpands ? toggleFromKeyboard : undefined}
        >
          {expandable && !rowExpands ? (
            <button
              type="button"
              className={cx(css.leading, leadingClassName)}
              aria-label={title}
              aria-expanded={open}
              onClick={toggleFromLeading}
            >
              {leading}
            </button>
          ) : (
            <span className={cx(css.leading, leadingClassName)}>
              {leading}
            </span>
          )}
          <TextShimmer active={running} className={contentClassName} contentClassName={contentLayoutClassName}>
            <TextShimmer className={cx(css.title, titleClassName)}>{title}</TextShimmer>
            {(keepContentWhenOpen || !open) && collapsedContent}
          </TextShimmer>
          {!open && collapsedPreview}
        </div>
        {headerAccessory}
      </div>
      {/* The folded body keeps its content mounted but inert: nothing inside it stays in focus
         order or the accessibility tree while closed. */}
      <div className={css.bodyWrap} data-open={open || undefined} inert={!open || undefined}>
        {openedOnce.current && <div className={css.bodyItem}>{children}</div>}
      </div>
    </div>
  );
});
