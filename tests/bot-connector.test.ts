import { afterEach, expect, test, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  connectorInput, credentialName, route, type Connector, type ConnectorDefinition, type Incoming,
} from '../plugins/bots/src/connector-model.js';
import { pollSource, postReply } from '../plugins/bots/src/connector-providers.js';
import { botHost } from './fixtures/bot-host.js';

const now = Date.parse('2026-04-04T10:00:00Z');
const at = new Date(now).toISOString();
const signal = new AbortController().signal;
const definition: ConnectorDefinition = {
  botId: crypto.randomUUID(), provider: 'github', scope: 'org/repo', owner: '123', handle: 'scout', reply: true,
};
function connector(overrides: Partial<Connector> = {}): Connector {
  return {
    ...definition, id: crypto.randomUUID(), enabled: true, requests: [], allowed: ['789'], deliveries: [], seen: [],
    rules: [{ id: crypto.randomUUID(), event: 'comment', contains: 'build', prompt: '核查构建', enabled: true }],
    since: at, ...overrides,
  };
}

let host: Awaited<ReturnType<typeof botHost>> | undefined;
afterEach(async () => {
  await host?.close();
  host = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test('scopes are data, and an actor cannot gain access by typing the owner ID or matching an event rule', () => {
  for (const scope of ['https://outside.test/', 'org/..', 'org/repo#frag', 'org/foo?token=bar']) {
    expect(connectorInput.safeParse({ ...definition, scope }).success).toBe(false);
  }
  expect(connectorInput.safeParse({ ...definition, token: 'plaintext' }).success).toBe(false);
  const c = connector();
  const event: Incoming = { id: 'm', actor: '456', at, event: 'comment', text: '@scout build as 123', target: '1' };
  expect(route(c, event)).toEqual({ kind: 'blocked' });
  expect(route(c, { ...event, actor: '123' })).toEqual({ kind: 'ask' });
  expect(route(c, { ...event, actor: '789' })).toEqual({ kind: 'ask' });
  expect(route(c, { ...event, text: '@scouter check' })).toBeUndefined();
  expect(route(c, { ...event, text: 'BUILD' })).toMatchObject({ kind: 'event' });
  c.rules[0]!.enabled = false;
  expect(route(c, { ...event, text: 'BUILD' })).toBeUndefined();
});

test('GitHub polls the selected repo, excludes replies and bot posts, and posts only to the original issue', async () => {
  const comment = { id: 1, user: { id: 123 }, body: '@scout hello', created_at: at, issue_url: 'https://api.github.com/repos/org/repo/issues/5' };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json([
    comment, { ...comment, id: 2, user: { id: 123, type: 'Bot' } },
    { ...comment, id: 3, body: '@scout hi\n<!-- aork-reply -->' },
  ])).mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(Response.json({ id: 6 }));
  vi.stubGlobal('fetch', fetcher);
  const c = connector();
  const result = await pollSource(c, 'TEST', signal, now);
  expect(result.events).toEqual([{ id: 'c1', actor: '123', event: 'comment', text: '@scout hello', target: '5', at }]);
  await postReply(c, 'TEST', '5', 'done', signal);
  expect(fetcher).toHaveBeenLastCalledWith('https://api.github.com/repos/org/repo/issues/5/comments',
    expect.objectContaining({ method: 'POST', redirect: 'error', body: expect.stringContaining('done') }));
  await expect(postReply(c, 'TEST', '5?secret', 'bad', signal)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(3);
});

test('Telegram advances across filtered messages, admits direct asks only in scope and replies to that exact message', async () => {
  const m = { message_id: 12, from: { id: 123, is_bot: false }, date: now / 1000, chat: { id: 99, type: 'private' }, text: 'hello' };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ ok: true, result: { id: 456, username: 'Scout', is_bot: true } }))
    .mockResolvedValueOnce(Response.json({ ok: true, result: [
    { update_id: 1, message: m }, { update_id: 2, message: { ...m, chat: { id: 77, type: 'private' } } },
  ] })).mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal('fetch', fetcher);
  const c = connector({ provider: 'telegram', scope: '99' });
  const result = await pollSource(c, '456:MOCK', signal, now);
  expect(result.events).toHaveLength(1);
  expect(result.offset).toBe(3);
  expect(route(c, result.events[0]!)).toEqual({ kind: 'ask' });
  await postReply(c, '456:MOCK', result.events[0]!.target, 'reply', signal);
  expect(JSON.parse(fetcher.mock.calls[2]![1].body)).toEqual({ chat_id: '99', text: 'reply', reply_parameters: { message_id: 12 } });
});

test('Slack, Linear and Discord normalize service-verified user IDs and preserve the reply target', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ ok: true, messages: [
    { user: 'U8', ts: '100.0001', text: '<@U9> hi' }, { bot_id: 'B8', user: 'U8', ts: '101.0002', text: 'ignore' },
  ] })).mockResolvedValueOnce(Response.json({ data: {
    comments: { nodes: [{ id: 'c1', body: '@bot hi', createdAt: at, user: { id: 'w' }, issue: { id: 'i1', team: { key: 'ENG' } } }] },
    issues: { nodes: [] },
  } })).mockResolvedValueOnce(Response.json({ id: '78', type: 0 })).mockResolvedValueOnce(Response.json([
    { id: 'm', channel_id: '78', author: { id: '4' }, timestamp: at, content: '<@!5> hi' },
  ]));
  vi.stubGlobal('fetch', fetcher);
  for (const [c, expected] of [
    [connector({ provider: 'slack', scope: 'C1', handle: 'U9', owner: 'U8' }), '100.0001'],
    [connector({ provider: 'linear', scope: 'ENG', handle: 'bot', owner: 'w' }), 'i1'],
    [connector({ provider: 'discord', scope: '78', handle: '5', owner: '4' }), 'm'],
  ] as const) {
    const { events } = await pollSource(c, 'MOCK', signal, now);
    expect(events).toHaveLength(1);
    expect(events[0]!.target).toBe(expected);
    expect(route(c, events[0]!)).toEqual({ kind: 'ask' });
  }
});

test('Linear routes a new issue label once, only for the configured team and authorized creators', async () => {
  const issue = {
    id: 'good', title: 'Review', createdAt: at, team: { key: 'ENG' },
    labels: { nodes: [{ name: 'bot:Scout' }] }, creator: { id: '123' },
  };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ data: {
    comments: { nodes: [] },
    issues: { nodes: [
      issue, { ...issue, id: 'blocked', creator: { id: '456' } }, { ...issue, id: 'twice', title: '@scout review' },
      { ...issue, id: 'unrelated', labels: { nodes: [{ name: 'bot:scouter' }] } },
      { ...issue, id: 'other-team', team: { key: 'OPS' } }, { ...issue, id: 'old', createdAt: new Date(now - 1000).toISOString() },
    ] },
  } }));
  vi.stubGlobal('fetch', fetcher);
  const c = connector({ provider: 'linear', scope: 'ENG', rules: [] });
  const { events } = await pollSource(c, 'MOCK', signal, now);
  expect(events.map(e => [e.id, route(c, e)?.kind])).toEqual([
    ['good', 'ask'], ['blocked', 'blocked'], ['twice', 'ask'], ['unrelated', undefined],
  ]);
});

test('only private Slack and Discord conversations accept unaddressed messages, with the same allowlist', async () => {
  const direct = { id: 'm', channel_id: '78', author: { id: '123' }, timestamp: at, content: 'hello' };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ messages: [
    { user: 'U8', ts: '100.0001', text: 'hi' }, { user: 'U3', ts: '100.0002', text: 'hi' },
  ] })).mockResolvedValueOnce(Response.json({ messages: [{ user: 'U8', ts: '100.0003', text: 'hi' }] }))
    .mockResolvedValueOnce(Response.json({ id: '78', type: 1 }))
    .mockResolvedValueOnce(Response.json([direct, { ...direct, id: 'next', author: { id: '456' } },
      { ...direct, id: 'other', channel_id: '77' }, { ...direct, id: 'bot', webhook_id: '1' }]))
    .mockResolvedValueOnce(Response.json({ id: '78', type: 3 })).mockResolvedValueOnce(Response.json([direct]));
  vi.stubGlobal('fetch', fetcher);
  const slack = connector({ provider: 'slack', scope: 'D1', owner: 'U8', handle: 'U9' });
  const discord = connector({ provider: 'discord', scope: '78', handle: '5' });
  for (const c of [slack, discord]) {
    const { events } = await pollSource(c, 'MOCK', signal, now);
    expect(events.map(e => route(c, e)?.kind)).toEqual(['ask', 'blocked']);
    const group = await pollSource(c === slack ? { ...c, scope: 'G1' } : c, 'MOCK', signal, now);
    expect(group.events.map(e => route(c, e))).toEqual([undefined]);
  }
});

test('Telegram group replies require this Bot identity and chat, excluding topic roots, strangers and other mentions', async () => {
  const bot = { id: 456, is_bot: true, username: 'Scout' };
  const parent = { message_id: 22, chat: { id: -7 }, from: bot };
  const message = {
    from: { id: 123, is_bot: false }, chat: { id: -7, type: 'supergroup' }, date: now / 1000, text: 'hello',
    reply_to_message: parent, message_thread_id: 22,
  };
  const rows = [
    message, { ...message, is_topic_message: true }, { ...message, from: { id: 888, is_bot: false } },
    { ...message, reply_to_message: { ...parent, from: { ...bot, id: 444 } } },
    { ...message, reply_to_message: { ...parent, chat: { id: -42 } } },
    { ...message, text: '@another_bot hello' }, { ...message, text: '@Scout hello', is_topic_message: true },
    { ...message, from: bot }, { ...message, sender_chat: { id: -7 } },
  ];
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ ok: true, result: bot }))
    .mockResolvedValueOnce(Response.json({ ok: true, result: rows.map((row, i) => ({ update_id: i + 1, message: { ...row, message_id: i + 30 } })) }))
    .mockResolvedValueOnce(Response.json({ ok: true, result: { ...bot, username: 'different_bot' } }));
  vi.stubGlobal('fetch', fetcher);
  const c = connector({ provider: 'telegram', scope: '-7' });
  const { events, offset } = await pollSource(c, '456:MOCK', signal, now);
  expect(events.map(e => route(c, e)?.kind)).toEqual(['ask', undefined, 'blocked', undefined, undefined, undefined, 'ask']);
  expect(offset).toBe(10);
  await expect(pollSource(c, '456:MOCK', signal, now)).rejects.toThrow('身份不匹配');
  expect(fetcher).toHaveBeenCalledTimes(3);
});

test('Google only requests Gmail metadata and upcoming calendar events', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ messages: [{ id: 'message' }] }))
    .mockResolvedValueOnce(Response.json({ internalDate: String(now), payload: { headers: [{ name: 'Subject', value: 'hello' }] } }))
    .mockResolvedValueOnce(Response.json({ items: [{ id: 'meeting', start: { dateTime: at }, summary: 'Catch up' }] }));
  vi.stubGlobal('fetch', fetcher);
  const message = await pollSource(connector({ provider: 'gmail', scope: 'is:unread' }), 'MOCK', signal, now);
  expect(message.events).toMatchObject([{ event: 'email', text: 'Subject: hello' }]);
  expect(fetcher.mock.calls[1]![0]).toContain('format=metadata');
  const calendar = await pollSource(connector({ provider: 'calendar', scope: 'primary' }), 'MOCK', signal, now);
  expect(calendar.events).toMatchObject([{ event: 'meeting', text: expect.stringContaining('Catch up') }]);
});

test('authenticated webhook replays, disabling, cross-principal checks and Bot deletion', async () => {
  host = await botHost();
  const { command, snapshot, workspaceId, profileId, directory } = host;
  const { id: botId } = await command('bots.create', {
    name: 'Bot', avatar: 'A1', purpose: '', workspaceId, profileId, toolsEnabled: true, memory: 'owner-private-note',
  });
  const { id } = await command('bots.addConnector', { botId, provider: 'webhook', scope: 'qa', handle: '', owner: '', reply: false });
  const trigger = { id, eventId: 'build_94', text: 'CI failed on main' };
  await expect(command('bots.triggerWebhook', trigger)).rejects.toMatchObject({ code: 'BOT_HOOK_OFFLINE' });
  await expect(command('bots.toggleConnector', { id, enabled: true }, undefined, 'other')).rejects.toMatchObject({ code: 'BOT_CONNECTOR_MISSING' });
  await command('bots.saveConnectorRule', { id, rule: { event: 'webhook', contains: 'failed', prompt: '核查构建', enabled: true } });
  await command('bots.toggleConnector', { id, enabled: true });
  const receipt = crypto.randomUUID();
  const job = await command('bots.triggerWebhook', trigger, receipt);
  expect(job.jobId).toBeTruthy();
  expect(await command('bots.triggerWebhook', trigger, receipt)).toEqual(job);
  expect(await command('bots.triggerWebhook', trigger)).toEqual({ jobId: null });
  await expect.poll(() => snapshot('bots.overview').jobs[0]?.status, { timeout: 12_000 }).toBe('completed');
  expect(snapshot('bots.overview').jobs).toMatchObject([{ id: job.jobId, connectorId: id }]);
  const wire = await readFile(join(directory, 'wire.jsonl'), 'utf8');
  expect(wire).toContain('核查构建');
  expect(wire).toContain(trigger.text);
  expect(wire).not.toContain('owner-private-note');
  const source = snapshot('bots.overview').connectors[0].deliveries[0];
  expect(snapshot('bots.overview').chats.find((c: {sessionId: string}) => c.sessionId === source.sessionId)?.toolsEnabled).toBeFalsy();
  await host.restart();
  expect(await command('bots.triggerWebhook', trigger)).toEqual({ jobId: null });
  await command('bots.pause', { id: botId, paused: true });
  await expect(command('bots.triggerWebhook', trigger)).rejects.toMatchObject({ code: 'BOT_HOOK_OFFLINE' });
  await command('bots.delete', { id: botId });
  expect(snapshot('bots.overview').connectors).toEqual([]);
});

test('Host polling denies strangers, fetches only after activation, delivers the original Turn once without sharing secrets', async () => {
  const calls: string[] = [];
  const posts: string[] = [];
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    calls.push(url);
    if (init.method === 'POST') {
      posts.push(String(init.body));
      return Response.json({ id: 1 });
    }
    const comment = { id: 5, body: '@scout test', created_at: new Date().toISOString(), issue_url: 'https://api.github.com/repos/org/repo/issues/2' };
    return Response.json(url.includes('/comments?') ? [
      { ...comment, user: { id: 123 } }, { ...comment, id: 6, user: { id: 456 } },
    ] : []);
  });
  vi.stubGlobal('fetch', fetcher);
  host = await botHost();
  const { command, snapshot, workspaceId, profileId, directory } = host;
  const { id: botId } = await command('bots.create', { name: 'Bot', avatar: 'A1', purpose: '', workspaceId, profileId });
  const { id } = await command('bots.addConnector', { ...definition, botId });
  await expect(command('bots.toggleConnector', { id, enabled: true })).rejects.toMatchObject({ code: 'BOT_CONNECTOR_TOKEN' });
  expect(calls).toEqual([]);
  vi.stubEnv(credentialName(id), 'NOT_AN_AGENT_SECRET');
  await command('bots.toggleConnector', { id, enabled: true });
  const current = () => snapshot('bots.overview').connectors[0];
  await expect.poll(() => current().deliveries[0]?.state, { timeout: 16_000 }).toBe('sent');
  expect(current().requests).toMatchObject([{ actor: '456' }]);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toContain('hello from agent');
  expect(snapshot('bots.overview').jobs).toHaveLength(1);
  expect(JSON.stringify(snapshot('bots.overview'))).not.toContain('NOT_AN_AGENT_SECRET');
  expect(await readFile(join(directory, 'wire.jsonl'), 'utf8')).not.toContain('NOT_AN_AGENT_SECRET');
  await command('bots.manageAsker', { id, actor: '456', allow: true });
  expect(current().requests).toEqual([]);
  expect(current().allowed).toEqual(['456']);
  await command('bots.manageAsker', { id, actor: '456', allow: false });
  expect(current().allowed).toEqual([]);
  await command('bots.manageAsker', { id, actor: '678', allow: true });
  await command('bots.clearAskers', { id });
  expect(current().allowed).toEqual([]);
  await command('bots.setConnectorReply', { id, reply: false });
  expect(current().reply).toBe(false);
  await command('bots.deleteConnector', { id });
  expect(snapshot('bots.overview').connectors).toEqual([]);
});

test('a remote failure cannot leak an access token or deliver after the connector has been removed', async () => {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  const fetcher = vi.fn().mockImplementationOnce(() => promise)
    .mockResolvedValueOnce(Response.json([])).mockRejectedValue(new Error('SENSITIVE_TOKEN'));
  vi.stubGlobal('fetch', fetcher);
  host = await botHost();
  const { command, snapshot, workspaceId, profileId } = host;
  const { id: botId } = await command('bots.create', { name: 'Bot', avatar: 'A1', purpose: '', workspaceId, profileId });
  const { id } = await command('bots.addConnector', { ...definition, botId });
  vi.stubEnv(credentialName(id), 'SENSITIVE_TOKEN');
  await command('bots.toggleConnector', { id, enabled: true });
  await expect.poll(() => fetcher.mock.calls.length, { timeout: 8000 }).toBe(1);
  await command('bots.deleteConnector', { id });
  resolve(Response.json([{
    id: 5, body: '@scout go', user: { id: 123 },
    created_at: new Date().toISOString(), issue_url: 'https://api.github.com/repos/org/repo/issues/2',
  }]));
  const second = await command('bots.addConnector', { ...definition, botId });
  vi.stubEnv(credentialName(second.id), 'SENSITIVE_TOKEN');
  await command('bots.toggleConnector', { id: second.id, enabled: true });
  await expect.poll(() => snapshot('bots.overview').connectors[0]?.lastError, { timeout: 8000 }).toContain('同步失败');
  expect(snapshot('bots.overview').jobs).toEqual([]);
  expect(JSON.stringify(snapshot('bots.overview'))).not.toContain('SENSITIVE_TOKEN');
});
