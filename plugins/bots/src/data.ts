import { useEffect, useMemo, useReducer, useState, useSyncExternalStore } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { CommandReceipt } from '@aork/sdk/durable';
import { openSessionAtEnd, WORKBENCH_OPEN_INSPECTOR } from '@aork/contracts/workbench';
import { readWorkbenchSelection } from '@aork/contracts/workspace';
import type { Bot, BotsOverview, Chat, Post } from './types.js';

type Snapshot = { data: BotsOverview | undefined; error: string };
const empty: Snapshot = { data: undefined, error: '' };
const stores = new WeakMap<UiRuntime, ReturnType<typeof createStore>>();

function createStore(runtime: UiRuntime) {
  let value = empty;
  let stop: ReturnType<UiRuntime['observeSnapshot']> | undefined;
  const readers = new Set<() => void>();
  function update(snapshot: Snapshot) {
    value = snapshot;
    for (const notify of readers) notify();
  }
  return {
    read: () => value,
    subscribe(notify: () => void) {
      readers.add(notify);
      stop ??= runtime.observeSnapshot<BotsOverview>('bots.overview', {}, {
        next: data => update({ data, error: '' }),
        error: err => update({ ...value, error: err.message }),
      }, { eventTypes: ['bots.changed', 'sessions.archived', 'sessions.restored', 'sessions.deleted', 'sessions.sessionChanged'] });
      return () => {
        readers.delete(notify);
        if (!readers.size) {
          void stop?.();
          stop = undefined;
          value = empty;
        }
      };
    },
  };
}

export function useBots(runtime: UiRuntime) {
  const store = useMemo(() => {
    const current = stores.get(runtime) ?? createStore(runtime);
    stores.set(runtime, current);
    return current;
  }, [runtime]);
  return useSyncExternalStore(store.subscribe, store.read, store.read);
}

type Thread = { groupId: string; posts?: Post[]; error: string };
export function usePosts(runtime: UiRuntime, groupId: string | undefined, jobs: BotsOverview['jobs'] | undefined) {
  const [thread, setThread] = useState<Thread>();
  const [revision, refresh] = useReducer(value => value + 1, 0);
  // Share the rail's event stream. Only changes to this group's jobs invalidate its transcript.
  const activity = jobs?.filter(job => job.groupId === groupId).map(job => job.id + job.status).join(',');
  useEffect(() => {
    if (!groupId) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    // Even if event delivery stalls, follow every outstanding recipient through completion.
    // Only the saved snapshot is retried. A failed read must never repeat bots.post.
    const read = async () => {
      try {
        const { snapshot: { posts } } = await runtime.snapshot<{ posts: Post[] }>('bots.posts', { groupId });
        if (!live) return;
        setThread({ groupId, posts, error: '' });
        if (posts.some(post => post.jobs.some(job =>
          job.status === 'pending' || job.status === 'starting' || job.status === 'running'))) {
          timer = setTimeout(read, 1500);
        }
      } catch (reason) {
        if (!live) return;
        const error = reason instanceof Error ? reason.message : '群聊刷新失败';
        setThread(current => ({ ...(current?.groupId === groupId && current), groupId, error }));
        timer = setTimeout(read, 3000);
      }
    };
    const resume = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    void read();
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
    };
  }, [runtime, groupId, activity, revision]);
  const current = thread?.groupId === groupId ? thread : undefined;
  return { posts: current?.posts, error: current?.error ?? '', refresh };
}

function subscribeHash(notify: () => void) {
  addEventListener('hashchange', notify);
  return () => removeEventListener('hashchange', notify);
}
function selectedSession() {
  const selection = readWorkbenchSelection(location.hash);
  return selection.creatingSession || new URLSearchParams(location.hash.slice(1)).has('page') ? null : selection.sessionId;
}
export function useSessionId() {
  return useSyncExternalStore(subscribeHash, selectedSession);
}

export async function command<T = void>(runtime: UiRuntime, name: string, payload: unknown, commandId: string = crypto.randomUUID()): Promise<T> {
  const receipt = await runtime.command<CommandReceipt<T>>(name, payload, commandId, { version: 1 });
  return receipt.result;
}

export function openBot(bot: Bot, chat?: Pick<Chat, 'sessionId' | 'workspaceId'>, showPanel = true) {
  const { workspaceId, sessionId } = chat ?? { workspaceId: bot.workspaceId, sessionId: bot.homeSessionId };
  openSessionAtEnd({ workspaceId, sessionId });
  // Wait for the new Session's dock to mount. No persistent URL key that can follow an unrelated Session.
  if (showPanel) requestAnimationFrame(() => requestAnimationFrame(() => {
    if (selectedSession() === sessionId) dispatchEvent(new CustomEvent(WORKBENCH_OPEN_INSPECTOR, {
      detail: { trigger: 'bot', content: bot.id }, cancelable: true,
    }));
  }));
}

export async function newChat(runtime: UiRuntime, bot: Bot) {
  const chat = await command<Chat>(runtime, 'bots.newChat', { id: bot.id });
  openBot(bot, chat);
}
