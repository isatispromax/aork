import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ClientPluginContext, ViewProps } from '@aork/sdk/client';
import { CC_SWITCH_TOOL_IDS, agentSelectionOptionsSchema, ccSwitchAgentId, formatAgentLoginCommand, isCodeBuddyProvider, overviewSchema, sessionAgentProviders } from '@aork/contracts/agent';
import type { AgentProfile, AgentsOverview, AuthenticationMethod } from '@aork/contracts/agent';
import { withWorkbenchSelection } from '@aork/contracts/workspace';
import { AgentLoginAction } from './login-action.js';
import styles from './agents.module.css';

const reasons: Record<string, string> = {
  'provider-missing': 'Agent 类型未注册', 'binary-missing': '未找到程序', 'unsupported-version': '版本不满足要求',
  'provider-failed': '检测失败', 'adapter-missing': '适配器未安装', 'credential-unavailable': '凭据不可用',
  'state-directory-unavailable': '状态目录不可用', 'native-authentication-required': '需要先登录', ready: '凭据可用',
  'missing-key': '缺少独立主密钥', 'missing-reference': '凭据引用失效', unreadable: '凭据无法解密',
  'connection-managed': '使用连接凭据',
  'not-required': '凭据由 Agent 管理', 'native-directory-only': '未检测到隔离登录记录',
  'native-login-metadata': '检测到隔离登录记录', 'native-login-unknown': '暂时无法确认隔离登录状态',
  'host-login-observed': '检测到服务器登录记录', 'host-login-absent': '未检测到服务器登录记录',
  'host-login-unknown': '暂时无法确认服务器登录状态',
};
const authLabels: Record<AuthenticationMethod, string> = {
  none: 'Agent 自行处理', 'api-key': 'API Key', 'native-oauth': '隔离目录登录', 'host-login': '服务器账号登录',
};
const officialStatusLabels = { observed: '已登录', absent: '未登录', unknown: '无法确认登录状态' };
const CC_SWITCH_SECTION = 'cc-switch:cc-switch';
const CC_SWITCH_PROVIDER_PREFIX = 'cc-switch.';
const CC_SWITCH_AGENTS = new Set<string>(CC_SWITCH_TOOL_IDS.map(ccSwitchAgentId));

type AgentReading = { value: AgentsOverview | undefined; error: string };
type ProviderReading = AgentsOverview['providers'][number];

function AgentOptionsSettings({ runtime }: ViewProps) {
  const [overview, setOverview] = useState<AgentReading>({ value: undefined, error: '' });
  const [selectedProviderId, selectProvider] = useState('');
  const [optionError, setOptionError] = useState('');
  const [savingOption, setSavingOption] = useState<string>();
  const optionActionToFocus = useRef<string>(undefined);
  const optionsHeading = useRef<HTMLHeadingElement>(null);
  const detailsHeading = useRef<HTMLHeadingElement>(null);
  const detailsOpener = useRef<HTMLButtonElement>(null);
  const groupHeadingId = useId();
  const detailsId = useId();

  useLayoutEffect(() => {
    if (savingOption || !optionActionToFocus.current) return;
    const target = document.getElementById(optionActionToFocus.current);
    optionActionToFocus.current = undefined;
    (target ?? optionsHeading.current)?.focus();
  }, [savingOption]);

  const reload = useCallback(async () => {
    const value = overviewSchema.parse(await runtime.query('agents.overview', { cache: 'reload' }));
    setOverview({ value, error: '' });
    return value;
  }, [runtime]);

  useEffect(() => {
    const stop = runtime.subscribe<unknown>('agents.overview', {
      next: raw => setOverview({ value: overviewSchema.parse(raw), error: '' }),
      error: () => setOverview(previous => ({ ...previous, error: 'Agent 状态读取失败。' })),
    }, { intervalMs: 5000 });
    return () => { void stop(); };
  }, [runtime]);

  const providers = overview.value?.providers ?? [];
  const added = overview.value ? sessionAgentProviders(overview.value) : [];
  const addedProviderIds = new Set(added.map(provider => provider.id));
  const available = providers.filter(provider => provider.detection.status === 'available');
  const unavailable = providers.filter(provider => provider.detection.status === 'unavailable');
  const selected = providers.find(provider => provider.id === selectedProviderId);
  const hasCcSwitch = runtime.listExtensions('aork.settings.sections@1').some(extension => extension.id === CC_SWITCH_SECTION);
  const ccSwitchHref = hasCcSwitch
    ? `#${withWorkbenchSelection(location.hash, { settings: CC_SWITCH_SECTION })}` : undefined;
  const canManageInCcSwitch = selected && ccSwitchHref
    && (selected.id.startsWith(CC_SWITCH_PROVIDER_PREFIX) || CC_SWITCH_AGENTS.has(selected.id));
  const sources = [
    { id: 'system', title: '系统 Agent', providers: available.filter(provider => !provider.id.startsWith(CC_SWITCH_PROVIDER_PREFIX)) },
    { id: 'cc-switch', title: 'CC Switch', providers: available.filter(provider => provider.id.startsWith(CC_SWITCH_PROVIDER_PREFIX)) },
  ];

  function headingIcon(id: string) {
    const icon = runtime.renderIcon?.(id);
    return icon && <span className={styles.headingIcon} aria-hidden="true">{icon}</span>;
  }

  function optionActionId(providerId: string, list: 'available' | 'selected') {
    return `${groupHeadingId}-${list}-action-${providerId}`;
  }

  async function setVisible(providerId: string, visible: boolean, action: HTMLButtonElement) {
    if (savingOption) return;
    setSavingOption(providerId);
    setOptionError('');
    try {
      const saved = agentSelectionOptionsSchema.parse(await runtime.command(
        'agents.setSelectionOption', { providerId, visible }, crypto.randomUUID(),
      ));
      if (document.activeElement === action) {
        optionActionToFocus.current = optionActionId(providerId, visible ? 'selected' : 'available');
      }
      setOverview(current => current.value
        ? { ...current, value: { ...current.value, hiddenProviderIds: saved.hiddenProviderIds } }
        : current);
    } catch {
      setOptionError('Agent 选项保存失败，请重试。');
    } finally { setSavingOption(undefined); }
  }

  function showDetails(providerId: string, opener: HTMLButtonElement) {
    if (providerId === selectedProviderId) {
      selectProvider('');
      return;
    }
    detailsOpener.current = opener;
    selectProvider(providerId);
    requestAnimationFrame(() => detailsHeading.current?.focus());
  }

  function closeDetails() {
    selectProvider('');
    const opener = detailsOpener.current;
    if (opener?.getClientRects().length) opener.focus();
    else optionsHeading.current?.focus();
  }

  function optionRow(provider: ProviderReading, list: 'available' | 'selected' | 'unavailable') {
    const status = provider.detection.status === 'available' ? '已就绪' : reasons[provider.detection.reason] ?? '不可用';
    const source = provider.id.startsWith(CC_SWITCH_PROVIDER_PREFIX) ? 'CC Switch' : '系统 Agent';
    const selectedList = list === 'selected';
    const alreadyAdded = list === 'available' && addedProviderIds.has(provider.id);
    const action = selectedList ? '移除' : alreadyAdded ? '已添加' : '添加';
    const statusId = `${groupHeadingId}-${list}-status-${provider.id}`;
    return <li className={styles.optionRow} key={provider.id}>
      <button className={styles.optionDetails} type="button" aria-expanded={provider.id === selected?.id}
        aria-controls={provider.id === selected?.id ? detailsId : undefined} aria-label={provider.label} aria-describedby={statusId}
        onClick={event => showDetails(provider.id, event.currentTarget)}>
        <span>{provider.label}</span>
        <small id={statusId}>{list === 'available' ? status : `${source} · ${status}`}</small>
      </button>
      {list !== 'unavailable' && <button className={alreadyAdded ? `${styles.optionAction} ${styles.optionAdded}` : styles.optionAction}
        id={optionActionId(provider.id, list)} type="button" aria-label={`${action} ${provider.label}`} disabled={alreadyAdded}
        aria-disabled={savingOption ? true : undefined}
        onClick={event => void setVisible(provider.id, !selectedList, event.currentTarget)}>
        {savingOption === provider.id && !alreadyAdded ? '保存中…' : action}
      </button>}
    </li>;
  }

  return <section className={styles.profileWorkspace} data-settings-layout="wide" aria-label="Agent 选项">
    {overview.error && <div className={styles.reading} role="alert">
      <p>{overview.error}</p>
      <button type="button" onClick={() => void reload().catch(() => undefined)}>重新检测</button>
    </div>}
    {!overview.value && !overview.error && <p className={styles.reading} role="status">正在读取 Agent…</p>}
    {optionError && <p className={styles.reading} role="alert">{optionError}</p>}
    {overview.value && <nav className={styles.providerNavigation} aria-label="Agent 选项导航">
      <section className={styles.optionGroup} aria-labelledby={`${groupHeadingId}-available`}>
        <h2 id={`${groupHeadingId}-available`}>{headingIcon('agents')}可用 Agent</h2>
        {sources.map(source => <section key={source.id} className={styles.optionSource} aria-labelledby={`${groupHeadingId}-${source.id}`}>
          <div className={styles.optionHeading}>
            <h3 id={`${groupHeadingId}-${source.id}`}>{headingIcon(source.id)}{source.title}</h3>
            {source.id === 'cc-switch' && ccSwitchHref && <a href={ccSwitchHref}>管理 CC Switch</a>}
          </div>
          {source.providers.length > 0
            ? <ul>{source.providers.map(provider => optionRow(provider, 'available'))}</ul>
            : <p>暂无可用 Agent。</p>}
        </section>)}
        {unavailable.length > 0 && <details className={styles.unavailableOptions}>
          <summary>{headingIcon('unavailable')}未就绪的 Agent</summary>
          <ul>{unavailable.map(provider => optionRow(provider, 'unavailable'))}</ul>
        </details>}
      </section>
      <section className={styles.optionGroup} aria-labelledby={`${groupHeadingId}-selected`}>
        <h2 id={`${groupHeadingId}-selected`} ref={optionsHeading} tabIndex={-1}>{headingIcon('session')}会话 Agent 选项</h2>
        {added.length > 0
          ? <ul>{added.map(provider => optionRow(provider, 'selected'))}</ul>
          : <p>从可用 Agent 中添加会话选项。</p>}
      </section>
    </nav>}
    {selected && <div className={styles.providerDetails} id={detailsId}>
      <header className={styles.providerHeader}>
        <div>
          <h2 ref={detailsHeading} tabIndex={-1}>{selected.label}</h2>
          {canManageInCcSwitch && <a href={ccSwitchHref}>在 CC Switch 安装或管理 Agent 程序</a>}
        </div>
        <button className={styles.detailsClose} type="button" onClick={closeDetails}>关闭详情</button>
      </header>
      <AgentLogin key={selected.id} runtime={runtime} context={{ providerId: selected.id, overviewState: { ...overview, reload } }} />
    </div>}
  </section>;
}

interface AgentLoginContext {
  providerId?: string;
  officialOnly?: boolean;
  reauthenticateOnly?: boolean;
  overviewState?: {
    value: AgentsOverview | undefined;
    error: string;
    reload(): Promise<AgentsOverview>;
  };
  openApplications?(): void;
}

interface LoginDraft {
  original?: AgentProfile;
  name: string;
  versionRequirement: string;
  parameters: AgentProfile['parameters'];
  authentication: AuthenticationMethod;
  credentialRef: string;
}

function AgentLoginExtension({ runtime, context }: ViewProps) {
  const loginContext = (context ?? {}) as AgentLoginContext;
  return <AgentLogin key={loginContext.providerId} runtime={runtime} context={loginContext} />;
}

function AgentLogin({ runtime, context }: { runtime: ViewProps['runtime']; context: AgentLoginContext }) {
  const { providerId, overviewState, openApplications, officialOnly = false } = context;
  const [localOverview, setLocalOverview] = useState<AgentsOverview>();
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [loginDraft, setLoginDraft] = useState<LoginDraft>();
  const [credentialLabel, setCredentialLabel] = useState('');
  const [secret, setSecret] = useState('');
  const retries = useRef(new Map<string, { payload: string; id: string }>());

  function commandId(operation: string, payload: unknown) {
    const serialized = JSON.stringify(payload);
    const previous = retries.current.get(operation);
    if (previous?.payload === serialized) return previous.id;
    const id = crypto.randomUUID();
    retries.current.set(operation, { payload: serialized, id });
    return id;
  }

  async function reload() {
    if (overviewState) return overviewState.reload();
    const value = await runtime.query<AgentsOverview>('agents.overview', { cache: 'reload' });
    setLocalOverview(value);
    return value;
  }

  const sharesOverview = overviewState !== undefined;
  useEffect(() => {
    if (sharesOverview) return;
    let active = true;
    void runtime.query<AgentsOverview>('agents.overview', { cache: 'reload' }).then(value => {
      if (active) setLocalOverview(value);
    }).catch(() => {
      if (active) setError('Agent 登录信息读取失败，请重试。');
    });
    return () => { active = false; };
  }, [runtime, sharesOverview]);

  const overview = overviewState?.value ?? localOverview;
  const provider = providerId ? overview?.providers.find(item => item.id === providerId) : overview?.providers[0];
  const profiles = overview?.profiles.filter(({ profile }) => profile.providerId === provider?.id
    && profile.origin !== 'connection' && (profile.providerId !== 'codebuddy' || !profile.parameters.baseUrl)) ?? [];
  const credentials = overview?.credentials.filter(credential => credential.providerId === provider?.id) ?? [];
  const visibleError = error || (!overview ? overviewState?.error ?? '' : '');
  const defaultAuthentication = provider?.defaultAuthentication ?? provider?.authentication[0] ?? 'none';
  const visibleParameters = provider?.parameters.filter(field => provider.id !== 'codebuddy' || field.name !== 'baseUrl') ?? [];
  const ccSwitchManaged = provider?.id.startsWith(CC_SWITCH_PROVIDER_PREFIX) === true;
  const authenticationLabel = (authentication: AuthenticationMethod) => ccSwitchManaged && authentication === 'host-login'
    ? 'CC Switch 配置' : authLabels[authentication];
  const canAddLogin = Boolean(provider && (ccSwitchManaged || visibleParameters.length > 0 || provider.authentication.length > 1
    || defaultAuthentication === 'api-key' || defaultAuthentication === 'native-oauth'));
  const hostLoginCommand = formatAgentLoginCommand(provider?.login, 'host-login');
  const reauthenticate = provider?.login?.find(entry => entry.authentication === 'host-login')?.reauthenticate;
  const hostLoginProfiles = profiles.filter(({ profile }) => profile.authentication === 'host-login');
  const hostLoginStatus = provider?.hostLogin === 'observed' || hostLoginProfiles.some(({ credentialStatus }) => credentialStatus === 'host-login-observed')
    ? 'observed'
    : provider?.hostLogin === 'absent' || (hostLoginProfiles.length > 0 && hostLoginProfiles.every(({ credentialStatus }) => credentialStatus === 'host-login-absent'))
      ? 'absent'
      : 'unknown';
  const hasOfficialAccount = Boolean(hostLoginCommand || (!ccSwitchManaged && provider?.authentication.includes('host-login')));
  const detection = provider?.detection;
  const canInstallAdapter = detection?.status === 'unavailable' && detection.installable === true;
  const canAddApiKey = provider?.authentication.includes('api-key') && !profiles.some(({ profile }) => profile.authentication === 'api-key');
  const savedConfigurations = profiles.filter(({ profile }) => profile.origin !== 'default' || profile.revision !== 1);

  function openEditor(profile?: AgentProfile) {
    setError('');
    setStatus('');
    setLoginDraft({
      ...(profile ? { original: profile } : {}),
      name: profile?.name ?? '',
      versionRequirement: profile?.versionRequirement ?? '*',
      parameters: profile?.parameters ?? {},
      authentication: profile?.authentication ?? (canAddApiKey && defaultAuthentication === 'host-login' ? 'api-key' : defaultAuthentication),
      credentialRef: profile?.credentialRef ?? '',
    });
  }

  async function refreshAfterSave() {
    await reload().catch(() => setError('暂时无法刷新，请点击「重新检测」。'));
  }

  function checkLogin() {
    setError('');
    void reload().catch(() => setError('Agent 登录信息读取失败，请重试。'));
  }

  async function installAdapter() {
    if (!provider || !canInstallAdapter || installing) return;
    setInstalling(true);
    setError('');
    setStatus('');
    try {
      const providerId = provider.id === 'cc-switch.claude' || provider.id === 'cc-switch.codex'
        ? provider.id.slice(CC_SWITCH_PROVIDER_PREFIX.length) : provider.id;
      await runtime.command('agents.installAdapter', { providerId }, crypto.randomUUID());
      const current = (await reload()).providers.find(item => item.id === provider.id);
      if (current?.detection.status === 'available') setStatus('适配器已就绪。');
      else setError('尚未检测到适配器，请重新检测。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '适配器安装失败，请重试。');
    } finally {
      setInstalling(false);
    }
  }

  async function saveLogin(draft: LoginDraft) {
    if (busy || !provider) return;
    const { original, name, versionRequirement, parameters, authentication, credentialRef } = draft;
    const payload = {
      name, providerId: provider.id, versionRequirement, parameters, authentication,
      credentialRef: authentication === 'api-key' ? credentialRef || null : null,
      ...(original ? { id: original.id, expectedRevision: original.revision } : {}),
    };
    const operation = original ? 'agents.editProfile' : 'agents.createProfile';
    setBusy(true);
    setError('');
    setStatus('');
    try {
      await runtime.command(operation, payload, commandId(operation, payload));
      retries.current.delete(operation);
      setLoginDraft(undefined);
      setStatus('登录方式已保存');
      await refreshAfterSave();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '登录方式保存失败');
    } finally {
      setBusy(false);
    }
  }

  async function saveCredential() {
    if (busy || !provider?.authentication.includes('api-key') || overview?.credentialStorage.status !== 'ready') return;
    const payload = { providerId: provider.id, label: credentialLabel, secret };
    const operation = 'agents.storeCredential';
    setBusy(true);
    setError('');
    setStatus('');
    try {
      await runtime.command(operation, payload, commandId(operation, payload));
      retries.current.delete(operation);
      setSecret('');
      setCredentialLabel('');
      setStatus('凭据已保存');
      await refreshAfterSave();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '凭据保存失败');
    } finally {
      setBusy(false);
    }
  }

  const installation = detection?.status === 'unavailable' && <div className={styles.contextRow}>
    <p>{reasons[detection.reason]}。{hasOfficialAccount && '程序就绪后可登录官方账号。'}</p>
    {canInstallAdapter
      ? <button className={styles.primary} type="button" disabled={busy || installing} onClick={() => void installAdapter()}>
        {installing ? '正在安装 ACP 适配器…' : '安装 ACP 适配器'}
      </button>
      : openApplications && <button type="button" disabled={busy} onClick={openApplications}>打开应用管理</button>}
  </div>;

  if (context.reauthenticateOnly) {
    if (!provider || detection?.status !== 'available' || !hasOfficialAccount || !hostLoginCommand || !reauthenticate) return null;
    return <div className={`${styles.settings} ${styles.inlineLogin}`}>
      <AgentLoginAction runtime={runtime} command={hostLoginCommand} label={provider.label}
        buttonLabel={`重新登录 ${provider.label}`} reauthenticate={reauthenticate} onClose={checkLogin} />
    </div>;
  }

  return <section className={styles.settings} aria-label="登录">
    {visibleError && <p role="alert" className={styles.error}>{visibleError}</p>}
    <p role="status" className={styles.status}>{status}</p>
    {!overview && !visibleError && <p>正在读取 Agent 登录信息…</p>}
    {overview && !provider && <p>Agent 类型未注册。请在「插件管理」启用提供此 Agent 的插件。</p>}
    {provider && <>
      {(provider.id === 'cc-switch.openclaw' || provider.id === 'cc-switch.pi') && <p>{provider.description}</p>}
      {hasOfficialAccount && <div className={styles.account}>
        <div className={styles.heading}>
          <div>
            <h2>官方账号</h2>
            {!officialOnly && <p>{ccSwitchManaged ? '登录状态保存在 CC Switch 的独立目录中。' : '使用官方直连创建会话时可沿用这个账号。账号状态保存在执行主机上。'}</p>}
          </div>
          <button type="button" disabled={busy || installing} onClick={checkLogin}>重新检测</button>
        </div>
        {(detection?.status === 'available' || hostLoginStatus !== 'unknown') && <p>{isCodeBuddyProvider(provider.id) && hostLoginStatus === 'observed'
          ? '检测到本机登录记录，尚未验证授权是否有效。' : officialStatusLabels[hostLoginStatus]}</p>}
        {detection?.status === 'available' && <>
          {hostLoginStatus !== 'observed' && (hostLoginCommand
            ? <AgentLoginAction runtime={runtime} command={hostLoginCommand} label={provider.label} onClose={checkLogin} />
            : <p>请在执行主机上打开 {provider.label} 完成授权，随后重新检测。</p>)}
          {hostLoginStatus === 'observed' && (hostLoginCommand || reauthenticate) && <details className={styles.recovery}>
            <summary>账号授权失效？</summary>
            {hostLoginCommand
              ? <AgentLoginAction runtime={runtime} command={hostLoginCommand} label={provider.label} buttonLabel="重新登录"
                  {...(reauthenticate ? { reauthenticate } : {})} onClose={checkLogin} />
              : <p>请在执行主机上用已配置的启动方式打开 {provider.label}，然后在它的输入框中运行 <code>{reauthenticate}</code>。</p>}
          </details>}
        </>}
        {installation}
      </div>}
      {!hasOfficialAccount && installation}
      {!officialOnly && !hasOfficialAccount && detection?.status === 'available' && provider.authentication.includes('api-key') &&
        <div className={styles.heading}>
          <h2>官方 API 凭据</h2>
          <button type="button" disabled={busy} onClick={checkLogin}>重新检测</button>
        </div>}
      {!officialOnly && provider.authentication.includes('api-key') && <details className={styles.credentialSettings}>
        <summary>服务器 API 凭据</summary>
        <p>凭据由此 Agent 直接使用。保存后可在会话配置中引用。</p>
        {overview?.credentialStorage.status === 'missing-key' && <p>{overview.credentialStorage.message}</p>}
        {credentials.length > 0 && <ul className={styles.credentials} aria-label="服务器凭据">{credentials.map(item => <li key={item.id}><span>{item.label}</span><small>{reasons[item.status]}</small></li>)}</ul>}
        <form className={styles.form} onSubmit={event => { event.preventDefault(); void saveCredential(); }}>
          <label>凭据名称<input value={credentialLabel} disabled={busy} required maxLength={120} onChange={event => setCredentialLabel(event.target.value)} /></label>
          <label>新 API 凭据<input type="password" autoComplete="new-password" value={secret} disabled={busy} required maxLength={16000} onChange={event => setSecret(event.target.value)} /></label>
          <button type="submit" disabled={busy || overview?.credentialStorage.status !== 'ready'}>保存新凭据</button>
        </form>
      </details>}
      {!officialOnly && (savedConfigurations.length > 0 || canAddLogin) && <details className={styles.configurationSettings}>
        <summary>{provider.id === 'custom' ? '启动配置' : '会话配置'}</summary>
        {savedConfigurations.length > 0 && <div className={styles.saved} aria-label="已保存的登录方式">{savedConfigurations.map(({ profile, availability, reason, credentialStatus }) => {
          const requiresSignIn = reason === 'native-authentication-required';
          const signIn = detection?.status === 'available' && profile.authentication === 'native-oauth' && credentialStatus !== 'native-login-metadata'
            ? formatAgentLoginCommand(provider.login, profile.authentication, profile.stateDirectory)
            : undefined;
          const method = authenticationLabel(profile.authentication);
          return <div className={styles.row} key={profile.id} data-profile={profile.id}>
            <div>
              <strong>{profile.name}</strong>
              <small>{method}{profile.origin === 'default' ? ' · 默认' : ''}{profile.versionRequirement !== '*' ? ` · 版本 ${profile.versionRequirement}` : ''}</small>
              <small>{availability === 'unavailable' && !requiresSignIn ? `${reasons[reason ?? 'provider-failed']} · ` : ''}
                {credentialStatus === 'connection-managed' ? '使用所选连接的凭据' : reasons[credentialStatus]}</small>
              {signIn && <AgentLoginAction runtime={runtime} command={signIn} label={provider.label} onClose={checkLogin} />}
            </div>
            <button type="button" disabled={busy} onClick={() => openEditor(profile)} aria-label={`编辑 ${profile.name}`}>编辑</button>
          </div>;
        })}</div>}
        {canAddLogin && !loginDraft && <button className={styles.addLogin} type="button" disabled={busy} onClick={() => openEditor()}>添加登录方式</button>}
        {loginDraft && <form className={styles.form} onSubmit={event => { event.preventDefault(); void saveLogin(loginDraft); }}>
          <h3>{loginDraft.original ? '编辑登录方式' : '添加登录方式'}</h3>
          <label>登录方式<select value={loginDraft.authentication} disabled={busy} onChange={event => {
            const authentication = event.target.value as AuthenticationMethod;
            setLoginDraft({ ...loginDraft, authentication, credentialRef: '' });
          }}>{provider.authentication.map(method => <option value={method} key={method}>{authenticationLabel(method)}</option>)}</select></label>
          {loginDraft.authentication === 'api-key' && <label>凭据引用
            <select value={loginDraft.credentialRef} disabled={busy} required onChange={event => setLoginDraft({ ...loginDraft, credentialRef: event.target.value })}>
              <option value="">选择已有服务器凭据</option>
              {credentials.map(item => <option value={item.id} key={item.id}>{item.label}</option>)}
            </select>
          </label>}
          {loginDraft.authentication === 'api-key' && provider.id === 'codebuddy' && <p>API Key 直接交给 CodeBuddy。使用中国版或企业版时，请同时在 CodeBuddy 的 <code>settings.json</code> 中配置对应的服务环境。</p>}
          <div className={styles.columns}>
            <label>配置名称<input value={loginDraft.name} disabled={busy} required maxLength={120} onChange={event => setLoginDraft({ ...loginDraft, name: event.target.value })} /></label>
            <label>版本要求<input value={loginDraft.versionRequirement} disabled={busy} required maxLength={100} onChange={event => setLoginDraft({ ...loginDraft, versionRequirement: event.target.value })} placeholder="例如 ^1.0.0" /></label>
          </div>
          {visibleParameters.map(field => <label key={field.name}>{field.label}<input value={String(loginDraft.parameters[field.name] ?? '')} disabled={busy} maxLength={2000} onChange={event => setLoginDraft({ ...loginDraft, parameters: { ...loginDraft.parameters, [field.name]: event.target.value } })} /></label>)}
          <div className={styles.actions}>
            <button type="submit" disabled={busy}>{loginDraft.original ? '保存更改' : '保存'}</button>
            <button type="button" disabled={busy} onClick={() => setLoginDraft(undefined)}>取消</button>
          </div>
        </form>}
      </details>}
    </>}
  </section>;
}

export function activate(context: ClientPluginContext) {
  context.registerExtension('agents', AgentOptionsSettings);
  context.registerExtension('profiles', AgentLoginExtension);
}
