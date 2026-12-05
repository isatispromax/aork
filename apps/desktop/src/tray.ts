import { Menu, Tray, nativeImage } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';
import { join, resolve } from 'node:path';
import type { ShellLog } from './log.js';
import { trayMenuItems, trayTooltip } from './tray-menu.js';
import type { TrayMenuState } from './tray-menu.js';

/** The tray mark. A packaged application carries it beside its resources; a development checkout
 * keeps it next to the shell's own sources. */
export function resolveTrayIconPath(options: { packaged: boolean; resourcesPath: string; directory: string }): string {
  return options.packaged
    ? join(options.resourcesPath, 'tray.png')
    : resolve(options.directory, '..', 'resources', 'tray.png');
}

/** The shell's tray: the place the application stays when its window is closed. */
export interface ShellTray {
  /** Whether the shell has a tray at all. */
  readonly present: boolean;
  /** Shows the menu again with the Run state the shell knows now. */
  update(state: TrayMenuState): void;
  destroy(): void;
}

export function createShellTray(options: {
  iconPath: string;
  actions: { showWindow: () => void; switchHost: () => void; quit: () => void };
  log: ShellLog;
  state: TrayMenuState;
}): ShellTray {
  let tray: Tray | undefined;
  try {
    const image = nativeImage.createFromPath(options.iconPath);
    if (image.isEmpty()) {
      options.log.write('tray.icon.missing', { iconPath: options.iconPath });
      tray = new Tray(nativeImage.createEmpty());
    } else {
      tray = new Tray(image);
    }
  } catch (error) {
    // A platform without a system tray still creates the object; only a tray that cannot be
    // created at all leaves the shell without one.
    options.log.write('tray.unavailable', { message: error instanceof Error ? error.message : String(error) });
    return { present: false, update() {}, destroy() {} };
  }
  options.log.write('tray.created', { iconPath: options.iconPath });

  let state = options.state;
  const apply = () => {
    if (!tray || tray.isDestroyed()) return;
    const template: MenuItemConstructorOptions[] = trayMenuItems(state).map(item => {
      if (item.separator) return { type: 'separator' };
      const entry: MenuItemConstructorOptions = { label: item.label, enabled: item.enabled };
      if (item.action === 'show') entry.click = () => options.actions.showWindow();
      if (item.action === 'switchHost') entry.click = () => options.actions.switchHost();
      if (item.action === 'quit') entry.click = () => options.actions.quit();
      return entry;
    });
    tray.setContextMenu(Menu.buildFromTemplate(template));
    tray.setToolTip(trayTooltip(state));
  };
  apply();

  return {
    present: true,
    update(next) {
      if (next.running === state.running && next.total === state.total) return;
      state = next;
      apply();
      options.log.write('tray.menu', { running: state.running, total: state.total });
    },
    destroy() {
      if (tray && !tray.isDestroyed()) tray.destroy();
    },
  };
}
