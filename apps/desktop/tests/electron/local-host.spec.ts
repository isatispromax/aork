import { expect, test } from '@playwright/test';
import { _electron } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readShellLog } from '../../src/log.js';

const repoRoot = resolve(__dirname, '..', '..', '..', '..');
const distributionDir = join(repoRoot, 'dist');
const shellEntry = join(repoRoot, 'apps/desktop/dist/main.js');

/** A real Desktop Shell process: it brings up its own Local Host. */
async function startShell(dataDir: string): Promise<ElectronApplication> {
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) environment[name] = value;
  return _electron.launch({
    // Playwright injects its own loader when no executable path is given; the sandbox is off
    // because this machine restricts unprivileged user namespaces.
    args: ['--no-sandbox', '--disable-dev-shm-usage', shellEntry],
    cwd: repoRoot,
    env: {
      ...environment,
      AORK_DESKTOP_DATA_DIR: dataDir,
      AORK_DESKTOP_NODE: process.execPath,
      AORK_DESKTOP_DISTRIBUTION_DIR: distributionDir,
    },
    timeout: 120_000,
  });
}

/** A real Host process, started the way the command line starts one. */
async function startHost(dataDir: string) {
  const child = spawn(process.execPath, [
    join(distributionDir, 'server', 'main.mjs'),
    '--data-dir', dataDir,
    '--distribution-dir', distributionDir,
    '--host', '127.0.0.1',
    '--port', '0',
    '--insecure-loopback',
  ], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  const url = await new Promise<string>((resolve, reject) => {
    let output = '';
    let errors = '';
    child.stdout.on('data', chunk => {
      output += String(chunk);
      const line = output.split('\n').find(entry => entry.includes('host.listening'));
      if (line) resolve((JSON.parse(line) as { url: string }).url);
    });
    child.stderr.on('data', chunk => { errors += String(chunk); });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(`The Host exited before it reported an address. ${errors}`)));
  });
  return { url, async stop() { child.stdin.write('shutdown\n'); await exited; } };
}

/** The user leaves the application: the shell stops its Host and exits behind it. */
async function quitShell(shell: ElectronApplication) {
  const closed = shell.waitForEvent('close').catch(() => {});
  await shell.evaluate(({ app }) => { app.quit(); }).catch(() => {});
  await closed;
}

test('the Desktop Shell brings up a Local Host and shows the real workbench', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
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
