/** The composer card of the conversation, in the shape of deepseek-harness's InputBar: a text
 * surface that grows with its draft, and one toolbar row — the context the reader can add on the
 * left, the Agent type, mode and model and the one round primary control on the right. The same
 * card is the centred hero of a new Session and the docked footer of an existing one.
 * Ported from ui-conversation/src/client/skeleton/InputBar.tsx and InputBar.module.css (MIT,
 * Copyright (c) 2026 DeepSeek); its slot system and Lexical editor are replaced by a textarea. */
import { useEffect, useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { ArrowUpIcon, StopIcon } from './kit/index.js';
import css from './composer.module.css';

export interface ComposerPrimary {
  /** Sending shows progress where the arrow was; stop replaces send while a Turn runs and the draft is empty. */
  kind: 'send' | 'stop' | 'sending';
  /** The control's accessible name. */
  label: string;
  disabled: boolean;
  onClick(): void;
}
export interface ComposerProps {
  variant: 'hero' | 'docked';
  inputId: string;
  value: string;
  onChange(text: string): void;
  /** Enter without Shift, or the Send control. */
  onSubmit(): void;
  placeholder: string;
  /** The text surface's accessible name; the placeholder otherwise. */
  inputLabel?: string | undefined;
  /** The text surface takes no input. */
  locked?: boolean;
  maxLength?: number;
  /** Content above the text: the attachments of the draft. */
  accessories?: ReactNode;
  /** The toolbar's left group: the context the reader can add. */
  leading?: ReactNode;
  /** The toolbar's right group, before the primary control. */
  trailing?: ReactNode;
  primary: ComposerPrimary;
  /** Docked above the card: the queue, the task list, a card that took the composer over. */
  above?: ReactNode;
  /** A line under the card: what is happening, or why nothing can be sent. */
  under?: ReactNode;
  /** Without a Workspace the whole card is that picker's trigger rather than a composer. */
  trigger?: { label: string; onActivate(): void };
  /** A second Escape within half a second stops the running Turn. */
  onStop?: (() => void) | undefined;
  /** The text surface is focused when it mounts. */
  autoFocus?: boolean;
}

const MAX_DRAFT = 336;
export function Composer({ variant, inputId, value, onChange, onSubmit, placeholder, inputLabel, locked = false, maxLength, accessories, leading, trailing, primary, above, under, trigger, onStop, autoFocus }: ComposerProps) {
  const input = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const composingRecently = useRef(0);
  const escapeArmed = useRef(0);
  // A lock that lands under a focused caret blurs the textarea (a disabled element cannot hold
  // focus) — and Chromium fires no blur for a disable, so the caret's home is also tracked
  // across renders. When the lock ends the caret goes back to where the reader had it.
  const restoreFocus = useRef(false);
  const caretInInput = useRef(false);
  const lockedBefore = useRef(false);
  const focus = () => input.current?.focus({ preventScroll: true });
  useLayoutEffect(() => { const element = input.current; if (!element) return; element.style.height = 'auto'; element.style.height = `${Math.min(element.scrollHeight, MAX_DRAFT)}px`; }, [value, variant]);
  // The caret's home is recorded while the composer is idle; the render that ends a lock must
  // not overwrite it, because the disable has already moved the focus away by then.
  useLayoutEffect(() => { if (!locked && !trigger && !lockedBefore.current && input.current && !input.current.disabled) caretInInput.current = document.activeElement === input.current; lockedBefore.current = locked; });
  useEffect(() => { if (autoFocus && !trigger) { const frame = requestAnimationFrame(focus); return () => cancelAnimationFrame(frame); } }, [autoFocus, trigger]);
  useEffect(() => { if (!locked && !trigger && (restoreFocus.current || caretInInput.current && document.activeElement !== input.current)) { restoreFocus.current = false; caretInInput.current = false; focus(); } }, [locked, trigger]);
  function press(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    // IME 229 covers engines without isComposing; Safari can report a late closing keydown.
    const isComposing = composing.current || event.nativeEvent.isComposing || event.keyCode === 229 || Date.now() - composingRecently.current < 10;
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey || !event.shiftKey)) {
      event.preventDefault();
      if (isComposing || event.repeat) return;
      onSubmit();
      return;
    }
    if (event.key === 'Escape' && onStop && !isComposing) {
      const now = Date.now();
      if (now - escapeArmed.current < 500) { escapeArmed.current = 0; onStop(); }
      else escapeArmed.current = now;
    }
  }
  // A press on the card that is not on a control brings the caret back (dsh keeps typing seamless).
  function cardMouseDown(event: ReactMouseEvent<HTMLDivElement>) {
    if (locked || trigger || event.button !== 0 || event.defaultPrevented) return;
    const target = event.target;
    if (!(target instanceof Element) || !event.currentTarget.contains(target)) return;
    if (target.closest('button, a, input, select, textarea, [role="button"], [contenteditable], [tabindex]')) return;
    event.preventDefault();
    focus();
  }
  const sending = primary.kind === 'sending';
  return <div className={`${css.root} ${variant === 'hero' ? css.hero : css.docked}`} data-composer={variant} data-composer-card>
    {above && <div className={css.above}>{above}</div>}
    <div className={`${css.card}${trigger ? ` ${css.trigger}` : ''}`} tabIndex={trigger ? 0 : -1} role={trigger ? 'button' : undefined}
      aria-label={trigger?.label} onClick={trigger ? trigger.onActivate : undefined}
      onKeyDown={trigger ? event => { if ((event.key === 'Enter' || event.key === ' ') && event.target === event.currentTarget) { event.preventDefault(); trigger.onActivate(); } } : undefined}
      onMouseDown={cardMouseDown}>
      {accessories}
      <div className={css.scroll}><textarea ref={input} id={inputId} className={css.input} rows={1} value={value} maxLength={maxLength} disabled={locked || Boolean(trigger)}
        aria-label={trigger?.label ?? inputLabel ?? placeholder} placeholder={trigger ? trigger.label : placeholder} autoComplete="off"
        onChange={event => onChange(event.target.value)} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; composingRecently.current = Date.now(); }}
        onKeyDown={press} onBlur={event => { if (!event.relatedTarget && input.current?.disabled) restoreFocus.current = true; }} /></div>
      <div className={css.row}>
        <div className={css.tools}>{leading}</div>
        <div className={css.trailing}>{trailing}
          <button type="button" className={css.primary} aria-label={primary.label} title={primary.label} data-sending={sending ? '' : undefined} disabled={primary.disabled} onClick={primary.onClick}>
            {primary.kind === 'stop' ? <StopIcon size={16} /> : sending
              ? <svg className={css.spinner} viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.35" strokeWidth="2" /><path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
              : <ArrowUpIcon size={16} />}
          </button>
        </div>
      </div>
    </div>
    {under && <div className={css.dock} data-composer-dock>{under}</div>}
  </div>;
}

/** The round 32px control the attachment button and the primary control share (dsh `.add`). */
export function ComposerButton({ label, disabled, onClick, children, pressed }: { label: string; disabled?: boolean; onClick(): void; children: ReactNode; pressed?: boolean }) {
  return <button type="button" className={css.add} aria-label={label} title={label} aria-pressed={pressed} disabled={disabled} onClick={onClick}>{children}</button>;
}
