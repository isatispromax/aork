import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { InstalledCcSwitchConfiguration } from './installed-config.js';
import type { Relay } from './relay.js';

type AgentConfiguration = InstalledCcSwitchConfiguration['agents'][number];
type Provider = AgentConfiguration['providers'][number];
type App = AgentConfiguration['app'];
type Mode = AgentConfiguration['mode'];
type RelayInvoke = Pick<Relay, 'invoke'>;
type SyncResult = { read: number; added: number; updated: number; selected: number; skipped: number };

const proxyNumericFields = [
  'maxRetries', 'streamingFirstByteTimeout', 'streamingIdleTimeout', 'nonStreamingTimeout',
  'circuitFailureThreshold', 'circuitSuccessThreshold', 'circuitTimeoutSeconds', 'circuitErrorRateThreshold', 'circuitMinRequests',
] as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function modeView(value: unknown, app: App) {
  const view = record(value);
  if (!view || (view.mode !== 'direct' && view.mode !== 'route' && view.mode !== 'stack')) {
    throw new Error(`CC Switch 未返回 ${app} 的连接状态。`);
  }
  return {
    mode: view.mode as Mode,
    attached: view.attached === true,
    direct: typeof view.directProviderId === 'string' && view.directProviderId ? view.directProviderId : undefined,
    route: typeof view.routeProviderId === 'string' && view.routeProviderId ? view.routeProviderId : undefined,
  };
}

function endpoints(provider: Record<string, unknown>): string[] {
  return Object.keys(record(record(provider.meta)?.custom_endpoints) ?? {}).sort();
}

function providerDefinition(provider: Record<string, unknown>) {
  const { id: _id, createdAt: _createdAt, sortIndex: _sortIndex, inFailoverQueue: _inFailoverQueue, meta, ...definition } = provider;
  // The pinned native importer writes this compatibility flag itself. It is not part of the live configuration.
  const { commonConfigEnabled: _legacy, custom_endpoints: _endpoints, ...metadata } = record(meta) ?? {};
  return { ...definition, meta: metadata };
}

function requiresManagedAccount(provider: Provider): boolean {
  const meta = record(provider.meta);
  if (record(meta?.authBinding)?.source === 'managed_account' || meta?.providerType === 'codex_oauth'
    || meta?.providerType === 'github_copilot' || meta?.providerType === 'xai_oauth') return true;
  const baseUrl = record(record(provider.settingsConfig)?.env)?.ANTHROPIC_BASE_URL;
  return typeof baseUrl === 'string' && /(?:^|[/.])githubcopilot\.com(?:[/:]|$)/i.test(baseUrl);
}

function nativeProviderId(app: App, sourceId: string): string {
  const hash = createHash('sha256').update(app).update('\0').update(sourceId).digest('hex').slice(0, 32);
  return `aork-installed-${hash}`;
}

async function invoke(relay: RelayInvoke, scope: App | '出站代理', command: string, args: Record<string, unknown>): Promise<unknown> {
  try { return await relay.invoke(command, args); }
  catch { throw new Error(`普通 CC Switch 配置同步失败（${scope}，${command}）。`); }
}

async function syncProxyTuning(relay: RelayInvoke, app: App, source: Record<string, unknown>) {
  const previous = record(await invoke(relay, app, 'get_proxy_config_for_app', { appType: app }));
  if (!previous) throw new Error(`CC Switch 未返回 ${app} 的代理参数。`);
  const config = { ...previous, appType: app };
  for (const field of proxyNumericFields) {
    const value = source[field];
    if (typeof value === 'number' && Number.isFinite(value)) Object.assign(config, { [field]: value });
  }
  if (typeof source.autoFailoverEnabled === 'boolean') Object.assign(config, { autoFailoverEnabled: source.autoFailoverEnabled });
  if (!isDeepStrictEqual(config, previous)) await invoke(relay, app, 'update_proxy_config_for_app', { config });
}

async function syncAgent(relay: RelayInvoke, source: AgentConfiguration, result: SyncResult) {
  const { app, providers } = source;
  if (!providers.length) return;
  const saved = record(await invoke(relay, app, 'get_providers', { app }));
  if (!saved) throw new Error(`CC Switch 未返回 ${app} 的供应商列表。`);
  const targets = new Map<string, { id: string; canActivate: boolean }>();
  for (const provider of providers) {
    const id = nativeProviderId(app, provider.id);
    const existing = record(saved[id]);
    const original = record(saved[provider.id]);
    const sourceEndpoints = endpoints(provider);
    const definition = providerDefinition(provider);
    const canActivate = !requiresManagedAccount(provider);
    if (!existing && original && isDeepStrictEqual(providerDefinition(original), definition)
      && isDeepStrictEqual(endpoints(original), sourceEndpoints)) {
      targets.set(provider.id, { id: provider.id, canActivate });
      continue;
    }
    const args = { app, provider: { ...provider, id, ...(!canActivate && !existing ? { inFailoverQueue: false } : {}) } };
    if (!existing) {
      // The pinned native update command upserts a same-ID row without choosing it.
      // Its add command can automatically select the first provider.
      const added = await invoke(relay, app, 'update_provider', { ...args, originalId: id });
      if (added !== true) throw new Error(`CC Switch 未确认添加 ${app} 的供应商。`);
      result.added++;
      if (!canActivate && provider.inFailoverQueue === true) result.skipped++;
    } else {
      const changed = !isDeepStrictEqual(providerDefinition(existing), definition);
      const knownEndpoints = endpoints(existing);
      const newEndpoints = sourceEndpoints.filter(url => !knownEndpoints.includes(url));
      const removedEndpoints = knownEndpoints.filter(url => !sourceEndpoints.includes(url));
      const queued = existing.inFailoverQueue === true;
      const queueChanged = canActivate && typeof provider.inFailoverQueue === 'boolean' && provider.inFailoverQueue !== queued;
      if (changed) {
        const updated = await invoke(relay, app, 'update_provider', { ...args, originalId: id });
        if (updated !== true) throw new Error(`CC Switch 未确认更新 ${app} 的供应商。`);
      }
      for (const url of newEndpoints) await invoke(relay, app, 'add_custom_endpoint', { app, providerId: id, url });
      for (const url of removedEndpoints) await invoke(relay, app, 'remove_custom_endpoint', { app, providerId: id, url });
      if (queueChanged) {
        const command = provider.inFailoverQueue === true ? 'add_to_failover_queue' : 'remove_from_failover_queue';
        await invoke(relay, app, command, { appType: app, providerId: id });
      }
      if (changed || newEndpoints.length || removedEndpoints.length || queueChanged) result.updated++;
    }
    targets.set(provider.id, { id, canActivate });
  }

  const currentTarget = source.currentProviderId ? targets.get(source.currentProviderId) : undefined;
  const routeTarget = source.routeProviderId ? targets.get(source.routeProviderId) : undefined;
  const direct = currentTarget?.canActivate ? currentTarget.id : undefined;
  const route = routeTarget?.canActivate ? routeTarget.id : undefined;
  if (source.mode !== 'direct' && (!route || (source.mode === 'stack' && app === 'gemini'))) {
    result.skipped++;
    return;
  }
  if (source.currentProviderId && !direct) result.skipped++;
  if (source.proxyConfig) await syncProxyTuning(relay, app, source.proxyConfig);

  const actual = modeView(await invoke(relay, app, 'get_app_mode', { appType: app }), app);
  const switchDirect = direct !== undefined && actual.direct !== direct;
  const leaveProxy = actual.mode !== 'direct' && (switchDirect || (source.mode === 'direct' && direct !== undefined));
  if (leaveProxy) await invoke(relay, app, 'set_proxy_takeover_for_app', { appType: app, enabled: false });
  if (switchDirect) await invoke(relay, app, 'switch_provider', { app, id: direct });

  let changed = leaveProxy || switchDirect;
  if (source.mode === 'direct') {
    if (route && (actual.mode === 'direct' || leaveProxy) && route !== actual.route) {
      await invoke(relay, app, 'set_proxy_route', { appType: app, providerId: route });
      changed = true;
    }
  } else {
    const obsoleteMembers: string[] = [];
    if (source.mode === 'stack') {
      const stack = record(await invoke(relay, app, 'get_proxy_stack', { appType: app }));
      if (!Array.isArray(stack?.members)) throw new Error(`CC Switch 未返回 ${app} 的聚合供应商。`);
      const currentMembers = new Set(stack.members.map(member => record(member)?.providerId));
      const desiredMembers = new Set([route]);
      for (const sourceId of new Set(source.stackProviderIds)) {
        const member = targets.get(sourceId);
        if (!member) { result.skipped++; continue; }
        const providerId = member.id;
        desiredMembers.add(providerId);
        if (currentMembers.has(providerId)) continue;
        if (!member.canActivate) { result.skipped++; continue; }
        await invoke(relay, app, 'set_proxy_stack_member', { appType: app, providerId, enabled: true });
        changed = true;
      }
      for (const providerId of currentMembers) {
        if (typeof providerId === 'string' && /^aork-installed-[0-9a-f]{32}$/.test(providerId) && !desiredMembers.has(providerId)) {
          obsoleteMembers.push(providerId);
        }
      }
    }
    if (leaveProxy || actual.mode !== source.mode || !actual.attached || actual.route !== route) {
      await invoke(relay, app, 'set_proxy_takeover_for_app', { appType: app, enabled: true, stack: source.mode === 'stack', route });
      changed = true;
    }
    // The pinned backend refuses to remove the active default provider. Reconcile only after the new route is set.
    for (const providerId of obsoleteMembers) {
      await invoke(relay, app, 'set_proxy_stack_member', { appType: app, providerId, enabled: false });
      changed = true;
    }
  }
  if (changed) result.selected++;
}

/** Projects the installed app's portable choices through the same native methods used by the embedded UI. */
export async function syncInstalledCcSwitch(config: InstalledCcSwitchConfiguration, relay: RelayInvoke): Promise<SyncResult> {
  const result = { read: 0, added: 0, updated: 0, selected: 0, skipped: 0 };
  if (config.outboundProxyUrl !== undefined) {
    const previous = await invoke(relay, '出站代理', 'get_global_proxy_url', {});
    if ((previous ?? '') !== config.outboundProxyUrl) {
      await invoke(relay, '出站代理', 'set_global_proxy_url', { url: config.outboundProxyUrl });
    }
  }
  for (const source of config.agents) {
    result.read += source.providers.length;
    await syncAgent(relay, source, result);
  }
  return result;
}
