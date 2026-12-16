import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { PendingIndex } from '@aork/contracts/interaction';
import type { UiRuntime } from '@aork/sdk/client';
import { command } from './data.js';
import css from './panel.module.css';

const paths = {
  files: 'M3 5h7l2 2h9v12H3z M3 10h18',
  items: 'M8 5h12M8 12h12M8 19h12M3 5l1 1 2-3M3 12l1 1 2-3M3 19l1 1 2-3',
  connectors: 'M7 3v5m7-5v5M4 8h13v3a6.5 6.5 0 0 1-13 0zM10.5 18v1q0 3 3 3h7',
  home: 'M3 10 12 3l9 7v10H15v-7H9v7H3z',
  chat: 'M3 4h14v11H9l-5 4v-4H3z M20 9h1v11l-4-3h-5',
  clock: 'M20.5 12a8.5 8.5 0 1 1-17 0 8.5 8.5 0 1 1 17 0 M12 7v5l3 2',
  memory: 'M5 4q4-1.6 7 1 3-2.6 9-1v15q-6-1-9 1-3-2-9-1V4z M12 5v15',
  settings: 'M4 6h3m4 0h9M4 12h10m4 0h2M4 18h3m4 0h9 M7 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M14 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M7 18a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
  plus: 'M5 12h14M12 5v14',
  chevron: 'm9 6 6 6-6 6',
  run: 'M6 4v16l13-8z',
  pause: 'M8 5v14m8-14v14',
  edit: 'M5 15 16 4l4 4L9 19l-5 1z M14 6l4 4',
  bin: 'M3 6h18 M9 6V3h6v3 M6 6l1 15h10l1-15 M10 10v7m4-7v7',
  check: 'm5 12 4 4L19 6',
};
export function Icon({ name, size = 16 }: { name: keyof typeof paths; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

export function IconButton({ label, icon, disabled, onClick }: {
  label: string; icon: keyof typeof paths; disabled?: boolean; onClick(): void;
}) {
  return <button type="button" className={css.icon} aria-label={label} title={label} onClick={onClick} disabled={disabled}>
    <Icon name={icon} />
  </button>;
}

export function Fold({ title, count, action, children }: {
  title: string; count: number; action?: ReactNode; children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const id = useId();
  return <section className={css.fold}>
    <header>
      <button type="button" className={css.foldButton} aria-expanded={open} aria-controls={id} aria-label={(open ? '折叠' : '展开') + title} onClick={() => setOpen(!open)}>
        <Icon name="chevron" size={13} />{title}{!open && <span>{count}</span>}
      </button>
      {action}
    </header>
    <div id={id} hidden={!open}>{children}</div>
  </section>;
}

const formatter = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
export function stamp(iso: string) {
  return formatter.format(new Date(iso));
}

/** Ignore a second click until the first submission has settled. Keep validation errors by their controls. */
export function useAction() {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  async function run(action: () => Promise<unknown>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '操作未完成，请重试。');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return { busy, run, error, clearError: () => setError('') };
}

/** The index is paged before filtering by Bot or group. Walk its continuations to avoid hiding requests. */
export function usePending(runtime: UiRuntime) {
  const [requests, setRequests] = useState<PendingIndex['items']>([]);
  const [pendingError, setPendingError] = useState(false);
  useEffect(() => {
    if (!runtime.bootstrap.plugins.some(plugin => plugin.id === 'interactions')) return;
    let live = true;
    const stop = runtime.observeSnapshot<PendingIndex>('interactions.pendingIndex', {}, {
      async next(page) {
        const items = [...page.items];
        while (live && page.next) {
          page = (await runtime.snapshot<PendingIndex>('interactions.pendingIndex', { after: page.next })).snapshot;
          items.push(...page.items);
        }
        if (live) { setRequests(items); setPendingError(false); }
      },
      error() { if (live) setPendingError(true); },
    }, { owners: ['interactions'] });
    return () => { live = false; void stop(); };
  }, [runtime]);
  return { requests, pendingError };
}

/** Retrying an unchanged submission after a lost response must replay its receipt instead of waking Bots twice. */
export function useSubmit(runtime: UiRuntime) {
  const attempt = useRef<{ key: string; id: string } | null>(null);
  return async function submit<T = void>(name: string, payload: unknown) {
    const key = JSON.stringify([name, payload]);
    if (attempt.current?.key !== key) attempt.current = { key, id: crypto.randomUUID() };
    const result = await command<T>(runtime, name, payload, attempt.current.id);
    attempt.current = null;
    return result;
  };
}
