import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import css from './reasoning-slider.module.css';

const RANGE_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);

export function ReasoningSlider({ name, choices, value, disabled, onChange }: {
  name: string;
  choices: readonly { value: string; name: string }[];
  value: string;
  disabled: boolean;
  onChange(value: string): void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const pointer = useRef<number | null>(null);
  const [preview, setPreview] = useState<string>();
  const active = choices.findIndex(choice => choice.value === (preview ?? value));
  const index = active < 0 ? Math.max(0, choices.findIndex(choice => choice.value === value)) : active;
  const currentName = choices[index]?.name ?? value;

  function commit(nextIndex: number) {
    const choice = choices[nextIndex];
    if (disabled || !choice || choice.value === value) {
      setPreview(undefined);
      return;
    }
    setPreview(choice.value);
    onChange(choice.value);
  }

  const commitPointer = useEffectEvent((pointerId: number) => {
    if (pointer.current !== pointerId) return;
    pointer.current = null;
    commit(input.current?.valueAsNumber ?? -1);
  });

  useEffect(() => {
    function release(event: PointerEvent) {
      commitPointer(event.pointerId);
    }
    function cancel() {
      if (pointer.current === null) return;
      pointer.current = null;
      setPreview(undefined);
    }
    function cancelPointer(event: PointerEvent) {
      if (event.pointerId === pointer.current) cancel();
    }
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', cancelPointer, true);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', cancelPointer, true);
      window.removeEventListener('blur', cancel);
    };
  }, []);

  // Hold the preview through a configuration command, then show what the Agent acknowledged.
  useEffect(() => {
    if (disabled && pointer.current !== null) {
      pointer.current = null;
      setPreview(undefined);
    } else if (!disabled && pointer.current === null && preview !== undefined) {
      setPreview(undefined);
    }
  }, [disabled, preview]);

  if (!choices.length) return null;
  return <div className={css.section}>
    <div className={css.heading}>
      <span>{name}</span>
      <span key={choices[index]?.value} className={css.value}>{currentName}</span>
    </div>
    {choices.length > 1 && <div className={css.control} data-disabled={disabled || undefined}
      style={{ '--reasoning-progress': index / (choices.length - 1) } as CSSProperties}>
      <div className={css.visual} aria-hidden="true">
        <div className={css.track}>
          <div className={css.fill} data-max={index === choices.length - 1 || undefined} />
        </div>
        {choices.length <= 12 && <div className={css.stops}>
          {choices.map((choice, stop) => <span key={choice.value} data-passed={stop <= index || undefined} />)}
        </div>}
        <div className={css.thumb} />
      </div>
      <input ref={input} className={css.input} type="range" min={0} max={choices.length - 1} step={1} value={index}
        aria-label={name} aria-valuetext={currentName} aria-disabled={disabled || undefined}
        onPointerDown={event => {
          if (disabled || pointer.current !== null) { event.preventDefault(); return; }
          if (event.button === 0) pointer.current = event.pointerId;
        }}
        onKeyDown={event => { if (disabled && RANGE_KEYS.has(event.key)) event.preventDefault(); }}
        onChange={event => {
          const next = event.currentTarget.valueAsNumber;
          if (disabled) return;
          if (pointer.current === null) commit(next);
          else setPreview(choices[next]?.value);
        }} />
    </div>}
  </div>;
}
