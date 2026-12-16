import { expect, test } from 'vitest';
import { previewDeliveries, remoteText } from '../plugins/bots/src/group-delivery.js';
import type { HistoryPost } from '../plugins/bots/src/group-store.js';
import type { Bot, Group } from '../plugins/bots/src/types.js';
import type { RemoteMember } from '../plugins/bots/src/remote-types.js';

const local = { id: 'local', name: '本机', paused: false, workspaceId: 'private' } as Bot;
const peer: RemoteMember = {
  id: 'away', targetId: 'remote', name: '远程', avatar: 'A1', paused: false,
  host: 'https://other.example', binding: 'confirmed',
};
const members = [local, peer];
const group: Group = { id: 'group', name: '讨论', revision: 1, memberIds: ['local', 'away'], memberKeys: { away: 'joined' } };
const ask = { groupId: 'group', revision: 1, recipientIds: ['away'], text: '@远程 请继续' };
const post = (text: string, extra: Partial<HistoryPost> = {}): HistoryPost => ({
  text, id: crypto.randomUUID(), groupId: group.id, createdAt: new Date().toISOString(), jobs: [],
  memberKeys: { away: 'joined' }, ...extra,
});
const preview = (recent: HistoryPost[], input = ask) => previewDeliveries(group, members, recent, input);

test('remote previews include only public completed replies since the last mention in this thread', () => {
  const prior = post('之前', { remoteAsks: [{ id: 'id', botId: peer.id, name: peer.name, status: 'completed', reply: '先前' }] });
  const image = post('保密说明', { attachments: [{ filename: 'a.png', kind: 'image', uploadedAttachmentId: 'secret' }] });
  const fresh = post('新的公开话题\n/Users/Alice Smith/private.txt', {
    jobs: [
      { status: 'completed', botName: '小周', reply: '讨论结论', preview: '私人推理' },
      { status: 'running', botName: '小郑', reply: '未完成的输出', preview: '草稿' },
    ] as HistoryPost['jobs'],
  });
  const { deliveries } = preview([post('更早'), prior, post('另一话题', { threadId: 'thread' }), image, fresh]);
  expect(deliveries).toHaveLength(1);
  const delivery = deliveries[0]!;
  expect(delivery).toMatchObject({ name: peer.name, host: peer.host, historyCount: 1 });
  expect(delivery.text).toContain('新的公开话题');
  expect(delivery.text).toContain('讨论结论');
  expect(delivery.text).toContain('请继续');
  expect(delivery.text).not.toMatch(/先前|更早|另一话题|保密说明|a.png|private|Alice|未完成|私人|草稿/);
  const only = previewDeliveries(group, members, [fresh], { ...ask, includeHistory: false });
  expect(only.deliveries[0]).toMatchObject({ text: '请继续', historyCount: 0 });
});

test('preview is tied to membership, pairing, recipient set, and exact public context', () => {
  const shared = post('可以分享');
  const { digest } = preview([shared]);
  expect(preview([{ ...shared, text: '后来改变' }]).digest).not.toBe(digest);
  const replaced = previewDeliveries(group, [local, { ...peer, binding: 'new' }], [shared], ask);
  expect(replaced.digest).not.toBe(digest);
  const rejoined = previewDeliveries({ ...group, memberKeys: { away: 'back' } }, members, [shared], ask);
  expect(rejoined.digest).not.toBe(digest);
  expect(rejoined.deliveries[0]?.text).toBe('请继续');
  expect(() => preview([], { ...ask, text: '@所有人 讨论' })).toThrow();
  expect(() => preview([], { ...ask, text: '@本机 @远程 讨论' })).toThrow();
  expect(() => preview([], { ...ask, revision: 0 })).toThrow();
});

test('remote messages exclude local and encoded paths even when an address is adjacent to CJK', () => {
  for (const secret of ['我的/机密/路径', 'file:///private/abc', 'sandbox:/data', 'see ~//doc',
    String.raw`C:\Users\Alice Smith\secret`, String.raw`\\server\share`, 'a%2fb', 'a／b', 'uploadedAttachmentId: x']) {
    expect(remoteText('保留\n' + secret)).toBe('保留\n〔已隐藏〕');
  }
  expect(() => preview([], { ...ask, text: '@远程 /Users/secret' })).toThrow();
  const recent = Array.from({ length: 10 }, (_, i) => post(String(i)));
  expect(preview(recent).deliveries[0]?.historyCount).toBe(5);
  const long = preview(recent, { ...ask, text: '@远程 ' + '问'.repeat(3990) }).deliveries[0]!;
  expect(long.historyCount).toBe(0);
  expect(long.text).toHaveLength(3990);
});
