import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type { AgentProvider, AgentProviderRegistry } from '@aork/contracts/agent';
import type { ServerPluginContext } from '@aork/sdk/server';
import { registerCcSwitchProviders } from '../plugins/cc-switch/src/providers.js';

vi.mock('@aork/sdk/server', async importOriginal => ({
  ...await importOriginal<typeof import('@aork/sdk/server')>(),
  resolveLoginShellEnvironment: vi.fn(async () => ({ PATH: '/aork-cc-switch-test-missing' })),
}));

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

test('selecting a cc-switch Profile uses its own native installation and configuration', async () => {
  const nativeHome = await realpath(await mkdtemp(join(tmpdir(), 'aork-cc-switch-agent-')));
  directories.push(nativeHome);
  const bin = join(nativeHome, '.npm-global', 'bin');
  await mkdir(bin, { recursive: true });
  for (const command of ['claude', 'codex', 'gemini']) {
    await writeFile(join(bin, command), '#!/bin/sh\nprintf "1.2.3\\n"\n', { mode: 0o700 });
  }
  const resolveLaunch = vi.fn(async () => ({ executable: process.execPath, arguments: ['/managed/acp.js'], protocol: 'acp-stdio' as const }));
  const originals = new Map<string, AgentProvider>(['claude', 'codex', 'gemini'].map(id => [id, {
    id, label: id, version: '1.0.0', authentication: ['host-login'], parameters: [],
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
  let configured = false;
  const ensureRunning = vi.fn(async () => undefined);
  const dispose = registerCcSwitchProviders(context, { nativeHome, isAvailable: () => configured, ensureRunning });
  const claude = registry.get('cc-switch.claude')!;
  const codex = registry.get('cc-switch.codex')!;
  const gemini = registry.get('cc-switch.gemini')!;
  const input = { parameters: {}, environment: {}, signal: new AbortController().signal };

  expect(await claude.detect()).toEqual({ status: 'unavailable', reason: 'binary-missing' });
  await expect(claude.resolveLaunch!(input)).rejects.toThrow();
  expect(ensureRunning).not.toHaveBeenCalled();

  configured = true;
  expect(await gemini.detect()).toEqual({ status: 'available', version: '1.2.3' });
  expect(claude.launchEnvironment?.['host-login']?.fixed).toEqual({ HOME: nativeHome, CLAUDE_CONFIG_DIR: join(nativeHome, '.claude'), CLAUDE_AGENT_ACP_PROTOCOL: 'v1' });
  expect(codex.launchEnvironment?.['host-login']?.fixed).toEqual({ HOME: nativeHome, CODEX_HOME: join(nativeHome, '.codex') });
  expect(gemini.launchEnvironment?.['host-login']?.fixed).toEqual({ HOME: nativeHome });
  expect(registry.get('claude')?.launchEnvironment?.['host-login']?.fixed).toEqual({ CLAUDE_AGENT_ACP_PROTOCOL: 'v1' });
  await expect(claude.resolveLaunch!(input)).resolves.toMatchObject({ arguments: ['/managed/acp.js'], nativeExecutable: { name: 'CLAUDE_CODE_EXECUTABLE', path: join(bin, 'claude') } });
  await expect(codex.resolveLaunch!(input)).resolves.toMatchObject({ arguments: ['/managed/acp.js'], nativeExecutable: { name: 'CODEX_PATH', path: join(bin, 'codex') } });
  await expect(gemini.resolveLaunch!(input)).resolves.toMatchObject({ executable: join(bin, 'gemini'), arguments: ['--experimental-acp'] });
  expect(ensureRunning).toHaveBeenCalledTimes(3);

  configured = false;
  expect(await claude.detect()).toEqual({ status: 'unavailable', reason: 'binary-missing' });
  dispose();
  expect(registry.get('cc-switch.claude')).toBeUndefined();
  expect(registry.get('claude')).toBeDefined();
});
