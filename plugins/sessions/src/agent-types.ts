import { overviewSchema } from '@aork/contracts/agent';
import type { AgentProfile, AgentsOverview } from '@aork/contracts/agent';
import type { UiRuntime } from '@aork/sdk/client';
import type { AgentChoice } from './first-send.js';

/** How an Agent type or one of its Profiles reads in a sentence. */
const detectionLabels: Record<string, string> = { 'binary-missing': '未检测到程序', 'adapter-missing': '适配器未安装', 'unsupported-version': '版本不满足要求', 'provider-failed': '检测失败' };
const reasonLabels: Record<string, string> = { 'provider-missing': '未注册', 'binary-missing': '未检测到程序', 'unsupported-version': '版本不满足要求', 'provider-failed': '检测失败', 'adapter-missing': '适配器未安装', 'credential-unavailable': '凭据不可用', 'state-directory-unavailable': '状态目录不可用', 'native-authentication-required': '需要先登录' };
const credentialLabels: Record<string, string> = { ready: '凭据可用', 'missing-key': '缺少主密钥', 'missing-reference': '凭据引用失效', unreadable: '凭据无法解密', 'not-required': '无需凭据', 'native-directory-only': '尚未登录', 'native-login-metadata': '已登录', 'host-login-observed': '服务器账号已登录', 'host-login-absent': '服务器账号未登录' };
const authLabels: Record<string, string> = { none: '无需认证', 'api-key': 'API 凭据', 'native-oauth': '独立登录', 'host-login': '本机登录' };

export function providerStatus(provider: AgentsOverview['providers'][number]): string {
  if (provider.detection.status === 'available') return '已检测到';
  return detectionLabels[provider.detection.reason] ?? '不可用';
}

/** One saved Profile as a row under its type: the config's own name and whether it can run. */
export interface AgentProfileEntry { id: string; providerId: string; profileId: string; label: string; description: string; usable: boolean; signIn?: string }
export interface AgentTypeEntry { id: string; providerId: string; label: string; description: string; usable: boolean; installable: boolean; /** The one Profile a single-Profile type's row itself names. */ profileId?: string; signIn?: string; /** A type with several saved Profiles drills into these rows instead of choosing. */ children?: AgentProfileEntry[] }

/** The sign-in command a Provider names for one authentication method, with the Profile's own directory filled in. */
function signInCommand(provider: AgentsOverview['providers'][number], authentication: AgentProfile['authentication'], stateDirectory?: string): string | undefined {
  const command = provider.login?.find(entry => entry.authentication === authentication)?.command.join(' ');
  return command?.replaceAll('{stateDirectory}', stateDirectory ?? '');
}
/** The sign-in line an unauthenticated Profile shows; a login the Provider does not name falls back to a fixed ask. */
function signInHint(provider: AgentsOverview['providers'][number], profile: AgentProfile, availability: AgentsOverview['profiles'][number]['availability'], reason: AgentsOverview['profiles'][number]['reason']): string | undefined {
  if (availability !== 'unavailable' || reason !== 'native-authentication-required') return undefined;
  const command = signInCommand(provider, profile.authentication, profile.stateDirectory);
  return command ? `在服务器上运行：${command}` : `请先在服务器上完成 ${provider.label} 登录`;
}

function profileEntry(provider: AgentsOverview['providers'][number], reading: AgentsOverview['profiles'][number]): AgentProfileEntry {
  const { profile, availability, reason, credentialStatus } = reading;
  const signIn = signInHint(provider, profile, availability, reason);
  return {
    id: `profile:${profile.id}`, providerId: provider.id, profileId: profile.id, label: profile.name,
    description: signIn ?? (availability === 'available' ? `${authLabels[profile.authentication] ?? profile.authentication} · ${credentialLabels[credentialStatus] ?? '可用'}` : reasonLabels[reason ?? 'provider-failed'] ?? '不可用'),
    usable: availability === 'available' && provider.detection.status === 'available',
    ...(signIn ? { signIn } : {}),
  };
}

/** The rows of the Agent type menu: one row per type, named by the type; a type with one saved
 * Profile is that Profile (its line is the status), and a type with several drills into its
 * configs. A type whose adapter is missing installs it from its own row. */
export function agentTypeEntries(overview: AgentsOverview | undefined): AgentTypeEntry[] {
  if (!overview) return [];
  return overview.providers.map(provider => {
    const profiles = overview.profiles.filter(item => item.profile.providerId === provider.id);
    const installable = provider.detection.status === 'unavailable' && provider.detection.reason === 'adapter-missing' && provider.detection.installable === true;
    // A type that takes parameters (a custom command) can have nothing created for it: it needs a saved Profile.
    if (!profiles.length) {
      if (provider.detection.status !== 'available') return { id: `provider:${provider.id}`, providerId: provider.id, label: provider.label, description: providerStatus(provider), usable: false, installable };
      if (provider.parameters.length) return { id: `provider:${provider.id}`, providerId: provider.id, label: provider.label, description: '需要先保存一个配置', usable: false, installable };
      // A type that auto-creates its default Profile with the account's own login names the
      // sign-in command while the Provider-level observation reports no login yet.
      if (provider.defaultAuthentication === 'host-login' && provider.hostLogin === 'absent') {
        const command = signInCommand(provider, 'host-login');
        const signIn = command ? `在服务器上运行：${command}` : `请先在服务器上完成 ${provider.label} 登录`;
        return { id: `provider:${provider.id}`, providerId: provider.id, label: provider.label, description: `需要先登录 · ${signIn}`, usable: false, installable, signIn };
      }
      return { id: `provider:${provider.id}`, providerId: provider.id, label: provider.label, description: '尚未保存配置；首次使用时自动创建', usable: true, installable };
    }
    const children = profiles.map(reading => profileEntry(provider, reading));
    if (children.length === 1) { const child = children[0]!; return { id: `provider:${provider.id}`, providerId: provider.id, label: provider.label, description: child.description, usable: child.usable, installable, profileId: child.profileId, ...(child.signIn ? { signIn: child.signIn } : {}) }; }
    const usable = children.filter(item => item.usable).length;
    return { id: `provider:${provider.id}`, providerId: provider.id, label: provider.label, description: `${children.length} 个配置 · ${usable} 个可用`, usable: false, installable, children };
  });
}
/** The type row a choice names; a Profile the menu no longer lists falls back to that row. */
export function chosenEntry(entries: AgentTypeEntry[], choice: AgentChoice | undefined): AgentTypeEntry | undefined {
  if (!choice) return undefined;
  return entries.find(entry => entry.providerId === choice.providerId);
}

export async function installAdapter(runtime: UiRuntime, providerId: string): Promise<AgentsOverview | undefined> {
  await runtime.command('agents.installAdapter', { providerId }, crypto.randomUUID(), { version: 1 });
  // The polled overview catches up within one interval; this read shows the result at once.
  return await runtime.query('agents.overview', { cache: 'reload' }).then(value => overviewSchema.parse(value)).catch(() => undefined);
}
