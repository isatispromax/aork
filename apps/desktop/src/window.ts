import { app, BrowserWindow } from 'electron';
import type { WindowBounds, WindowState } from './window-state.js';
import { windowStateOf } from './window-state.js';
import { windowChrome } from './window-chrome.js';

/** How long the shell waits before it writes the window's new size and place. */
export const WINDOW_STATE_PERSIST_DEBOUNCE_MS = 250;

export interface WorkbenchWindowOptions {
  /** The Host's own address; the window shows the workbench that Host serves. */
  url: string;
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
    show: false,
    frame: chrome.frame,
    ...(chrome.titleBarStyle ? { titleBarStyle: chrome.titleBarStyle } : {}),
    ...(chrome.trafficLightPosition ? { trafficLightPosition: chrome.trafficLightPosition } : {}),
    ...(chrome.titleBarOverlay ? { titleBarOverlay: chrome.titleBarOverlay } : {}),
    backgroundColor: options.background,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      zoomFactor: options.zoomFactor,
    },
  });

  // The zoom belongs to the Host's origin: it is applied once the workbench has loaded, or the
  // workbench would come back at the default zoom.
  const applyZoom = () => {
    if (!window.isDestroyed()) window.webContents.setZoomFactor(options.zoomFactor);
  };
  window.webContents.on('did-finish-load', applyZoom);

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

  void window.loadURL(options.url);
  return window;
}
