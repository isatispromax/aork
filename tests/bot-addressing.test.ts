import { expect, test } from 'vitest';
import { addressedBot, addresses, groupMention } from '../plugins/bots/src/addressing.js';

const bots = [
  { id: 'one', name: '小蓝', paused: false },
  { id: 'two', name: '小蓝 QA', paused: false },
  { id: 'off', name: '审查', paused: true },
];

test('direct mentions match a whole name, prefer the longest one and preserve task punctuation', () => {
  expect(addressedBot('小蓝 qa：检查 foo()！', bots)).toEqual({ bot: bots[1], text: '检查 foo()！' });
  expect(addressedBot('小蓝 !important', bots)?.text).toBe('!important');
  expect(addressedBot('小蓝天 看一下', bots)).toBeUndefined();
});

test('group addressing deduplicates members and stops parsing at the task', () => {
  expect(addresses(' @小蓝、@小蓝 QA @小蓝 看一下 @审查 的报告', bots)).toEqual({ ids: ['one', 'two'], empty: false });
  expect(addresses('@小蓝 QA ', bots)).toEqual({ ids: ['two'], empty: true });
  expect(addresses('提交人是 @小蓝', bots)).toEqual({ ids: [], empty: false });
});

test('broadcast skips paused members, and invalid or paused names never fall back to broadcast', () => {
  for (const name of ['所有人', 'everyone']) expect(addresses('@' + name + ' 开会', bots).ids).toEqual(['one', 'two']);
  for (const text of ['@小蓝 @找不到 开会', '@审查 开会', '@所有人都 开会']) {
    expect(addresses(text, bots).error).toBeTruthy();
    expect(addresses(text, bots).ids).toBeUndefined();
  }
});

test('group suggestions filter by the caret, skip paused and already selected members, and keep the task', () => {
  const at = (text: string, caret = text.length) => groupMention(text, caret, bots);
  expect(at('@')?.choices.map(c => c.name)).toEqual(['小蓝', '小蓝 QA', '所有人']);
  expect(at('@小蓝，@q')?.choices.map(c => c.name)).toEqual(['小蓝 QA']);
  expect(at('@小蓝 Q')?.choices[0]?.name).toBe('小蓝 QA');
  expect(at('@小蓝 @小')?.complete('小蓝 QA')).toEqual({ text: '@小蓝 @小蓝 QA ', caret: 11 });
  expect(at('@检查日志', 1)?.complete('小蓝')).toEqual({ text: '@小蓝 检查日志', caret: 4 });
  expect(at('检查日志 @小')?.complete('小蓝')?.text).toBe('@小蓝 检查日志 ');
  expect(at('user@')).toBeUndefined();
  expect(at('@小蓝 ')).toBeUndefined();
  expect(at('@小蓝 查看日志')).toBeUndefined();
  expect(at('@所有人 @')).toBeUndefined();
});
