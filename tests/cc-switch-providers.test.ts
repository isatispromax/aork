import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { ccSwitchProviderId, codeBuddyLoginLocation } from '@aork/contracts/agent';
import type { AgentProvider, AgentProviderRegistry } from '@aork/contracts/agent';
import type { ServerPluginContext } from '@aork/sdk/server';
import { registerCcSwitchProviders } from '../plugins/cc-switch/src/providers.js';
import { CATALOG } from '../plugins/providers-acp/src/catalog.js';

vi.mock('@aork/sdk/server', async importOriginal => ({
  ...await importOriginal<typeof import('@aork/sdk/server')>(),
  resolveLoginShellEnvironment: vi.fn(async () => ({ PATH: '/aork-cc-switch-test-missing' })),
}));
// Keep a real machine-wide pi-acp from satisfying the missing-adapter case.
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, async realpath(path: string) {
    if (path === '/opt/homebrew/bin/pi-acp' || path === '/usr/local/bin/pi-acp' || path === '/usr/bin/pi-acp') throw new Error('not installed');
    return fs.realpath(path);
  } };
});

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function fixture() {
  const nativeHome = await realpath(await mkdtemp(join(tmpdir(), 'aork-cc-switch-agent-')));
  directories.push(nativeHome);
  const resolveLaunch = vi.fn(async () => ({ executable: process.execPath, arguments: ['/managed/acp.js'], protocol: 'acp-stdio' as const }));
  const originals = new Map<string, AgentProvider>(CATALOG.map(({ id, label, login, authentication }) => [id, {
    id, label, version: '1.0.0', authentication: [...authentication], parameters: [], login,
    parseParameters: () => ({}), resolveLaunch, detect: async () => ({ status: 'available', version: '1.2.3' }),
    ...(id === 'claude' ? { launchEnvironment: { 'host-login': { fixed: { CLAUDE_AGENT_ACP_PROTOCOL: 'v1' }, stateDirectoryNames: [] } } } : {}),
  }]));
  const registry: AgentProviderRegistry = {
    get: id => originals.get(id),
    list: () => [...originals.values()],
    owner: () => ({ pluginId: 'cc-switch', version: '0.1.0' }),
    register: provider => { originals.set(provider.id, provider); return () => { originals.delete(provider.id); }; },
  };
  const context: Pick<ServerPluginContext, 'service'> = { service: <T>() => registry as T };
  const isAvailable = vi.fn(() => true);
  const ensureRunning = vi.fn(async () => undefined);
  const installPiAdapter = vi.fn(async (_signal?: AbortSignal) => {});
  const dispose = registerCcSwitchProviders(context, { nativeHome, isAvailable, ensureRunning, installPiAdapter });
  const input = { parameters: {}, environment: {}, signal: new AbortController().signal };
  // Fail the version probe if it was started with ACP arguments or the system account's HOME.
  async function program(relative: string, version = '1.2.3', stderr = false) {
    const path = join(nativeHome, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `#!/bin/sh
[ "$#" = 1 ] && [ "$1" = "--version" ] && [ "$HOME/${relative}" = "$0" ] || exit 1
printf '%s\\n' '${version}'${stderr ? ' >&2' : ''}
`, { mode: 0o700 });
    return path;
  }
  return { nativeHome, registry, program, isAvailable, ensureRunning, installPiAdapter, input, dispose };
}

test('selecting a cc-switch Profile uses its own native installation and configuration', async () => {
  const { nativeHome, registry, program, isAvailable, ensureRunning, input, dispose } = await fixture();
  const bin = join(nativeHome, '.npm-global', 'bin');
  for (const command of ['claude', 'codex', 'gemini', 'codebuddy']) await program(join('.npm-global/bin', command));
  const claude = registry.get('cc-switch.claude')!;
  const codex = registry.get('cc-switch.codex')!;
  const gemini = registry.get('cc-switch.gemini')!;
  const codebuddy = registry.get('cc-switch.codebuddy')!;
  isAvailable.mockReturnValue(false);
  expect(await claude.detect()).toEqual({ status: 'unavailable', reason: 'binary-missing' });
  await expect(claude.resolveLaunch!(input)).rejects.toThrow();
  expect(ensureRunning).not.toHaveBeenCalled();

  isAvailable.mockReturnValue(true);
  expect(await gemini.detect()).toEqual({ status: 'available', version: '1.2.3' });
  expect(claude.launchEnvironment?.['host-login']?.fixed).toEqual({ HOME: nativeHome, CLAUDE_CONFIG_DIR: join(nativeHome, '.claude'), CLAUDE_AGENT_ACP_PROTOCOL: 'v1' });
  expect(codex.launchEnvironment?.['host-login']?.fixed).toEqual({ HOME: nativeHome, CODEX_HOME: join(nativeHome, '.codex') });
  expect(gemini.launchEnvironment?.['host-login']?.fixed).toEqual({ HOME: nativeHome });
  expect(registry.get('claude')?.launchEnvironment?.['host-login']?.fixed).toEqual({ CLAUDE_AGENT_ACP_PROTOCOL: 'v1' });
  await expect(claude.resolveLaunch!(input)).resolves.toMatchObject({ arguments: ['/managed/acp.js'], nativeExecutable: { name: 'CLAUDE_CODE_EXECUTABLE', path: join(bin, 'claude') } });
  await expect(codex.resolveLaunch!(input)).resolves.toMatchObject({ arguments: ['/managed/acp.js'], nativeExecutable: { name: 'CODEX_PATH', path: join(bin, 'codex') } });
  await expect(gemini.resolveLaunch!(input)).resolves.toMatchObject({ executable: join(bin, 'gemini'), arguments: ['--experimental-acp'] });
  expect(await codebuddy.detect()).toEqual({ status: 'available', version: '1.2.3' });
  const { dataDirectory, directory, filename } = codeBuddyLoginLocation(process.platform);
  const auth = join(nativeHome, dataDirectory, directory);
  expect(await codebuddy.observeHostLogin!()).toBe('absent');
  await mkdir(auth, { recursive: true });
  await writeFile(join(auth, filename), '');
  expect(await codebuddy.observeHostLogin!()).toBe('observed');
  expect(codebuddy.launchEnvironment?.['host-login']?.fixed).toMatchObject({ HOME: nativeHome, CODEBUDDY_CONFIG_DIR: join(nativeHome, '.codebuddy') });
  await expect(codebuddy.resolveLaunch!(input)).resolves.toEqual({ executable: join(bin, 'codebuddy'), arguments: ['--acp'], protocol: 'acp-stdio' });
  expect(await codebuddy.resolveLoginCommands!({ signal: input.signal })).toEqual([{
    authentication: 'host-login', reauthenticate: '/login',
    command: ['/usr/bin/env', `HOME=${nativeHome}`, `CODEBUDDY_CONFIG_DIR=${join(nativeHome, '.codebuddy')}`, join(bin, 'codebuddy')],
  }]);
  expect(ensureRunning).toHaveBeenCalledTimes(4);

  isAvailable.mockReturnValue(false);
  expect(await claude.detect()).toEqual({ status: 'unavailable', reason: 'binary-missing' });
  dispose();
  expect(registry.get('cc-switch.claude')).toBeUndefined();
  expect(registry.get('claude')).toBeDefined();
});

test.each([
  ['grok', '.grok/bin'],
  ['opencode', '.opencode/bin'],
  ['hermes', '.hermes/venv/bin'],
  ['mcode', '.minimax-code/bin'],
  ['kimi', '.kimi-code/bin'],
  ['dsh', '.npm-global/bin'],
  ['agy', '.gemini/bin'],
  ['omp', '.bun/bin'],
  ['copilot', '.local/share/pnpm/bin'],
] as const)('CC Switch finds %s in %s and uses the same ACP arguments as the system CLI', async (tool, directory) => {
  const { nativeHome, registry, program, input } = await fixture();
  const baseId = tool === 'grok' ? 'grokbuild' : tool;
  const { server } = CATALOG.find(spec => spec.id === baseId)!;
  if (server.kind !== 'command') throw new Error(`Expected a command for ${baseId}`);
  const version = tool === 'hermes' ? '0.22.1+238.g8211bb9' : '2.4.1';
  const executable = await program(join(directory, server.command), `${tool} v${version}`, tool === 'hermes');
  const provider = registry.get(ccSwitchProviderId(tool))!;
  expect(provider.id).toBe(`cc-switch.${baseId}`);
  expect(await provider.detect()).toEqual({ status: 'available', version });
  expect(await provider.resolveLaunch!(input)).toEqual({ executable, arguments: server.arguments, protocol: 'acp-stdio' });
  expect(provider.launchEnvironment?.['host-login']?.fixed).toMatchObject({ HOME: nativeHome });
  const [login] = (await provider.resolveLoginCommands!())!;
  expect(login?.command).toEqual(expect.arrayContaining([`HOME=${nativeHome}`, executable]));
  if (tool === 'kimi') {
    expect(provider.launchEnvironment?.['host-login']?.fixed.KIMI_CODE_HOME).toBe(join(nativeHome, '.kimi-code'));
    expect(login?.command).toContain(`KIMI_CODE_HOME=${join(nativeHome, '.kimi-code')}`);
  }
});

test('Qoder editions use their respective CLI binaries even when both IDE dispatchers exist', async () => {
  const { registry, program, input } = await fixture();
  const { server } = CATALOG.find(spec => spec.id === 'qoder')!;
  if (server.kind !== 'command') throw new Error('Expected the Qoder CLI');
  await program('.local/bin/qodercli', '0.1.0');
  await program('.local/bin/qoder');
  await program('.local/bin/qodercn');
  const global = registry.get('cc-switch.qoder')!;
  const cn = registry.get('cc-switch.qodercn')!;
  expect(global.label).not.toEqual(cn.label);
  for (const [provider, path, version] of [
    [global, '.qoder/bin/qodercli', '2.0.1'],
    [cn, '.qoder-cn/bin/qoderclicn', '2.0.2'],
  ] as const) {
    const executable = await program(path, version);
    expect(await provider.detect()).toEqual({ status: 'available', version });
    expect(await provider.resolveLaunch!(input)).toEqual({ executable, arguments: server.arguments, protocol: 'acp-stdio' });
    expect((await provider.resolveLoginCommands!())?.[0]?.command.at(-1)).toBe(executable);
  }
});

test('OpenClaw uses its private Gateway configuration without a system Provider', async () => {
  const { registry, program, input, nativeHome } = await fixture();
  const executable = await program('.npm-global/bin/openclaw', 'OpenClaw 2026.12.1');
  expect(registry.get('openclaw')).toBeUndefined();
  const provider = registry.get('cc-switch.openclaw')!;
  expect(await provider.detect()).toEqual({ status: 'available', version: '2026.12.1' });
  expect(await provider.resolveLaunch!(input)).toEqual({ executable, arguments: ['acp'], protocol: 'acp-stdio' });
  expect(provider.launchEnvironment?.['host-login']?.fixed.HOME).toBe(nativeHome);
  expect((await provider.resolveLoginCommands!())?.[0]?.command).toEqual(expect.arrayContaining([`HOME=${nativeHome}`, executable, 'onboard']));
});

test('Pi checks the CLI version and binds the ACP adapter to this exact private Pi', async () => {
  const { registry, program, input, nativeHome, installPiAdapter } = await fixture();
  expect(registry.get('pi')).toBeUndefined();
  const provider = registry.get('cc-switch.pi')!;
  const path = await program('.pi/agent/bin/pi', '0.98.9');
  expect(await provider.detect()).toEqual({ status: 'unavailable', reason: 'unsupported-version' });
  await program('.pi/agent/bin/pi', '0.99.0');
  expect(await provider.detect()).toEqual({ status: 'unavailable', reason: 'adapter-missing', installable: true });
  await expect(provider.resolveLaunch!(input)).rejects.toMatchObject({ code: 'CC_SWITCH_ADAPTER_UNAVAILABLE' });
  expect(installPiAdapter).not.toHaveBeenCalled();
  await provider.installProgram!({ signal: input.signal });
  expect(installPiAdapter).toHaveBeenCalledWith(input.signal);
  const executable = await program('.local/bin/pi-acp');
  expect(await provider.detect()).toEqual({ status: 'available', version: '0.99.0' });
  expect(provider.launchEnvironment?.['host-login']?.fixed.HOME).toBe(nativeHome);
  expect(await provider.resolveLaunch!(input)).toEqual({
    executable, arguments: [], protocol: 'acp-stdio', nativeExecutable: { name: 'PI_ACP_PI_COMMAND', path },
  });
});

test('a VS Code placeholder cannot mask an actual Copilot installation under a version manager', async () => {
  const { registry, program, input, nativeHome } = await fixture();
  const placeholder = await program('vscode/copilot-shim/copilot');
  await mkdir(join(nativeHome, '.local/bin'), { recursive: true });
  await symlink(placeholder, join(nativeHome, '.local/bin/copilot'));
  const executable = await program('.nvm/versions/node/v24.22.3/bin/copilot');
  const provider = registry.get('cc-switch.copilot')!;
  expect(await provider.resolveLaunch!(input)).toMatchObject({ executable });
});
