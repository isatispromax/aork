import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { mkdir, open, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { AorkError } from '@aork/sdk';
import { CC_SWITCH_COMMIT, CC_SWITCH_RENDERER_MAX_BYTES, ccSwitchDependencyDirectory, ccSwitchNativeDataDirectory } from './paths.js';
import { startRelay } from './relay.js';
import type { Relay } from './relay.js';

const STARTUP_TIMEOUT = 30_000;
const STARTUP_COMMAND_TIMEOUT = 8_000;
const CONNECTION_PROBE_TIMEOUT = 4_000;
const PROGRAM_OPERATION_TIMEOUT = 10 * 60_000;
const startupFailure = (message: string) => new AorkError('CC_SWITCH_START_FAILED', message, 503);
export const CC_SWITCH_APPS = ['claude', 'codex', 'gemini'] as const;
export const ALL_APPS = [...CC_SWITCH_APPS, 'claude-desktop', 'grokbuild', 'opencode', 'openclaw', 'hermes', 'pi', 'omp', 'mcode', 'kimi', 'dsh', 'agy', 'copilot', 'workbuddy', 'codebuddy', 'zcode', 'qoder'] as const;

interface Dependency { binary: string; renderer: string; xvfbRun?: string }
interface ActiveProcess { child: ChildProcess; relay: Relay; exited: Promise<void>; programOperations: number }

export function ccSwitchVisibleApps(): Record<string, boolean> {
  return Object.fromEntries(ALL_APPS.map(app => [app, (CC_SWITCH_APPS as readonly string[]).includes(app)]));
}

function hostCommand(name: string): string | undefined {
  for (const directory of (process.env.PATH ?? '/usr/bin:/bin').split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const file = join(directory, name);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch { /* Continue to the next PATH entry. */ }
  }
}

function dependency(): Dependency | { message: string } {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    return { message: 'CC Switch 原生依赖仅支持 macOS 和 Linux 执行主机。' };
  }
  const directory = ccSwitchDependencyDirectory();
  const binary = join(directory, 'cc-switch');
  const renderer = join(directory, 'renderer.html');
  const prepare = '请在执行主机的 Aork 源码目录运行 pnpm cc-switch:prepare /path/to/cc-switch。';
  try {
    const recorded = JSON.parse(readFileSync(join(directory, 'dependency.json'), 'utf8'));
    if (recorded.commit !== CC_SWITCH_COMMIT || recorded.platform !== process.platform || recorded.arch !== process.arch) {
      return { message: `CC Switch 原生依赖与当前版本或平台（${process.platform} ${process.arch}）不匹配。${prepare}` };
    }
    const binaryStat = statSync(binary);
    const rendererStat = statSync(renderer);
    if (!binaryStat.isFile() || !(binaryStat.mode & 0o100) || !rendererStat.isFile()
      || !rendererStat.size || rendererStat.size > CC_SWITCH_RENDERER_MAX_BYTES) {
      return { message: `CC Switch 原生程序或界面文件无效。${prepare}` };
    }
    accessSync(binary, constants.X_OK);
  } catch { return { message: `执行主机缺少可用的 CC Switch 原生依赖。${prepare}` }; }

  if (process.platform === 'linux' && !(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
    // The hidden Tauri WebView still needs a display for the relay page.
    const xvfbRun = hostCommand('xvfb-run');
    if (!xvfbRun || !hostCommand('Xvfb') || !hostCommand('xauth')) {
      return { message: '执行主机没有图形会话。请安装 Xvfb 和 xauth，确保 xvfb-run、Xvfb 和 xauth 在宿主的 PATH 中，然后重试。' };
    }
    return { binary, renderer, xvfbRun };
  }
  return { binary, renderer };
}

async function seedSettings(nativeHome: string): Promise<void> {
  const directory = join(nativeHome, '.cc-switch');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await writeFile(join(directory, 'settings.json'), JSON.stringify({
      silentStartup: true, showInTray: false, lightweightMode: false, autoUpdateEnabled: false,
      enableLocalProxy: true, sessionAutoSyncEnabled: false, visibleApps: ccSwitchVisibleApps(),
    }), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

function spawnNative({ binary, xvfbRun }: Dependency, nativeHome: string): ChildProcess {
  const prefix = join(nativeHome, '.npm-global');
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    ['PATH', 'LANG', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'TMPDIR', 'TZ', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY',
      'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR'].includes(name) || name.startsWith('LC_')));
  if (xvfbRun) {
    // Let xvfb-run create and select its own authority file.
    delete inherited.XAUTHORITY;
  } else if (process.platform === 'linux' && inherited.DISPLAY && inherited.XAUTHORITY === undefined) {
    // Xlib normally looks in the login HOME, which we replace below.
    const authority = join(homedir(), '.Xauthority');
    try {
      if (statSync(authority).isFile()) {
        accessSync(authority, constants.R_OK);
        inherited.XAUTHORITY = authority;
      }
    } catch { /* X11 sessions can also work without an authority file. */ }
  }
  const env = {
    ...inherited,
    ...(xvfbRun && { CC_SWITCH_DISABLE_GPU: '1', GDK_BACKEND: 'x11' }),
    HOME: nativeHome,
    XDG_DATA_HOME: join(nativeHome, '.local', 'share'),
    XDG_CONFIG_HOME: join(nativeHome, '.config'),
    XDG_CACHE_HOME: join(nativeHome, '.cache'),
    CLAUDE_CONFIG_DIR: join(nativeHome, '.claude'),
    CODEX_HOME: join(nativeHome, '.codex'),
    GEMINI_CLI_HOME: nativeHome,
    npm_config_prefix: prefix,
    PATH: [join(nativeHome, '.local', 'bin'), join(prefix, 'bin'), process.env.PATH ?? '/usr/bin:/bin'].join(delimiter),
  };
  // Keep the display, launcher and Tauri in the same detached process group.
  return spawn(xvfbRun ?? binary, xvfbRun ? ['-a', binary] : [], { env, cwd: nativeHome, stdio: 'ignore', detached: true });
}

function stopNativeGroup(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (!child.pid) return;
  try { process.kill(-child.pid, signal); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(signal);
  }
}

async function stopStaleProcess(process: ActiveProcess) {
  process.relay.close();
  stopNativeGroup(process.child);
  if (await Promise.race([process.exited.then(() => false), wait(1500, true, { ref: false })])) {
    stopNativeGroup(process.child, 'SIGKILL');
    await process.exited;
  }
}

export function createNativeCcSwitch(nativeHome: string) {
  const configurationFile = join(ccSwitchNativeDataDirectory(nativeHome), 'relay.json');
  let active: ActiveProcess | undefined;
  let starting: Promise<Relay> | undefined;
  let lastError: string | undefined;
  let disposed = false;

  async function launch(): Promise<Relay> {
    const prepared = dependency();
    if ('message' in prepared) throw startupFailure(prepared.message);
    await seedSettings(nativeHome);
    await mkdir(ccSwitchNativeDataDirectory(nativeHome), { recursive: true, mode: 0o700 });
    const relay = await startRelay();
    let subprocess: ActiveProcess | undefined;
    try {
      const handle = await open(configurationFile, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(JSON.stringify({ port: relay.port, token: relay.token })); }
      finally { await handle.close(); }
      if (disposed) throw startupFailure('CC Switch 插件已经停止。');
      const child = spawnNative(prepared, nativeHome);
      const exited = new Promise<void>(resolve => {
        const complete = () => resolve();
        child.once('error', complete);
        child.once('exit', complete);
      });
      subprocess = { child, exited, relay, programOperations: 0 };
      active = subprocess;
      // Register the startup error before cleanup rejects relay.ready.
      const ready = Promise.race([
        relay.ready,
        exited.then(() => { throw startupFailure(prepared.xvfbRun
          ? 'CC Switch 在虚拟显示下启动失败，请检查执行主机的 Xvfb、xauth 和原生运行库。'
          : 'CC Switch 原生进程在建立连接前退出。'); }),
        wait(STARTUP_TIMEOUT, undefined, { ref: false }).then(() => { throw startupFailure('等待 CC Switch 原生中转超时。'); }),
      ]);
      void exited.then(() => {
        stopNativeGroup(child);
        relay.close();
        if (active?.child === child) active = undefined;
      });
      await ready;
      const initError = await relay.invoke('get_init_error', {}, STARTUP_COMMAND_TIMEOUT);
      if (initError) throw startupFailure('CC Switch 原生配置初始化失败，请检查执行主机上的 CC Switch 日志。');
      if (!await relay.invoke('get_proxy_status', {}, STARTUP_COMMAND_TIMEOUT).then(value => (value as { running?: boolean } | null)?.running)) {
        const config = await relay.invoke('get_global_proxy_config', {}, STARTUP_COMMAND_TIMEOUT) as Record<string, unknown>;
        if (config.listenPort === 15721 && !config.proxyEnabled) {
          await relay.invoke('update_global_proxy_config', { config: { ...config, listenAddress: '127.0.0.1', listenPort: 0 } }, STARTUP_COMMAND_TIMEOUT);
        }
      }
      return relay;
    } catch (error) {
      if (subprocess) await stopStaleProcess(subprocess);
      else relay.close();
      throw error;
    } finally {
      await rm(configurationFile, { force: true });
    }
  }

  function ensureRunning({ verify = false } = {}): Promise<Relay> {
    if (disposed) return Promise.reject(startupFailure('CC Switch 插件已经停止。'));
    if (starting) return starting;
    const previous = active;
    if (!verify && previous?.relay.isResponsive()) return Promise.resolve(previous.relay);
    lastError = undefined;
    starting = (async () => {
      if (previous) {
        // Opening the page also checks for a suspended relay between poll deadlines.
        if (await previous.relay.checkReady(CONNECTION_PROBE_TIMEOUT)) return previous.relay;
        if (previous.relay.isResponsive()) throw startupFailure('CC Switch 后台进程正在连接，但尚未返回初始化结果。请稍后重试。');
        if (previous.programOperations || previous.relay.hasPendingWrites()) {
          throw startupFailure('CC Switch 中转响应超时。当前有操作正在执行，请稍后重试。');
        }
        await stopStaleProcess(previous);
      }
      if (disposed) throw startupFailure('CC Switch 插件已经停止。');
      return launch();
    })().catch(error => {
      const failure = error instanceof AorkError ? error : startupFailure('CC Switch 启动失败，请检查执行主机的运行环境和目录权限。');
      lastError = failure.message;
      throw failure;
    }).finally(() => { starting = undefined; });
    return starting;
  }

  return {
    ensureRunning,
    isAvailable: () => !disposed && 'binary' in dependency(),
    status() {
      const prepared = dependency();
      if ('message' in prepared) return { state: 'unconfigured', message: prepared.message };
      if (lastError) return { state: 'error', message: lastError };
      return { state: active?.relay.isResponsive() && !starting ? 'running' : 'ready' };
    },
    rendererPath() {
      const prepared = dependency();
      return 'renderer' in prepared ? prepared.renderer : undefined;
    },
    events: (after: number) => active?.relay.events(after) ?? { cursor: after, events: [] },
    async runProgramOperation(relay: Relay, args: Record<string, unknown>) {
      const owner = active;
      if (!owner || owner.relay !== relay || !relay.isResponsive()) throw new Error('CC Switch 原生中转当前不可用，请重试。');
      owner.programOperations += 1;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        stopNativeGroup(owner.child, 'SIGKILL');
      }, PROGRAM_OPERATION_TIMEOUT).unref();
      try { return await relay.invoke('run_tool_lifecycle_action', args); }
      catch (error) {
        if (timedOut) throw new Error('CC Switch 已停止超时的安装操作，请重新检查应用状态。');
        throw error;
      } finally {
        clearTimeout(timer);
        owner.programOperations -= 1;
      }
    },
    async dispose() {
      disposed = true;
      const process = active;
      if (process) {
        void process.relay.invoke('plugin:process|exit', { code: 0 }).catch(() => undefined);
        await Promise.race([process.exited, wait(2_000, undefined, { ref: false })]);
        if (active === process) await stopStaleProcess(process);
      }
      await starting?.catch(() => undefined);
    },
  };
}
