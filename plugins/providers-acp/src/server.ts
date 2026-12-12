import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { AorkError, isAorkError } from '@aork/sdk';
import type { JsonValue } from '@aork/sdk';
import { pickEnvironment, resolveLoginShellEnvironment } from '@aork/sdk/server';
import type { ServerPluginContext } from '@aork/sdk/server';
import { AGENT_PROVIDER_REGISTRY, HOST_LAUNCH_ENVIRONMENT_NAMES } from '@aork/contracts/agent';
import type { AgentLaunchDescription, AgentParameters, AgentProvider, AgentProviderRegistry, AuthenticationMethod, ProviderLaunchEnvironmentPlan } from '@aork/contracts/agent';
import { AGENT_APPS } from '@aork/contracts/agent-apps';
import { CATALOG, custom, customArgumentsLength, customCommandLength, definitionVersion, isNpm } from './catalog.js';
import type { AdapterId, AdapterSpec, EntriesLogin, FilesLogin, NpmServer, StatusLogin } from './catalog.js';
import { findOnPath, installDirectories, isExecutableFile, isRegularFile, searchDirectories, splitCommandLine } from './environment.js';
import type { FileTest } from './environment.js';
import { managedInstall } from './managed-install.js';
import type { ManagedInstall, ManagedRelease } from './managed-install.js';
import { applications } from './applications.js';
import { loginTimeoutMilliseconds, probe, versionOf } from './probe.js';

type Environment = Readonly<Record<string, string>>;
type LoginObservation = 'observed' | 'absent' | 'unknown';
/** One Adapter program found on the execution host. */
type Resolved = { readonly kind: 'npm'; readonly entry: string; readonly arguments: readonly string[] } | { readonly kind: 'command'; readonly executable: string; readonly arguments: readonly string[] };
type Candidate = { readonly path: string; readonly resolved: Resolved } &
  ({ readonly source: 'configured' | 'external' } | { readonly source: 'managed'; readonly release: ManagedRelease });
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

function managedProgram(spec: AdapterSpec, path: string): Resolved {
  if (isNpm(spec)) return { kind: 'npm', entry: path, arguments: [] };
  // The host's own Node is available even when a packaged desktop host starts with no Node on PATH.
  return scriptPattern.test(path)
    ? { kind: 'npm', entry: path, arguments: spec.server.arguments }
    : { kind: 'command', executable: path, arguments: spec.server.arguments };
}

/** Search order also selects the active installation listed in Applications. A launch stops at the first match. */
async function* discoverAdapters(spec: AdapterSpec, discovery: Discovery, installer: ManagedInstall, environment: Environment): AsyncGenerator<Candidate> {
  const override = discovery.overrides[spec.id];
  if (override) {
    const found = await locate(override.program, environment, await extraDirectories(discovery, environment), isNpm(spec) ? isRegularFile : isExecutableFile);
    if (isNpm(spec)) {
      const entry = found ? ((await packageEntry(spec.server, found)) ?? (scriptPattern.test(found) ? found : undefined)) : undefined;
      if (entry) yield { path: entry, source: 'configured', resolved: { kind: 'npm', entry, arguments: override.arguments } };
    } else if (found) {
      yield { path: found, source: 'configured', resolved: { kind: 'command', executable: found, arguments: [...override.arguments, ...spec.server.arguments] } };
    }
  }
  const release = await installer.current(spec);
  if (release) yield { path: release.path, source: 'managed', release, resolved: managedProgram(spec, release.path) };
  const program = spec.server.kind === 'npm' ? spec.server.bin : spec.server.command;
  for (const directory of new Set(searchDirectories(environment.PATH, await extraDirectories(discovery, environment)))) {
    const path = join(directory, program);
    if (isNpm(spec)) {
      const entry = await packageEntry(spec.server, path);
      if (entry) yield { path, source: 'external', resolved: { kind: 'npm', entry, arguments: [] } };
    } else if (await isExecutableFile(path)) {
      const executable = await realpath(path).catch(() => undefined);
      if (executable) yield { path, source: 'external', resolved: { kind: 'command', executable, arguments: spec.server.arguments } };
    }
  }
}

async function resolveAdapter(spec: AdapterSpec, discovery: Discovery, installer: ManagedInstall, environment: Environment): Promise<Resolved> {
  for await (const candidate of discoverAdapters(spec, discovery, installer, environment)) return candidate.resolved;
  throw new AorkError('ADAPTER_MISSING', spec.missingMessage, 409);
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
  const loginDelegate = spec.id === 'claude' ? '--cli' : spec.id === 'codex' ? 'cli' : undefined;
  const commandName = loginDelegate ? spec.id : spec.server.kind === 'command' ? spec.server.command : undefined;
  const relocation = spec.launchEnvironment['native-oauth'];
  const plans: Partial<Record<AuthenticationMethod, ProviderLaunchEnvironmentPlan>> = {};
  for (const [method, plan] of Object.entries(spec.launchEnvironment) as [AuthenticationMethod, ProviderLaunchEnvironmentPlan][]) plans[method] = structuredClone(plan);

  function parseParameters(value: AgentParameters, authentication?: AuthenticationMethod): AgentParameters {
    if (spec.id !== 'codebuddy') {
      if (Object.keys(value).length !== 0) throw new Error(`${spec.label} Profiles take no launch parameters`);
      return {};
    }
    if (Object.keys(value).some(key => key !== 'baseUrl')) throw new Error('Unsupported CodeBuddy parameter');
    if (value.baseUrl === undefined) return {};
    if (typeof value.baseUrl !== 'string') throw new Error('The CodeBuddy gateway address must be text');
    const baseUrl = value.baseUrl.trim();
    if (!baseUrl) return {};
    if (authentication !== undefined && authentication !== 'api-key') throw new Error('A CodeBuddy gateway requires API Key authentication');
    if (!/^https?:\/\//i.test(baseUrl) || /[\u0000-\u0020\u007f]/.test(baseUrl)) throw new Error('The CodeBuddy gateway address must be an HTTP(S) URL');
    const url = new URL(baseUrl);
    if (url.username || url.password || url.search || url.hash) throw new Error('The CodeBuddy gateway address cannot include credentials or query parameters');
    return { baseUrl };
  }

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
    parameters: spec.id === 'codebuddy' ? [{ name: 'baseUrl', label: '网关地址', type: 'string', optional: true }] : [],
    description: spec.description,
    install: { ...spec.install },
    login: spec.login.map(entry => ({ ...entry, command: [...entry.command] })),
    ...(commandName && spec.login.length ? {
      async resolveLoginCommands(options?: { signal: AbortSignal }) {
        const environment = await hostEnvironment();
        const first = await discoverAdapters(spec, discovery, installer, environment).next();
        throwIfAborted(options?.signal);
        const candidate = first.value;
        if (first.done) return undefined;
        // Interactive re-login needs the discovered executable even when only Host discovery
        // can find it. Never return operator-supplied argv as browser-visible login metadata.
        const interactiveLogin = spec.server.kind === 'command' && spec.login.some(entry => entry.reauthenticate !== undefined);
        const isCodeBuddyExecutable = candidate.resolved.kind === 'command'
          && /^codebuddy(?:\.exe)?$/i.test(basename(candidate.resolved.executable));
        if (interactiveLogin && spec.server.kind === 'command'
          && !isCodeBuddyExecutable && candidate.resolved.arguments.length !== spec.server.arguments.length) {
          // A configured launcher may need private argv to start CodeBuddy. Let the maintainer
          // use that launcher instead of starting the wrapper alone or switching to PATH.
          return spec.login.map(entry => ({ ...entry, command: [] }));
        }
        if (!loginDelegate && candidate.source !== 'managed' && !interactiveLogin) return undefined;
        const command = candidate.resolved.kind === 'npm' ? [process.execPath, candidate.resolved.entry] : [candidate.resolved.executable];
        // Login uses the adapter's CLI delegation rather than the separate upstream binary or ACP flags.
        if (loginDelegate) command.push(loginDelegate);
        return spec.login.map(entry => {
          const index = entry.command.indexOf(commandName);
          return {
            ...entry,
            command: index < 0 ? [...entry.command] : [...entry.command.slice(0, index), ...command, ...entry.command.slice(index + 1)],
          };
        });
      },
    } : {}),
    // Only the plans for the methods this type supports; names and nonsecret values only.
    launchEnvironment: plans,
    parseParameters,
    async resolveLaunch({ parameters, environment, signal }) {
      const parsed = parseParameters(parameters);
      throwIfAborted(signal);
      const launch = launchOf(await resolveAdapter(spec, discovery, installer, await completeEnvironment(environment)));
      // Gateway sessions load only the isolated user settings rooted at CODEBUDDY_CONFIG_DIR.
      // The Host account's or the project's API key helper must not replace the gateway key.
      return spec.id === 'codebuddy' && parsed.baseUrl
        ? { ...launch, arguments: [...launch.arguments, '--setting-sources', 'user'] }
        : launch;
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
  const provided = new Set<string>();
  // A Provider the registry refuses stays unregistered; the other Agent types keep working.
  for (const provider of [...CATALOG.map(spec => adapterProvider(spec, discovery, installer)), customProvider()]) {
    try { disposers.push(registry.register(provider)); provided.add(provider.id); }
    catch (error) { if (!isAorkError(error)) throw error; }
  }
  const apps = applications({
    installer,
    environment: hostEnvironment,
    available: id => provided.has(id),
    managedLaunch: (spec, path) => launchOf(managedProgram(spec, path)),
    async *discover(spec, environment) {
      for await (const candidate of discoverAdapters(spec, discovery, installer, environment)) {
        const { resolved, ...info } = candidate;
        yield { ...info, resolvedPath: resolved.kind === 'npm' ? resolved.entry : resolved.executable, launch: launchOf(resolved) };
      }
    },
  });
  context.provide(AGENT_APPS, apps);
  context.lifecycleGuard({
    acquireChange(affected) {
      return { state: affected.includes(context.pluginId) && apps.busy() ? 'busy' : 'idle', release() {} };
    },
  });
  context.effect(() => () => {
    for (const dispose of disposers.reverse()) dispose();
    return apps.close();
  });
}
