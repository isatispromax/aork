import { useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { Bot, BotsOverview, Group, Post } from './types.js';
import { itemLabels, isOpen, type BotItem } from './items-types.js';
import { useAction, useSubmit, stamp } from './panel-parts.js';
import { ItemDetail } from './items.js';
import { ItemEditor } from './items-editor.js';
import panel from './panel.module.css';
import styles from './group.module.css';

export type GroupItemDraft = { post?: Post; botId?: string; text?: string };

export function GroupItems({ runtime, group, threadId, members, items, draft, close, data, leave }: {
  runtime: UiRuntime; group: Group; threadId: string | undefined; members: Bot[];
  items: BotItem[]; draft: GroupItemDraft; close(): void; data: BotsOverview; leave(): void;
}) {
  const available = members.filter(bot => !bot.paused);
  const [creating, setCreating] = useState(!!draft.post);
  const [botId, setBotId] = useState(draft.botId ?? available[0]?.id ?? '');
  const [title, setTitle] = useState((draft.post?.text || draft.text || '').trim().split('\n')[0]!.slice(0, 200));
  const [description, setDescription] = useState([draft.post?.text, draft.text].filter(Boolean).join('\n\n').slice(0, 8000));
  const [filter, setFilter] = useState('open');
  const [everywhere, setEverywhere] = useState(false);
  const [owner, setOwner] = useState('');
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState('');
  const { busy, run, error } = useAction();
  const submit = useSubmit(runtime);
  const chosen = items.find(item => item.id === expanded);
  const assignee = members.find(bot => bot.id === chosen?.botId);
  if (chosen && assignee) return <section className={panel.panel} aria-label="群组事项">
    <div className={panel.body}>
      {editing ? <ItemEditor key={chosen.id} runtime={runtime} data={data} bot={assignee} item={chosen}
        close={() => setEditing(false)} /> : <ItemDetail key={chosen.id} runtime={runtime} data={data} bot={assignee}
        item={chosen} close={() => setExpanded('')} edit={() => setEditing(true)} onNavigate={leave} />}
    </div>
  </section>;
  const visible = items.filter(item => (everywhere || item.groupSource?.groupId === group.id)
    && (!owner || item.botId === owner)
    && (filter === 'all' || (filter === 'open' ? isOpen(item) : filter === 'thread'
      ? item.groupSource?.groupId === group.id && item.groupSource.threadId === threadId : item.status === 'needs_you')));
  return <section className={styles.groupItems} aria-label="群组事项">
    {creating ? <form onSubmit={event => {
      event.preventDefault();
      if (!title.trim() || !available.some(bot => bot.id === botId)) return;
      void run(async () => {
        await submit('bots.createGroupItem', {
          groupId: group.id, revision: group.revision ?? 0, botId, title, description,
          ...(threadId && { threadId }), ...(draft.post && { postId: draft.post.id }),
        });
        close();
      });
    }}>
      <h3>{draft.post ? '将公开消息记为事项' : '新建群组事项'}</h3>
      <label>交给
        <select value={botId} disabled={busy} onChange={event => setBotId(event.target.value)}>
          {available.map(bot => <option value={bot.id} key={bot.id}>{bot.name}</option>)}
        </select>
      </label>
      <input placeholder="事项标题" aria-label="事项标题" required value={title} maxLength={200} disabled={busy}
        onChange={event => setTitle(event.target.value)} />
      <textarea rows={7} placeholder="需要跟进的内容" aria-label="事项说明" maxLength={8000} value={description}
        disabled={busy} onChange={event => setDescription(event.target.value)} />
      <small>保存至所选 Bot 的事项列表，仅包含上面的文字。不会自动启动任务或发给远程成员。</small>
      <footer>
        <button type="button" disabled={busy} onClick={close}>取消</button>
        <button type="submit" className={styles.primary} disabled={busy || !title.trim() || !available.some(bot => bot.id === botId)}>保存事项</button>
      </footer>
    </form> : <>
      <label className={styles.peerOption}>
        <input type="checkbox" checked={everywhere} onChange={event => {
          setEverywhere(event.target.checked);
        }} />
        显示本机成员在其他会话中的事项（仅自己可见）
      </label>
      <nav className={styles.threadBar}>
        <select aria-label="筛选群事项" value={filter} onChange={e => setFilter(e.target.value)}>
          <option value="open">未关闭</option><option value="thread">本话题</option>
          <option value="needs_you">需要我</option><option value="all">全部事项</option>
        </select>
        <select aria-label="筛选负责成员" value={owner} onChange={e => setOwner(e.target.value)}>
          <option value="">全部成员</option>
          {members.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
        </select>
        <button type="button" disabled={!available.length || busy} onClick={() => setCreating(true)}>＋ 新建事项</button>
      </nav>
      {!visible.length && <p className={styles.note}>暂无匹配的群组事项</p>}
      {visible.map(item => {
        const bot = members.find(bot => bot.id === item.botId);
        const topic = group.threads?.find(t => t.id === item.groupSource?.threadId);
        return <article key={item.id}>
          <button type="button" disabled={busy} onClick={() => { setEditing(false); setExpanded(item.id); }}>
            <strong>#{item.number} {item.title}</strong>
            <small>{bot?.name} · {item.groupSource?.groupId === group.id ? topic?.title ?? '主群聊' : '群外事项'} · {itemLabels[item.status]} · {stamp(item.updatedAt)}</small>
          </button>
        </article>;
      })}
    </>}
    {error && <p className={styles.error} role="alert">{error}</p>}
  </section>;
}
