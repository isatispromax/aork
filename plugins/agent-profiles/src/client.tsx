import { useEffect, useRef, useState } from 'react';
import { AGENT_SETTINGS_SECTIONS } from '@aork/sdk/client';
import type { ClientPluginContext, ViewProps } from '@aork/sdk/client';
import { formatAgentLoginCommand } from '@aork/contracts/agent';
import type { AgentProfile, AgentsOverview } from '@aork/contracts/agent';
import styles from './agents.module.css';
const reasons: Record<string, string> = { 'provider-missing': 'Agent 类型未注册', 'binary-missing': '未找到程序', 'unsupported-version': '版本不满足要求', 'provider-failed': '检测失败', 'adapter-missing': '适配器未安装', 'credential-unavailable': '凭据不可用', 'state-directory-unavailable': '状态目录不可用', 'native-authentication-required': '需要先登录', ready: '凭据可用', 'missing-key': '缺少独立主密钥', 'missing-reference': '凭据引用失效', unreadable: '凭据无法解密', 'not-required': '无需凭据', 'native-directory-only': '尚未在隔离目录登录', 'native-login-metadata': '已在隔离目录登录', 'host-login-observed': '服务器账号已登录', 'host-login-absent': '服务器账号未登录' };
const authLabels: Record<AgentProfile['authentication'], string> = { none: '无需认证', 'api-key': '手动 API 凭据', 'native-oauth': '独立登录（隔离目录）', 'host-login': '服务器账号的本机登录' };
const APPS_SECTION = 'agent-applications:applications';
const CONNECTION_SECTION = 'agent-proxy:agent-proxy';
const PROFILES_SECTION = 'agent-profiles:profiles';

function AgentSettings({ runtime, context }: ViewProps) {
  const sections = runtime.listExtensions(AGENT_SETTINGS_SECTIONS);
  const hasApps = sections.some(section => section.id === APPS_SECTION);
  const [showApps, setShowApps] = useState(context === APPS_SECTION);
  const connection = sections.find(section => section.id === CONNECTION_SECTION);
  if (connection) return runtime.renderExtension(AGENT_SETTINGS_SECTIONS, connection.id, context);

  const onAppsPage = hasApps && showApps;
  return <>
    {hasApps && <nav className={styles.nav} aria-label="Agent 设置">
      <button type="button" aria-current={onAppsPage ? 'page' : undefined} onClick={() => setShowApps(true)}>应用</button>
      <button type="button" aria-current={onAppsPage ? undefined : 'page'} onClick={() => setShowApps(false)}>运行配置</button>
    </nav>}
    {onAppsPage
      ? runtime.renderExtension(AGENT_SETTINGS_SECTIONS, APPS_SECTION)
      : runtime.renderExtension(AGENT_SETTINGS_SECTIONS, PROFILES_SECTION, hasApps ? { openApplications: () => setShowApps(true) } : undefined)}
  </>;
}

interface ProfilePageContext {
  providerId?: string;
  overviewState?: {
    value: AgentsOverview | undefined;
    error: string;
    reload(): Promise<AgentsOverview>;
  };
  openApplications?(): void;
  supportsConnection?(providerId: string): boolean;
  openConnection?(providerId: string): void;
}

function AgentProfiles({ runtime, context }: ViewProps) {
  const { providerId: initialProviderId, overviewState, openApplications, supportsConnection, openConnection } = (context ?? {}) as ProfilePageContext;
  const [localOverview, setLocalOverview] = useState<AgentsOverview>(); const [error, setError] = useState(''); const [status, setStatus] = useState(''); const [busy, setBusy] = useState(false);
  const [providerId, setProviderId] = useState(''); const [name, setName] = useState(''); const [version, setVersion] = useState('*'); const [parameters, setParameters] = useState<Record<string, string>>({});
  const [authentication, setAuthentication] = useState<AgentProfile['authentication']>('none'); const [credentialRef, setCredentialRef] = useState(''); const [editing, setEditing] = useState<AgentProfile>();
  const [credentialLabel, setCredentialLabel] = useState(''); const [secret, setSecret] = useState('');
  const retries = useRef(new Map<string, { payload: string; id: string }>());
  function commandId(operation: string, payload: unknown) { const serialized = JSON.stringify(payload); const previous = retries.current.get(operation); if (previous?.payload === serialized) return previous.id; const id = crypto.randomUUID(); retries.current.set(operation, { payload: serialized, id }); return id; }
  async function reload() {
    if (overviewState) return overviewState.reload();
    const value = await runtime.query<AgentsOverview>('agents.overview', { cache: 'reload' });
    setLocalOverview(value);
    return value;
  }
  const sharesOverview = overviewState !== undefined;
  useEffect(() => {
    if (sharesOverview) return;
    let alive = true;
    void runtime.query<AgentsOverview>('agents.overview', { cache: 'reload' }).then(value => {
      if (alive) setLocalOverview(value);
    }).catch(() => { if (alive) setError('Agent 设置读取失败，请重试。'); });
    return () => { alive = false; };
  }, [runtime, sharesOverview]);
  const overview = overviewState?.value ?? localOverview;
  useEffect(() => {
    if (!overview || providerId) return;
    const selected = overview.providers.find(item => item.id === initialProviderId)
      ?? overview.providers.find(item => item.id !== 'custom' && item.detection.status === 'available')
      ?? overview.providers[0];
    if (!selected) return;
    setProviderId(selected.id);
    setAuthentication(selected.defaultAuthentication ?? selected.authentication[0] ?? 'none');
  }, [overview, initialProviderId, providerId]);
  const provider = overview?.providers.find(item => item.id === providerId);
  const defaultAuthentication = provider?.defaultAuthentication ?? provider?.authentication[0] ?? 'none';
  const hasDraft = Boolean(editing || name || version !== '*' || Object.values(parameters).some(Boolean) || authentication !== defaultAuthentication || credentialRef || credentialLabel || secret);
  const shownProfiles = (overview?.profiles ?? []).filter(({ profile }) => initialProviderId === undefined || profile.providerId === providerId);
  const shownCredentials = (overview?.credentials ?? []).filter(credential => initialProviderId === undefined || credential.providerId === providerId);
  const visibleError = error || (!overview ? overviewState?.error ?? '' : '');
  const connectionAvailable = supportsConnection?.(providerId) === true;
  const hostLoginCommand = provider?.hostLogin === 'absent' ? formatAgentLoginCommand(provider.login, 'host-login') : undefined;
  function changeProvider(id: string) {
    if (id === providerId) return;
    setProviderId(id);
    setCredentialLabel('');
    setSecret('');
  }
  function selectProvider(id: string) { const selected = overview?.providers.find(item => item.id === id); changeProvider(id); setParameters({}); setCredentialRef(''); setAuthentication(selected?.defaultAuthentication ?? selected?.authentication[0] ?? 'none'); }
  function edit(profile: AgentProfile) { setEditing(profile); setName(profile.name); changeProvider(profile.providerId); setVersion(profile.versionRequirement); setParameters(Object.fromEntries(Object.entries(profile.parameters).map(([key, value]) => [key, String(value ?? '')]))); setAuthentication(profile.authentication); setCredentialRef(profile.credentialRef ?? ''); setError(''); setStatus(''); }
  function reset() { setEditing(undefined); setName(''); setVersion('*'); setParameters({}); setCredentialRef(''); setAuthentication(provider?.defaultAuthentication ?? provider?.authentication[0] ?? 'none'); }
  async function refreshAfterSave() {
    await reload().catch(() => setError('暂时无法刷新已保存的 Agent 设置，请点击「重新检测」。'));
  }
  async function saveProfile() {
    if (busy || !provider) return;
    const payload = { name, providerId, versionRequirement: version, parameters, authentication, credentialRef: authentication === 'api-key' ? credentialRef || null : null, ...(editing ? { id: editing.id, expectedRevision: editing.revision } : {}) };
    const operation = editing ? 'agents.editProfile' : 'agents.createProfile'; setBusy(true); setError(''); setStatus('');
    try { await runtime.command(operation, payload, commandId(operation, payload)); retries.current.delete(operation); reset(); setStatus('Agent Profile 已保存'); await refreshAfterSave(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Agent Profile 保存失败'); } finally { setBusy(false); }
  }
  async function saveCredential() {
    if (busy || !provider?.authentication.includes('api-key') || overview?.credentialStorage.status !== 'ready') return;
    const payload = { providerId, label: credentialLabel, secret }; setBusy(true); setError(''); setStatus('');
    try { await runtime.command('agents.storeCredential', payload, commandId('agents.storeCredential', payload)); retries.current.delete('agents.storeCredential'); setSecret(''); setCredentialLabel(''); setStatus('凭据已保存'); await refreshAfterSave(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '凭据保存失败'); } finally { setBusy(false); }
  }
  return <section className={styles.settings} aria-labelledby="agent-settings-title">
    <div className={styles.heading}><h2 id="agent-settings-title">运行配置</h2><button type="button" disabled={busy} onClick={() => { setError(''); void reload().catch(() => setError('Agent 设置读取失败，请重试。')); }}>重新检测</button></div>
    {visibleError && <p role="alert" className={styles.error}>{visibleError}</p>}<p role="status" className={styles.status}>{status}</p>
    {!overview ? <p>{visibleError ? '暂时无法读取 Agent 设置。' : '正在读取 Agent 设置…'}</p> : <>
      {!overview.providers.length && <p>当前没有可用的 Agent 类型。可以在「插件管理」启用 providers-acp，再回到这里创建配置。</p>}
      <div className={styles.storage}><strong>凭据保护</strong><p>{overview.credentialStorage.status === 'ready' ? '手动 API 凭据加密存储；已有秘密不会回传浏览器。状态仅表示本地可解密，尚未验证远端 API 认证。' : '手动 API 凭据缺少独立主密钥，请在服务器配置后重启。'}</p><p>原生 OAuth 状态仅保存在受限目录，尚需对应 Provider 完成认证。</p></div>
      {shownProfiles.length > 0 && <div className={styles.saved} aria-label="已保存 Agent Profile">{shownProfiles.map(({ profile, availability, reason, credentialStatus }) => {
        const provider = overview.providers.find(item => item.id === profile.providerId);
        // The sign-in a missing login needs, named with this Profile's own directory.
        const signIn = provider && availability === 'unavailable' && reason === 'native-authentication-required' ? formatAgentLoginCommand(provider.login, profile.authentication, profile.stateDirectory) : undefined;
        return <div className={styles.row} key={profile.id} data-profile={profile.id}>
          <div><strong>{profile.name}</strong>{profile.origin === 'default' && <small>按类型自动创建的默认配置</small>}<small>{provider?.label ?? profile.providerId} · {authLabels[profile.authentication]} · {profile.versionRequirement}</small><small>{availability === 'available' ? '配置检查通过' : reasons[reason ?? 'provider-failed']} · {reasons[credentialStatus]}</small>{signIn && <small>在服务器上运行：<code>{signIn}</code></small>}</div>
          <button type="button" disabled={busy} onClick={() => edit(profile)} aria-label={`编辑 ${profile.name}`}>编辑</button>
        </div>; })}</div>}
      <form className={styles.form} onSubmit={event => { event.preventDefault(); void saveProfile(); }}>
        <h3>{editing ? '编辑 Agent Profile' : '新建 Agent Profile'}</h3>
        <label>Agent 类型<select aria-label="Agent Provider" value={providerId} required disabled={busy || !overview.providers.length} onChange={event => selectProvider(event.target.value)}>{!overview.providers.length && <option value="">无可用 Agent</option>}{overview.providers.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
        {provider?.detection.status === 'unavailable' && <div className={styles.contextRow}>
          <p>{reasons[provider.detection.reason]}</p>
          {openApplications && <button type="button" disabled={busy || hasDraft} onClick={openApplications}>打开应用管理</button>}
        </div>}
        <div className={styles.columns}><label>配置名称<input value={name} disabled={busy} required maxLength={120} onChange={event => setName(event.target.value)} /></label><label>版本要求<input value={version} disabled={busy} required maxLength={100} onChange={event => setVersion(event.target.value)} placeholder="例如 ^1.0.0" /></label></div>
        {provider?.parameters.map(field => <label key={field.name}>{field.label}<input value={parameters[field.name] ?? ''} disabled={busy} maxLength={2000} onChange={event => setParameters(current => ({ ...current, [field.name]: event.target.value }))} /></label>)}
        <label>认证方式<select value={authentication} disabled={busy} onChange={event => { setAuthentication(event.target.value as AgentProfile['authentication']); setCredentialRef(''); }}>{provider?.authentication.map(method => <option value={method} key={method}>{authLabels[method]}</option>)}</select></label>
        {hostLoginCommand && authentication === 'host-login' && <p>在服务器上运行：<code>{hostLoginCommand}</code></p>}
        {authentication === 'api-key' && <label>凭据引用<select value={credentialRef} disabled={busy} required onChange={event => setCredentialRef(event.target.value)}><option value="">选择已有服务器凭据</option>{overview.credentials.filter(item => item.providerId === providerId).map(item => <option value={item.id} key={item.id}>{item.label}</option>)}</select></label>}
        {connectionAvailable && <div className={styles.contextRow}>
          <p>{authentication === 'api-key'
            ? '此凭据用于默认连接和启动校验。配置供应商后，请求优先采用工作区连接，再采用该 Agent 的全局连接。'
            : '此配置按选定的认证方式启动。供应商和本地路由仅应用于手动 API 凭据配置。'}</p>
          {openConnection && <button type="button" disabled={busy || hasDraft} onClick={() => openConnection(providerId)}>查看连接设置</button>}
        </div>}
        {hasDraft && (connectionAvailable || openApplications && provider?.detection.status === 'unavailable') && <p>保存或结束当前编辑后，可从这里切换设置页。</p>}
        <div className={styles.actions}><button type="submit" disabled={busy || !provider}>{editing ? '更新 Agent Profile' : '保存 Agent Profile'}</button>{editing && <button type="button" disabled={busy} onClick={reset}>取消编辑</button>}</div>
      </form>
      {provider?.authentication.includes('api-key') && <form className={styles.form} onSubmit={event => { event.preventDefault(); void saveCredential(); }}>
        <h3>新增服务器凭据</h3><p>为 {provider.label} 保存新 API 凭据。</p>
        <label>凭据名称<input value={credentialLabel} disabled={busy} required maxLength={120} onChange={event => setCredentialLabel(event.target.value)} /></label>
        <label>新 API 凭据<input type="password" autoComplete="new-password" value={secret} disabled={busy} required maxLength={16000} onChange={event => setSecret(event.target.value)} /></label>
        <button type="submit" disabled={busy || overview.credentialStorage.status !== 'ready'}>保存新凭据</button>
      </form>}
      {shownCredentials.length > 0 && <ul className={styles.credentials} aria-label="服务器凭据">{shownCredentials.map(item => <li key={item.id}><span>{item.label}</span><small>{reasons[item.status]} · {item.providerId}</small></li>)}</ul>}
    </>}
  </section>;
}
export function activate(context: ClientPluginContext) {
  context.registerExtension('agents', AgentSettings);
  context.registerExtension('profiles', AgentProfiles);
}
