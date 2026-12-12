import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const apps = ['claude', 'codex', 'gemini'] as const;
type Agent = typeof apps[number];
type SqlRow = Record<string, unknown>;
type Provider = Record<string, unknown> & { id: string; name: string };

const schemaVersion = 31;
const standardBundle = 'com.ccswitch.desktop';
const execute = promisify(execFile);
const currentProviderKey: Record<Agent, string> = {
  claude: 'currentProviderClaude',
  codex: 'currentProviderCodex',
  gemini: 'currentProviderGemini',
};

export interface InstalledCcSwitchAgentConfiguration {
  app: Agent;
  providers: Provider[];
  currentProviderId?: string;
  routeProviderId?: string;
  mode: 'direct' | 'route' | 'stack';
  stackProviderIds: string[];
  proxyConfig?: Record<string, unknown>;
  commonConfig?: string;
}

export interface InstalledCcSwitchConfiguration {
  agents: InstalledCcSwitchAgentConfiguration[];
  outboundProxyUrl?: string;
}

class ConfigurationReadError extends Error {}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

async function fileInfo(path: string) {
  try { return await stat(path); }
  catch (error) {
    if (missing(error)) return undefined;
    throw new ConfigurationReadError('无法访问普通安装版 CC Switch 的配置文件。');
  }
}

async function optionalJson(path: string, label: string): Promise<Record<string, unknown>> {
  const info = await fileInfo(path);
  if (!info) return {};
  if (!info.isFile()) throw new ConfigurationReadError(`普通安装版 CC Switch 的${label}无效。`);
  try {
    const data = record(JSON.parse(await readFile(path, 'utf8')));
    if (data) return data;
  } catch (error) {
    if (missing(error)) return {};
  }
  throw new ConfigurationReadError(`无法解析普通安装版 CC Switch 的${label}。`);
}

function standardAppData(home: string): string {
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', standardBundle);
  if (process.platform === 'win32') return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), standardBundle);
  const xdg = process.env.XDG_DATA_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(home, '.local', 'share'), standardBundle);
}

export async function findInstalledCcSwitchDirectory(home = homedir()): Promise<string | undefined> {
  const paths = await optionalJson(join(standardAppData(home), 'app_paths.json'), '配置目录设置');
  const override = typeof paths.app_config_dir_override === 'string' ? paths.app_config_dir_override.trim() : '';
  let directory = join(home, '.cc-switch');
  if (override) {
    const location = override === '~' ? home
      : /^~[\\/]/.test(override) ? resolve(home, override.slice(2)) : override;
    if (!isAbsolute(location)) throw new ConfigurationReadError('普通安装版 CC Switch 的自定义配置目录需要使用绝对路径。');
    if ((await fileInfo(location))?.isDirectory()) directory = location;
  }
  const database = await fileInfo(join(directory, 'cc-switch.db'));
  if (database && !database.isFile()) throw new ConfigurationReadError('普通安装版 CC Switch 的数据库文件无效。');
  return database ? directory : undefined;
}

function parseProviderJson(value: unknown): unknown {
  if (typeof value !== 'string') throw new ConfigurationReadError('普通安装版 CC Switch 的供应商配置无效。');
  try { return JSON.parse(value) as unknown; }
  catch { throw new ConfigurationReadError('普通安装版 CC Switch 有无法解析的供应商配置。'); }
}

function readProviderSettings(row: SqlRow): unknown {
  const parsed = parseProviderJson(row.settings_config);
  if (row.app_type !== 'codex') return parsed;
  const settings = record(parsed);
  if (!settings) throw new ConfigurationReadError('普通安装版 CC Switch 的 Codex 供应商配置无效。');

  // Upstream also stores the entire live auth.json in this field when it imports
  // an existing installation. Reuse an explicit provider key, without copying
  // the login session's tokens into another Codex home.
  const value = record(settings.auth)?.OPENAI_API_KEY;
  const apiKey = typeof value === 'string' ? value.trim() : '';
  return { ...settings, auth: apiKey ? { OPENAI_API_KEY: apiKey } : {} };
}

const providerFields = {
  website_url: 'websiteUrl', category: 'category', created_at: 'createdAt', sort_index: 'sortIndex',
  notes: 'notes', icon: 'icon', icon_color: 'iconColor',
} as const;

function providerFromRow(row: SqlRow, endpoints: SqlRow[]): Provider {
  if (typeof row.id !== 'string' || typeof row.name !== 'string') {
    throw new ConfigurationReadError('普通安装版 CC Switch 的供应商标识无效。');
  }
  const parsedMeta = row.meta == null ? null : parseProviderJson(row.meta);
  const meta = parsedMeta === null ? {} : record(parsedMeta);
  if (!meta) throw new ConfigurationReadError('普通安装版 CC Switch 的供应商元数据格式无效。');
  if (endpoints.length) {
    const customEndpoints = Object.fromEntries(endpoints.map(endpoint => {
      const addedAt = endpoint.added_at ?? 0;
      if (typeof endpoint.url !== 'string' || typeof addedAt !== 'number' || !Number.isSafeInteger(addedAt)) {
        throw new ConfigurationReadError('普通安装版 CC Switch 的供应商端点无效。');
      }
      return [endpoint.url, { url: endpoint.url, addedAt }];
    }));
    meta.custom_endpoints = { ...record(meta.custom_endpoints), ...customEndpoints };
  }
  const provider: Provider = {
    id: row.id, name: row.name, settingsConfig: readProviderSettings(row),
    meta, inFailoverQueue: row.in_failover_queue === 1,
  };
  for (const [source, target] of Object.entries(providerFields)) {
    if (row[source] != null) provider[target] = row[source];
  }
  return provider;
}

const proxyNumericFields = {
  max_retries: 'maxRetries',
  streaming_first_byte_timeout: 'streamingFirstByteTimeout',
  streaming_idle_timeout: 'streamingIdleTimeout',
  non_streaming_timeout: 'nonStreamingTimeout',
  circuit_failure_threshold: 'circuitFailureThreshold',
  circuit_success_threshold: 'circuitSuccessThreshold',
  circuit_timeout_seconds: 'circuitTimeoutSeconds',
  circuit_error_rate_threshold: 'circuitErrorRateThreshold',
  circuit_min_requests: 'circuitMinRequests',
} as const;

function projectProxyConfig(app: Agent, row: SqlRow): Record<string, unknown> {
  const output: Record<string, unknown> = {
    appType: app, enabled: row.enabled === 1, autoFailoverEnabled: row.auto_failover_enabled === 1,
  };
  for (const [source, target] of Object.entries(proxyNumericFields)) {
    const value = row[source];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new ConfigurationReadError('普通安装版 CC Switch 的代理参数格式无效。');
    }
    output[target] = value;
  }
  return output;
}

// Every row is projected by the read-only CLI in one transaction. Raw DB rows and
// command output stay on the Host and never appear in errors or command receipts.
const readConfigurationSql = `PRAGMA trusted_schema = OFF;
BEGIN;
SELECT json_object(
  'version', (SELECT user_version FROM pragma_user_version),
  'providers', json((SELECT json_group_array(json_object(
    'app_type', app_type, 'id', id, 'name', name, 'settings_config', settings_config,
    'website_url', website_url, 'category', category, 'created_at', created_at,
    'sort_index', sort_index, 'notes', notes, 'icon', icon, 'icon_color', icon_color,
    'meta', meta, 'is_current', is_current, 'in_failover_queue', in_failover_queue
    )) FROM (SELECT * FROM providers WHERE app_type IN ('claude', 'codex', 'gemini')
      ORDER BY app_type, sort_index IS NULL, sort_index, created_at, id))),
  'endpoints', json((SELECT json_group_array(json_object(
    'app_type', app_type, 'provider_id', provider_id, 'url', url, 'added_at', added_at
    )) FROM (SELECT * FROM provider_endpoints WHERE app_type IN ('claude', 'codex', 'gemini')
      ORDER BY added_at, url))),
  'proxies', json((SELECT json_group_array(json_object(
    'app_type', app_type, 'enabled', enabled, 'auto_failover_enabled', auto_failover_enabled,
    'max_retries', max_retries, 'streaming_first_byte_timeout', streaming_first_byte_timeout,
    'streaming_idle_timeout', streaming_idle_timeout, 'non_streaming_timeout', non_streaming_timeout,
    'circuit_failure_threshold', circuit_failure_threshold, 'circuit_success_threshold', circuit_success_threshold,
    'circuit_timeout_seconds', circuit_timeout_seconds, 'circuit_error_rate_threshold', circuit_error_rate_threshold,
    'circuit_min_requests', circuit_min_requests
    )) FROM proxy_config WHERE app_type IN ('claude', 'codex', 'gemini'))),
  'settings', json((SELECT json_group_array(json_object('key', key, 'value', value)) FROM settings
    WHERE key IN ('common_config_claude', 'common_config_codex', 'common_config_gemini', 'global_proxy_url')))
);
COMMIT;`;

async function readDatabase(path: string, preferences: Record<string, unknown>, liveState: Record<string, unknown>): Promise<InstalledCcSwitchConfiguration> {
  try {
    const executable = process.platform === 'darwin' ? '/usr/bin/sqlite3' : 'sqlite3';
    const init = process.platform === 'win32' ? 'NUL' : '/dev/null';
    const { stdout } = await execute(executable, [
      '-readonly', '-batch', '-bail', '-init', init, '-cmd', '.timeout 1000', resolve(path), readConfigurationSql,
    ], { encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
    const data = record(JSON.parse(stdout));
    const version = data?.version;
    if (typeof version !== 'number' || version < 1 || version > schemaVersion) {
      throw new ConfigurationReadError('普通安装版 CC Switch 的数据库版本不受支持。');
    }
    const providerRows = data?.providers as SqlRow[];
    const endpointRows = data?.endpoints as SqlRow[];
    const proxyRows = data?.proxies as SqlRow[];
    const settings = new Map((data?.settings as SqlRow[]).map(row => [row.key, row.value]));
    const liveApps = record(liveState.apps);

    const agents = apps.map(app => {
      const rows = providerRows.filter(row => row.app_type === app);
      const providers = rows.map(row => providerFromRow(row,
        endpointRows.filter(endpoint => endpoint.app_type === app && endpoint.provider_id === row.id)));
      const knownIds = new Set(providers.map(provider => provider.id));
      const known = (value: unknown) => typeof value === 'string' && knownIds.has(value) ? value : undefined;
      const current = known(preferences[currentProviderKey[app]]) ?? known(rows.find(row => row.is_current === 1)?.id);
      const live = record(liveApps?.[app]);
      const route = known(live?.proxy_route);
      const stack = record(live?.stack);
      const stackProviderIds = Array.isArray(stack?.members)
        ? [...new Set(stack.members.filter((value): value is string => known(value) !== undefined))]
        : [];
      const proxy = proxyRows.find(row => row.app_type === app);
      const routed = live?.mode === 'proxy' || (live?.mode === undefined && proxy?.enabled === 1);
      const mode = routed ? (stack?.enabled === true ? 'stack' : 'route') : 'direct';
      const common = settings.get(`common_config_${app}`);
      return {
        app, providers, mode, stackProviderIds,
        ...(current ? { currentProviderId: current } : {}),
        ...(route ? { routeProviderId: route } : {}),
        ...(proxy ? { proxyConfig: projectProxyConfig(app, proxy) } : {}),
        ...(typeof common === 'string' ? { commonConfig: common } : {}),
      } satisfies InstalledCcSwitchAgentConfiguration;
    });
    const outboundProxyUrl = settings.get('global_proxy_url');
    return { agents, ...(typeof outboundProxyUrl === 'string' ? { outboundProxyUrl } : {}) };
  } catch (error) {
    if (error instanceof ConfigurationReadError) throw error;
    throw new ConfigurationReadError('无法读取普通安装版 CC Switch 的数据库。请检查文件状态和配置格式。');
  }
}

export async function readInstalledCcSwitchConfiguration(home = homedir()): Promise<InstalledCcSwitchConfiguration | undefined> {
  const directory = await findInstalledCcSwitchDirectory(home);
  if (!directory) return;
  const nativeSettings = join(home, '.cc-switch');
  const [preferences, liveState] = await Promise.all([
    optionalJson(join(nativeSettings, 'settings.json'), '设备设置'),
    optionalJson(join(nativeSettings, 'live-state.json'), '设备状态'),
  ]);
  return readDatabase(join(directory, 'cc-switch.db'), preferences, liveState);
}
