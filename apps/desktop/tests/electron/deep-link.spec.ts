import { expect, test } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readShellLog } from '../../src/log.js';
import { startShell, quitShell } from './shell.js';

const session = '11111111-1111-1111-1111-111111111111';
const workspace = '22222222-2222-2222-2222-222222222222';
const fragment = `#workspace=${workspace}&session=${session}`;

function shellLog(dataDir: string) {
  return join(dataDir, 'logs', 'desktop-shell.log');
}

test('a deep link starts the application and opens the workbench at its target', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const shell = await startShell(dataDir, [`aork://session/${session}?workspace=${workspace}`]);
  try {
    const page = await shell.firstWindow();
    // The window ends at the target Host's own address, with the fragment the link named.
    await expect.poll(() => page.url()).toContain(fragment);
    expect(page.url()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    // The launch token never travels with a deep link: the shell reuses its own session cookie.
    expect(page.url()).not.toContain('token=');
    // The shell says which address it navigated to.
    const handled = readShellLog(shellLog(dataDir)).find(record => record.event === 'deeplink.handled');
    expect(handled?.url).toContain(fragment);
    // The link came in with the arguments the application was started with.
    expect(handled?.source).toBe('launch');
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('a deep link names a file and the line it shows', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const shell = await startShell(dataDir, [`aork://file/docs/readme.md?workspace=${workspace}&line=12`]);
  try {
    const page = await shell.firstWindow();
    // The file and its line are the fragment keys the workbench already understands.
    await expect.poll(() => page.url()).toContain(`#workspace=${workspace}&file=docs%2Freadme.md&line=12`);
    const handled = readShellLog(shellLog(dataDir)).find(record => record.event === 'deeplink.handled');
    expect(handled?.url).toContain(`#workspace=${workspace}&file=docs%2Freadme.md&line=12`);
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('a deep link brings the running application back and navigates it', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const shell = await startShell(dataDir);
  try {
    const page = await shell.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//);
    // The window went to the tray: the deep link has to bring it back.
    await shell.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]?.hide(); });
    expect(await shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())).toBe(false);

    // A second copy of the application hands the link over to the one that already runs.
    const second = await startShell(dataDir, [`aork://session/${session}?workspace=${workspace}`]).catch(() => undefined);
    if (second) await second.close().catch(() => {});

    await expect.poll(() => page.url()).toContain(fragment);
    expect(page.url()).not.toContain('token=');
    expect(await shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())).toBe(true);
    const handled = readShellLog(shellLog(dataDir)).find(record => record.event === 'deeplink.handled');
    expect(handled?.url).toContain(fragment);
    // The second copy of the application handed the link over.
    expect(handled?.source).toBe('second-instance');
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('a deep link that arrives through open-url navigates the workbench', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const shell = await startShell(dataDir);
  try {
    const page = await shell.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//);
    // macOS hands a deep link over through this event.
    await shell.evaluate(({ app }, link) => {
      app.emit('open-url', { preventDefault() {} }, link);
    }, `aork://session/${session}?workspace=${workspace}`);
    await expect.poll(() => page.url()).toContain(fragment);
    expect(page.url()).not.toContain('token=');
    const handled = readShellLog(shellLog(dataDir)).find(record => record.event === 'deeplink.handled');
    expect(handled?.source).toBe('open-url');
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('a deep link the shell cannot honour fails loudly instead of doing nothing', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const shell = await startShell(dataDir);
  try {
    const page = await shell.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//);
    const before = page.url();
    await shell.evaluate(({ app }) => {
      app.emit('open-url', { preventDefault() {} }, 'aork://colour/blue');
    });
    // The failure is recorded and the window does not go somewhere else.
    await expect.poll(() => readShellLog(shellLog(dataDir)).some(record => record.event === 'deeplink.failed')).toBe(true);
    const failure = readShellLog(shellLog(dataDir)).find(record => record.event === 'deeplink.failed');
    expect(failure?.reason).toBe('unknown-target');
    expect(page.url()).toBe(before);
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});
