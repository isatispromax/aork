import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { Bot } from '../plugins/bots/src/types.js';
import { botHost } from './fixtures/bot-host.js';

test('approved topics are bound to owner and target, skip existing files and survive retries independently of MEMORY.md', async () => {
  const host = await botHost();
  const { command, writeResource, profileId } = host;
  const stage = (id: string, topics: { name: string; text: string }[], botId?: string, principal?: string) =>
    writeResource('bots.importTopics', { id, ...botId && { botId } }, Buffer.from(JSON.stringify(topics)), principal);
  try {
    const id = crypto.randomUUID();
    const text = 'Repeatable notes.\n'.repeat(5000);
    const input = { profileId, name: 'Research', avatar: 'A1', purpose: 'Review', memory: 'Short notes' };
    const create = { ...input, topicImport: id, kickoff: 'import' };
    const topics = [{ name: '团队.md', text }];
    await stage(id, topics);
    await expect(stage(id, topics, undefined, 'other')).rejects.toMatchObject({ code: 'BOT_TOPIC_INVALID' });
    await expect(stage(id, [{ name: 'new.md', text }])).rejects.toMatchObject({ code: 'BOT_TOPIC_INVALID' });
    const bot = await command<Bot>('bots.create', create, id);
    const folder = join(bot.homeDirectory!, 'memory');
    expect(await readFile(join(folder, '团队.md'), 'utf8')).toBe(text);
    expect(await readFile(join(bot.homeDirectory!, 'MEMORY.md'), 'utf8')).toContain(input.memory);
    expect(await command('bots.create', create, id)).toEqual(bot);
    await writeFile(join(folder, 'Team.md'), 'Local edit');
    const update = { ...input, id: bot.id };
    const token = crypto.randomUUID();
    for (const invalid of [{ name: '../outside.md', text: 'Bad' }, { name: 'day.md', text: 'token: private' }]) {
      await expect(stage(token, [invalid], bot.id)).rejects.toMatchObject({ code: 'BOT_TOPIC_INVALID' });
    }
    const wrongTarget = crypto.randomUUID();
    await stage(wrongTarget, [{ name: 'wrong.md', text: 'Different Bot' }], crypto.randomUUID());
    await expect(command('bots.update', { ...update, topicImport: wrongTarget })).rejects.toMatchObject({ code: 'BOT_TOPIC_MISSING' });
    expect(await readFile(join(folder, 'Team.md'), 'utf8')).toBe('Local edit');
    await stage(token, [{ name: 'team.md', text: 'Overwrite' }, { name: 'notes.md', text: 'New' }], bot.id);
    await command('bots.update', { ...update, topicImport: token }, token);
    expect(await readFile(join(folder, 'Team.md'), 'utf8')).toBe('Local edit');
    expect(await readFile(join(folder, 'notes.md'), 'utf8')).toBe('New');
    expect(await readdir(folder)).toHaveLength(3);
    await host.restart();
    expect(await readFile(join(folder, '团队.md'), 'utf8')).toBe(text);
    expect(host.snapshot('bots.overview').bots[0].memory).toBe(input.memory);
  } finally { await host.close(); }
});
