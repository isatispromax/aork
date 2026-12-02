import type { AuthenticationMethod, ProviderLaunchEnvironmentPlan, ProviderMetadata } from '@aork/contracts/agent';

/** The three Agent types whose ACP adapter this Plugin knows how to find, fetch and probe. */
export type AdapterId = 'claude' | 'codex' | 'gemini';
/** An npm package this Plugin can fetch into its managed directory and always runs on the Host's Node. */
export interface NpmServer { readonly kind: 'npm'; readonly package: string; readonly version: string; readonly bin: string; readonly entry: string }
/** A program already on the execution host; it is run as found and never fetched. */
export interface CommandServer { readonly kind: 'command'; readonly command: string; readonly arguments: readonly string[] }
export type AdapterServer = NpmServer | CommandServer;
/** The adapter's own version invocation; the first capture group of the pattern is the version. */
export interface VersionProbe { readonly arguments: readonly string[]; readonly pattern: RegExp }
/** Login state read through the adapter's own status command. */
export interface StatusLogin { readonly kind: 'status'; readonly arguments: readonly string[]; readonly format: 'json' | 'exit' }
/** Login state read from the names of files under the account's state directory; contents are never read. */
export interface FilesLogin { readonly kind: 'files'; readonly directory: string; readonly files: readonly string[] }
export type LoginObservation = StatusLogin | FilesLogin;

interface AdapterBase {
  readonly id: AdapterId;
  readonly label: string;
  readonly description: string;
  readonly authentication: readonly AuthenticationMethod[];
  readonly defaultAuthentication: AuthenticationMethod;
  readonly install: NonNullable<ProviderMetadata['install']>;
  readonly login: NonNullable<ProviderMetadata['login']>;
  readonly version: VersionProbe;
  /** Fixed, nonsecret values of every launch whatever the authentication method. */
  readonly environment: Readonly<Record<string, string>>;
  readonly launchEnvironment: Readonly<Partial<Record<AuthenticationMethod, ProviderLaunchEnvironmentPlan>>>;
  readonly loginState: LoginObservation;
  /** Fixed text shown when nothing resolves on the execution host. */
  readonly missingMessage: string;
}
/** An Agent type served by an npm adapter this Plugin may fetch into its managed directory. */
export interface NpmAdapterSpec extends AdapterBase { readonly server: NpmServer }
/** An Agent type served by a program that must already be on the execution host. */
export interface CommandAdapterSpec extends AdapterBase { readonly server: CommandServer }
export type AdapterSpec = NpmAdapterSpec | CommandAdapterSpec;

export function isNpm(spec: AdapterSpec): spec is NpmAdapterSpec { return spec.server.kind === 'npm'; }

/** Definition version of every Provider this Plugin registers; unrelated to the adapter version. */
export const definitionVersion = '0.1.0';

const claudePackage = '@agentclientprotocol/claude-agent-acp';
const codexPackage = '@agentclientprotocol/codex-acp';
const claudeVersion = '0.113.0';
const codexVersion = '2.12.1';
/** A bare semantic version line; Codex additionally names its package so a foreign tool never passes. */
const versionLine = /^v?(\S+)\s*$/;
// The Runtime speaks ACP v1 only; the agent runs headless, so it must never open a browser.
const claudeEnvironment: AdapterSpec['environment'] = { CLAUDE_AGENT_ACP_PROTOCOL: 'v1', NO_BROWSER: '1' };

/** What an authentication method adds to the Adapter's fixed launch environment values. */
type PlanAddition = { readonly stateDirectoryNames?: readonly string[]; readonly homeChildDirectory?: string; readonly credentialName?: string };

/** A complete launch environment plan; a method without a state directory still declares none. */
function plan(environment: AdapterSpec['environment'], addition: PlanAddition = {}): ProviderLaunchEnvironmentPlan {
  return { fixed: { ...environment }, ...(addition.stateDirectoryNames ? { stateDirectoryNames: [...addition.stateDirectoryNames] } : { stateDirectoryNames: [] }), ...(addition.homeChildDirectory ? { homeChildDirectory: addition.homeChildDirectory } : {}), ...(addition.credentialName ? { credentialName: addition.credentialName } : {}) };
}

const claude: AdapterSpec = {
  id: 'claude',
  label: 'Claude Code',
  description: '通过 ACP 适配器 @agentclientprotocol/claude-agent-acp 运行 Claude Code。适配器按显式命令、托管安装、PATH 的顺序在本机查找，并始终运行在 Host 的 Node 上。',
  authentication: ['api-key', 'native-oauth', 'host-login'],
  defaultAuthentication: 'host-login',
  install: { kind: 'npm', package: claudePackage, version: claudeVersion },
  login: [
    { authentication: 'host-login', command: ['claude', 'auth', 'login'] },
    { authentication: 'native-oauth', command: ['env', 'CLAUDE_CONFIG_DIR={stateDirectory}', 'HOME={stateDirectory}/home', 'claude', 'auth', 'login'] },
  ],
  version: { arguments: ['--version'], pattern: versionLine },
  environment: claudeEnvironment,
  launchEnvironment: {
    'api-key': plan(claudeEnvironment, { stateDirectoryNames: ['CLAUDE_CONFIG_DIR'], homeChildDirectory: 'home', credentialName: 'ANTHROPIC_API_KEY' }),
    'native-oauth': plan(claudeEnvironment, { stateDirectoryNames: ['CLAUDE_CONFIG_DIR'], homeChildDirectory: 'home' }),
    'host-login': plan(claudeEnvironment),
  },
  server: { kind: 'npm', package: claudePackage, version: claudeVersion, bin: 'claude-agent-acp', entry: 'dist/index.js' },
  // `--cli auth status` delegates to the wrapped Claude CLI, which answers JSON with `loggedIn`.
  loginState: { kind: 'status', arguments: ['--cli', 'auth', 'status'], format: 'json' },
  missingMessage: `Claude Code 的 ACP 适配器未安装；请在 Agent 设置中安装，或用 npm 全局安装 ${claudePackage}`,
};

const codex: AdapterSpec = {
  id: 'codex',
  label: 'Codex',
  description: '通过 ACP 适配器 @agentclientprotocol/codex-acp 运行 Codex。适配器按显式命令、托管安装、PATH 的顺序在本机查找，并始终运行在 Host 的 Node 上。',
  authentication: ['api-key', 'native-oauth', 'host-login'],
  defaultAuthentication: 'host-login',
  install: { kind: 'npm', package: codexPackage, version: codexVersion },
  login: [
    { authentication: 'host-login', command: ['codex', 'login'] },
    { authentication: 'native-oauth', command: ['env', 'CODEX_HOME={stateDirectory}', 'codex', 'login'] },
  ],
  version: { arguments: ['--version'], pattern: /^@agentclientprotocol\/codex-acp (\S+)\s*$/ },
  // The pinned adapter is environment-driven: its bundled Codex reads CODEX_HOME for all state.
  environment: {},
  launchEnvironment: {
    'api-key': plan({}, { stateDirectoryNames: ['CODEX_HOME'], homeChildDirectory: 'home', credentialName: 'OPENAI_API_KEY' }),
    'native-oauth': plan({}, { stateDirectoryNames: ['CODEX_HOME'], homeChildDirectory: 'home' }),
    'host-login': plan({}),
  },
  server: { kind: 'npm', package: codexPackage, version: codexVersion, bin: 'codex-acp', entry: 'dist/index.js' },
  // `cli login status` exits 0 when signed in and 1 with `Not logged in` otherwise.
  loginState: { kind: 'status', arguments: ['cli', 'login', 'status'], format: 'exit' },
  missingMessage: `Codex 的 ACP 适配器未安装；请在 Agent 设置中安装，或用 npm 全局安装 ${codexPackage}`,
};

const gemini: AdapterSpec = {
  id: 'gemini',
  label: 'Gemini CLI',
  description: '以 ACP 模式（gemini --experimental-acp）运行服务器上的 Gemini CLI；按显式命令、PATH 的顺序在本机查找，不会自动安装。',
  // No isolated state directory: the CLI keeps its login under the account's own ~/.gemini.
  authentication: ['api-key', 'host-login'],
  defaultAuthentication: 'host-login',
  install: { kind: 'command', command: 'gemini' },
  // The CLI has no login subcommand; its first interactive start performs the sign-in.
  login: [{ authentication: 'host-login', command: ['gemini'] }],
  version: { arguments: ['--version'], pattern: versionLine },
  environment: {},
  launchEnvironment: {
    'api-key': plan({}, { credentialName: 'GEMINI_API_KEY' }),
    'host-login': plan({}),
  },
  server: { kind: 'command', command: 'gemini', arguments: ['--experimental-acp'] },
  // File names only: the OAuth credentials (legacy and file-store fallback) and the Google account cache
  // the CLI writes after a sign-in. A Keychain-held login leaves the account cache as its only file.
  loginState: { kind: 'files', directory: '.gemini', files: ['oauth_creds.json', 'mcp-oauth-tokens-v2.json', 'google_accounts.json'] },
  missingMessage: 'Gemini CLI 未安装；请在服务器上安装 gemini 命令（npm install -g @google/gemini-cli）',
};

/** The built-in Agent types, in registration order. */
export const CATALOG: readonly AdapterSpec[] = Object.freeze([claude, codex, gemini].map(spec => Object.freeze(spec)));

/** The type that runs any stdio ACP Agent the server account already has. */
export const custom = Object.freeze({
  id: 'custom',
  label: '自定义 ACP 命令',
  description: '运行服务器账号可用的任意 stdio ACP Agent：在配置里填写启动命令与参数。命令须是服务器上的可执行文件，或 PATH 上找得到的名称。',
  parameters: Object.freeze([
    Object.freeze({ name: 'command', label: 'ACP 命令', type: 'string' as const }),
    Object.freeze({ name: 'args', label: '参数（可选，空格分隔）', type: 'string' as const }),
  ]),
  install: Object.freeze({ kind: 'command' as const, command: '<command>' }),
});

export const customCommandLength = 500;
export const customArgumentsLength = 2000;
