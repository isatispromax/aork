import { expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readShellLog } from '../../src/log.js';
import { startShell, quitShell } from './shell.js';

const shellLog = (dataDir: string) => readShellLog(join(dataDir, 'logs', 'desktop-shell.log'));

/** The stand-in for the platform's notice: what the shell asked for, and what the user clicks. */
interface Notice {
  readonly options: unknown;
  on(event: string, handler: () => void): Notice;
  emit(event: string): void;
}

/** The Local Host the shell started, and the session it holds. */
async function hostSession(shell: ElectronApplication, dataDir: string) {
  const records = shellLog(dataDir);
  const hostUrl = records.find(record => record.event === 'host.listening')?.url;
  if (typeof hostUrl !== 'string') throw new Error('The shell reported no Host address.');
  const cookies = await shell.evaluate(({ session }, url) => session.defaultSession.cookies.get({ url }), hostUrl);
  const cookie = cookies[0];
  if (!cookie) throw new Error('The shell holds no session cookie for its Host.');
  return { hostUrl, cookie: `${cookie.name}=${cookie.value}` };
}

/** The Host's public commands, the way the workbench uses them. */
async function commands(shell: ElectronApplication, hostUrl: string, cookie: string) {
  const bootstrap = await (await fetch(`${hostUrl}/api/bootstrap`, { headers: { Cookie: cookie } })).json() as {
    access: { csrfToken?: string };
    pluginGraphHash: string;
  };
  return async (name: string, payload: unknown) => {
    const response = await fetch(`${hostUrl}/api/commands/${name}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        Origin: hostUrl,
        'X-Aork-CSRF': bootstrap.access.csrfToken ?? '',
        'X-Aork-Graph': bootstrap.pluginGraphHash,
      },
      body: JSON.stringify({ apiVersion: 1, commandVersion: 1, commandId: crypto.randomUUID(), pluginGraphHash: bootstrap.pluginGraphHash, payload }),
    });
    const body = await response.text();
    expect(response.status, `${name}: ${body}`).toBe(200);
    return JSON.parse(body) as { result: { id: string; runId?: string; state?: string } };
  };
}

/** A controlled Agent: it answers the ACP handshake and then waits, so its Run is a real one
 * the Host can stop. */
const controlledAgent = `import { createInterface } from 'node:readline';
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const request = JSON.parse(line);
  let result;
  if (request.method === 'initialize') result = { protocolVersion: 1, agentCapabilities: { loadSession: false }, agentInfo: { name: 'controlled-acp', version: '1.2.3' }, authMethods: [] };
  else if (request.method === 'session/new') result = { sessionId: 'native-controlled' };
  else if (request.method === 'session/prompt') {
    const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Here is the research summary.' } };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'native-controlled', update } }) + '\\n');
    result = { stopReason: 'end_turn' };
  }
  else { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'unsupported' } }) + '\\n'); continue; }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
}
`;

/** The window, in front of the user. */
async function focusWindow(shell: ElectronApplication) {
  await expect.poll(() => shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? false)).toBe(true);
  await shell.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]?.focus(); });
  await expect.poll(() => shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isFocused() ?? false)).toBe(true);
}

/** The window, in the background: the user is looking at something else. */
async function blurWindow(shell: ElectronApplication) {
  await expect.poll(() => shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? false)).toBe(true);
  await shell.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]?.blur(); });
  await expect.poll(() => shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isFocused() ?? false)).toBe(false);
}

/** The Host's own public events: the facts the shell would have to look at. */
async function publishedEvents(hostUrl: string, cookie: string) {
  const response = await fetch(`${hostUrl}/api/events?after=0&limit=100`, { headers: { Cookie: cookie } });
  const value = await response.json() as { events: Array<{ type: string; payload: { state?: string; sessionId?: string } }> };
  return value.events;
}

/** A Session with a Run of its own, ready to be stopped. */
async function runInFlight(shell: ElectronApplication, hostUrl: string, cookie: string, workspaceDirectory: string) {
  const command = await commands(shell, hostUrl, cookie);
  const agentPath = join(workspaceDirectory, 'agent.mjs');
  await writeFile(agentPath, controlledAgent);
  const workspace = (await command('workspace.create', { workspace: { name: 'Notes', directory: workspaceDirectory } })).result;
  const profile = (await command('agents.createProfile', {
    name: 'Controlled Agent',
    providerId: 'custom',
    parameters: { command: process.execPath, args: agentPath },
    versionRequirement: '*',
    authentication: 'none',
  })).result;
  const session = (await command('sessions.create', { name: 'Research conversation', workspaceId: workspace.id, profileId: profile.id })).result;
  const started = await command('sessions.startRun', { sessionId: session.id });
  return { command, session, workspace, runId: started.result.runId! };
}

test('a Run that stops asks for a notification while the window is in the background', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const workspaceDirectory = await mkdtemp(join(tmpdir(), 'aork-workspace-'));
  const shell = await startShell(dataDir);
  try {
    const page = await shell.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const { hostUrl, cookie } = await hostSession(shell, dataDir);
    // The shell is subscribed to the Host's public event stream.
    await expect.poll(() => shellLog(dataDir).some(record => record.event === 'shell.events.subscribed'), { timeout: 30_000 }).toBe(true);

    // The user is not looking at the window.
    await blurWindow(shell);

    const { command, session, runId } = await runInFlight(shell, hostUrl, cookie, workspaceDirectory);
    // The Run ends: the Host publishes it and the shell asks for a notice.
    await command('sessions.endRun', { runId });

    await expect.poll(() => shellLog(dataDir).filter(record => record.event === 'notification.requested').length, { timeout: 30_000 }).toBeGreaterThan(0);
    const request = shellLog(dataDir).find(record => record.event === 'notification.requested')!;
    expect(request.kind).toBe('run');
    expect(request.sessionId).toBe(session.id);
    expect(request.title).toBe('运行实例已结束');
    // The notice names the Session it belongs to: the shell read it from the Host.
    expect(request.body).toBe('「Research conversation」');
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
    await rm(workspaceDirectory, { recursive: true, force: true });
  }
});

test('a window the user is looking at asks for no notification', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const workspaceDirectory = await mkdtemp(join(tmpdir(), 'aork-workspace-'));
  const shell = await startShell(dataDir);
  try {
    const page = await shell.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const { hostUrl, cookie } = await hostSession(shell, dataDir);
    await expect.poll(() => shellLog(dataDir).some(record => record.event === 'shell.events.subscribed'), { timeout: 30_000 }).toBe(true);

    const { command, session, runId } = await runInFlight(shell, hostUrl, cookie, workspaceDirectory);
    // Put the window in front immediately before the Run ends.
    await focusWindow(shell);
    await command('sessions.endRun', { runId });

    // The Run ends while the user watches: the fact is published and nothing interrupts them.
    await expect.poll(async () => (await publishedEvents(hostUrl, cookie)).some(event =>
      event.type === 'sessions.runChanged' && event.payload.state === 'stopped' && event.payload.sessionId === session.id),
    { timeout: 30_000 }).toBe(true);
    expect(shellLog(dataDir).some(record => record.event === 'notification.requested')).toBe(false);
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
    await rm(workspaceDirectory, { recursive: true, force: true });
  }
});

test('clicking a notice opens the exact completed reply and clears the Dock badge on macOS', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const workspaceDirectory = await mkdtemp(join(tmpdir(), 'aork-workspace-'));
  const shell = await startShell(dataDir);
  try {
    const page = await shell.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const { hostUrl, cookie } = await hostSession(shell, dataDir);
    await expect.poll(() => shellLog(dataDir).some(record => record.event === 'shell.events.subscribed'), { timeout: 30_000 }).toBe(true);

    // Stand in for OS delivery so the test can click the notice regardless of system permissions.
    await shell.evaluate(({ Notification }) => {
      const store = globalThis as unknown as { notices?: unknown[] };
      store.notices = [];
      Notification.prototype.show = function show(this: unknown) {
        (store.notices as unknown[]).push(this);
      };
    });

    // The user is away while the Agent completes its reply.
    await blurWindow(shell);
    const { command, session } = await runInFlight(shell, hostUrl, cookie, workspaceDirectory);
    await expect.poll(async () => (await publishedEvents(hostUrl, cookie)).some(event =>
      event.type === 'sessions.runChanged' && event.payload.state === 'ready' && event.payload.sessionId === session.id,
    ), { timeout: 30_000 }).toBe(true);
    const { result: turn } = await command('sessions.sendText', { sessionId: session.id, text: 'Summarize the research' });
    await expect.poll(() => shellLog(dataDir).some(record => record.event === 'notification.requested' && record.kind === 'turn'), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => shell.evaluate(() => (globalThis as unknown as { notices?: unknown[] }).notices?.length ?? 0), { timeout: 30_000 }).toBeGreaterThan(0);
    if (process.platform === 'darwin') {
      await expect.poll(() => shell.evaluate(({ app }) => app.dock?.getBadge())).toBe('1');
    }

    // The user clicks the notice. The click runs the shell's own handler — the same one the
    // platform's notice triggers — so the address comes from the shell, not from this test.
    const clicked = await shell.evaluate(() => {
      const store = globalThis as unknown as { notices?: Array<{ emit(event: string): void }> };
      const notice = store.notices?.[0];
      if (!notice) return false;
      notice.emit('click');
      return true;
    });
    expect(clicked).toBe(true);

    await expect.poll(() => page.url(), { timeout: 30_000 }).toContain(`session=${session.id}`);
    await expect.poll(() => page.url()).toContain(`reply=${turn.id}`);
    await expect(page.getByRole('article', { name: '选中的完成回复', exact: true })).toContainText('Here is the research summary.');
    if (process.platform === 'darwin') {
      await expect.poll(() => shell.evaluate(({ app }) => app.dock?.getBadge())).toBe('');
    }
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
    await rm(workspaceDirectory, { recursive: true, force: true });
  }
});
