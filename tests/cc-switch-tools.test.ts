import { beforeEach, expect, test, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_PROVIDER_REGISTRY, AGENT_PROFILES_SERVICE, LAUNCH_ENVIRONMENT } from '@aork/contracts/agent';
import type { AgentProfilesService, AgentProviderRegistry, LaunchEnvironmentService } from '@aork/contracts/agent';
import { ACP_RUNTIME } from '@aork/contracts/runtime';
import type { ServerPluginContext } from '@aork/sdk/server';
import { activate as activateProfiles } from '../plugins/agent-profiles/src/server.js';
import { activate } from '../plugins/cc-switch/src/server.js';

const relay = vi.hoisted(() => ({ invoke: vi.fn(), installPi: vi.fn(), managedPi: vi.fn() }));
vi.mock('../plugins/cc-switch/src/pi-adapter.js', () => ({
  installPiAdapter: relay.installPi, managedPiAdapter: relay.managedPi,
}));
vi.mock('@aork/sdk/server', async importOriginal => ({
  ...await importOriginal<typeof import('@aork/sdk/server')>(),
  resolveLoginShellEnvironment: async () => ({ PATH: '/aork-cc-switch-test-missing' }),
}));
vi.mock('../plugins/cc-switch/src/native.js', async importOriginal => ({
  ...await importOriginal<typeof import('../plugins/cc-switch/src/native.js')>(),
  createNativeCcSwitch: () => ({
    isAvailable: () => true,
    ensureRunning: async () => relay,
    runProgramOperation: (_relay: unknown, args: unknown) => relay.invoke('run_tool_lifecycle_action', args),
  }),
}));

beforeEach(() => { relay.invoke.mockReset(); });

function bridge() {
  let execute!: (payload: unknown) => Promise<unknown>;
  const lock = vi.fn(async (_id: string, _paths: string[], run: () => Promise<unknown>) => run());
  activate({
    directories: { pluginState: '/aork-cc-switch-test' },
    owner: { serviceOwners: { [ACP_RUNTIME]: { pluginId: 'runtime-acp' } } },
    service: () => ({ withProgramMaintenance: lock }),
    command(name: string, handler: { execute: typeof execute }) {
      if (name === 'cc-switch.invoke') execute = handler.execute;
    },
    effect() {}, lifecycleGuard() {}, query() {}, resource() {}, snapshot() {}, requireCapability() {},
  } as unknown as ServerPluginContext);
  return { lock, invoke: (command: string, args: unknown) => execute({ command, args }) };
}

// Upstream 4.0.51 TOOL_NAMES. Qoder has a single row but two independent binaries.
const toolIds = [
  'claude', 'codex', 'gemini', 'grok', 'opencode', 'openclaw', 'hermes', 'pi', 'mcode',
  'kimi', 'dsh', 'agy', 'omp', 'copilot', 'codebuddy', 'qoder', 'qodercn',
];

test.each(toolIds)('CC Switch forwards %s installation to its native installer', async tool => {
  const { invoke, lock } = bridge();
  const args = { tools: [tool], action: 'install' };
  relay.invoke.mockResolvedValueOnce('installed');
  expect(await invoke('run_tool_lifecycle_action', args)).toEqual({ ok: true, value: 'installed' });
  expect(relay.invoke).toHaveBeenCalledWith('run_tool_lifecycle_action', args);
  expect(lock).toHaveBeenCalledOnce();
});

test.each(['list_tool_installations', 'probe_tool_installations', 'get_tool_versions'])(
  '%s covers every CLI, including both Qoder editions, and strips unsupported fields', async command => {
    const { invoke } = bridge();
    await invoke(command, {});
    expect(relay.invoke.mock.calls.at(-1)?.[1]).toEqual({ tools: toolIds });
    await invoke(command, { tools: ['other', ...toolIds], wslShellByTool: { codebuddy: 'bash' } });
    expect(relay.invoke.mock.calls.at(-1)?.[1]).toEqual({ tools: toolIds });
  },
);

test('a busy CodeBuddy Run prevents the native update', async () => {
  const { invoke, lock } = bridge();
  lock.mockRejectedValueOnce(new Error('program in use'));
  relay.invoke.mockResolvedValueOnce([{ tool: 'codebuddy', installs: [{ path: process.execPath }] }]);
  expect(await invoke('run_tool_lifecycle_action', { tools: ['codebuddy'], action: 'update' }))
    .toEqual({ ok: false, error: 'program in use' });
  expect(relay.invoke).toHaveBeenCalledTimes(1);
  expect(relay.invoke).toHaveBeenCalledWith('list_tool_installations', { tools: ['codebuddy'] });
});

test.each(toolIds)('%s updates and confirmed uninstalls hold the matching maintenance lock', async tool => {
  const { invoke, lock } = bridge();
  const providerId = tool === 'grok' ? 'cc-switch.grokbuild' : `cc-switch.${tool}`;
  const plan = { tool, real_path: process.execPath, command: 'uninstall' };
  relay.invoke.mockResolvedValueOnce([{ tool, installs: [{ path: process.execPath }] }]).mockResolvedValueOnce('updated');
  expect(await invoke('run_tool_lifecycle_action', { tools: [tool], action: 'update' })).toEqual({ ok: true, value: 'updated' });
  expect(lock).toHaveBeenCalledWith(providerId, expect.arrayContaining([process.execPath]), expect.any(Function));

  relay.invoke.mockResolvedValue([{ plan }]);
  expect(await invoke('prepare_tool_uninstall', { tool })).toEqual({ ok: true, value: [{ plan }] });
  const uninstall = { tools: [tool], action: 'uninstall', uninstallPlan: plan };
  expect(await invoke('run_tool_lifecycle_action', { ...uninstall, uninstallPlan: { ...plan, command: 'changed' } })).toMatchObject({ ok: false });
  expect(lock).toHaveBeenCalledTimes(1);
  relay.invoke.mockResolvedValueOnce([{ plan }]).mockResolvedValueOnce('uninstalled');
  expect(await invoke('run_tool_lifecycle_action', uninstall)).toEqual({ ok: true, value: 'uninstalled' });
  expect(relay.invoke).toHaveBeenLastCalledWith('run_tool_lifecycle_action', uninstall);
  expect(lock).toHaveBeenCalledTimes(2);
  expect(lock).toHaveBeenLastCalledWith(providerId, expect.arrayContaining([process.execPath]), expect.any(Function));
});

test('allowing the CLI does not enable CodeBuddy proxy settings or arbitrary installers', async () => {
  const { invoke } = bridge();
  expect(await invoke('get_proxy_config_for_app', { appType: 'codebuddy' })).toMatchObject({ ok: false });
  expect(await invoke('run_tool_lifecycle_action', { tools: ['codebuddy', 'other'], action: 'install' })).toMatchObject({ ok: false });
  expect(relay.invoke).not.toHaveBeenCalled();
});

test('the Apps page preserves Qoder edition and app order across separate saves without enabling other settings', async () => {
  const { invoke } = bridge();
  let stored: Record<string, unknown> = { language: 'zh', qoderEdition: 'global', qoderConfigDir: '/original' };
  relay.invoke.mockImplementation(async (command: string, args?: { settings: Record<string, unknown> }) => {
    if (command === 'get_settings') return structuredClone(stored);
    if (command !== 'save_settings' || !args) throw new Error('unexpected command');
    stored = args.settings;
    return true;
  });
  const appOrder = ['qoder', 'grokbuild', 'claude-desktop', 'codebuddy', 'zcode', 'workbuddy', 'pi'];
  await Promise.all([
    invoke('save_settings', { settings: { qoderEdition: 'cn', qoderConfigDir: '/changed' } }),
    invoke('save_settings', { settings: { appOrder, visibleApps: { codebuddy: true } } }),
  ]);
  expect(await invoke('get_settings', {})).toMatchObject({
    ok: true, value: {
      language: 'zh', qoderEdition: 'cn', qoderConfigDir: '/original', appOrder,
      visibleApps: { claude: true, codex: true, gemini: true, codebuddy: false, workbuddy: false, zcode: false },
    },
  });
  await invoke('save_settings', { settings: { qoderEdition: 'global' } });
  expect(stored).toMatchObject({ qoderEdition: 'global', appOrder });
});

test('unsupported editions and invalid app IDs cannot be written through the Apps page', async () => {
  const { invoke } = bridge();
  for (const settings of [
    { qoderEdition: 'qodercn' }, { appOrder: ['qodercn'] }, { appOrder: ['grok'] },
    { appOrder: ['codex', 'codex'] }, { appOrder: 'codex' },
  ]) {
    expect(await invoke('save_settings', { settings })).toMatchObject({ ok: false });
  }
  expect(relay.invoke).not.toHaveBeenCalled();
});

test.each(['workbuddy', 'zcode'])('the Apps page can check configuration and installation of %s without provider access', async app => {
  const { invoke } = bridge();
  const status = { exists: false, path: '/isolated' };
  relay.invoke.mockResolvedValueOnce(status).mockResolvedValueOnce(true);
  expect(await invoke('get_config_status', { app })).toEqual({ ok: true, value: status });
  expect(await invoke('is_desktop_app_installed', { app })).toEqual({ ok: true, value: true });
  expect(relay.invoke.mock.calls).toEqual([['get_config_status', { app }], ['is_desktop_app_installed', { app }]]);
  expect(await invoke('get_providers', { app })).toMatchObject({ ok: false });
  expect(await invoke('switch_provider', { app })).toMatchObject({ ok: false });
  expect(await invoke('get_proxy_config_for_app', { appType: app })).toMatchObject({ ok: false });
  expect(await invoke('get_config_status', { app, appType: app })).toMatchObject({ ok: false });
  expect(relay.invoke).toHaveBeenCalledTimes(2);
});

test('desktop status only accepts the desktop apps known to the native command', async () => {
  const { invoke } = bridge();
  expect(await invoke('is_desktop_app_installed', { app: 'claude' })).toMatchObject({ ok: false });
  expect(await invoke('is_desktop_app_installed', {})).toMatchObject({ ok: false });
  expect(await invoke('get_config_status', { app: 'other' })).toMatchObject({ ok: false });
  expect(relay.invoke).not.toHaveBeenCalled();
  relay.invoke.mockResolvedValueOnce({ exists: true });
  expect(await invoke('get_config_status', { app: 'claude' })).toEqual({ ok: true, value: { exists: true } });
});

test('the Agent settings command installs the CC Switch Pi adapter under a lock and passes the CLI to the Run', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aork-cc-switch-pi-')));
  try {
    const home = join(root, 'native-home');
    const bin = join(home, '.local/bin');
    const cli = join(bin, 'pi');
    const entry = join(home, 'pi-acp/dist/index.js');
    await mkdir(bin, { recursive: true });
    await writeFile(cli, '#!/bin/sh\necho 0.99.0\n', { mode: 0o700 });
    const runtime = { pluginId: 'runtime-acp', version: '0.1.0', hostEpoch: 'host', pluginGraphHash: 'graph' };
    const owner = { ...runtime, pluginId: 'cc-switch', serviceOwners: {
      [AGENT_PROVIDER_REGISTRY]: { pluginId: 'agent-profiles' }, [ACP_RUNTIME]: runtime,
    } };
    const profile = { id: crypto.randomUUID(), revision: 1, providerId: 'cc-switch.pi', name: 'Pi',
      stateDirectory: root, versionRequirement: '*', authentication: 'host-login', parameters: {}, credentialRef: null };
    let registry!: AgentProviderRegistry;
    let profiles!: AgentProfilesService;
    let environment!: LaunchEnvironmentService;
    let install!: (payload: unknown) => Promise<unknown>;
    await activateProfiles({
      owner, config: {}, effect() {}, query() {}, durableCommand() {}, lifecycleGuard() {}, verifyOwner() {},
      state: { get: () => undefined },
      repository: { all: (name: string) => name === 'hasCredentials' ? [] : [{ record: JSON.stringify(profile) }] },
      provide(name: string, value: AgentProfilesService) { if (name === AGENT_PROFILES_SERVICE) profiles = value; },
      provideScoped(name: string, factory: (consumer: typeof runtime) => unknown) {
        if (name === AGENT_PROVIDER_REGISTRY) registry = factory(owner) as AgentProviderRegistry;
        if (name === LAUNCH_ENVIRONMENT) environment = factory(runtime) as LaunchEnvironmentService;
      },
      command(name: string, handler: { execute: typeof install }) { if (name === 'agents.installAdapter') install = handler.execute; },
    } as unknown as ServerPluginContext);
    const lock = vi.fn(async (_id: string, _paths: string[], run: () => Promise<void>) => run());
    const requireCapability = vi.fn();
    activate({
      owner, directories: { pluginState: root }, requireCapability,
      service: (name: string) => name === AGENT_PROVIDER_REGISTRY ? registry : { withProgramMaintenance: lock },
      effect() {}, query() {}, command() {}, resource() {}, snapshot() {}, lifecycleGuard() {},
    } as unknown as ServerPluginContext);
    const input = { providerId: profile.providerId };
    lock.mockRejectedValueOnce(new Error('program in use'));
    await expect(install(input)).rejects.toThrow();
    expect(relay.installPi).not.toHaveBeenCalled();
    relay.installPi.mockImplementationOnce(async () => { relay.managedPi.mockResolvedValue(entry); });
    await expect(install(input)).resolves.toMatchObject({ id: profile.providerId, detection: { status: 'available' } });
    expect(lock).toHaveBeenCalledWith(profile.providerId, expect.arrayContaining([cli]), expect.any(Function));
    expect(requireCapability).toHaveBeenCalledWith('process.spawn');
    expect(relay.installPi).toHaveBeenCalledWith(home, expect.any(AbortSignal));
    const launch = await profiles.prepareLaunch(profiles.snapshot(profile.id));
    expect(launch.launch).toMatchObject({ executable: process.execPath, arguments: [entry] });
    const grant = environment.bind(launch, { runId: crypto.randomUUID(), hostEpoch: runtime.hostEpoch, generation: 1 });
    const apply = vi.fn();
    environment.consume(grant, apply);
    expect(apply).toHaveBeenCalledWith({ HOME: home, PI_ACP_PI_COMMAND: cli }, {});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
