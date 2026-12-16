import { useState } from 'react';
import type { Workspace } from '@aork/contracts/workspace';
import { type BotNotifications, maxSkillSources, staleChoices } from './bot-preferences.js';
import css from './setup.module.css';

export function Computer({ directory }: { directory?: string | undefined }) {
  const [message, setMessage] = useState('');
  async function copy() {
    try { await navigator.clipboard.writeText(directory!); setMessage('已复制'); }
    catch { setMessage('请选中目录路径手动复制'); }
  }
  return <div className={css.computer}>
    <span><strong>运行主机</strong> · {location.host}
      <small>{directory ?? '创建时将在此主机上分配独立的 Bot 主目录。'}</small>
    </span>
    {directory && <button type="button" onClick={() => void copy()}>复制路径</button>}
    {message && <small role="status">{message}</small>}
  </div>;
}

export function SkillSources({ workspaces, value, onChange }: {
  workspaces: Workspace[] | undefined; value: string[]; onChange(ids: string[]): void;
}) {
  const [query, setQuery] = useState('');
  const missing = workspaces ? value.filter(id => !workspaces.some(ws => ws.id === id)) : [];
  const needle = query.trim().toLowerCase();
  const matches = workspaces?.filter(ws => (ws.name + ' ' + ws.directory).toLowerCase().includes(needle));
  const remove = (id: string) => onChange(value.filter(previous => previous !== id));
  return <details>
    <summary>关联工作区技能 · {value.length} / {maxSkillSources}{missing.length > 0 && ' · 需检查'}</summary>
    <p className={css.hint}>只选择你信任的工作区。Bot 会在运行时读取其中的技能说明。</p>
    {workspaces && workspaces.length > 4 && <input type="search" aria-label="搜索技能来源" placeholder="名称或目录"
      value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} />}
    <div className={css.sources}>
      {missing.map(id => <label key={id} className={css.schedule}>
        <input type="checkbox" checked onChange={() => remove(id)} /><span>工作区已移除<small>{id}</small></span>
      </label>)}
      {matches?.map(workspace => {
        const picked = value.includes(workspace.id);
        return <label key={workspace.id} className={css.schedule}>
          <input type="checkbox" aria-label={'关联技能 ' + workspace.name} checked={picked} disabled={!picked && value.length >= maxSkillSources}
            onChange={() => picked ? remove(workspace.id) : onChange([...value, workspace.id])} />
          <span>{workspace.name}<small>{workspace.directory}</small></span>
        </label>;
      })}
      {!matches?.length && <p className={css.hint}>{!workspaces ? '正在读取…' : needle ? '没有匹配的工作区' : '暂无可关联的工作区。'}</p>}
    </div>
  </details>;
}

const notices = {
  muted: '静音', needsPermission: '需要审批或回复', taskComplete: '任务完成', couldNotFinish: '任务未能完成',
} as const;
type Stale = (typeof staleChoices)[number];
export function BotNoticeFields({ value, onChange, stale, onStale }: {
  value: BotNotifications; onChange(next: BotNotifications): void; stale: Stale; onStale(next: Stale): void;
}) {
  return <>
    <div className={css.fields}>
      <label>事项闲置多久后标为过期
        <select aria-label="事项过期时间" value={String(stale)}
          onChange={event => onStale(staleChoices.find(choice => String(choice) === event.target.value) ?? 5)}>
          {staleChoices.map(days => <option key={days} value={String(days)}>{days === 'never' ? '永不' : days + ' 天'}</option>)}
        </select>
      </label>
    </div>
    <details className={css.noticeFields}>
      <summary>系统通知 · {value.muted ? '已静音' : Object.values(value).filter(Boolean).length + ' 项开启'}</summary>
      <p className={css.hint}>用于桌面和已开启后台提醒的安卓应用。静音后仍会显示未读标记。</p>
      {(Object.keys(notices) as (keyof BotNotifications)[]).map(key =>
        <label key={key} className={css.schedule}>
          <input type="checkbox" checked={value[key]} disabled={key !== 'muted' && value.muted}
            onChange={event => onChange({ ...value, [key]: event.target.checked })} />
          {notices[key]}
        </label>)}
    </details>
  </>;
}
