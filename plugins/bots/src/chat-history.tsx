import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { readWorkbenchSelection, withWorkbenchSelection } from '@aork/contracts/workspace';
import type { UiRuntime } from '@aork/sdk/client';
import type { Bot, Chat, Job } from './types.js';
import {
  blockedReason, chatSources, filterHistory,
  type ChatHistoryPage, type ChatState, type ChatSession, type HistoryRow,
} from './chat-history-model.js';
import { Fold, Icon, stamp, useAction, useSubmit } from './panel-parts.js';
import css from './panel.module.css';
import styles from './chat-history.module.css';

type RowProps = {
  runtime: UiRuntime;
  bot: Bot;
  sessions: ReadonlyMap<string, ChatSession>;
  jobs: ReadonlyMap<string, Job>;
  pending: ReadonlySet<string>;
  sessionError: boolean;
  labels: Record<ChatState, string>;
  selected: string | null;
  open(chat: Chat): void;
};

function useChatHistory(runtime: UiRuntime, botId: string) {
  const [history, setHistory] = useState<ChatHistoryPage>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let generation = 0;
    let live = true;
    const stop = runtime.observeSnapshot<ChatHistoryPage>('bots.chatHistory', { botId }, {
      async next(page) {
        const current = ++generation;
        const rows = [...page.rows];
        try {
          while (page.next && live && current === generation) {
            page = (await runtime.snapshot<ChatHistoryPage>('bots.chatHistory', { botId, after: page.next })).snapshot;
            rows.push(...page.rows);
          }
          if (live && current === generation) { setHistory({ rows }); setError(false); }
        } catch { if (live && current === generation) setError(true); }
      },
      error() { generation++; if (live) setError(true); },
    }, { eventTypes: ['bots.changed', 'sessions.created', 'sessions.deleted'] });
    return () => { live = false; void stop(); };
  }, [runtime, botId]);
  return { history, error };
}

export function ChatHistory({ search, setSearch, status, ...props }: RowProps & {
  search: string;
  setSearch(value: string): void;
  status(entry: ChatSession, job?: Job): ChatState;
}) {
  const { runtime, bot, sessions, jobs, pending, labels } = props;
  const { history, error } = useChatHistory(runtime, bot.id);
  const [source, setSource] = useState('');
  const [state, setState] = useState('');
  const [limit, setLimit] = useState(20);
  const all: HistoryRow[] = [];
  for (const ref of history?.rows ?? []) {
    const entry = sessions.get(ref.sessionId);
    if (!entry) continue;
    const { session } = entry;
    const source = ref.sessionId === bot.homeSessionId ? 'home' : ref.source === 'home' ? 'chat' : ref.source;
    const kind = source === 'connector' || source === 'peer' ? 'chat' : source;
    const job = jobs.get(ref.sessionId);
    const title = kind === 'home' ? '主会话' : session.name ?? bot.name + ' · 新对话';
    const waiting = pending.has(session.id);
    const state = session.status === 'archived' ? 'archived' : waiting ? 'waiting' : status(entry, job);
    all.push({
      chat: { kind, sessionId: session.id, name: title, workspaceId: session.workspaceId, botId: bot.id, createdAt: session.createdAt },
      source, title, status: state, at: session.updatedAt ?? session.createdAt,
      error: state === 'failed' ? job?.error || entry.currentTurn?.reason : undefined,
    });
  }
  const visible = filterHistory(all, search, source, state).sort((a, b) => b.at.localeCompare(a.at));
  return <>
    <div className={css.editor}>
      <input type="search" aria-label="搜索 Bot 会话" placeholder="搜索会话标题"
        value={search} onChange={event => { setSearch(event.target.value); setLimit(20); }} />
      <div className={styles.filters}>
        <select aria-label="会话来源" value={source} onChange={event => { setSource(event.target.value); setLimit(20); }}>
          <option value="">全部来源</option>
          {Object.entries(chatSources).map(([id, name]) => <option value={id} key={id}>{name}</option>)}
        </select>
        <select aria-label="会话状态" value={state} onChange={event => { setState(event.target.value); setLimit(20); }}>
          <option value="">全部状态</option>
          <option value="open">未归档</option>
          {Object.entries(labels).map(([id, name]) => <option value={id} key={id}>{name}</option>)}
        </select>
      </div>
    </div>
    {error && <p className={css.error} role="alert">无法刷新会话历史，请稍后重试。</p>}
    <Fold title="全部会话" count={visible.length}>
      <ChatRows {...props} sessionError={error || props.sessionError} items={visible.slice(0, limit)} detailed />
      {!error && !visible.length && <p className={css.hint}>{history ? '没有符合条件的会话。' : '正在读取会话…'}</p>}
      {visible.length > limit && <button className={css.more} onClick={() => setLimit(limit + 50)}>
        显示更多会话（还剩 {visible.length - limit} 条）
      </button>}
    </Fold>
  </>;
}

type Row = Omit<HistoryRow, 'source' | 'blocked'> & { source?: HistoryRow['source'] };

export function ChatRows({ items, selected, open, limit = 8, detailed, labels, bot, runtime, sessions, jobs, pending, sessionError }:
  RowProps & { items: Row[]; limit?: number; detailed?: boolean }) {
  const [all, setAll] = useState(false);
  const shown = detailed || all ? items : items.slice(0, limit);
  const action = useAction();
  const submit = useSubmit(runtime);
  const [notice, setNotice] = useState('');
  function perform(row: HistoryRow, operation: Operation, name?: string) {
    const { chat, blocked } = row;
    const id = chat.sessionId;
    setNotice('');
    void action.run(async () => {
      if (operation === 'reset') {
        if (bot.homeSessionId !== id) return;
        open(await submit<Chat>('bots.resetHome', { id: bot.id }));
        return;
      }
      if (bot.homeSessionId === id) return;
      if (operation === 'rename') await submit('sessions.rename', { id, name });
      if (operation === 'restore') await submit('sessions.unarchive', { id });
      if (operation === 'archive' || operation === 'delete') {
        if (blocked) throw new Error(blocked);
        if (row.status !== 'archived') await submit('sessions.archive', { id });
        if (operation === 'delete') {
          try { await submit('sessions.delete', { id }); }
          catch (reason) {
            throw new Error('会话已归档，未能删除。' + (reason instanceof Error ? reason.message : '请重试。'));
          }
          const selection = readWorkbenchSelection(location.hash);
          if (selection.sessionId === id) location.replace('#' + withWorkbenchSelection(location.hash, {
            workspaceId: null, sessionId: null, creatingSession: true, settings: selection.settings,
          }));
        }
      }
      setNotice({ rename: '会话已重命名', archive: '会话已归档', restore: '会话已恢复', delete: '会话已删除' }[operation]);
    });
  }

  return <>
    {action.error && <p className={css.error} role="alert">{action.error}</p>}
    {notice && <p className={css.hint} role="status">{notice}</p>}
    {shown.map(item => {
      const id = item.chat.sessionId;
      const row: HistoryRow = {
        ...item, source: id === bot.homeSessionId ? 'home' : item.source ?? item.chat.kind,
        blocked: blockedReason(sessionError ? undefined : sessions.get(id), jobs.get(id), pending.has(id)),
      };
      return <ChatRowMenu key={row.chat.sessionId} row={row} open={open} busy={action.busy}
        perform={perform} paused={bot.paused}>
        <button type="button" className={css.row} aria-current={selected === row.chat.sessionId || undefined}
          onClick={() => open(row.chat)} title={row.title + ' · ' + labels[row.status]}>
          <span className={css.indicator} data-state={row.status} aria-label={labels[row.status]} role="img">
            {row.status === 'completed' && <Icon name="check" size={9} />}
          </span>
          <span className={css.title}>{row.title}
            {detailed && <span className={styles.detail}>{chatSources[row.source]} · {labels[row.status]}</span>}
            {row.error && <span className={css.issue}>{row.error}</span>}
          </span>
          <small>{stamp(row.at)}</small>
        </button>
      </ChatRowMenu>;
    })}
    {shown.length < items.length && <button className={css.more} onClick={() => setAll(true)}>显示其余 {items.length - limit} 条</button>}
  </>;
}

type Operation = 'rename' | 'archive' | 'restore' | 'delete' | 'reset';

function ChatRowMenu({ row, open, busy, perform, paused, children }: {
  row: HistoryRow; open(chat: Chat): void; busy: boolean; paused: boolean; children: ReactNode;
  perform(row: HistoryRow, operation: Operation, name?: string): void;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<'rename' | 'delete' | 'reset'>();
  const [name, setName] = useState(row.title);
  const archived = row.status === 'archived';
  const home = row.source === 'home';
  function position(x: number, y: number) {
    const node = menu.current;
    if (!node) return;
    setMode(undefined);
    setName(row.title);
    node.style.left = Math.max(8, Math.min(x, innerWidth - 266)) + 'px';
    node.style.top = Math.max(8, Math.min(y, innerHeight - 278)) + 'px';
  }
  const close = () => menu.current?.hidePopover();
  const act = (operation: Operation) => {
    close();
    perform(row, operation, operation === 'rename' ? name.trim() : undefined);
  };
  return <div className={styles.line} onContextMenu={event => {
    if (busy || menu.current?.contains(event.target as Node)) return;
    event.preventDefault();
    position(event.clientX, event.clientY);
    menu.current?.showPopover();
  }}>
    {children}
    <button type="button" className={styles.trigger} aria-label={row.title + ' 的会话操作'} disabled={busy}
      popoverTarget={id} onClick={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        position(rect.right - 258, rect.bottom + 5);
      }}><svg aria-hidden="true" width="17" height="17" viewBox="0 0 20 20" fill="currentColor">
        {[4, 10, 16].map(x => <circle key={x} cx={x} cy="10" r="1.6" />)}</svg></button>
    <div ref={menu} className={styles.menu} popover="auto" id={id} role="group" aria-label={row.title + ' 的会话操作'}>
      {!mode ? <>
        <button type="button" onClick={() => { close(); open(row.chat); }}>打开会话</button>
        {home ? <button type="button" disabled={paused || busy} onClick={() => setMode('reset')}>重新开始主会话</button> : <>
          {archived ? <button type="button" disabled={busy} onClick={() => act('restore')}>恢复会话</button> : <>
            <button type="button" disabled={busy} onClick={() => setMode('rename')}>重命名</button>
            <button type="button" disabled={busy || !!row.blocked} onClick={() => act('archive')}>归档会话</button>
          </>}
          <button type="button" className={styles.danger} disabled={busy || !!row.blocked} title={row.blocked}
            onClick={() => setMode('delete')}>删除会话</button>
          {row.blocked && <p role="status" className={css.hint}>{row.blocked}</p>}
        </>}
      </> : <form className={css.editor} onSubmit={event => { event.preventDefault(); act(mode); }}>
        {mode === 'rename' ? <label>会话名称<input autoFocus required value={name} maxLength={120}
          onChange={event => setName(event.target.value)} /></label> :
          <p className={css.hint}>{mode === 'delete'
            ? '永久删除「' + row.title + '」及其对话？' + (archived ? '' : '会先归档。') + '删除后无法恢复。'
            : '新主会话会沿用职责和记忆，当前对话保留在历史中。'}</p>}
        {mode === 'delete' && row.blocked && <p className={css.hint}>{row.blocked}</p>}
        <div className={css.actions}>
          <button type="button" autoFocus={mode !== 'rename'} onClick={close}>取消</button>
          <button type="submit" className={mode === 'delete' ? css.danger : css.primary} disabled={busy ||
              (mode === 'rename' && !name.trim()) || (mode === 'delete' && !!row.blocked) || (mode === 'reset' && paused)}>
            {mode === 'delete' ? '永久删除' : mode === 'reset' ? '确认新建' : '保存'}
          </button>
        </div>
      </form>}
    </div>
  </div>;
}
