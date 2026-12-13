import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fixtureArchive } from './fixture-build-cache.js';
import type { Bootstrap, DistributionProfile } from '@aork/sdk';

/** The switch file that turns on the optional test Providers ('Controlled Plain Agent' and
 * 'Installable Agent'); the plugin reads it once at startup. A test enables them by writing it
 * inside its `augment` hook — the same hook may re-enable the real `providers-acp` catalogue,
 * which this Host disables by default so `agents.overview` never probes the machine's own
 * adapters (and can never launch one), and the profile is applied only after `augment` returns. */
export function extraProvidersFlag(directory: string): string { return join(directory, 'extra-providers.enabled'); }

/** A real independently loaded Provider package; its Provider list is fully controlled here. */
export async function sessionHost(replacement: boolean | 'turns' | 'artifacts' = false, augment?: (options:{directory:string;distributionDir:string;profile:DistributionProfile;hostArguments:string[];serverArguments:string[]})=>Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'aork-sessions-'));
  const distributionDir = join(directory, 'distribution'); await cp('dist', distributionDir, { recursive: true });
  const provider = join(distributionDir, 'plugins/session-test-agent/0.1.0'); await mkdir(provider, { recursive: true });
  const executable = join(directory, 'controlled-agent.mjs');
  await writeFile(executable, "if (process.argv[2] === '--version') console.log('1.2.3'); else process.exitCode = 2;");
  await writeFile(join(provider, 'aork.plugin.json'), JSON.stringify({ manifestVersion: 1, id: 'session-test-agent', version: '0.1.0', sdkRange: '^0.1.0', server: 'server.js', requires: ['aork.agent.providers@1'], ui: { providers: [] } }));
  await writeFile(join(provider, 'server.js'), `export async function activate(context) {
    const { existsSync } = await import('node:fs'); const registry = context.service('aork.agent.providers@1');
    const launch = { executable: process.execPath, arguments: [${JSON.stringify(executable)}], protocol: 'acp-stdio' };
    // Detection is fixed: it spawns nothing, so concurrent reads stay deterministic and fast.
    const detect = () => ({ status: 'available', version: '1.2.3' });
    const noParameters = value => { if (Object.keys(value).length) throw new Error('invalid parameters'); return value; };
    const disposers = [registry.register({ id: 'session.test', label: 'Controlled Agent', version: '1.2.0', authentication: ['none'], parameters: [{name:'model',label:'Model',type:'string'}], launch, parseParameters(value) { if (Object.keys(value).some(key => key !== 'model')) throw new Error('invalid parameters'); return value; }, detect }, context.owner)];
    // Three further test Providers stay unregistered until the test writes the switch file: the
    // plain type walks the providerId creation path, the installable one exercises adapter
    // install and host-login observation, and the hostlogin one has no saved Profile at all so
    // the Provider-level login observation and the type row's own sign-in line are exercised —
    // none of them ever touch the machine's real adapters.
    if (existsSync(${JSON.stringify(extraProvidersFlag(directory))})) {
      disposers.push(registry.register({ id: 'session.plain', label: 'Controlled Plain Agent', version: '1.2.0', authentication: ['none'], parameters: [], launch, parseParameters: noParameters, detect }, context.owner));
      let installed = false; let hostLogin = false;
      context.command('test.installableState', { access: 'authenticated', execute(payload) { if (payload.installed !== undefined) installed = payload.installed === true; if (payload.hostLogin !== undefined) hostLogin = payload.hostLogin === true; return { installed, hostLogin }; } });
      disposers.push(registry.register({ id: 'session.installable', label: 'Installable Agent', version: '1.2.0', authentication: ['host-login'], parameters: [], launch, parseParameters: noParameters, install: { kind: 'npm', package: 'controlled-installable-agent', version: '1.0.0' }, login: [{ authentication: 'host-login', command: ['controlled-installable-agent', 'login', '--state-directory', '{stateDirectory}'] }], detect() { return installed ? detect() : { status: 'unavailable', reason: 'adapter-missing', installable: true }; }, installProgram() { installed = true; }, observeHostLogin() { return hostLogin ? 'observed' : 'absent'; } }, context.owner));
      let hostloginObserved = false;
      context.command('test.hostloginState', { access: 'authenticated', execute(payload) { if (payload.observed !== undefined) hostloginObserved = payload.observed === true; return { observed: hostloginObserved }; } });
      disposers.push(registry.register({ id: 'session.hostlogin', label: 'Host-login Agent', version: '1.2.0', authentication: ['host-login'], defaultAuthentication: 'host-login', parameters: [], launch, parseParameters: noParameters, login: [{ authentication: 'host-login', command: ['controlled-hostlogin-agent', 'login'] }], detect, observeHostLogin() { return hostloginObserved ? 'observed' : 'absent'; } }, context.owner));
    }
    context.effect(() => () => { for (const dispose of disposers) dispose(); });
  }`);
  const archivePolicy = join(distributionDir, 'plugins/session-archive-policy/0.1.0'); await mkdir(archivePolicy, { recursive: true });
  await writeFile(join(archivePolicy, 'aork.plugin.json'), JSON.stringify({ manifestVersion: 1, id: 'session-archive-policy', version: '0.1.0', sdkRange: '^0.1.0', server: 'server.js', requires: ['aork.sessions@1'], ui: { providers: [] } }));
  await writeFile(join(archivePolicy, 'server.js'), `export function activate(context) {
    let blocked = false; let dispose;
    const register = () => context.service('aork.sessions@1').registerArchiveParticipant({ id: 'session-archive-policy', assertCanArchive() { if (blocked) { const error = new Error('Archive policy requires execution to stop first'); Object.assign(error, { name: 'AorkError', code: 'ARCHIVE_EXECUTION_BLOCKED', status: 409 }); throw error; } } });
    context.command('test.archivePolicy', { access: 'authenticated', execute(payload) { blocked = payload.blocked === true; if (payload.enabled === false) dispose(); else if (payload.enabled === true) dispose = register(); return { blocked }; } });
    context.effect(() => { dispose = register(); return () => dispose(); });
  }`);
  const profile = JSON.parse(await readFile('profiles/personal-server.json', 'utf8'));
  profile.plugins.push({ id: 'session-test-agent', version: '0.1.0', enabled: true });
  profile.plugins.push({ id: 'session-archive-policy', version: '0.1.0', enabled: true });
  // The built-in ACP catalogue is off here: this Host owns the Provider list with its controlled
  // Providers, and the real catalogue would detect whatever the machine has installed (and could
  // launch a real account's agent). A test that needs it re-enables the entry in `augment`.
  for (const plugin of profile.plugins) if (['providers-acp', 'agent-applications'].includes(plugin.id)) plugin.enabled = false;
  if (replacement) {
    const pluginId = replacement === 'turns' ? 'independent-turn-view' : replacement === 'artifacts' ? 'independent-artifacts-view' : 'independent-session-view';
    profile.plugins.push({ id: pluginId, version: '0.1.0', enabled: true });
    if (replacement === 'artifacts') for (const name of ['registration', 'list', 'versions', 'preview']) profile.ui.providers[`aork.artifacts.${name}@1`] = `${pluginId}:${name}`;
    else for (const name of replacement === 'turns' ? ['composer', 'messages', 'tools'] : ['rows', 'create', 'detail']) profile.ui.providers[`aork.sessions.${name}@1`] = `${pluginId}:${name}`;
  }
  const hostArguments:string[]=[];const serverArguments:string[]=[];await augment?.({directory,distributionDir,profile,hostArguments,serverArguments});
  const options = { dataDir: join(directory, 'data'), distributionDir, port: 0, insecureLoopback: true };
  const profileFile = join(directory, 'profile.json'); await writeFile(profileFile, JSON.stringify(profile));
  if (replacement) {
    const fixture = replacement === 'turns' ? 'tests/fixtures/turn-view' : replacement === 'artifacts' ? 'tests/fixtures/artifacts-view' : 'tests/fixtures/session-view';
    const archive = join(directory, `${replacement === 'turns' ? 'independent-turn-view' : replacement === 'artifacts' ? 'independent-artifacts-view' : 'independent-session-view'}.aork-plugin`);
    await writeFile(archive, await fixtureArchive(fixture));
    await promisify(execFile)(process.execPath, ['dist/server/main.mjs', 'plugin', 'install', archive, '--data-dir', options.dataDir, '--distribution-dir', distributionDir, '--profile', profileFile]);
  } else {
    // A never-started instance applies initial-profile.json itself at startup (apps/server/src/host.ts
    // reads it when no profile is persisted yet), so the extra `profile apply` process performed
    // exactly this write at the cost of a full Node start per sessionHost(). The CLI keeps its own
    // coverage in the plugin-install/plugin-compatibility/plugin-lifecycle tests and in the
    // crashAndRestart live-instance path below.
    await mkdir(options.dataDir, { recursive: true });
    await writeFile(join(options.dataDir, 'initial-profile.json'), JSON.stringify(profile));
  }
  async function launch(port = 0) {
    // Keep the settings extension, but do not register the machine's native OpenClaw and Pi.
    const child = spawn(process.execPath, [...hostArguments,'dist/server/main.mjs', '--data-dir', options.dataDir, '--distribution-dir', distributionDir, '--port', String(port), '--insecure-loopback', ...serverArguments], {
      env: { ...process.env, AORK_CC_SWITCH_DEPENDENCY: join(directory, 'no-native-dependency') },
    });
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    const stdout: string[] = [];
    // The Host may exit before a request reaches its standard input; the broken pipe is not the test's failure.
    child.stdin?.on('error', () => {});
    const info = await new Promise<{ url: string; accessUrl: string }>((resolve, reject) => { let output = ''; let errors = ''; child.stdout.on('data', chunk => { const text = String(chunk); stdout.push(text); output += text; const line = output.split('\n').find(line => line.includes('host.listening')); if (line) resolve(JSON.parse(line)); }); child.stderr.on('data', chunk => { errors += String(chunk); }); child.once('error', reject); child.once('exit', () => reject(new Error(`Host exited before startup: ${errors}`))); });
    return { ...info, stdout, async crash(){child.kill('SIGKILL');await exited;}, async close() { child.kill('SIGTERM'); await exited; },
      /** The explicit shutdown channel: one line on the Host's standard input, without an external signal. */
      async requestShutdown(options: { text?: string; end?: boolean } = {}) {
        const text = options.text ?? 'shutdown\n';
        if (options.end) child.stdin!.end(text); else child.stdin!.write(text);
        await exited; return child.exitCode;
      },
      /** An external signal, for the comparison the channel must not change. */
      async signal(name: NodeJS.Signals) { child.kill(name); await exited; return child.exitCode; } };
  }
  let host = await launch();
  const exchange = await fetch(host.accessUrl!, { redirect: 'manual' });
  const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!;
  let bootstrap = await (await fetch(`${host.url}/api/bootstrap`, { headers: { Cookie: cookie } })).json() as Bootstrap;
  return {
    directory, options, get host() { return host; }, cookie, get bootstrap() { return bootstrap; },
    query(name = 'sessions.overview') { return fetch(`${host.url}/api/queries/${name}`, { headers: { Cookie: cookie } }); },
    command(name: string, payload: unknown, commandId: string = crypto.randomUUID()) { return fetch(`${host.url}/api/commands/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: host.url, Cookie: cookie, 'X-Aork-CSRF': bootstrap.access.csrfToken! }, body: JSON.stringify({ apiVersion: 1, commandVersion: 1, commandId, pluginGraphHash: bootstrap.pluginGraphHash, payload }) }); },
    async offlineRestore(restore:(dataDir:string)=>Promise<void>){const port=Number(new URL(host.url).port);await host.close();try{await restore(options.dataDir);}finally{host=await launch(port);bootstrap=await(await fetch(`${host.url}/api/bootstrap`,{headers:{Cookie:cookie}})).json() as Bootstrap;}},
    async refreshBootstrap(){bootstrap=await(await fetch(`${host.url}/api/bootstrap`,{headers:{Cookie:cookie}})).json() as Bootstrap;},
    async crashAndRestart(withoutRuntime=false,beforeLaunch?:()=>Promise<void>){
      const port=Number(new URL(host.url).port);await host.crash();
      if(withoutRuntime){for(const plugin of profile.plugins)if(plugin.id==='runtime-acp')plugin.enabled=false;await writeFile(profileFile,JSON.stringify(profile));await promisify(execFile)(process.execPath,['dist/server/main.mjs','profile','apply',profileFile,'--data-dir',options.dataDir,'--distribution-dir',distributionDir]);}
      await beforeLaunch?.();host=await launch(port);bootstrap=await(await fetch(`${host.url}/api/bootstrap`,{headers:{Cookie:cookie}})).json() as Bootstrap;
    },
    async restart() { const port = Number(new URL(host.url).port); await host.close(); host = await launch(port); bootstrap = await (await fetch(`${host.url}/api/bootstrap`, { headers: { Cookie: cookie } })).json() as Bootstrap; },
    async close() { await host.close(); await rm(directory, { recursive: true, force: true }); },
  };
}
export async function sessionEnvironment(f: Awaited<ReturnType<typeof sessionHost>>, providerId = 'session.test') {
  // Give each environment its own files. Tests for shared Workspaces reuse a single environment.
  const workspaceDirectory = join(f.directory, `workspace-${crypto.randomUUID()}`);
  await mkdir(workspaceDirectory, { recursive: true });
  const workspaceResponse = await f.command('workspace.create', { workspace: { name: 'Notes', directory: workspaceDirectory } });
  if (workspaceResponse.status !== 200) throw new Error(await workspaceResponse.text());
  const workspace = (await workspaceResponse.json()).result;
  const profileResponse = await f.command('agents.createProfile', { name: 'Research Agent', providerId, parameters: { model: 'controlled-model' }, versionRequirement: '^1.0.0', authentication: 'none' });
  if (profileResponse.status !== 200) throw new Error(await profileResponse.text());
  const profile = (await profileResponse.json()).result;
  return { workspace, profile, input: { name: 'Research conversation', workspaceId: workspace.id, profileId: profile.id } };
}
