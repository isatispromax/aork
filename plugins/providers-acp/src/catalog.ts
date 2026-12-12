import type { AuthenticationMethod, ProviderLaunchEnvironmentPlan, ProviderMetadata } from '@aork/contracts/agent';

/** The Agent types whose ACP program this Plugin knows how to find and probe: the npm adapters,
 * then the CLIs that are their own ACP program. */
export type AdapterId =
  | 'claude' | 'codex' | 'gemini'
  | 'agy' | 'codebuddy' | 'copilot' | 'dsh' | 'grokbuild' | 'hermes' | 'kimi' | 'mcode' | 'omp' | 'opencode' | 'qoder';
/** An npm package this Plugin can fetch into its managed directory and always runs on the Host's Node. */
export interface NpmServer { readonly kind: 'npm'; readonly package: string; readonly version: string; readonly bin: string; readonly entry: string }
/** A catalog-owned npm recipe. Some vendors select their platform binary in postinstall. */
export interface NpmApplication { readonly package: string; readonly bin: string; readonly lifecycleScripts?: boolean }
/** A program that speaks ACP itself. It may also be installed from a catalog-owned npm package. */
export interface CommandServer {
  readonly kind: 'command';
  readonly command: string;
  readonly arguments: readonly string[];
  readonly npm?: NpmApplication;
  readonly manualInstall: string;
  readonly manualUpgrade?: string;
  readonly manualUninstall?: string;
}
export type AdapterServer = NpmServer | CommandServer;
/** The adapter's own version invocation; the first capture group of the pattern is the version. */
export interface VersionProbe { readonly arguments: readonly string[]; readonly pattern: RegExp }
/** Login state read through the adapter's own status command. */
export interface StatusLogin { readonly kind: 'status'; readonly arguments: readonly string[]; readonly format: 'json' | 'exit' }
/** Login state read from the names of files under a directory of the CLI's state; contents are never read. */
export interface FilesLogin { readonly kind: 'files'; readonly directory: string; readonly files: readonly string[] }
/** Login state read from whether an entry whose name matches `pattern` exists directly under a directory of
 * the CLI's state; nothing is opened. */
export interface EntriesLogin { readonly kind: 'entries'; readonly directory: string; readonly pattern: RegExp }
export type LoginObservation = StatusLogin | FilesLogin | EntriesLogin;
/** Where a CLI keeps its state: a directory of the account's home, which some CLIs move elsewhere through an
 * environment variable. */
export interface DataDirectory { readonly home: string; readonly environmentName?: string }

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
  /** What tells whether the account, or a Profile's own directory, is signed in; absent when the CLI keeps
   * its login where this Plugin cannot look. */
  readonly loginState?: LoginObservation;
  /** The CLI's state directory: a file observation is read under it, and `environmentName` is what moves
   * it to a Profile's own directory for an isolated login. */
  readonly dataDirectory?: DataDirectory;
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
type PlanAddition = {
  readonly stateDirectoryNames?: readonly string[];
  readonly homeChildDirectory?: string;
  readonly credentialName?: string;
  readonly parameterValues?: ProviderLaunchEnvironmentPlan['parameterValues'];
};

/** A complete launch environment plan; a method without a state directory still declares none. */
function plan(environment: AdapterSpec['environment'], addition: PlanAddition = {}): ProviderLaunchEnvironmentPlan {
  return {
    fixed: { ...environment },
    stateDirectoryNames: [...(addition.stateDirectoryNames ?? [])],
    ...(addition.homeChildDirectory ? { homeChildDirectory: addition.homeChildDirectory } : {}),
    ...(addition.credentialName ? { credentialName: addition.credentialName } : {}),
    ...(addition.parameterValues ? { parameterValues: addition.parameterValues } : {}),
  };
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
  missingMessage: `Claude Code 的 ACP 适配器未安装；请在应用管理安装，或用 npm 全局安装 ${claudePackage}`,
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
  missingMessage: `Codex 的 ACP 适配器未安装；请在应用管理安装，或用 npm 全局安装 ${codexPackage}`,
};

const gemini: AdapterSpec = {
  id: 'gemini',
  label: 'Gemini CLI',
  description: '以 ACP 模式（gemini --experimental-acp）运行服务器上的 Gemini CLI。',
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
  server: { kind: 'command', command: 'gemini', arguments: ['--experimental-acp'],
    npm: { package: '@google/gemini-cli', bin: 'gemini' }, manualInstall: 'npm install -g @google/gemini-cli' },
  // File names only: the OAuth credentials (legacy and file-store fallback) and the Google account cache
  // the CLI writes after a sign-in. A Keychain-held login leaves the account cache as its only file.
  loginState: { kind: 'files', directory: '.gemini', files: ['oauth_creds.json', 'mcp-oauth-tokens-v2.json', 'google_accounts.json'] },
  missingMessage: 'Gemini CLI 未安装；请在服务器上安装 gemini 命令（npm install -g @google/gemini-cli）',
};

/** The first semantic version on a line: what a CLI's own `--version` prints, after its name or bare. */
const printedVersion = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/;

/** What a CLI Agent type declares, including its supported installation method. */
interface CliSpec {
  readonly id: AdapterId;
  readonly label: string;
  /** The program on the execution host and the arguments that start its ACP server. */
  readonly command: string;
  readonly arguments: readonly string[];
  /** How the maintainer puts the program on the server; named when nothing is found. */
  readonly install: string | { readonly package: string; readonly lifecycleScripts?: boolean };
  readonly upgrade?: string;
  readonly uninstall?: string;
  /** The authentication methods this Plugin can give the CLI; the first is what a Profile gets by default. */
  readonly authentication: readonly [AuthenticationMethod, ...AuthenticationMethod[]];
  /** The sign-in commands shown to the maintainer, one per authentication method that has one. */
  readonly login: NonNullable<ProviderMetadata['login']>;
  /** What tells whether the account, or a Profile's own directory, is signed in. Omitted when the CLI
   * keeps its login where this Plugin cannot look; such a type only runs without a managed login. */
  readonly loginState?: LoginObservation;
  /** Where the CLI keeps its state under the account's home. */
  readonly dataDirectory?: DataDirectory;
  /** The environment variable that carries a manually stored credential, when the CLI documents one. */
  readonly credentialName?: string;
  readonly credentialParameters?: ProviderLaunchEnvironmentPlan['parameterValues'];
  /** How the CLI gets its credentials, for the maintainer reading the description. */
  readonly note: string;
}

/** One CLI Agent type from its declaration; a declaration that promises what it cannot deliver fails here. */
function cli(spec: CliSpec): CommandAdapterSpec {
  const supports = (method: AuthenticationMethod) => spec.authentication.includes(method);
  const stateDirectory = spec.dataDirectory?.environmentName;
  if (supports('api-key') && !spec.credentialName) throw new Error(`${spec.id}: API-key authentication needs the variable that carries the credential`);
  if (supports('native-oauth') && !(stateDirectory && spec.loginState)) throw new Error(`${spec.id}: an isolated login needs a state directory variable and a login observation`);
  if (spec.loginState && spec.loginState.kind !== 'status' && !spec.dataDirectory) throw new Error(`${spec.id}: a login read from files needs the data directory`);
  const npm = typeof spec.install === 'string' ? undefined : { ...spec.install, bin: spec.command };
  const manualInstall = typeof spec.install === 'string' ? spec.install : `npm install -g ${spec.install.package}`;
  return {
    id: spec.id, label: spec.label,
    description: `以 ACP 模式（${[spec.command, ...spec.arguments].join(' ')}）运行服务器上的 ${spec.label}。${spec.note}`,
    authentication: [...spec.authentication], defaultAuthentication: spec.authentication[0],
    install: { kind: 'command', command: spec.command },
    login: spec.login.map(entry => ({ ...entry, command: [...entry.command] })),
    // The ACP arguments never join the version probe: they start the server instead of answering.
    version: { arguments: ['--version'], pattern: printedVersion },
    environment: {},
    launchEnvironment: {
      ...(supports('api-key') ? { 'api-key': plan({}, {
        ...(spec.credentialName ? { credentialName: spec.credentialName } : {}),
        ...(spec.credentialParameters ? { parameterValues: spec.credentialParameters } : {}),
      }) } : {}),
      ...(supports('native-oauth') ? { 'native-oauth': plan({}, { stateDirectoryNames: [stateDirectory!] }) } : {}),
      ...(supports('host-login') ? { 'host-login': plan({}) } : {}),
    },
    ...(spec.loginState ? { loginState: spec.loginState } : {}),
    ...(spec.dataDirectory ? { dataDirectory: spec.dataDirectory } : {}),
    server: { kind: 'command', command: spec.command, arguments: [...spec.arguments], manualInstall,
      ...(npm ? { npm } : {}), ...(spec.upgrade ? { manualUpgrade: spec.upgrade } : {}), ...(spec.uninstall ? { manualUninstall: spec.uninstall } : {}) },
    missingMessage: `${spec.label} 未安装；请在服务器上安装 ${spec.command} 命令（${manualInstall}）`,
  };
}

const codeBuddyDataDirectory = process.platform === 'darwin' ? 'Library/Application Support/CodeBuddyExtension'
  : process.platform === 'win32' ? 'AppData/Local/CodeBuddyExtension' : '.local/share/CodeBuddyExtension';

/** The CLIs that are their own ACP program, each started with the arguments its own documentation names for
 * ACP. A login is only observed where the CLI keeps it in files this Plugin may see the names of. */
const CLIS: readonly CliSpec[] = [
  {
    // antigravity.google/docs/ide/extensions/acp. The login lives in the system keychain, where this
    // Plugin cannot look; the agent asks for it itself, or reads a Gemini API key from its environment.
    id: 'agy', label: 'Antigravity', command: 'agy', arguments: ['acp'],
    install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    upgrade: 'agy update',
    authentication: ['none', 'api-key'], login: [], credentialName: 'GEMINI_API_KEY',
    note: '使用服务器账号已缓存的 Google 登录（先运行一次交互式 agy，或 agy acp --login），也可保存 Gemini API Key。',
  },
  {
    // WorkBuddy Code CLI is the same program. It shares the CodeBuddy Extension account login.
    id: 'codebuddy', label: 'CodeBuddy', command: 'codebuddy', arguments: ['--acp'],
    install: { package: '@tencent-ai/codebuddy-code' },
    authentication: ['host-login', 'api-key'],
    // The first start opens the login screen. An existing account can be renewed through the TUI's documented /login command.
    login: [{ authentication: 'host-login', command: ['codebuddy'], reauthenticate: '/login' }],
    loginState: { kind: 'files', directory: 'Data/Public/auth', files: ['Tencent-Cloud.coding-copilot.info'] },
    dataDirectory: { home: codeBuddyDataDirectory }, credentialName: 'CODEBUDDY_API_KEY',
    credentialParameters: {
      CODEBUDDY_BASE_URL: { parameter: 'baseUrl', value: 'parameter' },
      CODEBUDDY_CONFIG_DIR: { parameter: 'baseUrl', value: 'state-directory' },
    },
    note: '使用服务器账号的登录（在服务器上运行 codebuddy 完成登录），也可保存 API Key；WorkBuddy Code CLI 使用同一个命令。',
  },
  {
    // docs.github.com …/copilot-cli-reference/acp-server: stdio is the default transport. An OAuth
    // login sits in the system keychain, so it is not observed; a token in the environment is read first.
    id: 'copilot', label: 'GitHub Copilot CLI', command: 'copilot', arguments: ['--acp', '--stdio'],
    install: { package: '@github/copilot' },
    authentication: ['none', 'api-key'], login: [], credentialName: 'COPILOT_GITHUB_TOKEN',
    note: '使用服务器账号已有的 GitHub 登录（copilot login），也可保存具有 Copilot Requests 权限的 GitHub 令牌。',
  },
  {
    // packages/acp in deepseek-harness: `dsh --profile acp` is the shipped stdio server; it takes the
    // provider and credentials the account's ~/.dsh already holds, or a DeepSeek API key.
    id: 'dsh', label: 'DeepSeek Harness', command: 'dsh', arguments: ['--profile', 'acp'],
    install: { package: '@deepseek-ai/dsh' },
    authentication: ['host-login', 'api-key'],
    // The account login is a browser sign-in that needs the web Host; there is no `dsh login`.
    login: [{ authentication: 'host-login', command: ['dsh', 'web'] }],
    loginState: { kind: 'files', directory: '', files: ['.credentials.yaml'] },
    dataDirectory: { home: '.dsh' }, credentialName: 'DEEPSEEK_API_KEY',
    note: '使用服务器账号在 ~/.dsh 里已有的凭据（API Key，或在 dsh web 里登录的账号），也可保存 DeepSeek API Key。',
  },
  {
    // docs.grok.com/build/cli/headless-scripting: `grok agent stdio` assumes a local login or XAI_API_KEY.
    id: 'grokbuild', label: 'Grok Build', command: 'grok', arguments: ['agent', 'stdio'],
    install: { package: '@xai-official/grok', lifecycleScripts: true },
    authentication: ['host-login', 'api-key'],
    login: [{ authentication: 'host-login', command: ['grok', 'login'] }],
    // The file `grok logout` clears; absent altogether while the account is signed out.
    loginState: { kind: 'files', directory: '', files: ['auth.json'] },
    dataDirectory: { home: '.grok' }, credentialName: 'XAI_API_KEY',
    note: '使用服务器账号的 xAI 登录（grok login），也可保存 XAI API Key。',
  },
  {
    // hermes-agent.nousresearch.com/docs/user-guide/features/acp: ACP inherits the configured provider.
    id: 'hermes', label: 'Hermes Agent', command: 'hermes', arguments: ['acp'],
    install: 'curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash',
    upgrade: 'hermes update',
    uninstall: 'hermes uninstall',
    authentication: ['host-login'],
    login: [{ authentication: 'host-login', command: ['hermes', 'setup'] }],
    // API keys and OAuth credentials are what the setup wizard writes; neither is a remote proof.
    loginState: { kind: 'files', directory: '', files: ['.env', 'auth.json'] },
    dataDirectory: { home: '.hermes' },
    note: '使用服务器账号在 ~/.hermes 里已有的模型与凭据配置（hermes setup）。',
  },
  {
    // moonshotai.github.io/kimi-code: `kimi acp`; KIMI_CODE_HOME moves every piece of Kimi's state,
    // which is what lets a Profile sign in on its own.
    id: 'kimi', label: 'Kimi Code', command: 'kimi', arguments: ['acp'],
    install: { package: '@moonshot-ai/kimi-code', lifecycleScripts: true },
    authentication: ['host-login', 'native-oauth'],
    login: [
      { authentication: 'host-login', command: ['kimi', 'login'] },
      { authentication: 'native-oauth', command: ['env', 'KIMI_CODE_HOME={stateDirectory}', 'kimi', 'login'] },
    ],
    // Each managed login is one JSON file directly under credentials/; MCP logins sit deeper.
    loginState: { kind: 'entries', directory: 'credentials', pattern: /\.json$/ },
    dataDirectory: { home: '.kimi-code', environmentName: 'KIMI_CODE_HOME' },
    note: '使用服务器账号的登录，或在独立目录里单独登录；API Key 只能在 Kimi 自己的 config.toml 里配置。',
  },
  {
    // `mcode acp`, verified on an installed CLI. The login is kept per account region.
    id: 'mcode', label: 'MiniMax Code', command: 'mcode', arguments: ['acp'],
    install: { package: '@minimax-ai/code', lifecycleScripts: true },
    authentication: ['host-login'],
    login: [{ authentication: 'host-login', command: ['mcode', 'login'] }],
    loginState: { kind: 'files', directory: 'auth/prod', files: ['cn/mcode-public/auth.json', 'global/mcode-public/auth.json'] },
    dataDirectory: { home: '.minimax' },
    note: '使用服务器账号的 MiniMax 登录（mcode login）。',
  },
  {
    // github.com/can1357/oh-my-pi: `omp acp` speaks ACP natively; its models and keys are its own config.
    id: 'omp', label: 'Oh My Pi', command: 'omp', arguments: ['acp'],
    install: 'curl -fsSL https://omp.sh/install | sh',
    upgrade: 'curl -fsSL https://omp.sh/install | sh -s -- --binary',
    authentication: ['none'], login: [],
    note: '使用服务器账号在 ~/.omp 里已有的模型与凭据配置（在 omp 会话里用 /login 登录）。',
  },
  {
    // opencode.ai/docs/cli/acp: `opencode acp` uses the provider credentials the account already has and
    // answers auth_required itself when a provider is missing.
    id: 'opencode', label: 'OpenCode', command: 'opencode', arguments: ['acp'],
    install: { package: '@opencode/cli', lifecycleScripts: true },
    authentication: ['none'], login: [],
    note: '使用服务器账号已有的供应商凭据；首次使用前先在服务器上运行 opencode auth login。',
  },
  {
    // docs.qoder.com/cli/acp names `qoder --acp`; qodercli is the CLI itself behind that dispatcher, the
    // program cc-switch also probes. The CN edition is reached through an explicit command.
    id: 'qoder', label: 'Qoder CLI', command: 'qodercli', arguments: ['--acp'],
    install: { package: '@qoder-ai/qodercli', lifecycleScripts: true },
    authentication: ['none', 'api-key'], login: [], credentialName: 'QODER_PERSONAL_ACCESS_TOKEN',
    note: '使用服务器账号已有的登录（在交互会话里 /login），也可保存 Qoder 个人访问令牌；国内版可在插件配置里把显式命令指向 qoderclicn。',
  },
];

/** The built-in Agent types, in registration order. */
export const CATALOG: readonly AdapterSpec[] = Object.freeze([claude, codex, gemini, ...CLIS.map(cli)].map(spec => Object.freeze(spec)));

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
