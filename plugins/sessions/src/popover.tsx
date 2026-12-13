/** A small anchored panel above (or below) its trigger: the menu material of the chip menus with
 * free content inside. Used for the composer's "＋" panel, which holds a file picker and lists
 * rather than menu rows. Presentation only; Escape, an outside press or Tab leaving it dismiss. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import css from './popover.module.css';

const MARGIN = 8;
const GAP = 4;
export function Popover({ open, onOpenChange, anchor, side = 'top', align = 'start', label, className, children }: {
  open: boolean;
  onOpenChange(open: boolean): void;
  anchor: RefObject<HTMLElement | null>;
  side?: 'top' | 'bottom';
  align?: 'start' | 'end';
  label: string;
  className?: string | undefined;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<CSSProperties>();
  const placed = () => {
    const trigger = anchor.current; const node = panel.current;
    if (!trigger || !node) return;
    const rect = trigger.getBoundingClientRect();
    const width = node.offsetWidth; const height = node.offsetHeight;
    const left = align === 'end' ? rect.right - width : rect.left;
    const above = side === 'top' && rect.top - GAP - height >= MARGIN;
    setPosition({
      position: 'fixed',
      left: Math.max(MARGIN, Math.min(left, window.innerWidth - width - MARGIN)),
      top: Math.max(MARGIN, Math.min(above ? rect.top - GAP - height : rect.bottom + GAP, window.innerHeight - height - MARGIN)),
    });
  };
  useLayoutEffect(() => { if (open) placed(); // eslint-disable-line react-hooks/exhaustive-deps
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const update = () => placed();
    // Live lists can grow or fold without a scroll or a window resize.
    const observer = new ResizeObserver(update);
    if (panel.current) observer.observe(panel.current);
    window.addEventListener('resize', update); window.addEventListener('scroll', update, true);
    const outside = (event: PointerEvent) => { const target = event.target; if (target instanceof Node && !panel.current?.contains(target) && !anchor.current?.contains(target)) onOpenChange(false); };
    document.addEventListener('pointerdown', outside, true);
    return () => { observer.disconnect(); window.removeEventListener('resize', update); window.removeEventListener('scroll', update, true); document.removeEventListener('pointerdown', outside, true); };
  }, [open, anchor, onOpenChange, side, align]);
  useEffect(() => { if (open) panel.current?.querySelector<HTMLElement>('input, button, select, textarea, [tabindex="0"]')?.focus({ preventScroll: true }); }, [open]);
  if (!open) return null;
  return createPortal(<div ref={panel} role="dialog" aria-label={label} className={`${css.panel}${className ? ` ${className}` : ''}`} style={position ?? { position: 'fixed', visibility: 'hidden', top: 0, left: 0 }}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onOpenChange(false); anchor.current?.focus({ preventScroll: true }); }
      if (event.key !== 'Tab') return;
      const items = [...event.currentTarget.querySelectorAll<HTMLElement>('input, button, select, textarea, a[href], [tabindex="0"]')].filter(item => !item.hasAttribute('disabled') && item.getClientRects().length > 0);
      const first = items[0]; const last = items.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !event.currentTarget.contains(document.activeElement))) { event.preventDefault(); first?.focus(); }
    }}>{children}</div>, document.body);
}
