import { expect, onTestFinished, test } from 'vitest';
import { readFile, readdir, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Bot, BotsOverview } from '../plugins/bots/src/types.js';
import { botHost } from './fixtures/bot-host.js';

async function setup() {
  const host = await botHost();
  onTestFinished(host.close);
  const overview = () => host.snapshot<BotsOverview>('bots.overview');
  const spec = { name: '主目录测试', avatar: 'A1', profileId: host.profileId, purpose: '核对资料' };
  const waitIntro = async (bot: Bot) => {
    expect(bot.kickoffJobId).toBeTruthy();
    await expect.poll(() => overview().jobs.find(j => j.id === bot.kickoffJobId), { timeout: 12_000 })
      .toMatchObject({ status: 'completed', sessionId: bot.homeSessionId });
  };
  return { ...host, spec, waitIntro, overview };
}

test('standalone Bot owns its directory, starts once, preserves files on restart and removal', async () => {
  const f = await setup();
  const id = crypto.randomUUID();
  const create = () => f.command<Bot>('bots.create', { ...f.spec, purpose: '', kickoff: 'blank' }, id);
  const bot = await create();
  expect(await create()).toEqual(bot);
  expect(bot.workspaceId).not.toBe(f.workspaceId);
  expect(bot.targetWorkspaceId).toBeUndefined();
  const dir = bot.homeDirectory!;
  expect(await readdir(dir)).toEqual(expect.arrayContaining(['SOUL.md', 'MEMORY.md', 'memory', 'skills', 'AGENTS.md', 'CLAUDE.md', 'bot.json']));
  await f.waitIntro(bot);
  expect(await readFile(join(dir, 'wire.jsonl'), 'utf8')).toContain('长期负责');
  expect(f.overview().jobs).toHaveLength(1);
  await f.restart();
  expect(f.overview().bots[0]?.homeDirectory).toBe(dir);
  await f.command('bots.delete', { id: bot.id });
  expect(f.overview().bots).toEqual([]);
  expect(JSON.parse(await readFile(join(dir, 'bot.json'), 'utf8')).id).toBe(bot.id);
  const another = await f.command<Bot>('bots.create', f.spec);
  expect(another.homeDirectory).not.toBe(dir);
  await f.waitIntro(another);
});

test('edits use the file revision, reload external changes, and reject replaced files', async () => {
  const f = await setup();
  const spec = { ...f.spec, targetWorkspaceId: f.workspaceId, memory: '初始记忆', abilities: [{ name: 'daily', text: '总结进度' }] };
  const bot = await f.command<Bot>('bots.create', { ...spec, kickoff: 'import' });
  await f.waitIntro(bot);
  const dir = bot.homeDirectory!;
  const soul = join(dir, 'SOUL.md');
  const memory = join(dir, 'MEMORY.md');
  const skill = join(dir, 'skills/daily/SKILL.md');
  await writeFile(soul, '外部职责\n');
  await writeFile(memory, '外部记忆');
  await writeFile(skill, '新的技能');
  expect(f.overview().bots[0]).toMatchObject({ purpose: '外部职责\n', memory: '外部记忆', abilities: [{ name: 'daily', text: '新的技能' }] });
  await expect(f.command('bots.update', { id: bot.id, ...spec, expectedHomeRevision: bot.homeRevision })).rejects.toMatchObject({ code: 'BOT_CHANGED' });
  await f.command('bots.memory', { id: bot.id, memory: '最新记忆', expectedMemory: '外部记忆' });
  expect(await readFile(memory, 'utf8')).toBe('最新记忆');
  expect(await readFile(soul, 'utf8')).toBe('外部职责\n');
  const current = f.overview().bots[0]!;
  const saved = await f.command<Bot>('bots.update', { id: bot.id, ...f.spec, purpose: '主动修改', expectedHomeRevision: current.homeRevision, targetWorkspaceId: null });
  expect(saved.homeRevision).toBe(f.overview().bots[0]?.homeRevision);
  expect(saved.targetWorkspaceId).toBeUndefined();
  expect(await readFile(soul, 'utf8')).toBe('主动修改');
  expect(await readFile(skill, 'utf8')).toBe('新的技能');
  await rename(memory, memory + '.kept');
  await symlink(soul, memory);
  expect(f.overview().bots[0]?.homeError).toBeTruthy();
  await expect(f.command('bots.memory', { id: bot.id, memory: '不可写' })).rejects.toMatchObject({ code: 'BOT_HOME_UNAVAILABLE' });
  expect(await readFile(soul, 'utf8')).toBe('主动修改');
});

test('legacy Bot can move without touching the old workspace, then change model in place or start fresh on profile switch', async () => {
  const f = await setup();
  const old = await f.command<Bot>('bots.create', { ...f.spec, workspaceId: f.workspaceId, memory: '原记忆' });
  const bot = await f.command<Bot>('bots.ensureHome', { id: old.id });
  expect(bot.homeSessionId).not.toBe(old.homeSessionId);
  expect(bot.targetWorkspaceId).toBe(f.workspaceId);
  expect(await readFile(join(bot.homeDirectory!, 'MEMORY.md'), 'utf8')).toBe('原记忆');
  expect(await readdir(f.directory)).not.toContain('SOUL.md');
  const renamed = await f.command<Bot>('bots.update', { ...f.spec, id: old.id, configuration: { model: 'variant' } });
  expect(renamed.homeSessionId).toBe(bot.homeSessionId);
  const other = await f.command<{id: string}>('agents.createProfile', {
    name: 'Second Agent', providerId: 'session.plain', parameters: {}, versionRequirement: '^1.0.0', authentication: 'none',
  });
  const next = await f.command<Bot>('bots.update', { ...f.spec, id: old.id, profileId: other.id });
  expect(next.homeSessionId).not.toBe(bot.homeSessionId);
  expect(f.snapshot('sessions.timeline', { sessionId: next.homeSessionId }).messages).toEqual([]);
  expect(f.overview().chats.filter(c => c.kind === 'chat').map(c => c.sessionId)).toEqual(expect.arrayContaining([old.homeSessionId, bot.homeSessionId]));
});

test('a failed onboarding can only retry its own failed delivery and uses the corrected configuration', async () => {
  const f = await setup();
  const bot = await f.command<Bot>('bots.create', { ...f.spec, configuration: { $mode: 'unsupported' }, kickoff: 'template' });
  await expect.poll(() => f.overview().jobs[0]?.status, { timeout: 12_000 }).toBe('failed');
  await f.command('bots.update', { id: bot.id, ...f.spec, configuration: {} });
  const payload = { id: bot.id, jobId: bot.kickoffJobId };
  await f.command('bots.retryIntro', payload);
  await expect(f.command('bots.retryIntro', payload)).rejects.toMatchObject({ code: 'BOT_INTRO_CHANGED' });
  await f.waitIntro(f.overview().bots[0]!);
  const prompts = (await readFile(join(bot.homeDirectory!, 'wire.jsonl'), 'utf8')).trim().split('\n');
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('模板职责');
});
