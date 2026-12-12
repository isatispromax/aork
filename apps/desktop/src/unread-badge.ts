import type { HostSource } from './host-source.js';
import type { ShellLog } from './log.js';

const retryDelaysMs = [250, 1_000, 3_000];

async function fetchUnreadCount(source: HostSource, signal: AbortSignal): Promise<number> {
  const response = await fetch(new URL('/api/queries/workbench.unread', source.origin), {
    headers: { Cookie: source.cookie },
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  if ([401, 403, 404].includes(response.status)) return 0;
  if (!response.ok) throw new Error(`The Host answered the unread query with ${response.status}.`);
  const result = await response.json() as { count?: unknown } | null;
  const count = result?.count;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
    throw new Error('The Host reported no valid unread count.');
  }
  return count;
}

/** Reflect the authenticated Host's unread projection in the Dock. */
export function createUnreadBadge({ source, log, setCount }: {
  source: HostSource;
  log: ShellLog;
  setCount(count: number): void;
}) {
  const lifetime = new AbortController();
  let count = 0;
  let pending = false;
  let refreshing = false;
  let retries = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  function update(next: number) {
    if (count === next) return;
    count = next;
    setCount(next);
  }

  function clearRetry() {
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    retryTimer = undefined;
  }

  function queueRefresh() {
    pending = true;
    if (refreshing) return;
    refreshing = true;
    queueMicrotask(() => { void readPending(); });
  }

  function scheduleRetry() {
    const delay = retryDelaysMs[retries];
    if (delay === undefined) return;
    retries++;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      queueRefresh();
    }, delay);
    retryTimer.unref?.();
  }

  async function readPending() {
    try {
      while (pending && !lifetime.signal.aborted) {
        pending = false;
        try {
          const next = await fetchUnreadCount(source, lifetime.signal);
          if (!pending && !lifetime.signal.aborted) update(next);
        } catch (error) {
          if (!lifetime.signal.aborted) {
            log.write('shell.unreadBadge.failed', { message: error instanceof Error ? error.message : String(error) });
            if (!pending) scheduleRetry();
          }
        }
      }
    } finally {
      refreshing = false;
    }
  }

  return {
    refresh() {
      if (lifetime.signal.aborted) return;
      clearRetry();
      retries = 0;
      queueRefresh();
    },
    stop() {
      lifetime.abort();
      clearRetry();
      update(0);
    },
  };
}
