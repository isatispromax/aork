/** A read-only capsule badge, after deepseek-harness ui-primitives `Tag` (MIT). A tag takes no
 * `onClick` and no `active`, and carries no copy of its own. */
import type { ReactNode } from 'react';
import css from './tag.module.css';
import { cx } from './cx.js';

/** Palette selector; each tone names one shipped appearance. */
export type TagTone =
  /** Hairline outline on tertiary text: the read-only default. */
  | 'outline'
  /** Inverted fill: one tag per group that names the current selection. */
  | 'solid'
  /** Soft gray fill: a neutral fact with no status meaning. */
  | 'neutral'
  /** Text only, no fill: a fact stated more quietly than `neutral`. */
  | 'quiet'
  /** Tinted green: a healthy or enabled state. */
  | 'success'
  /** Tinted blue: informational classification, not health. */
  | 'info'
  /** Tinted amber: attention needed, not yet a failure. */
  | 'warning'
  /** Tinted red: a failure. */
  | 'danger';

export interface TagProps {
  /** Which palette to use (default `outline`). */
  tone?: TagTone;
  /** Extra class for layout placement. */
  className?: string | undefined;
  /** The label, owned by the render site. */
  children?: ReactNode;
}

/** Render a read-only tag. */
export function Tag({ tone = 'outline', className, children }: TagProps) {
  return <span className={cx(css.tag, className)} data-tone={tone}>{children}</span>;
}
