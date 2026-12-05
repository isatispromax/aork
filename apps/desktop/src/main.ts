import { app, nativeTheme, Notification, screen, session } from 'electron';
import type { BrowserWindow } from 'electron';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { exchangeAccessToken, storeSessionCookie } from './access.js';
import { readRuntimeRecord } from './bundled-runtime.js';
import { resolveLocalHostDataDirectory } from './data-directory.js';
import { createDesktopNotifier } from './desktop-notifier.js';
import { createEventStreamClient } from './event-stream.js';
import type { EventStreamClient } from './event-stream.js';
import { startLocalHost } from './local-host.js';
import type { LocalHost } from './local-host.js';
import { createShellLog } from './log.js';
import { createNotificationDecider } from './notification.js';
import { resolveHostRuntime, verifyHostRuntime } from './runtime.js';
import { createRunStatusProbe } from './run-status.js';
import type { RunStatusProbe } from './run-status.js';
import { findSession, sessionAddress } from './session-lookup.js';
import { claimSingleInstance } from './single-instance.js';
import { shellTheme } from './theme.js';
import { createShellTray, resolveTrayIconPath } from './tray.js';
import type { ShellTray } from './tray.js';
import { createWorkbenchWindow } from './window.js';
import { windowChrome } from './window-chrome.js';
import { createWindowStateStore, resolveWindowBounds, resolveZoomFactor } from './window-state.js';

/** The distribution the Local Host serves. A packaged application carries it beside its
 * resources; a development checkout uses the repository's own build. */
function resolveDistributionDirectory(): string {
  const override = process.env.AORK_DESKTOP_DISTRIBUTION_DIR;
  if (override) return resolve(override);
  if (app.isPackaged) return join(process.resourcesPath, 'aork');
  return resolve(__dirname, '..', '..', '..', 'dist');
}

/** The Local Host's data directory: the shell's own, separate from the command line's. */
const dataDirectoryOverride = process.env.AORK_DESKTOP_DATA_DIR;
const dataDir = resolveLocalHostDataDirectory(dataDirectoryOverride ? { override: dataDirectoryOverride } : {});

/** The shell's own directory inside it: the session cookie and the window's place live here,
 * and the application-level lock follows this directory, so a second copy of the application
 * finds the one that already runs. */
const shellDirectory = join(dataDir, 'shell');
mkdirSync(shellDirectory, { recursive: true });
mkdirSync(join(shellDirectory, 'session'), { recursive: true });
app.setPath('userData', shellDirectory);
app.setPath('sessionData', join(shellDirectory, 'session'));

const log = createShellLog(join(dataDir, 'logs', 'desktop-shell.log'));

let host: LocalHost | undefined;
let window: BrowserWindow | undefined;
let tray: ShellTray | undefined;
let probe: RunStatusProbe | undefined;
let events: EventStreamClient | undefined;
let stopping = false;

const ownsTheLock = claimSingleInstance({
  log,
  focus: () => {
    if (!window || window.isDestroyed()) return;
    window.show();
    window.focus();
    log.write('window.presented', {});
  },
});

if (!ownsTheLock) {
  // Another copy of the application already runs: this one leaves without starting a Host.
  app.exit(0);
} else {
  void app.whenReady().then(bootstrap).catch(async (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    log.write('shell.failed', { message });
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
    probe?.stop();
    events?.stop();
    void stopHost().then(code => app.exit(code ?? 0));
  });

  // The window hides to the tray instead of closing, so this only arrives when the shell has no
  // tray to come back to.
  app.on('window-all-closed', () => app.quit());
}

async function bootstrap() {
  const distributionDir = resolveDistributionDirectory();
  log.write('shell.started', { packaged: app.isPackaged, dataDir, distributionDir });

  const runtime = resolveHostRuntime({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    ...(process.env.AORK_DESKTOP_NODE ? { explicit: process.env.AORK_DESKTOP_NODE } : {}),
    ...(process.env.PATH ? { searchPath: process.env.PATH } : {}),
  });
  const version = await verifyHostRuntime(runtime.executable);
  // The packaged application knows where its runtime came from; the log keeps that with the
  // resolution, so a report about the Local Host names the runtime that ran it.
  const record = app.isPackaged ? readRuntimeRecord(process.resourcesPath) : undefined;
  log.write('shell.runtime', {
    source: runtime.source,
    executable: runtime.executable,
    version,
    ...(record ? { distribution: record.source, sha256: record.sha256, nodeAbi: record.nodeAbi ?? null } : {}),
  });

  host = await startLocalHost({ executable: runtime.executable, distributionDir, dataDir, log });
  void host.exited.then(exit => log.write('host.exited', { code: exit.code, signal: exit.signal }));

  // The shell reuses the Host's own authorization path: the launch token in the access link is
  // exchanged for the signed session cookie, and the window and the shell share that session.
  const cookie = await exchangeAccessToken(host.accessUrl);
  await storeSessionCookie(session.defaultSession.cookies, cookie, host.url);
  log.write('shell.access', { cookieName: cookie.name, url: host.url });

  // The window takes the platform's own chrome, the place the user left it at and the system's
  // colours.
  const store = createWindowStateStore(join(dataDir, 'window-state.json'));
  const state = store.read();
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  const bounds = resolveWindowBounds(state, workArea);
  const zoomFactor = resolveZoomFactor(state);
  const theme = shellTheme(nativeTheme.shouldUseDarkColors);
  nativeTheme.on('updated', () => {
    const next = shellTheme(nativeTheme.shouldUseDarkColors);
    if (window && !window.isDestroyed()) window.setBackgroundColor(next.background);
    log.write('window.theme', { dark: next.dark, background: next.background, source: nativeTheme.themeSource });
  });
  // The shell follows the system: it never pins a colour scheme of its own.
  nativeTheme.themeSource = 'system';

  window = createWorkbenchWindow({
    url: host.url,
    bounds,
    maximized: state?.maximized === true,
    zoomFactor,
    background: theme.background,
    isQuitting: () => stopping,
    keepsRunning: () => tray?.present === true,
    onHidden: () => log.write('window.resident', {}),
    onShown: () => log.write('window.shown', {}),
    onStateChanged: next => store.write(next),
  });
  window.webContents.on('did-finish-load', () => log.write('shell.window.loaded', { url: window?.webContents.getURL() }));
  log.write('window.opened', {
    ...bounds,
    maximized: state?.maximized === true,
    zoomFactor,
    chrome: windowChrome(process.platform),
    dark: theme.dark,
    themeSource: nativeTheme.themeSource,
  });

  // The tray: the place the application stays when its window is closed.
  tray = createShellTray({
    iconPath: resolveTrayIconPath({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, directory: __dirname }),
    actions: {
      showWindow: () => {
        if (!window || window.isDestroyed()) return;
        window.show();
        window.focus();
      },
      quit: () => {
        log.write('tray.quit', {});
        app.quit();
      },
    },
    log,
    state: { running: 0, total: 0 },
  });

  // The shell reads the Run state from the Host's own public query. The event stream that would
  // tell it the moment a Run starts belongs to the notification work.
  probe = createRunStatusProbe({
    source: { origin: host.url, cookie: `${cookie.name}=${cookie.value}` },
    log,
    onChange: status => tray?.update({ running: status.running, total: status.total }),
  });
  await probe.refresh();
  probe.start();

  // The shell subscribes to the Host's public event stream: the only way it learns about a
  // permission request, a finished Turn or a Run that stopped while the window is in the
  // background. The subscription is one of this identity's connections and the only one the
  // shell holds; a revoked session ends it.
  const hostUrl = host.url;
  const sessionCookie = `${cookie.name}=${cookie.value}`;
  const decider = createNotificationDecider();
  const notifier = createDesktopNotifier({
    log,
    isFocused: () => Boolean(window && !window.isDestroyed() && window.isFocused()),
    describe: sessionId => findSession({ origin: hostUrl, cookie: sessionCookie }, sessionId),
    openSession: address => {
      if (!window || window.isDestroyed()) return;
      window.show();
      window.focus();
      // The address is the workbench's own; a load that fails costs the notice its jump.
      void window.loadURL(sessionAddress(hostUrl, address)).catch(() => {});
    },
    showNotice: (title, body) => {
      const notice = new Notification({ title, body });
      return { onClick: handler => { notice.on('click', handler); } };
    },
  });
  events = createEventStreamClient({
    origin: hostUrl,
    cookie: sessionCookie,
    snapshot: 'sessions.overview',
    log,
    onEvent: event => {
      const request = decider.consider(event);
      if (request) notifier.announce(request);
    },
    onAccess: state => log.write('shell.access.revoked', { state }),
  });
  events.start();
}

async function stopHost(): Promise<number | null> {
  if (!host) return null;
  const exit = await host.stop();
  log.write('host.stopped', { code: exit.code, signal: exit.signal });
  return exit.code;
}
