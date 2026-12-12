import { expect, test } from 'vitest';
import { writeFile, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionTimelineSchema, type Session, type SessionEntry, type Turn } from '@aork/contracts/session';
import { entry, handoffHost, resource, waitFor, wire } from './fixtures/context-handoff.js';
import { sessionEnvironment, sessionHost } from './fixtures/session-host.js';

test('forks an exact completed turn, persists its independent history and continues on another Agent', async () => {
  const { f, env, altProfile } = await handoffHost();
  try {
    async function command<T>(name: string, payload: unknown, commandId?: string): Promise<T> {
      const response = await f.command(name, payload, commandId);
      const receipt = await response.json();
      expect(response.status, JSON.stringify(receipt)).toBe(200);
      return receipt.result as T;
    }

    async function timeline(sessionId: string) {
      const response = await resource(f, 'sessions.timeline', `sessionId=${sessionId}`);
      expect(response.status).toBe(200);
      return sessionTimelineSchema.parse(await response.json());
    }

    async function send(sessionId: string, text: string) {
      const turn = await command<Turn>('sessions.sendText', { sessionId, text });
      await waitFor(f, async () => (await timeline(sessionId)).turns.some(item => item.id === turn.id && item.state === 'completed'));
      return turn;
    }

    const source = await command<Session>('sessions.create', env.input);
    await command('sessions.startRun', { sessionId: source.id });
    await waitFor(f, async () => (await entry(f, source.id)).execution.state === 'ready');
    const cutoff = await send(source.id, 'PARENT_DISCOVERY_42');
    const future = await send(source.id, 'PARENT_LATER_87');
    const commandId = crypto.randomUUID();
    const forkInput = { sourceSessionId: source.id, sourceTurnId: cutoff.id, profileId: altProfile.id };
    const branch = await command<Session>('sessions.fork', forkInput, commandId);
    expect(await command('sessions.fork', forkInput, commandId)).toEqual(branch);
    expect(branch).toMatchObject({
      workspaceId: source.workspaceId,
      profileId: altProfile.id,
      profile: { providerId: 'session.alternate' },
      forkedFrom: { sessionId: source.id, turnId: cutoff.id },
    });
    expect(branch.id).not.toBe(source.id);
    await command('sessions.startRun', { sessionId: branch.id });
    await waitFor(f, async () => (await entry(f, branch.id)).execution.state === 'ready');
    expect((await entry(f, source.id)).execution.state).toBe('ready');

    const inherited = await timeline(branch.id);
    expect(inherited.turns).toHaveLength(1);
    expect(inherited.turns[0]).toMatchObject({ sessionId: branch.id, inherited: true, state: 'completed' });
    expect(inherited.turns[0]!.id).not.toBe(cutoff.id);
    expect(inherited.messages.map(message => message.text)).toEqual(['PARENT_DISCOVERY_42', 'native-a acknowledged']);
    expect(inherited.completedReplies).toEqual([]);
    const turnPage = await resource(f, 'sessions.turn', `turnId=${inherited.turns[0]!.id}`);
    expect(await turnPage.json()).toMatchObject({ sessionId: branch.id, input: { text: 'PARENT_DISCOVERY_42' } });

    const wrongSource = await f.command('sessions.fork', { sourceSessionId: branch.id, sourceTurnId: future.id });
    expect(wrongSource.status).toBe(409);
    expect(await wrongSource.json()).toMatchObject({ error: { code: 'SESSION_FORK_POINT_UNAVAILABLE' } });

    const afterFork = await send(source.id, 'original still advances independently');
    expect(afterFork.acceptanceOrder).toBeGreaterThan(future.acceptanceOrder);
    const latest = await command<Session>('sessions.fork', { sourceSessionId: source.id });
    expect(latest.forkedFrom?.turnId).toBe(afterFork.id);
    expect(latest.profile).toEqual(source.profile);

    await command('sessions.endRun', { runId: (await entry(f, source.id)).execution.runId });
    await waitFor(f, async () => (await entry(f, source.id)).execution.state === 'stopped');
    await command('sessions.archive', { id: source.id });

    await send(branch.id, 'BRANCH_FIRST_MESSAGE');
    await send(branch.id, 'BRANCH_SECOND_MESSAGE');
    const prompts = (await wire(f, 'b')).filter(item => item.method === 'session/prompt');
    expect(prompts).toHaveLength(2);
    expect(prompts[0].params.prompt[0].text).toMatch(/PARENT_DISCOVERY_42[\s\S]*native-a acknowledged[\s\S]*BRANCH_FIRST_MESSAGE/);
    expect(prompts[0].params.prompt[0].text).not.toContain('PARENT_LATER_87');
    expect(prompts[1].params.prompt[0].text).toBe('BRANCH_SECOND_MESSAGE');

    const branchTimeline = await timeline(branch.id);
    expect(branchTimeline.messages.filter(message => message.role === 'user').map(message => message.text))
      .toEqual(['PARENT_DISCOVERY_42', 'BRANCH_FIRST_MESSAGE', 'BRANCH_SECOND_MESSAGE']);
    const nested = await command<Session>('sessions.fork', { sourceSessionId: branch.id, sourceTurnId: inherited.turns[0]!.id });
    expect((await timeline(nested.id)).messages.map(message => message.text)).toEqual(['PARENT_DISCOVERY_42', 'native-a acknowledged']);
    expect((await timeline(source.id)).turns.map(turn => turn.id)).toEqual([cutoff.id, future.id, afterFork.id]);

    await f.restart();
    expect((await entry(f, branch.id)).session.forkedFrom).toEqual(branch.forkedFrom);
    expect((await timeline(branch.id)).turns[0]!.id).toBe(inherited.turns[0]!.id);
  } finally {
    await f.close();
  }
}, 30_000);

test('uses a fresh native fork when the ACP cursor matches, and restores acknowledged choices on fresh Runs', async () => {
  const f = await sessionHost();
  try {
    const log = join(f.directory, 'fork-wire.log');
    const declineFork = join(f.directory, 'decline-fork');
    const reuseId = join(f.directory, 'reuse-child-id');
    const declineConfig = join(f.directory, 'decline-config');
    await writeFile(join(f.directory, 'controlled-agent.mjs'), `
      import { appendFileSync, existsSync } from 'node:fs';
      import { createInterface } from 'node:readline';
      const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
      let model = 'default';
      let nativeId = existsSync(${JSON.stringify(reuseId)}) ? 'fixed-fork-child' : 'native-test-' + process.pid;
      const options = () => [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options:
        ['default', 'source-choice', 'branch-choice'].map(value => ({ value, name: value })) }];
      for await (const line of createInterface({ input: process.stdin })) {
        const request = JSON.parse(line);
        appendFileSync(${JSON.stringify(log)}, line + '\\n');
        let result;
        if (request.method === 'initialize') result = { protocolVersion: 1, agentInfo: { name: 'test-native-fork', version: '1.2.3' }, agentCapabilities: { sessionCapabilities: { fork: {} } } };
        if (request.method === 'session/new') result = { sessionId: nativeId, configOptions: options() };
        if (request.method === 'session/fork') {
          if (existsSync(${JSON.stringify(declineFork)})) {
            send({ id: request.id, error: { code: -32601, message: 'Fork unavailable' } });
            continue;
          }
          nativeId = 'fixed-fork-child';
          result = { sessionId: nativeId, configOptions: options() };
        }
        if (request.method === 'session/set_config_option') {
          if (existsSync(${JSON.stringify(declineConfig)})) {
            send({ id: request.id, error: { code: -32602, message: 'Configuration rejected' } });
            continue;
          }
          model = request.params.value;
          result = { configOptions: options() };
        }
        if (request.method === 'session/prompt') {
          send({ method: 'session/update', params: { sessionId: nativeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'exactly ' + model } } } });
          result = { stopReason: 'end_turn' };
        }
        if (result) send({ id: request.id, result });
      }
    `);
    const env = await sessionEnvironment(f);

    async function command<T>(name: string, payload: unknown): Promise<T> {
      const response = await f.command(name, payload);
      const receipt = await response.json();
      expect(response.status, JSON.stringify(receipt)).toBe(200);
      return receipt.result as T;
    }

    async function start(sessionId: string) {
      await command('sessions.startRun', { sessionId });
      await waitFor(f, async () => (await entry(f, sessionId)).execution.state === 'ready');
      const value = (await entry(f, sessionId)) as SessionEntry;
      if (value.execution.state !== 'ready') throw new Error('Expected a ready Run');
      return value.execution;
    }

    async function stop(sessionId: string, runId: string) {
      await command('sessions.endRun', { runId, requireIdle: true });
      await waitFor(f, async () => (await entry(f, sessionId)).execution.state === 'stopped');
    }

    async function configure(run: Awaited<ReturnType<typeof start>>, value: string) {
      await command('sessions.configureRun', {
        runId: run.runId, generation: run.generation, expectedRevision: run.negotiated!.revision,
        change: { kind: 'option', configId: 'model', value },
      });
      await waitFor(f, async () => (await entry(f, run.sessionId)).execution.negotiated?.configOptions[0]?.currentValue === value);
    }

    async function send(sessionId: string, text: string) {
      const turn = await command<Turn>('sessions.sendText', { sessionId, text });
      await waitFor(f, async () => (await entry(f, sessionId)).currentTurn?.id === turn.id && (await entry(f, sessionId)).currentTurn?.state === 'completed');
    }

    const parent = await command<Session>('sessions.create', env.input);
    const parentRun = await start(parent.id);
    await configure(parentRun, 'source-choice');
    const stale = await f.command('sessions.sendText', { sessionId: parent.id, text: 'stale draft', expectedConfiguration: { runId: parentRun.runId, revision: parentRun.negotiated!.revision } });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: 'RUN_CONFIGURATION_CHANGED' } });
    await send(parent.id, 'parent text for fallback');
    await stop(parent.id, parentRun.runId);

    const child = await command<Session>('sessions.fork', { sourceSessionId: parent.id });
    const childRun = await start(child.id);
    expect(childRun.negotiated?.configOptions[0]?.currentValue).toBe('source-choice');
    await configure(childRun, 'branch-choice');
    await send(child.id, 'native child prompt');
    await stop(child.id, childRun.runId);
    await writeFile(reuseId, '');
    const childRestarted = await start(child.id);
    expect(childRestarted.negotiated?.configOptions[0]?.currentValue).toBe('branch-choice');
    await send(child.id, 'branch continued after restart');
    await stop(child.id, childRestarted.runId);
    await unlink(reuseId);

    await writeFile(declineFork, '');
    const portable = await command<Session>('sessions.fork', { sourceSessionId: parent.id });
    await start(portable.id);
    await send(portable.id, 'fallback child prompt');

    const requests = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const forks = requests.filter(request => request.method === 'session/fork');
    const prompts = requests.filter(request => request.method === 'session/prompt');
    expect(forks).toHaveLength(2);
    expect(forks[0].params.sessionId).toBe(prompts[0].params.sessionId);
    expect(prompts[1].params.sessionId).not.toBe(prompts[0].params.sessionId);
    expect(prompts[2].params.sessionId).toBe(prompts[1].params.sessionId);
    expect(prompts[1].params.prompt[0].text).toBe('native child prompt');
    expect(prompts[2].params.prompt[0].text).toMatch(/parent text for fallback[\s\S]*native child prompt[\s\S]*branch continued after restart/);
    expect(prompts[3].params.prompt[0].text).toMatch(/parent text for fallback[\s\S]*fallback child prompt/);

    await stop(portable.id, (await entry(f, portable.id)).execution.runId);
    const parentRestarted = await start(parent.id);
    expect(parentRestarted.negotiated?.configOptions[0]?.currentValue).toBe('source-choice');
    await stop(parent.id, parentRestarted.runId);
    await writeFile(declineConfig, '');
    const defaultRun = await start(parent.id);
    expect(defaultRun.negotiated?.configOptions[0]?.currentValue).toBe('default');
    expect(defaultRun.reason).toContain('Agent 无法恢复');
  } finally {
    await f.close();
  }
}, 30_000);
