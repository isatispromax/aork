import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { SessionsProjection, SessionTimeline, Turn } from '@aork/contracts/session';
import type { Bot, BotsOverview, Chat } from '../plugins/bots/src/types.js';
import { botHost } from './fixtures/bot-host.js';

const wait = { timeout: 12_000, interval: 100 };

async function setup() {
  // A non-zero delay makes the controlled ACP Agent send both a thought and a public reply.
  const host = await botHost(80);
  onTestFinished(host.close);
  const { command, snapshot, workspaceId, profileId } = host;
  const overview = () => snapshot<BotsOverview>('bots.overview');
  const session = (sessionId: string) => snapshot<SessionsProjection>('sessions.overview').sessions.find(s => s.session.id === sessionId)!;
  const timeline = (sessionId: string) => snapshot<SessionTimeline>('sessions.timeline', { sessionId });
  const spec = { workspaceId, profileId, avatar: 'A1', name: '开发助手', purpose: '核对代码改动' };
  async function talk(sessionId: string, text: string) {
    const { runId } = await command<{ runId: string }>('sessions.startRun', { sessionId });
    await expect.poll(() => session(sessionId).execution.state, wait).toBe('ready');
    const turn = await command<Turn>('sessions.sendText', { sessionId, text });
    await expect.poll(() => session(sessionId).currentTurn, wait).toMatchObject({ id: turn.id, state: 'completed' });
    await command('sessions.endRun', { runId });
    await expect.poll(() => session(sessionId).execution.state, wait).toBe('stopped');
    return turn.id;
  }
  return { ...host, spec, overview, session, timeline, talk };
}

test('switching a legacy Bot profile starts fresh within the same Workspace and retains the original chat', async () => {
  const { command, directory, spec, overview, session, timeline, talk, restart } = await setup();
  const { id, homeSessionId: original } = await command<Bot>('bots.create', spec);
  const first = '这次发布的代号是银杏';
  await talk(original, first);
  const history = timeline(original);
  expect(history.messages.map(m => m.text)).toContain('private notes');
  const { id: profileId } = await command<{ id: string }>('agents.createProfile', {
    name: 'Alternate Agent', providerId: 'session.plain', parameters: {}, versionRequirement: '^1.0.0', authentication: 'none',
  });
  const { homeSessionId: next } = await command<Bot>('bots.update', { ...spec, id, profileId });
  expect(next).not.toBe(original);
  await restart();
  expect(overview().chats).toEqual(expect.arrayContaining([
    expect.objectContaining({ sessionId: original, kind: 'chat' }),
    expect.objectContaining({ sessionId: next, kind: 'home' }),
  ]));
  expect(session(original).session.profile.id).toBe(spec.profileId);
  expect(session(next).session.profile.id).toBe(profileId);
  expect(session(next).session.forkedFrom).toBeUndefined();
  expect(timeline(next).turns).toEqual([]);
  expect(timeline(next).completedReplies).toEqual([]);
  const question = '发布代号是什么？';
  await talk(next, question);
  const prompts = (await readFile(join(directory, 'wire.jsonl'), 'utf8')).trim().split('\n');
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).not.toContain(first);
  expect(prompts[1]).not.toContain('hello from agent');
  expect(prompts[1]).toContain(question);
  expect(prompts[1]).not.toContain('private notes');
  expect(timeline(next).messages.filter(m => m.role === 'user').map(m => m.text)).toEqual([question]);
  expect(timeline(original)).toEqual(history);

  const other = join(dirname(directory), 'other-workspace');
  await mkdir(other);
  const { id: workspaceId } = await command<{ id: string }>('workspace.create', { workspace: { directory: other } });
  const { homeSessionId: moved } = await command<Bot>('bots.update', { ...spec, id, profileId, workspaceId });
  expect(session(moved).session.forkedFrom).toBeUndefined();
  expect(timeline(moved).turns).toEqual([]);
  await talk(moved, '检查新项目');
  const prompt = await readFile(join(other, 'wire.jsonl'), 'utf8');
  expect(prompt).toContain('检查新项目');
  for (const previous of [first, question, 'hello from agent', 'private notes']) expect(prompt).not.toContain(previous);
});

test('bots.ask fails before dispatch when the Agent cannot honor a required permission mode', async () => {
  const { command, directory, spec, overview, session, timeline } = await setup();
  const configuration = { '$mode': 'unavailable' };
  const { id } = await command<Bot>('bots.create', { ...spec, configuration });
  const chat = await command<Chat>('bots.ask', { id, text: '仅在指定模式下执行' });
  expect(chat.configuration).toEqual(configuration);
  await expect.poll(() => overview().jobs[0], wait).toMatchObject({ sessionId: chat.sessionId, status: 'failed' });
  expect(session(chat.sessionId).execution).toMatchObject({ state: 'stopped', reason: expect.stringContaining('启动选项') });
  expect(timeline(chat.sessionId).turns).toEqual([]);
  await expect(readFile(join(directory, 'wire.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });
});
