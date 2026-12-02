import { spawn } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { AorkError } from '@aork/sdk';
import { HOST_LAUNCH_ENVIRONMENT_NAMES } from '@aork/contracts/agent';
import { pickEnvironment, resolveLoginShellEnvironment } from '@aork/sdk/server';
import type { AdapterSpec, NpmAdapterSpec, NpmServer } from './catalog.js';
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
  /** Where `npm install --global --prefix` places the Adapter's pinned release. */
  directory(spec: NpmAdapterSpec): string;
  /** The pinned package's JS entry, once the installed manifest carries exactly the pinned name
   * and version; undefined for anything else, including a half-finished install. */
  entry(spec: NpmAdapterSpec): Promise<string | undefined>;
  /** Brings the pinned release into the managed directory and resolves only once `entry`
   * verifies. One install runs per Agent type: a second caller joins it under the first
   * caller's signal. A release already present is never fetched again. */
  install(spec: AdapterSpec, options?: { signal?: AbortSignal }): Promise<void>;
}

export interface ManagedInstallOptions {
  /** Test seam: a stand-in for the npm CLI, run with the Host's Node. */
  readonly npmClient?: string;
}

/** The npm CLI shipped beside the Host's Node: `<node>/../lib/node_modules/npm/bin/npm-cli.js`. */
const shippedNpmCli = join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');

async function installedEntry(server: NpmServer, directory: string): Promise<string | undefined> {
  const root = join(directory, 'lib', 'node_modules', server.package);
  let manifest: unknown;
  try { manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as unknown; } catch { return undefined; }
  if (!manifest || typeof manifest !== 'object' || (manifest as { name?: unknown }).name !== server.package || (manifest as { version?: unknown }).version !== server.version) return undefined;
  const entry = join(root, server.entry);
  return await isRegularFile(entry) ? entry : undefined;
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
    const terminate = () => { if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } } };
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

/** Installs of the npm adapters into `<pluginState>/adapters`, each under its exact pinned version. */
export function managedInstall(pluginState: string, options: ManagedInstallOptions = {}): ManagedInstall {
  const inFlight = new Map<string, Promise<void>>();
  async function fetch(spec: NpmAdapterSpec, signal: AbortSignal | undefined): Promise<void> {
    const server = spec.server;
    const directory = releaseDirectory(pluginState, spec);
    if (await installedEntry(server, directory)) return;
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
    try { await mkdir(directory, { recursive: true, mode: 0o700 }); }
    catch { throw new AorkError('ADAPTER_INSTALL_FAILED', `${spec.label} 的适配器目录无法创建；请检查服务器数据目录的权限`, 503); }
    // The exact pinned release, without lifecycle scripts: the adapter is a plain program the moment it lands.
    const arguments_ = [...prefix, 'install', '--global', '--prefix', directory, '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', `${server.package}@${server.version}`];
    const outcome = await runNpm(executable, arguments_, environment, signal);
    // Whatever npm left behind is not the verified release: remove it, so nothing half-written
    // passes for an installed Adapter later and the next attempt starts clean.
    if (outcome.kind !== 'exited' || outcome.exitCode !== 0) await discard(directory);
    if (outcome.kind === 'aborted') throw new AorkError('ADAPTER_INSTALL_ABORTED', `${spec.label} 的适配器安装已取消`, 409);
    if (outcome.kind === 'unspawnable') throw failed(`${spec.label} 的适配器无法启动 npm；请确认服务器上的 npm 可用后重试`);
    if (outcome.kind === 'timeout') throw failed(`${spec.label} 的适配器安装超时；请检查服务器网络后重试`);
    if (outcome.exitCode !== 0) {
      const tail = redactedTail(outcome.output, login.HOME);
      throw failed(`${spec.label} 的适配器安装失败（npm 退出码 ${outcome.exitCode ?? '未知'}）${tail ? `：${tail}` : '；请检查服务器网络与 npm 后重试'}`);
    }
    if (!(await installedEntry(server, directory))) { await discard(directory); throw failed(`${spec.label} 的适配器安装完成，但未能确认 ${server.package}@${server.version}`); }
  }
  return {
    directory: spec => releaseDirectory(pluginState, spec),
    entry: spec => installedEntry(spec.server, releaseDirectory(pluginState, spec)),
    install(spec, installOptions) {
      const running = inFlight.get(spec.id);
      if (running) return running;
      // Fetching is the work of one process tree; a caller joining it shares the first caller's signal.
      const task = (isNpm(spec) ? fetch(spec, installOptions?.signal) : Promise.reject(new AorkError('ADAPTER_INSTALL_UNSUPPORTED', `${spec.label} 不支持自动安装；请按其说明在服务器上安装`, 409)))
        .finally(() => { if (inFlight.get(spec.id) === task) inFlight.delete(spec.id); });
      inFlight.set(spec.id, task);
      return task;
    },
  };
}
