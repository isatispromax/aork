/** 外壳自绘的宿主切换器。
 *
 * 切换器是外壳自己的窗口、自己的页面：里面没有工作台的任何东西，工作台那边也什么都不知道。
 * 用户的选择变成页面里的一次导航，外壳在主进程里接住它——没有 preload 桥，也没有 IPC 契约。
 *
 * 页面跑在自己的会话分区里，而那个分区不落盘：启动链接只在内存里经过一次，从不写进磁盘。 */

import { BrowserWindow } from 'electron';
import { pathToFileURL } from 'node:url';
import type { ShellLog } from './log.js';
import { parseSwitcherCommand } from './switcher-command.js';
import type { SwitcherCommand } from './switcher-command.js';

/** 切换器要画出来的一个宿主。 */
export interface SwitcherHost {
  /** 宿主的来源地址。 */
  origin: string;
  /** 外壳给它起的名字。 */
  label: string;
  /** 它是本机宿主还是远程宿主。 */
  kind: 'local' | 'remote';
  /** 窗口当前面对它。 */
  active: boolean;
  /** 外壳手里有它的会话。 */
  signedIn: boolean;
}

/** 外壳的宿主切换器。 */
export interface HostSwitcher {
  /** 把切换器拿到前面来：它画的宿主由外壳给出。 */
  open(): void;
  /** 关掉切换器。 */
  close(): void;
  /** 切换器开着没有。 */
  readonly present: boolean;
}

/** 切换器自己的会话分区。它不落盘：页面里的一切都只留在内存里。 */
const SWITCHER_PARTITION = 'aork-shell';

export function createHostSwitcher(options: {
  /** 外壳自己的那一页。 */
  pagePath: string;
  /** 页面要画的宿主。 */
  hosts: () => SwitcherHost[] | Promise<SwitcherHost[]>;
  /** 用户选了什么：外壳去执行。 */
  onCommand: (command: SwitcherCommand) => Promise<void>;
  /** 命令没有兑现时告诉用户。 */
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
      // 切换与连接之后，窗口已经在那个宿主上了；退出登录与移除之后，页面上的清单要跟上。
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
        show: false,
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
        // 切换器这一页不往别处去：连无关的导航也拦下来。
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
