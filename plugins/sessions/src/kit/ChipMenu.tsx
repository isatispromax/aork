/** An anchored dropdown in the visual form of deepseek-harness's Menu, MenuRow and MenuGroup
 * (ui-primitives) and of the composer chips it anchors — HeroShell `.workspace`, AgentPresetSeat
 * `.seat`, PermissionSelect's trigger (MIT) — without its framework: one trigger chip, and a list
 * portaled to the body and placed by the trigger's box. */
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { JSX } from 'react';
import { createPortal } from 'react-dom';
import css from './chip-menu.module.css';
import { CheckIcon, ChevronDownIcon, SearchIcon } from './icons.js';
import { cx } from './cx.js';

export interface ChipMenuItem {
  id: string;
  label: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
  /** Why the row cannot be activated: the row's title, for a pointer or a screen reader. */
  disabledReason?: string;
  /** Content after the text: a shortcut, a badge, an action's label. */
  trailing?: ReactNode;
  /** The menu stays open after the row is activated. */
  keepOpen?: boolean;
  onSelect?(): void;
}

export interface ChipMenuSection {
  /** A non-interactive line above the rows; a section without one has none. */
  heading?: string | undefined;
  items: ChipMenuItem[];
}

export interface ChipMenuProps {
  /** Accessible name of the trigger button. */
  label: string;
  /** The chip's visible content (icon + text), rendered inside the trigger. */
  trigger: ReactNode;
  /** A leading glyph shown before the trigger content, hidden from assistive technology. */
  icon?: ReactNode | undefined;
  open: boolean;
  onOpenChange(open: boolean): void;
  sections: readonly ChipMenuSection[];
  /** Rows pinned below a hairline under the scrolling list. */
  footer?: readonly ChipMenuItem[] | undefined;
  /** Interactive controls after the menu. The popover is exposed as a dialog when supplied. */
  afterRows?: ReactNode;
  /** When set, items render as menuitemradio and this id shows a trailing check. */
  selectedId?: string | undefined;
  /** A search field above the rows; the owner filters `sections` itself. */
  search?: { value: string; onChange(value: string): void; placeholder: string; label: string } | undefined;
  /** Rows shown under an empty list after filtering. */
  emptyText?: string | undefined;
  align?: 'start' | 'end' | undefined;
  /** The side of the trigger the list opens on; a side without room gives way to the other. */
  side?: 'top' | 'bottom' | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
  listClassName?: string | undefined;
  triggerClassName?: string | undefined;
  /** Extra attributes for the trigger button (data-* hooks, titles). */
  triggerAttributes?: Record<string, string> | undefined;
  /** Something of the chip's own is still on its way; announced on the trigger as aria-busy. */
  ariaBusy?: boolean | undefined;
  /** The same, as it is written on an element: `aria-busy={busy}` reaches the trigger too. */
  'aria-busy'?: boolean | undefined;
}

/** The margin the list keeps from the viewport's edges, and its gap from the trigger. */
const MARGIN = 8;
const GAP = 4;

const hasIcon = (item: ChipMenuItem): boolean => item.icon !== undefined;

/** Render one trigger chip and, while open, its list. */
export function ChipMenu({
  label, trigger, icon, open, onOpenChange, sections, footer, afterRows, selectedId, search, emptyText,
  align = 'start', side = 'bottom', disabled = false, className, listClassName, triggerClassName, triggerAttributes,
  ariaBusy, 'aria-busy': ariaBusyAttribute,
}: ChipMenuProps): JSX.Element {
  const rootRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const menuId = useId();
  const dialogId = afterRows ? `${menuId}-dialog` : undefined;
  const headingBase = useId();
  /** Where the arrow walk last put focus: the resume point when focus has left the rows. */
  const walk = useRef<number | null>(null);
  /** The press that opened the menu came from a pointer: no focus moves into the list. */
  const pressed = useRef(false);
  /** A composition in the search box, and the Enter that may follow its end: neither is a choice. */
  const composing = useRef(false);
  const composed = useRef(false);
  const latest = useRef(onOpenChange);
  latest.current = onOpenChange;
  const shown = useRef(open);
  shown.current = open;
  const [position, setPosition] = useState<CSSProperties | undefined>();

  /** The rows in reading order: each section's, then the footer's. */
  const rows = (): HTMLButtonElement[] => [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"], [role="menuitemradio"]') ?? [])];
  /** The rows the keyboard may land on. */
  const enabled = (): HTMLButtonElement[] => rows().filter((row) => row.getAttribute('aria-disabled') !== 'true');
  const firstControl = () => searchRef.current ?? enabled()[0]
    ?? listRef.current?.querySelector<HTMLInputElement>('input[type="range"]');

  /** Put the list GAP below (or above) the trigger, flush with its start (or end) edge, inside the
   * viewport's margin, and no narrower than the trigger. */
  const place = (): void => {
    const anchor = triggerRef.current;
    const list = listRef.current;
    if (anchor === null || list === null) return;
    const box = anchor.getBoundingClientRect();
    const minWidth = `max(180px, ${Math.ceil(box.width)}px)`;
    list.style.minWidth = minWidth;
    const width = list.offsetWidth;
    const height = list.offsetHeight;
    // [below, above]: what each side has between the trigger and the margin.
    const room: [below: number, above: number] = [window.innerHeight - MARGIN - (box.bottom + GAP), box.top - GAP - MARGIN];
    const flip = side === 'top' ? room[1] < height && room[0] > room[1] : room[0] < height && room[1] > room[0];
    const y = (side === 'top') !== flip ? box.top - GAP - height : box.bottom + GAP;
    const x = align === 'end' ? box.right - width : box.left;
    const next: CSSProperties = {
      position: 'fixed',
      left: Math.max(MARGIN, Math.min(x, window.innerWidth - width - MARGIN)),
      top: Math.max(MARGIN, Math.min(y, window.innerHeight - height - MARGIN)),
      minWidth,
    };
    // A scroll or resize that moves nothing re-renders nothing.
    setPosition((previous) => previous !== undefined
      && previous.left === next.left && previous.top === next.top && previous.minWidth === next.minWidth ? previous : next);
  };

  useLayoutEffect(() => {
    if (!open) return undefined;
    place();
    window.addEventListener('resize', place);
    // Capture: the trigger may sit in a scroller that stops the event.
    window.addEventListener('scroll', place, true);
    // Rows come and go with the owner's filtering; the card follows its own height.
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place);
    if (listRef.current !== null) observer?.observe(listRef.current);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      observer?.disconnect();
    };
  }, [open, align, side]);

  // A reopening starts unplaced rather than at where the trigger used to be.
  useEffect(() => {
    if (!open) setPosition(undefined);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    walk.current = null;
    // A keyboard that opened the menu on the trigger enters it: the search box, else the first row.
    // A pointer leaves focus where it is, and so does an opening that came from elsewhere.
    const byPointer = pressed.current;
    pressed.current = false;
    if (byPointer || document.activeElement !== triggerRef.current) return;
    (firstControl() ?? (dialogId ? listRef.current : null))?.focus({ preventScroll: true });
  }, [open]);

  /** Hand the keyboard back to the trigger when it would otherwise fall to the page: the rows unmount
   * with the list. A focus the owner moved somewhere else is left where it is. */
  const refocusIfOrphaned = (): void => {
    if (!shown.current) return;
    window.setTimeout(() => {
      if (shown.current) return;
      const active = document.activeElement;
      if (active === null || active === document.body || listRef.current?.contains(active) === true) triggerRef.current?.focus({ preventScroll: true });
    }, 0);
  };

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      // The portaled list is outside the trigger's subtree; both count as inside.
      if (!(target instanceof Node) || rootRef.current?.contains(target) || listRef.current?.contains(target)) return;
      latest.current(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      const list = listRef.current;
      const anchor = triggerRef.current;
      if (list === null || anchor === null || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.ctrlKey || event.altKey || event.metaKey) return;
      const focused = document.activeElement;
      const inside = list.contains(focused);
      if (event.key === 'Escape') {
        // Nothing under the menu handles the key that closed it.
        event.preventDefault();
        event.stopPropagation();
        // A keyboard inside comes back to the trigger; one that was elsewhere stays there.
        if (inside || focused === anchor) anchor.focus({ preventScroll: true });
        latest.current(false);
        return;
      }
      // The menu owns a keyboard on its trigger or inside its list, and only there.
      if (!inside && focused !== anchor) return;
      const inSearch = focused === searchRef.current;
      if (inSearch && event.key === 'Enter' && !event.shiftKey) {
        // Some engines report the Enter that ends a composition after compositionend.
        if (composing.current || composed.current) { composed.current = false; return; }
        event.preventDefault();
        if (!event.repeat) enabled()[0]?.click();
        return;
      }
      if (event.key === 'Tab') {
        if (focused === anchor) {
          // Tab enters the list from the trigger; Shift+Tab leaves, as from any button.
          if (event.shiftKey) { latest.current(false); return; }
          const first = firstControl();
          if (first == null) { latest.current(false); return; }
          event.preventDefault();
          first.focus({ preventScroll: true });
          return;
        }
        // Leaving the list at either end closes it. Not prevented: the browser carries the focus on
        // from the trigger, past the list.
        const focusable = [...list.querySelectorAll<HTMLElement>('button, input, [href], [tabindex]:not([tabindex="-1"])')];
        if (focused === list || (!event.shiftKey && focused === focusable.at(-1)) || (event.shiftKey && focused === focusable[0])) {
          anchor.focus({ preventScroll: true });
          latest.current(false);
        }
        return;
      }
      // The range owns its directional and endpoint keys.
      if (focused instanceof HTMLInputElement && focused.type === 'range') return;
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return;
      // Home and End in the search box move its caret.
      if (inSearch && (event.key === 'Home' || event.key === 'End')) return;
      const reachable = enabled();
      if (reachable.length === 0) return;
      const at = reachable.indexOf(focused as HTMLButtonElement);
      // From off the rows a step enters at the end it comes from, or resumes where it last left.
      const from = at >= 0 ? at : inSearch ? null : walk.current;
      const target = event.key === 'Home' ? 0 : event.key === 'End' ? reachable.length - 1
        : from === null ? (event.key === 'ArrowDown' ? 0 : reachable.length - 1)
          : (from + (event.key === 'ArrowDown' ? 1 : -1) + reachable.length) % reachable.length;
      event.preventDefault();
      walk.current = target;
      reachable[target]?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const choose = (item: ChipMenuItem): void => {
    if (item.disabled) return;
    item.onSelect?.();
    if (!item.keepOpen) { latest.current(false); refocusIfOrphaned(); }
  };

  const radio = selectedId !== undefined;
  const row = (item: ChipMenuItem, columns: boolean): JSX.Element => {
    const selected = radio && item.id === selectedId;
    return (
      <button key={item.id} type="button" role={radio ? 'menuitemradio' : 'menuitem'} className={css.row}
        aria-disabled={item.disabled ? true : undefined} aria-checked={radio ? selected : undefined}
        title={item.disabled ? item.disabledReason : undefined} onClick={() => choose(item)}>
        {columns && <span className={css.rowIcon} aria-hidden="true">{item.icon}</span>}
        <span className={css.rowText}>
          <span>{item.label}</span>
          {item.description !== undefined && <span className={css.rowDescription}>{item.description}</span>}
        </span>
        {item.trailing !== undefined && <span className={css.rowTrailing}>{item.trailing}</span>}
        {selected && <CheckIcon className={css.rowCheck} />}
      </button>
    );
  };
  const query = search;
  const empty = sections.every((section) => section.items.length === 0);
  const pinned = footer !== undefined && footer.length > 0 ? footer : undefined;
  const expanded = open && !disabled;
  const list = expanded && createPortal(
    <div ref={listRef} className={cx(css.list, listClassName)} id={dialogId} role={dialogId ? 'dialog' : undefined}
      aria-label={dialogId ? label : undefined} tabIndex={dialogId ? -1 : undefined}
      style={position ?? { position: 'fixed', visibility: 'hidden', top: 0, left: 0 }}>
      {query !== undefined && (
        <div className={css.search}>
          <SearchIcon size={14} className={css.searchIcon} />
          <input ref={searchRef} className={css.searchInput} type="text" role="searchbox" aria-label={query.label} placeholder={query.placeholder} value={query.value} autoComplete="off"
            onChange={(event) => query.onChange(event.currentTarget.value)}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; composed.current = true; }}
            onKeyUp={() => { composed.current = false; }} />
        </div>
      )}
      {(!dialogId || !empty || emptyText !== undefined || pinned) && <div id={menuId} className={css.rows} role="menu" aria-label={label}>
        <div className={css.viewport} role="presentation">
          {sections.map((section, index) => (
            <div key={index} role="group" className={css.group} aria-labelledby={section.heading === undefined ? undefined : `${headingBase}-${index}`}>
              {section.heading !== undefined && <div id={`${headingBase}-${index}`} className={css.heading} role="presentation">{section.heading}</div>}
              {section.items.map((item) => row(item, section.items.some(hasIcon)))}
            </div>
          ))}
          {empty && emptyText !== undefined && <div role="status" className={css.empty}>{emptyText}</div>}
        </div>
        {pinned !== undefined && <div className={css.footer} role="group">{pinned.map((item) => row(item, pinned.some(hasIcon)))}</div>}
      </div>}
      {afterRows}
    </div>,
    document.body,
  );

  return (
    <span ref={rootRef} className={cx(css.root, className)}>
      <button
        ref={triggerRef}
        type="button"
        className={cx(css.trigger, triggerClassName)}
        aria-haspopup={dialogId ? 'dialog' : 'menu'}
        aria-expanded={expanded}
        aria-controls={expanded ? dialogId ?? menuId : undefined}
        aria-label={label}
        aria-busy={ariaBusy ?? ariaBusyAttribute}
        disabled={disabled}
        {...triggerAttributes}
        onPointerDown={() => { pressed.current = true; }}
        // A cancelled press is followed by no click; pointerleave is not used, as for touch it
        // precedes the click.
        onPointerCancel={() => { pressed.current = false; }}
        onClick={() => {
          if (triggerAttributes?.['aria-disabled'] === 'true') return;
          if (open) pressed.current = false;
          latest.current(!open);
        }}
      >
        {icon !== undefined && <span className={css.triggerIcon} aria-hidden="true">{icon}</span>}
        <span className={css.label}>{trigger}</span>
        <ChevronDownIcon size={12} className={cx(css.chevron, expanded && css.chevronOpen)} />
      </button>
      {list}
    </span>
  );
}
