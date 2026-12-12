import { expect, test } from 'vitest';
import { overviewSchema } from '@aork/contracts/agent';
import { agentTypeEntries, chosenEntry } from '../plugins/sessions/src/agent-types.ts';
import type { AgentProfile, AgentsOverview, ProviderDetection } from '@aork/contracts/agent';

const uuid = (seed: string | number) => `${seed}-1111-4111-8111-111111111111`.padStart(36, '0');
const available = (version = '1.2.3'): ProviderDetection => ({ status: 'available', version });
const missingAdapter = (installable = true): ProviderDetection => installable ? { status: 'unavailable', reason: 'adapter-missing', installable: true } : { status: 'unavailable', reason: 'adapter-missing' };
const provider = (id: string, overrides: Partial<AgentsOverview['providers'][number]> = {}): AgentsOverview['providers'][number] =>
  ({ id, label: id, version: '1.0.0', authentication: ['none'], parameters: [], detection: available(), ...overrides });
const profile = (id: string, providerId: string, overrides: Partial<AgentProfile> = {}): AgentProfile =>
  ({ id: uuid(id), name: id, providerId, parameters: {}, versionRequirement: '*', authentication: 'none', credentialRef: null, revision: 1, stateDirectory: `/srv/state/${providerId}/${id}`, ...overrides });
const reading = (one: AgentProfile, availability: 'available' | 'unavailable', reason: AgentsOverview['profiles'][number]['reason'] = null, credentialStatus: AgentsOverview['profiles'][number]['credentialStatus'] = 'not-required') =>
  ({ profile: one, availability, reason, credentialStatus });
const overview = (providers: AgentsOverview['providers'], profiles: AgentsOverview['profiles']): AgentsOverview =>
  ({ providers, profiles, credentials: [], credentialStorage: { status: 'ready', message: '' } });

test('a type with several saved Profiles is one type row that drills into its configs', () => {
  const good = profile('工作', 'claude');
  const poor = profile('备用', 'claude', { authentication: 'api-key' });
  const entries = agentTypeEntries(overview([provider('claude', { label: 'Claude Code' })], [
    reading(good, 'available', null, 'ready'),
    reading(poor, 'unavailable', 'credential-unavailable', 'missing-reference'),
  ]));
  expect(entries).toHaveLength(1);
  const entry = entries[0]!;
  expect(entry.id).toBe(`provider:claude`);
  expect(entry.label).toBe('Claude Code');
  expect(entry.description).toBe('2 个配置 · 1 个可用');
  expect(entry.usable).toBe(false);
  expect(entry.profileId).toBeUndefined();
  expect(entry.children?.map(item => [item.id, item.profileId, item.label, item.usable])).toEqual([
    [`profile:${good.id}`, good.id, '工作', true],
    [`profile:${poor.id}`, poor.id, '备用', false],
  ]);
  expect(entry.children?.[1]?.description).toBe('凭据不可用');
});

test('a type with one saved Profile is the type row carrying that Profile status', () => {
  const one = profile('默认', 'codex');
  const entries = agentTypeEntries(overview([provider('codex')], [reading(one, 'available', null, 'not-required')]));
  expect(entries).toHaveLength(1);
  expect(entries[0]!.label).toBe('codex');
  expect(entries[0]!.description).toBe('无需认证 · 无需凭据');
  expect(entries[0]!.usable).toBe(true);
  expect(entries[0]!.profileId).toBe(one.id);
  expect(entries[0]!.children).toBeUndefined();
  expect(entries[0]!.signIn).toBeUndefined();
});

test('a provider hidden in Agent settings is omitted from the new session chooser', () => {
  const hidden = profile('隐藏配置', 'claude');
  const data = overview([provider('claude'), provider('codex')], [reading(hidden, 'available')]);
  expect(agentTypeEntries({ ...data, hiddenProviderIds: ['claude'] }).map(entry => entry.providerId)).toEqual(['codex']);
  expect(agentTypeEntries(data).map(entry => entry.providerId)).toEqual(['claude', 'codex']);
});

test('a type without a saved Profile keeps its own line', () => {
  const plain = agentTypeEntries(overview([provider('plain')], []));
  expect(plain[0]!.description).toBe('尚未保存配置；首次使用时自动创建');
  expect(plain[0]!.usable).toBe(true);
  const parameterised = agentTypeEntries(overview([provider('custom', { parameters: [{ name: 'command', label: '命令', type: 'string' }] })], []));
  expect(parameterised[0]!.description).toBe('需要先保存一个配置');
  expect(parameterised[0]!.usable).toBe(false);
});

test('a proxy Agent can follow its current connection without selecting an internal login', () => {
  const official = profile('default', 'claude', { authentication: 'host-login', origin: 'default' });
  const managed = profile('internal', 'claude', { authentication: 'api-key', origin: 'connection' });
  const savedDefault = profile('已编辑账号', 'claude', { authentication: 'host-login', origin: 'default', revision: 2 });
  const alternate = profile('官方凭据', 'claude', { authentication: 'api-key' });
  const [entry] = agentTypeEntries(overview([provider('claude', { authentication: ['host-login', 'api-key'] })], [
    reading(official, 'available'), reading(managed, 'available'), reading(savedDefault, 'available'), reading(alternate, 'available'),
  ]), true);
  expect(entry?.children?.map(item => [item.label, item.profileId])).toEqual([
    ['当前连接', undefined], ['已编辑账号', savedDefault.id], ['官方凭据', alternate.id],
  ]);
});

test('saving a CodeBuddy gateway still leaves the official account available', () => {
  const gateway = profile('团队网关', 'codebuddy', { authentication: 'api-key', parameters: { baseUrl: 'https://gateway.example' } });
  const [entry] = agentTypeEntries(overview([provider('codebuddy', {
    authentication: ['host-login', 'api-key'],
    defaultAuthentication: 'host-login',
    hostLogin: 'observed',
    parameters: [{ name: 'baseUrl', label: '网关地址', type: 'string', optional: true }],
  })], [reading(gateway, 'available')]));
  expect(entry?.children?.map(item => [item.label, item.profileId])).toEqual([
    ['官方账号', undefined], ['团队网关', gateway.id],
  ]);
});

// The Provider-level host-login observation the overview carries for types that auto-create
// their default Profile: each entry goes through the contract schema before the menu reads it.
const hostloginProvider = (hostLogin?: AgentsOverview['providers'][number]['hostLogin']): AgentsOverview['providers'] => [
  provider('session.hostlogin', { label: 'Host-login Agent', authentication: ['host-login'], defaultAuthentication: 'host-login', login: [{ authentication: 'host-login', command: ['controlled-hostlogin-agent', 'login'] }], ...(hostLogin !== undefined ? { hostLogin } : {}) }),
];

test('an unsigned type that auto-creates its Profile names the Provider login command while no login is observed', () => {
  const entries = agentTypeEntries(overviewSchema.parse(overview(hostloginProvider('absent'), [])));
  expect(entries[0]!.description).toBe('需要先登录 · 在服务器上运行：controlled-hostlogin-agent login');
  expect(entries[0]!.signIn).toBe('在服务器上运行：controlled-hostlogin-agent login');
  expect(entries[0]!.usable).toBe(false);
});

test('an observed Provider login keeps the auto-create line and the type row usable', () => {
  const entries = agentTypeEntries(overviewSchema.parse(overview(hostloginProvider('observed'), [])));
  expect(entries[0]!.description).toBe('尚未保存配置；首次使用时自动创建');
  expect(entries[0]!.signIn).toBeUndefined();
  expect(entries[0]!.usable).toBe(true);
});

test('an unknown or missing Provider login observation keeps the auto-create line', () => {
  const unknown = agentTypeEntries(overviewSchema.parse(overview(hostloginProvider('unknown'), [])));
  expect(unknown[0]!.description).toBe('尚未保存配置；首次使用时自动创建');
  expect(unknown[0]!.signIn).toBeUndefined();
  expect(unknown[0]!.usable).toBe(true);
  const missing = agentTypeEntries(overviewSchema.parse(overview(hostloginProvider(), [])));
  expect(missing[0]!.description).toBe('尚未保存配置；首次使用时自动创建');
  expect(missing[0]!.usable).toBe(true);
});

test('a parameterised type keeps asking for a saved Profile whatever the Provider login observation says', () => {
  const providers = hostloginProvider('absent').map(entry => ({ ...entry, parameters: [{ name: 'command', label: '命令', type: 'string' as const }] }));
  const entries = agentTypeEntries(overviewSchema.parse(overview(providers, [])));
  expect(entries[0]!.description).toBe('需要先保存一个配置');
  expect(entries[0]!.signIn).toBeUndefined();
  expect(entries[0]!.usable).toBe(false);
});

test('a native-oauth-only type without a saved Profile shows no sign-in command and keeps the auto-create line', () => {
  const oauthOnly = provider('oauth.only', {
    label: 'OAuth Agent',
    authentication: ['native-oauth'],
    defaultAuthentication: 'native-oauth',
    login: [{ authentication: 'native-oauth', command: ['env', 'OAUTH_HOME={stateDirectory}', 'oauth-agent', 'login'] }],
  });
  const entries = agentTypeEntries(overviewSchema.parse(overview([oauthOnly], [])));
  expect(entries[0]!.description).toBe('尚未保存配置；首次使用时自动创建');
  expect(entries[0]!.signIn).toBeUndefined();
  expect(entries[0]!.usable).toBe(true);
  // Even if a Provider-level hostLogin observation were present, a non-host-login default never emits a command without a Profile stateDirectory.
  const withHostLogin = agentTypeEntries(overviewSchema.parse(overview([{ ...oauthOnly, hostLogin: 'absent' }], [])));
  expect(withHostLogin[0]!.description).toBe('尚未保存配置；首次使用时自动创建');
  expect(withHostLogin[0]!.signIn).toBeUndefined();
  expect(withHostLogin[0]!.usable).toBe(true);
});

test('an unsigned host-login type without a host-login command entry falls back to the fixed ask and non-default types keep the auto-create line', () => {
  const withoutLogin = provider('session.hostlogin.bare', {
    label: 'Bare Host-login Agent',
    authentication: ['host-login'],
    defaultAuthentication: 'host-login',
    hostLogin: 'absent',
  });
  const entries = agentTypeEntries(overviewSchema.parse(overview([withoutLogin], [])));
  expect(entries[0]!.description).toBe('需要先登录 · 请先在服务器上完成 Bare Host-login Agent 登录');
  expect(entries[0]!.signIn).toBe('请先在服务器上完成 Bare Host-login Agent 登录');
  expect(entries[0]!.usable).toBe(false);
  // Login metadata that only declares native-oauth produces no host-login command either.
  const nativeLoginOnly = agentTypeEntries(overviewSchema.parse(overview([{
    ...withoutLogin,
    login: [{ authentication: 'native-oauth', command: ['env', 'HOME={stateDirectory}', 'bare-agent', 'login'] }],
  }], [])));
  expect(nativeLoginOnly[0]!.description).toBe('需要先登录 · 请先在服务器上完成 Bare Host-login Agent 登录');
  expect(nativeLoginOnly[0]!.signIn).toBe('请先在服务器上完成 Bare Host-login Agent 登录');
  expect(nativeLoginOnly[0]!.usable).toBe(false);
  // Without defaultAuthentication: 'host-login', no Provider-level sign-in prompt is shown.
  const nonDefault = agentTypeEntries(overviewSchema.parse(overview([provider('plain.nologin', { label: 'No Login Agent', authentication: ['host-login'], hostLogin: 'absent' })], [])));
  expect(nonDefault[0]!.description).toBe('尚未保存配置；首次使用时自动创建');
  expect(nonDefault[0]!.signIn).toBeUndefined();
  expect(nonDefault[0]!.usable).toBe(true);
});

test('only detected Agent types are shown, even if a missing type has a saved Profile', () => {
  const entries = agentTypeEntries(overview([
    provider('claude', { detection: missingAdapter() }),
    provider('gemini', { detection: missingAdapter(false) }),
    provider('codex', { detection: { status: 'unavailable', reason: 'provider-failed' } }),
    provider('codebuddy'),
  ], [reading(profile('默认', 'claude'), 'unavailable', 'adapter-missing')]));
  expect(entries.map(entry => entry.providerId)).toEqual(['codebuddy']);
});

test('an unsigned host-login Profile names the Provider login command on the type row', () => {
  const one = profile('本机', 'claude', { authentication: 'host-login' });
  const entries = agentTypeEntries(overview([provider('claude', { label: 'Claude Code', authentication: ['host-login'], login: [{ authentication: 'host-login', command: ['claude', 'auth', 'login'] }] })], [reading(one, 'unavailable', 'native-authentication-required', 'host-login-absent')]));
  expect(entries[0]!.usable).toBe(false);
  expect(entries[0]!.signIn).toBe('在服务器上运行：claude auth login');
  expect(entries[0]!.description).toBe('在服务器上运行：claude auth login');
});

test('an unsigned native-oauth Profile names the command with its own state directory', () => {
  const one = profile('隔离', 'codex', { authentication: 'native-oauth' });
  const entries = agentTypeEntries(overview([provider('codex', { label: 'Codex', authentication: ['native-oauth'], login: [{ authentication: 'native-oauth', command: ['env', 'CODEX_HOME={stateDirectory}', 'codex', 'login'] }] })], [reading(one, 'unavailable', 'native-authentication-required', 'native-directory-only')]));
  expect(entries[0]!.signIn).toBe(`在服务器上运行：env 'CODEX_HOME=${one.stateDirectory}' codex login`);
});

test('a drilled multi-Profile type carries each unsigned Profile sign-in on its own row', () => {
  const local = profile('本机', 'claude', { authentication: 'host-login' });
  const isolated = profile('隔离', 'claude', { authentication: 'native-oauth' });
  const entries = agentTypeEntries(overview([provider('claude', { authentication: ['host-login', 'native-oauth'], login: [{ authentication: 'host-login', command: ['claude', 'auth', 'login'] }, { authentication: 'native-oauth', command: ['env', 'CLAUDE_CONFIG_DIR={stateDirectory}', 'claude', 'auth', 'login'] }] })], [
    reading(local, 'unavailable', 'native-authentication-required', 'host-login-absent'),
    reading(isolated, 'unavailable', 'native-authentication-required', 'native-directory-only'),
  ]));
  expect(entries[0]!.children?.map(item => item.signIn)).toEqual([
    '在服务器上运行：claude auth login',
    `在服务器上运行：env 'CLAUDE_CONFIG_DIR=${isolated.stateDirectory}' claude auth login`,
  ]);
});

test('a Profile needing a sign-in the Provider does not name falls back to a fixed ask', () => {
  const one = profile('本机', 'gemini', { authentication: 'host-login' });
  const entries = agentTypeEntries(overview([provider('gemini', { label: 'Gemini CLI', authentication: ['host-login'] })], [reading(one, 'unavailable', 'native-authentication-required', 'host-login-absent')]));
  expect(entries[0]!.signIn).toBe('请先在服务器上完成 Gemini CLI 登录');
});

test('a signed-in or otherwise blocked Profile asks for no sign-in', () => {
  const ready = profile('就绪', 'claude');
  const blocked = profile('损坏', 'claude', { authentication: 'api-key' });
  const entries = agentTypeEntries(overview([provider('claude')], [
    reading(ready, 'available', null, 'ready'),
    reading(blocked, 'unavailable', 'credential-unavailable', 'missing-reference'),
  ]));
  expect(entries[0]!.children?.map(item => item.signIn)).toEqual([undefined, undefined]);
});

test('the chosen entry is the type row of the choice, stale Profiles included', () => {
  const one = profile('默认', 'claude');
  const other = profile('备用', 'codex');
  const entries = agentTypeEntries(overview(
    [provider('claude'), provider('codex'), provider('plain')],
    [reading(one, 'available'), reading(other, 'available')],
  ));
  const claude = entries.find(entry => entry.providerId === 'claude')!;
  expect(chosenEntry(entries, undefined)).toBeUndefined();
  expect(chosenEntry(entries, { providerId: 'claude' })).toBe(claude);
  expect(chosenEntry(entries, { providerId: 'claude', profileId: one.id })).toBe(claude);
  // A Profile the menu no longer lists falls back to the type's own row.
  expect(chosenEntry(entries, { providerId: 'claude', profileId: uuid(99) })).toBe(claude);
  expect(chosenEntry(entries, { providerId: 'missing' })).toBeUndefined();
});
