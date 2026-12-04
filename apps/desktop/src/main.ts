import { app, session } from 'electron';
import { join, resolve } from 'node:path';
import { exchangeAccessToken, storeSessionCookie } from './access.js';
import { resolveLocalHostDataDirectory } from './data-directory.js';
import { startLocalHost } from './local-host.js';
import type { LocalHost } from './local-host.js';
import { createShellLog } from './log.js';
import type { ShellLog } from './log.js';
import { resolveHostRuntime, verifyHostRuntime } from './runtime.js';
import { createWorkbenchWindow } from './window.js';

/** The distribution the Local Host serves. A packaged application carries it beside its
 * resources; a development checkout uses the repository's own build. */
function resolveDistributionDirectory(): string {
  const override = process.env.AORK_DESKTOP_DISTRIBUTION_DIR;
  if (override) return resolve(override);
  if (app.isPackaged) return join(process.resourcesPath, 'aork');
  return resolve(__dirname, '..', '..', '..', 'dist');
}

let log: ShellLog | undefined;
let host: LocalHost | undefined;
let stopping = false;

async function bootstrap() {
  const dataDirectoryOverride = process.env.AORK_DESKTOP_DATA_DIR;
  const runtimeOverride = process.env.AORK_DESKTOP_NODE;
  const dataDir = resolveLocalHostDataDirectory(dataDirectoryOverride ? { override: dataDirectoryOverride } : {});
  const distributionDir = resolveDistributionDirectory();
  log = createShellLog(join(dataDir, 'logs', 'desktop-shell.log'));
  log.write('shell.started', { packaged: app.isPackaged, dataDir, distributionDir });

  const runtime = resolveHostRuntime({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    ...(runtimeOverride ? { explicit: runtimeOverride } : {}),
    ...(process.env.PATH ? { searchPath: process.env.PATH } : {}),
  });
  const version = await verifyHostRuntime(runtime.executable);
  log.write('shell.runtime', { source: runtime.source, executable: runtime.executable, version });

  host = await startLocalHost({ executable: runtime.executable, distributionDir, dataDir, log });
  void host.exited.then(exit => log?.write('host.exited', { code: exit.code, signal: exit.signal }));

  // The shell reuses the Host's own authorization path: the launch token in the access link is
  // exchanged for the signed session cookie, and the window and the shell share that session.
  const cookie = await exchangeAccessToken(host.accessUrl);
  await storeSessionCookie(session.defaultSession.cookies, cookie, host.url);
  log.write('shell.access', { cookieName: cookie.name, url: host.url });

  const window = createWorkbenchWindow({ url: host.url });
  window.webContents.on('did-finish-load', () => log?.write('shell.window.loaded', { url: window.webContents.getURL() }));
}

app.whenReady().then(bootstrap).catch(async (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  log?.write('shell.failed', { message });
  console.error(message);
  // A Host that is already running still takes its explicit stop: it must not stay behind
  // holding the data directory.
  await stopHost();
  app.exit(1);
});

// The user leaves the application: the Host takes its explicit stop, which releases the data
// directory lock and lets a Workspace Claim go, and the application exits behind it.
app.on('before-quit', event => {
  if (!host || stopping) return;
  event.preventDefault();
  stopping = true;
  void stopHost().then(code => app.exit(code ?? 0));
});

async function stopHost(): Promise<number | null> {
  if (!host) return null;
  const exit = await host.stop();
  log?.write('host.stopped', { code: exit.code, signal: exit.signal });
  return exit.code;
}

// Without a tray the shell is its window: closing the window ends the application. The tray
// residency that keeps a Host alive behind a closed window arrives with the shell's presence work.
app.on('window-all-closed', () => app.quit());
