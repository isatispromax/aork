import { useEffect, useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { Bot } from './types.js';
import { localMcpInput, parseLocalMcp, type LocalMcpList } from './local-mcp-config.js';
import { useAction } from './panel-parts.js';
import css from './panel.module.css';
import styles from './local-mcp.module.css';

type Props = { runtime: UiRuntime; bot: Bot };

export function LocalMcp({ runtime, bot }: Props) {
  return <section className={css.editor} aria-label="本机 MCP 服务">
    <h3>本机 MCP 服务</h3>
    {bot.homeDirectory ? <Servers key={bot.id + '/' + bot.targetWorkspaceId} bot={bot} runtime={runtime} />
      : <p className={css.hint}>创建独立主目录后即可配置本机 MCP 服务。</p>}
  </section>;
}

function fields(data: FormData) {
  const multiline = (name: string) => String(data.get(name) ?? '').split(/\r?\n/).filter(Boolean);
  const env = Object.create(null) as Record<string, string>;
  for (const line of multiline('env')) {
    const index = line.indexOf('=');
    const key = line.slice(0, index).trim();
    if (index < 1 || !key || key in env) throw new Error('请按「名称=值」逐行填写环境变量，名称不能重复。');
    env[key] = line.slice(index + 1);
  }
  const input = localMcpInput.safeParse({ name: data.get('name'), command: data.get('command'), args: multiline('args'), env });
  if (!input.success) throw new Error('请使用简短的英文服务名，并分开填写命令、参数和环境变量。');
  return [input.data];
}

function Servers({ runtime, bot }: Props) {
  const [list, setList] = useState<LocalMcpList>();
  const [attempt, refresh] = useState(0);
  const [failed, setFailed] = useState(false);
  const [mode, setMode] = useState<'form' | 'json' | 'variable'>();
  const [remove, setRemove] = useState<string>();
  const { busy, run, error, clearError } = useAction();
  const botId = bot.id;
  const call = (action: string, extra?: object) =>
    runtime.command<LocalMcpList>('bots.localMcp', { botId, action, ...extra }, crypto.randomUUID());
  useEffect(() => {
    let live = true;
    setFailed(false);
    void call('list').then(value => { if (live) setList(value); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [botId, runtime, attempt]);

  function reset() { setMode(undefined); setRemove(undefined); clearError(); }
  function change(action: string, extra: () => object) {
    void run(async () => {
      const updated = await call(action, extra());
      setList(updated);
      reset();
    });
  }
  if (failed) return <div className={css.actions}>
    <p className={css.hint}>未读取到 MCP 配置。</p>
    <button type="button" onClick={() => refresh(value => value + 1)}>重试</button>
  </div>;
  if (!list) return <p className={css.hint} role="status">正在读取 MCP 配置…</p>;
  const workspace = list.workspace;
  return <>
    <p className={css.hint}>{list.available
      ? '仅在你直接启动的主对话和私聊中使用。启停、授权和撤销在下次启动 Agent 时生效。要立即停止访问，请结束已有运行。'
      : '当前运行时不支持本机 MCP。'}</p>
    {list.servers.map(server => <div key={server.id} className={styles.row}>
      <strong>{server.name}</strong>
      <span className={css.hint}>{server.argCount} 个参数{server.variables.length ? ' · ' + server.variables.join('、') : ''}</span>
      {workspace && workspace.variables.length > 0 && <div className={styles.form}>
        <span className={css.hint}>允许此服务使用「{workspace.name}」的变量</span>
        {workspace.variables.map(variable => <label key={variable.id} className={css.checkbox}>
          <input type="checkbox" checked={server.grants.includes(variable.id)} disabled={busy || !!mode}
            onChange={event => {
              const allowed = event.currentTarget.checked;
              change('grant', () => ({ id: server.id, workspaceId: workspace.id, variableId: variable.id, allowed }));
            }} />{variable.name}
        </label>)}
      </div>}
      {server.id === remove ? <div className={css.actions}>
        <span className={css.hint}>删除配置和保存的变量？</span>
        <button type="button" disabled={busy} onClick={reset}>取消</button>
        <button type="button" disabled={busy} className={css.danger} onClick={() => change('delete', () => ({ id: server.id }))}>确认删除</button>
      </div> : <div className={css.actions}>
        <span className={css.hint}>{server.enabled ? '已启用' : '已停用'}</span>
        <button type="button" disabled={busy || !!mode || !list.available && !server.enabled}
          onClick={() => change('toggle', () => ({ id: server.id, enabled: !server.enabled }))}>{server.enabled ? '停用' : '启用'}</button>
        <button type="button" disabled={busy || !!mode} onClick={() => setRemove(server.id)}>删除</button>
      </div>}
    </div>)}
    {list.available && <p className={css.hint}>启用后，Agent 可在这台 Host 上运行所填命令。仅添加信任的程序。配置含参数、环境变量，保存在 Host 本地数据库中。</p>}
    {workspace && <div className={styles.row}>
      <strong>工作区变量 · {workspace.name}</strong>
      <p className={css.hint}>值保存在 Host 本地数据库中，保存后不再显示。每个 Bot 的每个服务均需单独授权。切换关联工作区会清空此 Bot 的授权。</p>
      {workspace.variables.map(variable => <div key={variable.id} className={css.actions}>
        <span className={css.hint}>{variable.name}</span>
        {remove === variable.id ? <>
          <span className={css.hint}>从此工作区的所有服务移除？</span>
          <button type="button" disabled={busy} onClick={reset}>取消</button>
          <button type="button" disabled={busy} className={css.danger} onClick={() =>
            change('deleteVariable', () => ({ workspaceId: workspace.id, variableId: variable.id }))}>确认删除</button>
        </> : <button type="button" disabled={busy || !!mode} onClick={() => setRemove(variable.id)}>删除变量</button>}
      </div>)}
      {!mode && <div className={css.actions}>
        <button type="button" disabled={busy} onClick={() => { reset(); setMode('variable'); }}>添加工作区变量</button>
      </div>}
    </div>}
    {error && <p className={css.error} role="alert">{error}</p>}
    {mode ? <form className={styles.form} autoComplete="off" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      if (mode === 'variable') {
        change('setVariable', () => ({ workspaceId: workspace?.id, variable: { name: data.get('name'), value: data.get('value') } }));
      } else change('add', () => ({ servers: mode === 'json' ? parseLocalMcp(String(data.get('json'))) : fields(data) }));
    }}>
      {mode === 'variable' ? <>
        <label>变量名<input name="name" autoFocus required maxLength={128} placeholder="PROJECT_TOKEN" /></label>
        <label>变量值<input name="value" type="password" autoComplete="new-password" required maxLength={4096} /></label>
      </> : mode === 'json' ? <label>MCP 配置 JSON
        <textarea name="json" autoFocus required rows={6} spellCheck={false} placeholder={'{"mcpServers":{"notes":{"command":"node","args":["/path/to/server.js"]}}}'} />
      </label> : <>
        <label>服务名称<input autoFocus required name="name" maxLength={63} placeholder="notes" /></label>
        <label>本机命令<input required name="command" maxLength={2048} placeholder="node 或可执行程序的绝对路径" /></label>
        <label>参数（每行一个）<textarea name="args" rows={3} spellCheck={false} placeholder="/path/to/server.js" /></label>
        <label>环境变量（每行一项）<textarea name="env" rows={3} spellCheck={false} placeholder="LANG=zh_CN.UTF-8" /></label>
      </>}
      <div className={css.actions}>
        <button type="button" disabled={busy} onClick={reset}>取消</button>
        <button type="submit" className={css.primary} disabled={busy}>{mode === 'variable' ? '保存变量' : '保存并保持停用'}</button>
      </div>
    </form> : list.available && list.servers.length < 8 && <div className={css.actions}>
      <button type="button" disabled={busy} onClick={() => { reset(); setMode('json'); }}>粘贴 JSON</button>
      <button type="button" disabled={busy} onClick={() => { reset(); setMode('form'); }}>添加本机服务</button>
    </div>}
  </>;
}
