import { app, dialog, nativeTheme, Notification, screen, session } from 'electron';
import type { BrowserWindow } from 'electron';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { exchangeAccessToken, storeSessionCookie } from './access.js';
import { installApplicationMenu } from './application-menu.js';
import { readRuntimeRecord } from './bundled-runtime.js';
import { resolveLocalHostDataDirectory } from './data-directory.js';
import { botNoticeAllowed } from './bot-notifications.js';
import { createDesktopNotifier } from './desktop-notifier.js';
import { DEEP_LINK_SCHEME, deepLinkIn } from './deep-link.js';
import { createDeepLinkHandler } from './deep-link-handler.js';
import { workbenchWindow } from './deep-link-window.js';
import { listenForDevelopmentShutdown } from './development.js';
import { createEventStreamClient } from './event-stream.js';
import { createHostSwitcher } from './host-switcher.js';
import type { HostSwitcher, SwitcherHost } from './host-switcher.js';
import { deploymentSession } from './deployment-tls.js';
import { findHostSession, hostSessionCookieNames, revokeHostSession } from './host-session.js';
import type { HostSession } from './host-session.js';
import { createHostStore, hostLabel } from './hosts.js';
import type { HostEntry, HostState } from './hosts.js';
import { startLocalHost } from './local-host.js';
import type { LocalHost } from './local-host.js';
import { createShellLog } from './log.js';
import { createNotificationDecider } from './notification.js';
import { exchangeRemoteAccess, resolveRemoteTarget } from './remote-host.js';
import { resolveHostRuntime, verifyHostRuntime } from './runtime.js';
import { createRunStatusProbe } from './run-status.js';
import { findSession, sessionAddress } from './session-lookup.js';
import { claimSingleInstance } from './single-instance.js';
import type { SwitcherCommand } from './switcher-command.js';
import { shellTheme } from './theme.js';
import { createShellTray } from './tray.js';
import type { ShellTray } from './tray.js';
import { createUnreadBadge } from './unread-badge.js';
import { createUpdateCoordinator, resolveShellVersion } from './update.js';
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

const supervisedDevelopment = !app.isPackaged && process.env.AORK_DESKTOP_DEV === '1';
const developmentResources = supervisedDevelopment ? process.env.AORK_DESKTOP_RESOURCES_DIR : undefined;
const shellResources = app.isPackaged ? process.resourcesPath : developmentResources ?? resolve(__dirname, '..', 'resources');
const appIcon = join(shellResources, 'icon.png');
const desktopVersion = resolveShellVersion({
  packaged: app.isPackaged,
  packagedVersion: app.getVersion(),
  packageJsonPath: join(shellResources, '..', 'package.json'),
});

/** The Local Host's name in the shell's own lists. */
const LOCAL_HOST_LABEL = '本机宿主';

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
app.name = 'Aork';

const log = createShellLog(join(dataDir, 'logs', 'desktop-shell.log'));

/** The Hosts the shell remembers. It lives in the shell's own directory beside the session, and
 * it holds connection settings and public certificates only. */
const hostStore = createHostStore(join(shellDirectory, 'hosts.json'));

let host: LocalHost | undefined;
let window: BrowserWindow | undefined;
let tray: ShellTray | undefined;
let followedHost: AbortController | undefined;
let switcher: HostSwitcher | undefined;
let stopping = false;
/** The Host the window is showing: the Local Host, or the Remote Host the user picked. */
let selected: HostEntry | undefined;
/** The Local Host's own session. */
let localSession: HostSession | undefined;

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
  if (supervisedDevelopment) console.error('Aork 桌面已在使用此数据目录。请从托盘退出旧的桌面进程后重新运行 pnpm dev:desktop。');
  app.exit(supervisedDevelopment ? 1 : 0);
} else {
  // Set the application menu before Electron installs its default during startup.
  installApplicationMenu(() => switcher?.open());
  const startup = app.whenReady().then(bootstrap);
  if (supervisedDevelopment) {
    // Let startup finish if a rebuild arrives before the Host handle is available.
    listenForDevelopmentShutdown(() => { void startup.then(() => app.quit(), () => {}); });
  }
  void startup.catch(async (error: unknown) => {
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
    if (!host) return;
    event.preventDefault();
    if (stopping) return;
    stopping = true;
    void stopHost().then(code => app.exit(code ?? 0));
  });

  // The window hides to the tray instead of closing, so this only arrives when the shell has no
  // tray to come back to.
  app.on('window-all-closed', () => app.quit());
}

// --- Deep links ---
// A deep link is parsed only at the shell's own layer: the server never sees it. The shell turns
// it into a fragment on the target Host's URL — the keys the workbench already understands. The
// target Host is a parameter: the deep link lands on whichever Host the shell is facing — the
// Local Host, or the Remote Host the user picked — and the landing point does not change.
const deepLinks = createDeepLinkHandler({
  log,
  hostUrl: () => selected?.origin,
  window: () => (window && !window.isDestroyed() ? workbenchWindow(window, selected?.certificate) : undefined),
  onFailure: report => {
    // The failure has to be visible: the log keeps the record, the window comes to the front and
    // the screen says what went wrong.
    if (window && !window.isDestroyed()) {
      window.show();
      window.focus();
    }
    const notice = { type: 'error' as const, title: '深链接打不开', message: report.detail, detail: report.link };
    try {
      const shown = window && !window.isDestroyed()
        ? dialog.showMessageBox(window, notice)
        : dialog.showMessageBox(notice);
      void shown.catch(() => {});
    } catch {
      // The screen cannot say it: the log keeps the record.
    }
  },
});

// The temporary macOS development bundle must not replace the installed app's protocol handler.
if (!supervisedDevelopment || process.platform !== 'darwin') {
  const developmentEntry = process.argv[1];
  if (process.defaultApp && developmentEntry) {
    app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME, process.execPath, [resolve(developmentEntry)]);
  } else {
    app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME);
  }
}

// macOS hands a deep link over through the open-url event; Linux and Windows hand it over in the
// arguments of the second copy of the application.
app.on('open-url', (event, url) => {
  event.preventDefault();
  void deepLinks.handle(url, 'open-url');
});
app.on('second-instance', (_event, argv) => {
  const link = deepLinkIn(argv);
  if (link) void deepLinks.handle(link, 'second-instance');
});

// The application was started by a deep link: the link is in its own arguments.
if (ownsTheLock) {
  const launchLink = deepLinkIn(process.argv);
  if (launchLink) void deepLinks.handle(launchLink, 'launch');
}

// The workbench has loaded: the deep link that waited for it is honoured now. The shell's own
// switcher window runs in another session partition and has nothing to do with deep links.
app.on('browser-window-created', (_event, created) => {
  if (!selected || created.webContents.session !== deploymentSession(session, selected)) return;
  const settle = () => { void deepLinks.ready(); };
  created.webContents.once('did-finish-load', settle);
  created.webContents.on('did-fail-load', (_event, _code, _description, _url, isMainFrame) => {
    if (isMainFrame) settle();
  });
});
// --- The end of the deep links ---

async function bootstrap() {
  app.setAboutPanelOptions({ applicationName: 'Aork', applicationVersion: desktopVersion, version: '', iconPath: appIcon });
  // The installed macOS app gets its Dock icon from the bundle. Development runs inside Electron.
  if (!app.isPackaged && process.platform === 'darwin') app.dock?.setIcon(appIcon);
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

  const developmentPort = supervisedDevelopment ? Number(process.env.AORK_DESKTOP_DEV_PORT) : NaN;
  const port = Number.isInteger(developmentPort) && developmentPort > 0 && developmentPort <= 65535 ? developmentPort : 0;
  host = await startLocalHost({ executable: runtime.executable, distributionDir, dataDir, port, log });
  void host.exited.then(exit => log.write('host.exited', { code: exit.code, signal: exit.signal }));

  // The shell reuses the Host's own authorization path: the launch token in the access link is
  // exchanged for the signed session cookie, and the window and the shell share that session.
  const cookie = await exchangeAccessToken(host.accessUrl);
  await storeSessionCookie(session.defaultSession.cookies, cookie, host.url);
  localSession = { name: cookie.name, value: cookie.value };
  log.write('shell.access', { cookieName: cookie.name, url: host.url });

  // The Hosts the shell knows: its own Local Host and the Remote Hosts the user named. A Remote
  // Host the shell still holds a session for is the one the user was last looking at.
  const local: HostEntry = { origin: host.url, label: LOCAL_HOST_LABEL, kind: 'local' };
  const remembered = hostStore.read();
  const restored = supervisedDevelopment ? undefined : remembered.hosts.find(entry => entry.origin === remembered.selected);
  const restoredSession = restored ? await sessionOf(restored) : undefined;
  selected = restored && restoredSession ? restored : local;
  log.write('shell.host.selected', {
    origin: selected.origin,
    kind: selected.kind,
    restored: Boolean(restored && restoredSession),
  });

  nativeTheme.on('updated', () => {
    const next = shellTheme(nativeTheme.shouldUseDarkColors);
    if (window && !window.isDestroyed()) window.setBackgroundColor(next.background);
    log.write('window.theme', { dark: next.dark, background: next.background, source: nativeTheme.themeSource });
  });
  // The shell follows the system: it never pins a colour scheme of its own.
  nativeTheme.themeSource = 'system';

  openWorkbench(selected);

  // The switcher is the shell's own window: it draws the Hosts the shell remembers and asks the
  // shell to carry out what the user picked.
  switcher = createHostSwitcher({
    pagePath: join(shellResources, 'hosts.html'),
    version: desktopVersion,
    assets: join(distributionDir, 'deploy'),
    deploymentCertificate: origin => hostStore.read().hosts.find(entry => entry.origin === origin)?.certificate,
    onDeployed: async ({ origin, certificate, cookie }, systemSsh, updated) => {
      const prior = hostStore.read().hosts.find(candidate => candidate.origin === origin);
      if ((prior || updated) && prior?.certificate?.trim() !== certificate.trim())
        throw new Error('此地址已关联其他工作台。请核对证书和地址，确认变更后先移除旧记录。');
      const target = systemSsh ?? (updated ? prior?.systemSsh : undefined);
      const entry: HostEntry = { origin, certificate, kind: 'remote', label: prior?.label ?? hostLabel(origin), ...(target && { systemSsh: target }) };
      const jar = deploymentSession(session, entry).cookies;
      await storeSessionCookie(jar, {
        name: hostSessionCookieNames(origin)[1], value: cookie, secure: true,
        httpOnly: true, path: '/', sameSite: 'strict', expiresAt: Date.now() + 30 * 86400_000,
      }, origin);
      await rememberAndSelect(entry, updated);
    },
    icon: appIcon,
    hosts: () => switcherHosts(),
    onCommand: command => carryOut(command),
    onFailure: error => reportFailure(error),
    log,
    background: shellTheme(nativeTheme.shouldUseDarkColors).background,
  });

  // The tray: the place the application stays when its window is closed.
  tray = createShellTray({
    iconPath: join(shellResources, process.platform === 'darwin' ? 'tray.png' : 'icon.png'),
    actions: {
      showWindow: () => {
        if (!window || window.isDestroyed()) return;
        window.show();
        window.focus();
      },
      switchHost: () => { switcher?.open(); },
      quit: () => {
        log.write('tray.quit', {});
        app.quit();
      },
    },
    log,
    state: { running: 0, total: 0 },
  });

  // The shell follows the Host the window is showing: its Run state and its public event stream
  // belong to that Host, and they move with it.
  await followHost(selected);

  // --- The updater ----------------------------------------------------------
  // It asks its own question, away from the window: it holds no reference to the window or to
  // the Host, so an update check never interrupts the workbench and never touches a Run that
  // is going. Its answer reaches the log and nothing else. v1 ships an unsigned package with
  // no publish source, and without one the updater asks nothing and says nothing.
  const updateDelay = process.env.AORK_DESKTOP_UPDATE_DELAY_MS;
  const updateDelayMs = updateDelay ? Number(updateDelay) : Number.NaN;
  const updater = createUpdateCoordinator({
    environment: {
      ...(process.env.AORK_DESKTOP_UPDATE_FEED ? { feedUrl: process.env.AORK_DESKTOP_UPDATE_FEED } : {}),
      ...(process.env.AORK_DESKTOP_UPDATE_PROVIDER ? { provider: process.env.AORK_DESKTOP_UPDATE_PROVIDER } : {}),
    },
    currentVersion: desktopVersion,
    log,
    ...(Number.isFinite(updateDelayMs) && updateDelayMs >= 0 ? { delayMs: updateDelayMs } : {}),
  });
  void updater.start();
  app.on('before-quit', () => updater.stop());
  // --- The end of the updater ------------------------------------------------
}

// Chromium session partitions are fixed at window creation. Preserve the
// existing bounds and zoom when a deployment requires an isolated partition.
function openWorkbench(entry: HostEntry) {
  const previous = window && !window.isDestroyed() ? window : undefined;
  // The window takes the platform's own chrome, the place the user left it at and the system's
  // colours.
  const store = createWindowStateStore(join(dataDir, 'window-state.json'));
  const state = store.read();
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  const bounds = previous?.getNormalBounds() ?? resolveWindowBounds(state, workArea);
  const zoomFactor = previous?.webContents.getZoomFactor() ?? resolveZoomFactor(state);
  const maximized = previous?.isMaximized() ?? state?.maximized === true;
  const theme = shellTheme(nativeTheme.shouldUseDarkColors);
  window = createWorkbenchWindow({
    url: entry.origin,
    session: deploymentSession(session, entry),
    onLoadFailure: reportFailure,
    icon: appIcon,
    bounds,
    maximized,
    zoomFactor,
    background: theme.background,
    isQuitting: () => stopping,
    keepsRunning: () => tray?.present === true,
    onHidden: () => log.write('window.resident', {}),
    onShown: () => log.write('window.shown', {}),
    onStateChanged: next => store.write(next),
  });
  window.webContents.on('did-finish-load', () => log.write('shell.window.loaded', { url: window?.webContents.getURL() }));
  if (supervisedDevelopment && !previous) {
    window.webContents.once('did-finish-load', () => {
      console.log(JSON.stringify({ event: 'desktop.ready', url: entry.origin }));
    });
  }
  // The switcher has an entry of its own: the window answers Ctrl/Cmd+Shift+H.
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (!input.shift || !(input.control || input.meta)) return;
    if (input.key.toLowerCase() !== 'h') return;
    event.preventDefault();
    switcher?.open();
  });
  log.write('window.opened', {
    ...bounds,
    maximized,
    zoomFactor,
    chrome: windowChrome(process.platform),
    dark: theme.dark,
    themeSource: nativeTheme.themeSource,
  });
  previous?.destroy();
}

async function stopHost(): Promise<number | null> {
  switcher?.close();
  followedHost?.abort();
  if (!host) return null;
  if (supervisedDevelopment && localSession) {
    const developmentSession = localSession;
    localSession = undefined;
    try {
      await revokeHostSession({ origin: host.url, session: developmentSession, jar: session.defaultSession.cookies });
      log.write('shell.dev.session.revoked', {});
    } catch (error) {
      log.write('shell.dev.session.revokeFailed', { message: error instanceof Error ? error.message : String(error) });
    }
  }
  const exit = await host.stop();
  log.write('host.stopped', { code: exit.code, signal: exit.signal });
  return exit.code;
}

/** The Hosts the shell knows: its own Local Host and the Remote Hosts the user named. */
function hostList(): HostEntry[] {
  const local: HostEntry = { origin: host?.url ?? '', label: LOCAL_HOST_LABEL, kind: 'local' };
  return [local, ...hostStore.read().hosts];
}

/** The session the shell holds for a Host: the Local Host's own, or the one in the cookie jar. */
async function sessionOf(entry: HostEntry): Promise<HostSession | undefined> {
  if (entry.kind === 'local' && host && entry.origin === host.url) return localSession;
  return findHostSession(deploymentSession(session, entry).cookies, entry.origin);
}

/** The shell follows the Host the window is showing.
 *
 * The Run state and the public event stream belong to that Host: the shell reads the Run state
 * from the Host's own public query, and it subscribes to the Host's public event stream — the
 * only way it learns about a permission request, a finished Turn or a Run that stopped while
 * the window is in the background. The subscription is one of this identity's connections; a
 * revoked session ends it. */
async function followHost(entry: HostEntry): Promise<void> {
  followedHost?.abort();
  const lifetime = new AbortController();
  followedHost = lifetime;
  const { signal } = lifetime;
  const held = await sessionOf(entry);
  if (signal.aborted) return;
  if (!held) {
    log.write('shell.host.session', { origin: entry.origin, state: 'absent' });
    return;
  }
  const source = { ...entry, cookie: `${held.name}=${held.value}` };
  const probe = createRunStatusProbe({
    source,
    log,
    onChange: status => {
      if (!signal.aborted) tray?.update({ running: status.running, total: status.total });
    },
  });
  const unreadBadge = process.platform === 'darwin'
    ? createUnreadBadge({ source, log, setCount: count => app.dock?.setBadge(count > 0 ? String(count) : '') })
    : undefined;
  const decider = createNotificationDecider();
  const activeNotices = new Set<Notification>();
  const closeNotice = (notice: Notification) => {
    try { notice.close?.(); } catch (error) {
      log.write('notification.closeFailed', { message: error instanceof Error ? error.message : String(error) });
    } finally {
      activeNotices.delete(notice);
    }
  };
  let botGraph: string | undefined;
  const notifier = createDesktopNotifier({
    log,
    isFocused: () => signal.aborted || Boolean(window && !window.isDestroyed() && window.isFocused()),
    describe: sessionId => findSession(source, sessionId),
    allow: request => botGraph ? botNoticeAllowed(source, botGraph, request) : Promise.resolve(true),
    openSession: address => {
      if (signal.aborted || !window || window.isDestroyed()) return;
      window.show();
      window.focus();
      // The address is the workbench's own; a load that fails costs the notice its jump.
      void window.loadURL(sessionAddress(source.origin, address)).catch(() => {});
    },
    showNotice: (title, body) => {
      const notice = new Notification({ title, body, ...(process.platform === 'linux' ? { icon: appIcon } : {}) });
      // Retain the native notification while its click can still reach this Host.
      if (activeNotices.size >= 64) {
        const oldest = activeNotices.values().next().value;
        if (oldest) closeNotice(oldest);
      }
      activeNotices.add(notice);
      const release = () => { activeNotices.delete(notice); };
      // On Windows a timed-out toast can still be clicked from Action Center.
      if (process.platform !== 'win32') notice.once('close', release);
      notice.once('failed', release);
      try { notice.show(); } catch (error) {
        closeNotice(notice);
        throw error;
      }
      return { onClick: handler => {
        notice.once('click', () => {
          if (activeNotices.delete(notice)) handler();
        });
      } };
    },
  });
  const events = createEventStreamClient({
    ...source,
    snapshot: 'sessions.overview',
    onGraph: (hash, plugins) => { botGraph = plugins.includes('bots') ? hash : undefined; },
    log,
    onEvent: event => {
      if (event.type === 'workbench.unreadChanged' || event.type === 'workbench.unreadBatchChanged') unreadBadge?.refresh();
      const request = decider.consider(event);
      if (request) notifier.announce(request);
    },
    onSubscribed: () => unreadBadge?.refresh(),
    onAccess: state => {
      log.write('shell.access.revoked', { state });
      lifetime.abort();
    },
  });
  signal.addEventListener('abort', () => {
    probe.stop();
    events.stop();
    unreadBadge?.stop();
    for (const notice of activeNotices) closeNotice(notice);
  }, { once: true });
  void probe.refresh();
  probe.start();
  events.start();
}

/** The Hosts the switcher draws. */
async function switcherHosts(): Promise<SwitcherHost[]> {
  const hosts: SwitcherHost[] = [];
  for (const entry of hostList()) {
    hosts.push({
      origin: entry.origin,
      label: entry.label,
      kind: entry.kind,
      active: selected?.origin === entry.origin,
      signedIn: Boolean(await sessionOf(entry)),
      deployed: Boolean(entry.certificate),
      ...(entry.systemSsh && { systemSsh: entry.systemSsh }),
    });
  }
  return hosts;
}

async function rememberAndSelect(entry: HostEntry, updated = false) {
  const state = hostStore.read();
  hostStore.write({
    selected: entry.origin,
    hosts: [...state.hosts.filter(host => host.origin !== entry.origin), entry],
  });
  log.write('shell.host.connected', { origin: entry.origin });
  await selectHost(entry.origin, updated);
}

/** The user picked something in the switcher: the shell carries it out. */
async function carryOut(command: SwitcherCommand): Promise<void> {
  if (command.action === 'switch') {
    await selectHost(command.origin);
    return;
  }
  if (command.action === 'connect') {
    // The exchange goes through the Host's own route and the Host's own origin rules: the shell
    // adds no channel of its own, and it never retries the exchange on its own.
    const target = resolveRemoteTarget(command.address, command.link);
    if (hostStore.read().hosts.some(entry => entry.origin === target.origin && entry.certificate))
      throw new Error('这个工作台使用 SSH 部署，请通过 SSH 配置重新登录。');
    const cookie = await exchangeRemoteAccess(target);
    await storeSessionCookie(session.defaultSession.cookies, cookie, target.origin);
    await rememberAndSelect({ origin: target.origin, label: hostLabel(target.origin), kind: 'remote' });
    return;
  }
  const entry = hostStore.read().hosts.find(candidate => candidate.origin === command.origin);
  if (!entry) return;
  const partition = deploymentSession(session, entry);
  if (command.action === 'signout') {
    const held = await sessionOf(entry);
    if (held) await revokeHostSession({ ...entry, session: held, jar: partition.cookies });
    log.write('shell.host.signedOut', { origin: command.origin });
    // The Host refuses that Host now: the window shows the access it no longer has.
    if (selected?.origin === command.origin) await selectHost(command.origin);
    return;
  }
  const state = hostStore.read();
  const next: HostState = { hosts: state.hosts.filter(host => host.origin !== command.origin) };
  if (state.selected && state.selected !== command.origin) next.selected = state.selected;
  hostStore.write(next);
  log.write('shell.host.forgotten', { origin: command.origin });
  if (selected?.origin === command.origin) await selectHost(hostList()[0]?.origin ?? '');
  if (entry.certificate) await partition.clearStorageData();
}

/** The window shows another Host: its workbench loads, and the shell follows it. */
async function selectHost(origin: string, updated = false): Promise<void> {
  const entry = hostList().find(candidate => candidate.origin === origin);
  if (!entry) throw new Error(`The shell knows no Host at ${origin}.`);
  selected = entry;
  const state = hostStore.read();
  const next: HostState = { hosts: state.hosts };
  // The Local Host's address changes with every start: it is never the one to come back to.
  if (entry.kind === 'remote') next.selected = entry.origin;
  hostStore.write(next);
  log.write('shell.host.selected', { origin: entry.origin, kind: entry.kind });
  // The shell follows the new Host before the window travels there: a Host that does not answer
  // still leaves the shell in one piece.
  await followHost(entry);
  if (selected !== entry) return;
  if (!window || window.isDestroyed() || window.webContents.session !== deploymentSession(session, entry))
    openWorkbench(entry);
  else {
    // A same-page navigation might only change the hash. Reload the selected
    // workbench after a restart to pick up its new UI while preserving that hash.
    if (updated && window.webContents.getURL().startsWith(entry.origin + '/')) window.webContents.reloadIgnoringCache();
    else await window.loadURL(entry.origin);
    window.show();
  }
}

/** A command the shell could not carry out: the log keeps the record, the screen says it. */
function reportFailure(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  // The failure has to be visible: the window comes to the front and the screen says what went
  // wrong.
  if (window && !window.isDestroyed()) {
    window.show();
    window.focus();
  }
  const notice = { type: 'error' as const, title: '宿主切换没有成功', message, detail: '' };
  try {
    const shown = window && !window.isDestroyed()
      ? dialog.showMessageBox(window, notice)
      : dialog.showMessageBox(notice);
    void shown.catch(() => {});
  } catch {
    // The screen cannot say it: the log keeps the record.
  }
}
