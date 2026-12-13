import { useSyncExternalStore } from 'react';
import type { Followup } from '@aork/contracts/session';

export type FollowupMode = 'queue' | 'guide';
export type Delivery = 'queue' | Followup['delivery'];
export const deliveryLabels: Record<Delivery, string> = {
  queue: '加入队列', guide: '引导当前任务', startNow: '立即发送',
};

export function followupActions(mode: FollowupMode, supportsGuide: boolean) {
  const guide = mode === 'guide' && supportsGuide;
  return { primary: guide ? 'guide' : 'queue', modified: guide ? 'queue' : 'startNow' } as const;
}

const changed = 'aork:followup-mode';
const memory = new Map<string, FollowupMode>();
function subscribe(notify: () => void) {
  window.addEventListener(changed, notify);
  window.addEventListener('storage', notify);
  return () => {
    window.removeEventListener(changed, notify);
    window.removeEventListener('storage', notify);
  };
}

/** A local input preference. The Host still validates each request against its Run and Turn. */
export function useFollowupMode(identity: string) {
  const key = `aork.followup-mode:${identity}`;
  function read(): FollowupMode {
    const unsaved = memory.get(key);
    if (unsaved) return unsaved;
    try { return localStorage.getItem(key) === 'guide' ? 'guide' : 'queue'; }
    catch { return 'queue'; }
  }
  const mode = useSyncExternalStore(subscribe, read, () => 'queue' as const);
  function save(next: FollowupMode) {
    try { localStorage.setItem(key, next); memory.delete(key); }
    catch { memory.set(key, next); }
    window.dispatchEvent(new Event(changed));
  }
  return { mode, save };
}
