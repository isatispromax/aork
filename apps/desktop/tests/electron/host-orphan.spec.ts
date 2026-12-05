import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readShellLog } from '../../src/log.js';
import { startHost, startShell } from './shell.js';

/** Whether a process still runs: a process that only waits to be reaped holds nothing. */
function running(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')); }
  catch { return true; }
}

/** The Local Host this test started: it must not stay behind, not even when the test
 * times out before its own cleanup runs. */
let hostPid = 0;
test.afterEach(() => {
  if (hostPid && running(hostPid)) process.kill(hostPid, 'SIGKILL');
  hostPid = 0;
});

test('a force-killed Desktop Shell leaves no Local Host behind', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const shell = await startShell(dataDir);
  try {
    const page = await shell.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    // The Local Host is up: the shell's own log holds its address and its process.
    const records = readShellLog(join(dataDir, 'logs', 'desktop-shell.log'));
    const url = records.find(record => record.event === 'host.listening')?.url as string | undefined;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    hostPid = Number(records.find(record => record.event === 'host.spawned')?.pid);
    expect(hostPid).toBeGreaterThan(0);
    // The shell is force-killed: the signal never reaches its JavaScript, so it never
    // writes the shutdown request.
    shell.process().kill('SIGKILL');
    // The Local Host does not linger: it stopped on its own.
    await expect.poll(() => running(hostPid), { timeout: 30_000 }).toBe(false);
    // It stopped serving as well.
    await expect.poll(async () => { try { await fetch(url!); return 'serving'; } catch { return 'gone'; } }, { timeout: 30_000 }).toBe('gone');
    // The data directory is free again: a second Host takes it over.
    const second = await startHost(dataDir);
    try { expect(second.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/); }
    finally { await second.stop(); }
  } finally {
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});
