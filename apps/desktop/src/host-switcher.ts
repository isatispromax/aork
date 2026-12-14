/** The Host switcher the shell draws itself.
 *
 * The switcher is the shell's own window and the shell's own page: nothing of the workbench is in
 * it, and the workbench knows nothing about it. The user's choice becomes a navigation inside the
 * page, which the shell catches in the main process — no preload bridge and no IPC contract.
 *
 * The page runs in its own session partition, and that partition is not written to disk: a launch
 * link passes through memory once and never reaches the disk. */

import { BrowserWindow, dialog } from 'electron';
import { deploySsh, systemSshTarget, type SshConfig, type SystemSshTarget, type WorkbenchVersions } from './ssh-deploy.js';
import { verifyDeployment } from './deployment-tls.js';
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
  deployed: boolean;
  systemSsh?: SystemSshTarget;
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
  version: string;
  assets: string;
  deploymentCertificate: (origin: string) => string | undefined;
  onDeployed: (result: { origin: string; certificate: string; cookie: string }, systemSsh: SystemSshTarget | undefined, updated: boolean) => Promise<void>;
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
  let deploying: AbortController | undefined;
  const page = pathToFileURL(options.pagePath).href;

  // This is the switcher's local document only. Neither commands nor secrets
  // are made available to any Host, including the newly deployed one.
  async function deploy(owner: BrowserWindow, checkUpdate: boolean) {
    if (deploying) return;
    const controller = new AbortController();
    deploying = controller;
    const { signal } = controller;
    let updating = false;
    const status = (message: string, busy: boolean, failed = !busy) => {
      if (owner.isDestroyed() || owner !== window) return;
      void owner.webContents.executeJavaScript(
        `window.deploymentStatus(${JSON.stringify(message)}, ${busy}, ${failed}, ${updating})`,
      ).catch(() => {});
    };
    const progress = (message: string) => status(message, true);
    try {
      const config: SshConfig = await owner.webContents.executeJavaScript('window.takeDeployment()');
      const origin = `https://${config.address}:${config.port}`;
      const certificate = checkUpdate ? options.deploymentCertificate(origin) : undefined;
      if (checkUpdate && !certificate) throw new Error('请选择已有工作台的 SSH 配置，并保留原工作台地址和端口。');
      const confirmAction = checkUpdate ? '连接并检查' : '确认并部署';
      const checkHint = `检查 ${origin} 的工作台版本，更新前会再次请你确认。`;
      const confirmUpdate = async ({ remote, local, state }: WorkbenchVersions) => {
        signal.throwIfAborted();
        const installed = remote === 'legacy' ? '旧版（无版本记录）' : remote;
        const summary = state === 'same' ? '工作台已是当前版本。'
          : state === 'newer' ? '远程版本较新，请先更新桌面端。' : '有可用更新。';
        await owner.webContents.executeJavaScript(
          `window.showVersions(${JSON.stringify(installed)}, ${JSON.stringify(local)})`,
        );
        if (state !== 'available') { status(summary, false, false); return false; }
        progress('等待确认更新…');
        const { response } = await dialog.showMessageBox(owner, {
          title: '更新工作台', type: 'question', message: `更新 ${origin} 的工作台？`,
          detail: `远程版本  ${installed}\n桌面端内置版本  ${local}\n\n更新会短暂重启工作台，保留会话、配置和证书，完成后自动重新连接。有任务或终端正在运行时，工作台会拒绝更新。`,
          buttons: ['稍后再说', '更新工作台'], cancelId: 0, defaultId: 0, noLink: true,
        });
        signal.throwIfAborted();
        if (response !== 1) { status('未更新。可再次检查更新并确认。', false, false); return false; }
        updating = true;
        progress('正在准备工作台更新…');
        return true;
      };
      const result = await deploySsh(config, {
        assets: options.assets, progress, signal,
        ...(certificate && { update: { certificate, confirm: confirmUpdate } }),
        async confirmSystem({ host, hostname, user, sshPort, address, port }) {
          if (signal.aborted) return false;
          const { response } = await dialog.showMessageBox(owner, {
            title: '系统 SSH 免密登录', type: 'question',
            message: `确认使用系统 SSH 连接 ${user}@${hostname}:${sshPort}？`,
            detail: (host === hostname ? '' : `主机别名为 ${host}。\n`) +
              '系统将核验主机密钥。' + (checkUpdate ? checkHint : `确认后将部署或启动工作台，并授权本机访问 https://${address}:${port}。`),
            buttons: ['取消', confirmAction], cancelId: 0, defaultId: 0, noLink: true,
          });
          return response === 1 && !signal.aborted;
        },
        async confirm(fingerprint) {
          if (signal.aborted) return false;
          const { response } = await dialog.showMessageBox(owner, {
            title: '核对 SSH 主机指纹', type: 'question',
            message: `确认连接 ${config.user}@${config.host}:${config.sshPort}？`,
            detail: `请与服务器管理员提供的指纹核对，一致后再继续。\n\n${fingerprint}\n\n` +
              (checkUpdate ? checkHint : `工作台将监听 ${origin}。`),
            buttons: ['取消', confirmAction], cancelId: 0, defaultId: 0, noLink: true,
          });
          return response === 1 && !signal.aborted;
        },
      });
      if (!result) return;
      signal.throwIfAborted();
      progress('正在验证工作台的 HTTPS 连接…');
      await verifyDeployment(result.origin, result.certificate, result.cookie, signal);
      signal.throwIfAborted();
      await options.onDeployed(result, config.system ? systemSshTarget(config) : undefined, updating);
      if (window === owner) close();
    } catch (error) {
      status(signal.aborted ? (updating ? '已停止等待，请重新检查远程工作台版本。' : '已取消连接。服务器上已经启动的工作台会继续运行。')
        : error instanceof Error ? error.message : '部署未完成，请检查连接后重试。', false);
    } finally {
      if (deploying === controller) deploying = undefined;
    }
  }

  async function chooseIdentity(owner: BrowserWindow) {
    const { filePaths } = await dialog.showOpenDialog(owner, {
      title: '选择 SSH 私钥', properties: ['openFile', 'showHiddenFiles'],
    });
    if (!filePaths[0] || owner.isDestroyed() || owner !== window) return;
    await owner.webContents.executeJavaScript(
      `document.getElementById('identity').value = ${JSON.stringify(filePaths[0])}`,
    );
  }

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
        deployed: host.deployed,
        systemSsh: host.systemSsh,
      }))),
      version: options.version,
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
        if (deploying) { window.show(); window.focus(); return; }
        void refresh()
          .then(() => { window?.show(); window?.focus(); })
          .catch((error: unknown) => options.log.write('shell.switcher.failed', {
            action: 'open',
            message: error instanceof Error ? error.message : String(error),
          }));
        return;
      }
      window = new BrowserWindow({
        width: 550,
        height: 700,
        minWidth: 390,
        minHeight: 420,
        title: 'Aork 工作台配置',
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
      window.on('closed', () => {
        deploying?.abort();
        deploying = undefined;
        window = undefined;
      });
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', (event, url) => {
        const command = parseSwitcherCommand(url, options.pagePath);
        // The switcher's page goes nowhere else: even an unrelated navigation is stopped.
        event.preventDefault();
        if (!window || !window.webContents.getURL().startsWith(page + '?hosts=')) return;
        if (url === page + '?action=cancel-deploy') { deploying?.abort(); return; }
        if (deploying) return;
        if (url === page + '?action=deploy' || url === page + '?action=check-update') {
          void deploy(window, url === page + '?action=check-update');
          return;
        }
        if (url === page + '?action=identity') { void chooseIdentity(window).catch(options.onFailure); return; }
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
