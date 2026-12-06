import { expect, test } from 'vitest';
import { SETTINGS_NAV_ORDER_LIMIT } from '@aork/contracts/workbench';
import { movedSettingsOrder, orderSettingsEntries, shiftedSettingsOrder } from '../plugins/workbench/src/settings-nav.ts';
import type { SettingsNavEntry } from '../plugins/workbench/src/settings-nav.ts';

const entry = (key: string, label: string, extensionId?: string): SettingsNavEntry => ({ key, label, ...(extensionId === undefined ? {} : { extensionId }) });
// The default order: built-in 外观, then the contributions by profile order and qualified ID.
const APPEARANCE = 'appearance';
const AGENTS = 'agent-profiles:agents';
const PLUGINS = 'plugin-management:section';
const PROXY = 'agent-proxy:agent-proxy';
const DIAGNOSTICS = 'plugin-diagnostics:section';
const entries = [
  entry(APPEARANCE, '外观'),
  entry(AGENTS, 'Agent 配置', AGENTS),
  entry(PLUGINS, '插件', PLUGINS),
  entry(PROXY, 'Agent 代理', PROXY),
  entry(DIAGNOSTICS, '诊断', DIAGNOSTICS),
];
const keys = (list: readonly SettingsNavEntry[]) => list.map(item => item.key);

test('the default order is the profile order, and no mode moves an entry out of its group', () => {
  expect(keys(orderSettingsEntries(entries, { sort: 'default', order: [DIAGNOSTICS, APPEARANCE] }, [PROXY]))).toEqual(keys(entries));
  // A manual order that names the built-in first still leaves it ahead of every contribution.
  expect(keys(orderSettingsEntries(entries, { sort: 'custom', order: [DIAGNOSTICS, APPEARANCE, PROXY] }, []))).toEqual([APPEARANCE, DIAGNOSTICS, PROXY, AGENTS, PLUGINS]);
});

test('entries an order does not name keep the default order after the ones it does', () => {
  // Most recently used first, never-opened ones after them; a key nothing owns counts for nothing.
  expect(keys(orderSettingsEntries(entries, { sort: 'recent', order: [] }, [PLUGINS, 'ghost:key', APPEARANCE, PROXY]))).toEqual([APPEARANCE, PLUGINS, PROXY, AGENTS, DIAGNOSTICS]);
  // A key that has left the profile, or one named twice, is harmless.
  expect(keys(orderSettingsEntries(entries, { sort: 'custom', order: [PROXY, PROXY, 'ghost:key'] }, []))).toEqual([APPEARANCE, PROXY, AGENTS, PLUGINS, DIAGNOSTICS]);
});

test('by name orders each group on its label, the saved manual order notwithstanding', () => {
  // Agent 代理 before Agent 配置 (dai before pei), Latin names before 插件 (cha) and 诊断 (zhen).
  expect(keys(orderSettingsEntries(entries, { sort: 'name', order: [DIAGNOSTICS] }, []))).toEqual([APPEARANCE, PROXY, AGENTS, PLUGINS, DIAGNOSTICS]);
});

test('a drop moves an entry beside a sibling of its own group and leaves every other entry where it was', () => {
  // 扩展 in default order: Agent 配置, 插件, Agent 代理, 诊断.
  expect(movedSettingsOrder(entries, DIAGNOSTICS, { key: AGENTS, half: 'before' })).toEqual([APPEARANCE, DIAGNOSTICS, AGENTS, PLUGINS, PROXY]);
  expect(movedSettingsOrder(entries, AGENTS, { key: DIAGNOSTICS, half: 'after' })).toEqual([APPEARANCE, PLUGINS, PROXY, DIAGNOSTICS, AGENTS]);
  // Dropping an entry where it already is changes nothing, and says so rather than saving an order.
  expect(movedSettingsOrder(entries, AGENTS, { key: PLUGINS, half: 'before' })).toBeUndefined();
  // No target, itself, an unknown key, or the built-in — another group — moves nothing.
  expect(movedSettingsOrder(entries, AGENTS, undefined)).toBeUndefined();
  expect(movedSettingsOrder(entries, AGENTS, { key: AGENTS, half: 'after' })).toBeUndefined();
  expect(movedSettingsOrder(entries, 'ghost:key', { key: AGENTS, half: 'after' })).toBeUndefined();
  expect(movedSettingsOrder(entries, AGENTS, { key: APPEARANCE, half: 'before' })).toBeUndefined();
  // 外观 has no sibling to trade places with.
  expect(movedSettingsOrder(entries, APPEARANCE, { key: PLUGINS, half: 'before' })).toBeUndefined();
  expect(movedSettingsOrder(entries, APPEARANCE, { key: APPEARANCE, half: 'after' })).toBeUndefined();
});

test('an arrow-key step moves an entry one place inside its group and stops at its edges', () => {
  expect(shiftedSettingsOrder(entries, PLUGINS, -1)).toEqual([APPEARANCE, PLUGINS, AGENTS, PROXY, DIAGNOSTICS]);
  expect(shiftedSettingsOrder(entries, PLUGINS, 1)).toEqual([APPEARANCE, AGENTS, PROXY, PLUGINS, DIAGNOSTICS]);
  expect(shiftedSettingsOrder(entries, AGENTS, -1)).toBeUndefined();
  expect(shiftedSettingsOrder(entries, DIAGNOSTICS, 1)).toBeUndefined();
  // The built-in group alone, and a key nothing owns.
  expect(shiftedSettingsOrder(entries, APPEARANCE, 1)).toBeUndefined();
  expect(shiftedSettingsOrder(entries, 'ghost:key', 1)).toBeUndefined();
});

test('a move starts from the order on screen, whatever mode produced it', () => {
  const byName = orderSettingsEntries(entries, { sort: 'name', order: [] }, []);
  expect(keys(shiftedSettingsOrder(byName, PLUGINS, -1))).toEqual([APPEARANCE, PROXY, PLUGINS, AGENTS, DIAGNOSTICS]);
});

test('a saved manual order never outgrows the preference that carries it', () => {
  const many = Array.from({ length: SETTINGS_NAV_ORDER_LIMIT + 6 }, (_, index) => entry(`plugin-${index}:section`, `分区 ${index}`, `plugin-${index}:section`));
  const order = shiftedSettingsOrder(many, 'plugin-0:section', 1);
  expect(order).toHaveLength(SETTINGS_NAV_ORDER_LIMIT);
  expect(order?.slice(0, 3)).toEqual(['plugin-1:section', 'plugin-0:section', 'plugin-2:section']);
});
