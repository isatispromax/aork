import { _electron } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const require = createRequire(__filename);
const repoRoot = resolve(__dirname, '..', '..', '..', '..');

export const distributionDir = join(repoRoot, 'dist');
export const shellEntry = join(repoRoot, 'apps/desktop/dist/main.js');
/** The Electron binary the shell runs under. The package's layout differs per platform: macOS
 * keeps the executable inside the application bundle, the other platforms ship a bare binary. */
export const electronBinary = join(
  dirname(require.resolve('electron/package.json', { paths: [join(repoRoot, 'apps/desktop')] })),
  'dist',
  ...(process.platform === 'darwin' ? ['Electron.app', 'Contents', 'MacOS', 'Electron'] : ['electron']),
);

/** A real Desktop Shell process: it brings up its own Local Host. The extra arguments are the
 * ones the operating system hands over when it starts the application for a deep link; the
 * environment entries are the ones the test wants the shell to read. */
export async function startShell(
  dataDir: string,
  extraArguments: string[] = [],
  environment: Record<string, string> = {},
): Promise<ElectronApplication> {
  const inherited: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) inherited[name] = value;
  return _electron.launch({
    // Playwright injects its own loader when no executable path is given; the sandbox is off
    // because this machine restricts unprivileged user namespaces.
    args: ['--no-sandbox', '--disable-dev-shm-usage', shellEntry, ...extraArguments],
    cwd: repoRoot,
    env: {
      ...inherited,
      AORK_DESKTOP_DATA_DIR: dataDir,
      AORK_DESKTOP_NODE: process.execPath,
      AORK_DESKTOP_DISTRIBUTION_DIR: distributionDir,
      ...environment,
    },
    timeout: 120_000,
  });
}

/** The user leaves the application: the shell stops its Host and exits behind it. */
export async function quitShell(shell: ElectronApplication) {
  const closed = shell.waitForEvent('close').catch(() => {});
  await shell.evaluate(({ app }) => { app.quit(); }).catch(() => {});
  await closed;
}

/** A real Host process, started the way the command line starts one. */
export async function startHost(dataDir: string) {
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

/** The window the shell shows. */
export async function workbenchWindow(shell: ElectronApplication) {
  return shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0] ?? null);
}
