/** The Host switcher the shell draws itself.
 *
 * The switcher is the shell's own window and the shell's own page: nothing of the workbench is in
 * it, and the workbench knows nothing about it. The user's choice becomes a navigation inside the
 * page, which the shell catches in the main process — no preload bridge and no IPC contract.
 *
 * The page runs in its own session partition, and that partition is not written to disk: a launch
 * link passes through memory once and never reaches the disk. */

import { BrowserWindow } from 'electron';
import { pathToFileURL } from 'node:url';
import type { ShellLog } from './log.js';
import { parseSwitcherCommand } from './switcher-command.js';
import type { SwitcherCommand } from './switcher-command.js';

/** One Host the switcher draws. */
export interface SwitcherHost {
  /** The Host's origin address. */
  origin: string;
  /** The name the shell gave it. */
  label: string;
  /** Whether it is the Local Host or a Remote Host. */
  kind: 'local' | 'remote';
  /** The window is facing it now. */
  active: boolean;
  /** The shell holds a session for it. */
  signedIn: boolean;
}

/** The shell's Host switcher. */
export interface HostSwitcher {
  /** Brings the switcher to the front: the Hosts it draws are given by the shell. */
  open(): void;
  /** Closes the switcher. */
  close(): void;
  /** Whether the switcher is open. */
  readonly present: boolean;
}

/** The switcher's own session partition. It is not written to disk: everything in the page stays
 * in memory. */
const SWITCHER_PARTITION = 'aork-shell';

export function createHostSwitcher(options: {
  /** The shell's own page. */
  pagePath: string;
  icon: string;
  /** The Hosts the page draws. */
  hosts: () => SwitcherHost[] | Promise<SwitcherHost[]>;
  /** What the user picked: the shell carries it out. */
  onCommand: (command: SwitcherCommand) => Promise<void>;
  /** Tells the user when a command could not be carried out. */
  onFailure: (error: unknown) => void;
  log: ShellLog;
  background: string;
}): HostSwitcher {
  let window: BrowserWindow | undefined;

  const address = async () => {
    const hosts = await options.hosts();
    const url = pathToFileURL(options.pagePath);
    url.search = new URLSearchParams({
      hosts: JSON.stringify(hosts.map(host => ({
        origin: host.origin,
        label: host.label,
        kind: host.kind,
        active: host.active,
        signedIn: host.signedIn,
      }))),
    }).toString();
    return url.toString();
  };

  const refresh = async () => {
    const url = await address();
    if (!window || window.isDestroyed()) return;
    await window.loadURL(url);
  };

  const run = async (command: SwitcherCommand) => {
    try {
      await options.onCommand(command);
      options.log.write('shell.switcher.command', { action: command.action });
      // After a switch or a connection the window is already on that Host; after a sign out or a
      // removal the list on the page has to follow.
      if (command.action === 'switch' || command.action === 'connect') close();
      else await refresh();
    } catch (error) {
      options.log.write('shell.switcher.failed', {
        action: command.action,
        message: error instanceof Error ? error.message : String(error),
      });
      options.onFailure(error);
    }
  };

  const close = () => {
    if (!window || window.isDestroyed()) return;
    window.close();
  };

  return {
    get present() { return Boolean(window && !window.isDestroyed()); },
    open() {
      if (window && !window.isDestroyed()) {
        void refresh()
          .then(() => { window?.show(); window?.focus(); })
          .catch((error: unknown) => options.log.write('shell.switcher.failed', {
            action: 'open',
            message: error instanceof Error ? error.message : String(error),
          }));
        return;
      }
      window = new BrowserWindow({
        width: 520,
        height: 560,
        title: 'Aork 宿主',
        icon: options.icon,
        show: false,
        autoHideMenuBar: true,
        resizable: true,
        backgroundColor: options.background,
        webPreferences: {
          partition: SWITCHER_PARTITION,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webSecurity: true,
        },
      });
      window.on('closed', () => { window = undefined; });
      window.webContents.on('will-navigate', (event, url) => {
        const command = parseSwitcherCommand(url, options.pagePath);
        // The switcher's page goes nowhere else: even an unrelated navigation is stopped.
        event.preventDefault();
        if (!command) {
          options.log.write('shell.switcher.ignored', {});
          return;
        }
        void run(command);
      });
      window.once('ready-to-show', () => { if (window && !window.isDestroyed()) window.show(); });
      void address()
        .then(url => window?.loadURL(url))
        .catch((error: unknown) => options.log.write('shell.switcher.failed', {
          action: 'open',
          message: error instanceof Error ? error.message : String(error),
        }));
    },
    close,
  };
}
