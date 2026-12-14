import { useMemo, useSyncExternalStore } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { workspaceOverviewSchema, type WorkspaceOverview } from '@aork/contracts/workspace';
import { pendingIndexSchema, type PendingIndex } from '@aork/contracts/interaction';
import { unreadPageSchema, type UnreadPage } from '@aork/contracts/workbench';
import { sessionsProjectionSchema, type SessionsProjection } from '@aork/contracts/session';

/** What every Session row reads: the Session projection, pending interactions, unread replies and
 * the Workspace list (group names). The two indexes are keyed by Session ID. */
export interface BrowserData {
  projection: SessionsProjection | undefined;
  pending: ReadonlyMap<string, PendingIndex['items'][number]>;
  unread: ReadonlyMap<string, UnreadPage['items'][number]>;
  workspaces: WorkspaceOverview | undefined;
  /** The Session projection's own failure; the rows stay drawn from the last good value. */
  error: string;
}

type Stop = () => void | Promise<void>;
interface Entry { snapshot: BrowserData; listeners: Set<() => void>; readers: number; stops: Stop[] }

const entries = new WeakMap<UiRuntime, Entry>();
const empty: BrowserData = { projection: undefined, pending: new Map(), unread: new Map(), workspaces: undefined, error: '' };

function entryOf(runtime: UiRuntime): Entry {
  let entry = entries.get(runtime);
  if (!entry) { entry = { snapshot: empty, listeners: new Set(), readers: 0, stops: [] }; entries.set(runtime, entry); }
  return entry;
}

/** A page is limited by requests or replies, not Sessions. Follow continuations once per
 * shared subscription, then replace the index atomically so rows never flicker between pages. */
function observeSessionIndex<Item extends { sessionId: string }>(
  runtime: UiRuntime, name: string, owner: string,
  parse: (value: unknown) => { items: Item[]; next?: string | undefined },
  publish: (index: Map<string, Item>) => void,
  prefer?: (item: Item) => boolean,
): Stop {
  let live = true;
  const stop = runtime.observeSnapshot(name, {}, {
    async next(value) {
      const index = new Map<string, Item>();
      let page = parse(value);
      while (live) {
        for (const item of page.items) {
          if (!index.has(item.sessionId) || prefer?.(item)) index.set(item.sessionId, item);
        }
        if (!page.next) { publish(index); return; }
        page = parse((await runtime.snapshot(name, { after: page.next })).snapshot);
      }
    },
    // Both sources are optional. Keep the last complete index through a failed refresh.
    error() { /* presentation only */ },
  }, { owners: [owner] });
  return () => { live = false; return stop(); };
}

/** The four sources every Session row reads. The Workspace browser mounts a rows view per group;
 * without one shared subscription set each would poll the same snapshots on its own. */
function start(runtime: UiRuntime, entry: Entry): void {
  const set = (patch: Partial<BrowserData>) => { entry.snapshot = { ...entry.snapshot, ...patch }; for (const listener of entry.listeners) listener(); };
  entry.stops = [
    runtime.observeSnapshot<SessionsProjection>('sessions.overview', {}, {
      next(value) { set({ projection: sessionsProjectionSchema.parse(value), error: '' }); },
      error(failure) { set({ error: failure.message }); },
    }, { owners: ['sessions'] }),
    // Prefer authorization over a concurrent question regardless of request ID order.
    observeSessionIndex(runtime, 'interactions.pendingIndex', 'interactions', pendingIndexSchema.parse,
      pending => set({ pending }), item => item.kind === 'permission'),
    // The default order is oldest first, which is also the reply a click must reveal.
    observeSessionIndex(runtime, 'workbench.unread', 'workbench', unreadPageSchema.parse, unread => set({ unread })),
    runtime.subscribe<WorkspaceOverview>('workspace.overview', {
      next(value) { set({ workspaces: workspaceOverviewSchema.parse(value) }); },
      // The Workspace browser reports its own list failures.
      error() { /* presentation only */ },
    }, { intervalMs: 1000 }),
  ];
}

function subscribe(runtime: UiRuntime, listener: () => void): () => void {
  const entry = entryOf(runtime);
  entry.readers += 1;
  entry.listeners.add(listener);
  // The set starts with the first reader and stops when the last one leaves.
  if (entry.stops.length === 0) start(runtime, entry);
  return () => {
    entry.listeners.delete(listener);
    entry.readers -= 1;
    if (entry.readers === 0) { for (const stop of entry.stops.splice(0)) void stop(); entry.snapshot = empty; }
  };
}

/** The shared browser data of one runtime; its readers re-render on every snapshot. */
export function useBrowserData(runtime: UiRuntime): BrowserData {
  // Stable per runtime: a fresh subscribe or snapshot function every render would resubscribe after
  // every snapshot and the rows would never keep one.
  const { subscribeTo, read } = useMemo(() => ({ subscribeTo: (listener: () => void) => subscribe(runtime, listener), read: () => entryOf(runtime).snapshot }), [runtime]);
  return useSyncExternalStore(subscribeTo, read, read);
}
