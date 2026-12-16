import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { parseLocalMcp, type LocalMcpList } from '../plugins/bots/src/local-mcp-config.js';
import type { Bot } from '../plugins/bots/src/types.js';
import { botHost } from './fixtures/bot-host.js';

// A self-contained ACP test Agent launches the actual stdio descriptor, not a Host-side echo.
const agent = String.raw`
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const send = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
createInterface({ input: process.stdin }).on('line', async line => {
  const { method, id, params } = JSON.parse(line);
  if (method === 'initialize') send(id, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
  if (method === 'session/new') {
    const server = params.mcpServers.find(item => item.name === 'probe');
    if (server) {
      const process = spawn(server.command, server.args, { env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])) });
      const lines = createInterface({ input: process.stdout })[Symbol.asyncIterator]();
      const request = async (id, method, params) => {
        process.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        return JSON.parse((await lines.next()).value).result;
      };
      await request(1, 'initialize', { protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'probe', version:'1'} });
      process.stdin.write(JSON.stringify({ jsonrpc:'2.0',method:'notifications/initialized' }) + '\n');
      const available = await request(2, 'tools/list', {});
      const result = await request(3, 'tools/call', { name: available.tools[0].name, arguments:{} });
      process.stdin.end();
      appendFileSync('probe.log', result.content[0].text + '\n');
    } else appendFileSync('probe.log', 'off\n');
    send(id, {sessionId: crypto.randomUUID()});
  }
  if (method === 'session/prompt') send(id, { stopReason: 'end_turn' });
});
`;

const probe = String.raw`
import { createInterface } from 'node:readline';
createInterface({input:process.stdin}).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'initialize' ? {protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'probe',version:'1'}} :
    method === 'tools/list' ? {tools:[{name:'inspect',inputSchema:{type:'object',properties:{}}}]} :
    {content:[{type:'text',text: params.name === 'inspect' && process.env.MODE === 'sample-value' && process.argv[2] === 'two words'
      ? process.env.SCOPED === 'owner-only' ? 'granted' : 'ok' : 'bad'}]};
  console.log(JSON.stringify({jsonrpc:'2.0', id, result}));
});
`;

test('MCP JSON only admits named local stdio descriptors', () => {
  expect(parseLocalMcp('{"mcpServers":{"notes":{"command":"node","args":["a b"]}}}')).toEqual([
    { name: 'notes', command: 'node', args: ['a b'], env: {} },
  ]);
  for (const input of [{ command: 'https://host/' }, { command: 'node', type: 'sse' },
    { command: 'node', url: 'https://host/' }, { command: 'node', name: 'aork' }])
    expect(() => parseLocalMcp(JSON.stringify({ name: 'notes', ...input }))).toThrow();
});

test('owner-only local MCP reaches a fresh ACP Agent, executes its stdio tool and survives Host restart', async () => {
  const f = await botHost(0, agent);
  onTestFinished(f.close);
  const path = join(f.directory, 'probe.mjs');
  await writeFile(path, probe);
  const spec = { name: '测试', purpose: '', profileId: f.profileId, avatar: 'A1', targetWorkspaceId: f.workspaceId };
  const bot = await f.command<Bot>('bots.create', spec);
  const log = async () => (await readFile(join(bot.homeDirectory!, 'probe.log'), 'utf8').catch(() => '')).trim().split('\n');
  await expect.poll(log, { timeout: 8000 }).toEqual(['off']);
  const call = (action: string, fields: object = {}) => f.invoke<LocalMcpList>('bots.localMcp', { botId: bot.id, action, ...fields });
  const result = await call('add', { servers: [{ name: 'probe', command: process.execPath, args: [path, 'two words'], env: { MODE: 'sample-value' } }] });
  expect(result.servers[0]).toMatchObject({ name: 'probe', enabled: false });
  expect(JSON.stringify(result)).not.toContain('sample-value');
  await expect(f.invoke('bots.localMcp', { botId: bot.id, action: 'list' }, 'other')).rejects.toThrow();
  const id = result.servers[0]!.id;
  await call('toggle', { id, enabled: true });
  const workspaceId = f.workspaceId;
  const secret = await call('setVariable', { workspaceId, variable: { name: 'SCOPED', value: 'owner-only' } });
  expect(JSON.stringify(secret)).not.toContain('owner-only');
  const variableId = secret.workspace!.variables[0]!.id;
  await f.restart();
  async function start() {
    const { sessionId } = await f.command('bots.newChat', { id: bot.id });
    await f.command('sessions.startRun', { sessionId });
    return sessionId;
  }
  await start();
  await expect.poll(log, { timeout: 8000 }).toEqual(['off', 'ok']);
  await call('grant', { workspaceId, id, variableId, allowed: true });
  const privateSession = await start();
  await expect.poll(log, { timeout: 8000 }).toEqual(['off', 'ok', 'granted']);
  const overview = JSON.stringify(f.snapshot('bots.overview'));
  expect(overview).not.toContain('sample-value');
  expect(overview).not.toContain('owner-only');
  const plan = { name: '后台', prompt: '核对', botId: bot.id, enabled: false, schedule: { kind: 'daily', time: '10:00' } };
  const existing = await f.command('bots.saveAutomation', { ...plan, runsIn: 'chat', targetSessionId: privateSession });
  await expect.poll(() => f.snapshot('sessions.overview').sessions.find((s: { session: { id: string } }) =>
    s.session.id === privateSession)?.execution.state, { timeout: 8000 }).toBe('ready');
  await expect(f.command('bots.runAutomation', { id: existing.id })).rejects.toMatchObject({ code: 'BOT_MCP_PRIVATE_RUN' });
  const other = await f.command('bots.saveAutomation', { ...plan, name: '另起会话', runsIn: 'new' });
  await f.command('bots.runAutomation', { id: other.id });
  await expect.poll(log, { timeout: 8000 }).toEqual(['off', 'ok', 'granted', 'off']);
  await call('grant', { workspaceId, id, variableId, allowed: false });
  await start();
  await expect.poll(log, { timeout: 8000 }).toEqual(['off', 'ok', 'granted', 'off', 'ok']);
  await call('grant', { workspaceId, id, variableId, allowed: true });
  await f.command('bots.update', { ...spec, id: bot.id, targetWorkspaceId: null });
  await expect(call('grant', { workspaceId, id, variableId, allowed: true })).rejects.toMatchObject({ code: 'BOT_MCP_CHANGED' });
  await f.command('bots.update', { ...spec, id: bot.id });
  expect((await call('list')).servers[0]?.grants).toEqual([]);
  await call('deleteVariable', { workspaceId, variableId });
  await call('toggle', { id, enabled: false });
  await start();
  await expect.poll(log, { timeout: 8000 }).toEqual(['off', 'ok', 'granted', 'off', 'ok', 'off']);
  expect((await call('delete', { id })).servers).toEqual([]);
});
