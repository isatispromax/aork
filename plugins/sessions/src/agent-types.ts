import { formatAgentLoginCommand, isAgentProxyProvider, sessionAgentProviders } from '@aork/contracts/agent';
import type { AgentProfile, AgentsOverview } from '@aork/contracts/agent';
import type { AgentChoice } from './first-send.js';

/** How an Agent type or one of its Profiles reads in a sentence. */
const detectionLabels: Record<string, string> = { 'binary-missing': '未检测到程序', 'adapter-missing': '适配器未安装', 'unsupported-version': '版本不满足要求', 'provider-failed': '检测失败' };
const reasonLabels: Record<string, string> = { 'provider-missing': '未注册', 'binary-missing': '未检测到程序', 'unsupported-version': '版本不满足要求', 'provider-failed': '检测失败', 'adapter-missing': '适配器未安装', 'credential-unavailable': '凭据不可用', 'state-directory-unavailable': '状态目录不可用', 'native-authentication-required': '需要先登录' };
const credentialLabels: Record<string, string> = { ready: '凭据可用', 'missing-key': '缺少主密钥', 'missing-reference': '凭据引用失效', unreadable: '凭据无法解密', 'not-required': '无需凭据', 'connection-managed': '使用连接凭据', 'native-directory-only': '未检测到隔离登录记录', 'native-login-metadata': '检测到隔离登录记录', 'native-login-unknown': '暂时无法确认隔离登录状态', 'host-login-observed': '检测到服务器登录记录', 'host-login-absent': '未检测到服务器登录记录', 'host-login-unknown': '暂时无法确认服务器账号登录状态' };
const authLabels: Record<string, string> = { none: '无需认证', 'api-key': 'API 凭据', 'native-oauth': '独立登录', 'host-login': '本机登录' };

export function providerStatus(provider: AgentsOverview['providers'][number]): string {
  if (provider.detection.status === 'available') return '已检测到';
  return detectionLabels[provider.detection.reason] ?? '不可用';
}

/** One saved Profile as a row under its type: the config's own name and whether it can run. */
export interface AgentProfileEntry { id: string; providerId: string; profileId?: string; label: string; description: string; usable: boolean; signIn?: string }
export interface AgentTypeEntry { id: string; providerId: string; label: string; description: string; usable: boolean; /** The one Profile a single-Profile type's row itself names. */ profileId?: string; signIn?: string; /** A type with several saved Profiles drills into these rows instead of choosing. */ children?: AgentProfileEntry[] }

/** The sign-in line an unauthenticated Profile shows; a login the Provider does not name falls back to a fixed ask. */
function signInHint(provider: AgentsOverview['providers'][number], profile: AgentProfile, availability: AgentsOverview['profiles'][number]['availability'], reason: AgentsOverview['profiles'][number]['reason']): string | undefined {
  if (availability !== 'unavailable' || reason !== 'native-authentication-required') return undefined;
  const command = formatAgentLoginCommand(provider.login, profile.authentication, profile.stateDirectory);
  return command ? `在服务器上运行：${command}` : `请先在服务器上完成 ${provider.label} 登录`;
}

function profileEntry(provider: AgentsOverview['providers'][number], reading: AgentsOverview['profiles'][number]): AgentProfileEntry {
  const { profile, availability, reason, credentialStatus } = reading;
  const signIn = signInHint(provider, profile, availability, reason);
  return {
    id: `profile:${profile.id}`, providerId: provider.id, profileId: profile.id, label: profile.name,
    description: signIn ?? (availability === 'available' ? `${authLabels[profile.authentication] ?? profile.authentication} · ${credentialLabels[credentialStatus] ?? '可用'}` : reasonLabels[reason ?? 'provider-failed'] ?? '不可用'),
    usable: availability === 'available',
    ...(signIn ? { signIn } : {}),
  };
}

export function isAutomaticProfile(profile: AgentProfile): boolean {
  return profile.origin === 'connection' || (profile.origin === 'default' && profile.revision === 1);
}

/** The chooser lists detected Agent types. A type with multiple Profiles opens its own list. */
export function agentTypeEntries(overview: AgentsOverview, followsProxyConnection = false): AgentTypeEntry[] {
  return sessionAgentProviders(overview).map(provider => {
    const managed = followsProxyConnection && isAgentProxyProvider(provider.id) && provider.authentication.includes('api-key');
    const profiles = overview.profiles.filter(({ profile }) => profile.providerId === provider.id
      && profile.origin !== 'connection' && (!managed || !isAutomaticProfile(profile)));
    const type = { id: `provider:${provider.id}`, providerId: provider.id, label: provider.label };
    const currentConnection: AgentProfileEntry = {
      id: `${type.id}:connection`, providerId: provider.id, label: '当前连接', description: '使用此工作区的 Agent 连接设置', usable: true,
    };
    if (managed && profiles.length === 0) return { ...type, description: currentConnection.description, usable: true };
    const requiresParameters = provider.parameters.some(field => !field.optional);
    // A type that takes parameters (a custom command) can have nothing created for it: it needs a saved Profile.
    if (!profiles.length) {
      if (requiresParameters) return { ...type, description: '需要先保存一个配置', usable: false };
      // A type that auto-creates its default Profile with the account's own login names the
      // sign-in command while the Provider-level observation reports no login yet.
      if (provider.defaultAuthentication === 'host-login' && provider.hostLogin === 'absent') {
        const command = formatAgentLoginCommand(provider.login, 'host-login');
        const signIn = command ? `在服务器上运行：${command}` : `请先在服务器上完成 ${provider.label} 登录`;
        return { ...type, description: `需要先登录 · ${signIn}`, usable: false, signIn };
      }
      return { ...type, description: '尚未保存配置；首次使用时自动创建', usable: true };
    }
    const children = profiles.map(reading => profileEntry(provider, reading));
    if (managed) children.unshift(currentConnection);
    if (provider.id === 'codebuddy' && !requiresParameters && provider.defaultAuthentication === 'host-login'
      && !profiles.some(({ profile }) => profile.authentication === 'host-login')) {
      const needsLogin = provider.hostLogin === 'absent';
      const command = needsLogin ? formatAgentLoginCommand(provider.login, 'host-login') : undefined;
      const signIn = needsLogin ? (command ? `请在执行主机上运行 ${command}` : '请先在 Agent 选项中登录官方账号') : undefined;
      children.unshift({
        id: `${type.id}:official`, providerId: provider.id, label: '官方账号', description: signIn ?? '使用执行主机上的账号',
        usable: !needsLogin, ...(signIn ? { signIn } : {}),
      });
    }
    if (children.length === 1) {
      const child = children[0]!;
      return { ...type, description: child.description, usable: child.usable, ...(child.profileId ? { profileId: child.profileId } : {}), ...(child.signIn ? { signIn: child.signIn } : {}) };
    }
    const usable = children.filter(item => item.usable).length;
    return { ...type, description: `${children.length} 个配置 · ${usable} 个可用`, usable: false, children };
  });
}
/** The type row a choice names; a Profile the menu no longer lists falls back to that row. */
export function chosenEntry(entries: AgentTypeEntry[] | undefined, choice: AgentChoice | undefined): AgentTypeEntry | undefined {
  if (!choice) return undefined;
  return entries?.find(entry => entry.providerId === choice.providerId);
}
