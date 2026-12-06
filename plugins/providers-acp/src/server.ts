import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { AorkError, isAorkError } from '@aork/sdk';
import type { JsonValue } from '@aork/sdk';
import { pickEnvironment, resolveLoginShellEnvironment } from '@aork/sdk/server';
import type { ServerPluginContext } from '@aork/sdk/server';
import { AGENT_PROVIDER_REGISTRY, HOST_LAUNCH_ENVIRONMENT_NAMES } from '@aork/contracts/agent';
import type { AgentLaunchDescription, AgentParameters, AgentProvider, AgentProviderRegistry, AuthenticationMethod, ProviderLaunchEnvironmentPlan } from '@aork/contracts/agent';
import { CATALOG, custom, customArgumentsLength, customCommandLength, definitionVersion, isNpm } from './catalog.js';
import type { AdapterId, AdapterSpec, EntriesLogin, FilesLogin, NpmServer, StatusLogin } from './catalog.js';
import { findOnPath, installDirectories, isExecutableFile, isRegularFile, searchDirectories, splitCommandLine } from './environment.js';
import type { FileTest } from './environment.js';
import { managedInstall } from './managed-install.js';
import type { ManagedInstall } from './managed-install.js';
import { loginTimeoutMilliseconds, probe, versionOf } from './probe.js';

type Environment = Readonly<Record<string, string>>;
type LoginObservation = 'observed' | 'absent' | 'unknown';
/** One Adapter program found on the execution host. */
type Resolved = { readonly kind: 'npm'; readonly entry: string; readonly arguments: readonly string[] } | { readonly kind: 'command'; readonly executable: string; readonly arguments: readonly string[] };
/** A program named by the Plugin configuration or by a Profile, with the arguments typed after it. */
interface Override { readonly program: string; readonly arguments: readonly string[] }
/** What the maintainer configured: the Adapters' explicit commands, and whether the common
 * program directories of the server account and the system join the Adapters' search after PATH. */
interface Discovery {
  readonly overrides: Partial<Record<AdapterId, Override>>;
  readonly installDirectories: boolean;
}

const scriptPattern = /\.(?:[cm]?js)$/;
/** How far up from a found script the package that owns it may lie. */
const manifestDepthLimit = 8;
/** Native login state is read exactly as the old Providers read it: under a minimal environment
 * that can reach neither the account's own Agent state nor its tools. */
const nativeProbeEnvironment = Object.freeze({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C.UTF-8' });

function launchOf(resolved: Resolved): AgentLaunchDescription {
  // An npm Adapter always runs on the Host's Node; a command-kind Adapter runs as found.
  return resolved.kind === 'npm'
    ? { executable: process.execPath, arguments: [resolved.entry, ...resolved.arguments], protocol: 'acp-stdio' }
    : { executable: resolved.executable, arguments: [...resolved.arguments], protocol: 'acp-stdio' };
}

function isMissing(error: unknown): boolean { return isAorkError(error) && error.code === 'ADAPTER_MISSING'; }

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new AorkError('PROVIDER_UNAVAILABLE', 'Agent Provider discovery was cancelled', 409);
}

async function manifestName(path: string): Promise<string | undefined> {
  let manifest: unknown;
  try { manifest = JSON.parse(await readFile(path, 'utf8')) as unknown; } catch { return undefined; }
  const name = manifest && typeof manifest === 'object' ? (manifest as { name?: unknown }).name : undefined;
  return typeof name === 'string' ? name : undefined;
}

/** The pinned package's own script behind a found bin: its real path is a JS file whose nearest
 * named ancestor package.json is the pinned package. Anything else — a shell shim of another
 * package manager, a foreign program with the same name — does not qualify. */
async function packageEntry(server: NpmServer, candidate: string): Promise<string | undefined> {
  let real: string;
  try { real = await realpath(candidate); } catch { return undefined; }
  if (!scriptPattern.test(real) || !(await isRegularFile(real))) return undefined;
  let directory = dirname(real);
  for (let depth = 0; depth < manifestDepthLimit; depth += 1) {
    const name = await manifestName(join(directory, 'package.json'));
    if (name !== undefined) return name === server.package ? real : undefined;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  return undefined;
}

/** The Plugin configuration. A `commands` value that does not split into a command line is left
 * out: it cannot override anything and discovery simply continues. */
function readConfiguration(config: Readonly<Record<string, JsonValue>>): Discovery {
  const commands = config.commands;
  const overrides: Partial<Record<AdapterId, Override>> = {};
  if (commands && typeof commands === 'object' && !Array.isArray(commands)) {
    for (const spec of CATALOG) {
      const value = commands[spec.id];
      if (typeof value !== 'string') continue;
      try {
        const [program, ...arguments_] = splitCommandLine(value.trim());
        if (program) overrides[spec.id] = { program, arguments: arguments_ };
      } catch { /* malformed line: ignored */ }
    }
  }
  return { overrides, installDirectories: config.searchInstallDirectories !== false };
}

async function hostEnvironment(): Promise<Record<string, string>> {
  return pickEnvironment(await resolveLoginShellEnvironment(), HOST_LAUNCH_ENVIRONMENT_NAMES);
}

/** The caller's environment, completed from the login shell when it names no PATH or no HOME. */
async function completeEnvironment(environment: Environment): Promise<Environment> {
  if (environment.PATH !== undefined && environment.HOME !== undefined) return environment;
  return { ...pickEnvironment(await resolveLoginShellEnvironment(), ['PATH', 'HOME']), ...environment };
}

async function extraDirectories(discovery: Discovery, environment: Environment): Promise<string[]> {
  return discovery.installDirectories ? installDirectories(environment.HOME) : [];
}

/** A configured program: an absolute path must pass `accept`; a bare name is looked up on PATH
 * and then in the directories `extra` names. The answer is the real path. */
async function locate(program: string, environment: Environment, extra: readonly string[], accept: FileTest = isRegularFile): Promise<string | undefined> {
  if (!program || program.includes('\0') || program === '.' || program === '..') return undefined;
  if (isAbsolute(program)) { try { return await accept(program) ? await realpath(program) : undefined; } catch { return undefined; } }
  return findOnPath(program, environment.PATH, extra, accept);
}

/** Finds one Agent type's ACP adapter on the execution host. Order: the explicit command, then
 * the managed install, then PATH and the account's install directories. An explicit command
 * that resolves to nothing is ignored and the search continues. */
async function resolveAdapter(spec: AdapterSpec, discovery: Discovery, installer: ManagedInstall, environment: Environment): Promise<Resolved> {
  const override = discovery.overrides[spec.id];
  const missing = (): never => { throw new AorkError('ADAPTER_MISSING', spec.missingMessage, 409); };
  if (isNpm(spec)) {
    // 1. The explicit command: the Adapter's own entry when it belongs to the pinned package,
    //    otherwise whatever script the maintainer pointed at.
    if (override) {
      const found = await locate(override.program, environment, await extraDirectories(discovery, environment));
      const entry = found ? ((await packageEntry(spec.server, found)) ?? (scriptPattern.test(found) ? found : undefined)) : undefined;
      if (entry) return { kind: 'npm', entry, arguments: override.arguments };
    }
    // 2. The managed install.
    const managed = await installer.entry(spec);
    if (managed) return { kind: 'npm', entry: managed, arguments: [] };
    // 3. PATH and the install directories, by bin name.
    const directories = searchDirectories(environment.PATH, await extraDirectories(discovery, environment));
    for (const directory of directories) {
      const entry = await packageEntry(spec.server, join(directory, spec.server.bin));
      if (entry) return { kind: 'npm', entry, arguments: [] };
    }
    return missing();
  }
  if (override) {
    const found = await locate(override.program, environment, await extraDirectories(discovery, environment), isExecutableFile);
    if (found) return { kind: 'command', executable: found, arguments: [...override.arguments, ...spec.server.arguments] };
  }
  const found = await findOnPath(spec.server.command, environment.PATH, await extraDirectories(discovery, environment), isExecutableFile);
  if (found) return { kind: 'command', executable: found, arguments: [...spec.server.arguments] };
  return missing();
}

async function observeStatus(resolved: Resolved, status: StatusLogin, environment: Environment): Promise<LoginObservation> {
  // The status command is asked of the program alone: an argument placed before `cli` would
  // start the Codex ACP server instead of its status command, and a CLI's own ACP arguments
  // would start that server rather than report anything.
  const executable = resolved.kind === 'npm' ? launchOf(resolved).executable : resolved.executable;
  const arguments_ = resolved.kind === 'npm' ? [resolved.entry, ...status.arguments] : [...status.arguments];
  const result = await probe(executable, arguments_, environment, loginTimeoutMilliseconds);
  if (result.missing) return 'unknown';
  if (status.format === 'json') {
    try { const value = JSON.parse(result.stdout) as { loggedIn?: unknown }; return value.loggedIn === true ? 'observed' : value.loggedIn === false ? 'absent' : 'unknown'; }
    catch { return 'unknown'; }
  }
  if (result.exitCode === 0) return 'observed';
  if (result.exitCode === 1 && result.stderr.includes('Not logged in')) return 'absent';
  return 'unknown';
}

/** Whether any of the known login files exists; names are checked, contents are never read. */
async function observeFiles(files: FilesLogin, root: string | undefined): Promise<LoginObservation> {
  if (!root || !isAbsolute(root)) return 'unknown';
  for (const name of files.files) {
    try { if ((await stat(join(root, files.directory, name))).isFile()) return 'observed'; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'unknown'; }
  }
  return 'absent';
}

/** Whether the directory holds an entry whose name matches; the directory is listed, nothing is opened. */
async function observeEntries(entries: EntriesLogin, root: string | undefined): Promise<LoginObservation> {
  if (!root || !isAbsolute(root)) return 'unknown';
  let names: string[];
  try { names = await readdir(join(root, entries.directory)); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unknown'; }
  return names.some(name => entries.pattern.test(name)) ? 'observed' : 'absent';
}

function observeNames(state: FilesLogin | EntriesLogin, root: string | undefined): Promise<LoginObservation> {
  return state.kind === 'files' ? observeFiles(state, root) : observeEntries(state, root);
}

function adapterProvider(spec: AdapterSpec, discovery: Discovery, installer: ManagedInstall): AgentProvider {
  const fetchable = isNpm(spec);
  const loginState = spec.loginState;
  const relocation = spec.launchEnvironment['native-oauth'];
  const plans: Partial<Record<AuthenticationMethod, ProviderLaunchEnvironmentPlan>> = {};
  for (const [method, plan] of Object.entries(spec.launchEnvironment) as [AuthenticationMethod, ProviderLaunchEnvironmentPlan][]) plans[method] = structuredClone(plan);

  /** The directory a file observation is read under: the Profile's own directory for an isolated login,
   * else the account's home — or the CLI's data directory inside it. */
  function observationRoot(environment: Environment, stateDirectory?: string): string | undefined {
    if (stateDirectory !== undefined) return stateDirectory;
    return environment.HOME !== undefined && spec.dataDirectory ? join(environment.HOME, spec.dataDirectory.home) : environment.HOME;
  }

  async function observe(environment: Environment, stateDirectory?: string): Promise<LoginObservation> {
    const state = spec.loginState;
    // A CLI whose login this Plugin cannot look at is never called about it.
    if (!state) return 'unknown';
    if (state.kind !== 'status') return observeNames(state, observationRoot(environment, stateDirectory));
    try { return await observeStatus(await resolveAdapter(spec, discovery, installer, environment), state, environment); }
    catch { return 'unknown'; }
  }

  const provider: AgentProvider = {
    id: spec.id, label: spec.label, version: definitionVersion,
    authentication: [...spec.authentication], defaultAuthentication: spec.defaultAuthentication,
    parameters: [], description: spec.description,
    install: { ...spec.install },
    login: spec.login.map(entry => ({ authentication: entry.authentication, command: [...entry.command] })),
    // Only the plans for the methods this type supports; names and nonsecret values only.
    launchEnvironment: plans,
    parseParameters(value) { if (Object.keys(value).length !== 0) throw new Error(`${spec.label} Profiles take no launch parameters`); return {}; },
    async resolveLaunch({ parameters, environment, signal }) {
      if (Object.keys(parameters).length !== 0) throw new Error(`${spec.label} Profiles take no launch parameters`);
      throwIfAborted(signal);
      return launchOf(await resolveAdapter(spec, discovery, installer, await completeEnvironment(environment)));
    },
    async detect(options) {
      const signal = options?.signal;
      const environment = await hostEnvironment();
      let resolved: Resolved;
      try { resolved = await resolveAdapter(spec, discovery, installer, environment); }
      catch (error) {
        if (isMissing(error)) return { status: 'unavailable', reason: 'adapter-missing', ...(fetchable ? { installable: true as const } : {}) };
        throw error;
      }
      // The version command runs under the account's own environment: the adapter may need the
      // account's tools, as it will when a Run launches it.
      const version = await versionOf(spec, launchOf(resolved), environment, signal);
      return version ? { status: 'available', version } : { status: 'unavailable', reason: 'provider-failed' };
    },
    // The account's real home, as a host-login Profile will see it.
    ...(loginState ? {
      async observeHostLogin(): Promise<LoginObservation> {
        try { return await observe({ ...await hostEnvironment(), ...spec.environment }); }
        catch { return 'unknown'; }
      },
    } : {}),
    // Asked only of a type whose state can move to the Profile's own directory.
    ...(loginState && relocation ? {
      async observeNativeLogin({ stateDirectory }: { stateDirectory: string }): Promise<LoginObservation> {
        // A file observation reads the directory itself; a status command is asked under it.
        if (loginState.kind !== 'status') return observeNames(loginState, stateDirectory);
        const names = relocation.stateDirectoryNames ?? [];
        const environment = { ...nativeProbeEnvironment, ...spec.environment, ...Object.fromEntries(names.map(name => [name, stateDirectory])), HOME: stateDirectory };
        try {
          // The Adapter is found where the account has it; only the status command sees the isolated directory.
          return await observeStatus(await resolveAdapter(spec, discovery, installer, await hostEnvironment()), loginState, environment);
        }
        catch { return 'unknown'; }
      },
    } : {}),
    ...(fetchable ? {
      async installProgram({ signal }: { signal?: AbortSignal } = {}) { await installer.install(spec, { ...(signal ? { signal } : {}) }); },
    } : {}),
  };
  return provider;
}

/** The Profile parameters of the custom type: a program the server account has, plus an optional
 * argument line. The argument line must already tokenize when the Profile is saved. */
function customCommand(value: AgentParameters): { readonly program: string; readonly args: string | undefined; readonly arguments: readonly string[] } {
  if (Object.keys(value).some(key => key !== 'command' && key !== 'args')) throw new Error('A custom Profile takes only command and args');
  const command = value.command; const args = value.args;
  if (typeof command !== 'string' || !command.trim() || command.trim().length > customCommandLength || command.includes('\0')) throw new Error('command must be a non-empty string of at most 500 characters');
  if (args !== undefined && (typeof args !== 'string' || args.length > customArgumentsLength || args.includes('\0'))) throw new Error('args must be a string of at most 2000 characters');
  return { program: command.trim(), args, arguments: args === undefined ? [] : splitCommandLine(args) };
}

function customUnavailable(): never { throw new AorkError('CUSTOM_COMMAND_UNAVAILABLE', '自定义 ACP 命令在服务器上不可用：请确认它是可执行文件的绝对路径，或 PATH 上找得到的名称', 409); }

function customProvider(): AgentProvider {
  /** A script runs on the Host's Node; any other file must be executable as it is. The kept
   * boundary of this type: a bare command is looked up on PATH only — the account's install
   * directories stay an Adapter concern — or the command names an absolute path. */
  async function resolve(program: string, arguments_: readonly string[], environment: Environment): Promise<AgentLaunchDescription> {
    const found = await locate(program, environment, []);
    if (!found) customUnavailable();
    if (scriptPattern.test(found)) return { executable: process.execPath, arguments: [found, ...arguments_], protocol: 'acp-stdio' };
    if (!(await isExecutableFile(found))) customUnavailable();
    return { executable: found, arguments: [...arguments_], protocol: 'acp-stdio' };
  }
  return {
    id: custom.id, label: custom.label, version: definitionVersion,
    authentication: ['none'], defaultAuthentication: 'none',
    parameters: custom.parameters.map(parameter => ({ ...parameter })),
    description: custom.description, install: { ...custom.install },
    parseParameters(value) {
      const { program, args } = customCommand(value);
      return { command: program, ...(args !== undefined && args.trim() ? { args } : {}) };
    },
    async resolveLaunch({ parameters, environment, signal }) {
      const { program, arguments: arguments_ } = customCommand(parameters);
      throwIfAborted(signal);
      return resolve(program, arguments_, await completeEnvironment(environment));
    },
    // The command belongs to a Profile, not to this type: whether it resolves is decided for
    // each Run by resolveLaunch, the only place where the command is known.
    async detect() { return { status: 'available', version: '0.0.0' }; },
  };
}

export function activate(context: ServerPluginContext) {
  const registry = context.service<AgentProviderRegistry>(AGENT_PROVIDER_REGISTRY);
  const discovery = readConfiguration(context.config);
  const installer = managedInstall(context.directories.pluginState);
  const disposers: Array<() => void> = [];
  // A Provider the registry refuses stays unregistered; the other Agent types keep working.
  for (const provider of [...CATALOG.map(spec => adapterProvider(spec, discovery, installer)), customProvider()]) {
    try { disposers.push(registry.register(provider)); }
    catch (error) { if (!isAorkError(error)) throw error; }
  }
  context.effect(() => () => { for (const dispose of disposers.reverse()) dispose(); });
}
