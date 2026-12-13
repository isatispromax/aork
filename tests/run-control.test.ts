import { expect, test, vi } from 'vitest';
import type { SessionEntry } from '@aork/contracts/session';
import { runStatusText } from '../plugins/sessions/src/data.ts';
import { composerState } from '../plugins/sessions/src/composer-draft.ts';
import { readFirstSendState, retryFirstSend, updateFirstSendState } from '../plugins/sessions/src/first-send.ts';
import { processLabel, runControl } from '../plugins/sessions/src/run-control.ts';

function session() {
  const identity = 'reader';
  const sessionId = crypto.randomUUID();
  const command = vi.fn().mockResolvedValue({});
  const store = composerState(`aork.composer:${identity}:${sessionId}`);
  const controls = (state: SessionEntry['execution']['state'], generation = 1, error = '') => {
    const entry = {
      session: { id: sessionId, status: 'open' },
      execution: state === 'not-started' ? { state } : { state, generation, runId: `run-${generation}` },
      environment: { status: 'open', directory: { status: 'available' } },
    } as SessionEntry;
    return runControl({ command }, identity, sessionId, entry, error);
  };
  return { command, controls, store, identity, sessionId };
}

test('the header and composer share one start and wait for the observed Run before enabling another action', async () => {
  const { controls, command, sessionId } = session();
  const header = controls('not-started');
  const composer = controls('not-started');
  const start = header.change('start');
  await composer.change('start');
  await start;
  await composer.change('start');
  expect(command).toHaveBeenCalledExactlyOnceWith('sessions.startRun', { sessionId }, expect.any(String), { version: 1 });
  expect(controls('not-started')).toMatchObject({ state: 'starting', canStart: false, canStop: false });
  expect(controls('starting')).toMatchObject({ state: 'starting', canStop: true });
  expect(controls('ready')).toMatchObject({ state: 'ready', canStart: false, canStop: true });
});

test('a process stop targets the displayed Run and reconnect neither sends the draft nor resumes a queue', async () => {
  const { controls, command, sessionId, store } = session();
  const draft = { text: 'still editing', commandId: crypto.randomUUID() };
  store.save(draft);
  await controls('ready').change('stop');
  expect(controls('ready')).toMatchObject({ state: 'stopping', canStart: false, canStop: false });
  await controls('stopping').change('start');
  await controls('stopped').change('start');
  expect(controls('stopped')).toMatchObject({ state: 'starting', canStart: false });
  expect(controls('ready', 2)).toMatchObject({ state: 'ready', canStop: true });
  expect(command.mock.calls.map(([name, payload]) => [name, payload])).toEqual([
    ['sessions.endRun', { runId: 'run-1' }], ['sessions.startRun', { sessionId }],
  ]);
  expect(store.getSnapshot().draft).toEqual(draft);
});

test('a lost stop receipt retries the same command and a later Run gets a fresh ID', async () => {
  const { controls, command } = session();
  command.mockRejectedValueOnce(new Error('lost receipt'));
  await controls('ready').change('stop');
  expect(controls('ready')).toMatchObject({ error: 'lost receipt', canStop: true });
  await controls('ready').change('stop');
  expect(command.mock.calls[0]).toEqual(command.mock.calls[1]);
  await controls('ready', 2).change('stop');
  expect(command.mock.calls[2]?.[1]).toEqual({ runId: 'run-2' });
  expect(command.mock.calls[2]?.[2]).not.toBe(command.mock.calls[0]?.[2]);
});

test('unknown ownership blocks both controls and a failed directory check blocks only starting', async () => {
  const { controls, command } = session();
  await controls('unknown').change('start');
  await controls('unknown').change('stop');
  await controls('stopped', 1, 'directory check failed').change('start');
  expect(command).not.toHaveBeenCalled();
  expect(controls('ready', 1, 'directory check failed').canStop).toBe(true);
});

test('stopping before the first prompt holds it for explicit retry with a new start ID and the original send ID', async () => {
  const { controls, command, identity, sessionId } = session();
  const first = { text: 'hold me', configuration: { options: {} }, attachments: [], startCommandId: crypto.randomUUID(), sendCommandId: crypto.randomUUID() };
  updateFirstSendState(identity, sessionId, { first, stage: 'configuring' });
  await controls('ready').change('stop');
  expect(readFirstSendState(identity, sessionId)).toMatchObject({ abort: true, first: { ...first, paused: true } });
  updateFirstSendState(identity, sessionId, { stage: '', error: 'stopped' });
  await controls('stopped').change('start');
  expect(readFirstSendState(identity, sessionId).abort).toBe(true);
  expect(command.mock.calls.map(([name]) => name)).toEqual(['sessions.endRun', 'sessions.startRun']);
  retryFirstSend(identity, sessionId);
  const retry = readFirstSendState(identity, sessionId);
  expect(retry.abort).toBe(false);
  expect(retry.first?.startCommandId).not.toBe(first.startCommandId);
  expect(retry.first?.sendCommandId).toBe(first.sendCommandId);
});

test('reconnecting after failed startup keeps the first input paused and a confirmed end allows retrying with a fresh start ID', async () => {
  const { controls, identity, sessionId } = session();
  const first = { text: 'not yet', configuration: { options: {} }, attachments: [], startCommandId: crypto.randomUUID(), sendCommandId: crypto.randomUUID() };
  const failed = { first, stage: '' as const, error: 'failed to start', abort: false };
  updateFirstSendState(identity, sessionId, failed);
  await controls('stopped').change('start');
  expect(readFirstSendState(identity, sessionId)).toMatchObject({ abort: true, first: { ...first, paused: true } });

  updateFirstSendState(identity, sessionId, failed);
  retryFirstSend(identity, sessionId, true);
  expect(readFirstSendState(identity, sessionId).first?.startCommandId).not.toBe(first.startCommandId);
  expect(readFirstSendState(identity, sessionId).first?.sendCommandId).toBe(first.sendCommandId);
});

test('the header distinguishes idle, work, cancellation, disconnection and reconnection', () => {
  const entry = { session: { status: 'open' }, execution: { state: 'ready', generation: 1 } } as SessionEntry;
  const label = (state: string) => processLabel({ ...entry, currentTurn: { state } } as SessionEntry);
  expect(processLabel(entry)).toBe('运行已就绪');
  expect(label('running')).toBe('进程运行中');
  expect(label('cancelling')).toBe('正在取消任务');
  expect(processLabel(entry, 'stopping')).toBe('正在停止');
  const stopped = { ...entry, execution: { state: 'stopped', generation: 1 } } as SessionEntry;
  expect(processLabel(stopped)).toBe('运行已结束');
  const reason = 'Host shutdown stopped managed execution.';
  const disconnected = { ...entry, execution: { ...stopped.execution, reason } } as SessionEntry;
  expect(processLabel(disconnected)).toBe('已断开');
  expect(runStatusText(reason)).toContain('主机服务关闭');
  expect(processLabel(disconnected, 'starting')).toBe('正在重连');
  expect(processLabel(entry, 'unknown')).toBe('运行状态未知');
});
