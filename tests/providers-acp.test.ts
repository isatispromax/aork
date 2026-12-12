import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { startHost, maintainProfile } from '../apps/server/src/host.js';
import { AorkError } from '@aork/sdk';
import type { Bootstrap } from '@aork/sdk';
import { resolveLoginShellEnvironment } from '@aork/sdk/server';
import type { Disposer, ServerPluginContext } from '@aork/sdk/server';
import { AGENT_PROVIDER_REGISTRY, PROVIDER_LAUNCH_ENVIRONMENT_NAMES, detectionSchema, formatAgentLoginCommand, providerLaunchEnvironmentPlanSchema, providerLoginSchema, providerMetadataSchema } from '@aork/contracts/agent';
import type { AgentParameters, AgentProvider, AgentProviderRegistry } from '@aork/contracts/agent';
import type { AgentAppPlan, AgentAppProgramGuard } from '@aork/contracts/agent-apps';
import { waitUntil } from './fixtures/wait-until.js';
import { CATALOG, isNpm } from '../plugins/providers-acp/src/catalog.js';
import type { AdapterSpec, CommandAdapterSpec, NpmAdapterSpec } from '../plugins/providers-acp/src/catalog.js';
import { findOnPath, installDirectories, isExecutableFile, splitCommandLine } from '../plugins/providers-acp/src/environment.js';
import { managedInstall, redactedTail } from '../plugins/providers-acp/src/managed-install.js';
import { applications } from '../plugins/providers-acp/src/applications.js';
import { activate } from '../plugins/providers-acp/src/server.js';

/** macOS adds this name to every process; no other name outside the documented ones may appear. */
const systemNames = process.platform === 'darwin' ? ['__CF_USER_TEXT_ENCODING'] : [];
const fresh = () => new AbortController().signal;
const empty = { PATH: '', HOME: '' };

/** A controlled stand-in for an ACP adapter: the CLI surface of the real one (own `--version`,
 * login status delegation) plus an ACP double that records what it was started with. Secrets are
 * never written out; only their digests prove delivery. */
function adapterDouble(options: { name: string; version: string; status: 'claude' | 'codex' | 'none'; state: string }): string {
  const status = options.status === 'claude'
    ? `if (argv.includes('--cli')) { const loggedIn = read((process.env.CLAUDE_CONFIG_DIR ?? state) + '/login-claude.json').loggedIn === true; console.log(JSON.stringify({ loggedIn, authMethod: loggedIn ? 'claudeai' : 'none' })); process.exit(loggedIn ? 0 : 1); }`
    : options.status === 'codex'
      ? `if (argv[0] === 'cli' && argv[1] === 'login' && argv[2] === 'status') { const loggedIn = read((process.env.CODEX_HOME ?? state) + '/login-codex.json').loggedIn === true; process.stderr.write(loggedIn ? 'Logged in using ChatGPT\\n' : 'Not logged in\\n'); process.exit(loggedIn ? 0 : 1); }`
      : '';
  return `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'; import { createHash } from 'node:crypto'; import { createInterface } from 'node:readline';
const state = ${JSON.stringify(options.state)}; const argv = process.argv.slice(2);
appendFileSync(state + '/calls.jsonl', JSON.stringify({ name: ${JSON.stringify(options.name)}, argv, entry: process.argv[1], home: process.env.HOME ?? null, configDir: process.env.CLAUDE_CONFIG_DIR ?? null, codexHome: process.env.CODEX_HOME ?? null, environment: Object.keys(process.env).sort() }) + '\\n');
const read = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } };
const digest = value => value === undefined ? null : createHash('sha256').update(value).digest('hex');
${status}
if (argv.includes('--version')) { console.log(${JSON.stringify(options.version)}); process.exit(0); }
const lines = createInterface({ input: process.stdin });
for await (const line of lines) { const request = JSON.parse(line); let result;
  if (request.method === 'initialize') result = { protocolVersion: 1, agentCapabilities: { loadSession: false }, agentInfo: { name: ${JSON.stringify(options.name)}, version: ${JSON.stringify(/(\d+\.\d+\.\d+)\s*$/.exec(options.version)?.[1] ?? options.version)} }, authMethods: [] };
  else if (request.method === 'session/new') { writeFileSync('acp-evidence.json', JSON.stringify({ argv, entry: process.argv[1], environment: Object.keys(process.env).sort(), home: process.env.HOME ?? null, configDir: process.env.CLAUDE_CONFIG_DIR ?? null, codexHome: process.env.CODEX_HOME ?? null, protocol: process.env.CLAUDE_AGENT_ACP_PROTOCOL ?? null, noBrowser: process.env.NO_BROWSER ?? null, anthropic: digest(process.env.ANTHROPIC_API_KEY), openai: digest(process.env.OPENAI_API_KEY) })); result = { sessionId: 'native-controlled' }; }
  else { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'unsupported' } }) + '\\n'); continue; }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n'); }
`;
}

/** A native-looking Gemini CLI: an executable script that answers `--version` and records its arguments. */
function geminiDouble(state: string): string {
  return `#!/bin/sh\nprintf '%s\\n' "$*" >> ${join(state, 'gemini-calls.txt')}\ncase " $* " in *" --version "*) echo 0.27.3; exit 0;; esac\nexit 2\n`;
}

/** A stand-in for a CLI that is its own ACP agent, written as an executable Node script so that no shell
 * adds variables of its own: the surface the Plugin asks of a CLI (its own `--version`) plus an ACP
 * double that records its environment. Every key-like variable is written out only as a digest. */
function cliAdapterDouble(name: string, version: string, state: string): string {
  return `const { appendFileSync, writeFileSync } = require('node:fs'); const { createHash } = require('node:crypto'); const { createInterface } = require('node:readline');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log(${JSON.stringify(`${name} ${version}`)}); process.exit(0); }
appendFileSync(${JSON.stringify(join(state, 'cli-calls.jsonl'))}, JSON.stringify({ argv }) + '\\n');
(async () => { const lines = createInterface({ input: process.stdin });
for await (const line of lines) { const request = JSON.parse(line); let result;
  if (request.method === 'initialize') result = { protocolVersion: 1, agentCapabilities: { loadSession: false }, agentInfo: { name: ${JSON.stringify(name)}, version: ${JSON.stringify(version)} }, authMethods: [] };
  else if (request.method === 'session/new') { writeFileSync('acp-evidence.json', JSON.stringify({ argv, environment: Object.keys(process.env).sort(), home: process.env.HOME ?? null, codeBuddyBaseUrl: process.env.CODEBUDDY_BASE_URL ?? null, codeBuddyConfigDir: process.env.CODEBUDDY_CONFIG_DIR ?? null, digests: Object.fromEntries(Object.entries(process.env).filter(([key]) => /_API_KEY$|_TOKEN$/.test(key)).map(([key, value]) => [key, createHash('sha256').update(value).digest('hex')])) })); result = { sessionId: 'native-controlled' }; }
  else { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'unsupported' } }) + '\\n'); continue; }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n'); } })();
`;
}

/** A stand-in for the npm CLI. The mode file in HOME decides what it leaves behind. */
function fakeNpm(): string {
  return `import { appendFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2); const prefix = argv[argv.indexOf('--prefix') + 1]; const spec = argv.at(-1);
const mode = readFileSync(process.env.HOME + '/npm-mode', 'utf8').trim();
appendFileSync(process.env.HOME + '/npm-calls.jsonl', JSON.stringify({ argv, path: process.env.PATH, home: process.env.HOME, names: Object.keys(process.env).sort(), pid: process.pid }) + '\\n');
if (mode === 'fail') { console.error('npm ERR! code E404'); console.error('npm ERR! 404 Not Found - GET ' + process.env.HOME + '/.npm/_cacache/index-v5'); console.error('npm ERR! token npm_' + 'x'.repeat(60) + ' https://user:secret@registry.example.com/x'); mkdirSync(prefix + '/lib/node_modules/' + spec.slice(0, spec.lastIndexOf('@')), { recursive: true }); process.exit(1); }
if (mode === 'hang') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
else {
  if (mode === 'slow') await new Promise(resolve => setTimeout(resolve, 400));
  const binName = name => ({ '@google/gemini-cli': 'gemini', '@moonshot-ai/kimi-code': 'kimi' })[name] ?? name.split('/').at(-1);
  if (argv[0] === 'uninstall') {
    rmSync(prefix + '/lib/node_modules/' + spec, { recursive: true, force: true });
    rmSync(prefix + '/bin/' + binName(spec), { force: true });
    process.exit(0);
  }
  const at = spec.lastIndexOf('@'); const name = spec.slice(0, at); const version = spec.slice(at + 1);
  const root = prefix + '/lib/node_modules/' + name; mkdirSync(root + '/dist', { recursive: true });
  const installed = mode === 'wrong' ? '0.0.1' : version;
  writeFileSync(root + '/package.json', JSON.stringify({ name, version: installed, bin: { [binName(name)]: 'dist/index.js' } }));
  const versionLine = name === '@agentclientprotocol/codex-acp' ? name + ' ' + installed : installed;
  writeFileSync(root + '/dist/index.js', "#!/usr/bin/env node\\nif (process.argv.includes('--version')) { console.log(" + JSON.stringify(versionLine) + "); process.exit(0); }\\n", { mode: 0o755 });
  mkdirSync(prefix + '/bin', { recursive: true });
  rmSync(prefix + '/bin/' + binName(name), { force: true });
  symlinkSync(root + '/dist/index.js', prefix + '/bin/' + binName(name));
  process.exit(0);
}`;
}

/** A controlled login shell for the server account: every environment capture answers with exactly
 * the PATH and HOME given here, so discovery never sees the developer's real account. */
async function controlledShell(file: string, pathValue: string, home: string): Promise<void> {
  const quote = (value: string) => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('$', '\\$').replaceAll('`', '\\`')}"`;
  await writeFile(file, `#!/bin/sh\n# Controlled login shell of the test.\nshift\nexec /usr/bin/env -i PATH=${quote(pathValue)} HOME=${quote(home)} /bin/sh -c "$1"\n`, { mode: 0o700 });
}

async function exists(path: string): Promise<boolean> { try { await stat(path); return true; } catch { return false; } }
async function alive(pid: number): Promise<boolean> { try { process.kill(pid, 0); return true; } catch { return false; } }
async function rejection(work: unknown): Promise<{ code?: unknown; status?: unknown; message: string }> {
  try { await work; } catch (error) { return error as { code?: unknown; status?: unknown; message: string }; }
  throw new Error('expected a rejection');
}
async function scanFor(directory: string, needle: string): Promise<string[]> {
  const hits: string[] = [];
  async function walk(current: string) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if ((await readFile(path)).includes(Buffer.from(needle))) hits.push(path);
    }
  }
  await walk(directory);
  return hits;
}
function spec(id: 'claude' | 'codex' | 'gemini'): AdapterSpec { const found = CATALOG.find(candidate => candidate.id === id); if (!found) throw new Error(`no ${id} in the catalog`); return found; }
function npmSpec(id: 'claude' | 'codex'): NpmAdapterSpec { const found = spec(id); if (!isNpm(found)) throw new Error(`${id} is not an npm adapter`); return found; }
interface Call { name: string; argv: string[]; entry: string | null; home: string | null; configDir: string | null; codexHome: string | null; environment: string[] }
async function calls(state: string, name: string): Promise<Call[]> {
  try { return (await readFile(join(state, 'calls.jsonl'), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as Call).filter(call => call.name === name); }
  catch { return []; }
}
/** Writes a package tree the way `npm install --global --prefix <prefix>` lays it out. */
async function plant(prefix: string, manifest: { name: string; version: string }, entry?: string | Buffer): Promise<string> {
  const root = join(prefix, 'lib', 'node_modules', ...manifest.name.split('/'));
  await mkdir(join(root, 'dist'), { recursive: true }); await writeFile(join(root, 'package.json'), JSON.stringify(manifest));
  const file = join(root, 'dist', 'index.js');
  if (entry !== undefined) await writeFile(file, entry);
  return file;
}
/** A Host-like Plugin context with a plain in-memory registry. */
function context(pluginState: string, options: { config?: Record<string, unknown>; refuse?: (id: string) => unknown } = {}) {
  const providers = new Map<string, AgentProvider>(); const disposers: Disposer[] = [];
  const registry: AgentProviderRegistry = {
    register(provider) { const refusal = options.refuse?.(provider.id); if (refusal) throw refusal; providers.set(provider.id, provider); return () => { providers.delete(provider.id); }; },
    get: id => providers.get(id), owner: () => Object.freeze({ pluginId: 'providers-acp', version: '0.1.0' }), list: () => [...providers.values()],
  };
  const pluginContext = {
    pluginId: 'providers-acp', config: Object.freeze(structuredClone(options.config ?? {})),
    directories: Object.freeze({ managedWorkspaces: join(pluginState, 'workspaces'), pluginState }),
    service(id: string) { if (id !== AGENT_PROVIDER_REGISTRY) throw new Error(`undeclared service ${id}`); return registry; },
    provide() {},
    lifecycleGuard() {},
    effect(setup: () => Disposer) { const dispose = setup(); if (typeof dispose !== 'function') throw new Error('effect must return a cleanup'); disposers.push(dispose); },
  } as unknown as ServerPluginContext;
  return { context: pluginContext, providers, dispose() { for (const dispose of disposers.splice(0).reverse()) dispose(); } };
}
function provider(providers: ReadonlyMap<string, AgentProvider>, id: string): AgentProvider { const found = providers.get(id); if (!found) throw new Error(`${id} is not registered`); return found; }
/** The CLI Agent types that are their own ACP program, Gemini aside: it has its own probe below. */
const CLIS: readonly CommandAdapterSpec[] = CATALOG.filter((candidate): candidate is CommandAdapterSpec => !isNpm(candidate) && candidate.id !== 'gemini');
/** Every Agent type the Plugin registers, by id, in the order the registry lists them. */
const EVERY_ID: readonly string[] = [...CATALOG.map(spec => spec.id), 'custom'].sort();
/** A native-looking CLI: records every start, answers `--version` with its name and the version on the
 * stream named, and exits otherwise. */
function cliDouble(name: string, version: string, state: string, stream: 'stdout' | 'stderr' = 'stdout'): string {
  return `#!/bin/sh\nprintf '%s\\n' "$*" >> ${join(state, `${name}-calls.txt`)}\ncase " $* " in *" --version "*) echo '${name} v${version}'${stream === 'stderr' ? ' >&2' : ''}; exit 0;; esac\nexit 2\n`;
}

describe('unit: the pieces of discovery and of the managed install', () => {
  let root = ''; let bin = ''; let home = ''; let state = ''; let pluginState = ''; let npmClient = '';
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'aork-providers-acp-unit-'));
    bin = join(root, 'bin'); home = join(root, 'home'); state = join(root, 'state'); pluginState = join(root, 'plugin-state');
    for (const directory of [bin, home, state, pluginState]) await mkdir(directory, { recursive: true });
    npmClient = join(root, 'fake-npm.mjs'); await writeFile(npmClient, fakeNpm());
    // One environment serves the whole block: the SDK answers a capture from its cache for half a
    // minute. The script lives outside the directories cleaned between tests, and the first capture
    // is taken here: a shell that cannot run would silently fall back to the developer's real account.
    vi.stubEnv('SHELL', join(root, 'login-shell.sh'));
    await controlledShell(process.env.SHELL!, bin, home);
    // (The shell adds PWD, SHLVL and _ of its own; none is a name a managed Agent receives.)
    expect(await resolveLoginShellEnvironment()).toMatchObject({ PATH: bin, HOME: home });
  }, 30_000);
  afterEach(async () => { for (const directory of [bin, home, state, pluginState]) for (const entry of await readdir(directory)) await rm(join(directory, entry), { recursive: true, force: true }); });
  afterAll(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
  const controlled = () => ({ PATH: bin, HOME: home });
  const activated = (config: Record<string, unknown>) => { const registry = context(pluginState, { config }); activate(registry.context); return registry.providers; };
  /** Writes a double named `name`.mjs; it records its calls under `name`. */
  async function writeDouble(name: string, options: { version: string; status: 'claude' | 'codex' | 'none' }): Promise<string> { const file = `${join(root, name)}.mjs`; await writeFile(file, adapterDouble({ name, state, ...options })); return file; }

  test('splitCommandLine tokenizes like a POSIX shell and rejects malformed lines', () => {
    expect(splitCommandLine('codex-acp --foo bar')).toEqual(['codex-acp', '--foo', 'bar']);
    expect(splitCommandLine('  "/opt/my tools/codex-acp"   --x "a b" \'c d\' ')).toEqual(['/opt/my tools/codex-acp', '--x', 'a b', 'c d']);
    expect(splitCommandLine('')).toEqual([]); expect(splitCommandLine('   ')).toEqual([]);
    expect(splitCommandLine('a\\ b c\\\'d e\\"f \\\\g \\-x')).toEqual(['a b', "c'd", 'e"f', '\\g', '-x']);
    expect(splitCommandLine('"a\\"b\\\\c" "\\$" \\x')).toEqual(['a"b\\c', '\\$', 'x']);
    expect(splitCommandLine('cmd \'\'')).toEqual(['cmd', '']);
    expect(splitCommandLine('"c:\\\\n" "\\q"')).toEqual(['c:\\n', '\\q']);
    expect(() => splitCommandLine('"unterminated')).toThrow(/unterminated/); expect(() => splitCommandLine("a 'b")).toThrow(/unterminated/);
    expect(() => splitCommandLine('a\\')).toThrow(/escape/); expect(() => splitCommandLine('a\0b')).toThrow(/NUL/);
  });

  test('installDirectories lists existing per-user and Node-version directories, newest Node first, then the system ones', async () => {
    for (const directory of ['.npm-global/bin', '.local/bin', '.volta/bin', '.nvm/versions/node/v22.1.0/bin', '.nvm/versions/node/v24.10.0/bin', '.nvm/versions/node/v18.20.4/bin', '.nvm/versions/node/v99.0.0', '.fnm/node-versions/v24.3.0/installation/bin', '.fnm/node-versions/v23.0.0/installation/bin', '.bun']) await mkdir(join(home, directory), { recursive: true });
    await writeFile(join(home, '.bun', 'bin'), 'not a directory');
    const pnpm = process.platform === 'darwin' ? 'Library/pnpm' : '.local/share/pnpm'; await mkdir(join(home, pnpm), { recursive: true });
    const system: string[] = []; for (const directory of ['/opt/homebrew/bin', '/usr/local/bin']) if (await exists(directory)) system.push(directory);
    expect(await installDirectories(home)).toEqual([join(home, '.npm-global/bin'), join(home, '.local/bin'), join(home, pnpm), join(home, '.volta/bin'),
      join(home, '.nvm/versions/node/v24.10.0/bin'), join(home, '.nvm/versions/node/v22.1.0/bin'), join(home, '.nvm/versions/node/v18.20.4/bin'),
      join(home, '.fnm/node-versions/v24.3.0/installation/bin'), join(home, '.fnm/node-versions/v23.0.0/installation/bin'), ...system]);
    // A missing home still leaves the system directories; no usable home at all leaves nothing.
    expect(await installDirectories(join(home, 'absent'))).toEqual(system);
    expect(await installDirectories(undefined)).toEqual([]); expect(await installDirectories('relative/home')).toEqual([]);
  });

  test('findOnPath searches left to right, skips empty and relative entries, follows links and honors extra directories', async () => {
    const first = join(root, 'first'); const second = join(root, 'second'); const extra = join(root, 'extra');
    for (const directory of [first, second, extra]) await mkdir(directory, { recursive: true });
    await writeFile(join(second, 'tool'), 'second'); await writeFile(join(first, 'tool'), 'first'); await writeFile(join(root, 'relative-only'), 'x');
    expect(await findOnPath('tool', [first, second].join(':'))).toBe(await realpath(join(first, 'tool')));
    expect(await findOnPath('tool', ['', '', second, 'relative'].join(':'))).toBe(await realpath(join(second, 'tool')));
    expect(await findOnPath('relative-only', `.:${second}`)).toBeUndefined();
    expect(await findOnPath('tool', undefined, [extra, second])).toBe(await realpath(join(second, 'tool')));
    expect(await findOnPath('tool', first, [extra])).toBe(await realpath(join(first, 'tool')));
    await symlink(join(second, 'tool'), join(extra, 'link')); expect(await findOnPath('link', '', [extra])).toBe(await realpath(join(second, 'tool')));
    await symlink(join(second, 'absent'), join(extra, 'broken')); expect(await findOnPath('broken', '', [extra])).toBeUndefined();
    expect(await findOnPath('tool', first, [], async () => false)).toBeUndefined();
    expect(await findOnPath('tool', first, [], isExecutableFile)).toBeUndefined();
    await chmod(join(first, 'tool'), 0o755); expect(await findOnPath('tool', first, [], isExecutableFile)).toBe(await realpath(join(first, 'tool')));
    await mkdir(join(first, 'directory')); expect(await findOnPath('directory', first)).toBeUndefined();
    expect(await findOnPath('./tool', first)).toBeUndefined(); expect(await findOnPath('', first)).toBeUndefined(); expect(await findOnPath('..', first)).toBeUndefined();
  });

  test('the managed install verifies the pinned name and version exactly and runs one bounded npm process', async () => {
    const installer = managedInstall(pluginState, { npmClient });
    const release = join(pluginState, 'adapters', 'claude', '0.113.0');
    const pinned = { name: '@agentclientprotocol/claude-agent-acp', version: '0.113.0' };
    expect(installer.directory(npmSpec('claude'))).toBe(release); expect(await installer.entry(npmSpec('claude'))).toBeUndefined();
    let entry = await plant(release, { ...pinned, version: '0.112.0' }, 'x'); expect(await installer.entry(npmSpec('claude'))).toBeUndefined();
    await plant(release, { ...pinned, name: '@agentclientprotocol/other-acp' }, 'x'); expect(await installer.entry(npmSpec('claude'))).toBeUndefined();
    await plant(release, pinned); await rm(entry); expect(await installer.entry(npmSpec('claude'))).toBeUndefined();
    entry = await plant(release, pinned, 'x'); expect(await installer.entry(npmSpec('claude'))).toBe(entry);
    await writeFile(join(release, 'lib', 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'package.json'), '{ not json'); expect(await installer.entry(npmSpec('claude'))).toBeUndefined();
    await rm(release, { recursive: true, force: true });
    expect(await installer.entry(npmSpec('codex'))).toBeUndefined();
    expect(await rejection(installer.install(spec('gemini')))).toMatchObject({ code: 'ADAPTER_INSTALL_UNSUPPORTED', status: 409 });
    // A failing npm: a fixed message with a redacted tail, and nothing half-written is left behind.
    await writeFile(join(home, 'npm-mode'), 'fail');
    const failure = await rejection(installer.install(npmSpec('claude')));
    expect(failure).toMatchObject({ code: 'ADAPTER_INSTALL_FAILED', status: 503 });
    expect(failure.message).toContain('npm 退出码 1'); expect(failure.message).toContain('E404'); expect(failure.message).toContain('~/.npm');
    expect(failure.message).not.toContain(home); expect(failure.message).not.toContain('npm_xxx'); expect(failure.message).not.toContain('secret@');
    expect(await readdir(join(pluginState, 'adapters', 'claude'))).toEqual([]);
    // Success: one process, exact arguments, the Host's Node first on PATH, only Host environment names.
    await writeFile(join(home, 'npm-mode'), 'ok');
    await installer.install(npmSpec('claude'));
    expect(await installer.entry(npmSpec('claude'))).toBe(entry);
    const recorded = (await readFile(join(home, 'npm-calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { argv: string[]; path: string; home: string; names: string[]; pid: number });
    expect(recorded).toHaveLength(2);
    expect(recorded[1]!.argv).toEqual(['install', '--global', '--prefix', release, '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', '@agentclientprotocol/claude-agent-acp@0.113.0']);
    expect(recorded[1]!.path.split(':')[0]).toBe(join(process.execPath, '..'));
    expect(recorded[1]!.home).toBe(home); expect(recorded[1]!.names).toEqual(['HOME', 'PATH', ...systemNames].sort());
    // Present already: nothing runs. Three callers: one process. An abort: the process tree ends.
    await installer.install(npmSpec('claude')); expect((await readFile(join(home, 'npm-calls.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(2);
    await rm(release, { recursive: true, force: true }); await writeFile(join(home, 'npm-mode'), 'slow');
    await Promise.all([installer.install(npmSpec('claude')), installer.install(npmSpec('claude')), installer.install(npmSpec('claude'))]);
    expect((await readFile(join(home, 'npm-calls.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(3);
    await rm(release, { recursive: true, force: true }); await writeFile(join(home, 'npm-mode'), 'hang');
    const controller = new AbortController(); setTimeout(() => controller.abort(), 600);
    expect(await rejection(installer.install(npmSpec('claude'), { signal: controller.signal }))).toMatchObject({ code: 'ADAPTER_INSTALL_ABORTED', status: 409 });
    const lines = (await readFile(join(home, 'npm-calls.jsonl'), 'utf8')).trim().split('\n'); const pid = (JSON.parse(lines.at(-1)!) as { pid: number }).pid;
    await waitUntil(() => alive(pid), dead => !dead);
    expect(await alive(pid)).toBe(false); expect(await installer.entry(npmSpec('claude'))).toBeUndefined();
    // Exit 0 without the pinned release is still a failure, and so is an npm that cannot run.
    await writeFile(join(home, 'npm-mode'), 'wrong');
    expect(await rejection(installer.install(npmSpec('claude')))).toMatchObject({ code: 'ADAPTER_INSTALL_FAILED', status: 503 });
    expect(await readdir(join(pluginState, 'adapters', 'claude'))).toEqual([]);
    expect(await rejection(managedInstall(pluginState, { npmClient: join(root, 'absent-npm.mjs') }).install(npmSpec('codex')))).toMatchObject({ code: 'ADAPTER_INSTALL_FAILED', status: 503 });
    expect(redactedTail(`\u001b[31mnpm ERR!\u001b[0m ${home}/.npm x`, home)).toBe('npm ERR! ~/.npm x');
  }, 30_000);

  test('selects a verified upgrade for future Agent launches and removes its older managed releases on uninstall', async () => {
    const adapter = npmSpec('claude');
    const installer = managedInstall(pluginState, { npmClient });
    await writeFile(join(home, 'npm-mode'), 'ok');
    await installer.install(adapter);
    const old = await installer.current(adapter);
    expect(old?.version).toBe('0.113.0');
    const candidate = provider(activated({ searchInstallDirectories: false }), adapter.id);
    await installer.installVersion(adapter, '0.114.0', async () => true);
    const upgraded = (await installer.current(adapter))!;
    expect(upgraded.version).toBe('0.114.0');
    expect(await candidate.detect()).toEqual({ status: 'available', version: '0.114.0' });
    expect(await exists(old!.path)).toBe(true);

    await expect(installer.installVersion(adapter, '0.115.0', async () => false)).rejects.toMatchObject({ code: 'ADAPTER_INSTALL_FAILED' });
    expect(await installer.current(adapter)).toEqual(upgraded);
    await expect(installer.uninstall(adapter, old!)).rejects.toMatchObject({ code: 'AGENT_APP_CHANGED' });
    await installer.uninstall(adapter, upgraded);
    expect(await installer.current(adapter)).toBeUndefined();
    expect(await exists(old!.path)).toBe(false);
    expect(await candidate.detect()).toEqual({ status: 'unavailable', reason: 'adapter-missing', installable: true });
    await installer.install(adapter);
    expect((await installer.current(adapter))?.version).toBe('0.113.0');
  });

  test('only mutates the selected, verified npm installation and requires its current identity', async () => {
    const installer = managedInstall(pluginState, { npmClient });
    const gemini = spec('gemini');
    const prefix = join(home, 'npm');
    await mkdir(prefix);
    await writeFile(join(home, 'npm-mode'), 'ok');
    await installer.changeGlobal(gemini, prefix, '1.0.0');
    const external = join(bin, 'gemini');
    await writeFile(external, geminiDouble(state), { mode: 0o755 });
    const npm = join(prefix, 'bin', 'gemini');
    const managedLaunch = (_spec: AdapterSpec, path: string) => ({ executable: process.execPath, arguments: [path], protocol: 'acp-stdio' as const });
    const latestVersion = vi.fn(async () => '1.1.0');
    const service = applications({
      installer, environment: async () => controlled(), available: id => id === 'gemini', latestVersion, managedLaunch,
      async *discover() {
        yield { source: 'external', path: external, resolvedPath: await realpath(external),
          launch: { executable: external, arguments: ['--experimental-acp'], protocol: 'acp-stdio' } };
        if (await exists(npm)) {
          const resolvedPath = await realpath(npm);
          yield { source: 'external', path: npm, resolvedPath, launch: managedLaunch(gemini, resolvedPath) };
        }
      },
    });
    expect((await service.list())[0]?.latestVersion).toBeUndefined();
    expect(latestVersion).not.toHaveBeenCalled();
    const app = (await service.list({ refresh: true }))[0]!;
    const [active, inactive] = app.installations;
    expect(active).toMatchObject({ source: 'external', active: true, canUninstall: false, canUpgrade: false });
    expect(app.canUpgrade).toBe(false);
    expect(app.manualCommands).toEqual({});
    expect(inactive).toMatchObject({ source: 'npm', active: false, canUninstall: true, canUpgrade: true, version: '1.0.0' });
    expect(inactive?.manualCommands?.upgrade).toContain(`--prefix '${await realpath(prefix)}'`);
    const perform = (plan: AgentAppPlan, guard?: AgentAppProgramGuard) => service.execute({
      id: plan.id, action: plan.action,
      ...(plan.installationId ? { installationId: plan.installationId } : {}),
      ...(plan.targetVersion ? { targetVersion: plan.targetVersion } : {}),
    }, undefined, guard);
    const upgrade = await service.plan({ id: 'gemini', action: 'upgrade', installationId: inactive!.id });
    expect(upgrade).toMatchObject({ installationId: inactive!.id, targetVersion: '1.1.0', path: npm });
    await expect(perform(upgrade, async path => {
      expect(path).toBe(await realpath(npm));
      throw new AorkError('RUN_ACTIVE', 'An active run has the installation open', 409);
    })).rejects.toMatchObject({ code: 'RUN_ACTIVE' });
    expect((await service.list())[0]?.installations[1]?.version).toBe('1.0.0');
    const result = await perform(upgrade);
    expect(result.installations[1]).toMatchObject({ version: '1.1.0', canUpgrade: false });
    await expect(perform(upgrade)).rejects.toMatchObject({ code: 'AGENT_APP_CHANGED' });
    await writeFile(await realpath(npm), 'process.exit(1);');
    const broken = (await service.list())[0]?.installations[1];
    expect(broken).toMatchObject({ version: '1.1.0', probeFailed: true });
    const removal = await service.plan({ id: 'gemini', action: 'uninstall', installationId: broken!.id });
    expect((await perform(removal)).installations).toMatchObject([{ path: external, active: true }]);
    await expect(service.plan({ id: 'gemini', action: 'uninstall', installationId: active!.id })).rejects.toMatchObject({ code: 'AGENT_APP_UNSUPPORTED' });
  });

  test('uses the private executable and safely expands a Profile directory in managed CLI login commands', async () => {
    const quotedState = join(pluginState, "data 'directory'");
    const registry = context(quotedState, { config: { searchInstallDirectories: false } });
    activate(registry.context);
    const gemini = provider(registry.providers, 'gemini');
    const kimi = provider(registry.providers, 'kimi');
    const claude = provider(registry.providers, 'claude');
    const codex = provider(registry.providers, 'codex');
    expect(await gemini.resolveLoginCommands!()).toBeUndefined();
    const installer = managedInstall(quotedState, { npmClient });
    const kimiSpec = CATALOG.find(item => item.id === 'kimi')!;
    await writeFile(join(home, 'npm-mode'), 'ok');
    await installer.installVersion(spec('gemini'), '1.0.0', async () => true);
    await installer.installVersion(kimiSpec, '2.0.0', async () => true);
    await installer.install(spec('claude'));
    await installer.install(spec('codex'));
    const geminiEntry = (await installer.current(spec('gemini')))!.path;
    const kimiEntry = (await installer.current(kimiSpec))!.path;
    expect(await gemini.detect()).toEqual({ status: 'available', version: '1.0.0' });
    expect(await gemini.resolveLoginCommands!()).toEqual([{ authentication: 'host-login', command: [process.execPath, geminiEntry] }]);
    const profileDirectory = join(quotedState, 'profile $with spaces');
    const kimiLogin = await kimi.resolveLoginCommands!();
    expect(formatAgentLoginCommand(kimiLogin, 'native-oauth')).toBeUndefined();
    const command = formatAgentLoginCommand(kimiLogin, 'native-oauth', profileDirectory)!;
    expect(splitCommandLine(command)).toEqual(['env', `KIMI_CODE_HOME=${profileDirectory}`, process.execPath, kimiEntry, 'login']);
    const claudeEntry = (await installer.current(spec('claude')))!.path;
    const codexEntry = (await installer.current(spec('codex')))!.path;
    expect(await claude.resolveLoginCommands!()).toContainEqual({ authentication: 'host-login', command: [process.execPath, claudeEntry, '--cli', 'auth', 'login'] });
    expect(await codex.resolveLoginCommands!()).toContainEqual({ authentication: 'host-login', command: [process.execPath, codexEntry, 'cli', 'login'] });
    expect(splitCommandLine(formatAgentLoginCommand(await claude.resolveLoginCommands!(), 'native-oauth', profileDirectory)!))
      .toEqual(['env', `CLAUDE_CONFIG_DIR=${profileDirectory}`, `HOME=${profileDirectory}/home`, process.execPath, claudeEntry, '--cli', 'auth', 'login']);
  });

  test('serializes global npm changes across different Agent types at the same prefix', async () => {
    const prefix = join(home, 'npm');
    await mkdir(prefix);
    await writeFile(join(home, 'npm-mode'), 'slow');
    const installer = managedInstall(pluginState, { npmClient });
    const results = await Promise.allSettled([
      installer.changeGlobal(spec('gemini'), prefix, '1.0.0'),
      installer.changeGlobal(npmSpec('claude'), prefix, '1.0.0'),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toMatchObject([{ reason: { code: 'AGENT_APP_BUSY' } }]);
  });

  test('refuses to mutate a managed application directory redirected outside plugin state', async () => {
    const target = join(root, 'outside-managed');
    await mkdir(target);
    await mkdir(join(pluginState, 'adapters'));
    await symlink(target, join(pluginState, 'adapters', 'codex'));
    const installer = managedInstall(pluginState, { npmClient });
    await expect(installer.install(npmSpec('codex'))).rejects.toMatchObject({ code: 'ADAPTER_INSTALL_FAILED' });
    expect(await readdir(target)).toEqual([]);
  });

  test('without any adapter every built-in type reports adapter-missing and only the npm kinds are installable', async () => {
    const providers = activated({ searchInstallDirectories: false });
    expect(await provider(providers, 'claude').detect()).toEqual({ status: 'unavailable', reason: 'adapter-missing', installable: true });
    expect(await provider(providers, 'codex').detect()).toEqual({ status: 'unavailable', reason: 'adapter-missing', installable: true });
    expect(await provider(providers, 'gemini').detect()).toEqual({ status: 'unavailable', reason: 'adapter-missing' });
    expect(await provider(providers, 'custom').detect()).toEqual({ status: 'available', version: '0.0.0' });
    // A CLI is never fetched: without its program it is simply missing.
    for (const spec of CLIS) expect(await provider(providers, spec.id).detect(), spec.id).toEqual({ status: 'unavailable', reason: 'adapter-missing' });
    for (const adapter of CATALOG) {
      expect(await rejection(provider(providers, adapter.id).resolveLaunch!({ parameters: {}, environment: empty, signal: fresh() }))).toMatchObject({ code: 'ADAPTER_MISSING', status: 409, message: adapter.missingMessage });
    }
    expect(provider(providers, 'gemini').installProgram).toBeUndefined();
    expect(await provider(providers, 'claude').observeHostLogin!()).toBe('unknown');
    expect(await provider(providers, 'codex').observeNativeLogin!({ stateDirectory: root })).toBe('unknown');
  });

  test('every Provider satisfies the metadata schema and keeps its plans inside the fixed name allowlist', async () => {
    const providers = activated({ searchInstallDirectories: false });
    expect([...providers.keys()].sort()).toEqual(['agy', 'claude', 'codebuddy', 'codex', 'copilot', 'custom', 'dsh', 'gemini', 'grokbuild', 'hermes', 'kimi', 'mcode', 'omp', 'opencode', 'qoder']);
    const allowed = new Set<string>(PROVIDER_LAUNCH_ENVIRONMENT_NAMES);
    for (const candidate of providers.values()) {
      const { id, label, version, authentication, defaultAuthentication, parameters, description, install, login } = candidate;
      expect(providerMetadataSchema.parse({ id, label, version, authentication, defaultAuthentication, parameters, description, install, login }).version).toBe('0.1.0');
      expect(candidate).not.toHaveProperty('launch'); expect(authentication).toContain(defaultAuthentication);
      expect(typeof candidate.detect).toBe('function'); expect(typeof candidate.resolveLaunch).toBe('function');
      for (const [method, plan] of Object.entries(candidate.launchEnvironment ?? {})) {
        expect(authentication).toContain(method);
        const parsed = providerLaunchEnvironmentPlanSchema.parse(structuredClone(plan));
        for (const name of [...Object.keys(parsed.fixed), ...Object.keys(parsed.parameterValues ?? {}), ...parsed.stateDirectoryNames, ...(parsed.credentialName ? [parsed.credentialName] : [])]) expect(allowed.has(name), `${id} ${method} ${name}`).toBe(true);
        expect(parsed.credentialName !== undefined).toBe(method === 'api-key');
      }
      expect(detectionSchema.parse(await candidate.detect())).toEqual(await candidate.detect());
    }
    const claude = provider(providers, 'claude'); const codex = provider(providers, 'codex'); const gemini = provider(providers, 'gemini'); const customProvider = provider(providers, 'custom');
    expect(claude.authentication).toEqual(['api-key', 'native-oauth', 'host-login']); expect(Object.keys(claude.launchEnvironment ?? {}).sort()).toEqual(['api-key', 'host-login', 'native-oauth']);
    expect(claude.launchEnvironment?.['api-key']).toEqual({ fixed: { CLAUDE_AGENT_ACP_PROTOCOL: 'v1', NO_BROWSER: '1' }, stateDirectoryNames: ['CLAUDE_CONFIG_DIR'], homeChildDirectory: 'home', credentialName: 'ANTHROPIC_API_KEY' });
    expect(claude.launchEnvironment?.['host-login']).toEqual({ fixed: { CLAUDE_AGENT_ACP_PROTOCOL: 'v1', NO_BROWSER: '1' }, stateDirectoryNames: [] });
    expect(codex.launchEnvironment?.['api-key']).toEqual({ fixed: {}, stateDirectoryNames: ['CODEX_HOME'], homeChildDirectory: 'home', credentialName: 'OPENAI_API_KEY' });
    expect(gemini.authentication).toEqual(['api-key', 'host-login']); expect(gemini.defaultAuthentication).toBe('host-login');
    expect(gemini.launchEnvironment?.['api-key']).toEqual({ fixed: {}, stateDirectoryNames: [], credentialName: 'GEMINI_API_KEY' });
    expect(claude.install).toEqual({ kind: 'npm', package: '@agentclientprotocol/claude-agent-acp', version: '0.113.0' }); expect(codex.install).toEqual({ kind: 'npm', package: '@agentclientprotocol/codex-acp', version: '2.12.1' });
    expect(gemini.install).toEqual({ kind: 'command', command: 'gemini' });
    expect(claude.login).toEqual([{ authentication: 'host-login', command: ['claude', 'auth', 'login'] }, { authentication: 'native-oauth', command: ['env', 'CLAUDE_CONFIG_DIR={stateDirectory}', 'HOME={stateDirectory}/home', 'claude', 'auth', 'login'] }]);
    expect(codex.login).toEqual([{ authentication: 'host-login', command: ['codex', 'login'] }, { authentication: 'native-oauth', command: ['env', 'CODEX_HOME={stateDirectory}', 'codex', 'login'] }]);
    expect(gemini.login).toEqual([{ authentication: 'host-login', command: ['gemini'] }]);
    for (const candidate of [claude, codex]) { expect(typeof candidate.installProgram).toBe('function'); expect(typeof candidate.observeNativeLogin).toBe('function'); expect(typeof candidate.observeHostLogin).toBe('function'); }
    expect(typeof gemini.observeHostLogin).toBe('function'); expect(gemini.installProgram).toBeUndefined(); expect(gemini.observeNativeLogin).toBeUndefined();
    expect(customProvider.authentication).toEqual(['none']); expect(customProvider.defaultAuthentication).toBe('none');
    expect(customProvider.launchEnvironment).toBeUndefined(); expect(customProvider.installProgram).toBeUndefined(); expect(customProvider.observeHostLogin).toBeUndefined();
    expect(customProvider.parameters.map(parameter => parameter.name)).toEqual(['command', 'args']); expect(customProvider.install).toEqual({ kind: 'command', command: '<command>' });
    // Every CLI type: found on the server only, its default is its first method, and its sign-in commands
    // belong to methods it supports.
    for (const spec of CLIS) {
      const candidate = provider(providers, spec.id);
      expect(candidate.authentication, spec.id).toEqual([...spec.authentication]); expect(candidate.defaultAuthentication).toBe(spec.authentication[0]);
      expect(candidate.install, spec.id).toEqual({ kind: 'command', command: spec.server.command }); expect(candidate.installProgram, spec.id).toBeUndefined();
      expect(candidate.login!.every(entry => candidate.authentication.includes(entry.authentication)), spec.id).toBe(true);
      expect(candidate.launchEnvironment?.['host-login'], spec.id).toEqual(spec.authentication.includes('host-login') ? { fixed: {}, stateDirectoryNames: [] } : undefined);
    }
    // A manual credential reaches a CLI only through the one variable its own documentation names.
    const credentialVariables: Record<string, string> = { agy: 'GEMINI_API_KEY', codebuddy: 'CODEBUDDY_API_KEY', copilot: 'COPILOT_GITHUB_TOKEN', dsh: 'DEEPSEEK_API_KEY', grokbuild: 'XAI_API_KEY', qoder: 'QODER_PERSONAL_ACCESS_TOKEN' };
    for (const spec of CLIS) expect(provider(providers, spec.id).launchEnvironment?.['api-key'], spec.id).toEqual(credentialVariables[spec.id] ? {
      fixed: {}, stateDirectoryNames: [], credentialName: credentialVariables[spec.id],
      ...(spec.id === 'codebuddy' ? { parameterValues: {
        CODEBUDDY_BASE_URL: { parameter: 'baseUrl', value: 'parameter' },
        CODEBUDDY_CONFIG_DIR: { parameter: 'baseUrl', value: 'state-directory' },
      } } : {}),
    } : undefined);
    // Only Kimi moves its whole state directory, so only Kimi signs in inside a Profile of its own.
    const isolated = CLIS.filter(spec => provider(providers, spec.id).launchEnvironment?.['native-oauth'] !== undefined);
    expect(isolated.map(spec => spec.id)).toEqual(['kimi']);
    expect(provider(providers, 'kimi').launchEnvironment?.['native-oauth']).toEqual({ fixed: {}, stateDirectoryNames: ['KIMI_CODE_HOME'] });
    expect(provider(providers, 'kimi').login).toEqual([{ authentication: 'host-login', command: ['kimi', 'login'] }, { authentication: 'native-oauth', command: ['env', 'KIMI_CODE_HOME={stateDirectory}', 'kimi', 'login'] }]);
    for (const spec of CLIS.filter(candidate => !isolated.includes(candidate))) expect(provider(providers, spec.id).observeNativeLogin, spec.id).toBeUndefined();
  });

  test('an explicit command wins: its script runs on the Host Node and detection reports its version', async () => {
    const claude = await writeDouble('claude-agent-acp', { version: '0.113.0', status: 'claude' });
    const providers = activated({ searchInstallDirectories: false, commands: { claude: `${claude} --extra "two words"`, codex: `"${join(root, 'missing.mjs')}"`, gemini: '"unbalanced' } });
    const candidate = provider(providers, 'claude');
    expect(await candidate.resolveLaunch!({ parameters: {}, environment: empty, signal: fresh() })).toEqual({ executable: process.execPath, arguments: [await realpath(claude), '--extra', 'two words'], protocol: 'acp-stdio' });
    expect(await candidate.detect()).toEqual({ status: 'available', version: '0.113.0' });
    expect((await calls(state, 'claude-agent-acp')).at(-1)?.argv).toEqual(['--extra', 'two words', '--version']);
    expect(await rejection(candidate.resolveLaunch!({ parameters: {}, environment: empty, signal: AbortSignal.abort() }))).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', status: 409 });
    await expect(candidate.resolveLaunch!({ parameters: { model: 'x' }, environment: empty, signal: fresh() })).rejects.toThrow(/no launch parameters/);
    expect(() => candidate.parseParameters({ model: 'x' })).toThrow(/no launch parameters/); expect(candidate.parseParameters({})).toEqual({});
    // An explicit command that resolves to nothing is ignored: discovery continues elsewhere.
    expect(await provider(providers, 'codex').detect()).toEqual({ status: 'unavailable', reason: 'adapter-missing', installable: true });
  });

  test("an npm adapter on PATH or in an install directory counts only as the pinned package's own script", async () => {
    const providers = activated({ searchInstallDirectories: true });
    // A shell shim with the right name, and a foreign package's script: neither qualifies.
    const foreign = join(root, 'foreign'); await mkdir(join(foreign, 'dist'), { recursive: true });
    await writeFile(join(foreign, 'package.json'), JSON.stringify({ name: 'some-other-package', version: '1.0.0' })); await writeFile(join(foreign, 'dist', 'index.js'), 'process.exit(0)');
    await writeFile(join(bin, 'codex-acp'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }); await symlink(join(foreign, 'dist', 'index.js'), join(bin, 'claude-agent-acp'));
    expect(await provider(providers, 'codex').detect()).toEqual({ status: 'unavailable', reason: 'adapter-missing', installable: true });
    expect(await provider(providers, 'claude').detect()).toEqual({ status: 'unavailable', reason: 'adapter-missing', installable: true });
    await rm(join(bin, 'codex-acp')); await rm(join(bin, 'claude-agent-acp'));
    // The real layout: a bin link inside an install directory (not on PATH) to the package's entry.
    const pinned = { name: '@agentclientprotocol/codex-acp', version: '2.12.1' };
    const entry = await plant(join(home, '.npm-global'), pinned, await readFile(await writeDouble('codex-acp', { version: '@agentclientprotocol/codex-acp 2.12.1', status: 'codex' })));
    await mkdir(join(home, '.npm-global', 'bin'), { recursive: true }); await symlink(entry, join(home, '.npm-global', 'bin', 'codex-acp'));
    const codex = provider(providers, 'codex');
    expect(await codex.detect()).toEqual({ status: 'available', version: '2.12.1' });
    expect(await codex.resolveLaunch!({ parameters: {}, environment: controlled(), signal: fresh() })).toEqual({ executable: process.execPath, arguments: [await realpath(entry)], protocol: 'acp-stdio' });
    // A bare name in an explicit command resolves through the same directories.
    const bare = activated({ searchInstallDirectories: true, commands: { codex: 'codex-acp --trace' } });
    expect(await provider(bare, 'codex').resolveLaunch!({ parameters: {}, environment: controlled(), signal: fresh() })).toEqual({ executable: process.execPath, arguments: [await realpath(entry), '--trace'], protocol: 'acp-stdio' });
    // The managed install outranks whatever PATH has, and installing a present release runs nothing.
    const managedEntry = await plant(join(pluginState, 'adapters', 'codex', '2.12.1'), pinned, await readFile(join(root, 'codex-acp.mjs')));
    expect(await codex.resolveLaunch!({ parameters: {}, environment: controlled(), signal: fresh() })).toEqual({ executable: process.execPath, arguments: [managedEntry], protocol: 'acp-stdio' });
    await codex.installProgram!({ signal: fresh() }); expect(await exists(join(home, 'npm-calls.jsonl'))).toBe(false);
  });

  test('an explicit command wins over a managed release: its script and arguments are used', async () => {
    await plant(join(pluginState, 'adapters', 'codex', '2.12.1'), { name: '@agentclientprotocol/codex-acp', version: '2.12.1' }, await readFile(await writeDouble('codex-managed', { version: '@agentclientprotocol/codex-acp 2.12.1', status: 'codex' })));
    const explicit = await writeDouble('codex-explicit', { version: '@agentclientprotocol/codex-acp 3.4.5', status: 'codex' });
    const providers = activated({ searchInstallDirectories: false, commands: { codex: `"${explicit}" --trace "two words"` } });
    const codex = provider(providers, 'codex');
    expect(await codex.resolveLaunch!({ parameters: {}, environment: empty, signal: fresh() })).toEqual({ executable: process.execPath, arguments: [await realpath(explicit), '--trace', 'two words'], protocol: 'acp-stdio' });
    expect(await codex.detect()).toEqual({ status: 'available', version: '3.4.5' });
    expect((await calls(state, 'codex-explicit')).at(-1)?.argv).toEqual(['--trace', 'two words', '--version']);
    expect(await calls(state, 'codex-managed')).toEqual([]);
  });

  test('an explicit command wins over another qualified candidate on PATH and in the install directories', async () => {
    // The npm kind: the pinned package's own script sits on PATH and in an install directory,
    // yet the explicit command names a different file and that file is the one used.
    const pinned = { name: '@agentclientprotocol/codex-acp', version: '2.12.1' };
    const entry = await plant(join(home, '.npm-global'), pinned, await readFile(await writeDouble('codex-path', { version: '@agentclientprotocol/codex-acp 2.12.1', status: 'codex' })));
    await mkdir(join(home, '.npm-global', 'bin'), { recursive: true }); await symlink(entry, join(home, '.npm-global', 'bin', 'codex-acp')); await symlink(entry, join(bin, 'codex-acp'));
    const explicit = await writeDouble('codex-explicit', { version: '@agentclientprotocol/codex-acp 3.4.5', status: 'codex' });
    const providers = activated({ searchInstallDirectories: true, commands: { codex: `"${explicit}" --mine` } });
    const codex = provider(providers, 'codex');
    expect(await codex.resolveLaunch!({ parameters: {}, environment: controlled(), signal: fresh() })).toEqual({ executable: process.execPath, arguments: [await realpath(explicit), '--mine'], protocol: 'acp-stdio' });
    expect(await codex.detect()).toEqual({ status: 'available', version: '3.4.5' });
    expect((await calls(state, 'codex-explicit')).at(-1)?.argv).toEqual(['--mine', '--version']);
    expect(await calls(state, 'codex-path')).toEqual([]);
    // The command kind: `gemini` on PATH and the explicit command are two different executables.
    await writeFile(join(bin, 'gemini'), geminiDouble(state), { mode: 0o755 });
    const explicitGemini = join(root, 'gemini-explicit'); await writeFile(explicitGemini, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${join(state, 'gemini-explicit-calls.txt')}\ncase " $* " in *" --version "*) echo 3.4.5; exit 0;; esac\nexit 2\n`, { mode: 0o755 });
    const gemini = provider(activated({ searchInstallDirectories: true, commands: { gemini: `"${explicitGemini}" --mine` } }), 'gemini');
    expect(await gemini.resolveLaunch!({ parameters: {}, environment: controlled(), signal: fresh() })).toEqual({ executable: await realpath(explicitGemini), arguments: ['--mine', '--experimental-acp'], protocol: 'acp-stdio' });
    expect(await gemini.detect()).toEqual({ status: 'available', version: '3.4.5' });
    expect((await readFile(join(state, 'gemini-explicit-calls.txt'), 'utf8')).trim().split('\n')).toEqual(['--version']);
    expect(await exists(join(state, 'gemini-calls.txt'))).toBe(false);
  });

  test('an unresolvable explicit command falls through to the managed release and then to the PATH candidate', async () => {
    const managed = await plant(join(pluginState, 'adapters', 'codex', '2.12.1'), { name: '@agentclientprotocol/codex-acp', version: '2.12.1' }, await readFile(await writeDouble('codex-managed', { version: '@agentclientprotocol/codex-acp 2.12.1', status: 'codex' })));
    const codex = provider(activated({ searchInstallDirectories: false, commands: { codex: `"${join(root, 'missing.mjs')}" --trace` } }), 'codex');
    // The managed entry is taken with no arguments: the override arguments do not leak into it.
    expect(await codex.resolveLaunch!({ parameters: {}, environment: controlled(), signal: fresh() })).toEqual({ executable: process.execPath, arguments: [managed], protocol: 'acp-stdio' });
    expect(await codex.detect()).toEqual({ status: 'available', version: '2.12.1' });
    // Without a managed release either, the candidate on PATH is used.
    const entry = await plant(home, { name: '@agentclientprotocol/codex-acp', version: '2.12.1' }, await readFile(await writeDouble('codex-path', { version: '@agentclientprotocol/codex-acp 4.5.6', status: 'codex' })));
    await symlink(entry, join(bin, 'codex-acp'));
    await rm(join(pluginState, 'adapters'), { recursive: true, force: true });
    expect(await codex.resolveLaunch!({ parameters: {}, environment: controlled(), signal: fresh() })).toEqual({ executable: process.execPath, arguments: [await realpath(entry)], protocol: 'acp-stdio' });
    expect(await codex.detect()).toEqual({ status: 'available', version: '4.5.6' });
  });

  test('Gemini CLI runs as found with its ACP flag, while its version is asked without it', async () => {
    const providers = activated({ searchInstallDirectories: false });
    const gemini = join(bin, 'gemini'); await writeFile(gemini, geminiDouble(state), { mode: 0o755 });
    const candidate = provider(providers, 'gemini');
    expect(await candidate.detect()).toEqual({ status: 'available', version: '0.27.3' });
    expect(await candidate.resolveLaunch!({ parameters: {}, environment: { PATH: bin, HOME: '' }, signal: fresh() })).toEqual({ executable: await realpath(gemini), arguments: ['--experimental-acp'], protocol: 'acp-stdio' });
    expect((await readFile(join(state, 'gemini-calls.txt'), 'utf8')).trim().split('\n')).toEqual(['--version']);
    await chmod(gemini, 0o644);
    expect(await candidate.detect()).toEqual({ status: 'unavailable', reason: 'adapter-missing' });
    await chmod(gemini, 0o755);
    const overridden = activated({ searchInstallDirectories: false, commands: { gemini: 'gemini --debug' } });
    expect(await provider(overridden, 'gemini').resolveLaunch!({ parameters: {}, environment: { PATH: bin, HOME: '' }, signal: fresh() })).toEqual({ executable: await realpath(gemini), arguments: ['--debug', '--experimental-acp'], protocol: 'acp-stdio' });
  });

  test('every CLI Agent type starts its program with its ACP arguments and asks the version without them', async () => {
    const providers = activated({ searchInstallDirectories: false });
    for (const [index, spec] of CLIS.entries()) {
      const program = join(bin, spec.server.command);
      // Every other CLI prints its version on stderr: both streams answer the probe.
      await writeFile(program, cliDouble(spec.id, '1.2.3', state, index % 2 === 1 ? 'stderr' : 'stdout'), { mode: 0o755 });
      const candidate = provider(providers, spec.id);
      expect(await candidate.detect(), spec.id).toEqual({ status: 'available', version: '1.2.3' });
      expect(await candidate.resolveLaunch!({ parameters: {}, environment: controlled(), signal: fresh() }), spec.id).toEqual({ executable: await realpath(program), arguments: [...spec.server.arguments], protocol: 'acp-stdio' });
      // The ACP arguments never reach the version probe: it is asked of the program alone.
      expect((await readFile(join(state, `${spec.id}-calls.txt`), 'utf8')).trim().split('\n'), spec.id).toEqual(['--version']);
      await rm(program);
    }
  });

  test('an explicit command of a CLI Agent type names another program, and its arguments lead the ACP ones', async () => {
    const spec = CLIS[0]!; const program = join(root, 'explicit-agent');
    await writeFile(program, cliDouble('explicit', '3.4.5', state), { mode: 0o755 });
    const candidate = provider(activated({ searchInstallDirectories: false, commands: { [spec.id]: `"${program}" --debug "two words"` } }), spec.id);
    expect(await candidate.detect()).toEqual({ status: 'available', version: '3.4.5' });
    expect(await candidate.resolveLaunch!({ parameters: {}, environment: empty, signal: fresh() })).toEqual({ executable: await realpath(program), arguments: ['--debug', 'two words', ...spec.server.arguments], protocol: 'acp-stdio' });
    expect((await readFile(join(state, 'explicit-calls.txt'), 'utf8')).trim().split('\n')).toEqual(['--version']);
  });

  test("a CLI that keeps its login in files is observed by their names, in the account's home and in a Profile's own directory", async () => {
    const providers = activated({ searchInstallDirectories: false });
    const observed = CLIS.filter(spec => spec.loginState !== undefined && spec.loginState.kind !== 'status');
    // A CLI whose login this Plugin cannot look at is never asked, and so never held back by it.
    for (const spec of CLIS.filter(candidate => !observed.includes(candidate))) expect(provider(providers, spec.id).observeHostLogin, spec.id).toBeUndefined();
    for (const spec of observed) {
      const login = spec.loginState!; if (login.kind === 'status') throw new Error('a status command is not a file observation');
      const candidate = provider(providers, spec.id);
      // In the account's home the observation reads under the CLI's data directory.
      const account = join(home, spec.dataDirectory!.home, login.directory);
      expect(await candidate.observeHostLogin!(), spec.id).toBe('absent');
      await mkdir(account, { recursive: true }); await mkdir(join(account, 'mcp')); await writeFile(join(account, 'notes.txt'), 'x');
      // Entries that are not login files leave the account signed out; contents are never read.
      expect(await candidate.observeHostLogin!(), spec.id).toBe('absent');
      for (const name of login.kind === 'files' ? login.files : ['provider.json']) { await mkdir(dirname(join(account, name)), { recursive: true }); await writeFile(join(account, name), 'never read'); }
      expect(await candidate.observeHostLogin!(), spec.id).toBe('observed');
      await rm(account, { recursive: true, force: true });
    }
    // Kimi alone moves its whole state: the same observation reads the Profile's directory itself.
    const candidate = provider(providers, 'kimi');
    const directory = join(root, 'profile-state'); await mkdir(directory, { recursive: true, mode: 0o700 });
    expect(await candidate.observeNativeLogin!({ stateDirectory: directory })).toBe('absent');
    await mkdir(join(directory, 'credentials', 'mcp'), { recursive: true });
    expect(await candidate.observeNativeLogin!({ stateDirectory: directory })).toBe('absent');
    await writeFile(join(directory, 'credentials', 'kimi-code.json'), '{}');
    expect(await candidate.observeNativeLogin!({ stateDirectory: directory })).toBe('observed');
    expect(await candidate.observeNativeLogin!({ stateDirectory: join(root, 'absent-state') })).toBe('absent');
  });

  test('CodeBuddy observes the login file the CLI keeps in its platform data directory', async () => {
    const codebuddy = provider(activated({ searchInstallDirectories: false }), 'codebuddy');
    const platformDirectory = process.platform === 'darwin' ? 'Library/Application Support'
      : process.platform === 'win32' ? 'AppData/Local' : '.local/share';
    const marker = 'CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info';
    const login = join(home, platformDirectory, marker);

    expect(await codebuddy.observeHostLogin!()).toBe('absent');
    await mkdir(dirname(login), { recursive: true });
    await writeFile(login, 'never read');
    try {
      expect(await codebuddy.observeHostLogin!()).toBe('observed');
    } finally {
      await rm(login);
    }
  });

  test('CodeBuddy advertises its interactive re-login action alongside the normal executable', async () => {
    const executable = join(bin, 'codebuddy');
    await writeFile(executable, cliDouble('codebuddy', '1.2.3', state), { mode: 0o755 });
    const codebuddy = provider(activated({ searchInstallDirectories: false }), 'codebuddy');
    const login = [{ authentication: 'host-login', command: [await realpath(executable)], reauthenticate: '/login' }];
    expect(await codebuddy.resolveLoginCommands!()).toEqual(login);
    expect(providerLoginSchema.parse(login)).toEqual(login);
    expect(providerLoginSchema.safeParse([{ ...login[0], reauthenticate: '/logout\r/login' }]).success).toBe(false);
    expect(splitCommandLine(formatAgentLoginCommand(codebuddy.login, 'host-login')!)).toEqual(['codebuddy']);
    expect(splitCommandLine(formatAgentLoginCommand(await codebuddy.resolveLoginCommands!(), 'host-login')!)).toEqual([await realpath(executable)]);
    const configured = provider(activated({
      searchInstallDirectories: false, commands: { codebuddy: `"${executable}" --header x-test:private-argv` },
    }), 'codebuddy');
    expect(await configured.resolveLoginCommands!()).toEqual(login);
    expect(configured.login).toEqual([{ authentication: 'host-login', command: ['codebuddy'], reauthenticate: '/login' }]);

    const wrapper = join(bin, 'team-launcher');
    await writeFile(wrapper, cliDouble('codebuddy', '1.2.3', state), { mode: 0o755 });
    const wrapped = provider(activated({
      searchInstallDirectories: false, commands: { codebuddy: `"${wrapper}" --header x-test:private-argv` },
    }), 'codebuddy');
    expect(await wrapped.resolveLoginCommands!()).toEqual([{ authentication: 'host-login', command: [], reauthenticate: '/login' }]);
  });

  test("login state is read through each adapter's own status command, in the Profile directory and in the account's home", async () => {
    const claude = await writeDouble('claude-agent-acp', { version: '0.113.0', status: 'claude' }); const codex = await writeDouble('codex-acp', { version: '@agentclientprotocol/codex-acp 2.12.1', status: 'codex' });
    const providers = activated({ searchInstallDirectories: false, commands: { claude, codex } });
    const claudeProvider = provider(providers, 'claude'); const codexProvider = provider(providers, 'codex');
    expect(await claudeProvider.observeHostLogin!()).toBe('absent'); expect(await codexProvider.observeHostLogin!()).toBe('absent'); expect(await provider(providers, 'gemini').observeHostLogin!()).toBe('absent');
    const directory = join(root, 'profile-state'); await mkdir(directory, { recursive: true });
    expect(await claudeProvider.observeNativeLogin!({ stateDirectory: directory })).toBe('absent'); expect(await codexProvider.observeNativeLogin!({ stateDirectory: directory })).toBe('absent');
    await writeFile(join(directory, 'login-claude.json'), JSON.stringify({ loggedIn: true })); await writeFile(join(directory, 'login-codex.json'), JSON.stringify({ loggedIn: true }));
    expect(await claudeProvider.observeNativeLogin!({ stateDirectory: directory })).toBe('observed'); expect(await codexProvider.observeNativeLogin!({ stateDirectory: directory })).toBe('observed');
    // Native state is asked under a minimal environment that names only the Profile's own directory.
    const native = (await calls(state, 'claude-agent-acp')).at(-1)!;
    expect(native).toMatchObject({ configDir: directory, home: directory, codexHome: null }); expect(native.environment).toEqual(['CLAUDE_AGENT_ACP_PROTOCOL', 'CLAUDE_CONFIG_DIR', 'HOME', 'LANG', 'NO_BROWSER', 'PATH', ...systemNames].sort());
    expect((await calls(state, 'codex-acp')).at(-1)).toMatchObject({ codexHome: directory, home: directory, configDir: null });
    // The account's own login is asked under the account's own home, never under a Profile directory.
    await writeFile(join(state, 'login-claude.json'), JSON.stringify({ loggedIn: true })); await writeFile(join(state, 'login-codex.json'), JSON.stringify({ loggedIn: true }));
    expect(await claudeProvider.observeHostLogin!()).toBe('observed'); expect(await codexProvider.observeHostLogin!()).toBe('observed');
    const host = (await calls(state, 'claude-agent-acp')).at(-1)!;
    expect(host).toMatchObject({ home, configDir: null }); expect(host.environment).toEqual(['CLAUDE_AGENT_ACP_PROTOCOL', 'HOME', 'NO_BROWSER', 'PATH', ...systemNames].sort());
    expect((await calls(state, 'codex-acp')).at(-1)).toMatchObject({ home, codexHome: null });
    // Gemini: only the names of its login files are looked at; settings alone are not a login.
    await mkdir(join(home, '.gemini'), { recursive: true }); await writeFile(join(home, '.gemini', 'google_accounts.json'), '{"active":"someone@example.com"}');
    expect(await provider(providers, 'gemini').observeHostLogin!()).toBe('observed');
    await writeFile(join(home, '.gemini', 'settings.json'), '{}'); await rm(join(home, '.gemini', 'google_accounts.json'));
    expect(await provider(providers, 'gemini').observeHostLogin!()).toBe('absent');
  });

  test('the custom type runs a script on the Host Node or an executable as it is, and refuses what it cannot find', async () => {
    const script = await writeDouble('custom-acp', { version: '1.0.0', status: 'none' });
    const customProvider = provider(activated({ searchInstallDirectories: false }), 'custom');
    expect(customProvider.parseParameters({ command: `  ${script}  `, args: '  ' })).toEqual({ command: script });
    expect(customProvider.parseParameters({ command: script, args: ' --flag "two words" ' })).toEqual({ command: script, args: ' --flag "two words" ' });
    for (const invalid of [{}, { command: '' }, { command: '   ' }, { command: 5 }, { command: 'a', extra: true }, { command: 'a', args: 5 }, { command: 'a', args: '"unterminated' }, { command: 'a', args: 'x'.repeat(2001) }, { command: 'x'.repeat(501) }, { command: 'a\0b' }]) {
      expect(() => customProvider.parseParameters(invalid as AgentParameters), JSON.stringify(invalid)).toThrow();
    }
    expect(await customProvider.resolveLaunch!({ parameters: { command: script, args: '--flag "two words" --name=a\\ b' }, environment: empty, signal: fresh() })).toEqual({ executable: process.execPath, arguments: [await realpath(script), '--flag', 'two words', '--name=a b'], protocol: 'acp-stdio' });
    const shellTool = join(bin, 'my-acp'); await writeFile(shellTool, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect(await customProvider.resolveLaunch!({ parameters: { command: 'my-acp', args: '-x' }, environment: { PATH: bin, HOME: '' }, signal: fresh() })).toEqual({ executable: await realpath(shellTool), arguments: ['-x'], protocol: 'acp-stdio' });
    expect(await customProvider.resolveLaunch!({ parameters: { command: shellTool }, environment: {}, signal: fresh() })).toEqual({ executable: await realpath(shellTool), arguments: [], protocol: 'acp-stdio' });
    for (const command of ['no-such-acp-command', join(root, 'absent.mjs'), './relative.mjs', 'dir/../x']) {
      expect(await rejection(customProvider.resolveLaunch!({ parameters: { command }, environment: empty, signal: fresh() })), command).toMatchObject({ code: 'CUSTOM_COMMAND_UNAVAILABLE', status: 409 });
    }
    const locked = join(root, 'locked-tool'); await writeFile(locked, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
    expect(await rejection(customProvider.resolveLaunch!({ parameters: { command: locked }, environment: empty, signal: fresh() }))).toMatchObject({ code: 'CUSTOM_COMMAND_UNAVAILABLE', status: 409 });
    const directory = join(root, 'a-directory'); await mkdir(directory);
    expect(await rejection(customProvider.resolveLaunch!({ parameters: { command: directory }, environment: empty, signal: fresh() }))).toMatchObject({ code: 'CUSTOM_COMMAND_UNAVAILABLE', status: 409 });
    expect(await customProvider.detect()).toEqual({ status: 'available', version: '0.0.0' });
  });

  test('a custom bare name is found on PATH only, while the adapters keep the install directories', async () => {
    const localBin = join(home, '.local', 'bin'); await mkdir(localBin, { recursive: true });
    // A name unique enough that no real install directory of this machine owns it.
    const bare = 'local-bin-only-acp-tool';
    const tool = join(localBin, bare); await writeFile(tool, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    // Default configuration: the custom type resolves a bare name on PATH alone, and still takes the absolute path.
    const customProvider = provider(activated({}), 'custom');
    expect(await rejection(customProvider.resolveLaunch!({ parameters: { command: bare }, environment: controlled(), signal: fresh() })), bare).toMatchObject({ code: 'CUSTOM_COMMAND_UNAVAILABLE', status: 409 });
    expect(await customProvider.resolveLaunch!({ parameters: { command: tool }, environment: controlled(), signal: fresh() })).toEqual({ executable: await realpath(tool), arguments: [], protocol: 'acp-stdio' });
    // The same layout keeps the Adapters' install-directory search: a bare name resolves for them.
    const adapter = 'local-bin-only-acp-adapter';
    await writeFile(join(localBin, adapter), geminiDouble(state), { mode: 0o755 });
    const gemini = provider(activated({ commands: { gemini: adapter } }), 'gemini');
    expect(await gemini.resolveLaunch!({ parameters: {}, environment: controlled(), signal: fresh() })).toEqual({ executable: await realpath(join(localBin, adapter)), arguments: ['--experimental-acp'], protocol: 'acp-stdio' });
    // With the install directories off, the custom bare name is refused all the same.
    const withoutDirectories = provider(activated({ searchInstallDirectories: false }), 'custom');
    expect(await rejection(withoutDirectories.resolveLaunch!({ parameters: { command: bare }, environment: controlled(), signal: fresh() }))).toMatchObject({ code: 'CUSTOM_COMMAND_UNAVAILABLE', status: 409 });
  });

  test('a refused Provider stays unregistered without taking the others down, and disposal unregisters all', () => {
    const refused = context(pluginState, { refuse: id => id === 'custom' ? new AorkError('PROVIDER_CONFLICT', 'taken', 409) : undefined });
    activate(refused.context); expect([...refused.providers.keys()].sort()).toEqual(EVERY_ID.filter(id => id !== 'custom'));
    refused.dispose(); expect(refused.providers.size).toBe(0);
    expect(() => activate(context(pluginState, { refuse: () => new TypeError('registry broken') }).context)).toThrow(/registry broken/);
    const healthy = context(pluginState, { config: { searchInstallDirectories: false } }); activate(healthy.context); expect(healthy.providers.size).toBe(EVERY_ID.length); healthy.dispose(); expect(healthy.providers.size).toBe(0);
  });
});

interface Execution { state: string; runId: string; detectedVersion?: string; agentVersion?: string; agentName?: string }
interface HostFixture {
  readonly directory: string; readonly state: string; readonly dataDir: string; readonly home: string; readonly claudeEntry: string; readonly codexEntry: string; readonly customEntry: string; readonly cliProgram: string;
  readonly command: (name: string, payload: unknown, commandId?: string) => Promise<Response>;
  readonly overview: () => Promise<{ providers: Array<{ id: string; detection: unknown }>; profiles: Array<{ profile: { id: string; stateDirectory: string }; availability: string; reason: string | null; credentialStatus: string }> }>;
  createSession(profileId: string): Promise<{ session: { id: string }; workspace: { id: string; directory: string } }>;
  readySession(profileId: string): Promise<{ workspace: { id: string; directory: string }; execution: Execution }>;
  close(): Promise<void>;
}

/** A real Host whose discovery sees only what this fixture provides: an empty login-shell PATH
 * and home, the explicit commands it hands to `configure`, and the managed directory under the
 * data dir. */
async function hostFixture(configure?: (paths: { claudeEntry: string; codexEntry: string; customEntry: string; cliProgram: string }) => Record<string, string>): Promise<HostFixture> {
  const directory = await mkdtemp(join(tmpdir(), 'aork-providers-acp-'));
  const distributionDir = join(directory, 'distribution'); await cp('dist', distributionDir, { recursive: true });
  const state = join(directory, 'state'); const home = join(directory, 'home'); const loginBin = join(directory, 'login-bin');
  for (const folder of [state, home, loginBin]) await mkdir(folder, { recursive: true });
  const claudeEntry = join(directory, 'claude-agent-acp.mjs'); await writeFile(claudeEntry, adapterDouble({ name: 'claude-agent-acp', version: '0.113.0', status: 'claude', state }));
  const codexEntry = join(directory, 'codex-acp.mjs'); await writeFile(codexEntry, adapterDouble({ name: 'codex-acp', version: '@agentclientprotocol/codex-acp 2.12.1', status: 'codex', state }));
  const customEntry = join(directory, 'custom-acp.mjs'); await writeFile(customEntry, adapterDouble({ name: 'custom-acp', version: '1.0.0', status: 'none', state }));
  // A CLI Agent type double: an executable the Plugin takes through an explicit command, standing in for `grok`.
  const cliProgram = join(directory, 'grok');
  await writeFile(cliProgram, `#!${process.execPath}\n${cliAdapterDouble('grok', '1.2.3', state)}`, { mode: 0o755 });
  vi.stubEnv('SHELL', join(directory, 'login-shell.sh'));
  await controlledShell(process.env.SHELL!, loginBin, home);
  const masterKeyFile = join(directory, 'master.key'); await writeFile(masterKeyFile, randomBytes(32), { mode: 0o600 });
  const profile = JSON.parse(await readFile('profiles/personal-server.json', 'utf8'));
  vi.stubEnv('AORK_CC_SWITCH_DEPENDENCY', join(directory, 'missing-cc-switch'));
  const commands = configure?.({ claudeEntry, codexEntry, customEntry, cliProgram });
  profile.plugins.find((plugin: { id: string }) => plugin.id === 'providers-acp').config = { searchInstallDirectories: false, ...(commands ? { commands } : {}) };
  profile.plugins.find((plugin: { id: string }) => plugin.id === 'agent-profiles').config = { masterKeyFile };
  const dataDir = join(directory, 'data');
  await maintainProfile({ dataDir, distributionDir, profile });
  const host = await startHost({ dataDir, distributionDir, port: 0, insecureLoopback: true });
  let closed = false;
  const close = async () => { if (closed) return; closed = true; try { await host.close(); } finally { await rm(directory, { recursive: true, force: true }); } };
  const exchange = await fetch(host.accessUrl!, { redirect: 'manual' }); const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!;
  const bootstrap = await (await fetch(`${host.url}/api/bootstrap`, { headers: { Cookie: cookie } })).json() as Bootstrap;
  expect(bootstrap.diagnostics).toEqual([]);
  const command = (name: string, payload: unknown, commandId: string = crypto.randomUUID()) => fetch(`${host.url}/api/commands/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: host.url, Cookie: cookie, 'X-Aork-CSRF': bootstrap.access.csrfToken! }, body: JSON.stringify({ apiVersion: 1, commandVersion: 1, commandId, pluginGraphHash: bootstrap.pluginGraphHash, payload }) });
  const query = async (name: string) => (await (await fetch(`${host.url}/api/queries/${name}`, { headers: { Cookie: cookie } })).json()) as any;
  const overview = async () => await query('agents.overview') as { providers: Array<{ id: string; detection: unknown }>; profiles: Array<{ profile: { id: string; stateDirectory: string }; availability: string; reason: string | null; credentialStatus: string }> };
  async function createSession(profileId: string) {
    const workspaceDirectory = join(directory, `workspace-${crypto.randomUUID()}`); await mkdir(workspaceDirectory, { recursive: true });
    const workspace = (await (await command('workspace.create', { workspace: { name: 'Notes', directory: workspaceDirectory } })).json()).result as { id: string };
    const session = (await (await command('sessions.create', { name: 'ACP conversation', workspaceId: workspace.id, profileId })).json()).result as { id: string };
    return { session, workspace: { id: workspace.id, directory: workspaceDirectory } };
  }
  async function readySession(profileId: string) {
    const { session, workspace } = await createSession(profileId);
    expect((await command('sessions.startRun', { sessionId: session.id })).status).toBe(200);
    const value = await waitUntil(async () => await query('sessions.overview') as { sessions: Array<{ session: { id: string }; execution?: Execution }> }, value => {
      const entry = value.sessions.find(candidate => candidate.session.id === session.id);
      // A Run that settles before it is ready failed outright, and the failure is the finding.
      if (entry?.execution?.state === 'stopped' || entry?.execution?.state === 'unknown') throw new Error(`Run settled: ${JSON.stringify(entry.execution)}`);
      return entry?.execution?.state === 'ready';
    });
    return { workspace, execution: value.sessions.find(candidate => candidate.session.id === session.id)!.execution! };
  }
  return { directory, state, dataDir: host.dataDir, home, claudeEntry, codexEntry, customEntry, cliProgram, command, overview, createSession, readySession, close };
}

// Two full-profile boots; each block shares one Host.
describe('Host: providers-acp without explicit commands', () => {
  let f: HostFixture;
  beforeAll(async () => { f = await hostFixture(); }, 60_000);
  afterAll(async () => { vi.unstubAllEnvs(); await f.close(); });

  test('(a) every built-in type reports adapter-missing; only the npm kinds are installable and the custom type needs no program', async () => {
    const overview = await f.overview();
    // Listed by id, the whole catalogue is there.
    expect(overview.providers.map(candidate => candidate.id)).toEqual([...EVERY_ID]);
    expect(overview.providers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'claude', version: '0.1.0', authentication: ['api-key', 'native-oauth', 'host-login'], defaultAuthentication: 'host-login', install: { kind: 'npm', package: '@agentclientprotocol/claude-agent-acp', version: '0.113.0' }, detection: { status: 'unavailable', reason: 'adapter-missing', installable: true } }),
      expect.objectContaining({ id: 'codex', install: { kind: 'npm', package: '@agentclientprotocol/codex-acp', version: '2.12.1' }, detection: { status: 'unavailable', reason: 'adapter-missing', installable: true } }),
      expect.objectContaining({ id: 'custom', authentication: ['none'], install: { kind: 'command', command: '<command>' }, parameters: [{ name: 'command', label: 'ACP 命令', type: 'string' }, { name: 'args', label: '参数（可选，空格分隔）', type: 'string' }], detection: { status: 'available', version: '0.0.0' } }),
      expect.objectContaining({ id: 'gemini', authentication: ['api-key', 'host-login'], install: { kind: 'command', command: 'gemini' }, login: [{ authentication: 'host-login', command: ['gemini'] }], detection: { status: 'unavailable', reason: 'adapter-missing' } }),
    ]));
    // Every CLI type is only ever found on the server: missing, and not installable.
    for (const spec of CLIS) {
      const candidate = overview.providers.find(entry => entry.id === spec.id)!;
      expect(candidate, spec.id).toMatchObject({ version: '0.1.0', authentication: [...spec.authentication], defaultAuthentication: spec.authentication[0], install: { kind: 'command', command: spec.server.command }, detection: { status: 'unavailable', reason: 'adapter-missing' } });
      expect(candidate.detection, spec.id).not.toHaveProperty('installable');
    }
    expect(overview.providers.find(candidate => candidate.id === 'gemini')!.detection).not.toHaveProperty('installable');
  }, 30_000);

  test('(e) installAdapter is a clean no-op for a release the managed directory already holds, and Runs then launch that release', async () => {
    // A release tree at the managed path, exactly as `npm install --global --prefix` lays it out.
    const entry = await plant(join(f.dataDir, 'plugin-state', 'providers-acp', 'adapters', 'claude', '0.113.0'), { name: '@agentclientprotocol/claude-agent-acp', version: '0.113.0' }, await readFile(f.claudeEntry));
    const installed = await f.command('agents.installAdapter', { providerId: 'claude' });
    expect(installed.status).toBe(200);
    // A plain command answers with its value directly; only durable commands wrap a receipt.
    expect(await installed.json()).toEqual(expect.objectContaining({ id: 'claude', detection: { status: 'available', version: '0.113.0' } }));
    // Nothing can be fetched for a program that is only ever found on the host.
    const unsupported = await f.command('agents.installAdapter', { providerId: 'gemini' });
    expect(unsupported.status).toBe(409); expect(await unsupported.json()).toMatchObject({ error: { code: 'ADAPTER_INSTALL_UNSUPPORTED' } });
    // The managed release is what a host-login Run launches.
    await writeFile(join(f.state, 'login-claude.json'), JSON.stringify({ loggedIn: true }));
    const profile = (await (await f.command('agents.createProfile', { name: 'Claude on this server', providerId: 'claude', parameters: {}, versionRequirement: '^0.113.0', authentication: 'host-login', credentialRef: null })).json()).result;
    const { workspace, execution } = await f.readySession(profile.id);
    const evidence = JSON.parse(await readFile(join(workspace.directory, 'acp-evidence.json'), 'utf8'));
    expect(evidence.entry).toBe(await realpath(entry)); expect(evidence.protocol).toBe('v1');
    expect(execution.detectedVersion).toBe('0.113.0'); expect(execution.agentVersion).toBe('0.113.0');
    await f.command('sessions.endRun', { runId: execution.runId });
  }, 30_000);
});

describe('Host: providers-acp with explicit commands for the npm adapters and a CLI', () => {
  let f: HostFixture;
  beforeAll(async () => { f = await hostFixture(paths => ({ claude: paths.claudeEntry, codex: paths.codexEntry, grokbuild: paths.cliProgram, codebuddy: paths.cliProgram })); }, 60_000);
  afterAll(async () => { vi.unstubAllEnvs(); await f.close(); });
  const row = async (profileId: string) => (await f.overview()).profiles.find(candidate => candidate.profile.id === profileId)!;

  test('(b) a host-login Profile of Claude Code becomes available once the account is signed in, and its Run gets only the fixed protocol environment', async () => {
    const overview = await f.overview();
    expect(overview.providers.find(candidate => candidate.id === 'claude')).toMatchObject({ detection: { status: 'available', version: '0.113.0' } });
    expect(overview.providers.find(candidate => candidate.id === 'codex')).toMatchObject({ detection: { status: 'available', version: '2.12.1' } });
    const profile = (await (await f.command('agents.createProfile', { name: 'Claude on this server', providerId: 'claude', parameters: {}, versionRequirement: '^0.113.0', authentication: 'host-login', credentialRef: null })).json()).result;
    // Not signed in yet: the adapter's own status command says so, and the Profile stays unavailable.
    expect(await row(profile.id)).toMatchObject({ availability: 'unavailable', reason: 'native-authentication-required', credentialStatus: 'host-login-absent' });
    await writeFile(join(f.state, 'login-claude.json'), JSON.stringify({ loggedIn: true }));
    expect(await row(profile.id)).toMatchObject({ availability: 'available', reason: null, credentialStatus: 'host-login-observed' });
    const { workspace, execution } = await f.readySession(profile.id);
    const evidence = JSON.parse(await readFile(join(workspace.directory, 'acp-evidence.json'), 'utf8'));
    expect(evidence.environment).toEqual(['CLAUDE_AGENT_ACP_PROTOCOL', 'HOME', 'LANG', 'NO_BROWSER', 'PATH', ...systemNames].sort());
    expect(evidence).toMatchObject({ protocol: 'v1', noBrowser: '1', configDir: null, anthropic: null, home: join(f.directory, 'home') });
    expect(execution.detectedVersion).toBe('0.113.0'); expect(execution.agentVersion).toBe('0.113.0');
    await f.command('sessions.endRun', { runId: execution.runId });
  }, 30_000);

  test('(c) an API-key Profile of Codex gets its credential and an isolated CODEX_HOME', async () => {
    const secret = `codex-api-sentinel-${crypto.randomUUID()}`;
    const credential = (await (await f.command('agents.storeCredential', { providerId: 'codex', label: 'OpenAI key', secret })).json()).result;
    const profile = (await (await f.command('agents.createProfile', { name: 'Codex with a key', providerId: 'codex', parameters: {}, versionRequirement: '^2.12.1', authentication: 'api-key', credentialRef: credential.id })).json()).result;
    expect(await row(profile.id)).toMatchObject({ availability: 'available', reason: null, credentialStatus: 'ready' });
    const { workspace, execution } = await f.readySession(profile.id);
    const evidence = JSON.parse(await readFile(join(workspace.directory, 'acp-evidence.json'), 'utf8'));
    expect(evidence.environment).toEqual(['CODEX_HOME', 'HOME', 'LANG', 'OPENAI_API_KEY', 'PATH', ...systemNames].sort());
    expect(evidence).toMatchObject({ codexHome: profile.stateDirectory, home: join(profile.stateDirectory, 'home'), openai: createHash('sha256').update(secret).digest('hex'), configDir: null, anthropic: null });
    expect(execution.detectedVersion).toBe('2.12.1'); expect(execution.agentVersion).toBe('2.12.1'); expect(execution.agentName).toBe('codex-acp');
    expect(await scanFor(f.dataDir, secret)).toEqual([]);
    await f.command('sessions.endRun', { runId: execution.runId });
  }, 30_000);

  test('(d) the custom type launches a double given through Profile parameters and rejects what it cannot run', async () => {
    const created = await f.command('agents.createProfile', { name: 'My ACP agent', providerId: 'custom', parameters: { command: f.customEntry, args: '--flag "two words"' }, versionRequirement: '*', authentication: 'none', credentialRef: null });
    expect(created.status).toBe(200);
    const profile = (await created.json()).result;
    expect(profile.parameters).toEqual({ command: f.customEntry, args: '--flag "two words"' });
    const { workspace, execution } = await f.readySession(profile.id);
    const evidence = JSON.parse(await readFile(join(workspace.directory, 'acp-evidence.json'), 'utf8'));
    expect(evidence.argv).toEqual(['--flag', 'two words']); expect(evidence.entry).toBe(await realpath(f.customEntry));
    expect(evidence.environment).toEqual(['HOME', 'LANG', 'PATH', ...systemNames].sort());
    expect(execution.agentName).toBe('custom-acp'); expect(execution.detectedVersion).toBe('0.0.0');
    await f.command('sessions.endRun', { runId: execution.runId });
    // Malformed parameters are refused when the Profile is saved.
    for (const parameters of [{}, { command: '' }, { command: 'a', model: 'x' }, { command: 'a', args: '"unterminated' }]) {
      const rejected = await f.command('agents.createProfile', { name: 'Rejected', providerId: 'custom', parameters, versionRequirement: '*', authentication: 'none', credentialRef: null });
      expect(rejected.status, JSON.stringify(parameters)).toBe(400);
      expect(await rejected.json()).toMatchObject({ error: { code: 'PROVIDER_PARAMETERS_INVALID' } });
    }
    // A well-formed command that resolves to nothing is refused when its Run starts.
    const missing = (await (await f.command('agents.createProfile', { name: 'Missing agent', providerId: 'custom', parameters: { command: 'aork-missing-acp-command' }, versionRequirement: '*', authentication: 'none', credentialRef: null })).json()).result;
    const { session } = await f.createSession(missing.id);
    const started = await f.command('sessions.startRun', { sessionId: session.id });
    expect(started.status).toBe(409);
    expect(await started.json()).toMatchObject({ error: { code: expect.stringMatching(/^(CUSTOM_COMMAND_UNAVAILABLE|PROVIDER_UNAVAILABLE)$/) } });
  }, 30_000);

  test('(f) a host-login Profile of a CLI type becomes available once the CLI\'s login file exists, and its Run gets only the host environment', async () => {
    // No host-login Profile of the type yet: the type row itself reports the account's login.
    expect((await f.overview()).providers.find(candidate => candidate.id === 'grokbuild')).toMatchObject({ detection: { status: 'available', version: '1.2.3' }, hostLogin: 'absent' });
    const profile = (await (await f.command('agents.createProfile', { name: 'Grok on this server', providerId: 'grokbuild', parameters: {}, versionRequirement: '*', authentication: 'host-login', credentialRef: null })).json()).result;
    // Not signed in yet: nothing under the account's ~/.grok names a login, so the Profile stays unavailable.
    expect(await row(profile.id)).toMatchObject({ availability: 'unavailable', reason: 'native-authentication-required', credentialStatus: 'host-login-absent' });
    await mkdir(join(f.home, '.grok'), { recursive: true }); await writeFile(join(f.home, '.grok', 'auth.json'), '{"never":"read"}');
    expect(await row(profile.id)).toMatchObject({ availability: 'available', reason: null, credentialStatus: 'host-login-observed' });
    const { workspace, execution } = await f.readySession(profile.id);
    const evidence = JSON.parse(await readFile(join(workspace.directory, 'acp-evidence.json'), 'utf8'));
    // The account's own home, no managed credential, and the ACP arguments the type names.
    expect(evidence.environment).toEqual(['HOME', 'LANG', 'PATH', ...systemNames].sort());
    expect(evidence).toMatchObject({ home: join(f.directory, 'home'), digests: {}, argv: ['agent', 'stdio'] });
    expect(execution.detectedVersion).toBe('1.2.3'); expect(execution.agentVersion).toBe('1.2.3'); expect(execution.agentName).toBe('grok');
    await f.command('sessions.endRun', { runId: execution.runId });
  }, 30_000);

  test('(g) an API-key Profile of a CLI type gets its credential in the variable the CLI documents, and the account\'s own home', async () => {
    const secret = `grok-api-sentinel-${crypto.randomUUID()}`;
    const credential = (await (await f.command('agents.storeCredential', { providerId: 'grokbuild', label: 'xAI key', secret })).json()).result;
    const profile = (await (await f.command('agents.createProfile', { name: 'Grok with a key', providerId: 'grokbuild', parameters: {}, versionRequirement: '*', authentication: 'api-key', credentialRef: credential.id })).json()).result;
    expect(await row(profile.id)).toMatchObject({ availability: 'available', reason: null, credentialStatus: 'ready' });
    const { workspace, execution } = await f.readySession(profile.id);
    const evidence = JSON.parse(await readFile(join(workspace.directory, 'acp-evidence.json'), 'utf8'));
    expect(evidence.environment).toEqual(['HOME', 'LANG', 'PATH', 'XAI_API_KEY', ...systemNames].sort());
    expect(evidence).toMatchObject({ home: join(f.directory, 'home'), digests: { XAI_API_KEY: createHash('sha256').update(secret).digest('hex') } });
    expect(execution.detectedVersion).toBe('1.2.3'); expect(execution.agentName).toBe('grok');
    await f.command('sessions.endRun', { runId: execution.runId });
    expect(await scanFor(f.dataDir, secret)).toEqual([]);
  }, 30_000);

  test('an unknown CodeBuddy login can start and the API Key remains a separate launch path', async () => {
    expect((await f.overview()).providers.find(candidate => candidate.id === 'codebuddy')).toMatchObject({
      login: [{ authentication: 'host-login', command: [await realpath(f.cliProgram)], reauthenticate: '/login' }],
    });
    const appData = process.platform === 'darwin' ? 'Library/Application Support'
      : process.platform === 'win32' ? 'AppData/Local' : '.local/share';
    const marker = join(f.home, appData, 'CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info');
    await mkdir(dirname(marker), { recursive: true });
    // stat reports ELOOP, which is an unknown login observation rather than a missing marker.
    await symlink(marker, marker);

    const base = { providerId: 'codebuddy', parameters: {}, versionRequirement: '*' };
    const hostLogin = (await (await f.command('agents.createProfile', {
      ...base, name: 'CodeBuddy server account', authentication: 'host-login', credentialRef: null,
    })).json()).result;
    expect(await row(hostLogin.id)).toMatchObject({ availability: 'available', reason: null, credentialStatus: 'host-login-unknown' });
    const hostRun = await f.readySession(hostLogin.id);
    expect(JSON.parse(await readFile(join(hostRun.workspace.directory, 'acp-evidence.json'), 'utf8'))).toMatchObject({
      home: f.home, argv: ['--acp'], codeBuddyBaseUrl: null, codeBuddyConfigDir: null, digests: {},
    });
    await f.command('sessions.endRun', { runId: hostRun.execution.runId });
    await rm(marker);
    expect(await row(hostLogin.id)).toMatchObject({ availability: 'unavailable', reason: 'native-authentication-required', credentialStatus: 'host-login-absent' });

    const secret = `codebuddy-test-${crypto.randomUUID()}`;
    const credential = (await (await f.command('agents.storeCredential', { providerId: 'codebuddy', label: 'CodeBuddy key', secret })).json()).result;
    const keyLogin = (await (await f.command('agents.createProfile', {
      ...base, parameters: { baseUrl: '  ' }, name: 'CodeBuddy API Key', authentication: 'api-key', credentialRef: credential.id,
    })).json()).result;
    expect(keyLogin.parameters).toEqual({});
    const keyRun = await f.readySession(keyLogin.id);
    expect(JSON.parse(await readFile(join(keyRun.workspace.directory, 'acp-evidence.json'), 'utf8'))).toMatchObject({
      home: f.home, argv: ['--acp'], codeBuddyBaseUrl: null, codeBuddyConfigDir: null,
      digests: { CODEBUDDY_API_KEY: createHash('sha256').update(secret).digest('hex') },
    });
    await f.command('sessions.endRun', { runId: keyRun.execution.runId });

    const gateway = 'https://gateway.example.test/codebuddy';
    const gatewayProfile = { ...base, name: 'CodeBuddy gateway', authentication: 'api-key', credentialRef: credential.id };
    for (const baseUrl of ['file:///tmp/gateway', 'https://user:pass@gateway.example.test', 'https://gateway.example.test/?token=credential']) {
      const rejected = await f.command('agents.createProfile', { ...gatewayProfile, parameters: { baseUrl } });
      expect(rejected.status).toBeGreaterThanOrEqual(400);
      expect(await rejected.json()).toMatchObject({ error: { code: 'PROVIDER_PARAMETERS_INVALID' } });
    }
    const nativeGateway = await f.command('agents.createProfile', {
      ...gatewayProfile, authentication: 'host-login', credentialRef: null, parameters: { baseUrl: gateway },
    });
    expect(await nativeGateway.json()).toMatchObject({ error: { code: 'PROVIDER_PARAMETERS_INVALID' } });
    const savedGateway = await f.command('agents.createProfile', { ...gatewayProfile, parameters: { baseUrl: gateway } });
    expect(savedGateway.status).toBe(200);
    const savedProfile = (await savedGateway.json()).result;
    const gatewayRun = await f.readySession(savedProfile.id);
    expect(JSON.parse(await readFile(join(gatewayRun.workspace.directory, 'acp-evidence.json'), 'utf8'))).toMatchObject({
      home: f.home, argv: ['--acp', '--setting-sources', 'user'], codeBuddyBaseUrl: gateway, codeBuddyConfigDir: savedProfile.stateDirectory,
      digests: { CODEBUDDY_API_KEY: createHash('sha256').update(secret).digest('hex') },
    });
    await f.command('sessions.endRun', { runId: gatewayRun.execution.runId });
  }, 30_000);
});
