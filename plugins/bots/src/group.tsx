import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { UiRuntime } from '@aork/sdk/client';
import { INPUT_LIMITS } from '@aork/contracts/input';
import { uploadDeviceAttachment } from '@aork/contracts/device-attachment';
import { useBots } from './data.js';
import { activeJob, usePosts } from './group-data.js';
import { Approval, Transcript } from './group-transcript.js';
import type { GroupAttachment, GroupMember, GroupThread, GroupPreview } from './group-types.js';
import { addresses } from './addressing.js';
import { GroupItems, type GroupItemDraft } from './group-items.js';
import { isOpen } from './items-types.js';
import { GroupInput } from './group-input.js';
import { useAction, usePending, useSubmit } from './panel-parts.js';
import { BotAvatar } from './setup-avatar.js';
import type { Group, Post } from './types.js';
import styles from './group.module.css';

interface Props {
  runtime: UiRuntime;
  groupId?: string | undefined;
  close(): void;
}

const toggle = (ids: string[], id: string) => ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id];

function Faces({ bots }: { bots: GroupMember[] }) {
  return <span className={styles.faces} aria-hidden>{bots.slice(0, 3).map(bot =>
    <span key={bot.id}><BotAvatar avatar={bot.avatar} look={bot} size={24} /></span>)}</span>;
}

function GroupEditor({ group, bots, busy, save, remove, cancel }: {
  group: Group | undefined; bots: GroupMember[]; busy: boolean;
  save(group: Omit<Group, 'id'>): void; remove(): void; cancel(): void;
}) {
  const [name, setName] = useState(group?.name ?? '');
  const [selected, setSelected] = useState(group?.memberIds ?? []);
  const [choice, setReplyMode] = useState(group?.replyMode ?? (group ? 'all' : undefined));
  const [peerRequests, setPeerRequests] = useState(group?.peerRequests ?? false);
  const [revision] = useState(group?.revision ?? 0);
  const [filter, setFilter] = useState('');
  const [confirm, setConfirm] = useState(false);
  const members = selected.flatMap(id => bots.filter(bot => bot.id === id));
  const locals = members.filter(bot => 'workspaceId' in bot);
  const options = bots.filter(bot => bot.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const replyMode = choice && (choice === 'all' || choice === 'mentions' || locals.some(bot => bot.id === choice))
    ? choice : choice ? 'mentions' : locals[0]?.id ?? 'mentions';
  const minimum = group ? 1 : 2;
  const suggestion = (members.length > 3 ? members.slice(0, 2).map(bot => bot.name).join('、') + ' 等 ' + members.length + ' 人'
    : members.map(bot => bot.name).join('、')).slice(0, 64).replace(/[\uD800-\uDBFF]$/, '');
  const title = name.trim() || (group ? '' : suggestion);
  return <form className={styles.editor} onSubmit={event => {
    event.preventDefault();
    if (!busy && !confirm && title && locals.length && members.length >= minimum && members.length <= 32)
      save({ name: title, memberIds: members.map(bot => bot.id), replyMode, peerRequests, revision });
  }}>
    <div className={styles.identity}>
      {members.length > 0 && <Faces bots={members} />}
      <input autoFocus aria-label="群组名称" maxLength={64} value={name} disabled={busy || confirm} placeholder={suggestion || '群组名称'}
        onChange={event => setName(event.target.value)} />
    </div>
    <div className={styles.caption}><span>选择 {minimum} 至 32 个 Bot</span><span>{members.length} / 32</span></div>
    {(bots.length > 6 || filter) && <input type="search" aria-label="搜索成员" placeholder="搜索成员" value={filter}
      disabled={busy || confirm} onChange={event => setFilter(event.target.value)} />}
    <div className={styles.roster} role="group" aria-label="群组成员">
      {options.map(bot => <label key={bot.id}>
        <BotAvatar avatar={bot.avatar} look={bot} size={34} />
        <span className={styles.bio}><strong>{bot.name}</strong><small>{'host' in bot ? '远程 · ' + bot.host : bot.purpose || bot.providerId}</small></span>
        {bot.paused && <small>已暂停</small>}
        <input type="checkbox" checked={selected.includes(bot.id)} aria-label={bot.name}
          disabled={busy || confirm || (members.length >= 32 && !selected.includes(bot.id))}
          onChange={() => setSelected(toggle(selected, bot.id))} />
      </label>)}
      {!options.length && <p>{filter ? '没有匹配的 Bot' : '请先创建至少两个 Bot。'}</p>}
    </div>
    <label className={styles.mode}>默认回复
      <select value={replyMode} disabled={busy || confirm} onChange={event => setReplyMode(event.target.value)}>
        <option value="all">全部可用的本机成员</option>
        <option value="mentions">仅指定成员</option>
        {locals.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
      </select>
    </label>
    <label className={styles.peerOption}>
      <input type="checkbox" checked={peerRequests} disabled={busy || confirm} onChange={event => setPeerRequests(event.target.checked)} />
      允许 Bot 在回复开头用 @成员名 请求协作
    </label>
    <small>每条消息每位成员最多执行一次。协作成员会看到这条消息和公开回复，附件仅发给原收件人。</small>
    {members.some(bot => 'host' in bot) && <small>群组至少需要一位本机成员。远程 Bot 只接收明确 @ 它的问题和你确认的公开对话，不参与自动接力。</small>}
    {group?.homeDirectory && <small className={styles.remoteNotice}>群组目录 · {group.homeDirectory}</small>}
    {confirm && <p className={styles.warning} role="alert">确定删除“{group?.name}”吗？群聊记录将被移除，尚未发送的任务会取消。{group?.workspaceId ? '请先停止运行中的成员。群目录文件会保留。' : '已有会话保留，已开始的工作会继续运行。'}</p>}
    <footer>
      {group && !confirm && <button type="button" className={styles.remove} disabled={busy} onClick={() => setConfirm(true)}>删除群组</button>}
      <button type="button" disabled={busy} onClick={() => confirm ? setConfirm(false) : cancel()}>取消</button>
      {confirm ? <button type="button" className={styles.danger} disabled={busy} onClick={remove}>确认删除</button>
        : <button type="submit" className={styles.primary} disabled={busy || !title || !locals.length || members.length < minimum}>{group ? '保存' : '创建群组'}</button>}
    </footer>
  </form>;
}

type Draft = {
  text: string;
  queueFollowUps?: boolean | undefined;
  selected?: string[] | undefined;
  quote?: { id: string; excerpt: string } | undefined;
  files?: GroupAttachment[] | undefined;
  workspaceId?: string | undefined;
};

export function GroupDialog({ runtime, groupId, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const [id, setId] = useState(groupId);
  const [editing, setEditing] = useState(!groupId);
  const [threadId, setThreadId] = useState<string>();
  const [threadForm, setThreadForm] = useState<{ id?: string; title: string }>();
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [itemPanel, setItemPanel] = useState<GroupItemDraft>();
  const [approvalPanel, setApprovalPanel] = useState(false);
  const { requests, pendingError } = usePending(runtime);
  const [query, setQuery] = useState('');
  const [includeHistory, setIncludeHistory] = useState(true);
  const [review, setReview] = useState<GroupPreview & { key: string }>();
  const [pages, setPages] = useState<string[]>([]);
  const { busy, run, error, clearError } = useAction();
  const submit = useSubmit(runtime);
  const { data, error: loadError } = useBots(runtime);
  const group = data?.groups.find(item => item.id === id);
  const { posts, older, error: postError, refresh } = usePosts(runtime, id, data?.jobs, threadId, query, pages.at(-1), group?.lastRemotePostId);
  const thread = group?.threads?.find(item => item.id === threadId);
  const draftKey = threadId ?? 'main';
  const draft = drafts[draftKey] ?? { text: '' };
  function update(patch: Partial<Draft>) {
    setReview(undefined);
    setDrafts(current => ({ ...current, [draftKey]: { text: '', ...current[draftKey], ...patch } }));
    clearError();
  }
  const available: GroupMember[] = [...data?.bots ?? [], ...data?.remotes ?? []];
  const members = group?.memberIds.flatMap(key => available.filter(bot => bot.id === key)) ?? [];
  const locals = members.filter(member => 'workspaceId' in member);
  const active = locals.filter(member => !member.paused);
  const items = data?.items?.filter(item => locals.some(bot => bot.id === item.botId)) ?? [];
  const approvals = requests.flatMap(request => {
    const job = data?.jobs.find(job => job.groupId === id && job.sessionId === request.sessionId && job.status === 'running');
    return job ? [{ job, request }] : [];
  });
  const paired = members.filter(member => 'host' in member);
  const addressesInDraft = addresses(draft.text, members);
  const mentioned = draft.text.trimStart().startsWith('@');
  const defaults = !group?.replyMode || group.replyMode === 'all' ? active.map(bot => bot.id)
    : group.replyMode === 'mentions' ? [] : [group.replyMode];
  const recipients = mentioned ? addressesInDraft.ids ?? [] : draft.selected ?? defaults;
  const invalid = recipients.some(key => !members.some(bot => bot.id === key && !bot.paused && (mentioned || 'workspaceId' in bot)));
  const remoteSelected = paired.some(bot => recipients.includes(bot.id));
  const workspaceIds = new Set(active.filter(bot => recipients.includes(bot.id)).map(bot => bot.workspaceId));
  const workspaceId = workspaceIds.size ? (group?.workspaceId ?? (workspaceIds.size === 1 ? [...workspaceIds][0] : undefined)) : undefined;
  const attachments = draft.files ?? [];
  const reason = !data?.enabled ? 'Bot 功能已关闭。' : !locals.length ? '请编辑群组，添加至少一位本机成员。'
    : !active.length && !paired.some(member => !member.paused) ? '暂无可回复的成员，请编辑群组或恢复 Bot。'
    : invalid ? '所选成员已暂停或已移除，请重新选择。'
    : attachments.length && remoteSelected && !workspaceIds.size ? '附件只能发给本机成员，请同时选择一位本机成员或移除附件。'
    : attachments.length && draft.workspaceId !== workspaceId ? '附件只能发送给原工作区的成员，请调整收件人或移除附件。'
    : addressesInDraft.error || (!recipients.length && !mentioned ? '请指定回复成员。' : undefined);
  const blocked = busy || !group || !recipients.length || !!reason || (addressesInDraft.empty && !attachments.length) || !!loadError;
  const payload = {
    groupId: group?.id, ...(threadId && { threadId }), text: draft.text.trim(), recipientIds: recipients,
    ...(draft.queueFollowUps !== undefined && { queueFollowUps: draft.queueFollowUps }),
    revision: group?.revision ?? 0, ...(draft.quote && { replyToId: draft.quote.id }),
    ...(attachments.length && { attachments, workspaceId }), ...(remoteSelected && { includeHistory }),
  };
  const reviewKey = JSON.stringify(payload);
  const reviewed = review?.key === reviewKey && remoteSelected ? review : undefined;
  const running = posts?.some(post => post.jobs.some(activeJob))
    || data?.jobs.some(job => job.groupId === id && job.threadId === threadId && activeJob(job));

  useLayoutEffect(() => {
    const node = dialog.current!;
    const before = document.activeElement;
    node.showModal();
    return () => { node.close(); if (before instanceof HTMLElement && before.isConnected) before.focus(); };
  }, []);
  useEffect(() => { if (!editing && group && !busy && !threadForm) composer.current?.focus(); }, [editing, group?.id, busy, threadId, threadForm]);

  function back() {
    if (busy) return;
    clearError();
    if (itemPanel) setItemPanel(undefined);
    else if (approvalPanel) setApprovalPanel(false);
    else if (reviewed) setReview(undefined);
    else if (threadForm) setThreadForm(undefined);
    else if (id && editing) setEditing(false);
    else close();
  }
  function switchRoom(next?: string) {
    setReview(undefined);
    setQuery('');
    setPages([]);
    setThreadId(next);
    setThreadForm(undefined);
    clearError();
  }
  function quote(post: Post, botId?: string) {
    const excerpt = post.text || post.attachments?.map(a => a.filename).join('、') || '附件';
    update({ quote: { id: post.id, excerpt: excerpt.slice(0, 160) }, ...(botId && { selected: [botId] }) });
    composer.current?.focus();
  }
  function attach(file?: File) {
    if (!workspaceId || !file || busy || attachments.length >= INPUT_LIMITS.attachments) return;
    void run(async () => {
      const item = await uploadDeviceAttachment(runtime, workspaceId, file, file.type.startsWith('image/') ? 'image' : 'text');
      update({ files: [...attachments, item], workspaceId });
    });
  }
  function send(confirm = false) {
    if (blocked || !group) return;
    void run(async () => {
      if (remoteSelected && (!confirm || !reviewed)) {
        const preview = await runtime.command<GroupPreview>('bots.previewGroupPost', payload, crypto.randomUUID());
        setReview({ ...preview, key: reviewKey });
        return;
      }
      try {
        await submit('bots.post', { ...payload, ...(reviewed && { remoteDigest: reviewed.digest }) });
      } catch (error) {
        setReview(undefined);
        throw error;
      }
      update({ text: '', quote: undefined, files: [], workspaceId: undefined, queueFollowUps: undefined });
      setQuery('');
      setPages([]);
      refresh();
    });
  }
  function stop(botId?: string) {
    if (!group || busy) return;
    void run(async () => {
      await submit('bots.stopGroup', {
        groupId: group.id, ...(threadId && { threadId }), ...(botId && { botId }),
      });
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
      {!editing && group && (itemPanel || approvalPanel ? <button type="button" onClick={back}>返回群聊</button> : <>
        {running && <button className={styles.stop} type="button" disabled={busy} onClick={() => stop()}>停止全部</button>}
        <button type="button" disabled={busy} onClick={() => { setItemPanel({}); setReview(undefined); }}>事项 · {items.filter(item => item.groupSource?.groupId === id && isOpen(item)).length}</button>
        <button type="button" disabled={busy} onClick={() => { setEditing(true); setThreadForm(undefined); setReview(undefined); clearError(); }}>编辑群组</button>
      </>)}
      <button type="button" className={styles.close} disabled={busy} onClick={itemPanel || approvalPanel ? close : back} aria-label="关闭">×</button>
    </header>
    {!ready ? <p className={styles.note}>{data ? '群组不可用' : '正在加载…'}</p> : editing
      ? <GroupEditor group={group} bots={available} busy={busy} cancel={back}
          save={spec => void run(async () => {
            const saved = await submit<Group>('bots.saveGroup', { ...(id && { id }), ...spec });
            setId(saved.id);
            setEditing(false);
            update({ selected: undefined });
          })}
          remove={() => void run(async () => { await submit('bots.deleteGroup', { id }); close(); })} />
      : itemPanel && group ? <GroupItems runtime={runtime} data={data} leave={close} group={group} members={locals} items={items}
          threadId={threadId} draft={itemPanel} close={() => setItemPanel(undefined)} />
      : approvalPanel ? <section className={styles.groupItems} aria-label="群内待处理请求">
          {!approvals.length && <p className={styles.note}>当前群组的请求已处理</p>}
          {approvals.map(({ job, request }) => <article key={request.id}>
            <strong>{locals.find(bot => bot.id === job.botId)?.name} · {group?.threads?.find(t => t.id === job.threadId)?.title ?? '主群聊'}</strong>
            <Approval runtime={runtime} job={job} request={request} close={close} />
          </article>)}
        </section>
      : <>
        {approvals.length > 0 && <button type="button" className={styles.pending} disabled={busy} onClick={() => {
          setReview(undefined); setApprovalPanel(true);
        }}>查看群内待处理请求 · {approvals.length}</button>}
        {threadForm ? <form className={styles.threadBar} onSubmit={event => {
          event.preventDefault();
          if (!busy && (!threadForm.id || threadForm.title.trim())) void run(async () => {
            const next = await submit<GroupThread>('bots.saveThread', { groupId: id, ...(threadForm.title.trim() && threadForm) });
            switchRoom(next.id);
          });
        }}>
          <input autoFocus aria-label="话题名称" placeholder={threadForm.id ? "输入话题名称" : "留空用首条消息命名"} maxLength={80} value={threadForm.title}
            disabled={busy} onChange={event => setThreadForm({ ...threadForm, title: event.target.value })} />
          <button type="button" onClick={back} disabled={busy}>取消</button>
          <button type="submit" className={styles.primary} disabled={busy || (!!threadForm.id && !threadForm.title.trim())}>保存话题</button>
        </form> : <nav className={styles.threadBar} aria-label="群话题">
          <select aria-label="切换话题" value={threadId ?? ''} disabled={busy} onChange={event => switchRoom(event.target.value || undefined)}>
            <option value="">主群聊</option>
            {group?.threads?.map(item => <option value={item.id} key={item.id}>{item.title}</option>)}
          </select>
          <button type="button" disabled={busy} aria-label="新建话题" onClick={() => setThreadForm({ title: '' })}>＋ 话题</button>
          {thread && <button type="button" disabled={busy} aria-label="重命名话题"
            onClick={() => setThreadForm({ id: thread.id, title: thread.title })}>改名</button>}
          <input type="search" aria-label="搜索群聊" placeholder="搜索当前话题" value={query} maxLength={120}
            onChange={event => { setQuery(event.target.value); setPages([]); }} />
        </nav>}
        {(older || pages.length > 0) && <nav className={styles.paging} aria-label="群聊分页">
          {older && <button type="button" onClick={() => setPages([...pages, older])}>更早消息</button>}
          {pages.length > 0 && <>
            <button type="button" onClick={() => setPages(pages.slice(0, -1))}>较新消息</button>
            <button type="button" onClick={() => setPages([])}>回到最新</button>
          </>}
        </nav>}
        <Transcript runtime={runtime} posts={posts} bots={members} close={close} quote={quote} busy={busy} stop={stop} search={query}
          requests={requests} pendingError={pendingError}
          remember={(post, botId, text) => { setReview(undefined); setItemPanel({ post, botId, text }); }} />
        {reviewed ? <section className={styles.preview} aria-label="确认远程发送">
          <strong>确认远程接收方和内容</strong>
          <p>只发送下方文字。附件仅发给本机成员，停止群聊不会中断已送达的远程任务。</p>
          <div className={styles.payloads}>
            {reviewed.deliveries.map(delivery => <article key={delivery.botId}>
              <strong>@{delivery.name} · {delivery.host}</strong>
              <small>{delivery.historyCount ? '附带近期 ' + delivery.historyCount + ' 条公开消息与已完成的回复摘录' : '只发送本次问题'}</small>
              <pre>{delivery.text}</pre>
            </article>)}
          </div>
          <footer>
            <button type="button" disabled={busy} onClick={() => setReview(undefined)}>返回修改</button>
            <button type="button" className={styles.primary} disabled={!!blocked} onClick={() => send(true)}>确认发送</button>
          </footer>
        </section> : <form className={styles.composer} onSubmit={event => { event.preventDefault(); send(); }}>
          {draft.quote && <div className={styles.reference}>
            <span>回复 · {draft.quote.excerpt}</span><button type="button" aria-label="取消引用" disabled={busy} onClick={() => update({ quote: undefined })}>×</button>
          </div>}
          {attachments.map(item => <div key={item.uploadedAttachmentId} className={styles.reference}>
            <span>{item.filename}</span>
            <button type="button" disabled={busy} aria-label={'移除附件 ' + item.filename} onClick={() => update({ files: attachments.filter(file => file !== item) })}>×</button>
          </div>)}
          {paired.length > 0 && <small className={styles.remoteNotice}>
            {remoteSelected ? <label className={styles.peerOption}>
              <input type="checkbox" checked={includeHistory} disabled={busy} onChange={event => setIncludeHistory(event.target.checked)} />
              附带上次提问后本话题的公开对话摘录，最多 5 条。附件不外发。
            </label> : '远程成员需单独 @ 提及，“全部”仅包含本机成员。'}
          </small>}
          <GroupInput key={draftKey} input={composer} draft={draft.text} members={members} disabled={busy || !data.enabled}
            reason={reason} change={text => update({ text })} send={send} />
          <div className={styles.replySettings}>
            <select aria-label="群聊默认回复者" title="修改后会保存至群设置" value={group?.replyMode ?? 'all'}
              disabled={busy || !group || !locals.length} onChange={event => {
                if (!group) return;
                const replyMode = event.target.value;
                void run(async () => {
                  await submit('bots.saveGroup', {
                    id: group.id, name: group.name, memberIds: group.memberIds, revision: group.revision ?? 0, replyMode,
                  });
                  update({ selected: undefined });
                });
              }}>
              {locals.map(bot => <option key={bot.id} value={bot.id}>默认 · {bot.name}</option>)}
              <option value="all">默认 · 全部本机成员</option>
              <option value="mentions">默认 · 仅指定成员</option>
            </select>
            <label title="仅本条，关闭时忙碌成员用新会话并行回答">
              <input type="checkbox" checked={draft.queueFollowUps ?? !!data.queueFollowUps} disabled={busy}
                onChange={event => update({ queueFollowUps: event.target.checked })} />
              忙时排队
            </label>
          </div>
          <div className={styles.toolbar}>
            <input ref={files} hidden type="file" aria-label="群聊附件" accept="image/*,text/*,.md,.csv,.log,.json"
              onChange={event => { attach(event.target.files?.[0]); event.target.value = ''; }} />
            <button type="button" className={styles.addFile} aria-label="添加附件" disabled={busy || !workspaceId || attachments.length >= INPUT_LIMITS.attachments}
              title={workspaceId ? '图片或文字附件，每份最多 128 KiB，共 256 KiB，上传后临时保留 1 小时' : '请先选择本机成员，旧群可重新保存以启用独立群目录'}
              onClick={() => files.current?.click()}>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden>
                <path d="m20 11-8.8 8.8a5.7 5.7 0 0 1-8-8L13.5 1.5a4 4 0 0 1 5.7 5.7l-10.4 10.4a2.1 2.1 0 0 1-3-3L15 5.5" />
              </svg>
            </button>
            <div className={styles.targets} role="group" aria-label="回复成员">
              <button type="button" aria-pressed={!mentioned && recipients.length === active.length} disabled={busy || mentioned}
                onClick={() => update({ selected: active.map(bot => bot.id) })}>全部</button>
              {locals.map(bot => <button key={bot.id} type="button" disabled={busy || bot.paused || mentioned}
                aria-pressed={recipients.includes(bot.id) && (mentioned || recipients.length !== active.length)}
                onClick={() => update({ selected: toggle(recipients.length === active.length || invalid ? [] : recipients, bot.id) })}>
                <BotAvatar avatar={bot.avatar} look={bot} size={16} /><span>{bot.name}{bot.paused && '（暂停）'}</span>
              </button>)}
              {paired.map(bot => <button type="button" key={bot.id} disabled={busy || bot.paused || recipients.includes(bot.id)}
                aria-pressed={recipients.includes(bot.id)} title={bot.host} onClick={() => {
                  const text = '@' + bot.name + ' ' + draft.text;
                  if (text.length <= 4000) update({ text });
                  composer.current?.focus();
                }}>@{bot.name} · 远程</button>)}
            </div>
            <button type="submit" className={styles.primary} disabled={!!blocked} title="Enter 发送，Shift + Enter 换行">{remoteSelected ? '预览发送' : '发送'}{recipients.length > 1 && ' · ' + recipients.length}</button>
          </div>
        </form>}
      </>}
    {problem && <p className={styles.error} role="alert">{problem}</p>}
  </dialog>, document.body);
}
