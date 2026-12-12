import { describe, expect, it } from 'vitest';
import { HOST_LAUNCH_ENVIRONMENT_NAMES, PROVIDER_LAUNCH_ENVIRONMENT_NAMES, mergeLaunchOverrides } from '@aork/contracts/agent';
import { AGENT_PROXY, bindingIdFor, proxyRoutePrefix, proxyRouteUrl, upstreamFormatFor } from '../plugins/agent-proxy/src/contracts.js';
import { LaunchOverrideError, providerBaseUrl, providerModelEnvironment, resolveLaunchOverridesForBinding } from '../plugins/agent-proxy/src/shared/launchOverrides.js';
import type { Provider } from '../plugins/agent-proxy/src/shared/types.js';

/** agent-proxy 新增的 10 个启动环境变量（评审修订版 coreHookChanges 白名单增补）。 */
const ADDED_ENVIRONMENT_NAMES = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'OPENAI_BASE_URL',
  'GOOGLE_GEMINI_BASE_URL',
  'GEMINI_MODEL',
];

function claudeProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'acme-relay',
    name: 'Acme 中转',
    settingsConfig: {
      env: {
        ANTHROPIC_BASE_URL: 'https://api.acme.dev',
        ANTHROPIC_AUTH_TOKEN: 'sk-stored-placeholder',
        ANTHROPIC_MODEL: 'glm-5.3',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.3',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash',
      },
    },
    meta: { apiFormat: 'anthropic' },
    ...overrides,
  };
}

describe('launch-environment whitelist extension (contracts/agent.ts)', () => {
  it('carries the ten agent-proxy additions alongside the original names', () => {
    for (const name of ADDED_ENVIRONMENT_NAMES) {
      expect(PROVIDER_LAUNCH_ENVIRONMENT_NAMES, `${name} missing`).toContain(name);
    }
    expect(PROVIDER_LAUNCH_ENVIRONMENT_NAMES).toContain('ANTHROPIC_API_KEY');
    expect(PROVIDER_LAUNCH_ENVIRONMENT_NAMES).toContain('HOME');
  });

  it('keeps runtime base names reserved (still absent from the provider whitelist)', () => {
    for (const reserved of ['PATH', 'LANG', 'LC_ALL', 'TMPDIR']) {
      expect(PROVIDER_LAUNCH_ENVIRONMENT_NAMES).not.toContain(reserved);
      expect(HOST_LAUNCH_ENVIRONMENT_NAMES).toContain(reserved);
    }
  });
});

describe('mergeLaunchOverrides (contracts/agent.ts)', () => {
  it('merges last-writer-wins: overrides beat the Provider plan', () => {
    const merged = mergeLaunchOverrides({ ANTHROPIC_API_KEY: 'sk-real-secret', PATH: '/usr/bin' }, { ANTHROPIC_API_KEY: 'PROXY_MANAGED', ANTHROPIC_BASE_URL: 'http://127.0.0.1:41234/b/abc/claude' });
    expect(merged.ANTHROPIC_API_KEY).toBe('PROXY_MANAGED');
    expect(merged.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:41234/b/abc/claude');
    // Host-provided names pass through untouched and are never produced by overrides.
    expect(merged.PATH).toBe('/usr/bin');
  });

  it('fails closed on names outside the provider whitelist instead of dropping them', () => {
    expect(() => mergeLaunchOverrides({}, { PATH: '/attacker/bin' })).toThrow(/outside the provider whitelist/);
    expect(() => mergeLaunchOverrides({}, { TMPDIR: '/tmp/x' })).toThrow(/outside the provider whitelist/);
    expect(() => mergeLaunchOverrides({}, { ARBITRARY_INJECTED_NAME: 'v1' })).toThrow(/outside the provider whitelist/);
  });

  it('accepts every whitelisted addition as an override name', () => {
    const overrides = Object.fromEntries(ADDED_ENVIRONMENT_NAMES.map(name => [name, 'v']));
    expect(Object.keys(mergeLaunchOverrides({}, overrides))).toEqual(ADDED_ENVIRONMENT_NAMES);
  });
});

describe('bindingIdFor (agent-proxy contracts.ts)', () => {
  it('is deterministic, agent-scoped and exactly 12 hex characters', async () => {
    const first = await bindingIdFor('11111111-1111-4111-8111-111111111111', 'claude');
    const again = await bindingIdFor('11111111-1111-4111-8111-111111111111', 'claude');
    const codex = await bindingIdFor('11111111-1111-4111-8111-111111111111', 'codex');
    expect(first).toBe(again);
    expect(first).toMatch(/^[0-9a-f]{12}$/);
    expect(first).not.toBe(codex);
    expect(await bindingIdFor('22222222-2222-4222-8222-222222222222', 'claude')).not.toBe(first);
  });
});

describe('resolveLaunchOverridesForBinding (shared/launchOverrides.ts)', () => {
  it('injects nothing for non api-key Profiles (native-oauth / host-login / none)', () => {
    for (const authentication of ['none', 'native-oauth', 'host-login'] as const) {
      expect(resolveLaunchOverridesForBinding({ agent: 'claude', authentication, binding: { mode: 'route' }, bindingId: 'abc', listenPort: 41234 })).toEqual({});
    }
  });

  it('route mode points at the loopback proxy and sends only the managed Claude token', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const bindingId = await bindingIdFor(workspaceId, 'claude');
    const overrides = resolveLaunchOverridesForBinding({ agent: 'claude', authentication: 'api-key', binding: { mode: 'route', provider: claudeProvider() }, bindingId, listenPort: 41234 });
    expect(overrides.ANTHROPIC_BASE_URL).toBe(proxyRouteUrl(41234, bindingId, 'claude'));
    expect(overrides.ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:41234${proxyRoutePrefix(bindingId, 'claude')}`);
    expect(overrides.ANTHROPIC_AUTH_TOKEN).toBe('PROXY_MANAGED');
    const merged = mergeLaunchOverrides({ ANTHROPIC_API_KEY: 'sk-profile-key' }, overrides);
    expect(merged).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(merged.ANTHROPIC_AUTH_TOKEN).toBe('PROXY_MANAGED');
    expect(overrides.ANTHROPIC_MODEL).toBe('glm-5.3');
    expect(Object.keys(overrides).every(name => (PROVIDER_LAUNCH_ENVIRONMENT_NAMES as readonly string[]).includes(name))).toBe(true);
  });

  it('route mode without a listening engine fails closed with AGENT_PROXY_UNAVAILABLE', () => {
    try {
      resolveLaunchOverridesForBinding({ agent: 'claude', authentication: 'api-key', binding: { mode: 'route' }, bindingId: 'abc' });
      throw new Error('expected AGENT_PROXY_UNAVAILABLE');
    } catch (error) {
      expect(error).toBeInstanceOf(LaunchOverrideError);
      expect((error as LaunchOverrideError).code).toBe('AGENT_PROXY_UNAVAILABLE');
      expect((error as LaunchOverrideError).status).toBe(503);
    }
  });

  it('provider mode injects the provider base URL and the decrypted credential under its declared field', () => {
    const overrides = resolveLaunchOverridesForBinding({ agent: 'claude', authentication: 'api-key', binding: { mode: 'provider', provider: claudeProvider({ meta: { apiFormat: 'anthropic', apiKeyField: 'ANTHROPIC_API_KEY' } }) }, bindingId: 'abc', listenPort: 41234, apiKey: 'sk-live-123' });
    expect(overrides.ANTHROPIC_BASE_URL).toBe('https://api.acme.dev');
    expect(overrides.ANTHROPIC_API_KEY).toBe('sk-live-123');
    expect(mergeLaunchOverrides({ ANTHROPIC_AUTH_TOKEN: 'profile-token' }, overrides)).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
    expect(overrides.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('glm-5.3');
  });

  it('provider mode with an unreadable credential and no official endpoint fails closed as CREDENTIAL_UNREADABLE', () => {
    try {
      resolveLaunchOverridesForBinding({ agent: 'claude', authentication: 'api-key', binding: { mode: 'provider', provider: claudeProvider({ settingsConfig: { env: {} } }) }, bindingId: 'abc' });
      throw new Error('expected CREDENTIAL_UNREADABLE');
    } catch (error) {
      expect((error as LaunchOverrideError).code).toBe('CREDENTIAL_UNREADABLE');
    }
  });

  it('requires a supplier credential for a supplier-specific direct connection', () => {
    expect(() => resolveLaunchOverridesForBinding({
      agent: 'claude',
      authentication: 'api-key',
      binding: { mode: 'provider', provider: claudeProvider() },
      bindingId: 'abc',
    })).toThrow(expect.objectContaining({ code: 'CREDENTIAL_UNREADABLE' }));
  });

  it('requires a supplier endpoint before injecting its credential into a direct connection', () => {
    expect(() => resolveLaunchOverridesForBinding({
      agent: 'claude',
      authentication: 'api-key',
      binding: { mode: 'provider', provider: claudeProvider({ settingsConfig: {} }) },
      bindingId: 'abc',
      apiKey: 'supplier-key',
    })).toThrow(expect.objectContaining({ code: 'LAUNCH_OVERRIDE_INVALID' }));
  });

  it('provider binding without a provider record fails closed as LAUNCH_OVERRIDE_INVALID', () => {
    try {
      resolveLaunchOverridesForBinding({ agent: 'codex', authentication: 'api-key', binding: { mode: 'provider' }, bindingId: 'abc', apiKey: 'sk-live' });
      throw new Error('expected LAUNCH_OVERRIDE_INVALID');
    } catch (error) {
      expect((error as LaunchOverrideError).code).toBe('LAUNCH_OVERRIDE_INVALID');
    }
  });

  it('codex route injection targets the codex namespace with the OpenAI placeholder pair', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const bindingId = await bindingIdFor(workspaceId, 'codex');
    const provider = claudeProvider({ settingsConfig: { env: { OPENAI_BASE_URL: 'https://supplier.example' } } });
    const overrides = resolveLaunchOverridesForBinding({ agent: 'codex', authentication: 'api-key', binding: { mode: 'route', provider }, bindingId, listenPort: 41234 });
    expect(overrides.OPENAI_BASE_URL).toBe(proxyRouteUrl(41234, bindingId, 'codex'));
    expect(overrides.OPENAI_API_KEY).toBe('PROXY_MANAGED');
  });

  it('gemini route injection targets the gemini namespace', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const bindingId = await bindingIdFor(workspaceId, 'gemini');
    const overrides = resolveLaunchOverridesForBinding({ agent: 'gemini', authentication: 'api-key', binding: { mode: 'route' }, bindingId, listenPort: 41234 });
    expect(overrides.GOOGLE_GEMINI_BASE_URL).toContain(proxyRoutePrefix(bindingId, 'gemini'));
    expect(overrides.GEMINI_API_KEY).toBe('PROXY_MANAGED');
  });
});

describe('upstream format derivation (the apiFormat fix)', () => {
  it('maps every apiFormat value onto UpstreamFormat per agent, defaulting to the agent native passthrough', () => {
    expect(upstreamFormatFor('claude', claudeProvider())).toBe('native');
    expect(upstreamFormatFor('claude', claudeProvider({ meta: { apiFormat: 'openai_chat' } }))).toBe('openai_chat');
    expect(upstreamFormatFor('claude', claudeProvider({ meta: { apiFormat: 'openai_responses' } }))).toBe('openai_responses');
    expect(upstreamFormatFor('codex', {})).toBe('native');
    expect(upstreamFormatFor('codex', { meta: { apiFormat: 'openai_responses' } })).toBe('native');
    expect(upstreamFormatFor('codex', { meta: { apiFormat: 'openai_chat' } })).toBe('openai_chat');
    expect(upstreamFormatFor('codex', { meta: { apiFormat: 'anthropic' } })).toBe('anthropic');
    expect(upstreamFormatFor('gemini', {})).toBe('native');
    expect(upstreamFormatFor('gemini', { meta: { apiFormat: 'openai_chat' } })).toBe('openai_chat');
  });

  it('extracts provider base URLs per agent shape', () => {
    const bare = (settingsConfig: Provider['settingsConfig']): Provider => ({ id: 'bare', name: 'bare', settingsConfig });
    expect(providerBaseUrl('claude', claudeProvider())).toBe('https://api.acme.dev');
    expect(providerBaseUrl('codex', bare({ auth: {}, config: 'model_provider = "custom"\n[model_providers.custom]\nbase_url = "https://codex.upstream/v1"' }))).toBe('https://codex.upstream/v1');
    expect(providerBaseUrl('gemini', bare({ env: { GOOGLE_GEMINI_BASE_URL: 'https://gemini.upstream' } }))).toBe('https://gemini.upstream');
  });

  it('collects only whitelisted model environment names from provider settings', () => {
    const env = providerModelEnvironment('claude', claudeProvider({ settingsConfig: { env: { ANTHROPIC_MODEL: 'm1', NOT_ON_WHITELIST: 'x', ANTHROPIC_SMALL_FAST_MODEL: 'm2' } } }));
    expect(env).toEqual({ ANTHROPIC_MODEL: 'm1', ANTHROPIC_SMALL_FAST_MODEL: 'm2' });
  });
});

describe('command protocol constants', () => {
  it('expose the documented query/snapshot/command names', () => {
    expect(AGENT_PROXY.queries.overview).toBe('agentProxy.overview');
    expect(AGENT_PROXY.snapshot).toBe('agentProxy.overviewIndex');
    expect(AGENT_PROXY.durableCommands.setWorkspaceBinding).toBe('agentProxy.setWorkspaceBinding');
    expect(AGENT_PROXY.commands.proxyControl).toBe('agentProxy.proxyControl');
  });
});
