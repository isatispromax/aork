import { app, BrowserWindow } from 'electron';
import type { WindowBounds, WindowState } from './window-state.js';
import { windowStateOf } from './window-state.js';
import { windowChrome } from './window-chrome.js';

/** How long the shell waits before it writes the window's new size and place. */
export const WINDOW_STATE_PERSIST_DEBOUNCE_MS = 250;

export interface WorkbenchWindowOptions {
  /** The Host's own address; the window shows the workbench that Host serves. */
  url: string;
  /** A separate cookie jar and pinned trust policy for an SSH-deployed Host. */
  session?: Electron.Session;
  icon: string;
  /** Where the window sits and how large it is. */
  bounds: WindowBounds;
  /** Whether the window starts maximized. */
  maximized: boolean;
  /** The zoom the workbench is shown at. */
  zoomFactor: number;
  /** The colour the window shows before the workbench has painted. */
  background: string;
  /** Whether the application is leaving: the window then closes instead of hiding. */
  isQuitting: () => boolean;
  /** Whether the application stays alive without its window: it has a tray the user can come
   * back to. Without one, closing the window leaves the application. */
  keepsRunning: () => boolean;
  /** The window went to the tray. */
  onHidden: () => void;
  /** The window came back to the front. */
  onShown: () => void;
  /** The window's size, place or zoom changed. */
  onStateChanged: (state: WindowState) => void;
  onLoadFailure?: (error: unknown) => void;
}

/** The window points at the Host's web UI. The shell offers no business interface of its own:
 * no preload bridge, no IPC contract — the Host's origin rules stay exactly as they are. */
export function createWorkbenchWindow(options: WorkbenchWindowOptions): BrowserWindow {
  const chrome = windowChrome(process.platform);
  const window = new BrowserWindow({
    x: options.bounds.x,
    y: options.bounds.y,
    width: options.bounds.width,
    height: options.bounds.height,
    title: 'Aork',
    icon: options.icon,
    show: false,
    autoHideMenuBar: true,
    frame: chrome.frame,
    ...(chrome.titleBarStyle ? { titleBarStyle: chrome.titleBarStyle } : {}),
    ...(chrome.trafficLightPosition ? { trafficLightPosition: chrome.trafficLightPosition } : {}),
    ...(chrome.titleBarOverlay ? { titleBarOverlay: chrome.titleBarOverlay } : {}),
    backgroundColor: options.background,
    webPreferences: {
      ...(options.session && { session: options.session }),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      zoomFactor: options.zoomFactor,
    },
  });

  // The window controls keep their native size at any page zoom. Comparing CSS viewport width
  // with the native content width lets CSS scale the inset as the page zooms.
  let insetWidth: number | undefined;
  let insetStyle = Promise.resolve<string | undefined>(undefined);
  const applyContentInset = () => {
    const inset = chrome.contentInsetTop;
    if (inset === undefined || window.isDestroyed()) return;
    const width = window.getContentBounds().width;
    if (width <= 0 || width === insetWidth) return;
    insetWidth = width;
    insetStyle = insetStyle.then(async previous => {
      if (window.isDestroyed() || width !== insetWidth) return previous;
      const css = `:root { --aork-window-inset-top: calc(${inset}px * (100vw / ${width}px)); }`;
      const key = await window.webContents.insertCSS(css).catch(() => undefined);
      if (!key) return previous;
      if (previous && !window.isDestroyed()) await window.webContents.removeInsertedCSS(previous).catch(() => {});
      return key;
    });
  };
  // The zoom belongs to the Host's origin, so restore it along with the inset on each load.
  const applyPageChrome = () => {
    if (window.isDestroyed()) return;
    window.webContents.setZoomFactor(options.zoomFactor);
    insetWidth = undefined;
    applyContentInset();
  };
  window.webContents.on('did-finish-load', applyPageChrome);
  window.on('resize', applyContentInset);

  let pending: ReturnType<typeof setTimeout> | undefined;
  const persist = () => {
    if (window.isDestroyed()) return;
    const bounds = window.getNormalBounds();
    options.onStateChanged(windowStateOf(
      { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
      window.isMaximized(),
      window.webContents.getZoomFactor(),
    ));
  };
  const schedule = () => {
    if (pending) clearTimeout(pending);
    pending = setTimeout(() => { pending = undefined; persist(); }, WINDOW_STATE_PERSIST_DEBOUNCE_MS);
  };
  window.on('resize', schedule);
  window.on('move', schedule);
  window.on('maximize', schedule);
  window.on('unmaximize', schedule);
  window.webContents.on('zoom-changed', schedule);
  // The application may leave before the debounce is over: the window's last place is kept.
  app.on('before-quit', persist);
  window.once('closed', () => {
    if (pending) clearTimeout(pending);
    app.off('before-quit', persist);
  });

  // Closing the window leaves the application in the tray: the Host keeps running and the Runs
  // that are going are not interrupted. The application itself leaves through its own exit.
  let resident = false;
  window.on('close', event => {
    if (pending) { clearTimeout(pending); pending = undefined; }
    persist();
    if (options.isQuitting() || !options.keepsRunning()) return;
    event.preventDefault();
    resident = true;
    window.hide();
    options.onHidden();
  });

  window.once('ready-to-show', () => {
    // A window that already went to the tray stays there: it must not come back on its own.
    if (resident) return;
    window.show();
    if (options.maximized) window.maximize();
  });
  window.on('show', () => options.onShown());

  void window.loadURL(options.url).catch((error: unknown) => {
    // Switching partitions can destroy a window before its initial navigation finishes.
    if (window.isDestroyed() || options.isQuitting()) return;
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ERR_ABORTED') return;
    options.onLoadFailure?.(error);
  });
  return window;
}
