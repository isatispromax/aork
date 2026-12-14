import { publicManifest, publicProfile, recordRejection, loadRejection, GraphPreflightError } from './diagnostics.js';
import { applyPendingEnable } from './initial-enable.js';
import { createMobileListener } from './mobile-listener.js';
import { loadInitialProfile } from './install.js';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { resolve, join, extname } from 'node:path';
import { z } from 'zod';
import { API_VERSION, SDK_VERSION, AorkError, distributionProfileSchema } from '@aork/sdk';
import type { Bootstrap, Diagnostic, DistributionProfile } from '@aork/sdk';
import { activateGraph, affectedPluginClosure, validateConfiguration, preflightRepositories, inspectCatalog, inspectGraph, inspectPackageManifest, maintainPlugin } from '@aork/kernel';
import type { ActiveGraph, PluginGraph } from '@aork/kernel';
import { openStorage } from '@aork/storage';
import { createHttpTransport } from '@aork/transport-http';
import type { PublicAsset } from '@aork/transport-http';
import { AUTHORIZATION_SERVICE, PLUGIN_DIAGNOSTICS_SERVICE, PLUGIN_MANAGEMENT_SERVICE } from '@aork/sdk/server';
import type { AuthorizationService, PluginManagementService } from '@aork/sdk/server';

export { enablePluginWithInitialSchema } from './initial-enable.js';

export interface HostOptions { dataDir: string; host?: string; port?: number; distributionDir?: string; insecureLoopback?: boolean; publicOrigin?: string; devReload?: boolean; requireHealthyGraph?: boolean; pendingUpdate?: string; tls?: { cert: string; key: string } }
const startupSchema = z.object({ version: z.literal(1), tls: z.object({ cert: z.string().min(1), key: z.string().min(1) }).strict().nullable().default(null), host: z.string().min(1), port: z.number().int().min(0).max(65535), insecureLoopback: z.boolean().default(false), publicOrigin: z.string().nullable().default(null) }).strict();
const contentType = (path: string) => ({ '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2' })[extname(path)] ?? 'application/octet-stream';

export async function startHost(options: HostOptions) {
  const storage = await openStorage(options.dataDir);
  const hostEpoch = randomUUID();
  let active: ActiveGraph | undefined;
  let transport: ReturnType<typeof createHttpTransport> | undefined;
  let mobile: ReturnType<typeof createMobileListener> | undefined;
  try {
    const distributionDir = resolve(options.distributionDir ?? 'dist');
    const savedStartup = startupSchema.parse(storage.loadStartup() ?? { version: 1, host: '127.0.0.1', port: 6688 });
    const startup = startupSchema.parse({ ...savedStartup, ...(options.tls ? { tls: options.tls } : {}), ...(options.host !== undefined ? { host: options.host } : {}), ...(options.port !== undefined ? { port: options.port } : {}), ...(options.insecureLoopback !== undefined ? { insecureLoopback: options.insecureLoopback } : {}), ...(options.publicOrigin !== undefined ? { publicOrigin: options.publicOrigin } : {}) });
    if (startup.insecureLoopback && !['127.0.0.1', '::1'].includes(startup.host)) throw new Error('Insecure cookies are permitted only with an explicit loopback bind');
    if (startup.publicOrigin) {
      const origin = new URL(startup.publicOrigin);
      if (origin.origin !== startup.publicOrigin || origin.username || origin.password || (origin.protocol !== 'https:' && !(startup.insecureLoopback && origin.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname)))) throw new Error('public-origin must be a canonical HTTPS origin, or HTTP loopback in explicit development mode');
    }
    // Remember file paths only. A restart without CLI flags must not downgrade
    // an SSH deployment to plaintext if its certificate is missing.
    let directTls;
    let primaryPin;
    if (startup.tls) {
      if (startup.insecureLoopback || !z.ipv4().safeParse(startup.host).success ||
          (startup.publicOrigin && startup.publicOrigin !== new URL('https://' + startup.host + ':' + startup.port).origin))
        throw new Error('Direct TLS requires an IPv4 bind and the same HTTPS origin');
      const cert = await readFile(startup.tls.cert, 'utf8');
      const leaf = new X509Certificate(cert);
      if (!leaf.checkIP(startup.host) || Date.parse(leaf.validFrom) > Date.now() || Date.parse(leaf.validTo) <= Date.now())
        throw new Error('Invalid TLS certificate for the selected address');
      directTls = { cert, key: await readFile(startup.tls.key, 'utf8') };
      primaryPin = createHash('sha256').update(leaf.raw).digest('base64url');
    }
    await applyPendingEnable(storage, distributionDir);
    const persistedProfile = storage.loadProfile();
    const profile = distributionProfileSchema.parse(persistedProfile ?? await loadInitialProfile(storage.dataDir) ?? JSON.parse(await readFile(join(distributionDir, 'profiles/personal-server.json'), 'utf8')));
    storage.checkProfile(profile);
    let graph = await inspectGraph(profile, join(distributionDir, 'plugins'), join(storage.dataDir, 'plugins'));
    const diagnostics: Diagnostic[] = [...graph.diagnostics];
    if (options.requireHealthyGraph && diagnostics.length) throw new GraphPreflightError(diagnostics[0]!);
    const inspect = async () => ({ profile: publicProfile(graph.profile), pluginGraphHash: graph.hash, diagnostics:[...diagnostics,...(active?.lifecycleDiagnostics??[])], rejected: await loadRejection(storage.dataDir), plugins: graph.packages.map(pkg => ({ id: pkg.manifest.id, version: pkg.manifest.version, requires: pkg.manifest.requires, provides: pkg.manifest.provides, capabilities: pkg.manifest.capabilities, configured: !!graph.profile.plugins.find(plugin => plugin.id === pkg.manifest.id)?.config })) });
    let assets = await distributionAssets(distributionDir, graph);
    let applying = false;
    const apply = async (candidate: DistributionProfile, expectedGraph = graph.hash) => {
      if(expectedGraph!==graph.hash)throw new AorkError('RELOAD_REQUIRED','The plugin graph changed; reload the page',409);
      if (applying) throw new AorkError('PLUGIN_CHANGING', 'A plugin change is already in progress', 409);
      applying = true;
      const previous = graph;
      try {
        storage.checkProfile(candidate);
        const next = await inspectGraph(candidate, join(distributionDir, 'plugins'), join(storage.dataDir, 'plugins'));
        if (next.diagnostics.length) throw new GraphPreflightError(next.diagnostics[0]!);
        for(const pkg of next.packages){const before=graph.packages.find(item=>item.manifest.id===pkg.manifest.id);if(before&&before.hash!==pkg.hash)throw new AorkError('PLUGIN_MAINTENANCE_REQUIRED','Replacing loaded package files requires maintenance and a restart',409);}
        await preflightRepositories(next.packages,storage.durable.bind);
        const nextAssets = await distributionAssets(distributionDir, next);
        if (!active) throw new AorkError('PLUGIN_GRAPH_UNAVAILABLE', 'Use local profile repair before changing plugins', 503);
        await active.reconfigure(next,()=>{
          storage.saveProfile(next.profile);
          graph=next;
          assets.clear();for(const[name,asset]of nextAssets)assets.set(name,asset);
          diagnostics.splice(0,diagnostics.length,...next.diagnostics);
        });
        return { pluginGraphHash: next.hash, reloadRequired: true as const };
      } catch (error) { await recordRejection(storage.dataDir, error); throw error; }
      finally { applying = false; }
    };
    const management: PluginManagementService = {
      async inspect() {
        const current=graph;
        const plugins = [];
        const catalog=[...await inspectCatalog(join(distributionDir,'plugins')),...await inspectCatalog(join(storage.dataDir,'plugins'))];
        const entries=[...new Map([...current.profile.plugins,...catalog].map(item=>[`${item.id}@${item.version}`,item])).values()];
        for (const entry of entries) {
          const selection=current.profile.plugins.find(item=>item.id===entry.id&&item.version===entry.version);
          const manifest=await inspectPackageManifest(entry,join(distributionDir,'plugins'),join(storage.dataDir,'plugins'));
          plugins.push({id:entry.id,version:entry.version,selected:!!selection,enabled:selection?.enabled??false,status:selection?(selection.enabled?'active' as const:'disabled' as const):'available' as const,capabilities:manifest.capabilities,requires:manifest.requires,provides:manifest.provides,dependencies:manifest.dependencies,config:selection?.config??{},...(manifest.configSchema!==undefined?{configSchema:manifest.configSchema}:{}),ui:manifest.ui});
        }
        return {pluginGraphHash:current.hash, profile:structuredClone(current.profile),plugins};
      },
      async configure(pluginId, config, version) {
        const expectedGraph=graph.hash;
        const candidate=structuredClone(graph.profile);let selection=candidate.plugins.find(item=>item.id===pluginId);
        if(selection&&version&&selection.version!==version)throw new AorkError('PLUGIN_VERSION_CHANGE_REQUIRES_MAINTENANCE','Replacing a previously selected version requires maintenance',409);
        if(!selection){if(!version)throw new AorkError('PLUGIN_VERSION_REQUIRED','Explicitly select an installed exact version');selection={id:pluginId,version,enabled:false};candidate.plugins.push(selection);}
        const manifest=await inspectPackageManifest(selection,join(distributionDir,'plugins'),join(storage.dataDir,'plugins'));
        try{validateConfiguration(manifest,config);}catch(error){await recordRejection(storage.dataDir,error);throw error;}selection.config=config; return apply(candidate,expectedGraph);
      },
      async setEnabled(pluginId, enabled, version) {
        const candidate=structuredClone(graph.profile);let selection=candidate.plugins.find(item=>item.id===pluginId);
        if(selection&&version&&selection.version!==version)throw new AorkError('PLUGIN_VERSION_CHANGE_REQUIRES_MAINTENANCE','Replacing a previously selected version requires maintenance',409);
        if(!selection){if(!enabled||!version)throw new AorkError('PLUGIN_VERSION_REQUIRED','Explicitly select an installed exact version');selection={id:pluginId,version,enabled};candidate.plugins.push(selection);}
        const affected=enabled?[pluginId]:affectedPluginClosure(graph,[pluginId]);
        for(const item of candidate.plugins)if(affected.includes(item.id))item.enabled=enabled;
        if(!enabled) {
          for(const [contract,provider]of Object.entries(candidate.ui.providers))if(affected.includes(provider.split(':')[0]!)) {
            const fallback=candidate.ui.fallbacks?.[contract];if(fallback&&!affected.includes(fallback.split(':')[0]!))candidate.ui.providers[contract]=fallback;
            else throw new AorkError('UI_REPLACEMENT_REQUIRED','Select an explicit compatible replacement for every affected UI provider before disabling this plugin');
          }
          if(candidate.ui.fallbacks)for(const[contract,provider]of Object.entries(candidate.ui.fallbacks))if(affected.includes(provider.split(':')[0]!))delete candidate.ui.fallbacks[contract];
          // Renderer contributions are removed with their plugin; affected media types fall back to file information and download.
          if(candidate.ui.renderers)for(const[mediaType,provider]of Object.entries(candidate.ui.renderers))if(affected.includes(provider.split(':')[0]!))delete candidate.ui.renderers[mediaType];
          candidate.ui.extensions=candidate.ui.extensions.filter(item=>!affected.includes(item.id.split(':')[0]!));
          if(candidate.services)for(const[contract,provider]of Object.entries(candidate.services))if(affected.includes(provider))delete candidate.services[contract];
        }
        return apply(candidate);
      },
      async compose(ui) {return apply({...structuredClone(graph.profile),ui});},
    };
    try { active = await activateGraph(graph, pluginId => storage.scope(pluginId), { bind: storage.durable.bind, managedWorkspaces: join(storage.dataDir, 'workspaces'), allowInitialMigrations: storage.scope('@host/lifecycle').get('started')!==true, pluginStateRoot: join(storage.dataDir, 'plugin-state'), hostEpoch, transactions: { run: storage.durable.transaction }, publishEvents: storage.durable.publishEvents, factStream: storage.durable.factStream, consumeFacts: storage.durable.consumeFacts }, new Map<string,unknown>([[PLUGIN_DIAGNOSTICS_SERVICE, { inspect }],[PLUGIN_MANAGEMENT_SERVICE, management]])); }
    catch (error) {
      const pluginId = error && typeof error === 'object' && 'pluginId' in error ? String(error.pluginId) : undefined;
      diagnostics.push({ code: 'PLUGIN_ACTIVATION_FAILED', message: pluginId ? `${pluginId} failed during server activation; inspect the selected plugin using local maintenance` : 'Server plugin graph activation failed; use local maintenance', ...(pluginId ? { pluginId } : {}), location: 'server.activation' });
      if (options.requireHealthyGraph) throw new GraphPreflightError(diagnostics[0]!);
    }
    if(active)storage.scope('@host/lifecycle').set('started',true);
    if (!persistedProfile) storage.saveProfile(graph.profile);
    const importMap = await readFile(join(distributionDir, 'runtime/import-map.json'), 'utf8');
    const devReload = options.devReload ? `<meta name="aork-dev-epoch" content="${hostEpoch}" />` : '';
    const html = (await readFile(join(distributionDir, 'web/index.html'), 'utf8')).replace('<!--AORK_IMPORT_MAP-->', `${devReload}<script type="importmap">${importMap.replaceAll('<', '\\u003c')}</script>`);
    const bootstrap = (access: Bootstrap['access']): Bootstrap => ({
      apiVersion: API_VERSION, sdkVersion: SDK_VERSION, hostEpoch, pluginGraphHash: graph.hash,
      profile: publicProfile(graph.profile), access, diagnostics:[...diagnostics,...(active?.lifecycleDiagnostics??[])], ui: { ...graph.profile.ui, renderers: graph.renderers },
      plugins: graph.packages.map(pkg => ({ id: pkg.manifest.id, version: pkg.manifest.version,
        ...(pkg.manifest.client ? { client: `/plugins/${pkg.hash}/${pkg.manifest.client}` } : {}),
        styles: pkg.manifest.assets.filter(path => path.endsWith('.css')).map(path => `/plugins/${pkg.hash}/${path}`), manifest: publicManifest(pkg.manifest) })),
      maintenance: { command: 'pnpm aork doctor --data-dir <data-directory>' },
    });
    let servedOrigin = startup.publicOrigin ?? '';
    // Both listeners must reject user traffic until the updater commits or
    // restores its snapshot. Avoid a filesystem check after that first commit.
    const marker = options.pendingUpdate;
    let pending = !!marker && existsSync(marker);
    const shared = { active, bootstrap, assets, html, durable: storage.durable, streamCounts: new Map<string, number>(),
      ...(marker && pending && { updatePending: () => (pending = pending && existsSync(marker)) }),
    };
    mobile = createMobileListener(storage.scope('@host/mobile'), shared);
    transport = createHttpTransport({ ...shared, origin: () => servedOrigin, insecureLoopback: startup.insecureLoopback, mobileListener: { ...mobile.listener, ...(primaryPin && { primaryPin }) }, ...(directTls && { directTls }) });
    const url = await transport.listen({ host: startup.host, port: startup.port });
    servedOrigin ||= url;
    storage.saveStartup(startup);
    if (active?.service<AuthorizationService>(AUTHORIZATION_SERVICE)?.pair) await mobile.restore();
    let closed = false;
    const accessUrl = active?.service<AuthorizationService>(AUTHORIZATION_SERVICE)?.accessUrl(servedOrigin);
    return { url, accessUrl, dataDir: storage.dataDir,
      async prepareForUpdate() {
        return !closed && !applying && !!active && active.prepareForUpdate();
      },
      async close() {
        if (closed) return; closed = true;
        try { await transport!.close(); } finally {
          try { await mobile!.close(); } finally { try { await active?.close(); } finally { await storage.close(); } }
        }
      },
    };
  } catch (error) { await transport?.close(); await mobile?.close(); await active?.close(); await storage.close(); throw error; }
}

function authorizationOwner(graph: PluginGraph) {
  const candidates = graph.packages.filter(pkg => pkg.manifest.provides.includes(AUTHORIZATION_SERVICE));
  const selection = graph.profile.services?.[AUTHORIZATION_SERVICE];
  return selection ? candidates.find(pkg => pkg.manifest.id === selection) : candidates.length === 1 ? candidates[0] : undefined;
}

/** Access repair stays available without activating a broken authentication plugin. */
export async function maintainAccess(options: { dataDir: string; distributionDir?: string; action: 'rotate' | 'recover' }) {
  const storage = await openStorage(options.dataDir);
  try {
    const distributionDir = resolve(options.distributionDir ?? 'dist');
    const pluginsDir = join(distributionDir, 'plugins');
    const defaults = distributionProfileSchema.parse(JSON.parse(await readFile(join(distributionDir, 'profiles/personal-server.json'), 'utf8')));
    const profile = distributionProfileSchema.parse(storage.loadProfile() ?? await loadInitialProfile(storage.dataDir) ?? defaults);
    if (options.action === 'recover') {
      const defaultGraph = await inspectGraph(defaults, pluginsDir);
      const owner = authorizationOwner(defaultGraph);
      if (!owner) throw new Error('Distribution has no default authorization provider');
      const competitors = new Set<string>();
      for (const selection of profile.plugins.filter(plugin => plugin.enabled && plugin.id !== owner.manifest.id)) {
        const manifest = await inspectPackageManifest(selection, pluginsDir, join(storage.dataDir, 'plugins'));
        if (manifest.provides.includes(AUTHORIZATION_SERVICE)) competitors.add(selection.id);
      }
      profile.plugins = [...profile.plugins.filter(plugin => plugin.id !== owner.manifest.id).map(plugin => competitors.has(plugin.id) ? { ...plugin, enabled: false } : plugin), { ...defaults.plugins.find(plugin => plugin.id === owner.manifest.id)!, enabled: true }];
      profile.services = { ...profile.services, [AUTHORIZATION_SERVICE]: owner.manifest.id };
      for (const contract of ['aork.auth.login@1', 'aork.auth.controls@1']) {
        profile.ui.providers[contract] = defaults.ui.providers[contract]!;
        const fallback = defaults.ui.fallbacks?.[contract];
        if (fallback) (profile.ui.fallbacks ??= {})[contract] = fallback;
        else if (profile.ui.fallbacks) delete profile.ui.fallbacks[contract];
      }
    }
    const graph = await inspectGraph(profile, pluginsDir, join(storage.dataDir, 'plugins'));
    if (graph.diagnostics.length) throw new Error('Profile has additional faults; use doctor and profile apply before access recovery');
    const owner = authorizationOwner(graph);
    if (!owner) throw new Error('Profile has no authorization provider; use local access recover');
    const result = await maintainPlugin(owner, storage.scope(owner.manifest.id), options.action);
    if (options.action === 'recover') storage.saveProfile(profile);
    return result;
  } finally { await storage.close(); }
}

async function distributionAssets(distributionDir: string, graph: PluginGraph) {
  const assets = new Map<string, PublicAsset>();
  async function collect(directory: string, prefix: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const url = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await collect(path, url);
      else if (entry.name !== 'index.html' && entry.name !== 'import-map.json') assets.set(url, { bytes: await readFile(path), type: contentType(path), revalidate: url === '/assets/aork-mark.svg' });
    }
  }
  await collect(join(distributionDir, 'web/assets'), '/assets');
  await collect(join(distributionDir, 'runtime'), '/runtime');
  for (const pkg of graph.packages) {
    for (const entry of [pkg.manifest.client, ...pkg.manifest.assets]) if (entry) assets.set(`/plugins/${pkg.hash}/${entry}`, { bytes: pkg.assets.get(entry)!, type: contentType(entry) });
  }
  return assets;
}

/** Local maintenance only; it takes the same exclusive data lock as serve. */
export async function maintainProfile(options: { dataDir: string; distributionDir?: string; profile?: unknown }) {
  const storage = await openStorage(options.dataDir);
  try {
    const distributionDir = resolve(options.distributionDir ?? 'dist');
    const profile: DistributionProfile = distributionProfileSchema.parse(options.profile ?? storage.loadProfile() ?? await loadInitialProfile(storage.dataDir) ?? JSON.parse(await readFile(join(distributionDir, 'profiles/personal-server.json'), 'utf8')));
    const graph = await inspectGraph(profile, join(distributionDir, 'plugins'), join(storage.dataDir, 'plugins'));
    if (options.profile && graph.diagnostics.length) throw new GraphPreflightError(graph.diagnostics[0]!);
    if(options.profile){storage.checkProfile(profile);if(storage.scope('@host/lifecycle').get('started')===true)await preflightRepositories(graph.packages,storage.durable.bind);}
    if (options.profile) storage.saveProfile(profile);
    const catalog = [];
    for (const [source, directory] of [['distribution', join(distributionDir, 'plugins')], ['installed', join(storage.dataDir, 'plugins')]] as const) {
      for (const pkg of await inspectCatalog(directory)) catalog.push({ ...pkg, source, enabled: graph.profile.plugins.some(selection => selection.id === pkg.id && selection.version === pkg.version && selection.enabled) });
    }
    return { profile: publicProfile(profile), rejected: await loadRejection(storage.dataDir), startup: storage.loadStartup(), pluginGraphHash: graph.hash, diagnostics: graph.diagnostics, catalog, plugins: graph.packages.map(pkg => ({ id: pkg.manifest.id, version: pkg.manifest.version })) };
  } catch (error) { if (options.profile) await recordRejection(storage.dataDir, error); throw error; } finally { await storage.close(); }
}
