import { expect, test, vi } from 'vitest';
import { catalog } from '../plugins/bots/src/abilities-catalog.js';
import { templates } from '../plugins/bots/src/templates.js';
import { abilityError, exportBot, newMaterial, readImport } from '../plugins/bots/src/import-plan.js';
import { cleanBotText } from '../plugins/bots/src/import-text.js';
import type { Automation, Bot } from '../plugins/bots/src/types.js';

function local(path: string, value: string) {
  return { name: path.split('/').at(-1)!, webkitRelativePath: path, size: Buffer.byteLength(value), text: vi.fn(async () => value) };
}

test('OpenClaw import reads only safe files and fields, filters secrets before review and drops execution settings', async () => {
  const neverRead = ['.env', 'auth.json', 'openclaw.json', 'logs/MEMORY.md', 'credentials/USER.md', 'sessions/SOUL.md',
    'devices/AGENTS.md', 'memory/api_token.md', 'skills/secret/SKILL.md', '.git/IDENTITY.md', '../MEMORY.md'].map(path => local('workspace/' + path, 'not safe'));
  const { draft, notices } = await readImport([
    ...neverRead, local('workspace/IDENTITY.md', '- **Name:** Molty'), local('workspace/SOUL.md', 'Check build results'),
    local('workspace/USER.md', 'Use English\npassword: hidden\nFollow project conventions'),
    local('workspace/memory/day.md', 'Team in Shanghai\nhttps://user:pass@example.org\nhttps://example.org?q=private'),
    local('workspace/skills/build/SKILL.md', 'Check CI logs\napiKey = do-not-import'),
    local('workspace/cron/jobs.json', JSON.stringify({ jobs: [
      { name: 'Report', payload: { message: 'Send report', token: 'hidden' }, schedule: { kind: 'cron', expr: '0 9 * * 1-5', tz: 'Asia/Shanghai' }, enabled: true },
      { name: 'Never run', script: '/bin/tasks', prompt: 'bad', schedule: '0 9 * * *' },
    ] })),
  ]);
  for (const file of neverRead) expect(file.text).not.toHaveBeenCalled();
  expect(draft.name).toBe('Molty');
  expect(draft.purpose).toContain('Check build results');
  expect(draft.memory).toBe('Use English\nFollow project conventions');
  expect(draft.topics).toEqual([{ name: 'day.md', text: 'Team in Shanghai\nhttps://example.org' }]);
  expect(draft.abilities).toEqual([{ name: 'build', text: 'Check CI logs' }]);
  expect(draft.automations).toEqual([{ name: 'Report', prompt: 'Send report', schedule: { kind: 'cron', expression: '0 9 * * 1-5', timeZone: 'Asia/Shanghai' } }]);
  expect(notices.length).toBeGreaterThan(0);
  expect(JSON.stringify({ draft, notices })).not.toMatch(/hidden|do-not-import|private|not safe|Never run/);
});

test('Hermes and OpenBot import skips bundled abilities, key blocks, hidden characters and unsupported schedules', async () => {
  const { draft } = await readImport([
    local('helper-export/memories/MEMORY.md', 'One\n§\nTwo'),
    local('helper-export/skills/.bundled_manifest', 'default:abc'),
    local('helper-export/skills/category/default/SKILL.md', 'Default'),
    local('helper-export/skills/category/helper/SKILL.md', 'Custom'),
    local('helper-export/.claude/skills/design/SKILL.md', 'Read briefs'),
    local('helper-export/.agents/skills/design/SKILL.md', 'Duplicate'),
    local('helper-export/jobs.json', JSON.stringify([
      { name: 'Morning', rrule: 'RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0', prompt: 'Check' },
      { name: 'Other', schedule: 'not supported', prompt: 'Bad' },
    ])),
  ], 'Reference\n-----BEGIN PRIVATE KEY-----\nnever include this\n-----END PRIVATE KEY-----\nM\u200bore');
  expect(draft.name).toBe('helper');
  expect(draft.memory).toBe('One\n\nTwo\n\n原 Bot 的说明（仅供参考）\nReference\nMore');
  expect(draft.abilities.map(item => item.name)).toEqual(['helper', 'design']);
  expect(draft.automations).toEqual([{ name: 'Morning', prompt: 'Check', schedule: { kind: 'rrule', expression: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' } }]);
  expect(cleanBotText('x\naPI_TOKEN=xxx\ny\n密钥：xxxxx\nsk-abcdefABCD123456\n-----BEGIN KEY-----\nxxx').text).toBe('x\ny');
});

test('a portable definition round-trips with optional memory and never restores per-Host permissions, group destinations or run state', async () => {
  const bot: Bot = {
    id: 'secret-id', providerId: 'private-provider', profileId: 'private-profile', workspaceId: 'private-workspace', homeSessionId: 'private-home',
    name: 'Review', purpose: 'Review changes', avatar: 'A1', memory: 'Personal notes\nAPI_KEY = secret', toolsEnabled: true,
    configuration: { $mode: 'private-mode' }, abilities: [{ name: 'check', text: 'Inspect the diff' }], paused: false, createdAt: '', updatedAt: '',
  };
  const schedules: Automation[] = [
    { id: 'private-id', name: 'weekly', prompt: 'Scan', schedule: { kind: 'weekly', day: 1, time: '10:00' }, enabled: true, botId: bot.id, groupId: 'private-group' },
    { id: 'other', name: 'private-other', prompt: 'Private', schedule: { kind: 'hourly', minute: 5 }, enabled: true, botId: 'other' },
  ];
  expect(exportBot(bot, schedules, false).portable).not.toHaveProperty('memory');
  expect(exportBot(bot, schedules, true).portable).not.toHaveProperty('topics');
  const selected = exportBot(bot, schedules, false, [{ name: 'Team.md', text: 'Daily review\ntoken: secret' }]);
  expect(selected.portable).not.toHaveProperty('memory');
  expect(selected.portable.topics).toEqual([{ name: 'Team.md', text: 'Daily review' }]);
  const topics = [...selected.portable.topics!, { name: 'team.md', text: 'Duplicate' },
    { name: 'api_token.md', text: 'Never read' }, { name: '../other.md', text: 'Outside' }];
  const restored = await readImport([local('review.aork-bot.json', JSON.stringify({ ...selected.portable, topics }))]);
  expect(restored.draft.topics).toEqual(selected.portable.topics);
  expect(newMaterial(restored.draft, { ...restored.draft, topics: [{ name: 'TEAM.md', text: 'Edited locally' }] }).topics).toEqual([]);
  const { portable, omitted } = exportBot(bot, schedules, true);
  expect(omitted).toBe(1);
  const json = JSON.stringify(portable);
  expect(json).not.toMatch(/secret|private|enabled|toolsEnabled/);
  const { draft } = await readImport([local('Review.aork-bot.json', json)]);
  expect(draft).toMatchObject({ name: bot.name, purpose: bot.purpose, memory: 'Personal notes', abilities: bot.abilities });
  expect(draft.automations).toEqual(portable.automations);
  expect(newMaterial(draft, { ...draft, abilities: [{ name: 'check', text: 'Edited locally' }] }))
    .toMatchObject({ memory: '', purpose: '', abilities: [], automations: [] });
});

test('only recognised, supported files enter review and one oversized file does not prevent later reads', async () => {
  const large = { ...local('MEMORY.md', 'Too large'), size: 1024 * 1024 };
  const { draft } = await readImport([large, local('SOUL.md', 'Keep')]);
  expect(large.text).not.toHaveBeenCalled();
  expect(draft.purpose).toBe('Keep');
  await expect(readImport([local('config.yaml', 'Should not read')])).rejects.toThrow('未找到可导入的资料');
  await expect(readImport([local('bot.json', '{"format":"aork-bot","version":2}')])).rejects.toThrow('暂不支持');
});

test('all Orca templates use valid editable abilities and the editor respects Bot limits', () => {
  expect(templates).toHaveLength(24);
  expect(new Set(templates.flatMap(item => item.ability ?? []))).toEqual(new Set(Object.keys(catalog)));
  expect(Object.keys(catalog)).toHaveLength(13);
  for (const [name, text] of Object.entries(catalog)) {
    expect(abilityError([{ name, text }])).toBe('');
    expect(text).toContain('name: ' + name);
    expect(text).not.toContain('orca worktree');
  }
  expect(abilityError([{ name: 'test', text: 'a' }, { name: ' Test', text: 'b' }])).toContain('不能重复');
  expect(abilityError([{ name: 'check', text: '' }])).toContain('请补全');
  expect(abilityError(Array.from({ length: 4 }, (_, n) => ({ name: String(n), text: 'x'.repeat(3500) })))).toContain('12000');
});
