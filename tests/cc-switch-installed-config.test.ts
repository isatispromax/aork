import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, test, vi } from 'vitest';
import { findInstalledCcSwitchDirectory, readInstalledCcSwitchConfiguration } from '../plugins/cc-switch/src/installed-config.js';

const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function fixtureHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'aork-cc-switch-installed-'));
  directories.push(home);
  vi.stubEnv('XDG_DATA_HOME', join(home, '.local', 'share'));
  vi.stubEnv('APPDATA', join(home, 'AppData', 'Roaming'));
  return home;
}

async function fixtureDatabase(directory: string): Promise<DatabaseSync> {
  await mkdir(directory, { recursive: true });
  const db = new DatabaseSync(join(directory, 'cc-switch.db'));
  db.exec(`PRAGMA journal_mode = WAL;
    PRAGMA user_version = 31;
    CREATE TABLE providers (app_type TEXT, id TEXT, name TEXT, settings_config TEXT,
      website_url TEXT, category TEXT, created_at INTEGER, sort_index INTEGER, notes TEXT,
      icon TEXT, icon_color TEXT, meta TEXT, is_current INTEGER, in_failover_queue INTEGER);
    CREATE TABLE provider_endpoints (app_type TEXT, provider_id TEXT, url TEXT, added_at INTEGER);
    CREATE TABLE proxy_config (app_type TEXT, enabled INTEGER, auto_failover_enabled INTEGER,
      max_retries INTEGER, streaming_first_byte_timeout INTEGER, streaming_idle_timeout INTEGER,
      non_streaming_timeout INTEGER, circuit_failure_threshold INTEGER, circuit_success_threshold INTEGER,
      circuit_timeout_seconds INTEGER, circuit_error_rate_threshold REAL, circuit_min_requests INTEGER,
      listen_port INTEGER, listen_address TEXT);
    CREATE TABLE settings (key TEXT, value TEXT);`);
  return db;
}

function addProvider(db: DatabaseSync, app: string, id: string, current = false) {
  db.prepare(`INSERT INTO providers (app_type, id, name, settings_config, meta, is_current, in_failover_queue)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(app, id, `${app} ${id}`, '{"sample":"fixture"}', '{"commonConfigEnabled":true}', current ? 1 : 0, 1);
}

test('reads the installed provider configuration and effective modes from an active WAL database', async () => {
  const home = await fixtureHome();
  const directory = join(home, '.cc-switch');
  using db = await fixtureDatabase(directory);
  addProvider(db, 'claude', 'database-selection', true);
  addProvider(db, 'claude', 'device-selection');
  addProvider(db, 'codex', 'codex-selection', true);
  addProvider(db, 'gemini', 'gemini-selection', true);
  addProvider(db, 'dsh', 'filtered-app');
  db.exec(`INSERT INTO provider_endpoints VALUES ('claude','device-selection','https://fixture.invalid',12);
    INSERT INTO proxy_config VALUES ('claude',1,1,3,60,120,600,4,2,60,0.6,10,15721,'0.0.0.0');
    INSERT INTO proxy_config VALUES ('gemini',1,0,3,60,120,600,4,2,60,0.6,10,15721,'0.0.0.0');
    INSERT INTO settings VALUES ('common_config_claude','{"sample":"common"}'),
      ('global_proxy_url','http://127.0.0.1:8080'), ('unrelated','unused-setting-marker');`);
  const settings = JSON.stringify({ currentProviderClaude: 'device-selection', currentProviderCodex: 'deleted-selection' });
  await writeFile(join(directory, 'settings.json'), settings);
  await writeFile(join(directory, 'live-state.json'), JSON.stringify({ apps: {
    claude: { mode: 'proxy', attached: true, proxy_route: 'device-selection',
      stack: { enabled: true, members: ['device-selection', 'deleted-selection', 'device-selection'] }, contract: { private: 'unused-contract-marker' } },
    codex: { mode: 'direct', proxy_route: 'codex-selection' },
  } }));

  expect(await findInstalledCcSwitchDirectory(home)).toBe(directory);
  const config = await readInstalledCcSwitchConfiguration(home);
  expect(config).toMatchObject({ outboundProxyUrl: 'http://127.0.0.1:8080', agents: [
    { app: 'claude', currentProviderId: 'device-selection', routeProviderId: 'device-selection',
      mode: 'stack', stackProviderIds: ['device-selection'], commonConfig: '{"sample":"common"}',
      proxyConfig: { appType: 'claude', enabled: true, autoFailoverEnabled: true, maxRetries: 3, circuitErrorRateThreshold: 0.6 } },
    { app: 'codex', mode: 'direct', currentProviderId: 'codex-selection', routeProviderId: 'codex-selection' },
    { app: 'gemini', mode: 'route', currentProviderId: 'gemini-selection' },
  ] });
  expect(config?.agents[0]?.providers.find(provider => provider.id === 'device-selection')).toMatchObject({
    settingsConfig: { sample: 'fixture' }, meta: { commonConfigEnabled: true,
      custom_endpoints: { 'https://fixture.invalid': { url: 'https://fixture.invalid', addedAt: 12 } } }, inFailoverQueue: true,
  });
  expect(JSON.stringify(config)).not.toMatch(/15721|0\.0\.0\.0|unused-setting-marker|unused-contract-marker|filtered-app/);
  expect(await readFile(join(directory, 'settings.json'), 'utf8')).toBe(settings);
  expect(db.prepare('SELECT COUNT(*) AS count FROM providers').get()?.count).toBe(5);
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(31);
});

test('reads a configured custom database directory but keeps device selections at the standard home path', async () => {
  const home = await fixtureHome();
  const appData = process.platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : process.platform === 'win32' ? join(home, 'AppData', 'Roaming') : join(home, '.local', 'share');
  const paths = join(appData, 'com.ccswitch.desktop', 'app_paths.json');
  await mkdir(dirname(paths), { recursive: true });
  await writeFile(paths, JSON.stringify({ app_config_dir_override: '~/custom-config' }));
  const custom = join(home, 'custom-config');
  const standard = join(home, '.cc-switch');
  using ordinary = await fixtureDatabase(standard);
  using db = await fixtureDatabase(custom);
  addProvider(ordinary, 'claude', 'old-location', true);
  addProvider(db, 'claude', 'custom-location');
  await writeFile(join(standard, 'settings.json'), JSON.stringify({ currentProviderClaude: 'custom-location' }));
  expect(await findInstalledCcSwitchDirectory(home)).toBe(custom);
  const config = await readInstalledCcSwitchConfiguration(home);
  expect(config?.agents[0]?.providers.map(provider => provider.id)).toEqual(['custom-location']);
  expect(config?.agents[0]?.currentProviderId).toBe('custom-location');
});

test('supplies empty metadata for legacy null values and retains endpoint timestamps', async () => {
  const home = await fixtureHome();
  using db = await fixtureDatabase(join(home, '.cc-switch'));
  addProvider(db, 'claude', 'sql-null');
  addProvider(db, 'codex', 'json-null');
  db.exec(`UPDATE providers SET meta = NULL WHERE id = 'sql-null';
    UPDATE providers SET meta = 'null' WHERE id = 'json-null';
    INSERT INTO provider_endpoints VALUES ('claude','sql-null','https://fixture.invalid',NULL);`);
  const config = await readInstalledCcSwitchConfiguration(home);
  expect(config?.agents[0]?.providers[0]?.meta).toEqual({ custom_endpoints: {
    'https://fixture.invalid': { url: 'https://fixture.invalid', addedAt: 0 },
  } });
  expect(config?.agents[1]?.providers[0]?.meta).toEqual({});
});

test('reads Codex provider API keys without copying installed login sessions', async () => {
  const home = await fixtureHome();
  using db = await fixtureDatabase(join(home, '.cc-switch'));
  addProvider(db, 'codex', 'api-provider');
  addProvider(db, 'codex', 'oauth-provider');
  addProvider(db, 'claude', 'claude-provider');
  const updateSettings = db.prepare('UPDATE providers SET settings_config = ? WHERE id = ?');
  const oauth = { access_token: 'fixture-access', id_token: 'fixture-id', refresh_token: 'fixture-refresh' };
  const codexToml = '[model_providers.fixture]\nbase_url = "https://fixture.invalid"';
  updateSettings.run(JSON.stringify({ config: codexToml, auth: { OPENAI_API_KEY: 'fixture-api-key', tokens: oauth, last_refresh: '2026-01-01' } }), 'api-provider');
  updateSettings.run(JSON.stringify({ config: codexToml, auth: { OPENAI_API_KEY: '  ', tokens: oauth, auth_mode: 'chatgpt' } }), 'oauth-provider');
  const claudeSettings = { env: { ANTHROPIC_API_KEY: 'fixture-claude-key' } };
  updateSettings.run(JSON.stringify(claudeSettings), 'claude-provider');

  const config = await readInstalledCcSwitchConfiguration(home);
  const codex = config?.agents.find(agent => agent.app === 'codex')?.providers;
  expect(codex?.find(row => row.id === 'api-provider')?.settingsConfig).toEqual({ config: codexToml, auth: { OPENAI_API_KEY: 'fixture-api-key' } });
  expect(codex?.find(row => row.id === 'oauth-provider')?.settingsConfig).toEqual({ config: codexToml, auth: {} });
  expect(config?.agents.find(agent => agent.app === 'claude')?.providers[0]?.settingsConfig).toEqual(claudeSettings);
  expect(JSON.stringify(config)).not.toMatch(/fixture-refresh|fixture-access|fixture-id|last_refresh|auth_mode/);
});

test('distinguishes a missing installation from incompatible data without returning contents in errors', async () => {
  const home = await fixtureHome();
  expect(await findInstalledCcSwitchDirectory(home)).toBeUndefined();
  expect(await readInstalledCcSwitchConfiguration(home)).toBeUndefined();
  const directory = join(home, '.cc-switch');
  using db = await fixtureDatabase(directory);
  db.exec('PRAGMA user_version = 32;');
  await expect(readInstalledCcSwitchConfiguration(home)).rejects.toThrow('数据库版本不受支持');
  db.exec('PRAGMA user_version = 31;');
  addProvider(db, 'claude', 'invalid-provider');
  db.prepare('UPDATE providers SET settings_config = ?').run('secret-content-marker');
  await expect(readInstalledCcSwitchConfiguration(home)).rejects.toThrow(/^普通安装版 CC Switch 有无法解析的供应商配置。$/);
  db.exec('DROP TABLE provider_endpoints;');
  await expect(readInstalledCcSwitchConfiguration(home)).rejects.toThrow('无法读取普通安装版 CC Switch 的数据库');
});
