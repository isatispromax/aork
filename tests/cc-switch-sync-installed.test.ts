import { expect, test } from 'vitest';
import type { InstalledCcSwitchAgentConfiguration } from '../plugins/cc-switch/src/installed-config.js';
import { syncInstalledCcSwitch } from '../plugins/cc-switch/src/sync-installed.js';

type Provider = InstalledCcSwitchAgentConfiguration['providers'][number];
type Mode = InstalledCcSwitchAgentConfiguration['mode'];

function provider(id: string, value: string): Provider {
  return { id, name: id, settingsConfig: { env: { EXAMPLE: value } } };
}

function relayFixture(initial: {
  providers?: Provider[]; mode?: Mode; direct?: string; route?: string; outbound?: string;
} = {}) {
  let mode = initial.mode ?? 'direct';
  let direct = initial.direct;
  let route = initial.route;
  let outbound = initial.outbound ?? '';
  const saved = new Map((initial.providers ?? []).map(item => [item.id, item]));
  const members = new Set<string>();
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const proxyConfig = { appType: 'claude', enabled: initial.mode === 'route', maxRetries: 2, autoFailoverEnabled: false };
  const relay = {
    async invoke(command: string, args: Record<string, unknown> = {}) {
      calls.push({ command, args });
      switch (command) {
        case 'get_providers': return Object.fromEntries(saved);
        case 'get_app_mode': return { mode, attached: mode !== 'direct', directProviderId: direct ?? null, routeProviderId: route ?? null };
        case 'get_proxy_config_for_app': return { ...proxyConfig };
        case 'update_proxy_config_for_app': Object.assign(proxyConfig, args.config); return;
        case 'get_global_proxy_url': return outbound;
        case 'set_global_proxy_url': outbound = args.url as string; return;
        case 'update_provider': {
          const item = args.provider as Provider;
          expect(args.originalId).toBe(item.id);
          const existing = saved.get(item.id);
          const meta = existing && { ...item.meta as object, custom_endpoints: (existing.meta as Record<string, unknown> | undefined)?.custom_endpoints ?? {} };
          saved.set(item.id, { ...item, ...(meta ? { meta } : {}) });
          return true;
        }
        case 'add_custom_endpoint':
        case 'remove_custom_endpoint': {
          const item = saved.get(args.providerId as string)!;
          const meta = item.meta as { custom_endpoints?: Record<string, { url: string }> } | undefined;
          const endpoints = { ...meta?.custom_endpoints };
          const url = args.url as string;
          if (command === 'add_custom_endpoint') endpoints[url] = { url };
          else delete endpoints[url];
          saved.set(item.id, { ...item, meta: { ...meta, custom_endpoints: endpoints } });
          return;
        }
        case 'switch_provider':
          expect(mode).toBe('direct');
          direct = args.id as string;
          return;
        case 'set_proxy_route': route = args.providerId as string; return;
        case 'set_proxy_takeover_for_app':
          mode = args.enabled ? args.stack ? 'stack' : 'route' : 'direct';
          if (args.enabled) route = args.route as string;
          if (mode === 'stack' && route) members.add(route);
          return;
        case 'get_proxy_stack': return { members: [...members].map(providerId => ({ providerId })) };
        case 'set_proxy_stack_member': {
          const id = args.providerId as string;
          if (args.enabled) members.add(id);
          else {
            expect(id).not.toBe(route);
            members.delete(id);
          }
          return;
        }
        default: throw new Error(`Unexpected relay command ${command}`);
      }
    },
  };
  return { relay, calls, saved, members, proxyConfig, get mode() { return mode; }, get direct() { return direct; }, get route() { return route; } };
}

function configuration(providers: Provider[], extra: Partial<InstalledCcSwitchAgentConfiguration> = {}) {
  return { agents: [{ app: 'claude', mode: 'direct', stackProviderIds: [], providers, ...extra } satisfies InstalledCcSwitchAgentConfiguration] };
}

test('import refresh updates its own copy and keeps existing Aork providers', async () => {
  const original = provider('shared-id', 'aork');
  const same = provider('matching-id', 'unchanged');
  const fixture = relayFixture({ providers: [original, { ...same, createdAt: 123 }], direct: original.id });
  const first = await syncInstalledCcSwitch(configuration([same, provider('shared-id', 'installed')], {
    currentProviderId: 'shared-id',
  }), fixture.relay);
  expect(first).toEqual({ read: 2, added: 1, updated: 0, selected: 1, skipped: 0 });
  const importedId = fixture.direct!;
  expect(importedId).toMatch(/^aork-installed-[0-9a-f]{32}$/);
  expect(fixture.saved.get(original.id)).toEqual(original);
  expect(fixture.saved.size).toBe(3);

  const second = await syncInstalledCcSwitch(configuration([same, provider('shared-id', 'updated')], {
    currentProviderId: 'shared-id',
  }), fixture.relay);
  expect(second).toEqual({ read: 2, added: 0, updated: 1, selected: 0, skipped: 0 });
  expect(fixture.direct).toBe(importedId);
  expect(fixture.saved.get(importedId)?.settingsConfig).toEqual({ env: { EXAMPLE: 'updated' } });
  expect(fixture.saved.get(original.id)).toEqual(original);
});

test('refresh reconciles endpoint rows only on an imported provider', async () => {
  const providerWithEndpoint = (url: string) => ({ ...provider('shared-id', 'installed'), meta: { custom_endpoints: { [url]: { url, addedAt: 1 } } } });
  const previous = 'https://previous.example';
  const latest = 'https://latest.example';
  const fixture = relayFixture({ providers: [provider('local', 'aork')], direct: 'local' });
  await syncInstalledCcSwitch(configuration([providerWithEndpoint(previous)]), fixture.relay);
  const imported = [...fixture.saved.values()].find(item => item.name === 'shared-id')!;
  expect((await syncInstalledCcSwitch(configuration([providerWithEndpoint(latest)]), fixture.relay)).updated).toBe(1);
  expect(fixture.saved.get(imported.id)?.meta).toEqual({ custom_endpoints: { [latest]: { url: latest } } });
});

test('import remaps route and aggregation providers and keeps the local listener out of the replay', async () => {
  const local = provider('local', 'aork');
  const direct = provider('direct', 'installed');
  const route = provider('route', 'installed');
  const spare = provider('spare', 'installed');
  const fixture = relayFixture({ providers: [local], mode: 'route', direct: local.id, route: local.id });
  const request = configuration([direct, route, spare], {
    mode: 'stack', currentProviderId: direct.id, routeProviderId: route.id, stackProviderIds: [route.id, spare.id],
    proxyConfig: { enabled: false, listenAddress: '0.0.0.0', listenPort: 15721, maxRetries: 4, autoFailoverEnabled: true },
  });
  expect(await syncInstalledCcSwitch(request, fixture.relay))
    .toEqual({ read: 3, added: 3, updated: 0, selected: 1, skipped: 0 });
  expect(fixture.mode).toBe('stack');
  expect(fixture.saved.get(fixture.direct!)?.name).toBe('direct');
  expect(fixture.saved.get(fixture.route!)?.name).toBe('route');
  expect([...fixture.members].map(id => fixture.saved.get(id)?.name)).toEqual(['route', 'spare']);
  expect(fixture.proxyConfig).toEqual({ appType: 'claude', enabled: true, maxRetries: 4, autoFailoverEnabled: true });
  expect(fixture.calls.map(call => call.command)).not.toContain('update_global_proxy_config');
  expect(fixture.saved.get(local.id)).toEqual(local);

  fixture.members.add(local.id);
  await syncInstalledCcSwitch(configuration([direct, route, spare], {
    mode: 'stack', currentProviderId: direct.id, routeProviderId: spare.id, stackProviderIds: [spare.id],
  }), fixture.relay);
  expect(fixture.saved.get(fixture.route!)?.name).toBe('spare');
  expect([...fixture.members].map(id => fixture.saved.get(id)?.name)).toEqual(['spare', 'local']);
  expect(fixture.saved.size).toBe(4);
});

test('import leaves an Aork route in place when the ordinary route has no readable target', async () => {
  const local = provider('local', 'aork');
  const source = provider('available', 'installed');
  const fixture = relayFixture({ providers: [local], mode: 'route', direct: local.id, route: local.id });
  const result = await syncInstalledCcSwitch(configuration([source], {
    mode: 'route', currentProviderId: source.id, routeProviderId: 'missing',
  }), fixture.relay);
  expect(result).toEqual({ read: 1, added: 1, updated: 0, selected: 0, skipped: 1 });
  expect(fixture.mode).toBe('route');
  expect(fixture.direct).toBe(local.id);
  expect(fixture.route).toBe(local.id);
});

test('ordinary managed accounts are copied as cards without automatically routing requests through them', async () => {
  const local = provider('local', 'aork');
  const normal = provider('normal', 'installed');
  const current = { ...provider('managed', 'installed'), meta: { authBinding: { source: 'managed_account' } }, inFailoverQueue: true };
  const marked = { ...provider('marked', 'installed'), meta: { providerType: 'codex_oauth' } };
  const fixture = relayFixture({ providers: [local], mode: 'route', direct: local.id, route: local.id });
  const result = await syncInstalledCcSwitch(configuration([normal, current, marked], {
    mode: 'stack', currentProviderId: current.id, routeProviderId: normal.id, stackProviderIds: [current.id, marked.id, normal.id],
  }), fixture.relay);
  expect(result).toEqual({ read: 3, added: 3, updated: 0, selected: 1, skipped: 4 });
  expect(fixture.direct).toBe(local.id);
  expect(fixture.saved.get(fixture.route!)?.name).toBe('normal');
  expect([...fixture.members].map(member => fixture.saved.get(member)?.name)).toEqual(['normal']);
  expect([...fixture.saved.values()].find(item => item.name === current.name)?.inFailoverQueue).toBe(false);

  const unselected = relayFixture({ providers: [local], mode: 'route', direct: local.id, route: local.id });
  expect((await syncInstalledCcSwitch(configuration([current], { mode: 'route', routeProviderId: current.id }), unselected.relay)).skipped).toBe(2);
  expect(unselected.route).toBe(local.id);
  expect(unselected.calls.filter(call => call.command === 'set_proxy_takeover_for_app')).toHaveLength(0);
});

test('only the explicitly selected provider becomes active in an empty profile', async () => {
  const spare = provider('spare', 'installed');
  const current = provider('selected', 'installed');
  const fixture = relayFixture();
  await syncInstalledCcSwitch(configuration([spare, current], { currentProviderId: current.id }), fixture.relay);
  expect(fixture.calls.filter(call => call.command === 'switch_provider')).toHaveLength(1);
  expect(fixture.saved.get(fixture.direct!)?.name).toBe('selected');

  const unselected = relayFixture();
  const result = await syncInstalledCcSwitch(configuration([spare], { app: 'gemini' }), unselected.relay);
  expect(result).toEqual({ read: 1, added: 1, updated: 0, selected: 0, skipped: 0 });
  expect(unselected.direct).toBeUndefined();
  expect(unselected.calls.filter(call => call.command === 'switch_provider')).toHaveLength(0);
});

test('import errors do not relay sensitive native error text', async () => {
  const fixture = relayFixture({ providers: [provider('local', 'aork')], direct: 'local' });
  const relay = { invoke(command: string, args?: Record<string, unknown>) {
    if (command === 'update_provider') return Promise.reject(new Error('sensitive fake key'));
    return fixture.relay.invoke(command, args);
  } };
  await expect(syncInstalledCcSwitch(configuration([provider('installed', 'normal')]), relay))
    .rejects.toThrow(/^普通 CC Switch 配置同步失败（claude，update_provider）。$/);
});
