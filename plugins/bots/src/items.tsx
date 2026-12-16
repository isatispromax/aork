import { useEffect, useState } from 'react';
import { type UiRuntime } from '@aork/sdk/client';
import { SESSION_REPLY_BODY, type SessionReplyBodyContext } from '@aork/contracts/session';
import { openSessionAtEnd, WORKBENCH_OPEN_INSPECTOR } from '@aork/contracts/workbench';
import { withWorkbenchSelection } from '@aork/contracts/workspace';
import { uploadDeviceAttachment } from '@aork/contracts/device-attachment';
import { INPUT_LIMITS } from '@aork/contracts/input';
import { Fold, Icon, IconButton, stamp, useAction, useSubmit } from './panel-parts.js';
import { ItemEditor } from './items-editor.js';
import { itemLabels, itemStatuses, hasLinkedWork, isOpen, isSnoozed, isStale, isUnread, nextItemChange, type BotItem, type ItemEvent, type ItemLink, type ItemQuestion } from './items-types.js';
import { BotAvatar } from './setup-avatar.js';
import type { GroupAttachment } from './group-types.js';
import type { Bot, BotsOverview } from './types.js';
import css from './panel.module.css';
import styles from './items.module.css';

type Props = { runtime: UiRuntime; bot: Bot; data: BotsOverview; compact?: boolean };
const eventLabels: Record<ItemEvent['kind'], string> = {
  created: '创建事项', edited: '编辑事项', status: '更新状态', comment: '评论', answer: '回答',
  assigned: '转交', snooze: '稍后处理', dispatch: '发送任务', reply: '回复', failure: '执行异常', checkBack: '等待回查',
};
const states = { needs_you: 'waiting', waiting: 'planned', working: 'working', planned: 'planned', done: 'completed', canceled: 'cancelled' };
const priority = { needs_you: 0, working: 1, waiting: 2, planned: 3, done: 4, canceled: 4 };

function Markdown({ runtime, text }: { runtime: UiRuntime; text: string }) {
  const renderer = runtime.listExtensions(SESSION_REPLY_BODY)[0];
  return <div className={styles.markdown}>
    {renderer ? runtime.renderExtension(SESSION_REPLY_BODY, renderer.id, {
      text, streaming: false,
    } satisfies SessionReplyBodyContext) : <span className={styles.plain}>{text}</span>}
  </div>;
}

function Reference({ link: { ref, workspaceId }, onNavigate }: { link: ItemLink; onNavigate?: (() => void) | undefined }) {
  if (!workspaceId) return <a target="_blank" rel="noopener noreferrer" href={ref}>{ref} ↗</a>;
  return <button type="button" onClick={() => {
    onNavigate?.();
    const current = new URLSearchParams(location.hash.slice(1)).get('workspace');
    location.hash = withWorkbenchSelection(location.hash, {
      workspaceId, ...(current !== workspaceId && { sessionId: null }), file: ref, line: null, directory: ref.split('/').slice(0, -1).join('/'),
    });
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (new URLSearchParams(location.hash.slice(1)).get('workspace') === workspaceId)
        dispatchEvent(new CustomEvent(WORKBENCH_OPEN_INSPECTOR, { detail: { trigger: 'preview', content: ref }, cancelable: true }));
    }));
  }}>{ref} ↗</button>;
}

function Decision({ index, question }: { index: number; question: ItemQuestion }) {
  const [picked, setPicked] = useState<string[]>([]);
  const [text, setText] = useState('');
  return <fieldset className={styles.question}>
    <legend>{question.prompt}</legend>
    {question.options.map((option, i) => <label className={css.checkbox} key={option}>
      <input type={question.multi ? 'checkbox' : 'radio'} name={'pick' + index} checked={picked.includes(option)}
        onChange={e => {
          setText('');
          setPicked(!question.multi ? [option] : e.target.checked ? [...picked, option] : picked.filter(v => v !== option));
        }} />{option}{question.recommended === i && <em>推荐</em>}
    </label>)}
    <textarea aria-label={'回答 ' + (index + 1)} className={styles.short} maxLength={1500} placeholder="也可以直接输入回答" value={text}
      onChange={e => { setPicked([]); setText(e.target.value); }} />
    <input type="hidden" name="answer" value={text.trim() || picked.join('、')} />
  </fieldset>;
}

function localHour() {
  const then = new Date(Date.now() + 3600000);
  return new Date(then.getTime() - then.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function ItemDetail({ runtime, bot, data, item, close, edit, onNavigate }: Props & {
  item: BotItem; close(): void; edit(): void; onNavigate?(): void;
}) {
  const { busy, run, error, clearError } = useAction();
  const submit = useSubmit(runtime);
  const [mode, setMode] = useState<'assign' | 'snooze' | 'delete' | 'force'>();
  const [to, setTo] = useState(item.assignee);
  const [comment, setComment] = useState('');
  const [files, setFiles] = useState<GroupAttachment[]>([]);
  const [workspaceId, setWorkspaceId] = useState(bot.workspaceId);
  const sources = new Set(item.events.filter(e => e.kind === 'dispatch').map(e => e.sessionId));
  const workers = data.chats.filter(c => c.worker && (sources.has(c.worker.sourceSessionId) || item.workerSessions?.includes(c.sessionId)));
  const automations = data.automations.filter(a => item.automationIds?.includes(a.id));
  const [all, setAll] = useState(false);
  const target = { id: item.id, version: item.version };
  const chat = data.chats.find(c => c.sessionId === item.sessionId);
  const job = data.jobs.find(j => j.sessionId === item.sessionId);
  const active = job && ['pending', 'starting', 'running'].includes(job.status);
  const own = item.assignee === 'owner';
  const runnable = !own && !active && !bot.paused && isOpen(item);
  const questions = item.questions ?? [{ prompt: item.note || item.title, options: [] }];
  const snoozed = isSnoozed(item);
  function send(name: string, patch: object, done?: () => void) {
    void run(async () => { await submit('bots.' + name, { ...target, ...patch }); setMode(undefined); done?.(); });
  }
  async function attach(selected: File[]) {
    if (files.length + selected.length > INPUT_LIMITS.attachments) throw new Error('最多可选 4 个附件。');
    if (files.length && workspaceId !== bot.workspaceId) throw new Error('工作区已经更改，请重新选择附件。');
    const uploaded = await Promise.all(selected.map(file => uploadDeviceAttachment(runtime, bot.workspaceId, file,
      file.type.startsWith('image/') ? 'image' : file.type.startsWith('audio/') ? 'audio' : 'text')));
    setWorkspaceId(bot.workspaceId);
    setFiles([...files, ...uploaded]);
  }
  async function post(notify: boolean) {
    await submit('bots.commentItem', { ...target, text: comment.trim(), notify,
      ...(files.length && { workspaceId, attachments: files }) });
    setComment('');
    setFiles([]);
  }
  return <article className={styles.detail} aria-label="事项详情">
    <div className={css.line}>
      <button onClick={close} disabled={busy}>‹ 事项</button>
      <small className={css.title}>#{item.number} · {itemLabels[item.status]}</small>
      <button onClick={edit} disabled={busy}><Icon name="edit" size={14} />{isOpen(item) ? '编辑事项' : '重新开启'}</button>
    </div>
    <h3>{item.title}</h3>
    {item.description && <Markdown runtime={runtime} text={item.description} />}
    {item.doneMeans && <div><strong>完成标准</strong><p>{item.doneMeans}</p></div>}
    {item.note && <p className={styles.note}>{item.status === 'waiting' && '等待原因 · '}{item.note}</p>}
    {item.links.length > 0 && <div className={styles.refs}>{item.links.map(l => <Reference key={l.ref} link={l} onNavigate={onNavigate} />)}</div>}
    {workers.map(worker => <div key={worker.sessionId} className={styles.refs}>
      <button onClick={() => { onNavigate?.(); openSessionAtEnd(worker); }}>{worker.name} ↗</button>
      <p className={css.hint}>{data.jobs.find(j => j.sessionId === worker.sessionId)?.workerSummary ?? worker.worker?.branch}</p>
    </div>)}
    {automations.map(plan => <p key={plan.id} className={css.hint}>自动化 · {plan.name} · {plan.enabled ? '已启用' : '已暂停'}</p>)}
    <div className={styles.actions}>
      <button disabled={busy || !isOpen(item) || active} onClick={() => { setTo(item.assignee); setMode('assign'); clearError(); }}>
        {!own && <BotAvatar avatar={bot.avatar} size={16} />}负责人 · {own ? '我' : bot.name}
      </button>
      {chat && <button onClick={() => { onNavigate?.(); openSessionAtEnd(chat); }}>关联会话 ↗</button>}
      <button disabled={busy} onClick={() => send('markItem', { mark: isUnread(item) ? 'read' : 'unread' })}>
        {isUnread(item) ? '标为已读' : '标为未读'}
      </button>
      {isOpen(item) && item.clearedVersion !== item.version && <button disabled={busy}
        title="隐藏待办提醒，有新进展时重新显示" onClick={() => send('markItem', { mark: 'clear' })}>清除提醒</button>}
      {isOpen(item) && !own && <button disabled={!runnable || busy} onClick={() => send('runItem', {})}>
        <Icon name="run" size={13} />{active ? '执行中' : bot.paused ? '已暂停' : '交给 Bot 执行'}
      </button>}
      {isOpen(item) ? <>
        <button disabled={busy} onClick={() => snoozed ? send('snoozeItem', { until: null }) : setMode('snooze')}>
          <Icon name="clock" size={14} />{snoozed ? '取消稍后处理 · ' + stamp(item.snoozedUntil!) : '稍后处理'}
        </button>
        {hasLinkedWork(item, data) ? <button disabled={busy} onClick={() => setMode('force')}>强制关闭</button>
          : <button disabled={busy || active} onClick={() => send('updateItem', { status: 'done' })}><Icon name="check" size={14} />完成事项</button>}
      </> : <button disabled={busy} onClick={() => setMode('delete')}>删除事项</button>}
    </div>
    {mode && <form className={css.editor} onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      if (mode === 'assign') send('assignItem', { assignee: to, note: String(form.get('note')) }, () => {
        if (to !== 'owner' && to !== item.botId) close();
      });
      else if (mode === 'force') send('updateItem', { status: 'done', forceReason: String(form.get('reason')) });
      else if (mode === 'delete') send('deleteItem', {}, close);
      else send('snoozeItem', { until: new Date(String(form.get('until'))).toISOString() });
    }}>
      {mode === 'assign' ? <>
        <label>新负责人<select value={to} onChange={e => setTo(e.target.value)}>
          <option value="owner">我</option>
          {data.bots.map(b => <option key={b.id} value={b.id} disabled={b.paused}>{b.name}{b.paused && '（已暂停）'}</option>)}
        </select></label>
        <label>交接说明<input name="note" maxLength={2000} /></label>
        <p className={css.hint}>{to === 'owner' ? '事项保留在当前 Bot 下，不启动新会话。' : '转交后将唤醒所选 Bot，向它提供事项内容、链接及近期评论。'}</p>
      </> : mode === 'force' ? <>
        <p>还有关联任务或启用的自动化。强制关闭会将事项标为完成，关联任务和自动化会继续运行。</p>
        <label>关闭原因<input name="reason" required maxLength={500} /></label>
      </> : mode === 'delete' ? <p>确认删除事项 #{item.number} 及评论？关联会话将保留。</p> :
        <label>再次显示时间<input type="datetime-local" name="until" defaultValue={localHour()} required /></label>}
      <div className={css.actions}>
        <button type="button" disabled={busy} onClick={() => setMode(undefined)}>取消</button>
        <button className={mode === 'delete' || mode === 'force' ? css.danger : css.primary} disabled={busy || (mode === 'assign' && to === item.assignee)}>
          {mode === 'assign' ? '确认转交' : mode === 'delete' ? '确认删除' : mode === 'force' ? '确认强制关闭' : '确定'}
        </button>
      </div>
    </form>}
    {item.status === 'needs_you' && <form className={css.editor} key={JSON.stringify(questions)} onSubmit={event => {
      event.preventDefault();
      const answers = new FormData(event.currentTarget).getAll('answer').map(String);
      if (answers.some(a => !a)) return void run(async () => { throw new Error('请回答所有问题。'); });
      send('answerItem', { answers });
    }}>
      {questions.map((q, i) => <Decision key={i} index={i} question={q} />)}
      <div className={css.actions}><button className={css.primary} disabled={busy || !own && !runnable}>
        {own ? '保存回答' : '回答并继续执行'}</button></div>
    </form>}
    {error && <p role="alert" className={css.error}>{error}</p>}
    <form className={css.editor} onSubmit={event => { event.preventDefault(); void run(() => post(files.length > 0)); }}>
      <label>评论<textarea className={styles.short} required value={comment} disabled={busy} maxLength={8000} rows={2}
        placeholder="补充说明或进度，支持 Markdown" onChange={event => setComment(event.target.value)} /></label>
      {files.length > 0 && <div>{files.map((file, i) => <button key={i} type="button" disabled={busy}
        onClick={() => setFiles(files.filter((_, n) => n !== i))}>{file.filename} ×</button>)}</div>}
      <div className={css.actions}>
        {runnable && <label className={styles.file}>附件
          <input type="file" aria-label="添加评论附件" multiple disabled={busy} accept="image/*,audio/*,text/*,.md,.json,.log"
            onChange={e => {
              const selected = Array.from(e.target.files ?? []);
              e.target.value = '';
              if (selected.length) void run(() => attach(selected));
            }} />
        </label>}
        {!files.length && <button disabled={busy || !comment.trim()}>仅评论</button>}
        {(runnable || files.length > 0) && <button type="button" className={css.primary} disabled={busy || !runnable || !comment.trim()}
          onClick={() => void run(() => post(true))}>评论并通知</button>}
      </div>
      {files.length > 0 && <p className={css.hint}>附件随评论发送，仅在本次关联会话中保留。</p>}
    </form>
    <strong>活动记录</strong>
    {(all ? item.events : item.events.slice(-10)).toReversed().map((entry, i) => {
      const session = entry.sessionId && data.chats.find(c => c.sessionId === entry.sessionId);
      return <div key={item.events.length - i} className={styles.event}>
        <div className={css.line}><span className={css.title}>{entry.actor} · {eventLabels[entry.kind]}{entry.status && ' · ' + itemLabels[entry.status]}</span>
          <time dateTime={entry.at}>{stamp(entry.at)}</time></div>
        {entry.kind === 'snooze' ? <p>{entry.text ? stamp(entry.text) : '已取消'}</p> : entry.text &&
          <Markdown runtime={runtime} text={entry.text} />}
        {entry.attachments && <p className={css.hint}>附件 · {entry.attachments.map(a => a.filename).join('、')}</p>}
        {session && <button onClick={() => { onNavigate?.(); openSessionAtEnd(session); }}>打开会话 ↗</button>}
      </div>;
    })}
    {!all && item.events.length > 10 && <button onClick={() => setAll(true)}>显示全部 {item.events.length} 条记录</button>}
  </article>;
}

export function Items(props: Props) {
  const { bot, runtime, data, compact } = props;
  const [selected, select] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [filter, setFilter] = useState('open');
  const [query, setQuery] = useState('');
  const [more, setMore] = useState(false);
  const [now, setNow] = useState(Date.now);
  const items = data.items?.filter(i => i.botId === bot.id) ?? [];
  const item = items.find(i => i.id === selected);
  const next = nextItemChange(items, bot.itemsStale, now);
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timeout = setTimeout(() => setNow(Date.now()), Math.max(0, Math.min(2147483647, next - Date.now())));
    return () => clearTimeout(timeout);
  }, [next, now]);
  if (selected && !item) return <button onClick={() => { select(undefined); setEditing(false); }}>‹ 返回事项列表</button>;
  if (editing) return <ItemEditor runtime={runtime} bot={bot} data={data} item={item}
    close={id => { select(id); setEditing(false); }} />;
  if (item) return <ItemDetail key={item.id} {...props} item={item} close={() => select(undefined)} edit={() => setEditing(true)} />;
  const needle = query.trim().toLowerCase();
  const filtered = items.filter(i => {
    if (needle && !['#' + i.number, i.title, i.description, i.note, i.doneMeans, ...i.links.map(l => l.ref),
      ...i.events.map(e => e.text)].some(value => value?.toLowerCase().includes(needle))) return false;
    switch (filter) {
      case 'all': return true;
      case 'open': return isOpen(i) && !isSnoozed(i, now) && !isStale(i, bot.itemsStale, data, now)
        && (!compact || i.clearedVersion !== i.version);
      case 'unread': return isUnread(i);
      case 'stale': return isStale(i, bot.itemsStale, data, now);
      case 'mine': return i.assignee === 'owner';
      case 'closed': return !isOpen(i);
      case 'snoozed': return isSnoozed(i, now);
      default: return i.status === filter;
    }
  }).sort((a, b) => priority[a.status] - priority[b.status] || b.updatedAt.localeCompare(a.updatedAt));
  const add = <IconButton icon="plus" label="新建事项" onClick={() => setEditing(true)} />;
  const rows = <>
    {(compact && !more ? filtered.slice(0, 6) : filtered).map(i => <button className={css.row} key={i.id} onClick={() => select(i.id)}>
      <span className={css.indicator} data-state={states[i.status]}>{i.status === 'done' && <Icon name="check" size={10} />}</span>
      <span className={css.title} title={i.title}>#{i.number} {i.title}{i.note && <small>{i.note}</small>}</span>
      <small>{isUnread(i) && '未读 · '}{i.assignee === 'owner' && '我 · '}
        {isSnoozed(i, now) ? '稍后处理' : isStale(i, bot.itemsStale, data, now) ? '长期未更新' : itemLabels[i.status]}</small>
    </button>)}
    {compact && !more && filtered.length > 6 && <button className={css.more} onClick={() => setMore(true)}>显示其余 {filtered.length - 6} 项</button>}
    {!filtered.length && <button className={css.empty} onClick={() => setEditing(true)}>
      {compact || !items.length ? '添加要跟进的事项' : '暂无匹配的事项，点击新建'}</button>}
  </>;
  if (compact) return <Fold title="待办事项" count={filtered.length} action={add}>{rows}</Fold>;
  return <section className={css.fold} aria-label="事项列表">
    <div className={css.editor}>
      <div className={css.line}>
        <select aria-label="筛选事项" value={filter} onChange={event => setFilter(event.target.value)}>
          <option value="open">未关闭</option><option value="mine">分配给我</option><option value="snoozed">稍后处理</option>
          <option value="stale">长期未更新</option><option value="unread">未读</option>
          <option value="closed">已关闭</option><option value="all">全部事项</option>
          {itemStatuses.map(s => <option key={s} value={s}>{itemLabels[s]}</option>)}
        </select>
        {add}
      </div>
      <input type="search" aria-label="搜索事项" placeholder="搜索标题、评论或链接" value={query} onChange={e => setQuery(e.target.value)} />
    </div>
    {rows}
  </section>;
}
