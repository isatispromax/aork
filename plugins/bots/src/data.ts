import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { CommandReceipt } from '@aork/sdk/durable';
import { openSessionAtEnd, WORKBENCH_OPEN_INSPECTOR } from '@aork/contracts/workbench';
import { readWorkbenchSelection } from '@aork/contracts/workspace';
import type { Bot, BotsOverview, Chat } from './types.js';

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
      }, { eventTypes: ['bots.changed', 'workspace.filesChanged', 'sessions.archived', 'sessions.restored', 'sessions.deleted', 'sessions.sessionChanged'] });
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

export type BotShortcut = 'memory' | 'files' | 'connectors';
// An inspector may already be mounted, or may mount after the workbench changes Session.
// Consume the request only in the matching tab and never persist it in history.
const panelListeners = new Set<() => void>();
let shortcut: { botId: string; sessionId: string; page: BotShortcut } | undefined;

export function useBotShortcut(botId: string, sessionId: string | null, select: (page: BotShortcut) => void) {
  useEffect(() => {
    function receive() {
      if (shortcut?.botId !== botId || shortcut.sessionId !== sessionId || selectedSession() !== sessionId) return;
      select(shortcut.page);
      shortcut = undefined;
    }
    panelListeners.add(receive);
    receive();
    return () => { panelListeners.delete(receive); };
  }, [botId, sessionId, select]);
}

export async function command<T = void>(runtime: UiRuntime, name: string, payload: unknown, commandId: string = crypto.randomUUID()): Promise<T> {
  const receipt = await runtime.command<CommandReceipt<T>>(name, payload, commandId, { version: 1 });
  return receipt.result;
}

export function openBot(bot: Bot, chat?: Pick<Chat, 'sessionId' | 'workspaceId'>, showPanel: boolean | BotShortcut = true) {
  const { workspaceId, sessionId } = chat ?? { workspaceId: bot.workspaceId, sessionId: bot.homeSessionId };
  shortcut = typeof showPanel === 'string' ? { botId: bot.id, sessionId, page: showPanel } : undefined;
  openSessionAtEnd({ workspaceId, sessionId });
  // Wait for the new Session's dock to mount. No persistent URL key that can follow an unrelated Session.
  if (showPanel) requestAnimationFrame(() => requestAnimationFrame(() => {
    if (selectedSession() === sessionId) dispatchEvent(new CustomEvent(WORKBENCH_OPEN_INSPECTOR, {
      detail: { trigger: 'bot', content: bot.id }, cancelable: true,
    }));
    if (shortcut) for (const receive of panelListeners) receive();
  }));
}

export async function newChat(runtime: UiRuntime, bot: Bot, agent?: { profileId: string } | { providerId: string }) {
  const chat = await command<Chat>(runtime, 'bots.newChat', { id: bot.id, ...agent });
  openBot(bot, chat);
}
