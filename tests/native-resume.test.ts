import { afterEach, expect, test } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionEnvironment, sessionHost } from './fixtures/session-host.js';
import { waitUntil } from './fixtures/wait-until.js';

/** How the controlled Agent answers `session/load` or `session/resume`: `ok` reopens the saved session, `reject`
 * answers a definitive JSON-RPC error, `auth-once` and `auth-always` answer -32000 until (or even
 * after) `authenticate`, `drop` loses the process while the load is in flight. With `setupRequests`
 * it also asks for a permission and a form while the load is in flight. */
type Load = 'ok' | 'reject' | 'auth-once' | 'auth-always' | 'drop';
interface Control { loadSession?: boolean; resumeSession?: boolean; load?: Load; replay?: string[]; slowMs?: number; setupRequests?: boolean }
interface Request { method?: string; params?: { sessionId?: string; cwd?: string; mcpServers?: unknown; prompt?: { type: string; text: string }[] } }
type Host = Awaited<ReturnType<typeof sessionHost>>;

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

/** A controlled ACP Agent that continues native sessions. Every message it receives, request or
 * response, is appended to one wire file; the control file is read per request, so a test changes
 * how the next native continuation answers without touching the Host. A prompt is answered with its own text. */
function agent(controlPath: string, wirePath: string, exitPath: string): string {
  return `import { appendFileSync, existsSync, readFileSync } from 'node:fs'; import { createInterface } from 'node:readline';
if (process.argv[2] === '--version') { console.log('1.2.3'); process.exit(0); }
const control = () => existsSync(${JSON.stringify(controlPath)}) ? JSON.parse(readFileSync(${JSON.stringify(controlPath)}, 'utf8')) : {};
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
setInterval(() => { if (existsSync(${JSON.stringify(exitPath)})) process.exit(0); }, 20);
let signedIn = false; let created = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  appendFileSync(${JSON.stringify(wirePath)}, JSON.stringify(message) + '\\n');
  if (!message.method) continue;
  const request = message;
  const current = control();
  if (request.method === 'initialize') { send({ id: request.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: current.loadSession !== false, ...(current.resumeSession ? { sessionCapabilities: { resume: {} } } : {}) }, agentInfo: { name: 'resume-peer', version: '1.2.3' }, authMethods: [{ id: 'agent-signin', name: 'Sign in' }] } }); continue; }
  if (request.method === 'authenticate') { signedIn = true; send({ id: request.id, result: {} }); continue; }
  if (request.method === 'session/new') { created += 1; send({ id: request.id, result: { sessionId: 'native-' + created } }); continue; }
  if (request.method === 'session/load' || request.method === 'session/resume') {
    for (const text of current.replay ?? []) send({ method: 'session/update', params: { sessionId: request.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    if (current.setupRequests) {
      send({ id: 'load-permission', method: 'session/request_permission', params: { sessionId: request.params.sessionId, toolCall: { toolCallId: 'old-tool', title: 'Old tool' }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }] } });
      send({ id: 'load-form', method: 'elicitation/create', params: { message: 'Old form', requestedSchema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] } } });
    }
    const mode = current.load ?? 'ok';
    if (mode === 'drop') process.exit(0);
    if ((mode === 'auth-once' && !signedIn) || mode === 'auth-always') { send({ id: request.id, error: { code: -32000, message: 'authentication required' } }); continue; }
    if (mode === 'reject') { send({ id: request.id, error: { code: -32603, message: 'controlled load failure' } }); continue; }
    send({ id: request.id, result: {} }); continue;
  }
  if (request.method === 'session/prompt') {
    if (current.slowMs) await new Promise(resolve => setTimeout(resolve, current.slowMs));
    const text = request.params.prompt.at(-1).text;
    send({ method: 'session/update', params: { sessionId: request.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answer: ' + text.slice(text.lastIndexOf('\\n') + 1).slice(0, 24) } } } });
    send({ id: request.id, result: { stopReason: 'end_turn' } }); continue;
  }
  send({ id: request.id, error: { code: -32601, message: 'unsupported' } });
}
`;
}

async function fixture(control: Control = {}) {
  const f = await sessionHost();
  const wirePath = join(f.directory, 'resume-wire.jsonl'); const controlPath = join(f.directory, 'resume-control.json'); const exitPath = join(f.directory, 'resume-exit');
  // The Agent outlives a crashed Host on purpose, as an unverified writer would; whatever a test
  // proved or left unproved, none of its processes outlives the test.
  cleanup.push(async () => { await writeFile(exitPath, 'exit').catch(() => {}); await f.close(); });
  await writeFile(controlPath, JSON.stringify(control));
  await writeFile(join(f.directory, 'controlled-agent.mjs'), agent(controlPath, wirePath, exitPath));
  return { f, wirePath, controlPath };
}
const setControl = (path: string, value: Control) => writeFile(path, JSON.stringify(value));
interface Line { method?: string; id?: unknown; result?: unknown; params?: Request['params'] }
const lines = async (path: string): Promise<Line[]> => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as Line);
/** What the Host asked for; the Agent's requests and the Host's answers to them are not requests. */
const wire = async (path: string): Promise<Request[]> => (await lines(path)).filter((line): line is Request => typeof line.method === 'string');
const answers = async (path: string): Promise<Line[]> => (await lines(path)).filter(line => typeof line.method !== 'string');
/** The requests of the Agent process started by the latest `initialize`. */
function lastRun(requests: Request[]): Request[] { return requests.slice(requests.map(value => value.method).lastIndexOf('initialize')); }
const methods = (requests: Request[]) => requests.map(value => value.method);
const promptTexts = (requests: Request[]) => requests.filter(value => value.method === 'session/prompt').map(value => value.params!.prompt!.map(block => block.text).join(''));
async function newSession(f: Host) {
  const env = await sessionEnvironment(f);
  const session = (await (await f.command('sessions.create', env.input)).json()).result;
  return { env, id: session.id as string };
}
async function entry(f: Host, sessionId: string, state: string) {
  return waitUntil(async () => (await (await f.query()).json()).sessions.find((item: { session: { id: string } }) => item.session.id === sessionId), value => value?.execution.state === state);
}
async function timeline(f: Host, sessionId: string) {
  const response = await fetch(`${f.host.url}/api/resources/sessions.timeline?sessionId=${sessionId}`, { headers: { Cookie: f.cookie } });
  expect(response.status).toBe(200); return response.json();
}
async function settled(f: Host, sessionId: string, turnId: string, state: string) {
  return waitUntil(async () => (await timeline(f, sessionId)).turns.find((turn: { id: string }) => turn.id === turnId), turn => turn?.state === state);
}
/** Starts a Run, exchanges one Turn and ends the Run: the Session then has history a later Run may or may not continue. */
async function usedSession(f: Host) {
  const created = await newSession(f);
  const first = (await (await f.command('sessions.startRun', { sessionId: created.id })).json()).result;
  await entry(f, created.id, 'ready');
  const asked = (await (await f.command('sessions.sendText', { sessionId: created.id, text: 'First question' })).json()).result;
  await settled(f, created.id, asked.id, 'completed');
  expect((await f.command('sessions.endRun', { runId: first.runId })).status).toBe(200); await entry(f, created.id, 'stopped');
  return { ...created, first };
}
/** The next Run of a Session with history. Ending a Run pauses its queue, so the reader continues it
 * before anything dispatches; `allowNewContext` is what a fresh native context needs for older input. */
async function continued(f: Host, sessionId: string, allowNewContext = false) {
  expect((await f.command('sessions.startRun', { sessionId })).status).toBe(200);
  const ready = await entry(f, sessionId, 'ready');
  expect((await f.command('sessions.continueQueue', { sessionId, runId: ready.execution.runId, allowNewContext })).status).toBe(200);
  return ready;
}

test('a later Run continues the native session by itself, and nothing of the removed recovery command remains', async () => {
  const { f, wirePath } = await fixture();
  const { env, id, first } = await usedSession(f);
  const ready = await continued(f, id);
  expect(ready.execution).toMatchObject({ generation: 2, nativeResume: { kind: 'resumed', sourceRunId: first.runId } });
  expect(ready.execution.runId).not.toBe(first.runId);
  // The native identity and the continuity marker stay with the Runtime; the reader learns only which happened.
  for (const field of ['nativeSessionId', 'stateReference', 'nativeRecoveredFrom', 'nativeHistory']) expect(ready).not.toHaveProperty(field);
  const requests = lastRun(await wire(wirePath));
  expect(methods(requests)).toEqual(['initialize', 'session/load']);
  expect(requests[1]!.params).toEqual({ sessionId: 'native-1', cwd: env.workspace.directory, mcpServers: [] });
  const next = (await (await f.command('sessions.sendText', { sessionId: id, text: 'What was the number?' })).json()).result;
  await settled(f, id, next.id, 'completed');
  // The Agent kept its own context: the prompt carries no transcript of the earlier conversation.
  expect(promptTexts(await wire(wirePath))).toEqual(['First question', 'What was the number?']);
  expect((await timeline(f, id)).messages.filter((message: { role: string }) => message.role === 'agent').map((message: { text: string }) => message.text)).toEqual(['Answer: First question', 'Answer: What was the number?']);
  const removed = await f.command('sessions.recoverNative', { sessionId: id });
  expect(removed.status).toBe(404);
  expect((await fetch(`${f.host.url}/api/resources/sessions.nativeHistory?sessionId=${id}`, { headers: { Cookie: f.cookie } })).status).toBe(404);
});

test('an Agent that cannot load native sessions gets a fresh one, and the first prompt carries the recent conversation', async () => {
  const { f, wirePath } = await fixture({ loadSession: false });
  const { id, first } = await usedSession(f);
  const ready = await continued(f, id);
  expect(ready.execution.nativeResume).toEqual({ kind: 'fallback', sourceRunId: first.runId, reason: 'load-unsupported' });
  expect(ready.execution.loadSession).toBe(false);
  expect(ready.execution).not.toHaveProperty('resumeSession');
  expect(methods(lastRun(await wire(wirePath)))).toEqual(['initialize', 'session/new']);
  const second = (await (await f.command('sessions.sendText', { sessionId: id, text: 'Second question' })).json()).result;
  await settled(f, id, second.id, 'completed');
  const carried = promptTexts(await wire(wirePath))[1]!;
  expect(carried.endsWith('\n\nNew user message:\nSecond question')).toBe(true);
  expect(carried).toContain('{"role":"user","text":"First question"}');
  expect(carried).toContain('{"role":"assistant","text":"Answer: First question"}');
  // Once a Turn completed on the fresh native context the Agent holds that history itself.
  const third = (await (await f.command('sessions.sendText', { sessionId: id, text: 'Third question' })).json()).result;
  await settled(f, id, third.id, 'completed');
  expect(promptTexts(await wire(wirePath))[2]).toBe('Third question');
  // The carried conversation rides with the prompt only: the saved inputs are what the reader typed.
  expect((await timeline(f, id)).messages.filter((message: { role: string }) => message.role === 'user').map((message: { text: string }) => message.text)).toEqual(['First question', 'Second question', 'Third question']);
});

test('a definitively rejected load falls back to a fresh native session inside the same Run', async () => {
  const { f, wirePath, controlPath } = await fixture();
  const { id, first } = await usedSession(f);
  await setControl(controlPath, { load: 'reject' });
  const ready = await continued(f, id);
  expect(ready.execution.nativeResume).toEqual({ kind: 'fallback', sourceRunId: first.runId, reason: 'load-failed' });
  expect(methods(lastRun(await wire(wirePath)))).toEqual(['initialize', 'session/load', 'session/new']);
  const next = (await (await f.command('sessions.sendText', { sessionId: id, text: 'After the rejected load' })).json()).result;
  await settled(f, id, next.id, 'completed');
  expect(promptTexts(await wire(wirePath))[1]).toContain('{"role":"user","text":"First question"}');
});

test('a process lost while the native session loads stops the Run and opens no unsupervised session', async () => {
  const { f, wirePath, controlPath } = await fixture();
  const { id } = await usedSession(f);
  await setControl(controlPath, { load: 'drop' });
  expect((await f.command('sessions.startRun', { sessionId: id })).status).toBe(200);
  const stopped = await entry(f, id, 'stopped');
  expect(stopped.execution.reason).toContain('native Session resume failed');
  expect(stopped.execution).not.toHaveProperty('nativeResume');
  expect(methods(lastRun(await wire(wirePath)))).toEqual(['initialize', 'session/load']);
  // Nothing was decided about the saved native session: the next Run simply tries again.
  await setControl(controlPath, { load: 'ok' });
  expect((await continued(f, id)).execution.nativeResume.kind).toBe('resumed');
});

test('a sign-in demanded by the load is completed once and the load retried; one that persists stops the Run', async () => {
  const { f, wirePath, controlPath } = await fixture();
  const { id } = await usedSession(f);
  await setControl(controlPath, { load: 'auth-once' });
  expect((await continued(f, id)).execution.nativeResume.kind).toBe('resumed');
  expect(methods(lastRun(await wire(wirePath)))).toEqual(['initialize', 'session/load', 'authenticate', 'session/load']);
  await setControl(controlPath, { load: 'auth-always' });
  expect((await f.command('sessions.endRun', { runId: (await entry(f, id, 'ready')).execution.runId })).status).toBe(200); await entry(f, id, 'stopped');
  expect((await f.command('sessions.startRun', { sessionId: id })).status).toBe(200);
  const stopped = await entry(f, id, 'stopped');
  expect(stopped.execution).not.toHaveProperty('nativeResume');
  expect(methods(lastRun(await wire(wirePath)))).toEqual(['initialize', 'session/load', 'authenticate', 'session/load']);
});

test.each([
  { method: 'session/load', loadSession: true, resumeSession: false },
  { method: 'session/resume', loadSession: false, resumeSession: true },
])('native continuation with $method keeps the session and excludes setup activity', async ({ method, loadSession, resumeSession }) => {
  const { f, wirePath, controlPath } = await fixture();
  const { env, id, first } = await usedSession(f);
  await setControl(controlPath, { loadSession, resumeSession, replay: ['REPLAYED NATIVE HISTORY'], setupRequests: true });
  const ready = await continued(f, id);
  expect(ready.execution.nativeResume).toEqual({ kind: 'resumed', sourceRunId: first.runId });
  expect(ready.execution.loadSession).toBe(loadSession);
  expect(Boolean(ready.execution.resumeSession)).toBe(resumeSession);
  const requests = lastRun(await wire(wirePath));
  expect(methods(requests)).toEqual(['initialize', method]);
  expect(requests[1]!.params).toEqual({ sessionId: 'native-1', cwd: env.workspace.directory, mcpServers: [] });
  // A permission and a form asked during continuation are cancelled without leaving pending work.
  await waitUntil(() => answers(wirePath), value => value.filter(line => line.id === 'load-permission' || line.id === 'load-form').length === 2);
  expect((await answers(wirePath)).find(line => line.id === 'load-permission')?.result).toEqual({ outcome: { outcome: 'cancelled' } });
  expect((await answers(wirePath)).find(line => line.id === 'load-form')?.result).toEqual({ action: 'cancel' });
  expect(await (await f.query('interactions.pending')).json()).toEqual({ pending: [] });
  expect(await (await f.query('interactions.inputPending')).json()).toEqual({ pending: [] });
  const view = JSON.stringify(await timeline(f, id));
  expect(view).not.toContain('REPLAYED NATIVE HISTORY');
  expect((await timeline(f, id)).turns).toHaveLength(1);
  const next = (await (await f.command('sessions.sendText', { sessionId: id, text: 'Follow-up question' })).json()).result;
  await settled(f, id, next.id, 'completed');
  expect(promptTexts(await wire(wirePath))).toEqual(['First question', 'Follow-up question']);
});

test('an unverified previous Run blocks the next start; once its stop is verified the Run continues the native session', async () => {
  const { f, wirePath } = await fixture();
  const { id } = await newSession(f);
  expect((await f.command('sessions.startRun', { sessionId: id })).status).toBe(200);
  await entry(f, id, 'ready');
  await f.crashAndRestart(); await entry(f, id, 'unknown');
  const before = await wire(wirePath);
  const blocked = await f.command('sessions.startRun', { sessionId: id });
  // The Workspace's blocked Claim answers before the Session's own Run check, as it did for the
  // explicit recovery: an unverified writer keeps the directory closed to any new Run.
  expect(blocked.status).toBe(409); expect(await blocked.json()).toMatchObject({ error: { code: 'WORKSPACE_WRITER_UNKNOWN' } });
  expect(await wire(wirePath)).toEqual(before);
  await writeFile(join(f.directory, 'resume-exit'), 'exit');
  await waitUntil(async () => (await f.command('sessions.recheckRun', { runId: (await entry(f, id, 'unknown')).execution.runId })).json(), value => value.result?.status === 'verified-stopped');
  await entry(f, id, 'stopped');
  expect((await continued(f, id)).execution.nativeResume.kind).toBe('resumed');
  expect(methods(lastRun(await wire(wirePath)))).toEqual(['initialize', 'session/load']);
});

test('older queued input needs no new-context choice after a native resume, and still needs one after a fallback', async () => {
  const { f, wirePath, controlPath } = await fixture({ slowMs: 1500 });
  // A resumed native session kept the context the queued input was written for.
  const resumed = await newSession(f);
  expect((await f.command('sessions.startRun', { sessionId: resumed.id })).status).toBe(200); await entry(f, resumed.id, 'ready');
  const running = (await (await f.command('sessions.sendText', { sessionId: resumed.id, text: 'Slow question' })).json()).result;
  await waitUntil(() => wire(wirePath), requests => promptTexts(requests).includes('Slow question'));
  const queued = (await (await f.command('sessions.sendText', { sessionId: resumed.id, text: 'Queued before the resume' })).json()).result;
  expect(queued.state).toBe('queued');
  expect((await f.command('sessions.endRun', { runId: running.runId })).status).toBe(200); await entry(f, resumed.id, 'stopped');
  await setControl(controlPath, { slowMs: 0 });
  const next = await continued(f, resumed.id);
  expect(next.execution.nativeResume.kind).toBe('resumed');
  await settled(f, resumed.id, queued.id, 'completed');
  // A fresh native context did not: the reader confirms the older input before it is sent there.
  await setControl(controlPath, { slowMs: 1500, load: 'reject' });
  const fresh = await newSession(f);
  expect((await f.command('sessions.startRun', { sessionId: fresh.id })).status).toBe(200); await entry(f, fresh.id, 'ready');
  const slow = (await (await f.command('sessions.sendText', { sessionId: fresh.id, text: 'Slow question too' })).json()).result;
  await waitUntil(() => wire(wirePath), requests => promptTexts(requests).includes('Slow question too'));
  const older = (await (await f.command('sessions.sendText', { sessionId: fresh.id, text: 'Queued before the fallback' })).json()).result;
  expect((await f.command('sessions.endRun', { runId: slow.runId })).status).toBe(200); await entry(f, fresh.id, 'stopped');
  await setControl(controlPath, { load: 'reject' });
  expect((await f.command('sessions.startRun', { sessionId: fresh.id })).status).toBe(200);
  const fallback = await entry(f, fresh.id, 'ready');
  expect(fallback.execution.nativeResume.kind).toBe('fallback');
  const refused = await f.command('sessions.continueQueue', { sessionId: fresh.id, runId: fallback.execution.runId });
  expect(refused.status).toBe(409); expect(await refused.json()).toMatchObject({ error: { code: 'QUEUE_NEW_CONTEXT_CONFIRMATION_REQUIRED' } });
  expect((await f.command('sessions.continueQueue', { sessionId: fresh.id, runId: fallback.execution.runId, allowNewContext: true })).status).toBe(200);
  await settled(f, fresh.id, older.id, 'completed');
});
