import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface AgentScript {
  /** The authentication methods the Agent advertises on `initialize`. */
  authMethods?: ReadonlyArray<Record<string, unknown>>;
  /** The Agent answers `session/new` with -32000 until it has been authenticated. */
  requiresAuthentication?: boolean;
  /** The Agent advertises `agentCapabilities.loadSession` and answers `session/load`,
   * replaying `loadUpdates` first. `session/load` is guarded like `session/new`. */
  loadSession?: boolean;
  /** The `session/update` payloads the Agent replays while answering `session/load`, in order. */
  loadUpdates?: ReadonlyArray<Record<string, unknown>>;
  /** 'once' (default): one `authenticate` signs the Agent in. 'always': `session/new` and
   * `session/load` keep answering -32000 even after `authenticate`. */
  authentication?: 'once' | 'always';
  /** The `session/update` payloads the Agent sends while a prompt runs, in order. */
  updates?: ReadonlyArray<Record<string, unknown>>;
  /** The reply the Agent sends after its updates. */
  reply?: string;
  /** The name the Agent reports. */
  name?: string;
}

/** A controlled ACP Agent over the real wire: it answers `initialize` and `session/new`, and
 * plays the script the test gives it while a prompt runs. Every request it receives is appended
 * to `agent-requests` in its working directory, so a test can count what the Runtime asked for. */
export function controlledAgent(script: AgentScript = {}): string {
  const authMethods = script.authMethods ?? [];
  const updates = script.updates ?? [];
  const reply = script.reply ?? 'Done.';
  const requiresAuthentication = script.requiresAuthentication === true;
  const alwaysDenied = script.authentication === 'always';
  const loadSession = script.loadSession === true;
  const loadUpdates = script.loadUpdates ?? [];
  const name = script.name ?? 'controlled-acp';
  return `import { appendFileSync } from 'node:fs'; import { createInterface } from 'node:readline';
if (process.argv[2] === '--version') { console.log('1.2.3'); process.exit(0); }
const authMethods = ${JSON.stringify(authMethods)};
const updates = ${JSON.stringify(updates)};
const reply = ${JSON.stringify(reply)};
const requiresAuthentication = ${requiresAuthentication};
const alwaysDenied = ${alwaysDenied};
const loadSession = ${loadSession};
const loadUpdates = ${JSON.stringify(loadUpdates)};
let signedIn = false;
const denied = () => (requiresAuthentication && !signedIn) || alwaysDenied;
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const request = JSON.parse(line);
  appendFileSync('agent-requests', request.method + '\\n');
  if (request.method === 'initialize') { send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1, agentCapabilities: { loadSession }, agentInfo: { name: ${JSON.stringify(name)}, version: '1.2.3' }, authMethods } }); continue; }
  if (request.method === 'authenticate') { signedIn = true; send({ jsonrpc: '2.0', id: request.id, result: {} }); continue; }
  if (request.method === 'session/new') {
    if (denied()) { send({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'authentication required' } }); continue; }
    send({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'native-controlled' } }); continue;
  }
  if (request.method === 'session/load') {
    for (const update of loadUpdates) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: request.params.sessionId, update } });
    if (denied()) { send({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'authentication required' } }); continue; }
    send({ jsonrpc: '2.0', id: request.id, result: { sessionId: request.params.sessionId } }); continue;
  }
  if (request.method === 'session/prompt') {
    for (const update of updates) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'native-controlled', update } });
    if (reply) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'native-controlled', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
    send({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn' } }); continue;
  }
  send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'unsupported' } });
}
`;
}

/** The methods the Agent was asked for, in order, as it recorded them. */
export async function agentRequests(directory: string): Promise<string[]> {
  try { return (await readFile(join(directory, 'agent-requests'), 'utf8')).split('\n').filter(Boolean); }
  catch { return []; }
}
