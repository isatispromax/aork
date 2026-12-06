import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { AorkError } from '@aork/sdk';
import { HOST_LAUNCH_ENVIRONMENT_NAMES } from '@aork/contracts/agent';
import { pickEnvironment, resolveLoginShellEnvironment } from '@aork/sdk/server';
import semver from 'semver';
import type { AdapterSpec, NpmAdapterSpec, NpmApplication, NpmServer } from './catalog.js';
import { isNpm } from './catalog.js';
import { findOnPath, installDirectories, isExecutableFile, isRegularFile } from './environment.js';

/** Just under the Profiles owner's own ten-minute abort, so a stuck install reports why it failed. */
const installTimeoutMilliseconds = 10 * 60 * 1000 - 5000;
/** npm output kept for a failure message before redaction. */
const outputLimit = 8 * 1024;
const tailLength = 300;

/** The one failure a fetch reports; the message is fixed text plus at most a redacted tail. */
function failed(message: string): AorkError { return new AorkError('ADAPTER_INSTALL_FAILED', message, 503); }

/** Removes a release directory npm did not leave in a verified state; best effort. */
async function discard(directory: string): Promise<void> {
  try { await rm(directory, { recursive: true, force: true }); } catch { /* nothing more to do */ }
}

export interface ManagedInstall {
  location(spec: AdapterSpec): string;
  /** Where `npm install --global --prefix` places the Adapter's pinned release. */
  directory(spec: NpmAdapterSpec): string;
  /** The pinned package's JS entry, once the installed manifest carries exactly the pinned name
   * and version; undefined for anything else, including a half-finished install. */
  entry(spec: NpmAdapterSpec): Promise<string | undefined>;
  /** Brings the pinned release into the managed directory and resolves only once `entry`
   * verifies. One install runs per Agent type: a second caller joins it under the first
   * caller's signal. A release already present is never fetched again. */
  install(spec: AdapterSpec, options?: { signal?: AbortSignal }): Promise<void>;
  current(spec: AdapterSpec): Promise<ManagedRelease | undefined>;
  installVersion(spec: AdapterSpec, version: string, verify: (path: string) => Promise<boolean>, signal?: AbortSignal): Promise<void>;
  uninstall(spec: AdapterSpec, release: ManagedRelease): Promise<void>;
  changeGlobal(spec: AdapterSpec, prefix: string, version: string | null, signal?: AbortSignal): Promise<void>;
}

export interface ManagedRelease { readonly directory: string; readonly path: string; readonly version: string }

export function appPackage(spec: AdapterSpec): NpmApplication | undefined {
  return spec.server.kind === 'npm' ? spec.server : spec.server.npm;
}

export function globalPackageRoot(prefix: string, name: string): string {
  return join(prefix, 'lib', 'node_modules', name);
}

export interface ManagedInstallOptions {
  /** Test seam: a stand-in for the npm CLI, run with the Host's Node. */
  readonly npmClient?: string;
}

/** The npm CLI shipped beside the Host's Node: `<node>/../lib/node_modules/npm/bin/npm-cli.js`. */
const shippedNpmCli = join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');

async function installedEntry(server: NpmServer, directory: string): Promise<string | undefined> {
  const root = globalPackageRoot(directory, server.package);
  let manifest: unknown;
  try {
    const canonical = await realpath(directory);
    if (await realpath(root) !== globalPackageRoot(canonical, server.package)) return;
    manifest = await readPackageManifest(root);
    if (await realpath(join(root, server.entry)) !== join(globalPackageRoot(canonical, server.package), server.entry)) return;
  } catch { return undefined; }
  if (!manifest || typeof manifest !== 'object' || (manifest as { name?: unknown }).name !== server.package || (manifest as { version?: unknown }).version !== server.version) return undefined;
  const entry = join(root, server.entry);
  return await isRegularFile(entry) ? entry : undefined;
}

async function readPackageManifest(root: string) {
  const path = join(root, 'package.json');
  if (!(await lstat(path)).isFile()) return undefined;
  return JSON.parse(await readFile(path, 'utf8')) as { name?: unknown; version?: unknown; bin?: unknown } | null;
}

/** The last lines of npm output reduced to what a maintainer may read: no home paths, terminal
 * colors, URL credentials or token-like strings. */
export function redactedTail(output: string, home: string | undefined): string {
  let text = output.slice(-4096);
  if (home && home.length > 1) text = text.replaceAll(home, '~');
  const plain = text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1<redacted>@')
    .replace(/[A-Za-z0-9_-]{40,}/g, '<redacted>')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const tail = plain.slice(-tailLength);
  return tail.length < plain.length ? `…${tail}` : tail;
}

type Outcome =
  | { readonly kind: 'exited'; readonly exitCode: number | null; readonly output: string }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'unspawnable' };

/** Runs npm alone in its own process group, so a timeout or an abort ends everything it started. */
function runNpm(executable: string, arguments_: readonly string[], environment: Record<string, string>, signal: AbortSignal | undefined): Promise<Outcome> {
  return new Promise(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let output = '';
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (outcome: Outcome) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      resolve(outcome);
    };
    const terminate = () => {
      if (!child?.pid) return;
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch { /* already gone */ }
    };
    const abort = () => { terminate(); finish({ kind: 'aborted' }); };
    try { child = spawn(executable, [...arguments_], { env: environment, stdio: ['ignore', 'pipe', 'pipe'], detached: true, shell: false }); }
    catch { finish({ kind: 'unspawnable' }); return; }
    const collect = (chunk: Buffer) => { if (output.length < outputLimit) output += chunk.toString('utf8').slice(0, outputLimit - output.length); };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});
    child.once('error', () => finish({ kind: 'unspawnable' }));
    child.once('close', exitCode => finish({ kind: 'exited', exitCode, output }));
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => { terminate(); finish({ kind: 'timeout' }); }, installTimeoutMilliseconds);
  });
}

/** Where an Adapter's pinned release lives inside one Plugin's state: `adapters/<type>/<version>`. */
function releaseDirectory(pluginState: string, spec: NpmAdapterSpec): string {
  return join(pluginState, 'adapters', spec.id, spec.server.version);
}

/** Read the own-package manifest and its declared launcher, excluding linked package roots. */
export async function inspectNpmPackage(prefix: string, recipe: NpmApplication): Promise<{ path: string; version: string } | undefined> {
  const root = globalPackageRoot(prefix, recipe.package);
  try {
    const canonicalPrefix = await realpath(prefix);
    const canonicalRoot = globalPackageRoot(canonicalPrefix, recipe.package);
    if (await realpath(root) !== canonicalRoot) return;
    const manifest = await readPackageManifest(root);
    if (manifest?.name !== recipe.package || typeof manifest.version !== 'string') return;
    const version = semver.valid(manifest.version);
    if (!version) return;
    const bin = typeof manifest.bin === 'string' && recipe.package.split('/').at(-1) === recipe.bin
      ? manifest.bin
      : (manifest.bin && typeof manifest.bin === 'object' ? (manifest.bin as Record<string, unknown>)[recipe.bin] : undefined);
    if (typeof bin !== 'string' || isAbsolute(bin)) return;
    const declared = join(root, bin);
    if (!inside(root, declared)) return;
    const path = await realpath(declared);
    if (!inside(canonicalRoot, path) || !(await isExecutableFile(path))) return;
    return { path, version };
  } catch { return; }
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return !!path && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

/** Installs of npm programs into `<pluginState>/adapters`. A selected release is only published after it can run. */
export function managedInstall(pluginState: string, options: ManagedInstallOptions = {}): ManagedInstall {
  const inFlight = new Map<string, Promise<void>>();
  const globalChanges = new Set<string>();
  const appDirectory = (spec: AdapterSpec) => join(pluginState, 'adapters', spec.id);
  const selectionFile = (spec: AdapterSpec) => join(appDirectory(spec), 'current.json');
  async function ownsDirectory(directory: string): Promise<boolean> {
    try { return await realpath(directory) === join(await realpath(pluginState), relative(pluginState, directory)); }
    catch { return false; }
  }
  async function ensureAppDirectory(spec: AdapterSpec): Promise<void> {
    await mkdir(pluginState, { recursive: true, mode: 0o700 });
    for (const directory of [join(pluginState, 'adapters'), appDirectory(spec)]) {
      try { await mkdir(directory, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      if (!await ownsDirectory(directory)) throw failed(`${spec.label} 的应用目录已被重定向，请检查服务器数据目录`);
    }
  }
  async function selection(spec: AdapterSpec): Promise<string | null | undefined> {
    let value: unknown;
    try { value = JSON.parse(await readFile(selectionFile(spec), 'utf8')) as unknown; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return null;
    }
    if (typeof value !== 'string') return null;
    if (isNpm(spec) && value === spec.server.version) return value;
    return /^release-[a-zA-Z0-9]{6}$/.test(value) ? value : null;
  }
  async function select(spec: AdapterSpec, release: string | null): Promise<void> {
    const temporary = join(appDirectory(spec), `.current-${randomUUID()}.json`);
    try {
      await writeFile(temporary, JSON.stringify(release), { mode: 0o600, flag: 'wx' });
      await rename(temporary, selectionFile(spec));
    } finally { await discard(temporary); }
  }
  async function current(spec: AdapterSpec): Promise<ManagedRelease | undefined> {
    const recipe = appPackage(spec);
    if (!recipe || !await ownsDirectory(appDirectory(spec))) return;
    const selected = await selection(spec);
    if (selected === null) return;
    if (isNpm(spec) && (selected === undefined || selected === spec.server.version)) {
      const directory = releaseDirectory(pluginState, spec);
      if (!await ownsDirectory(directory)) return;
      const path = await installedEntry(spec.server, directory);
      if (path) return { directory, path, version: spec.server.version };
      return;
    }
    if (selected === undefined) return;
    const directory = join(appDirectory(spec), selected);
    if (!await ownsDirectory(directory)) return;
    const installed = await inspectNpmPackage(directory, recipe);
    if (!installed) return;
    return { directory, ...installed };
  }
  async function packageCommand(spec: AdapterSpec, recipe: NpmApplication, directory: string, version: string | null, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const login = await resolveLoginShellEnvironment();
    // Only the names a managed Agent could get: npm configuration exported in the account's shell
    // (a prefix or registry override in a variable) never redirects this install; ~/.npmrc still
    // applies. The Host's Node leads PATH, so npm and shebang launchers run on it.
    const environment = pickEnvironment(login, HOST_LAUNCH_ENVIRONMENT_NAMES);
    const nodeDirectory = dirname(process.execPath);
    environment.PATH = [nodeDirectory, ...(environment.PATH ?? '').split(delimiter).filter(entry => entry && entry !== nodeDirectory)].join(delimiter);
    let executable: string;
    let prefix: string[];
    if (options.npmClient) { executable = process.execPath; prefix = [options.npmClient]; }
    else if (await isRegularFile(shippedNpmCli)) { executable = process.execPath; prefix = [shippedNpmCli]; }
    else {
      const npm = await findOnPath('npm', environment.PATH, await installDirectories(login.HOME), isExecutableFile);
      if (!npm) throw new AorkError('ADAPTER_INSTALL_FAILED', `${spec.label} 的适配器安装需要 npm，但服务器上找不到 npm；请安装 Node.js 后重试`, 503);
      executable = npm; prefix = [];
    }
    const arguments_ = [...prefix, version === null ? 'uninstall' : 'install', '--global', '--prefix', directory,
      version !== null && recipe.lifecycleScripts ? '--ignore-scripts=false' : '--ignore-scripts',
      '--no-audit', '--no-fund', '--loglevel=error', version === null ? recipe.package : `${recipe.package}@${version}`];
    const outcome = await runNpm(executable, arguments_, environment, signal);
    if (outcome.kind === 'aborted') throw new AorkError('ADAPTER_INSTALL_ABORTED', `${spec.label} 的适配器安装已取消`, 409);
    if (outcome.kind === 'unspawnable') throw failed(`${spec.label} 的适配器无法启动 npm；请确认服务器上的 npm 可用后重试`);
    if (outcome.kind === 'timeout') throw failed(`${spec.label} 的适配器安装超时；请检查服务器网络后重试`);
    if (outcome.exitCode !== 0) {
      const tail = redactedTail(outcome.output, login.HOME);
      throw failed(`${spec.label} 的适配器安装失败（npm 退出码 ${outcome.exitCode ?? '未知'}）${tail ? `：${tail}` : '；请检查服务器网络与 npm 后重试'}`);
    }
  }
  async function fetch(spec: NpmAdapterSpec, signal: AbortSignal | undefined): Promise<void> {
    if (await current(spec)) return;
    const server = spec.server;
    const directory = releaseDirectory(pluginState, spec);
    await ensureAppDirectory(spec);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!await ownsDirectory(directory)) throw failed(`${spec.label} 的适配器目录已被重定向`);
    if (!(await installedEntry(server, directory))) {
      try {
        await packageCommand(spec, server, directory, server.version, signal);
        if (!(await installedEntry(server, directory))) throw failed(`${spec.label} 的适配器安装完成，但未能确认 ${server.package}@${server.version}`);
      } catch (error) { await discard(directory); throw error; }
    }
    if (await selection(spec) !== undefined) await select(spec, server.version);
  }
  function change(spec: AdapterSpec, operation: () => Promise<void>, join: boolean): Promise<void> {
    const running = inFlight.get(spec.id);
    if (running) return join ? running : Promise.reject(new AorkError('AGENT_APP_BUSY', `${spec.label} 正在执行另一项操作`, 409));
    const task = operation().finally(() => { if (inFlight.get(spec.id) === task) inFlight.delete(spec.id); });
    inFlight.set(spec.id, task);
    return task;
  }
  return {
    location: appDirectory,
    directory: spec => releaseDirectory(pluginState, spec),
    entry: async spec => (await current(spec))?.path,
    current,
    install(spec, installOptions) {
      if (!isNpm(spec)) return Promise.reject(new AorkError('ADAPTER_INSTALL_UNSUPPORTED', `${spec.label} 不支持自动安装；请按其说明在服务器上安装`, 409));
      return change(spec, () => fetch(spec, installOptions?.signal), true);
    },
    installVersion(spec, version, verify, signal) {
      return change(spec, async () => {
        const recipe = appPackage(spec);
        if (!recipe || semver.valid(version) !== version) throw failed('无法确认将要安装的应用版本');
        await ensureAppDirectory(spec);
        const directory = await mkdtemp(join(appDirectory(spec), 'release-'));
        let published = false;
        try {
          await packageCommand(spec, recipe, directory, version, signal);
          const release = await inspectNpmPackage(directory, recipe);
          if (release?.version !== version || !(await verify(release.path))) throw failed(`${spec.label} 安装完成，但无法确认 ${recipe.package}@${version} 能够运行`);
          signal?.throwIfAborted();
          await select(spec, relative(appDirectory(spec), directory));
          // Old generations can still be in use by an already-running ACP process.
          published = true;
        } finally { if (!published) await discard(directory); }
      }, false);
    },
    uninstall(spec, release) {
      return change(spec, async () => {
        const before = await current(spec);
        if (before?.directory !== release.directory || before.version !== release.version) throw new AorkError('AGENT_APP_CHANGED', '安装位置或版本已改变，请刷新后重试', 409);
        const directory = appDirectory(spec);
        const trash = join(directory, `.removed-${randomUUID()}`);
        await rename(release.directory, trash);
        try { await select(spec, null); }
        catch (error) { await rename(trash, release.directory); throw error; }
        const remnants = (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isDirectory() &&
          (/^release-[a-zA-Z0-9]{6}$/.test(entry.name) || (isNpm(spec) && entry.name === spec.server.version)));
        await Promise.all([discard(trash), ...remnants.map(entry => discard(join(directory, entry.name)))]);
      }, false);
    },
    changeGlobal(spec, prefix, version, signal) {
      return change(spec, async () => {
        const recipe = appPackage(spec);
        if (!recipe) throw failed('该应用不支持 npm 管理');
        const canonicalPrefix = await realpath(prefix);
        if (globalChanges.has(canonicalPrefix)) throw new AorkError('AGENT_APP_BUSY', '该 npm 安装目录正在执行另一项操作', 409);
        globalChanges.add(canonicalPrefix);
        try { await packageCommand(spec, recipe, canonicalPrefix, version, signal); }
        finally { globalChanges.delete(canonicalPrefix); }
      }, false);
    },
  };
}
