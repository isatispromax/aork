import { expect, onTestFinished, test } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Bot, BotsOverview, Chat } from '../plugins/bots/src/types.js';
import { botPreferenceFields, defaultNotifications, defaultPreferences } from '../plugins/bots/src/bot-preferences.js';
import { allowsBotNotice } from '../apps/desktop/src/bot-notifications.js';
import { notificationFor } from '../apps/desktop/src/notification.js';
import { railEntries } from '../plugins/bots/src/setup-sidebar.js';
import { mascots } from '../plugins/bots/src/setup-avatar.js';
import { outfitArt } from '../plugins/bots/src/setup-outfits.js';
import { botHost } from './fixtures/bot-host.js';

test('Bot settings persist by owner and notification queries reveal only the switches', async () => {
  const host = await botHost();
  onTestFinished(host.close);
  const overview = () => host.snapshot<BotsOverview>('bots.overview');
  await host.command('bots.setPreferences', { hideSleepingBots: true, confirmAgentSwitch: false });
  await host.command('bots.setPreferences', { sortBy: 'name' });
  const preferences = { ...defaultPreferences, sortBy: 'name', hideSleepingBots: true, confirmAgentSwitch: false };
  expect(overview().preferences).toEqual(preferences);
  const policy = { ...defaultNotifications, taskComplete: false };
  const draft = { name: '日常助手', profileId: host.profileId, avatar: 'A1', purpose: '  记录事项\n' };
  const memory = '  保存缩进和换行\n';
  const options = { avatarColor: '#f18231', avatarOutfit: 'artist', skillWorkspaceIds: [host.workspaceId], notifications: policy, itemsStale: 'never' };
  const created = await host.command<Bot>('bots.create', { ...draft, ...options, memory, kickoff: 'import' });
  await expect.poll(() => overview().jobs.find(job => job.id === created.kickoffJobId)?.status, { timeout: 12_000 }).toBe('completed');
  const bot = overview().bots[0]!;
  expect(bot).toMatchObject(options);
  const query = { sessionId: bot.homeSessionId };
  expect(host.snapshot('bots.notificationPolicy', query)).toEqual({ notifications: policy });
  expect(host.snapshot('bots.notificationPolicy', query, 'another')).toEqual({});
  const side = await host.command<Chat>('bots.newChat', { id: bot.id, profileId: host.profileId });
  const muted = { ...policy, muted: true };
  const save = { ...draft, id: bot.id, expectedUpdatedAt: bot.updatedAt, expectedHomeRevision: bot.homeRevision, expectedPurpose: bot.purpose };
  await expect(host.command('bots.update', { ...save, skillWorkspaceIds: [bot.workspaceId] })).rejects.toMatchObject({ code: 'BOT_TARGET_INVALID' });
  await host.command('bots.update', { ...save, targetWorkspaceId: host.workspaceId, notifications: muted });
  expect(await readFile(join(bot.homeDirectory!, 'SOUL.md'), 'utf8')).toBe(draft.purpose);
  expect(await readFile(join(bot.homeDirectory!, 'MEMORY.md'), 'utf8')).toBe(memory);
  await host.restart();
  expect(overview().preferences).toEqual(preferences);
  expect(overview().bots[0]?.targetWorkspaceId).toBe(host.workspaceId);
  expect(host.snapshot('bots.notificationPolicy', { sessionId: side.sessionId })).toEqual({ notifications: muted });
});

test('rejects duplicate skill sources, invalid stale intervals and unsafe appearance values', () => {
  const id = crypto.randomUUID();
  expect(botPreferenceFields.skillWorkspaceIds.safeParse([id, id]).success).toBe(false);
  expect(botPreferenceFields.itemsStale.safeParse(6).success).toBe(false);
  expect(botPreferenceFields.avatarColor.safeParse('url(data:)').success).toBe(false);
  expect(botPreferenceFields.avatarOutfit.safeParse('../anything').success).toBe(false);
});

test('Bot notification switches affect only their own kind of system banner', () => {
  for (const [type, state, flag] of [
    ['interactions.changed', 'pending', 'needsPermission'],
    ['interactions.inputChanged', 'pending', 'needsPermission'],
    ['sessions.turnChanged', 'completed', 'taskComplete'],
    ['sessions.replyCompleted', '', 'taskComplete'],
    ['sessions.turnChanged', 'failed', 'couldNotFinish'],
    ['sessions.runChanged', 'unknown', 'couldNotFinish'],
  ] as const) {
    const request = notificationFor({ type, entityId: 'target', payload: { sessionId: 's', turnId: 't', activityId: 'a', state } })!;
    expect(allowsBotNotice(request)).toBe(true);
    expect(allowsBotNotice(request, defaultNotifications)).toBe(true);
    expect(allowsBotNotice(request, { muted: true })).toBe(false);
    for (const key of ['needsPermission', 'taskComplete', 'couldNotFinish']) {
      expect(allowsBotNotice(request, { [key]: false })).toBe(key !== flag);
    }
  }
});

test('sidebar keeps unread, active and pending chats visible and search finds hidden workers', () => {
  const bot = (name: string): Bot => ({
    name, id: name, avatar: 'A1', paused: false, purpose: '', memory: '', homeSessionId: name, providerId: 'p',
    profileId: 'profile', workspaceId: 'workspace', createdAt: '2026-03-01', updatedAt: '2026-03-01', notifications: { ...defaultNotifications, muted: true },
  });
  const bots = ['idle', 'active', 'muted', 'pending'].map(bot);
  const chats: Chat[] = bots.map(({ id, workspaceId, createdAt }) => ({ kind: 'home', workspaceId, createdAt, name: id, sessionId: id, botId: id }));
  chats.push({ ...chats[0]!, name: 'prepare report', sessionId: 'report', kind: 'worker' });
  const data: BotsOverview = { enabled: true, bots, chats, jobs: [], groups: [], automations: [], timeZone: 'UTC',
    preferences: { ...defaultPreferences, hideSleepingBots: true, hideSleepingWorkers: true, sortBy: 'smart' } };
  const activity = {
    active: new Set(['active']), unread: new Map([['muted', ['reply']]]),
    updated: new Map([['muted', '2026-04-04']]), pending: new Set(['pending']),
  };
  const visible = railEntries(data, activity, null, '');
  expect(visible.bots.map(row => row.id)).toEqual(['pending', 'muted', 'active']);
  expect(visible.stats.get('muted')?.unread).toBe(true);
  expect(visible.chats.some(chat => chat.kind === 'worker')).toBe(false);
  expect(railEntries(data, activity, 'report', '').chats.some(chat => chat.kind === 'worker')).toBe(true);
  expect(railEntries(data, activity, null, 'report').bots.map(row => row.id)).toEqual(['idle']);
  expect(data.bots.map(row => row.id)).toEqual(['idle', 'active', 'muted', 'pending']);
});

test('each mascot has an in-bounds accessory crop on every outfit sheet', () => {
  for (const { sheet: [width, height], layers } of Object.values(outfitArt)) {
    for (const id of mascots) {
      const layer = layers[id]!;
      for (const rect of [layer.rect, layer.faceRect]) {
        if (!rect) continue;
        const [x, y, w, h] = rect;
        expect(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= width && y + h <= height).toBe(true);
      }
    }
  }
});

test('linking a workspace for the first time clears the previous tool grants', async () => {
  const host = await botHost();
  onTestFinished(host.close);
  const tool = { id: 'workspace-tools.read_text', definitionVersion: '1' };
  const draft = { name: '工具授权', profileId: host.profileId, avatar: 'A1', purpose: '', workspaceTools: [tool] };
  await host.command('bots.setEnabled', { enabled: false });
  const created = await host.command<Bot>('bots.create', draft);
  expect(created.workspaceTools).toEqual([tool]);
  const linked = await host.command<Bot>('bots.update', { ...draft, id: created.id, targetWorkspaceId: host.workspaceId });
  expect(linked.workspaceTools).toEqual([]);
  expect(host.snapshot('tools.session', { sessionId: linked.homeSessionId }).selection.tools).toEqual([]);
});
