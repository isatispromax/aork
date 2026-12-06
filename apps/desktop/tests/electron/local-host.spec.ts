import { expect, test } from '@playwright/test';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readShellLog } from '../../src/log.js';
import { startHost, startShell, quitShell } from './shell.js';

test('the Desktop Shell brings up a Local Host and shows the real workbench', async () => {
  // The Host logs the directory it really holds; on macOS the temporary directory is a
  // symlink, so the two paths only match once the temporary one is resolved.
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), 'aork-desktop-')));
  const shell = await startShell(dataDir);
  try {
    const page = await shell.firstWindow();
    // The window points at the Local Host itself, not at the access link that carries the token.
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(page.url()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    // The Host's own workbench rendered: its header is there and the login shell is not.
    await expect(page.getByRole('button', { name: '切换导航' })).toBeVisible();
    await expect(page.getByRole('heading', { name: '需要工作台访问链接' })).toHaveCount(0);
    // The Local Host serves from the Desktop Shell's own data directory.
    expect(existsSync(join(dataDir, 'aork.sqlite'))).toBe(true);
    const records = readShellLog(join(dataDir, 'logs', 'desktop-shell.log'));
    expect(records.find(record => record.event === 'host.listening')?.dataDir).toBe(dataDir);
    if (process.platform === 'darwin') {
      const iconPath = String(records.find(record => record.event === 'tray.created')?.iconPath);
      const scales = await shell.evaluate(({ nativeImage }, file) => nativeImage.createFromPath(file).getScaleFactors(), iconPath);
      expect(scales).toEqual([1, 2]);
    }
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('quitting the Desktop Shell stops the Local Host and releases the data directory', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const shell = await startShell(dataDir);
  let left = false;
  try {
    const page = await shell.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    await expect(page.getByRole('button', { name: '切换导航' })).toBeVisible();
    // The user leaves the application.
    await quitShell(shell);
    left = true;
    // The Host took its explicit stop and left the data directory lock behind.
    const records = readShellLog(join(dataDir, 'logs', 'desktop-shell.log'));
    expect(records.some(record => record.event === 'host.stopping')).toBe(true);
    expect(records.find(record => record.event === 'host.exited')?.code).toBe(0);
    // A second Host takes the same data directory over.
    const second = await startHost(dataDir);
    expect(second.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    await second.stop();
  } finally {
    if (!left) await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});
