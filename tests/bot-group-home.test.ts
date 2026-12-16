import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { Bot, BotsOverview, Group } from '../plugins/bots/src/types.js';
import type { GroupPage, GroupThread } from '../plugins/bots/src/group-types.js';
import { botHost } from './fixtures/bot-host.js';
import { negotiatedAgent } from './fixtures/negotiated-agent.js';

let fixture: Awaited<ReturnType<typeof botHost>> | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });
const wait = { timeout: 15_000, interval: 100 };

async function setup() {
  const host = fixture = await botHost();
  const { directory, profileId, command, snapshot } = host;
  await writeFile(join(directory, '..', 'agent.mjs'), negotiatedAgent());
  const create = (name: string) => command<Bot>('bots.create', {
    name, profileId, avatar: 'A1', purpose: name + '的职责', memory: 'PRIVATE_NOT_FOR_GROUP',
  });
  const a = await create('甲');
  const b = await create('乙');
  const c = await create('丙');
  const memberIds = [a.id, b.id, c.id];
  const room = await command<Group>('bots.saveGroup', { name: '项目组', memberIds });
  const groupId = room.id;
  const posts = (input = {}) => snapshot<GroupPage>('bots.posts', { groupId, ...input }).posts;
  const post = (text: string, extra = {}) => command('bots.post', { groupId, text, recipientIds: [a.id], ...extra });
  const overview = () => snapshot<BotsOverview>('bots.overview');
  const prompts = async () => (await readFile(join(room.homeDirectory!, 'negotiated-wire'), 'utf8'))
    .split('\n').filter(line => line.includes('session/prompt'));
  return { ...host, a, b, c, room, groupId, posts, post, overview, prompts };
}

test('group home owns the attachment, one conversation per member and topic survives a restart', async () => {
  const { a, b, room, command, groupId, posts, post, prompts, upload, restart } = await setup();
  expect(room.homeDirectory).toBeTruthy();
  expect(new Set([a.workspaceId, b.workspaceId, room.workspaceId]).size).toBe(3);
  const note = await upload(room.workspaceId!, 'brief.md', 'text', Buffer.from('Group brief'));
  await expect(post('错发', { attachments: [note], workspaceId: a.workspaceId })).rejects.toMatchObject({ code: 'BOT_ATTACHMENT_SCOPE' });
  await post('一起看', { attachments: [note], workspaceId: room.workspaceId, recipientIds: [a.id, b.id] });
  await expect.poll(() => posts()[0]?.jobs.map(j => j.status), wait).toEqual(['completed', 'completed']);
  const [first, other] = posts()[0]!.jobs;
  expect(first?.sessionId).not.toBe(other?.sessionId);
  expect(first?.workspaceId).toBe(room.workspaceId);
  expect(other?.workspaceId).toBe(room.workspaceId);
  expect((await prompts()).filter(line => line.includes('Group brief'))).toHaveLength(2);
  expect((await prompts()).join('')).not.toContain('PRIVATE_NOT_FOR_GROUP');
  await restart();
  await post('继续');
  await expect.poll(() => posts()[1]?.jobs[0]?.status, wait).toBe('completed');
  expect(posts()[1]?.jobs[0]?.sessionId).toBe(first?.sessionId);
  const { id: threadId } = await command<GroupThread>('bots.saveThread', { groupId, title: '支线' });
  await post('另一个话题', { threadId });
  await expect.poll(() => posts({ threadId })[0]?.jobs[0]?.status, wait).toBe('completed');
  expect(posts({ threadId })[0]?.jobs[0]?.sessionId).not.toBe(first?.sessionId);
  expect((await prompts()).at(-1)).not.toContain('一起看');
});

test('a returning member cannot reuse its old session or receive earlier history, even by quotation', async () => {
  const { b, c, room, groupId, posts, post, prompts, command } = await setup();
  await post('旧成员时的消息');
  await expect.poll(() => posts()[0]?.jobs[0]?.status, wait).toBe('completed');
  const first = posts()[0]!;
  await command('bots.saveGroup', { id: groupId, name: room.name, memberIds: [b.id, c.id] });
  await post('离开时的消息', { recipientIds: [b.id] });
  await expect.poll(() => posts()[1]?.jobs[0]?.status, wait).toBe('completed');
  await command('bots.saveGroup', { id: groupId, name: room.name, memberIds: room.memberIds });
  await post('回来后的消息', { replyToId: first.id });
  await expect.poll(() => posts()[2]?.jobs[0]?.status, wait).toBe('completed');
  expect(posts()[2]?.jobs[0]?.sessionId).not.toBe(first.jobs[0]?.sessionId);
  const line = (await prompts()).at(-1);
  expect(line).toContain('回来后的消息');
  expect(line).not.toMatch(/旧成员时的消息|离开时的消息/);
  expect(first).not.toHaveProperty('memberKeys');
  expect(first).not.toHaveProperty('outgoing');
});

test('extracting a group item checks its member and source thread without executing or relaying it', async () => {
  const { a, room, groupId, posts, post, overview, command } = await setup();
  await post('请核对清单');
  await expect.poll(() => posts()[0]?.jobs[0]?.status, wait).toBe('completed');
  const { id: threadId } = await command<GroupThread>('bots.saveThread', { groupId, title: '其他事项' });
  const item = { groupId, botId: a.id, revision: room.revision, postId: posts()[0]!.id,
    title: '发布前检查', description: '仅转交这段文字' };
  const count = overview().jobs.length;
  await expect(command('bots.createGroupItem', { ...item, threadId })).rejects.toMatchObject({ code: 'BOT_POST_NOT_FOUND' });
  await expect(command('bots.createGroupItem', { ...item, revision: 0 })).rejects.toMatchObject({ code: 'BOT_GROUP_CHANGED' });
  const key = crypto.randomUUID();
  await command('bots.createGroupItem', item, key);
  await command('bots.createGroupItem', item, key);
  expect(overview().items).toMatchObject([{ title: item.title, status: 'planned', botId: a.id,
    description: item.description, groupSource: { groupId, postId: item.postId } }]);
  expect(overview().jobs).toHaveLength(count);
});

test('group order survives edits, an existing group may keep one member, and a draft thread names itself once', async () => {
  const { a, b, room, groupId, posts, post, overview, command } = await setup();
  expect(room.replyMode).toBe(a.id);
  const next = await command<Group>('bots.saveGroup', { name: '另一个群', memberIds: [b.id, a.id] });
  expect(next.replyMode).toBe(b.id);
  await command('bots.reorderGroup', { id: groupId, index: 0 });
  const retained = await command<Group>('bots.saveGroup', {
    id: next.id, name: '调整成员', revision: next.revision, memberIds: [a.id],
  });
  expect(retained.replyMode).toBe('mentions');
  expect(retained.workspaceId).toBe(next.workspaceId);
  expect(overview().groups.map(g => g.id)).toEqual([groupId, next.id]);
  await expect(command('bots.saveGroup', { name: '不可新建单人群', memberIds: [a.id] })).rejects.toThrow();
  const { id: threadId } = await command<GroupThread>('bots.saveThread', { groupId });
  await post('首条消息\n讨论范围', { threadId });
  await post('第二条', { threadId, queueFollowUps: true });
  const [first, second] = posts({ threadId });
  expect(second?.jobs[0]?.queueAfterId).toBe(first?.jobs[0]?.id);
  expect(second?.jobs[0]?.sessionId).toBe(first?.jobs[0]?.sessionId);
  expect(overview().groups[0]!.threads?.[0]?.title).toBe('首条消息 讨论范围');
  await command('bots.saveThread', { groupId, id: threadId, title: '改'.repeat(80) });
  expect(overview().groups[0]!.threads?.[0]?.title).toBe('改'.repeat(80));
  await command('bots.stopGroup', { groupId, threadId });
});
