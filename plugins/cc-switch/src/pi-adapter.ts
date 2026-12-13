import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { AorkError } from '@aork/sdk';

// This release supports PI_ACP_PI_COMMAND, so it can use CC Switch's private Pi.
export const PI_ACP_VERSION = '0.0.36';
const release = (home: string) => join(home, `.aork-pi-acp-${PI_ACP_VERSION}`);
const failed = (message: string) => new AorkError('ADAPTER_INSTALL_FAILED', message, 503);

/** Both paths must be regular files under the canonical prefix, including after publication. */
async function entry(prefix: string): Promise<string | undefined> {
  const root = join(prefix, 'node_modules', 'pi-acp');
  const manifest = join(root, 'package.json');
  const script = join(root, 'dist', 'index.js');
  try {
    if (await realpath(manifest) !== manifest || await realpath(script) !== script) return;
    const file = await lstat(script);
    if (!file.isFile() || !file.size || !(await lstat(manifest)).isFile()) return;
    const pkg = JSON.parse(await readFile(manifest, 'utf8'));
    if (pkg?.name === 'pi-acp' && pkg.version === PI_ACP_VERSION && pkg.bin?.['pi-acp'] === 'dist/index.js') return script;
  } catch { return undefined; }
}

export async function managedPiAdapter(nativeHome: string): Promise<string | undefined> {
  try {
    if (!isAbsolute(nativeHome) || !(await lstat(nativeHome)).isDirectory()) return;
    return entry(release(await realpath(nativeHome)));
  } catch { return undefined; }
}

/** Never run an npm found via a workspace PATH, .npmrc or npm_execpath. */
async function npmCli(): Promise<string> {
  for (const root of [
    join(dirname(process.execPath), '..', 'lib/node_modules'),
    '/opt/homebrew/lib/node_modules', '/usr/local/lib/node_modules', '/usr/lib/node_modules', '/usr/share/nodejs',
  ]) {
    const cli = join(root, 'npm/bin/npm-cli.js');
    try { if ((await lstat(cli)).isFile()) return cli; } catch { /* try the next system location */ }
  }
  throw failed('找不到 npm，请先安装包含 npm 的 Node.js。');
}

async function fetchAdapter(stage: string, prefix: string, signal: AbortSignal): Promise<void> {
  const cli = await npmCli();
  signal.throwIfAborted();
  const child = spawn(process.execPath, [
    cli, 'install', '--prefix', prefix, '--ignore-scripts', '--no-package-lock', '--no-save',
    '--no-audit', '--no-fund', '--logs-max=0', `pi-acp@${PI_ACP_VERSION}`,
  ], {
    cwd: stage, shell: false, stdio: 'ignore', detached: true,
    env: {
      ...Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS']
        .map(name => [name, process.env[name]])),
      HOME: stage, TMPDIR: stage, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      npm_config_userconfig: join(stage, 'user.npmrc'), npm_config_globalconfig: join(stage, 'global.npmrc'),
    },
  });
  const stop = () => {
    if (!child.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* process already exited */ }
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    const [exitCode] = await once(child, 'close');
    if (exitCode !== 0) throw failed('npm 安装 Pi ACP 适配器失败，请检查网络和 npm。');
  } finally { signal.removeEventListener('abort', stop); }
}

/** Called under the provider's install lock. Only publish a complete pinned release. */
export async function installPiAdapter(nativeHome: string, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(10 * 60_000 - 5_000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let stage: string | undefined;
  try {
    stop.throwIfAborted();
    if (!isAbsolute(nativeHome) || !['darwin', 'linux'].includes(process.platform)) throw failed('Pi ACP 适配器安装环境不可用。');
    if (await managedPiAdapter(nativeHome)) return;
    await mkdir(nativeHome, { recursive: true, mode: 0o700 });
    if (!(await lstat(nativeHome)).isDirectory()) throw failed('Pi ACP 适配器目录不可用。');
    const home = await realpath(nativeHome);
    stage = await mkdtemp(join(home, '.pi-acp-install-'));
    const prefix = join(stage, 'prefix');
    await mkdir(prefix, { mode: 0o700 });
    await fetchAdapter(stage, prefix, stop);
    if (!await entry(prefix)) throw failed('Pi ACP 适配器版本或入口校验失败。');
    stop.throwIfAborted();
    // Keep an incomplete previous install until its replacement has passed validation.
    try { await rename(release(home), join(stage, 'invalid')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await rename(prefix, release(home));
  } catch (error) {
    if (signal?.aborted) throw new AorkError('ADAPTER_INSTALL_ABORTED', 'Pi ACP 适配器安装已取消。', 409);
    if (timeout.aborted) throw failed('Pi ACP 适配器安装超时。');
    if (error instanceof AorkError) throw error;
    throw failed('无法安装 Pi ACP 适配器，请检查 npm 和目录权限。');
  } finally {
    if (stage) await rm(stage, { recursive: true, force: true }).catch(() => undefined);
  }
}
