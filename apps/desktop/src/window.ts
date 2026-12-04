import { BrowserWindow } from 'electron';

export interface WorkbenchWindowOptions {
  /** The Host's own address; the window shows the workbench that Host serves. */
  url: string;
  width?: number;
  height?: number;
}

/** The window points at the Host's web UI. The shell offers no business interface of its own:
 * no preload bridge, no IPC contract — the Host's origin rules stay exactly as they are. */
export function createWorkbenchWindow(options: WorkbenchWindowOptions): BrowserWindow {
  const window = new BrowserWindow({
    width: options.width ?? 1280,
    height: options.height ?? 860,
    title: 'Aork',
    show: false,
    backgroundColor: '#111114',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  window.once('ready-to-show', () => window.show());
  void window.loadURL(options.url);
  return window;
}
