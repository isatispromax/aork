import { afterEach, expect, test } from 'vitest';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionEnvironment, sessionHost } from './fixtures/session-host.js';
import { waitUntil } from './fixtures/wait-until.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

/** An Agent that outlives its standard input and ignores SIGTERM: only a confirmed process
 * group termination stops it, so a Claim released on a timeout would stay blocked. */
const stubbornAgent = `import { appendFileSync } from 'node:fs'; import { createInterface } from 'node:readline';
if (process.argv[2] === '--version') { console.log('1.2.3'); process.exit(0); }
process.on('SIGTERM', () => { appendFileSync('agent-signals', 'SIGTERM\\n'); });
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, agentInfo: { name: 'controlled-acp', version: '1.2.3' }, authMethods: [] } });
  else if (request.method === 'session/new') send({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'native-controlled' } });
});
setInterval(() => {}, 1000);
`;

type Host = Awaited<ReturnType<typeof sessionHost>>;

/** Whether a process is still there; a released Claim never outlives its execution. */
function alive(pid: number) { try { process.kill(pid, 0); return true; } catch { return false; } }

/** A file write into the Workspace: it is refused while a Run holds the Workspace Claim. */
function writeWorkspaceFile(f: Host, workspaceId: string) {
  return fetch(`${f.host.url}/api/resources/workspace.text?workspaceId=${workspaceId}&path=notes.txt`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Cookie: f.cookie, Origin: f.host.url, 'X-Aork-CSRF': f.bootstrap.access.csrfToken!, 'X-Aork-Graph': f.bootstrap.pluginGraphHash }, body: 'written' });
}

/** A Run that reached its ready state, holding a Workspace Claim through a real process group. */
async function readyRun(f: Host) {
  const env = await sessionEnvironment(f);
  const session = (await (await f.command('sessions.create', env.input)).json()).result;
  expect((await f.command('sessions.startRun', { sessionId: session.id })).status).toBe(200);
  const overview = await waitUntil(async () => await (await f.query()).json(), value => value.sessions?.find((entry: { session: { id: string } }) => entry.session.id === session.id)?.execution?.state === 'ready');
  const entry = overview.sessions.find((item: { session: { id: string } }) => item.session.id === session.id);
  return { env, session, entry };
}

test('an explicit shutdown request closes a running Host without an external signal', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  const exitCode = await f.host.requestShutdown();
  expect(exitCode).toBe(0);
  await waitUntil(async () => f.host.stdout.join(''), text => text.includes('"event":"host.stopping"'));
  await expect(fetch(`${f.host.url}/api/bootstrap`)).rejects.toThrow();
  // The database connection is closed: SQLite removed its write-ahead log.
  expect(existsSync(join(f.options.dataDir, 'aork.sqlite-wal'))).toBe(false);
}, 30_000);

test('a shutdown request ended without a trailing newline still closes the Host', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  expect(await f.host.requestShutdown({ text: 'shutdown', end: true })).toBe(0);
  await expect(fetch(`${f.host.url}/api/bootstrap`)).rejects.toThrow();
}, 30_000);

test('the explicit shutdown request stops a running execution and releases its Workspace Claim', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  await writeFile(join(f.directory, 'controlled-agent.mjs'), stubbornAgent);
  const { env, session, entry } = await readyRun(f);
  // The Run holds the Workspace Claim: another writer into the same Workspace is refused.
  expect((await writeWorkspaceFile(f, env.workspace.id)).status).toBe(409);

  const exitCode = await f.host.requestShutdown();
  expect(exitCode).toBe(0);
  // The execution was stopped, not abandoned: its process group is gone when the Host exits.
  await waitUntil(async () => alive(entry.execution.processIdentity.pid), value => value === false);
  // A second Host takes over the released data directory.
  await f.restart();
  await waitUntil(async () => await (await f.query()).json(), value => value.sessions?.find((item: { session: { id: string } }) => item.session.id === session.id)?.execution?.state === 'stopped');
  // The Claim was released after the confirmed stop, so the Workspace accepts a writer again.
  expect((await writeWorkspaceFile(f, env.workspace.id)).status).toBe(200);
  // The existing stop semantics still ran: the Agent was asked to stop before it was killed.
  expect(await readFile(join(env.workspace.directory, 'agent-signals'), 'utf8')).toContain('SIGTERM');
}, 60_000);

test('SIGINT and SIGTERM still close a running Host through the same flow', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    const exitCode = await f.host.signal(signal);
    expect(exitCode).toBe(0);
    await waitUntil(async () => f.host.stdout.join(''), text => text.includes('"event":"host.stopping"'));
    await expect(fetch(`${f.host.url}/api/bootstrap`)).rejects.toThrow();
    // The released data directory can be taken over by the next Host.
    await f.restart();
  }
}, 60_000);
