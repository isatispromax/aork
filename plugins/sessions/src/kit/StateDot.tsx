/** A tracked subject's state mark, after deepseek-harness ui-primitives `StateDot` (MIT). */
import css from './state-dot.module.css';
import { CheckIcon } from './icons.js';
import { cx } from './cx.js';

/** State semantic: green done / amber user-attention / tertiary-grey loading /
 * red error / neutral-grey idle for a tracked subject with nothing in progress. */
export type StateDotState = 'done' | 'warning' | 'ongoing' | 'error' | 'idle';

/** Pin the loader's CSS animations to document time zero. A CSS animation starts
 * when its element is inserted and restarts when the element is moved or shown
 * again, so loaders started at different moments rotate out of phase; one shared
 * start time keeps every visible loader in step. Mount pins the first start; the
 * element's own `animationstart` listener pins each restart. */
function syncSpinner(element: SVGSVGElement | null): void | (() => void) {
  if (element === null) return;
  const pin = (): void => {
    // A test DOM implements no Web Animations despite lib.dom's non-optional
    // typing; the optional call leaves that lane unsynced.
    for (const animation of (element as { getAnimations?: SVGSVGElement['getAnimations'] }).getAnimations?.({ subtree: true }) ?? []) animation.startTime = 0;
  };
  pin();
  element.addEventListener('animationstart', pin);
  return () => { element.removeEventListener('animationstart', pin); };
}

export interface StateDotProps {
  /** Which of `done`, `warning`, `ongoing`, `error`, or `idle` to show. */
  state: StateDotState;
  /** Outer diameter in px; defaults to 14 for ongoing and 10 for solid states. */
  size?: number | undefined;
  /** Extra class for layout placement. */
  className?: string | undefined;
  /** Compact dot by default; step uses a filled check or hollow pending circle. */
  appearance?: 'dot' | 'step';
}

/** Render a state dot. It is hidden from assistive technology: pair it with text. */
export function StateDot({ state, size, className, appearance = 'dot' }: StateDotProps) {
  const edge = size ?? (state === 'ongoing' ? 14 : 10);
  if (state === 'ongoing') {
    return (
      <svg ref={syncSpinner} className={cx(css.spinner, className)} data-state="ongoing" width={edge} height={edge} viewBox="0 0 24 24" aria-hidden="true">
        <g className={css.spinnerMotion}>
          <circle className={css.spinnerTrack} cx="12" cy="12" r="9.5" />
          <circle className={css.spinnerArc} cx="12" cy="12" r="9.5" />
        </g>
      </svg>
    );
  }
  return (
    <span className={cx(appearance === 'step' ? css.step : css.dot, className)} data-state={state} style={{ width: edge, height: edge }} aria-hidden="true">
      {appearance === 'step' && state === 'done' && <CheckIcon size={edge - 2} />}
    </span>
  );
}
