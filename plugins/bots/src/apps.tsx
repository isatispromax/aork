import { useEffect, useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { Bot } from './types.js';
import { useAction } from './panel-parts.js';
import css from './panel.module.css';
import styles from './apps.module.css';

const apps = { google: 'Google', composio: 'Composio' };
const limit = 16;
type App = keyof typeof apps;
type Operation = { name: string; description: string; write: boolean };
type Access = { grants: { app: App; operations: string[] }[]; google: Operation[] };
type Props = { runtime: UiRuntime; bot: Bot };

export function AppAccess({ runtime, bot }: Props) {
  return <section className={css.editor} aria-label="应用工具">
    <h3>应用工具</h3>
    {bot.appsEnabled
      ? <Grants key={bot.homeSessionId + '/' + bot.paused} runtime={runtime} bot={bot} />
      : <p className={css.hint}>在「编辑 Bot」中启用应用工具，即可授权 Google 和 Composio 操作。</p>}
  </section>;
}

function Grants({ runtime, bot }: Props) {
  const [access, setAccess] = useState<Access | null>();
  const [revision, reload] = useState(0);
  const [app, setApp] = useState<App>();
  const [token, setToken] = useState('');
  const [url, setUrl] = useState('');
  const [preview, setPreview] = useState<Operation[]>();
  const [selected, select] = useState<string[]>([]);
  const { busy, run, error, clearError } = useAction();
  const botId = bot.id;
  // Credentials and grant state must never enter snapshot caches or durable command receipts.
  useEffect(() => {
    let live = true;
    void runtime.command<Access>('bots.appAccess', { botId }, crypto.randomUUID())
      .then(result => { if (live) setAccess(result); })
      .catch(() => { if (live) setAccess(null); });
    return () => { live = false; };
  }, [botId, runtime, revision]);

  function resetOperations() {
    select([]);
    setPreview(undefined);
    clearError();
  }
  function edit(next?: App) {
    setApp(next);
    setToken('');
    setUrl('');
    resetOperations();
  }
  function refresh() {
    edit();
    setAccess(undefined);
    reload(value => value + 1);
  }
  async function revoke(app: App) {
    await runtime.command('bots.revokeApp', { botId, app }, crypto.randomUUID());
    refresh();
  }
  async function discover() {
    resetOperations();
    try {
      const result = await runtime.command<{ operations: Operation[] }>('bots.previewApp', {
        botId, app: 'composio', url: url.trim(), token: token.trim(),
      }, crypto.randomUUID());
      setPreview(result.operations);
    } catch { throw new Error('无法读取操作，请核对 Composio 会话地址和密钥。'); }
  }
  async function authorize() {
    if (!app || !selected.length || selected.length > limit || (app === 'composio' && !preview)) return;
    try {
      await runtime.command('bots.authorizeApp', {
        botId, homeSessionId: bot.homeSessionId, app, token: token.trim(), operations: selected,
        ...(app === 'composio' && { url: url.trim() }),
      }, crypto.randomUUID());
      refresh();
    } catch {
      edit(app);
      throw new Error('未能确认授权，请刷新并核对授权状态、凭据和操作。');
    }
  }

  if (access === undefined) return <p className={css.hint} role="status">正在读取授权…</p>;
  if (!access) return <div className={css.actions}>
    <span role="alert" className={css.error}>无法读取应用授权。</span>
    <button type="button" onClick={refresh}>重试</button>
  </div>;
  const operations = app === 'google' ? access.google : preview;
  return <>
    <p className={css.hint}>仅用于你的主会话、新建本地会话和个人自动化。群聊、Worker 和外部请求不可用。凭据只保存在宿主内存中，重启后需重新授权。你可随时撤销授权。</p>
    {bot.paused && <p className={css.hint}>Bot 已暂停，恢复后可授权。</p>}
    {(['google', 'composio'] as const).map(name => {
      const grant = access.grants.find(entry => entry.app === name);
      return <div className={styles.app} key={name}>
        <div className={css.actions}>
          <span className={css.hint}>{apps[name]} · {grant ? grant.operations.length + ' 项' : '未授权'}</span>
          {grant && <button type="button" disabled={busy} aria-label={'撤销 ' + apps[name] + ' 授权'}
            onClick={() => void run(() => revoke(name))}>撤销</button>}
          <button type="button" disabled={busy || bot.paused} aria-expanded={app === name}
            onClick={() => edit(app === name ? undefined : name)}>{app === name ? '取消' : (grant ? '更改' : '授权') + ' ' + apps[name]}</button>
        </div>
        {grant && <p className={css.hint}>{grant.operations.join('、')}</p>}
      </div>;
    })}
    {app && !bot.paused && <div className={styles.app} key={app}>
      <strong>{apps[app]} 授权</strong>
      {app === 'composio' && <>
        <p className={css.hint}>仅使用可信的 Composio MCP 会话。一个复合操作可能执行多项动作，请先在 Composio 限制会话权限。</p>
        <label>MCP 会话地址<input type="password" autoComplete="off" maxLength={512} value={url} disabled={busy}
          placeholder="https://backend.composio.dev/tool_router/…/mcp"
          onChange={event => { setUrl(event.target.value); resetOperations(); }} /></label>
      </>}
      <label>{app === 'google' ? 'Google OAuth 访问令牌' : 'Composio API 密钥'}
        <input type="password" autoComplete="off" maxLength={8192} disabled={busy} value={token}
          onChange={event => { setToken(event.target.value); resetOperations(); }} />
      </label>
      {app === 'composio' && <div className={css.actions}>
        <button type="button" disabled={busy || !token.trim() || !url.trim()} onClick={() => void run(discover)}>读取操作</button>
      </div>}
      {operations && (operations.length ? <>
        <p className={css.hint}>授权会替换该应用原有权限。可写操作可能修改或发送数据，自动化也可执行。请只勾选必要操作。</p>
        <div className={styles.operations}>
          {operations.map(op => {
            const checked = selected.includes(op.name);
            return <label className={css.checkbox} key={op.name}>
              <input type="checkbox" checked={checked} disabled={busy || (!checked && selected.length >= limit)}
                onChange={event => select(event.target.checked ? [...selected, op.name] : selected.filter(item => item !== op.name))} />
              <span><b data-write={op.write}>{op.write ? '可写' : '只读'}</b> {op.name}
                {op.description && <span className={css.hint}>{op.description}</span>}</span>
            </label>;
          })}
        </div>
        <div className={css.actions}>
          <span className={css.hint}>已选 {selected.length} / {limit}</span>
          <button type="button" className={css.primary} disabled={busy || !token.trim() || !selected.length}
            onClick={() => void run(authorize)}>授权所选操作</button>
        </div>
      </> : <p className={css.hint}>此会话没有可授权的操作。</p>)}
    </div>}
    {error && <p className={css.error} role="alert">{error}</p>}
    <div className={css.actions}><button type="button" disabled={busy} onClick={refresh}>刷新授权</button></div>
  </>;
}
