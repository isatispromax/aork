import { SETTINGS_NAV_ORDER_LIMIT, type SettingsNavPreferences } from '@aork/contracts/workbench';

/** The settings layer's navigation order: pure functions over its entries, so the order rules are
 * tested without the DOM. An entry is the built-in 外观 (`appearance`, no extension) or one
 * `aork.settings.sections@1` contribution, whose qualified ID is its `extensionId`. */

export interface SettingsNavEntry { readonly key: string; readonly label: string; readonly extensionId?: string | undefined }

export type SettingsNavSort = SettingsNavPreferences['sort'];
/** Where a dragged entry lands relative to another one. */
export interface SettingsNavDrop { readonly key: string; readonly half: 'before' | 'after' }

/** Chinese by pinyin, Latin case-insensitively, digits in natural order. */
const labelCollator = new Intl.Collator(['zh-Hans-u-co-pinyin', 'en'], { sensitivity: 'base', numeric: true });
/** A label that starts with a Han character belongs with the Chinese ones; one that starts with a
 * Latin letter sorts ahead of them. The collation data alone decides neither: ICU orders the two
 * scripts differently per locale and build, so the order between the scripts is stated here and the
 * navigation reads the same on every machine. */
const HAN_LEADING = /^[\u3400-\u9FFF]/;
function compareLabels(left: string, right: string): number {
  const leftHan = HAN_LEADING.test(left.trimStart());
  const rightHan = HAN_LEADING.test(right.trimStart());
  if (leftHan !== rightHan) return leftHan ? 1 : -1;
  return labelCollator.compare(left, right);
}
/** An entry no order names: after every entry one does, however long the lists are. */
const UNRANKED = Number.MAX_SAFE_INTEGER;

/** Built-in sections form the first group, plugin contributions the second. */
function groupOf(entry: SettingsNavEntry): number { return entry.extensionId ? 1 : 0; }

/** `entries` in the order the layer draws them. The input is the default order — 外观, then the
 * contributions in profile order — and the groups keep it: 基础 ahead of 扩展 in every mode, each
 * ordered on its own. Every mode is stable on the default order, so entries it does not rank keep
 * their places after the ones it does. */
export function orderSettingsEntries<T extends SettingsNavEntry>(entries: readonly T[], nav: SettingsNavPreferences, recent: readonly string[]): T[] {
  if (nav.sort === 'default') return [...entries];
  const ranks = new Map((nav.sort === 'recent' ? recent : nav.order).map((key, index): [string, number] => [key, index]));
  const rated = entries.map((entry, index) => ({ entry, index, group: groupOf(entry) }));
  rated.sort((a, b) => a.group - b.group
    || (nav.sort === 'name' ? compareLabels(a.entry.label, b.entry.label) : (ranks.get(a.entry.key) ?? UNRANKED) - (ranks.get(b.entry.key) ?? UNRANKED))
    || a.index - b.index);
  return rated.map(item => item.entry);
}

/** The complete manual order after `key` lands before or after `target` among its own group;
 * undefined when that changes nothing — no target, a target in another group, the entry itself. */
export function movedSettingsOrder<T extends SettingsNavEntry>(shown: readonly T[], key: string, target: SettingsNavDrop | undefined): string[] | undefined {
  return withSiblingOrder(shown, key, siblings => {
    if (target === undefined || target.key === key || !siblings.includes(target.key)) return undefined;
    const rest = siblings.filter(sibling => sibling !== key);
    const at = rest.indexOf(target.key);
    rest.splice(target.half === 'before' ? at : at + 1, 0, key);
    return rest;
  });
}

/** The complete manual order after `key` moves one place up or down inside its own group; undefined
 * at the group's edge, where it has nothing to trade places with. */
export function shiftedSettingsOrder<T extends SettingsNavEntry>(shown: readonly T[], key: string, step: -1 | 1): string[] | undefined {
  return withSiblingOrder(shown, key, siblings => {
    const at = siblings.indexOf(key);
    const to = at + step;
    if (at < 0 || to < 0 || to >= siblings.length) return undefined;
    const next = [...siblings];
    next.splice(at, 1);
    next.splice(to, 0, key);
    return next;
  });
}

/** Reorders only the group `key` belongs to, in the places that group's entries already hold in
 * `shown` — the order on screen, whatever mode produced it — and returns every key of `shown`. */
function withSiblingOrder<T extends SettingsNavEntry>(shown: readonly T[], key: string, arrange: (siblings: string[]) => string[] | undefined): string[] | undefined {
  const moved = shown.find(entry => entry.key === key);
  if (!moved) return undefined;
  const group = groupOf(moved);
  const siblings = shown.filter(entry => groupOf(entry) === group).map(entry => entry.key);
  if (siblings.length < 2) return undefined;
  const next = arrange(siblings);
  if (!next) return undefined;
  let position = 0;
  const order = shown.map(entry => groupOf(entry) === group ? next[position++]! : entry.key);
  return order.every((item, index) => item === shown[index]!.key) ? undefined : order.slice(0, SETTINGS_NAV_ORDER_LIMIT);
}
