import { expect, test } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Bot, BotsOverview } from '../plugins/bots/src/types.js';
import { botHost } from './fixtures/bot-host.js';
import { negotiatedAgent } from './fixtures/negotiated-agent.js';

test('a reviewed import commits atomically, is replay-safe and never runs a schedule without activation', async () => {
  const host = await botHost();
  const { workspaceId, profileId, command, snapshot } = host;
  const data = () => snapshot<BotsOverview>('bots.overview');
  try {
    const input = {
      workspaceId, profileId, name: '晨报员', avatar: 'A1', purpose: '整理晨报', memory: '每天 9 点',
      abilities: [{ name: 'bulletin', text: '先写摘要' }],
      automations: [{ name: '晨报', prompt: '汇总昨天的进展', schedule: { kind: 'daily', time: '09:00' } }],
    };
    const id = crypto.randomUUID();
    const saved = await command<Bot>('bots.create', input, id);
    expect(await command('bots.create', input, id)).toEqual(saved);
    expect(data().automations).toMatchObject([{ enabled: false, botId: saved.id, name: '晨报' }]);
    expect(data().jobs).toEqual([]);

    const update = {
      ...input, id: saved.id, expectedUpdatedAt: saved.updatedAt, memory: '每天 9 点\n包含链接',
      automations: [{ name: '晚报', prompt: '总结进展', schedule: { kind: 'daily', time: '18:00' } }],
    };
    const receipt = crypto.randomUUID();
    const edited = await command<Bot>('bots.update', update, receipt);
    expect(edited.homeSessionId).toBe(saved.homeSessionId);
    expect(await command('bots.update', update, receipt)).toEqual(edited);
    await command('bots.memory', { id: saved.id, memory: 'edited elsewhere' });
    await expect(command('bots.update', update)).rejects.toMatchObject({ code: 'BOT_CHANGED' });
    expect(data().automations).toHaveLength(2);
    expect(data().automations.every(item => !item.enabled)).toBe(true);
    expect(data().bots[0]?.memory).toBe('edited elsewhere');

    const other = await command<Bot>('bots.create', { ...input, name: '助手', automations: [] });
    await command('bots.reorder', { ids: [saved.id, other.id] });
    await command('bots.setQueueFollowUps', { enabled: true });
    await host.restart();
    expect(data().bots.map(item => item.id)).toEqual([saved.id, other.id]);
    expect(data().queueFollowUps).toBe(true);
    expect(data().jobs).toEqual([]);
    expect(snapshot('bots.overview', {}, 'other').queueFollowUps).toBeFalsy();
    await expect(command('bots.reorder', { ids: [other.id, other.id] })).rejects.toMatchObject({ code: 'BOT_ORDER_CHANGED' });
  } finally { await host.close(); }
});

test('agent startup applies the Bot model, reasoning and legacy permissions before its initial prompt', async () => {
  const host = await botHost();
  const { workspaceId, profileId, command, snapshot } = host;
  try {
    await writeFile(join(host.directory, '..', 'agent.mjs'), negotiatedAgent());
    const input = {
      workspaceId, profileId, name: '晨报员', avatar: 'A1', purpose: '整理晨报', memory: '每天 9 点',
      abilities: [{ name: 'bulletin', text: '先写摘要' }],
      configuration: { $mode: 'write', careful: 'true', engine: 'research-large' },
    };
    const bot = await command<Bot>('bots.create', input);
    const chat = await command('bots.ask', { id: bot.id, text: '本周进展' });
    const data = () => snapshot<BotsOverview>('bots.overview');
    await expect.poll(() => data().jobs[0]?.status, { timeout: 12_000, interval: 100 }).toBe('completed');
    const wire = await readFile(join(host.directory, 'negotiated-wire'), 'utf8');
    const requests = wire.trim().split('\n').map(line => JSON.parse(line));
    const values = requests.filter(row => row.method === 'session/set_config_option').map(row => row.params.value);
    expect(values).toEqual(['research-large', true]);
    const mode = requests.findIndex(row => row.method === 'session/set_mode' && row.params.modeId === 'write');
    const prompt = requests.findIndex(row => row.method === 'session/prompt');
    expect(mode).toBeGreaterThan(-1);
    expect(prompt).toBeGreaterThan(mode);
    expect(JSON.stringify(requests[prompt])).toContain('先写摘要');
    const updated = await command<Bot>('bots.update', { ...input, id: bot.id, configuration: {} });
    expect(updated.homeSessionId).toBe(bot.homeSessionId);
    expect(data().chats.find(entry => entry.sessionId === updated.homeSessionId)?.configuration).toBeUndefined();
    expect(data().chats.find(entry => entry.sessionId === chat.sessionId)?.configuration).toEqual(input.configuration);
  } finally { await host.close(); }
});
