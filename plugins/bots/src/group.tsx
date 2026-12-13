import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { UiRuntime } from '@aork/sdk/client';
import { SESSION_REPLY_BODY, type SessionReplyBodyContext } from '@aork/contracts/session';
import { openSessionAtEnd, openWorkbenchItem } from '@aork/contracts/workbench';
import { useBots, usePosts } from './data.js';
import { addresses } from './addressing.js';
import { GroupInput } from './group-input.js';
import { stamp, useAction, usePending, useSubmit } from './panel-parts.js';
import { BotAvatar } from './setup-avatar.js';
import type { Bot, Group, Job, Post } from './types.js';
import styles from './group.module.css';

interface Props {
  runtime: UiRuntime;
  groupId?: string | undefined;
  close(): void;
}

const states: Record<Job['status'], string> = {
  pending: '排队中', starting: '正在启动', running: '正在处理', completed: '已完成', failed: '执行失败', cancelled: '已取消',
};
const toggle = (ids: string[], id: string) => ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id];

function Faces({ bots }: { bots: Bot[] }) {
  return <span className={styles.faces} aria-hidden>{bots.slice(0, 3).map(bot =>
    <span key={bot.id}><BotAvatar avatar={bot.avatar} size={24} /></span>)}</span>;
}

function GroupEditor({ group, bots, busy, save, remove, cancel }: {
  group: Group | undefined; bots: Bot[]; busy: boolean;
  save(name: string, memberIds: string[]): void; remove(): void; cancel(): void;
}) {
  const [name, setName] = useState(group?.name ?? '');
  const [selected, setSelected] = useState(group?.memberIds ?? []);
  const [filter, setFilter] = useState('');
  const [confirm, setConfirm] = useState(false);
  const members = selected.flatMap(id => bots.filter(bot => bot.id === id));
  const options = bots.filter(bot => bot.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const suggestion = members.map(bot => bot.name).join('、').slice(0, 60);
  const title = name.trim() || (group ? '' : suggestion);
  return <form className={styles.editor} onSubmit={event => {
    event.preventDefault();
    if (!busy && !confirm && title && members.length >= 2 && members.length <= 8) save(title, members.map(bot => bot.id));
  }}>
    <div className={styles.identity}>
      {members.length > 0 && <Faces bots={members} />}
      <input autoFocus aria-label="群组名称" maxLength={60} value={name} disabled={busy || confirm} placeholder={suggestion || '群组名称'}
        onChange={event => setName(event.target.value)} />
    </div>
    <div className={styles.caption}><span>选择 2 至 8 个 Bot</span><span>{members.length} / 8</span></div>
    {(bots.length > 6 || filter) && <input type="search" aria-label="搜索成员" placeholder="搜索成员" value={filter}
      disabled={busy || confirm} onChange={event => setFilter(event.target.value)} />}
    <div className={styles.roster} role="group" aria-label="群组成员">
      {options.map(bot => <label key={bot.id}>
        <BotAvatar avatar={bot.avatar} size={34} />
        <span className={styles.bio}><strong>{bot.name}</strong><small>{bot.purpose || bot.providerId}</small></span>
        {bot.paused && <small>已暂停</small>}
        <input type="checkbox" checked={selected.includes(bot.id)} aria-label={bot.name}
          disabled={busy || confirm || (members.length >= 8 && !selected.includes(bot.id))}
          onChange={() => setSelected(toggle(selected, bot.id))} />
      </label>)}
      {!options.length && <p>{filter ? '没有匹配的 Bot' : '请先创建至少两个 Bot。'}</p>}
    </div>
    {confirm && <p className={styles.warning} role="alert">确定删除“{group?.name}”吗？群聊记录将被移除，尚未发送的任务会取消。已有会话保留，已开始的工作会继续运行。</p>}
    <footer>
      {group && !confirm && <button type="button" className={styles.remove} disabled={busy} onClick={() => setConfirm(true)}>删除群组</button>}
      <button type="button" disabled={busy} onClick={() => confirm ? setConfirm(false) : cancel()}>取消</button>
      {confirm ? <button type="button" className={styles.danger} disabled={busy} onClick={remove}>确认删除</button>
        : <button type="submit" className={styles.primary} disabled={busy || !title || members.length < 2}>{group ? '保存' : '创建群组'}</button>}
    </footer>
  </form>;
}

function Transcript({ runtime, posts, bots, close }: {
  runtime: UiRuntime; posts: Post[] | undefined; bots: Bot[]; close(): void;
}) {
  const { requests, pendingError } = usePending(runtime);
  const renderer = runtime.listExtensions(SESSION_REPLY_BODY)[0];
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const lastId = useRef<string | undefined>(undefined);
  // Markdown may grow after the posts update, for example on a streamed code block or image load.
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || !content.current) return;
    const observer = new ResizeObserver(() => {
      if (follow.current) node.scrollTop = node.scrollHeight;
    });
    observer.observe(content.current);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const node = viewport.current;
    const latest = posts?.at(-1)?.id;
    if (node && (follow.current || latest !== lastId.current)) {
      follow.current = true;
      node.scrollTop = node.scrollHeight;
    }
    lastId.current = latest;
  }, [posts, requests]);
  return <div className={styles.history} role="log" aria-label="群聊记录" ref={viewport} onScroll={event => {
    const node = event.currentTarget;
    follow.current = node.scrollHeight - node.clientHeight - node.scrollTop < 36;
  }}>
    {!posts?.length && <div className={styles.empty}>{posts ? <>
      <strong>一起处理一个任务</strong><span>选择回复成员，或在消息开头输入 @成员名。</span>
    </> : '正在加载群聊…'}</div>}
    {pendingError && <p className={styles.warning}>暂时无法查看待处理请求，请打开会话确认。</p>}
    {posts?.length === 50 && <p className={styles.note}>显示最近 50 条消息</p>}
    <div ref={content}>{posts?.map(post => <article key={post.id}>
      <time dateTime={post.createdAt}>{stamp(post.createdAt)}</time>
      <p className={styles.user}>{post.text}</p>
      {post.jobs.map(job => {
        const bot = bots.find(item => item.id === job.botId);
        const text = job.preview ?? job.reply;
        const request = requests.find(item => item.sessionId === job.sessionId);
        return <section key={job.id} className={styles.reply}>
          <div className={styles.byline}>
            <BotAvatar avatar={bot?.avatar ?? '🤖'} size={23} />
            <strong>{job.botName}</strong>
            <small>{states[job.status]}</small>
            <button type="button" onClick={() => { close(); openSessionAtEnd(job); }}>打开会话 ↗</button>
          </div>
          {request && <button type="button" className={styles.request} onClick={() => {
            close();
            openWorkbenchItem(job, request.kind === 'form' ? 'input' : 'interaction', request.id);
          }}>{request.kind === 'form' ? '补充信息' : '处理权限请求'} · {request.title}</button>}
          {text && <div className={styles.replyBody}>
            {renderer ? runtime.renderExtension(SESSION_REPLY_BODY, renderer.id, {
              text, streaming: job.status === 'running',
            } satisfies SessionReplyBodyContext) : <p className={styles.plain}>{text}</p>}
          </div>}
          {job.error && <p className={styles.warning}>{job.error}</p>}
        </section>;
      })}
    </article>)}</div>
  </div>;
}

export function GroupDialog({ runtime, groupId, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const titleId = useId();
  const [id, setId] = useState(groupId);
  const [editing, setEditing] = useState(!groupId);
  const [selected, setSelected] = useState<string[]>([]);
  const [draft, setDraft] = useState('');
  const { busy, run, error, clearError } = useAction();
  const submit = useSubmit(runtime);
  const { data, error: loadError } = useBots(runtime);
  const { posts, error: postError, refresh } = usePosts(runtime, id, data?.jobs);
  const group = data?.groups.find(item => item.id === id);
  const members = group?.memberIds.flatMap(key => data?.bots.filter(bot => bot.id === key) ?? []) ?? [];
  const active = members.filter(member => !member.paused);
  const addressesInDraft = addresses(draft, members);
  const mentioned = draft.trimStart().startsWith('@');
  const recipients = mentioned ? addressesInDraft.ids ?? [] : selected.length ? selected : active.map(bot => bot.id);
  const invalid = recipients.some(key => !active.some(bot => bot.id === key));
  const reason = !data?.enabled ? 'Bot 功能已关闭。' : !active.length ? '暂无可回复的成员，请编辑群组或恢复 Bot。'
    : invalid ? '所选成员已暂停或已移除，请重新选择。' : addressesInDraft.error;
  const blocked = busy || !group || !recipients.length || !!reason || addressesInDraft.empty || !!loadError;

  useLayoutEffect(() => {
    const node = dialog.current!;
    const before = document.activeElement;
    node.showModal();
    return () => { node.close(); if (before instanceof HTMLElement && before.isConnected) before.focus(); };
  }, []);
  useEffect(() => { if (!editing && group && !busy) composer.current?.focus(); }, [editing, group?.id, busy]);

  function back() {
    if (busy) return;
    clearError();
    if (id && editing) setEditing(false);
    else close();
  }
  function send() {
    if (blocked || !group) return;
    void run(async () => {
      await submit('bots.post', { groupId: group.id, text: draft.trim(), recipientIds: recipients });
      setDraft('');
      refresh();
    });
  }
  const problem = error || loadError || (!editing && postError);
  const ready = data && (!id || group);
  return createPortal(<dialog ref={dialog} className={styles.dialog} data-room={!editing} aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); back(); }}>
    <header>
      {!editing && <Faces bots={members} />}
      <h2 id={titleId}>{editing ? id ? '编辑群组' : '新建群组' : group?.name ?? 'Bot 群组'}</h2>
      {!editing && group && <button type="button" disabled={busy} onClick={() => { setEditing(true); clearError(); }}>编辑群组</button>}
      <button type="button" className={styles.close} disabled={busy} onClick={back} aria-label="关闭">×</button>
    </header>
    {!ready ? <p className={styles.note}>{data ? '群组不可用' : '正在加载…'}</p> : editing
      ? <GroupEditor group={group} bots={data.bots} busy={busy} cancel={back}
          save={(name, memberIds) => void run(async () => {
            const saved = await submit<Group>('bots.saveGroup', { ...(id && { id }), name, memberIds });
            setId(saved.id);
            setEditing(false);
            setSelected([]);
          })}
          remove={() => void run(async () => { await submit('bots.deleteGroup', { id }); close(); })} />
      : <>
        <Transcript runtime={runtime} posts={posts} bots={data.bots} close={close} />
        <form className={styles.composer} onSubmit={event => { event.preventDefault(); send(); }}>
          <GroupInput input={composer} draft={draft} members={members} disabled={busy || !data.enabled}
            reason={reason} change={text => { setDraft(text); clearError(); }} send={send} />
          <div className={styles.toolbar}>
            <div className={styles.targets} role="group" aria-label="回复成员">
              <button type="button" aria-pressed={!mentioned && !selected.length} disabled={busy || mentioned} onClick={() => setSelected([])}>全部</button>
              {members.map(bot => <button key={bot.id} type="button" disabled={busy || bot.paused || mentioned}
                aria-pressed={mentioned ? recipients.includes(bot.id) : selected.includes(bot.id)}
                onClick={() => setSelected(toggle(selected, bot.id))}>
                <BotAvatar avatar={bot.avatar} size={16} /><span>{bot.name}{bot.paused && '（暂停）'}</span>
              </button>)}
            </div>
            <button type="submit" className={styles.primary} disabled={blocked} title="Enter 发送，Shift + Enter 换行">发送{recipients.length > 1 && ' · ' + recipients.length}</button>
          </div>
        </form>
      </>}
    {problem && <p className={styles.error} role="alert">{problem}</p>}
  </dialog>, document.body);
}
