import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DistributionProfile } from '@aork/sdk';
import type { RequestContext } from '@aork/sdk/server';
import { activateGraph, inspectGraph } from '../../packages/kernel/src/index.js';
import { openStorage } from '../../packages/storage/src/index.js';

const agent = (delayMs: number) => String.raw`
  import { appendFileSync } from 'node:fs';
  import { createInterface } from 'node:readline';
  const send = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
  createInterface({ input: process.stdin }).on('line', line => {
    const { method, id, params } = JSON.parse(line);
    if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
    if (method === 'session/new') send({ id, result: { sessionId: crypto.randomUUID() } });
    if (method === 'session/prompt') {
      appendFileSync('wire.jsonl', JSON.stringify(params.prompt) + '\n');
      const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello from agent' } };
      if (${delayMs}) send({ method: 'session/update', params: { sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private notes' } } } });
      send({ method: 'session/update', params: { sessionId: params.sessionId, update } });
      setTimeout(() => send({ id, result: { stopReason: 'end_turn' } }), ${delayMs});
    }
  });
`;

async function graphFor(root: string, delayMs: number, agentSource?: string) {
  const provider = { id: 'bot-test-provider', version: '0.1.0' };
  const installed = join(root, 'plugins');
  const path = join(installed, provider.id, provider.version);
  const executable = join(root, 'agent.mjs');
  await mkdir(path, { recursive: true });
  await writeFile(executable, agentSource ?? agent(delayMs));
  await writeFile(join(path, 'aork.plugin.json'), JSON.stringify({
    ...provider, manifestVersion: 1, sdkRange: '^0.1.0', server: 'server.js', requires: ['aork.agent.providers@1'], ui: {},
  }));
  await writeFile(join(path, 'server.js'), `export function activate(context) {
    return context.service('aork.agent.providers@1').register({
      id: 'session.plain', label: 'Controlled Plain Agent', version: '1.2.0', authentication: ['none'], parameters: [],
      launch: { executable: process.execPath, arguments: [${JSON.stringify(executable)}], protocol: 'acp-stdio' },
      parseParameters(value) { if (Object.keys(value).length) throw new Error('Invalid parameters'); return value; },
      detect() { return { status: 'available', version: '1.2.3' }; },
    }, context.owner);
  }`);
  // Only allow this fixture's provider. No native catalogue, user credentials or real Agent.
  const profile: DistributionProfile = JSON.parse(await readFile('dist/profiles/personal-server.json', 'utf8'));
  const selected = ['workspace', 'agent-profiles', 'sessions', 'runner-local', 'runtime-acp', 'interactions', 'tools', 'workspace-tools', 'bots'];
  profile.plugins = profile.plugins.filter(plugin => selected.includes(plugin.id));
  profile.plugins.unshift({ ...provider, enabled: true });
  profile.ui = { providers: {}, extensions: [] };
  return inspectGraph(profile, 'dist/plugins', installed);
}

function request(identity: string): RequestContext {
  return { identity, headers: {}, clientAddress: '127.0.0.1', session: { audience: 'test', issue() {} } };
}

/** Real bundled Plugins and SQLite, with authenticated requests routed in-process. */
export async function botHost(delayMs = 0, agentSource?: string) {
  const root = await mkdtemp(join(tmpdir(), 'aork-bots-'));
  const directory = join(root, 'workspace');
  async function launch(graph: Awaited<ReturnType<typeof graphFor>>) {
    const storage = await openStorage(join(root, 'data'));
    const { durable } = storage;
    try {
      const active = await activateGraph(graph, storage.scope, {
        ...durable, hostEpoch: randomUUID(), transactions: { run: durable.transaction },
        managedWorkspaces: join(storage.dataDir, 'workspaces'), pluginStateRoot: join(storage.dataDir, 'plugin-state'),
      });
      return { durable, active, async close() { try { await active.close(); } finally { await storage.close(); } } };
    } catch (error) { await storage.close(); throw error; }
  }
  let host: Awaited<ReturnType<typeof launch>>;
  async function command<T = any>(name: string, payload: unknown, commandId: string = randomUUID(), principal = 'owner'): Promise<T> {
    const entry = host.active.commands.get(name);
    if (!entry?.durable) throw new Error(`Unknown durable command ${name}`);
    const release = host.active.lease(entry.pluginId);
    try {
      const receipt = await host.durable.execute(entry.pluginId, name, entry.registration, { version: 1, commandId, payload }, request(principal));
      return receipt.result as T;
    } finally { await release(); }
  }
  function snapshot<T = any>(name: string, parameters: Record<string, string> = {}, principal = 'owner'): T {
    const entry = host.active.snapshots.get(name);
    if (!entry) throw new Error(`Unknown snapshot ${name}`);
    const { snapshot } = host.durable.readSnapshot(tx => entry.registration.read(parameters, request(principal), tx));
    if (Buffer.byteLength(JSON.stringify(snapshot)) > entry.registration.maxBytes) throw new Error(`Oversized snapshot ${name}`);
    return snapshot as T;
  }
  async function invoke<T = any>(name: string, input: unknown, principal = 'owner'): Promise<T> {
    const entry = host.active.commands.get(name);
    if (!entry || entry.durable) throw new Error(`Unknown transient command ${name}`);
    const release = host.active.lease(entry.pluginId);
    try { return await entry.registration.execute(input, request(principal)) as T; }
    finally { await release(); }
  }
  async function query<T = any>(name: string, principal = 'owner'): Promise<T> {
    const entry = host.active.queries.get(name);
    if (!entry) throw new Error(`Unknown query ${name}`);
    const release = host.active.lease(entry.pluginId);
    try { return await entry.registration.execute(request(principal)) as T; }
    finally { await release(); }
  }
  async function writeResource(name: string, parameters: Record<string, string>, bytes: Uint8Array, principal = 'owner') {
    const entry = host.active.resources.get(name);
    if (!entry?.registration.write) throw new Error(`${name} not found`);
    const release = host.active.lease(entry.pluginId);
    try {
      const result = await entry.registration.write(parameters, bytes, request(principal));
      return JSON.parse(new TextDecoder().decode(result.bytes));
    } finally { await release(); }
  }
  async function upload(workspaceId: string, filename: string, kind: 'text' | 'image', bytes: Uint8Array, principal = 'owner') {
    return writeResource('sessions.attachment', { workspaceId, filename, kind }, bytes, principal);
  }
  async function close() {
    try { await host?.close(); } finally { await rm(root, { recursive: true, force: true }); }
  }
  try {
    await mkdir(directory);
    const graph = await graphFor(root, delayMs, agentSource);
    host = await launch(graph);
    const { id: workspaceId } = await command<{ id: string }>('workspace.create', { workspace: { directory } });
    const { id: profileId } = await command<{ id: string }>('agents.createProfile', {
      name: 'Test Agent', providerId: 'session.plain', parameters: {}, versionRequirement: '^1.0.0', authentication: 'none',
    });
    return { command, snapshot, invoke, query, upload, writeResource, workspaceId, profileId, directory, close, async restart() { await host.close(); host = await launch(graph); } };
  } catch (error) { await close(); throw error; }
}
