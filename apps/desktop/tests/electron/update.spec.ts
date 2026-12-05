import { expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readShellLog } from '../../src/log.js';
import { startShell, quitShell } from './shell.js';

const shellLog = (dataDir: string) => readShellLog(join(dataDir, 'logs', 'desktop-shell.log'));

/** A feed the shell can ask: it answers with a version, or with a failure. */
async function startFeed(version?: string) {
  const asked: string[] = [];
  const server: Server = createServer((request, response) => {
    asked.push(request.url ?? '');
    if (version === undefined) {
      response.writeHead(500, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'no feed here' }));
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ version }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/feed.json`,
    asked,
    async stop() { await new Promise<void>(resolve => server.close(() => resolve())); },
  };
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

/** The workbench the shell shows, loaded and ready. */
async function openWorkbench(shell: ElectronApplication) {
  const page = await shell.firstWindow();
  await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);
  await expect(page.getByRole('button', { name: '切换导航' })).toBeVisible();
  return page;
}

test('an update the feed offers does not interrupt the workbench', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const feed = await startFeed('9.9.9');
  const shell = await startShell(dataDir, [], {
    AORK_DESKTOP_UPDATE_FEED: feed.url,
    AORK_DESKTOP_UPDATE_DELAY_MS: '200',
  });
  try {
    const page = await openWorkbench(shell);

    // The shell asked its feed and found a newer version.
    await expect.poll(() => shellLog(dataDir).find(record => record.event === 'update.available')?.version)
      .toBe('9.9.9');
    expect(feed.asked).toContain('/feed.json');

    // The workbench is untouched: the window is still there and still works.
    expect(await shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? false)).toBe(true);
    expect(page.url()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    await page.reload();
    await expect(page.getByRole('button', { name: '切换导航' })).toBeVisible();

    // The Host was never asked to stop and never started a second time: a Run that is going is
    // not interrupted by an update check.
    const records = shellLog(dataDir);
    expect(records.filter(record => record.event === 'host.listening')).toHaveLength(1);
    expect(records.some(record => record.event === 'host.stopping')).toBe(false);
    expect(records.some(record => record.event === 'shell.failed')).toBe(false);
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await feed.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('a check that fails is a record in the log and nothing more', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const feed = await startFeed();
  const shell = await startShell(dataDir, [], {
    AORK_DESKTOP_UPDATE_FEED: feed.url,
    AORK_DESKTOP_UPDATE_DELAY_MS: '200',
  });
  try {
    const page = await openWorkbench(shell);

    // The feed failed: the shell says so in its log and nowhere else.
    await expect.poll(() => shellLog(dataDir).find(record => record.event === 'update.failed')?.message)
      .toContain('500');
    const records = shellLog(dataDir);
    expect(records.some(record => record.event === 'update.available')).toBe(false);
    expect(records.some(record => record.event === 'shell.failed')).toBe(false);

    // The shell is still up and the workbench still works.
    expect(await shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? false)).toBe(true);
    const { hostUrl, cookie } = await hostSession(shell, dataDir);
    expect((await fetch(`${hostUrl}/api/bootstrap`, { headers: { Cookie: cookie } })).status).toBe(200);
    await expect(page.getByRole('button', { name: '切换导航' })).toBeVisible();
    expect(shellLog(dataDir).some(record => record.event === 'host.stopping')).toBe(false);
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await feed.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('a shell without a publish source says nothing about updates', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  // No feed: the update check has nothing to ask. It fires at the same moment the other
  // checks do, and stays silent.
  const shell = await startShell(dataDir, [], { AORK_DESKTOP_UPDATE_DELAY_MS: '200' });
  try {
    const page = await openWorkbench(shell);
    await new Promise(resolve => setTimeout(resolve, 1_000));

    // The shell's log is live — it is writing its own records all along — and none of them is
    // about an update.
    expect(shellLog(dataDir).some(record => record.event === 'host.listening')).toBe(true);
    expect(shellLog(dataDir).filter(record => record.event.startsWith('update.'))).toEqual([]);
    // The workbench is as it was.
    expect(await shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? false)).toBe(true);
    await expect(page.getByRole('button', { name: '切换导航' })).toBeVisible();
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});
