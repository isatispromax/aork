import { randomUUID } from 'node:crypto';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import semver from 'semver';
import { AorkError, isAorkError } from '@aork/sdk';
import { pickEnvironment, resolveLoginShellEnvironment } from '@aork/sdk/server';
import type { ServerPluginContext, SyncTransaction } from '@aork/sdk/server';
import { z } from 'zod';
import { AGENT_PROVIDER_REGISTRY, AGENT_PROFILES_SERVICE, CREDENTIAL_BROKER, LAUNCH_ENVIRONMENT, LAUNCH_OVERRIDES, HOST_LAUNCH_ENVIRONMENT_NAMES, NATIVE_EXECUTABLE_ENVIRONMENT_NAMES, PROVIDER_LAUNCH_ENVIRONMENT_NAMES, agentSelectionOptionsSchema, credentialSchema, detectionSchema, editProfileSchema, formatAgentLoginCommand, isAgentProxyProvider, overviewSchema, profileInputSchema, profileSchema, providerLaunchEnvironmentPlanSchema, providerLoginSchema, providerMetadataSchema, setAgentSelectionOptionSchema, storeCredentialSchema } from '@aork/contracts/agent';
import type { AgentLaunchDescription, AgentLaunchSnapshot, AgentProfile, AgentProfileInput, AgentProfileSnapshot, AgentProvider, AgentProviderRegistry, AgentProfilesService, AuthenticationMethod, CredentialBroker, AgentsOverview, LaunchEnvironmentGrant, LaunchEnvironmentService, ProviderLaunchEnvironmentPlan } from '@aork/contracts/agent';
import { agentRepository } from './persistence/repository.js';
import { credentialCipher, loadMasterKey } from './credentials.js';
export { persistence } from './persistence/repository.js';
export const installAdapterSchema = z.object({ providerId: z.string().regex(/^[a-z][a-z0-9.-]*$/).max(100) }).strict();
const installTimeoutMilliseconds = 10 * 60 * 1000;
/** Discovery reads the login shell's PATH and runs the program's own version command. */
const detectionTimeoutMilliseconds = 8000;
const loginObservationTimeoutMilliseconds = 3000;
function frozen<T>(value: T): T { if (value && typeof value === 'object') { for (const child of Object.values(value)) frozen(child); Object.freeze(value); } return value; }
function validLaunch(value: unknown): value is AgentLaunchDescription {
  const launch = value as Partial<AgentLaunchDescription> | undefined;
  const nativeExecutable = launch?.nativeExecutable;
  if (nativeExecutable !== undefined && (!nativeExecutable ||
    !NATIVE_EXECUTABLE_ENVIRONMENT_NAMES.includes(nativeExecutable.name) ||
    typeof nativeExecutable.path !== 'string' || !isAbsolute(nativeExecutable.path) || nativeExecutable.path.includes('\0'))) return false;
  return Boolean(launch && launch.protocol === 'acp-stdio' && typeof launch.executable === 'string' && launch.executable.length > 0 && !launch.executable.includes('\0') && Array.isArray(launch.arguments) && launch.arguments.every(argument => typeof argument === 'string' && !argument.includes('\0')));
}
function within<T>(work: Promise<T> | T, milliseconds: number, fallback: (error: unknown) => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([Promise.resolve(work), new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('timeout')), milliseconds); })]).catch(error => fallback(error)).finally(() => { if (timer) clearTimeout(timer); });
}
type LoginObservation = 'observed' | 'absent' | 'unknown';
function observeLogin(probe: () => LoginObservation | Promise<LoginObservation>): Promise<LoginObservation> {
  return within(Promise.resolve().then(probe), loginObservationTimeoutMilliseconds, () => 'unknown');
}
function launchNames(plan: ProviderLaunchEnvironmentPlan, parameters: AgentProfile['parameters']): string[] {
  const parameterNames = Object.entries(plan.parameterValues ?? {})
    .filter(([, source]) => typeof parameters[source.parameter] === 'string').map(([name]) => name);
  return [...new Set([
    ...Object.keys(plan.fixed), ...plan.stateDirectoryNames, ...parameterNames,
    ...(plan.homeChildDirectory ? ['HOME'] : []), ...(plan.credentialName ? [plan.credentialName] : []),
  ])].sort();
}
/** The authentication a Profile gets when a Principal picked the Agent type alone: the method
 * the Provider names as its default, else the account's own login first, then a login inside the
 * Profile's directory, then none. A manual key is never chosen for someone: it needs a credential
 * that only that person can store. */
function implicitAuthentication(provider: AgentProvider): AuthenticationMethod {
  const declared = provider.defaultAuthentication;
  const method = declared !== undefined && provider.authentication.includes(declared) ? declared
    : (['host-login', 'native-oauth', 'none'] as const).find(candidate => provider.authentication.includes(candidate)) ?? provider.authentication[0]!;
  if (method === 'api-key') throw new AorkError('PROVIDER_AUTH_UNSUPPORTED', `${provider.label} 只支持手动 API 凭据；请为它保存一个选择凭据的配置`, 409);
  return method;
}
export async function activate(context: ServerPluginContext) {
  const repository = agentRepository(context.repository);
  const key = await loadMasterKey(context.config.masterKeyFile); const cipher = credentialCipher(key);
  context.effect(() => () => { key?.fill(0); });
  const providers = new Map<string, AgentProvider>();
  const providerOwners = new Map<string, import('@aork/sdk/server').OwnerDescriptor>();
  const canUseConnectionCredential = (providerId: string) => isAgentProxyProvider(providerId) && Boolean(context.owner.serviceOwners[LAUNCH_OVERRIDES]);
  // Provider programs being fetched, by the Plugin that fetches them. A Plugin change waits for them.
  const installs = new Map<AbortController, string>();
  function validatedPlan(provider: Pick<AgentProvider, 'launchEnvironment' | 'parameters'>, method: AuthenticationMethod): ProviderLaunchEnvironmentPlan | undefined {
    const plan = provider.launchEnvironment?.[method as 'api-key' | 'native-oauth' | 'host-login'];
    if (!plan) return undefined;
    let parsed: ProviderLaunchEnvironmentPlan;
    try { parsed = providerLaunchEnvironmentPlanSchema.parse(structuredClone(plan)); } catch { throw new AorkError('PROVIDER_INVALID', 'Provider launch environment plan is invalid'); }
    const allowed = new Set<string>(PROVIDER_LAUNCH_ENVIRONMENT_NAMES);
    const fixedNames = new Set([...Object.keys(parsed.fixed), ...parsed.stateDirectoryNames, ...(parsed.credentialName ? [parsed.credentialName] : []), ...(parsed.homeChildDirectory ? ['HOME'] : [])]);
    for (const name of [...fixedNames, ...Object.keys(parsed.parameterValues ?? {})]) if (!allowed.has(name)) throw new AorkError('PROVIDER_INVALID', `Provider launch environment name ${name} is outside the fixed allowlist`);
    for (const [name, source] of Object.entries(parsed.parameterValues ?? {})) {
      if (method !== 'api-key' || fixedNames.has(name) || !provider.parameters.some(field => field.name === source.parameter)) {
        throw new AorkError('PROVIDER_INVALID', 'Provider launch parameter mapping is invalid');
      }
    }
    if (method === 'api-key' && !parsed.credentialName) throw new AorkError('PROVIDER_INVALID', 'API-key launch environments must declare their credential injection name');
    if (method !== 'api-key' && parsed.credentialName) throw new AorkError('PROVIDER_INVALID', `${method} launch environments must not inject a manual credential`);
    return frozen(parsed);
  }
  const register = (provider: AgentProvider, owner:import('@aork/sdk/server').OwnerDescriptor) => {
      context.verifyOwner(owner);
      const metadata = providerMetadataSchema.parse({ id: provider.id, label: provider.label, version: provider.version, authentication: provider.authentication, parameters: provider.parameters, ...(provider.defaultAuthentication !== undefined ? { defaultAuthentication: provider.defaultAuthentication } : {}), ...(provider.description !== undefined ? { description: provider.description } : {}), ...(provider.install !== undefined ? { install: provider.install } : {}), ...(provider.login !== undefined ? { login: provider.login } : {}) });
      if (!semver.valid(metadata.version) || typeof provider.parseParameters !== 'function' || typeof provider.detect !== 'function' || (provider.observeNativeLogin!==undefined&&typeof provider.observeNativeLogin!=='function') || (provider.observeHostLogin!==undefined&&typeof provider.observeHostLogin!=='function') || (provider.resolveLaunch!==undefined&&typeof provider.resolveLaunch!=='function') || (provider.installProgram!==undefined&&typeof provider.installProgram!=='function') || (provider.resolveLoginCommands!==undefined&&typeof provider.resolveLoginCommands!=='function')) throw new AorkError('PROVIDER_INVALID', 'Provider definition is invalid');
      if (provider.launch !== undefined && !validLaunch(provider.launch)) throw new AorkError('PROVIDER_INVALID', 'Provider must declare a fixed server-owned ACP launch description');
      if (provider.launch === undefined && provider.resolveLaunch === undefined) throw new AorkError('PROVIDER_INVALID', 'Provider must declare a launch description or resolve one');
      if (metadata.defaultAuthentication !== undefined && !metadata.authentication.includes(metadata.defaultAuthentication)) throw new AorkError('PROVIDER_INVALID', 'The default authentication must be one the Provider supports');
      if (provider.launchEnvironment !== undefined && (!provider.launchEnvironment || typeof provider.launchEnvironment !== 'object' || Array.isArray(provider.launchEnvironment))) throw new AorkError('PROVIDER_INVALID', 'Provider launch environment plans are invalid');
      const plans: Partial<Record<'api-key' | 'native-oauth' | 'host-login', ProviderLaunchEnvironmentPlan>> = {};
      if (provider.launchEnvironment) for (const method of ['api-key', 'native-oauth', 'host-login'] as const) { const plan = validatedPlan(provider, method); if (plan) plans[method] = plan; }
      if (providers.has(metadata.id)) throw new AorkError('PROVIDER_CONFLICT', 'Provider ID is already registered', 409);
      const registered = frozen({ ...metadata, ...(provider.launch === undefined ? {} : { launch: structuredClone(provider.launch) }), ...(Object.keys(plans).length ? { launchEnvironment: plans } : {}), parseParameters: provider.parseParameters.bind(provider), detect: provider.detect.bind(provider), ...(provider.resolveLaunch?{resolveLaunch:provider.resolveLaunch.bind(provider)}:{}), ...(provider.installProgram?{installProgram:provider.installProgram.bind(provider)}:{}), ...(provider.resolveLoginCommands?{resolveLoginCommands:provider.resolveLoginCommands.bind(provider)}:{}), ...(provider.observeNativeLogin?{observeNativeLogin:provider.observeNativeLogin.bind(provider)}:{}), ...(provider.observeHostLogin?{observeHostLogin:provider.observeHostLogin.bind(provider)}:{}) }); providers.set(metadata.id, registered); providerOwners.set(metadata.id, owner);
      return () => { if (providers.get(metadata.id) === registered) { providers.delete(metadata.id); providerOwners.delete(metadata.id); } };
    };
  const registry:Omit<AgentProviderRegistry,'register'>={
    owner(id) {const owner=providerOwners.get(id);if(!owner)throw new AorkError('PROVIDER_UNAVAILABLE','Agent Provider is unavailable',409);context.verifyOwner(owner);return Object.freeze({pluginId:owner.pluginId,version:owner.version});},
    get: id => providers.get(id), list: () => [...providers.values()].sort((a, b) => a.id.localeCompare(b.id)),
  };
  async function detectProvider(provider: AgentProvider, signal?: AbortSignal): Promise<z.infer<typeof detectionSchema>> {
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const linked = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
      return detectionSchema.parse(await Promise.race([
        Promise.resolve().then(() => provider.detect({ signal: linked })),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('Provider detection timed out')); }, detectionTimeoutMilliseconds); }),
      ]));
    } catch { return { status: 'unavailable', reason: 'provider-failed' }; }
    finally { if (timer) clearTimeout(timer); controller.abort(); }
  }
  async function loginCommands(provider: AgentProvider) {
    if (!provider.resolveLoginCommands) return provider.login;
    const signal = AbortSignal.timeout(loginObservationTimeoutMilliseconds);
    const resolved = await within(Promise.resolve().then(() => provider.resolveLoginCommands!({ signal })), loginObservationTimeoutMilliseconds, () => undefined);
    const parsed = providerLoginSchema.safeParse(resolved);
    return parsed.success ? parsed.data : provider.login;
  }
  async function described(provider: AgentProvider, detection: z.infer<typeof detectionSchema>, hostLogin?: 'observed' | 'absent' | 'unknown') {
    const login = detection.status === 'available' ? await loginCommands(provider) : provider.login;
    return { ...providerMetadataSchema.parse({ id: provider.id, label: provider.label, version: provider.version, authentication: provider.authentication, parameters: provider.parameters, ...(provider.defaultAuthentication !== undefined ? { defaultAuthentication: provider.defaultAuthentication } : {}), ...(provider.description !== undefined ? { description: provider.description } : {}), ...(provider.install !== undefined ? { install: provider.install } : {}), ...(login !== undefined ? { login } : {}), ...(hostLogin !== undefined ? { hostLogin } : {}) }), detection };
  }
  /** The command a maintainer runs to sign in for one authentication method, or a fixed fallback. */
  async function signInHint(provider: AgentProvider, method: AuthenticationMethod, stateDirectory?: string): Promise<string> {
    const command = formatAgentLoginCommand(await loginCommands(provider), method, stateDirectory);
    return command ? `请先在服务器上运行：${command}` : `请先在服务器上完成 ${provider.label} 登录`;
  }
  const broker: CredentialBroker = {
    resolveApiKey(reference, providerId, transaction) {
      const row = repository.credential(reference, transaction);
      if (!row || row.credential.providerId !== providerId) throw new AorkError('CREDENTIAL_REFERENCE_INVALID', 'Credential reference is missing or belongs to a different Provider', 409);
      return cipher.decrypt(row.encrypted, reference, providerId);
    },
  };
  const launchBindings=new WeakMap<object,{provider:AgentProvider;owner:import('@aork/sdk/server').OwnerDescriptor;plan?:ProviderLaunchEnvironmentPlan;profile:AgentProfile}>();
  const profileEvents = { 'agents.profileCreated': { version: 1, payload: profileSchema }, 'agents.profileEdited': { version: 1, payload: profileSchema } } as const;
  // Concurrent requests for the same Agent and origin use one Profile.
  const defaults = new Map<string, Promise<AgentProfileSnapshot>>();
  async function ensureProfile(providerId: string, principal: string, origin: NonNullable<AgentProfile['origin']>): Promise<AgentProfileSnapshot> {
    if (origin === 'connection' && !canUseConnectionCredential(providerId)) {
      throw new AorkError('PROVIDER_AUTH_UNSUPPORTED', '此 Agent 暂不支持使用连接凭据。', 409);
    }
    const existing = repository.profiles().find(profile => profile.origin === origin && profile.providerId === providerId);
    if (existing) return service.snapshot(existing.id);
    const key = `${providerId}:${origin}`;
    let task = defaults.get(key);
    if (!task) {
      task = (async () => {
        const provider = registry.get(providerId);
        if (!provider) throw new AorkError('PROVIDER_UNAVAILABLE', 'Choose a registered Agent Provider', 409);
        const authentication = origin === 'connection' ? 'api-key' : implicitAuthentication(provider);
        const profile = await prepareProfile({ name: provider.label, providerId, parameters: {}, versionRequirement: '*', authentication, credentialRef: null }, undefined, origin);
        // Directory creation does not hold a transaction. Keep a default that landed meanwhile.
        const landed = repository.profiles().find(candidate => candidate.origin === origin && candidate.providerId === providerId);
        if (landed) return service.snapshot(landed.id);
        context.transactions.run(tx => {
          repository.insertProfile(tx, profile);
          context.publishEvents(tx, principal, [{ type: 'agents.profileCreated', version: 1, entityId: profile.id, payload: profile }], profileEvents);
        });
        return service.snapshot(profile.id);
      })().finally(() => { defaults.delete(key); });
      defaults.set(key, task);
    }
    return task;
  }
  const service: AgentProfilesService = {
    ensureDefault: (providerId, principal) => ensureProfile(providerId, principal, 'default'),
    ensureConnectionDefault: (providerId, principal) => ensureProfile(providerId, principal, 'connection'),
    async prepareLaunch(selection) {
      const profile=service.snapshot(selection.id); const provider=registry.get(profile.providerId)!;
      if(profile.revision!==selection.revision||profile.providerDefinitionVersion!==selection.providerDefinitionVersion)throw new AorkError('PROFILE_REVISION_CHANGED','Saved Session configuration changed. Create a Session with the current Profile explicitly.',409);
      // Providers without a declared plan for the Profile's authentication method stay
      // unlaunchable, except that no credentials at all ('none', and an account's own login)
      // need only the Runtime's host environment.
      const plan=profile.authentication==='none'?undefined:provider.launchEnvironment?.[profile.authentication];
      if(profile.authentication!=='none'&&profile.authentication!=='host-login'&&!plan)throw new AorkError('PROVIDER_LAUNCH_AUTH_UNSUPPORTED','This Provider needs its explicit credential injection or native authentication integration before it can run',409);
      // The selected connection can replace the default credential. Resolve it at spawn,
      // when the Runtime has the workspace and the binding that will actually be used.
      if (profile.authentication === 'api-key' && !canUseConnectionCredential(profile.providerId)) {
        broker.resolveApiKey(profile.credentialRef!, profile.providerId);
      }
      if(!(await validDirectory(profile.stateDirectory)))throw new AorkError('AGENT_STATE_DIRECTORY_INVALID','Native state directory is unavailable',409);
      if(plan?.homeChildDirectory){const homeDirectory=join(profile.stateDirectory,plan.homeChildDirectory);try{await mkdir(homeDirectory,{recursive:true,mode:0o700});if(!(await validDirectory(homeDirectory)))throw new Error('Home directory unavailable');}catch{throw new AorkError('AGENT_STATE_DIRECTORY_INVALID','Agent state needs an owner-only, unredirected server directory',503);}}
      const controller=new AbortController(); let timer:ReturnType<typeof setTimeout>|undefined;
      try {const detection=detectionSchema.parse(await Promise.race([Promise.resolve().then(()=>provider.detect({signal:controller.signal})),new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new AorkError('PROVIDER_UNAVAILABLE','Provider detection did not finish',409));},detectionTimeoutMilliseconds);})]));
        if(detection.status!=='available'||!semver.satisfies(detection.version,profile.versionRequirement))throw new AorkError('PROVIDER_UNAVAILABLE',detection.status==='unavailable'&&detection.reason==='adapter-missing'?`${provider.label} 的 ACP 适配器未安装；请在 Agent 设置中安装`:'Provider binary is unavailable or outside the saved version range',409);
        if(!(await validDirectory(profile.stateDirectory)))throw new AorkError('AGENT_STATE_DIRECTORY_INVALID','Native state directory changed during launch validation',409);
        // The program is looked up on the execution host now and frozen with the Run: a later
        // install or PATH change never redirects a Run that was already accepted.
        const launch=provider.resolveLaunch
          ? await within(provider.resolveLaunch({parameters:profile.parameters,environment:pickEnvironment(await resolveLoginShellEnvironment(),HOST_LAUNCH_ENVIRONMENT_NAMES),signal:controller.signal}),detectionTimeoutMilliseconds,error=>{if(isAorkError(error))throw error;throw new AorkError('PROVIDER_UNAVAILABLE','Provider launch validation failed',409);})
          : structuredClone(provider.launch!);
        if(!validLaunch(launch))throw new AorkError('PROVIDER_INVALID','Provider resolved an invalid launch description',409);
        if(profile.authentication==='host-login'&&provider.observeHostLogin&&await observeLogin(provider.observeHostLogin)==='absent')throw new AorkError('NATIVE_AUTHENTICATION_REQUIRED',`${provider.label}：服务器账号尚未登录。${await signInHint(provider,'host-login')}`,409);
        if(profile.authentication==='native-oauth'&&provider.observeNativeLogin&&await observeLogin(()=>provider.observeNativeLogin?.({stateDirectory:profile.stateDirectory})??'unknown')==='absent')throw new AorkError('NATIVE_AUTHENTICATION_REQUIRED',`此配置尚未在隔离目录登录 ${provider.label}。${await signInHint(provider,'native-oauth',profile.stateDirectory)}`,409);
        const preparedPlan = launch.nativeExecutable ? {
          ...plan,
          stateDirectoryNames: plan?.stateDirectoryNames ?? [],
          fixed: { ...plan?.fixed, [launch.nativeExecutable.name]: launch.nativeExecutable.path },
        } : plan;
        const environmentNames = preparedPlan ? launchNames(preparedPlan, profile.parameters) : undefined;
        const snapshot=frozen({profile,providerOwner:registry.owner(profile.providerId),launch, detectedVersion:detection.version,providerDefinitionVersion:provider.version,...(environmentNames?{environmentNames}:{})});launchBindings.set(snapshot,{provider,owner:providerOwners.get(profile.providerId)!,...(preparedPlan?{plan:preparedPlan}:{}),profile});return snapshot;
      } catch(error) {if(error instanceof AorkError)throw error;throw new AorkError('PROVIDER_UNAVAILABLE','Provider launch validation failed',409);} finally{if(timer)clearTimeout(timer);controller.abort();}
    },
    validateLaunch(snapshot,tx) {const binding=launchBindings.get(snapshot);if(!binding)throw new AorkError('LAUNCH_SNAPSHOT_INVALID','Use an actual prepared launch snapshot',409);context.verifyOwner(binding.owner);const current=service.snapshot(snapshot.profile.id,tx);if(current.revision!==snapshot.profile.revision||current.providerDefinitionVersion!==snapshot.providerDefinitionVersion||providerOwners.get(current.providerId)!==binding.owner||registry.get(current.providerId)!==binding.provider)throw new AorkError('PROFILE_REVISION_CHANGED','The launch configuration changed before acceptance',409);},
    snapshot(id, transaction) {
    const profile = repository.profile(id, transaction); if (!profile) throw new AorkError('PROFILE_UNAVAILABLE', 'Agent Profile is unavailable', 404);
    const provider = registry.get(profile.providerId); if (!provider) throw new AorkError('PROVIDER_UNAVAILABLE', 'Agent Provider is not registered', 409);
    return frozen({ ...structuredClone(profile), providerDefinitionVersion: provider.version });
  } };
  context.provideScoped<AgentProviderRegistry>(AGENT_PROVIDER_REGISTRY,owner=>Object.freeze({...registry,register:(provider:AgentProvider)=>register(provider,owner)})); context.provide(CREDENTIAL_BROKER, broker); context.provide(AGENT_PROFILES_SERVICE, service);
  // One-use in-memory spawn authorizations, bound to the exact prepared snapshot
  // and the accepted Run identity. Grants, assembled values and decrypted secrets
  // never enter persisted launches, receipts, facts, events or diagnostics.
  context.provideScoped<LaunchEnvironmentService>(LAUNCH_ENVIRONMENT, consumer => {
    const grants = new Map<object, { run: Readonly<{runId:string;generation:number;hostEpoch:string}>; binding: {provider:AgentProvider;owner:import('@aork/sdk/server').OwnerDescriptor;plan?:ProviderLaunchEnvironmentPlan;profile:AgentProfile} }>();
    function authority() {
      context.verifyOwner(consumer);
      const selected = context.owner.serviceOwners['aork.runtime.acp@1'];
      if (consumer.hostEpoch !== context.owner.hostEpoch || consumer.pluginGraphHash !== context.owner.pluginGraphHash || selected?.pluginId !== consumer.pluginId || selected.version !== consumer.version) throw new AorkError('LAUNCH_ENVIRONMENT_OWNER_INVALID', 'Only the current selected Runtime may hold launch environment grants', 409);
    }
    return Object.freeze<LaunchEnvironmentService>({
      bind(snapshot: AgentLaunchSnapshot, run: Readonly<{runId:string;generation:number;hostEpoch:string}>) {
        authority();
        const binding = launchBindings.get(snapshot);
        if (!binding || !providers.get(binding.profile.providerId) || providers.get(binding.profile.providerId) !== binding.provider) throw new AorkError('LAUNCH_SNAPSHOT_INVALID', 'Use an actual prepared launch snapshot', 409);
        if (run.hostEpoch !== context.owner.hostEpoch) throw new AorkError('LAUNCH_GRANT_STALE', 'The launch environment grant no longer matches this Host', 409);
        const names = binding.plan ? launchNames(binding.plan, binding.profile.parameters) : [];
        const grant = Object.freeze({ environmentNames: Object.freeze([...names]) });
        grants.set(grant, { run, binding });
        return grant;
      },
      consume(grant, apply, resolveOverrides) {
        authority();
        const entry = grants.get(grant);
        grants.delete(grant);
        if (!entry) throw new AorkError('LAUNCH_ENVIRONMENT_GRANT_INVALID', 'The launch environment grant is unknown, already used or expired', 409);
        const { plan, profile } = entry.binding;
        const overrides = resolveOverrides?.() ?? {};
        const environment: Record<string,string> = {};
        if (plan) {
          for (const [name, value] of Object.entries(plan.fixed)) environment[name] = value;
          for (const [name, source] of Object.entries(plan.parameterValues ?? {})) {
            const value = profile.parameters[source.parameter];
            if (value === undefined) continue;
            if (typeof value !== 'string' || value.includes('\0')) throw new AorkError('LAUNCH_ENVIRONMENT_GRANT_INVALID', 'Provider launch parameter is invalid', 409);
            environment[name] = source.value === 'state-directory' ? profile.stateDirectory : value;
          }
          for (const name of plan.stateDirectoryNames) environment[name] = profile.stateDirectory;
          if (plan.homeChildDirectory) environment.HOME = join(profile.stateDirectory, plan.homeChildDirectory);
          if (plan.credentialName && !Object.hasOwn(overrides, plan.credentialName)) {
            if (profile.authentication !== 'api-key') throw new AorkError('LAUNCH_ENVIRONMENT_GRANT_INVALID', 'The grant no longer matches an API-key Profile', 409);
            if (!profile.credentialRef) throw new AorkError('CREDENTIAL_REFERENCE_INVALID', '官方直连需要 API Key。请在该 Agent 的登录设置中选择官方直连凭据，或设置一个带凭据的连接。', 409);
            environment[plan.credentialName] = broker.resolveApiKey(profile.credentialRef, profile.providerId);
          }
        }
        try { apply(Object.freeze({ ...environment }), overrides); } finally { for (const name of Object.keys(environment)) delete environment[name]; }
      },
    });
  });
  async function validDirectory(directory: string) {
    try { const facts = await stat(directory); return await realpath(directory) === directory && facts.isDirectory() && (facts.mode & 0o077) === 0 && (!process.getuid || facts.uid === process.getuid()); } catch { return false; }
  }
  async function prepareProfile(input: AgentProfileInput, existing?: AgentProfile, origin?: AgentProfile['origin']) {
    const provider = registry.get(input.providerId); if (!provider) throw new AorkError('PROVIDER_UNAVAILABLE', 'Choose a registered Agent Provider', 409);
    if (!semver.validRange(input.versionRequirement)) throw new AorkError('PROVIDER_VERSION_INVALID', 'Version requirement must be a valid semantic version range');
    if (!provider.authentication.includes(input.authentication)) throw new AorkError('PROVIDER_AUTH_UNSUPPORTED', 'Provider does not support this authentication method');
    let parameters: AgentProfile['parameters'];
    try { parameters = profileInputSchema.parse({ ...input, parameters: provider.parseParameters(structuredClone(input.parameters), input.authentication) }).parameters; } catch { throw new AorkError('PROVIDER_PARAMETERS_INVALID', 'Parameters do not match the selected Provider'); }
    if (input.authentication === 'api-key') {
      if (input.credentialRef) broker.resolveApiKey(input.credentialRef, input.providerId);
      else if (!canUseConnectionCredential(input.providerId)) throw new AorkError('CREDENTIAL_REFERENCE_INVALID', 'Choose a valid credential reference', 409);
    } else if (input.credentialRef !== null) throw new AorkError('CREDENTIAL_REFERENCE_INVALID', 'This authentication method does not use a manual credential reference');
    const id = existing?.id ?? randomUUID();
    // A profile's directory is server-generated, never accepted as browser launch configuration.
    const providerDirectory = join(context.directories.pluginState, input.providerId);
    const stateDirectory = join(providerDirectory, id);
    try {
      const stateRoot = dirname(context.directories.pluginState);
      await mkdir(stateRoot, { recursive: true, mode: 0o700 });
      if (!(await validDirectory(stateRoot))) throw new Error('State storage root unavailable');
      await mkdir(context.directories.pluginState, { recursive: true, mode: 0o700 });
      if (!(await validDirectory(context.directories.pluginState))) throw new Error('State root unavailable');
      await mkdir(providerDirectory, { recursive: true, mode: 0o700 });
      if (!(await validDirectory(providerDirectory))) throw new Error('Provider state root unavailable');
      await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
      if (!(await validDirectory(stateDirectory))) throw new Error('State directory unavailable');
    } catch { throw new AorkError('AGENT_STATE_DIRECTORY_INVALID', 'Agent state needs an owner-only, unredirected server directory', 503); }
    return profileSchema.parse({ ...input, parameters, id, revision: (existing?.revision ?? 0) + 1, stateDirectory, ...(origin ? { origin } : {}) });
  }
  function credentialStatus(profile: Pick<AgentProfile, 'authentication' | 'credentialRef' | 'providerId'>, nativeLogin: 'observed' | 'absent' | 'unknown' = 'unknown', hostLogin: 'observed' | 'absent' | 'unknown' = 'unknown'): AgentsOverview['profiles'][number]['credentialStatus'] {
    if (profile.authentication === 'none') return 'not-required';
    if (profile.authentication === 'host-login') return hostLogin === 'observed' ? 'host-login-observed' : hostLogin === 'absent' ? 'host-login-absent' : 'host-login-unknown';
    if (profile.authentication === 'native-oauth') return nativeLogin === 'observed' ? 'native-login-metadata' : nativeLogin === 'absent' ? 'native-directory-only' : 'native-login-unknown';
    if (!profile.credentialRef && canUseConnectionCredential(profile.providerId)) return 'connection-managed';
    const row = profile.credentialRef ? repository.credential(profile.credentialRef) : undefined;
    if (!row || row.credential.providerId !== profile.providerId) return 'missing-reference';
    if (!cipher.available) return 'missing-key';
    try { broker.resolveApiKey(row.credential.id, profile.providerId); return 'ready'; } catch { return 'unreadable'; }
  }
  const selectionKey = (identity: string) => `selection-options:${identity}`;
  function selectionOptions(identity: string) {
    return agentSelectionOptionsSchema.parse(context.state.get(selectionKey(identity)) ?? { hiddenProviderIds: [] });
  }
  context.query('agents.selectionOptions', { access: 'authenticated', execute: request => selectionOptions(request.identity!) });
  context.command('agents.setSelectionOption', { access: 'authenticated', execute(payload, request) {
    const { providerId, visible } = setAgentSelectionOptionSchema.parse(payload);
    if (!registry.get(providerId)) throw new AorkError('PROVIDER_UNAVAILABLE', 'Agent Provider is not registered', 404);
    const hidden = new Set(selectionOptions(request.identity!).hiddenProviderIds);
    if (visible) hidden.delete(providerId);
    else hidden.add(providerId);
    const next = agentSelectionOptionsSchema.parse({ hiddenProviderIds: [...hidden].sort() });
    context.state.set(selectionKey(request.identity!), next);
    return next;
  } });
  context.query('agents.overview', { access: 'authenticated', async execute(request) {
    const saved = repository.profiles();
    const detected = await Promise.all(registry.list().map(async provider => {
      // A type that auto-creates its default Profile with the account's own login — no parameters,
      // default authentication host-login — is observed at the Provider level while no host-login
      // Profile of it is saved yet; once one is saved, that Profile's own row carries the same
      // observation. Failures fall back to 'unknown' and never fail the overview.
      const observe = provider.observeHostLogin && provider.parameters.every(field => field.optional) && provider.defaultAuthentication === 'host-login' && !saved.some(profile => profile.providerId === provider.id && profile.authentication === 'host-login');
      const [detection, hostLogin] = await Promise.all([
        detectProvider(provider),
        observe ? observeLogin(provider.observeHostLogin!) : Promise.resolve(undefined),
      ]);
      return described(provider, detection, hostLogin);
    }));
    const profiles = await Promise.all(saved.map(async profile => {
      const provider = detected.find(candidate => candidate.id === profile.providerId);
      // Mere directory existence is never login proof; only Provider-owned,
      // metadata-only observation can mark a login as observed.
      let nativeLogin: 'observed' | 'absent' | 'unknown' = 'unknown'; let hostLogin: 'observed' | 'absent' | 'unknown' = 'unknown';
      const registered = registry.get(profile.providerId);
      if (registered?.observeNativeLogin && profile.authentication === 'native-oauth') nativeLogin = await observeLogin(() => registered.observeNativeLogin?.({ stateDirectory: profile.stateDirectory }) ?? 'unknown');
      if (registered?.observeHostLogin && profile.authentication === 'host-login') hostLogin = await observeLogin(registered.observeHostLogin);
      const credential = credentialStatus(profile, nativeLogin, hostLogin);
      const needsLocalCredential = profile.authentication === 'api-key' && !canUseConnectionCredential(profile.providerId);
      let reason: AgentsOverview['profiles'][number]['reason'] = !provider ? 'provider-missing' : provider.detection.status === 'unavailable' ? provider.detection.reason : !semver.satisfies(provider.detection.version, profile.versionRequirement) ? 'unsupported-version' : needsLocalCredential && credential !== 'ready' ? 'credential-unavailable' : null;
      // Match launch admission: a confirmed absence needs sign-in, while an unknown result can try starting.
      if (!reason && profile.authentication === 'native-oauth' && nativeLogin === 'absent') reason = 'native-authentication-required';
      if (!reason && profile.authentication === 'host-login' && hostLogin === 'absent') reason = 'native-authentication-required';
      if (!reason && !(await validDirectory(profile.stateDirectory))) reason = 'state-directory-unavailable';
      return { profile, availability: reason ? 'unavailable' : 'available', reason, credentialStatus: credential };
    }));
    return overviewSchema.parse({ ...selectionOptions(request.identity!), providers: detected, profiles, credentials: repository.credentials().map(credential => ({ ...credential, status: credentialStatus({ authentication: 'api-key', providerId: credential.providerId, credentialRef: credential.id }) })), credentialStorage: { status: cipher.available ? 'ready' : 'missing-key', message: cipher.available ? 'Manual credentials use encrypted storage; readiness means local decryption only, not verified remote authentication. Native OAuth files use owner-only directory protection.' : 'Manual credentials require a separately configured, owner-only 32-byte master key file. Native OAuth files use directory protection only.' } });
  } });
  // Fetching a Provider's program is explicit maintainer work outside any transaction: nothing
  // durable changes, and a Plugin change that touches the fetching Plugin waits for it.
  context.command('agents.installAdapter', { access: 'authenticated', async execute(payload) {
    const { providerId } = installAdapterSchema.parse(payload);
    const provider = registry.get(providerId);
    if (!provider?.installProgram) throw new AorkError('ADAPTER_INSTALL_UNSUPPORTED', provider ? `${provider.label} 不支持自动安装；请按其说明在服务器上安装` : 'Agent Provider is not registered', 409);
    const owner = providerOwners.get(providerId)!;
    const controller = new AbortController(); installs.set(controller, owner.pluginId);
    const timer = setTimeout(() => controller.abort(), installTimeoutMilliseconds);
    try { await provider.installProgram({ signal: controller.signal }); }
    catch (error) { if (isAorkError(error)) throw error; throw new AorkError('ADAPTER_INSTALL_FAILED', `${provider.label} 的适配器安装失败；请检查服务器网络与 npm 后重试`, 503); }
    finally { clearTimeout(timer); installs.delete(controller); }
    return described(provider, await detectProvider(provider));
  } });
  context.lifecycleGuard({ acquireChange(affected) { return { state: [...installs.values()].some(pluginId => affected.includes(pluginId)) ? 'busy' : 'idle', release() { /* an install holds nothing a release could end */ } }; } });
  context.durableCommand('agents.storeCredential', {
    version: 1, payload: storeCredentialSchema, result: credentialSchema, events: { 'agents.credentialStored': { version: 1, payload: credentialSchema } },
    prepare(payload) {
      const provider = registry.get(payload.providerId); if (!provider?.authentication.includes('api-key')) throw new AorkError('PROVIDER_AUTH_UNSUPPORTED', 'Choose a Provider supporting manual API credentials');
      const credential = { id: randomUUID(), providerId: payload.providerId, label: payload.label, kind: 'api-key' as const };
      return { credential, encrypted: cipher.encrypt(payload.secret, credential.id, credential.providerId) };
    },
    execute(_payload, prepared, transaction) {
      repository.insertCredential(transaction, prepared.credential, prepared.encrypted);
      return { result: prepared.credential, events: [{ type: 'agents.credentialStored', version: 1, entityId: prepared.credential.id, payload: prepared.credential }] };
    },
  });
  context.durableCommand('agents.createProfile', {
    version: 1, payload: profileInputSchema, result: profileSchema, events: profileEvents,
    prepare: payload => prepareProfile(payload),
    execute(_payload, profile, transaction) { repository.insertProfile(transaction, profile); return { result: profile, events: [{ type: 'agents.profileCreated', version: 1, entityId: profile.id, payload: profile }] }; },
  });
  context.durableCommand('agents.editProfile', {
    version: 1, payload: editProfileSchema, result: profileSchema, events: profileEvents,
    prepare(payload) {
      const existing = repository.profile(payload.id); if (!existing) throw new AorkError('PROFILE_UNAVAILABLE', 'Agent Profile is unavailable', 404);
      if (existing.revision !== payload.expectedRevision) throw new AorkError('PROFILE_REVISION_CONFLICT', 'Agent Profile changed; reload before editing', 409);
      return prepareProfile(profileInputSchema.parse({ name: payload.name, providerId: payload.providerId, parameters: payload.parameters, versionRequirement: payload.versionRequirement, authentication: payload.authentication, credentialRef: payload.credentialRef }), existing);
    },
    execute(payload, profile, transaction: SyncTransaction) {
      if (repository.profile(payload.id, transaction)?.revision !== payload.expectedRevision) throw new AorkError('PROFILE_REVISION_CONFLICT', 'Agent Profile changed; reload before editing', 409);
      repository.updateProfile(transaction, profile); return { result: profile, events: [{ type: 'agents.profileEdited', version: 1, entityId: profile.id, payload: profile }] };
    },
  });
}
