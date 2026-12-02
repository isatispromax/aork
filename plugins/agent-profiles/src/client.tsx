import { useEffect, useRef, useState } from 'react';
import type { ClientPluginContext, ViewProps } from '@aork/sdk/client';
import type { AgentProfile, AgentsOverview } from '@aork/contracts/agent';
import styles from './agents.module.css';
const reasons: Record<string, string> = { 'provider-missing': 'Agent 类型未注册', 'binary-missing': '未找到程序', 'unsupported-version': '版本不满足要求', 'provider-failed': '检测失败', 'adapter-missing': '适配器未安装', 'credential-unavailable': '凭据不可用', 'state-directory-unavailable': '状态目录不可用', 'native-authentication-required': '需要先登录', ready: '凭据可用', 'missing-key': '缺少独立主密钥', 'missing-reference': '凭据引用失效', unreadable: '凭据无法解密', 'not-required': '无需凭据', 'native-directory-only': '尚未在隔离目录登录', 'native-login-metadata': '已在隔离目录登录', 'host-login-observed': '服务器账号已登录', 'host-login-absent': '服务器账号未登录' };
const authLabels: Record<AgentProfile['authentication'], string> = { none: '无需认证', 'api-key': '手动 API 凭据', 'native-oauth': '独立登录（隔离目录）', 'host-login': '服务器账号的本机登录' };
/** The sign-in command a Provider names for one authentication method, with the Profile's own directory filled in. */
function loginCommand(provider: AgentsOverview['providers'][number], authentication: AgentProfile['authentication'], stateDirectory?: string): string | undefined {
  const command = provider.login?.find(entry => entry.authentication === authentication)?.command.join(' ');
  return command?.replaceAll('{stateDirectory}', stateDirectory ?? '');
}
function Agents({ runtime }: ViewProps) {
  const [overview, setOverview] = useState<AgentsOverview>(); const [error, setError] = useState(''); const [status, setStatus] = useState(''); const [busy, setBusy] = useState(false);
  const [providerId, setProviderId] = useState(''); const [name, setName] = useState(''); const [version, setVersion] = useState('*'); const [parameters, setParameters] = useState<Record<string, string>>({});
  const [authentication, setAuthentication] = useState<AgentProfile['authentication']>('none'); const [credentialRef, setCredentialRef] = useState(''); const [editing, setEditing] = useState<AgentProfile>();
  const [credentialLabel, setCredentialLabel] = useState(''); const [secret, setSecret] = useState('');
  const [installing, setInstalling] = useState<string>();
  const retries = useRef(new Map<string, { payload: string; id: string }>());
  async function install(provider: AgentsOverview['providers'][number]) {
    if (installing) return;
    setInstalling(provider.id); setError(''); setStatus('');
    try { await runtime.command('agents.installAdapter', { providerId: provider.id }, crypto.randomUUID(), { version: 1 }); setStatus(`${provider.label} 的适配器已安装`); await reload().catch(() => undefined); }
    catch (failure) { setError(failure instanceof Error ? failure.message : `${provider.label} 的适配器安装失败`); }
    finally { setInstalling(undefined); }
  }
  function commandId(operation: string, payload: unknown) { const serialized = JSON.stringify(payload); const previous = retries.current.get(operation); if (previous?.payload === serialized) return previous.id; const id = crypto.randomUUID(); retries.current.set(operation, { payload: serialized, id }); return id; }
  async function reload() { const value = await runtime.query<AgentsOverview>('agents.overview', { cache: 'reload' }); setOverview(value); setProviderId(current => current || value.providers[0]?.id || ''); return value; }
  useEffect(() => { let alive = true; void runtime.query<AgentsOverview>('agents.overview', { cache: 'reload' }).then(value => { if (alive) { setOverview(value); setProviderId(value.providers[0]?.id || ''); setAuthentication(value.providers[0]?.authentication[0] ?? 'none'); } }).catch(() => { if (alive) setError('Agent 设置读取失败，请重试。'); }); return () => { alive = false; }; }, [runtime]);
  const provider = overview?.providers.find(item => item.id === providerId);
  function changeProvider(id: string) {
    if (id === providerId) return;
    setProviderId(id);
    setCredentialLabel('');
    setSecret('');
  }
  function selectProvider(id: string) { const selected = overview?.providers.find(item => item.id === id); changeProvider(id); setParameters({}); setCredentialRef(''); setAuthentication(selected?.authentication[0] ?? 'none'); }
  function edit(profile: AgentProfile) { setEditing(profile); setName(profile.name); changeProvider(profile.providerId); setVersion(profile.versionRequirement); setParameters(Object.fromEntries(Object.entries(profile.parameters).map(([key, value]) => [key, String(value ?? '')]))); setAuthentication(profile.authentication); setCredentialRef(profile.credentialRef ?? ''); setError(''); setStatus(''); }
  function reset() { setEditing(undefined); setName(''); setVersion('*'); setParameters({}); setCredentialRef(''); setAuthentication(provider?.authentication[0] ?? 'none'); }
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
    <div className={styles.heading}><div><h2 id="agent-settings-title">Agent</h2><p>管理接入配置与服务器凭据引用</p></div><button type="button" disabled={busy} onClick={() => { setError(''); void reload().catch(() => setError('Agent 设置读取失败，请重试。')); }}>重新检测</button></div>
    {error && <p role="alert" className={styles.error}>{error}</p>}<p role="status" className={styles.status}>{status}</p>
    {!overview ? <p>{error ? '暂时无法读取 Agent 设置。' : '正在读取 Agent 设置…'}</p> : <>
      <div className={styles.providers} aria-label="Agent 类型">{overview.providers.length ? overview.providers.map(item => <div className={styles.row} key={item.id} data-provider={item.id}>
        <div><strong>{item.label}</strong><small>{item.id} · 定义 {item.version}</small>{item.description && <small>{item.description}</small>}{item.install?.kind === 'command' && <small>程序：<code>{item.install.command}</code></small>}{item.install?.kind === 'npm' && <small>适配器：<code>{item.install.package}@{item.install.version}</code></small>}</div>
        <span data-detection={item.detection.status}>{item.detection.status === 'available' ? `可用 · ${item.detection.version}` : reasons[item.detection.reason]}</span>
        {item.detection.status === 'unavailable' && item.detection.installable && <button type="button" disabled={Boolean(installing)} onClick={() => void install(item)}>{installing === item.id ? '正在安装…' : '安装适配器'}</button>}
        {item.login?.filter(entry => entry.authentication === 'host-login').map(entry => <small key={entry.authentication} className={styles.loginHint}>登录命令：<code>{entry.command.join(' ')}</code></small>)}
      </div>) : <p>当前没有可用的 Agent 类型。可以在「插件管理」启用 providers-acp，再回到这里创建配置。</p>}</div>
      <div className={styles.storage}><strong>凭据保护</strong><p>{overview.credentialStorage.status === 'ready' ? '手动 API 凭据加密存储；已有秘密不会回传浏览器。状态仅表示本地可解密，尚未验证远端 API 认证。' : '手动 API 凭据缺少独立主密钥，请在服务器配置后重启。'}</p><p>原生 OAuth 状态仅保存在受限目录，尚需对应 Provider 完成认证。</p></div>
      {overview.profiles.length > 0 && <div className={styles.saved} aria-label="已保存 Agent Profile">{overview.profiles.map(({ profile, availability, reason, credentialStatus }) => {
        const provider = overview.providers.find(item => item.id === profile.providerId);
        // The sign-in a missing login needs, named with this Profile's own directory.
        const signIn = availability === 'unavailable' && reason === 'native-authentication-required' ? loginCommand(provider!, profile.authentication, profile.stateDirectory) : undefined;
        return <div className={styles.row} key={profile.id} data-profile={profile.id}>
          <div><strong>{profile.name}</strong>{profile.origin === 'default' && <small>按类型自动创建的默认配置</small>}<small>{profile.providerId} · {profile.versionRequirement} · 修订 {profile.revision}</small><small>{availability === 'available' ? '配置检查通过' : reasons[reason ?? 'provider-failed']} · {reasons[credentialStatus]}</small>{signIn && <small>在服务器上运行：<code>{signIn}</code></small>}</div>
          <button type="button" disabled={busy} onClick={() => edit(profile)} aria-label={`编辑 ${profile.name}`}>编辑</button>
        </div>; })}</div>}
      <form className={styles.form} onSubmit={event => { event.preventDefault(); void saveProfile(); }}>
        <h3>{editing ? '编辑 Agent Profile' : '新建 Agent Profile'}</h3>
        <label>Provider<select aria-label="Agent Provider" value={providerId} required disabled={busy || !overview.providers.length} onChange={event => selectProvider(event.target.value)}>{!overview.providers.length && <option value="">无可用 Provider</option>}{overview.providers.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
        <div className={styles.columns}><label>配置名称<input value={name} disabled={busy} required maxLength={120} onChange={event => setName(event.target.value)} /></label><label>版本要求<input value={version} disabled={busy} required maxLength={100} onChange={event => setVersion(event.target.value)} placeholder="例如 ^1.0.0" /></label></div>
        {provider?.parameters.map(field => <label key={field.name}>{field.label}<input value={parameters[field.name] ?? ''} disabled={busy} maxLength={2000} onChange={event => setParameters(current => ({ ...current, [field.name]: event.target.value }))} /></label>)}
        <label>认证方式<select value={authentication} disabled={busy} onChange={event => { setAuthentication(event.target.value as AgentProfile['authentication']); setCredentialRef(''); }}>{provider?.authentication.map(method => <option value={method} key={method}>{authLabels[method]}</option>)}</select></label>
        {authentication === 'api-key' && <label>凭据引用<select value={credentialRef} disabled={busy} required onChange={event => setCredentialRef(event.target.value)}><option value="">选择服务器凭据</option>{overview.credentials.filter(item => item.providerId === providerId).map(item => <option value={item.id} key={item.id}>{item.label}</option>)}</select></label>}
        <div className={styles.actions}><button type="submit" disabled={busy || !provider}>{editing ? '更新 Agent Profile' : '保存 Agent Profile'}</button>{editing && <button type="button" disabled={busy} onClick={reset}>取消编辑</button>}</div>
      </form>
      {provider?.authentication.includes('api-key') && <form className={styles.form} onSubmit={event => { event.preventDefault(); void saveCredential(); }}>
        <h3>新增服务器凭据</h3><p>为 {provider.label} 保存新 API 凭据。</p>
        <label>凭据名称<input value={credentialLabel} disabled={busy} required maxLength={120} onChange={event => setCredentialLabel(event.target.value)} /></label>
        <label>新 API 凭据<input type="password" autoComplete="new-password" value={secret} disabled={busy} required maxLength={16000} onChange={event => setSecret(event.target.value)} /></label>
        <button type="submit" disabled={busy || overview.credentialStorage.status !== 'ready'}>保存新凭据</button>
      </form>}
      {overview.credentials.length > 0 && <ul className={styles.credentials} aria-label="服务器凭据">{overview.credentials.map(item => <li key={item.id}><span>{item.label}</span><small>{reasons[item.status]} · {item.providerId}</small></li>)}</ul>}
    </>}
  </section>;
}
export function activate(context: ClientPluginContext) { context.registerExtension('agents', Agents); }
