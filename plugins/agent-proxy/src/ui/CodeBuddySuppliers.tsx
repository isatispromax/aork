import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { AgentProfile, AgentsOverview } from '@aork/contracts/agent';
import type { UiRuntime } from '@aork/sdk/client';
import type { CommandReceipt } from '@aork/sdk/durable';
import { ApiKeyInput } from './fields/ApiKeyInput.js';
import { ProviderCard } from './ProviderCard.js';
import { ProviderEmptyState } from './ProviderEmptyState.js';
import { useProviderSearch } from './ProviderSearch.js';
import { extractErrorMessage } from './useProviderActions.js';
import { ChoiceField, EditorFullScreenPanel, Spinner, TextField, confirmUnsavedLeave, joinClasses } from './shared.js';
import styles from './proxy.module.css';

type SupplierDraft = {
  original?: AgentProfile;
  name: string;
  baseUrl: string;
  credentialRef: string;
  secret: string;
};

function gatewayUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !url.search && !url.hash) return url;
  } catch { /* the address may still be in the middle of an edit */ }
  return undefined;
}

const supplierHint = '使用兼容 CodeBuddy Chat 协议的网关。在新建会话的 CodeBuddy 菜单中选择已保存的供应商。';

export function CodeBuddySuppliers({
  runtime, overview, reload, contentArea, searchOpen, onSearchOpenChange, searchSlot, registerCreateOpener, registerEditorCloser,
}: {
  runtime: UiRuntime;
  overview: AgentsOverview;
  reload(): Promise<AgentsOverview>;
  contentArea: HTMLElement | null;
  searchOpen: boolean;
  onSearchOpenChange(open: boolean): void;
  searchSlot: HTMLDivElement | null;
  registerCreateOpener(open: (() => void) | undefined): void;
  registerEditorCloser(close: (() => void) | undefined, isSaving?: () => boolean): void;
}) {
  const formId = useId();
  const [draft, setDraft] = useState<SupplierDraft>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const saving = useRef(false);
  const mounted = useRef(false);
  const commands = useRef(new Map<string, { fingerprint: string; id: string }>());
  const suppliers = overview.profiles.filter(({ profile }) => profile.providerId === 'codebuddy'
    && profile.authentication === 'api-key' && typeof profile.parameters.baseUrl === 'string' && profile.parameters.baseUrl);
  const credentials = useMemo(() => overview.credentials.filter(item => item.providerId === 'codebuddy' && item.status === 'ready'), [overview.credentials]);
  const { searchKeyword, searchField } = useProviderSearch({
    searchOpen, onSearchOpenChange, searchSlot, placeholder: '按名称或请求地址搜索供应商…', title: '按供应商名称或请求地址搜索，按 Esc 关闭',
  });
  const visibleSuppliers = suppliers.filter(({ profile }) => !searchKeyword
    || `${profile.name}\n${profile.parameters.baseUrl}`.toLowerCase().includes(searchKeyword));

  const edit = useCallback((profile?: AgentProfile) => {
    if (saving.current) return;
    commands.current.clear();
    setError('');
    setStatus('');
    setDraft({
      ...(profile ? { original: profile } : {}),
      name: profile?.name ?? '',
      baseUrl: String(profile?.parameters.baseUrl ?? ''),
      credentialRef: credentials.some(item => item.id === profile?.credentialRef) ? profile?.credentialRef ?? '' : '',
      secret: '',
    });
  }, [credentials]);

  const create = useCallback(() => edit(), [edit]);
  const closeEditor = useCallback(() => {
    commands.current.clear();
    setDraft(undefined);
    setError('');
  }, []);
  function requestCloseEditor() {
    if (!saving.current && !confirmUnsavedLeave(closeEditor)) closeEditor();
  }
  const isEditing = draft !== undefined;
  useEffect(() => {
    registerCreateOpener(create);
    return () => registerCreateOpener(undefined);
  }, [create, registerCreateOpener]);
  useEffect(() => {
    if (isEditing) registerEditorCloser(closeEditor, () => saving.current);
    return () => registerEditorCloser(undefined);
  }, [closeEditor, isEditing, registerEditorCloser]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function commandId(name: string, payload: unknown) {
    const fingerprint = JSON.stringify(payload);
    const previous = commands.current.get(name);
    if (previous?.fingerprint === fingerprint) return previous.id;
    const id = crypto.randomUUID();
    commands.current.set(name, { fingerprint, id });
    return id;
  }

  async function save(values: SupplierDraft) {
    if (saving.current) return;
    const endpoint = gatewayUrl(values.baseUrl.trim());
    if (!endpoint) {
      setError('请输入不含账号、密码、查询参数或片段的 HTTP 或 HTTPS 网关地址。');
      return;
    }
    saving.current = true;
    setBusy(true);
    setError('');
    let credentialRef = values.credentialRef;
    try {
      if (!credentialRef) {
        const key = { providerId: 'codebuddy', label: values.name.trim(), secret: values.secret.trim() };
        const receipt = await runtime.command<CommandReceipt<{ id: string }>>('agents.storeCredential', key, commandId('credential', key));
        if (!mounted.current) return;
        credentialRef = receipt.result.id;
        commands.current.delete('credential');
        setDraft({ ...values, credentialRef, secret: '' });
      }
      const payload = {
        providerId: 'codebuddy',
        name: values.name.trim(),
        versionRequirement: values.original?.versionRequirement ?? '*',
        authentication: 'api-key',
        credentialRef,
        parameters: { baseUrl: values.baseUrl.trim() },
        ...(values.original ? { id: values.original.id, expectedRevision: values.original.revision } : {}),
      };
      const operation = values.original ? 'agents.editProfile' : 'agents.createProfile';
      await runtime.command(operation, payload, commandId(operation, payload));
      closeEditor();
      setStatus('供应商已保存');
      try { await reload(); }
      catch { setError('暂时无法刷新供应商列表。'); }
    } catch (failure) {
      setError(extractErrorMessage(failure));
    } finally {
      saving.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <section className={styles.listRoot} aria-label="供应商直连">
      {searchField}
      {status && <p role="status">{status}</p>}
      {!draft && error && <p role="alert" className={styles.fieldErrorText}>{error}</p>}
      {suppliers.length === 0 ? <ProviderEmptyState onCreate={create} hint={supplierHint} />
        : visibleSuppliers.length === 0 ? <div className={styles.noSearchResults}>没有符合搜索条件的供应商。</div>
          : <div className={styles.listItems}>
            {visibleSuppliers.map(({ profile, availability }) => (
              <ProviderCard
                key={profile.id}
                agent="codebuddy"
                provider={{ id: profile.id, name: profile.name, icon: 'codebuddy', settingsConfig: {} }}
                subtitle={String(profile.parameters.baseUrl)}
                presentation={{
                  buttons: [],
                  chips: availability === 'unavailable' ? [{ key: 'unavailable', label: '暂不可用', tone: 'warning' }] : [],
                }}
                onEdit={() => edit(profile)}
              />
            ))}
          </div>}
      {draft && <EditorFullScreenPanel
        open
        title={draft.original ? `编辑 ${draft.original.name}` : '添加供应商'}
        subtitle="CodeBuddy"
        backLabel="返回供应商列表"
        onClose={requestCloseEditor}
        trackUnsavedChanges
        contentArea={contentArea}
        footer={<>
          <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)} disabled={busy} onClick={requestCloseEditor}>取消</button>
          <button type="submit" form={formId} className={styles.buttonPrimary}
            disabled={busy || !draft.name.trim() || (!draft.credentialRef && (!draft.secret.trim() || overview.credentialStorage.status !== 'ready'))}>
            {busy && <Spinner size={16} label="保存中" />}
            {draft.original ? '保存' : '添加'}
          </button>
        </>}
      >
        <form id={formId} className={styles.providerForm} onSubmit={event => {
          event.preventDefault();
          void save(draft);
        }}>
          <TextField id={`${formId}-name`} label="供应商名称" value={draft.name} required maxLength={120} disabled={busy}
            placeholder="例如：团队网关" onChange={name => setDraft({ ...draft, name })} />
          <TextField id={`${formId}-url`} label="请求地址" type="url" value={draft.baseUrl} required maxLength={2000} disabled={busy}
            hint={supplierHint} onChange={baseUrl => {
              const sameGateway = gatewayUrl(baseUrl)?.origin === gatewayUrl(draft.baseUrl)?.origin;
              setDraft({ ...draft, baseUrl, credentialRef: sameGateway ? draft.credentialRef : '', secret: sameGateway ? draft.secret : '' });
            }} />
          <ChoiceField id={`${formId}-credential`} label="网关 API 凭据" value={draft.credentialRef} disabled={busy}
            options={[
              { value: '', label: '填写新 API Key' },
              ...(draft.credentialRef && !credentials.some(item => item.id === draft.credentialRef)
                ? [{ value: draft.credentialRef, label: '已保存的新凭据' }] : []),
              ...credentials.map(item => ({ value: item.id, label: item.label })),
            ]}
            onChange={credentialRef => setDraft({ ...draft, credentialRef, secret: '' })} />
          {draft.credentialRef
            ? <p className={styles.fieldHint}>所选凭据会交给此网关。</p>
            : <ApiKeyInput id={`${formId}-key`} label="新 API Key" value={draft.secret} required maxLength={16000}
              disabled={busy} onChange={secret => setDraft({ ...draft, secret })}
              hint={overview.credentialStorage.status !== 'ready'
                ? overview.credentialStorage.message
                : '此凭据会交给此网关。'} />}
          {error && <p role="alert" className={styles.fieldErrorText}>{error}</p>}
        </form>
      </EditorFullScreenPanel>}
    </section>
  );
}
