import { expect, test } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  SESSION_BACKGROUND_TASKS, SESSION_BACKGROUND_TASK_INDEX, backgroundTasksSchema, backgroundTaskIndexSchema,
} from '@aork/contracts/session';
import { sessionEnvironment, sessionHost } from './fixtures/session-host.js';
import { entry, resource, snapshot, waitFor } from './fixtures/context-handoff.js';

// The launcher acknowledges the handoff immediately. Its task finishes during a later Turn.
const agent = `import { createInterface } from 'node:readline';
const sessionId = 'bash-native';
const send = data => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\\n');
const update = data => send({ method:'session/update', params: { sessionId, update:data } });
for await (const line of createInterface({input:process.stdin})) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') send({id, result:{protocolVersion:1, agentCapabilities:{}, authMethods:[]}});
  if (method === 'session/new') send({id, result:{sessionId}});
  if (method !== 'session/prompt') continue;
  const toolCallId = 'build';
  const asyncTaskId = 'task-1';
  if (params.prompt[0].text === 'start') {
    update({sessionUpdate:'tool_call',toolCallId:'regular',title:'echo hello',kind:'execute',status:'completed',rawInput:{command:'echo hello'},rawOutput:'Command running in background'});
    update({sessionUpdate:'tool_call',toolCallId,title:'pnpm run build',kind:'execute',status:'in_progress',
      rawInput:{command:'pnpm run build',description:'构建应用',run_in_background:true,env:'private-sentinel'}});
    update({sessionUpdate:'async_task_spawned',asyncTaskId,toolCallId,taskType:'shell',description:'构建应用',outputFilePath:'private-sentinel'});
    update({sessionUpdate:'tool_call_update',toolCallId,status:'completed',rawOutput:{backgroundTaskId:asyncTaskId}});
    update({sessionUpdate:'async_task_spawned',asyncTaskId:'task-2',taskType:'shell',description:'独立任务'});
    update({sessionUpdate:'async_task_progress',asyncTaskId,description:'构建中'});
    update({sessionUpdate:'async_task_state_update',asyncTaskId,toolCallId:'wrong',state:'failed'});
  } else {
    update({sessionUpdate:'async_task_state_update',asyncTaskId,summary:'已构建',state:'completed'});
    update({sessionUpdate:'async_task_progress',asyncTaskId,description:'stale progress'});
    update({sessionUpdate:'async_task_state_update',asyncTaskId:'task-2',state:'failed',summary:'失败'});
  }
  send({id,result:{stopReason:'end_turn'}});
}`;

test('background shell snapshots distinguish the launcher from its task and keep late results on their original Turn', async () => {
  const f = await sessionHost();
  try {
    await writeFile(join(f.directory, 'controlled-agent.mjs'), agent);
    const env = await sessionEnvironment(f);
    const { result: session } = await (await f.command('sessions.create', env.input)).json();
    const sessionId = session.id;
    await f.command('sessions.startRun', { sessionId });
    await waitFor(f, async () => (await entry(f, sessionId)).execution.state === 'ready');
    const tasks = async () => backgroundTasksSchema.parse((await (await snapshot(f, SESSION_BACKGROUND_TASKS, { sessionId })).json()).snapshot).tasks;
    const index = async () => backgroundTaskIndexSchema.parse((await (await snapshot(f, SESSION_BACKGROUND_TASK_INDEX, {})).json()).snapshot).items;
    async function prompt(text: string) {
      const { result } = await (await f.command('sessions.sendText', { sessionId, text })).json();
      await waitFor(f, async () => {
        const latest = (await (await resource(f, 'sessions.timeline', 'sessionId=' + sessionId)).json()).turns.at(-1);
        return latest?.id === result.id && latest.state === 'completed';
      });
      return result.id;
    }

    const first = await prompt('start');
    const running = await tasks();
    expect(running).toHaveLength(2);
    expect(JSON.stringify(running)).not.toContain('private-sentinel');
    expect(running.find(item => item.tool.toolCallId === 'build')?.tool).toMatchObject({
      turnId: first, status: 'completed', input: 'pnpm run build', text: '构建中',
      detail: { kind: 'bash', background: true, taskId: 'task-1', status: 'in_progress', startedAt: expect.any(String) },
    });
    expect((await index()).map(item => item.status)).toEqual(['running', 'running']);

    await prompt('finish');
    const settled = await tasks();
    expect(settled).toHaveLength(2);
    expect(settled.every(item => item.turn.id === first)).toBe(true);
    expect(settled.map(item => item.tool)).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: '已构建', detail: expect.objectContaining({ taskId: 'task-1', status: 'completed' }) }),
      expect.objectContaining({ text: '失败', detail: expect.objectContaining({ taskId: 'task-2', status: 'failed' }) }),
    ]));
    expect((await index()).map(item => item.status).sort()).toEqual(['completed', 'failed']);
  } finally { await f.close(); }
});
