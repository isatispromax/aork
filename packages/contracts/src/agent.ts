import { z } from 'zod';
import semver from 'semver';
import type { SyncTransaction } from '@aork/sdk/server';
export const AGENT_PROVIDER_REGISTRY = 'aork.agent.providers@1';
export const AGENT_PROFILES_SERVICE = 'aork.agent.profiles@1';
export const CREDENTIAL_BROKER = 'aork.agent.credentials@1';
export const LAUNCH_ENVIRONMENT = 'aork.agent.launch-environment@1';
export const AGENT_PROXY_PROVIDER_IDS = ['claude', 'codex', 'gemini'] as const;
/** CLI management and Run maintenance are independent of proxy configuration support. */
export const CC_SWITCH_TOOL_IDS = [
  'claude', 'codex', 'gemini', 'grok', 'opencode', 'openclaw', 'hermes', 'pi', 'mcode',
  'kimi', 'dsh', 'agy', 'omp', 'copilot', 'codebuddy', 'qoder', 'qodercn',
] as const;
export type CcSwitchToolId = typeof CC_SWITCH_TOOL_IDS[number];
export function ccSwitchAgentId(tool: CcSwitchToolId) {
  return tool === 'grok' ? 'grokbuild' : tool;
}
export function ccSwitchProviderId(tool: CcSwitchToolId) {
  return `cc-switch.${ccSwitchAgentId(tool)}`;
}
export function isAgentProxyProvider(id: string): id is typeof AGENT_PROXY_PROVIDER_IDS[number] {
  return (AGENT_PROXY_PROVIDER_IDS as readonly string[]).includes(id);
}
/** Provider-controllable launch environment names. Runtime base names (PATH,
 * LANG, LC_ALL, TMPDIR) are reserved and can never come from a Provider. The
 * ANTHROPIC_* base-URL/auth/model names plus OPENAI_BASE_URL,
 * GOOGLE_GEMINI_BASE_URL and GEMINI_MODEL carry provider and model selection to
 * Agents driven through a workspace-scoped local proxy (launch overrides) as
 * well as directly. The CLI Agent types' own names carry a manually stored
 * credential to the CLI, or move its state directory to a Profile's own. */
export const PROVIDER_LAUNCH_ENVIRONMENT_NAMES = ['HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_AGENT_ACP_PROTOCOL', 'ANTHROPIC_API_KEY', 'NO_BROWSER', 'CODEX_HOME', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'OPENAI_BASE_URL', 'GOOGLE_GEMINI_BASE_URL', 'GEMINI_MODEL', 'XAI_API_KEY', 'CODEBUDDY_API_KEY', 'CODEBUDDY_BASE_URL', 'CODEBUDDY_CONFIG_DIR', 'COPILOT_GITHUB_TOKEN', 'DEEPSEEK_API_KEY', 'QODER_PERSONAL_ACCESS_TOKEN', 'KIMI_CODE_HOME'] as const;
/** Absolute paths resolved from the Host installation, outside Profile or routing configuration. */
export const NATIVE_EXECUTABLE_ENVIRONMENT_NAMES = ['CLAUDE_CODE_EXECUTABLE', 'CODEX_PATH', 'PI_ACP_PI_COMMAND'] as const;
/** Host environment names the Runtime may pass from the server account's resolved login shell to a
 * managed Agent. No Provider declares them; a Provider plan still overrides any of these names. */
export const HOST_LAUNCH_ENVIRONMENT_NAMES = ['HOME', 'PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME'] as const;
const id = z.uuid();
const providerId = z.string().regex(/^[a-z][a-z0-9.-]*$/).max(100);
const name = z.string().trim().min(1).max(120);
const semanticVersion = z.string().max(100).refine(value => semver.valid(value) !== null, 'Must be a valid semantic version');
const parameters = z.record(z.string().max(100), z.union([z.string().max(2000), z.number().finite(), z.boolean(), z.null()]));
const environmentName = z.string().regex(/^[A-Z][A-Z0-9_]*$/).max(64);
/** `host-login` reuses the server account's own Agent login in its real home directory;
 * `native-oauth` keeps the Agent's login inside a Profile-owned state directory. */
export const authenticationSchema = z.enum(['none', 'api-key', 'native-oauth', 'host-login']);
export type AuthenticationMethod = z.infer<typeof authenticationSchema>;
/** Login commands are argv templates. Resolve and quote each argument before showing a command line. */
export const providerLoginSchema = z.array(z.object({
  authentication: authenticationSchema,
  command: z.array(z.string().min(1).max(4096).refine(part => !part.includes('\0'), 'Must not contain NUL')).max(16),
  /** A local command for the Agent's own interactive prompt after the login process has started. */
  reauthenticate: z.literal('/login').optional(),
}).strict()).max(8);
export type AgentLoginCommands = z.infer<typeof providerLoginSchema>;

export function isCodeBuddyProvider(id: string): boolean {
  return id === 'codebuddy' || id === 'cc-switch.codebuddy';
}

/** Relative to the HOME used by this copy of the CLI, independent of CODEBUDDY_CONFIG_DIR. */
export function codeBuddyLoginLocation(platform: string) {
  const dataDirectory = platform === 'darwin' ? 'Library/Application Support/CodeBuddyExtension'
    : platform === 'win32' ? 'AppData/Local/CodeBuddyExtension' : '.local/share/CodeBuddyExtension';
  return { dataDirectory, directory: 'Data/Public/auth', filename: 'Tencent-Cloud.coding-copilot.info' };
}

/** Also used for saved ACP failures that predate the structured authentication flag. */
export function formatPromptAuthenticationError(profile: Pick<AgentProfile, 'providerId' | 'authentication'>): string {
  const codeBuddy = isCodeBuddyProvider(profile.providerId);
  const agent = codeBuddy ? 'CodeBuddy' : 'Agent';
  const recovery = profile.authentication === 'api-key'
    ? '请检查该配置的 API Key 和服务地址，更新后重新发送消息。'
    : codeBuddy && profile.authentication === 'host-login'
      ? '请在 CodeBuddy 中运行 /login 重新登录，授权后重新发送消息。'
      : '请检查当前 Agent 的登录状态和凭据，完成认证后重新发送消息。';
  return `${agent} 认证失败（ACP -32000）。${recovery}`;
}

export function formatAgentLoginCommand(login: AgentLoginCommands | undefined, authentication: AuthenticationMethod, stateDirectory?: string): string | undefined {
  const command = login?.find(entry => entry.authentication === authentication)?.command;
  if (!command?.length) return;
  const stateToken = /^(?:[A-Za-z_][A-Za-z0-9_]*=)?\{stateDirectory\}(?:\/|$)/;
  if (stateDirectory === undefined && command.some(part => stateToken.test(part))) return;
  return command.map(part => {
    const value = stateDirectory !== undefined && stateToken.test(part) ? part.replace('{stateDirectory}', () => stateDirectory) : part;
    return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
  }).join(' ');
}

/** Secret-free assembly plan for a Provider's launch environment. Fixed names and
 * value sources only; secret material is resolved by the credential owner at
 * consumption time and never appears in this plan or its projections. */
export const providerLaunchEnvironmentPlanSchema = z.object({
  fixed: z.record(environmentName, z.string().max(2000).refine(value => !value.includes('\0'), 'Must not contain NUL')).default({}),
  /** When the named Profile parameter is present, give the Agent its validated value or the Profile's own state directory. */
  parameterValues: z.record(environmentName, z.object({
    parameter: z.string().regex(/^[a-zA-Z][a-zA-Z0-9]*$/).max(100),
    value: z.enum(['parameter', 'state-directory']),
  }).strict()).optional(),
  stateDirectoryNames: z.array(environmentName).max(8).default([]),
  homeChildDirectory: z.string().regex(/^[a-z][a-z0-9._-]*$/).max(64).optional(),
  credentialName: environmentName.optional(),
}).strict();
export const detectionSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('available'), version: semanticVersion }).strict(),
  /** `adapter-missing` with `installable` means the Provider can fetch its program itself. */
  z.object({ status: z.literal('unavailable'), reason: z.enum(['binary-missing', 'unsupported-version', 'provider-failed', 'adapter-missing']), installable: z.literal(true).optional() }).strict(),
]);
const npmPackage = z.string().regex(/^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/).max(200);
/** Secret-free description of how a Provider's program is obtained; never a launch description. */
export const providerInstallSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('npm'), package: npmPackage, version: semanticVersion }).strict(),
  z.object({ kind: z.literal('command'), command: z.string().trim().min(1).max(120) }).strict(),
]);
export const providerMetadataSchema = z.object({
  id: providerId, label: name, version: semanticVersion, authentication: z.array(authenticationSchema).min(1),
  /** The authentication a Profile of this type gets when none was chosen. */
  defaultAuthentication: authenticationSchema.optional(),
  parameters: z.array(z.object({ name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9]*$/).max(100), label: name, type: z.literal('string'), optional: z.literal(true).optional() }).strict()).max(30),
  description: z.string().trim().min(1).max(300).optional(),
  install: providerInstallSchema.optional(),
  /** Sign-in commands shown to the maintainer, per authentication method. `{stateDirectory}` names the Profile's own directory. */
  login: providerLoginSchema.optional(),
  /** Provider-level observation of the server account's own login; given only for types that
   * can auto-create their default Profile (no parameters) whose default authentication is the
   * account's own login, and only while no host-login Profile of the type is saved yet. */
  hostLogin: z.enum(['observed', 'absent', 'unknown']).optional(),
}).strict();
export const profileInputSchema = z.object({ name, providerId, parameters: parameters.default({}), versionRequirement: z.string().trim().min(1).max(100), authentication: authenticationSchema, credentialRef: id.nullable().default(null) }).strict();
/** `origin` marks the Profile used for an Agent's default account or its managed connection. */
export const profileSchema = profileInputSchema.extend({ id, revision: z.number().int().positive(), stateDirectory: z.string().min(1), origin: z.enum(['default', 'connection']).optional() }).strict();
export const profileSnapshotSchema = profileSchema.extend({ providerDefinitionVersion: semanticVersion }).strict();
export const editProfileSchema = profileInputSchema.extend({ id, expectedRevision: z.number().int().positive() }).strict();
export const storeCredentialSchema = z.object({ providerId, label: name, secret: z.string().min(1).max(16000) }).strict();
export const agentSelectionOptionsSchema = z.strictObject({ hiddenProviderIds: z.array(providerId).max(500) });
export const setAgentSelectionOptionSchema = z.strictObject({ providerId, visible: z.boolean() });
export const credentialSchema = z.object({ id, providerId, label: name, kind: z.literal('api-key') }).strict();
export const credentialStatusSchema = z.enum(['ready', 'missing-key', 'missing-reference', 'unreadable', 'not-required', 'connection-managed', 'native-directory-only', 'native-login-metadata', 'native-login-unknown', 'host-login-observed', 'host-login-absent', 'host-login-unknown']);
export const overviewSchema = z.object({
  hiddenProviderIds: agentSelectionOptionsSchema.shape.hiddenProviderIds.optional(),
  providers: z.array(providerMetadataSchema.extend({ detection: detectionSchema })),
  profiles: z.array(z.object({ profile: profileSchema, availability: z.enum(['available', 'unavailable']), reason: z.enum(['provider-missing', 'binary-missing', 'unsupported-version', 'provider-failed', 'adapter-missing', 'credential-unavailable', 'state-directory-unavailable', 'native-authentication-required']).nullable(), credentialStatus: credentialStatusSchema })),
  credentials: z.array(credentialSchema.extend({ status: credentialStatusSchema })),
  credentialStorage: z.object({ status: z.enum(['ready', 'missing-key']), message: z.string() }).strict(),
}).strict();
export type AgentParameters = z.infer<typeof parameters>;
export type AgentProfile = z.infer<typeof profileSchema>;
export type AgentProfileInput = z.infer<typeof profileInputSchema>;
export type ProviderDetection = z.infer<typeof detectionSchema>;
export type ProviderMetadata = z.infer<typeof providerMetadataSchema>;
export type ProviderLaunchEnvironmentPlan = z.infer<typeof providerLaunchEnvironmentPlanSchema>;
export type Credential = z.infer<typeof credentialSchema>;
export type AgentsOverview = z.infer<typeof overviewSchema>;

/** Providers shown in the new-session chooser, before considering individual Profiles. */
export function sessionAgentProviders(overview: AgentsOverview) {
  const hidden = new Set(overview.hiddenProviderIds);
  return overview.providers.filter(provider => provider.detection.status === 'available' && !hidden.has(provider.id));
}

export type AgentProfileSnapshot = Readonly<Omit<AgentProfile, 'parameters'> & { parameters: Readonly<AgentParameters>; providerDefinitionVersion: string }>;
export interface AgentLaunchDescription {
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly protocol: 'acp-stdio';
  /** An independently installed CLI that the ACP adapter will spawn. The Provider resolves this on the Host. */
  readonly nativeExecutable?: Readonly<{ name: typeof NATIVE_EXECUTABLE_ENVIRONMENT_NAMES[number]; path: string }>;
}
/** Server-only definition. Providers own their launch descriptions in their implementations —
 * fixed, or discovered on the execution host; browser values are restricted to this declared
 * parameter parser and can never supply a program. */
export interface AgentProvider extends ProviderMetadata {
  /** The fixed launch description; absent when every launch is discovered through `resolveLaunch`. */
  readonly launch?: AgentLaunchDescription;
  /** Secret-free launch environment assembly per authentication method. Profiles with an
   * authentication method lacking a declared plan stay unlaunchable; 'none' and 'host-login'
   * use only the Runtime's host environment. Never observed by browsers. */
  readonly launchEnvironment?: Readonly<Partial<Record<'api-key' | 'native-oauth' | 'host-login', ProviderLaunchEnvironmentPlan>>>;
  parseParameters(value: AgentParameters, authentication?: AuthenticationMethod): AgentParameters;
  /** Resolves what one Profile launches right before its Run is accepted: the Provider's program
   * found on the execution host (explicit configuration, a managed install, the login shell's
   * PATH). Absent, or for a Profile without parameters, the fixed `launch` is used. */
  resolveLaunch?(input: { readonly parameters: AgentParameters; readonly environment: Readonly<Record<string, string>>; readonly signal: AbortSignal }): AgentLaunchDescription | Promise<AgentLaunchDescription>;
  /** Fetches the Provider's program into the server's managed directory. Only called by an
   * explicit maintainer action; named apart from the `install` metadata above it. */
  installProgram?(options?: { signal: AbortSignal }): void | Promise<void>;
  /** Runtime-resolved login argv for the current host install. Static login metadata is the fallback. */
  resolveLoginCommands?(options?: { signal: AbortSignal }): AgentLoginCommands | undefined | Promise<AgentLoginCommands | undefined>;
  /** Read-only, metadata-only observation of local login state inside the Profile's
   * protected directory. 'observed' means local login metadata exists there; it is
   * never remote authorization proof. */
  observeNativeLogin?(input:{stateDirectory:string}):'observed'|'absent'|'unknown'|Promise<'observed'|'absent'|'unknown'>;
  /** The same observation for the server account's real home, which a `host-login` Profile uses. */
  observeHostLogin?():'observed'|'absent'|'unknown'|Promise<'observed'|'absent'|'unknown'>;
  /** Providers must cancel external detection work when the signal is aborted. */
  detect(options?: { signal: AbortSignal }): ProviderDetection | Promise<ProviderDetection>;
}
/** One service owns dynamic Provider entries. Registration returns an explicit lifecycle disposer. */
export interface AgentProviderRegistry {
  register(provider: AgentProvider): () => void;
  get(id: string): AgentProvider | undefined;
  owner(id: string): Readonly<{pluginId:string;version:string}>;
  list(): readonly AgentProvider[];
}
/** A deep, frozen value snapshot; later Profile edits cannot change an existing Run's copy.
 * The lifecycle owner must persist the value with its Run before starting external work. */
export interface AgentProfilesService {
  snapshot(id: string, transaction?: SyncTransaction): AgentProfileSnapshot;
  /** The Profile a Principal uses when it picks an Agent type alone: the Provider's existing
   * default Profile, or one created now with the Provider's default authentication. Repeated
   * calls return the same Profile. */
  ensureDefault(providerId: string, principal: string): Promise<AgentProfileSnapshot>;
  /** The API-key Profile that takes its key from the configured supplier or route. */
  ensureConnectionDefault?(providerId: string, principal: string): Promise<AgentProfileSnapshot>;
  prepareLaunch(selection: Omit<AgentProfileSnapshot, 'stateDirectory'>): Promise<AgentLaunchSnapshot>;
  validateLaunch(snapshot: AgentLaunchSnapshot, transaction: SyncTransaction): void;
}
/** Trusted server consumers only. Never serialize the resolved value into browser projections. */
export interface CredentialBroker {
  resolveApiKey(reference: string, providerId: string, transaction?: SyncTransaction): string;
}

/** Server-owned, revalidated value captured before process effects. Contains references, never secret material. */
export interface AgentLaunchSnapshot { readonly profile: AgentProfileSnapshot; readonly providerOwner: Readonly<{pluginId:string;version:string}>; readonly launch: AgentLaunchDescription; readonly detectedVersion: string; readonly providerDefinitionVersion: string; /** Names of the Provider-prepared environment for this launch; values stay in-memory. */ readonly environmentNames?: readonly string[] }
/** Opaque one-use spawn authorization for one accepted Run generation. Carries names
 * only; the credential owner resolves secret values synchronously at consumption. */
export interface LaunchEnvironmentGrant { readonly environmentNames: readonly string[] }
/** Scoped to the selected Runtime owner. bind captures the exact prepared snapshot at
 * acceptance; consume hands the assembled environment to a synchronous spawn callback
 * exactly once and discards it. No method accepts a free credential reference. */
export interface LaunchEnvironmentService {
  bind(snapshot: AgentLaunchSnapshot, run: Readonly<{runId:string;generation:number;hostEpoch:string}>): LaunchEnvironmentGrant;
  consume(
    grant: LaunchEnvironmentGrant,
    apply: (environment: Readonly<Record<string, string>>, overrides?: LaunchOverrides) => void,
    resolveOverrides?: () => LaunchOverrides,
  ): void;
}

/** Workspace-scoped launch environment overrides, provided by an enabled Plugin on top of the
 * assembled Provider plan. Synchronous: consumed inside the Runtime's spawn callback, where
 * values live only in memory — never persisted, never serialized into facts or receipts.
 * Resolutions are last-writer-wins over the Provider plan (see mergeLaunchOverrides) and
 * must fail closed on their own unavailability. */
export const LAUNCH_OVERRIDES = 'aork.agent.launch-overrides@1';
export type LaunchOverrides = Readonly<Record<string, string | null>>;
export interface LaunchEnvironmentOverrides {
  /** Whether a new Session that follows the current connection should use supplier credentials. */
  connectionUsesCredential?(workspaceId: string, providerId: string): boolean;
  resolveOverrides(input: { readonly workspaceId: string; readonly providerId: string; readonly profileId: string; readonly authentication: AuthenticationMethod }): LaunchOverrides;
}
/** Merges launch-environment overrides on top of an assembled environment, last-writer-wins
 * (overrides > Provider plan > host). A null override removes the name. A name outside PROVIDER_LAUNCH_ENVIRONMENT_NAMES throws:
 * overrides owners are trusted Plugin code, so a foreign name is a defect, never silently
 * dropped. Host-reserved Runtime base names stay unreachable because they are not on the list. */
export function mergeLaunchOverrides(base: Readonly<Record<string, string>>, overrides: Readonly<Record<string, string | null>>): Record<string, string> {
  const merged: Record<string, string> = { ...base };
  for (const [name, value] of Object.entries(overrides)) {
    if (!(PROVIDER_LAUNCH_ENVIRONMENT_NAMES as readonly string[]).includes(name)) throw new Error(`Launch override name ${name} is outside the provider whitelist`);
    if (value === null) delete merged[name];
    else merged[name] = value;
  }
  return merged;
}
