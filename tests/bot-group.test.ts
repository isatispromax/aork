import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { Automation, Bot, BotsOverview, Group, Job } from '../plugins/bots/src/types.js';
import type { GroupPage, GroupThread } from '../plugins/bots/src/group-types.js';
import { negotiatedAgent } from './fixtures/negotiated-agent.js';
import { botHost } from './fixtures/bot-host.js';

let fixture: Awaited<ReturnType<typeof botHost>> | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });
const wait = { timeout: 15_000, interval: 100 };

async function setup(delay = 0) {
  const host = fixture = await botHost(delay);
  const { command, snapshot, workspaceId, profileId, directory } = host;
  const create = (name: string) => command<Bot>('bots.create', { name, workspaceId, profileId, avatar: 'A1', purpose: name + '的职责' });
  const a = await create('甲');
  const b = await create('乙');
  const c = await create('丙');
  const room = await command<Group>('bots.saveGroup', { name: '项目组', memberIds: [a.id, b.id, c.id], peerRequests: true });
  const groupId = room.id;
  const page = (params = {}) => snapshot<GroupPage>('bots.posts', { groupId, ...params });
  const post = (text: string, extra = {}) => command('bots.post', { groupId, text, recipientIds: [a.id], ...extra });
  const overview = () => snapshot<BotsOverview>('bots.overview');
  const wire = async () => (await readFile(join(directory, 'wire.jsonl'), 'utf8')).trim().split('\n');
  return { ...host, a, b, c, room, groupId, page, post, overview, wire };
}

test('thread history, replies and search are isolated, persisted and scoped to their owner', async () => {
  const { a, b, room, post, groupId, page, snapshot, command, restart, wire, overview } = await setup();
  const thread = await command<GroupThread>('bots.saveThread', { groupId, title: '支线' });
  const threadId = thread.id;
  await post('主群问题');
  const source = page().posts[0]!;
  await expect(post('不可引用主群', { threadId, replyToId: source.id })).rejects.toMatchObject({ code: 'BOT_POST_NOT_FOUND' });
  expect(() => snapshot('bots.posts', { groupId, threadId }, 'other')).toThrow();
  expect(() => page({ threadId: crypto.randomUUID() })).toThrow();
  await post('独立课题', { threadId });
  const first = page({ threadId }).posts[0]!;
  await expect.poll(() => page({ threadId }).posts[0]?.jobs[0]?.status, wait).toBe('completed');
  expect(page({ threadId, search: '主群问题' }).posts).toEqual([]);
  expect(page({ threadId, search: 'HELLO' }).posts).toHaveLength(1);
  expect(page({ threadId, search: '课题' }).posts).toHaveLength(1);
  expect(page({ search: '课题' }).posts).toHaveLength(0);
  expect((await wire()).find(line => line.includes('独立课题'))).not.toContain('主群问题');
  await post('继续', { threadId, replyToId: first.id, recipientIds: [b.id] });
  await expect.poll(() => page({ threadId }).posts[1]?.jobs[0]?.status, wait).toBe('completed');
  expect(page({ threadId }).posts[1]?.replyTo).toEqual({ id: first.id, excerpt: '独立课题' });
  expect((await wire()).find(line => line.includes('继续'))).toContain('hello from agent');
  await command('bots.saveThread', { groupId, id: threadId, title: '发布计划' });
  await command('bots.saveGroup', { id: groupId, name: room.name, memberIds: [a.id, b.id], revision: room.revision });
  await expect(post('旧页面', { revision: room.revision })).rejects.toMatchObject({ code: 'BOT_GROUP_CHANGED' });
  await restart();
  expect(overview().groups[0]?.threads).toMatchObject([{ id: threadId, title: '发布计划' }]);
  expect(page({ threadId }).posts).toHaveLength(2);
  expect(page().posts).toHaveLength(1);
});

test('one explicit peer request runs only the named members once, including after a restart', async () => {
  const { a, b, directory, page, post, wire, command, room, restart } = await setup();
  const agent = join(directory, '..', 'agent.mjs');
  await writeFile(agent, (await readFile(agent, 'utf8')).replace('hello from agent', '@甲 @乙 协作检查'));
  await post('请甲开始');
  await expect.poll(() => page().posts[0]?.jobs.map(job => job.status), wait).toEqual(['completed', 'completed']);
  expect(page().posts[0]?.jobs[1]).toMatchObject({ botId: b.id, requestedBy: { id: a.id, name: a.name } });
  expect((await wire())[1]).toContain('协作检查');
  await restart();
  expect(page().posts[0]?.jobs).toHaveLength(2);
  await command('bots.saveGroup', { id: room.id, name: room.name, memberIds: room.memberIds, peerRequests: false });
  await post('关掉成员接力');
  await expect.poll(() => page().posts[1]?.jobs[0]?.status, wait).toBe('completed');
  expect(page().posts[1]?.jobs).toHaveLength(1);
  expect(await wire()).toHaveLength(3);
});

test('queues only the same member and room, stops only the selected topic, and rejects attachment scope drift', async () => {
  const { groupId, command, post, page, wire } = await setup(900);
  await command('bots.setQueueFollowUps', { enabled: true });
  const { id: threadId } = await command<GroupThread>('bots.saveThread', { groupId, title: '待评审' });
  const attachments = [{ uploadedAttachmentId: crypto.randomUUID(), filename: 'a.png', kind: 'image' }];
  await expect(post('错发', { attachments, workspaceId: crypto.randomUUID() })).rejects.toMatchObject({ code: 'BOT_ATTACHMENT_SCOPE' });
  await post('第一个问题');
  await post('追加问题');
  await post('独立话题', { threadId });
  const [first, second] = page().posts;
  expect(second?.jobs[0]?.queueAfterId).toBe(first?.jobs[0]?.id);
  expect(page({ threadId }).posts[0]?.jobs[0]?.queueAfterId).toBeUndefined();
  await command('bots.stopGroup', { groupId, threadId });
  expect(page({ threadId }).posts[0]?.jobs[0]?.status).toBe('cancelled');
  await expect.poll(() => page().posts[1]?.jobs[0]?.status, wait).toBe('completed');
  const lines = await wire();
  expect(lines).toHaveLength(2);
  expect(lines[1]).toContain('hello from agent');
  expect(lines[1]).not.toContain('private notes');
});

test('group automation is cancelled and disabled on membership loss or group deletion', async () => {
  const { a, b, c, groupId, page, overview, command } = await setup();
  const create = (botId: string) => command<Automation>('bots.saveAutomation', {
    name: '评审', botId, groupId, prompt: '请检查', enabled: true, schedule: { kind: 'daily', time: '10:00' },
  });
  const auto = await create(a.id);
  const job = await command<Job>('bots.runAutomation', { id: auto.id });
  expect(job.groupId).toBe(groupId);
  expect(page().posts[0]?.automationName).toBe('评审');
  await command('bots.saveGroup', { id: groupId, name: '只剩两位', memberIds: [b.id, c.id] });
  expect(overview().automations[0]).toMatchObject({ id: auto.id, enabled: false });
  expect(page().posts[0]?.jobs[0]?.status).toBe('cancelled');
  await expect(command('bots.runAutomation', { id: auto.id })).rejects.toMatchObject({ code: 'BOT_NOT_MEMBER' });
  const next = await create(b.id);
  await command('bots.deleteGroup', { id: groupId });
  expect(overview().automations.find(item => item.id === next.id)).toMatchObject({ enabled: false });
  await expect(command('bots.runAutomation', { id: next.id })).rejects.toMatchObject({ code: 'BOT_GROUP_NOT_FOUND' });
});

test('a group sends the attachment once to each selected member, excluding peer handoffs', async () => {
  const { directory, upload, workspaceId, a, b, post, page, snapshot } = await setup();
  const agent = negotiatedAgent().replace('Negotiated answer', '@丙 核对进度');
  await writeFile(join(directory, '..', 'agent.mjs'), agent);
  const note = await upload(workspaceId, 'review.md', 'text', Buffer.from('Review brief'));
  await post('核对说明', { workspaceId, attachments: [note], recipientIds: [a.id, b.id] });
  await expect.poll(() => page().posts[0]?.jobs.map(job => job.status), wait)
    .toEqual(['completed', 'completed', 'completed']);
  const first = page().posts[0]!;
  expect(first.attachments).toEqual([note]);
  for (const job of first.jobs) {
    const { turns } = snapshot('sessions.timeline', { sessionId: job.sessionId });
    if (job.requestedBy) expect(turns[0].attachments).toBeUndefined();
    else expect(turns[0].attachments).toMatchObject([note]);
  }
  const lines = (await readFile(join(directory, 'negotiated-wire'), 'utf8')).split('\n').filter(line => line.includes('session/prompt'));
  expect(lines).toHaveLength(3);
  expect(lines.filter(line => line.includes('Review brief'))).toHaveLength(2);
});

test('stopping an active member cancels only its running turn and suppresses further handoffs', async () => {
  const { a, b, command, post, groupId, directory, page } = await setup(3000);
  const path = join(directory, '..', 'agent.mjs');
  const agent = (await readFile(path, 'utf8')).replace('  createInterface', '  let current;\n  createInterface')
    .replace("if (method === 'session/prompt') {", `if (method === 'session/cancel' && current) {
      clearTimeout(current.timer);
      send({ id: current.id, result: { stopReason: 'cancelled' } });
    }
    if (method === 'session/prompt') {`)
    .replace('setTimeout(() => send', 'current = { id, timer: setTimeout(() => send')
    .replace(', 3000);', ', 3000) };');
  await writeFile(path, agent);
  await post('讨论', { recipientIds: [a.id, b.id] });
  await expect.poll(() => page().posts[0]?.jobs.map(job => job.preview), wait)
    .toEqual(['hello from agent', 'hello from agent']);
  await command('bots.stopGroup', { groupId, botId: a.id });
  await expect.poll(() => page().posts[0]?.jobs.map(job => job.status), wait)
    .toEqual(['cancelled', 'completed']);
});

test('paging uses stable IDs even when a newer post arrives', async () => {
  const { command, groupId, page, post } = await setup();
  await command('bots.setQueueFollowUps', { enabled: true });
  for (let i = 0; i < 51; i++) await post('消息 ' + i);
  const current = page();
  expect(current.posts).toHaveLength(50);
  expect(current.before).toBe(current.posts[0]!.id);
  await post('新增');
  const previous = page({ before: current.before });
  expect(previous.posts.map(post => post.text)).toEqual(['消息 0']);
  expect(previous.before).toBeUndefined();
  await command('bots.stopGroup', { groupId });
});

test('only an explicit name addresses a remote Bot, never a broadcast', async () => {
  const { addresses } = await import('../plugins/bots/src/addressing.js');
  const members = [
    { id: 'a', name: '本机', paused: false },
    { id: 'b', name: '远程', paused: false, host: 'https://example.test' },
  ];
  expect(addresses('@所有人 开会', members).ids).toEqual(['a']);
  expect(addresses('@everyone 开会', members).ids).toEqual(['a']);
  expect(addresses('@所有人 @远程 开会', members).ids).toEqual(['a', 'b']);
  expect(addresses('正文里的 @远程 只是提及', members).ids).toEqual([]);
});
