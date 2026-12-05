import { afterEach, expect, test } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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

// ===== The Host stops when its parent disappears =====
//
// The channel is the Host's only way of hearing from the process that started it. When that
// process dies, the channel ends with it — and a Host that outlived its parent would keep the
// data directory lock and every Workspace Claim behind it.

/** A Host started the way the command line starts one: its own data directory, its own
 * standard input channel. */
function launchHost(dataDir: string) {
  const child = spawn(process.execPath, ['dist/server/main.mjs', '--data-dir', dataDir, '--port', '0'], { stdio: ['pipe', 'pipe', 'pipe'] });
  // The Host may exit before the test writes to it; a broken pipe is not the test's failure.
  child.stdin.on('error', () => {});
  let output = '';
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
  const listening = new Promise<string>((resolve, reject) => {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/"url":"([^"]+)"/);
      if (match) resolve(match[1]!);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(`The Host exited before it reported an address. ${output}`)));
  });
  return { child, exited, listening, output: () => output };
}

test('the end of the standard input channel closes the Host like an explicit stop request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-host-channel-'));
  const dataDir = join(directory, 'data');
  const first = launchHost(dataDir);
  // The cleanup runs even when the test times out: a Host must not stay behind.
  cleanup.push(async () => { first.child.kill('SIGKILL'); await first.exited; await rm(directory, { recursive: true, force: true }); });
  const url = await first.listening;
  // The parent ends the channel: as far as the Host can tell, its parent is gone.
  first.child.stdin.end();
  // The same close flow and the same exit code as an explicit stop request.
  expect(await first.exited).toBe(0);
  expect(first.output()).toContain('"event":"host.stopping"');
  await expect(fetch(`${url}/api/bootstrap`)).rejects.toThrow();
  // The data directory lock is released: a second Host takes the same data directory over.
  const second = launchHost(dataDir);
  cleanup.push(async () => { second.child.kill('SIGTERM'); await second.exited; });
  expect(await second.listening).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
}, 60_000);

test('a Host whose parent process disappears stops on its own and releases the data directory lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-host-orphan-'));
  const dataDir = join(directory, 'data');
  // A parent that starts a Host and keeps the writing end of its standard input: when that
  // parent dies, the Host is on its own.
  const parentPath = join(directory, 'parent.mjs');
  await writeFile(parentPath, `import { spawn } from 'node:child_process';
const child = spawn(process.execPath, process.argv.slice(2), { stdio: ['pipe', 'inherit', 'inherit'] });
process.stdout.write(JSON.stringify({ event: 'parent.host', pid: child.pid }) + '\\n');
setInterval(() => {}, 1000);
`);
  const parent = spawn(process.execPath, [parentPath, 'dist/server/main.mjs', '--data-dir', dataDir, '--port', '0'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  parent.stdout.setEncoding('utf8');
  // The Host holds the other end of the pipe: the pipe ends only when the Host is gone.
  const ended = new Promise<void>(resolve => parent.stdout.once('end', resolve));
  parent.stdout.on('data', chunk => { output += chunk; });
  let hostPid = 0;
  // The cleanup runs even when the test times out: a deliberately orphaned Host must not
  // stay behind on this machine.
  cleanup.push(async () => { if (hostPid && alive(hostPid)) process.kill(hostPid, 'SIGKILL'); parent.kill('SIGKILL'); await rm(directory, { recursive: true, force: true }); });
  hostPid = Number(await waitUntil(async () => output, text => /"event":"parent.host"/.test(text)).then(text => text.match(/"pid":(\d+)/)![1]));
  await waitUntil(async () => output, text => /"url":"([^"]+)"/.test(text));
  // The parent is killed: it never writes the shutdown request.
  parent.kill('SIGKILL');
  // The Host notices on its own: its standard input ended with the parent.
  await ended;
  expect(output).toContain('"event":"host.stopping"');
  expect(alive(hostPid)).toBe(false);
  // The data directory lock is released: a second Host takes the same data directory over.
  const second = launchHost(dataDir);
  cleanup.push(async () => { second.child.kill('SIGTERM'); await second.exited; });
  expect(await second.listening).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
}, 60_000);

test('a Host on an interactive terminal keeps serving when the user ends the standard input', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-host-terminal-'));
  const dataDir = join(directory, 'data');
  cleanup.push(async () => { await rm(directory, { recursive: true, force: true }); });
  /** A pseudo terminal: the program reads the user's terminal, not a parent's pipe. */
  const launchOnTerminal = (terminalCommand: string[]) => {
    const child = process.platform === 'darwin'
      ? spawn('script', ['-q', '/dev/null', ...terminalCommand], { stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn('script', ['-qec', terminalCommand.map(part => `'${part}'`).join(' '), '/dev/null'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { output += chunk; });
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    return { child, exited, output: () => output };
  };
  // The mechanism itself: a terminal hands the program the end of the user's input.
  const marker = join(directory, 'probe-ended');
  const probePath = join(directory, 'probe.mjs');
  await writeFile(probePath, `import { writeFileSync } from 'node:fs';
process.stdin.on('data', () => {});
process.stdin.on('end', () => writeFileSync(process.argv[2], 'ended'));
`);
  const probeRunner = join(directory, 'probe.sh');
  await writeFile(probeRunner, `#!/bin/sh
echo "hostpid=$$"
exec '${process.execPath}' '${probePath}' '${marker}'
`);
  const probe = launchOnTerminal(['sh', probeRunner]);
  cleanup.push(async () => { probe.child.kill('SIGKILL'); await probe.exited; });
  probe.child.stdin.write('\x04');
  await waitUntil(async () => existsSync(marker), value => value, 10_000);

  // The Host on that terminal: the user ends the input, and the Host keeps serving.
  const hostRunner = join(directory, 'host.sh');
  await writeFile(hostRunner, `#!/bin/sh
echo "hostpid=$$"
exec '${process.execPath}' '${join(process.cwd(), 'dist/server/main.mjs')}' --data-dir '${dataDir}' --port 0
`);
  const host = launchOnTerminal(['sh', hostRunner]);
  let hostPid = 0;
  cleanup.push(async () => { if (hostPid && alive(hostPid)) process.kill(hostPid, 'SIGTERM'); host.child.kill('SIGKILL'); await host.exited; });
  const url = await waitUntil(async () => host.output(), text => /"url":"([^"]+)"/.test(text)).then(text => text.match(/"url":"([^"]+)"/)![1]);
  hostPid = Number(host.output().match(/hostpid=(\d+)/)![1]);
  // The user ends the input: the terminal says so, not a parent that disappeared.
  host.child.stdin.write('\x04');
  await delay(3000);
  expect(host.output()).not.toContain('"event":"host.stopping"');
  expect(alive(hostPid)).toBe(true);
  // The Host still serves.
  await expect(fetch(`${url}/api/bootstrap`)).resolves.toBeDefined();
}, 120_000);
