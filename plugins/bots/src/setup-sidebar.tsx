import { useEffect, useId, useRef, useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { isSessionWorking, type SessionsProjection } from '@aork/contracts/session';
import type { UnreadPage } from '@aork/contracts/workbench';
import { command } from './data.js';
import { needsYouCount } from './items-types.js';
import { Icon, useAction, usePending } from './panel-parts.js';
import { defaultPreferences, type BotPreferences } from './bot-preferences.js';
import type { Bot, BotsOverview } from './types.js';
import css from './setup.module.css';

type Activity = { active: Set<string>; unread: Map<string, string[]>; updated: Map<string, string>; pending: Set<string> };
type Status = { running: boolean; unread: boolean; waiting: number; recent: string; awake: boolean };
const sortBy = { manual: '手动排序', smart: '需要处理优先', recent: '最近活动', name: '名称' };
const filters = { hideSleepingBots: '隐藏休眠 Bot', hidePausedBots: '隐藏已暂停 Bot', hideSleepingWorkers: '隐藏空闲 Worker' };

/** A session started by typing directly has no scheduled job. Use the same activity facts as the Bot inspector. */
export function useBotActivity(runtime: UiRuntime): Activity {
  const { requests } = usePending(runtime);
  const [current, setCurrent] = useState(() => ({ active: new Set<string>(), updated: new Map<string, string>() }));
  const [unread, setUnread] = useState(() => new Map<string, string[]>());
  useEffect(() => {
    let version = 0;
    const stop = runtime.observeSnapshot<SessionsProjection>('sessions.overview', {}, {
      next({ sessions }) {
        const active = new Set<string>(), updated = new Map<string, string>();
        for (const entry of sessions) {
          if (isSessionWorking(entry) || entry.currentTurn?.state === 'queued' || entry.currentTurn?.state === 'accepted') active.add(entry.session.id);
          updated.set(entry.session.id, entry.session.updatedAt ?? entry.session.createdAt);
        }
        setCurrent({ active, updated });
      },
      error() { /* Keep the last known activity until the stream catches up. */ },
    }, { eventTypes: ['sessions.created', 'sessions.sessionChanged', 'sessions.runChanged', 'sessions.turnChanged', 'sessions.queueChanged'] });
    const stopUnread = runtime.bootstrap.plugins.some(plugin => plugin.id === 'workbench') &&
      runtime.observeSnapshot<UnreadPage>('workbench.unread', {}, {
        async next(page) {
          const mine = ++version;
          const items = new Map<string, string[]>();
          try {
            while (mine === version) {
              for (const item of page.items) {
                const ids = items.get(item.sessionId) ?? [];
                ids.push(item.activityId);
                items.set(item.sessionId, ids);
              }
              if (!page.next) { setUnread(items); break; }
              page = (await runtime.snapshot<UnreadPage>('workbench.unread', { after: page.next })).snapshot;
            }
          } catch { /* Do not replace a complete index with one truncated on disconnect. */ }
        },
        error() { version++; },
      }, { eventTypes: ['workbench.unreadChanged', 'workbench.unreadBatchChanged'] });
    return () => { version++; void stop(); if (stopUnread) void stopUnread(); };
  }, [runtime]);
  return { ...current, unread, pending: new Set(requests.map(request => request.sessionId)) };
}

export function railEntries(data: BotsOverview, activity: Activity, sessionId: string | null, needle: string) {
  const prefs = data.preferences ?? defaultPreferences;
  const stats = new Map<string, Status>();
  for (const bot of data.bots) {
    const waiting = needsYouCount(data.items, bot.id) + (data.notes?.filter(note => note.botId === bot.id).length ?? 0)
      + (data.connectors?.filter(entry => entry.botId === bot.id).reduce((count, item) => count + item.requests.length, 0) ?? 0);
    stats.set(bot.id, { running: false, waiting, unread: false, recent: bot.createdAt, awake: waiting > 0 });
  }
  const chats: BotsOverview['chats'] = [];
  const active = new Set(activity.active);
  for (const job of data.jobs) {
    if (['pending', 'starting', 'running'].includes(job.status)) active.add(job.sessionId);
  }
  const matches = new Set<string>();
  for (const chat of data.chats) {
    const status = stats.get(chat.botId);
    if (!status) continue;
    const pending = activity.pending.has(chat.sessionId);
    const unread = activity.unread.has(chat.sessionId);
    const running = active.has(chat.sessionId);
    const visible = running || pending || unread || chat.sessionId === sessionId;
    status.running ||= running;
    status.unread ||= unread;
    status.waiting += Number(pending);
    status.awake ||= visible;
    const at = activity.updated.get(chat.sessionId) ?? chat.createdAt;
    if (at > status.recent) status.recent = at;
    if (needle && chat.name.toLowerCase().includes(needle)) matches.add(chat.botId);
    if (needle || !prefs.hideSleepingWorkers || chat.kind !== 'worker' || visible) chats.push(chat);
  }
  const bots = data.bots.filter(bot => needle
    ? matches.has(bot.id) || [bot.name, bot.purpose].some(text => text.toLowerCase().includes(needle))
    : !(prefs.hidePausedBots && bot.paused || prefs.hideSleepingBots && !stats.get(bot.id)?.awake));
  if (prefs.sortBy === 'name') bots.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  if (prefs.sortBy === 'recent' || prefs.sortBy === 'smart') bots.sort((a, b) => {
    const first = stats.get(a.id)!, second = stats.get(b.id)!;
    if (prefs.sortBy === 'smart' && !!first.waiting !== !!second.waiting) return first.waiting ? -1 : 1;
    return second.recent.localeCompare(first.recent);
  });
  return { bots, stats, chats };
}

export function RailOptions({ runtime, value, manage }: {
  runtime: UiRuntime; value: BotPreferences; manage(): void;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const action = useAction();
  const save = (update: Partial<BotPreferences>) => void action.run(() => command(runtime, 'bots.setPreferences', update));
  const count = Object.keys(filters).filter(key => value[key as keyof typeof filters]).length;
  return <>
    <button type="button" className={css.icon} aria-label="Bot 显示选项" title="Bot 显示选项" popoverTarget={id}
      data-filtered={count > 0} onClick={event => {
        const node = panel.current;
        if (!node) return;
        const rect = event.currentTarget.getBoundingClientRect();
        node.style.left = Math.max(8, Math.min(rect.left - 140, innerWidth - 224)) + 'px';
        node.style.top = Math.max(8, Math.min(rect.bottom + 4, innerHeight - 344)) + 'px';
      }}><Icon name="settings" /></button>
    <div id={id} ref={panel} className={css.optionsMenu} popover="auto">
      <strong>排序方式</strong>
      {(Object.keys(sortBy) as (keyof typeof sortBy)[]).map(key =>
        <button type="button" key={key} aria-pressed={value.sortBy === key} disabled={action.busy} onClick={() => save({ sortBy: key })}>
          {sortBy[key]}{value.sortBy === key && <Icon name="check" />}
        </button>)}
      <strong>筛选</strong>
      {(Object.keys(filters) as (keyof typeof filters)[]).map(key =>
        <label key={key}><input type="checkbox" checked={value[key]} disabled={action.busy}
          onChange={event => save({ [key]: event.target.checked })} />{filters[key]}</label>)}
      <button type="button" onClick={() => { panel.current?.hidePopover(); manage(); }}>批量管理</button>
      {action.error && <p className={css.error} role="alert">{action.error}</p>}
    </div>
  </>;
}

export function Batch({ runtime, bots, data, activity, picked, select, close }: {
  runtime: UiRuntime; bots: Bot[]; data: BotsOverview; activity: Activity; picked: string[]; select(ids: string[]): void; close(): void;
}) {
  const action = useAction();
  const [removing, setRemoving] = useState(false);
  const selected = bots.filter(bot => picked.includes(bot.id));
  const locked = !selected.length || action.busy;
  function apply(name: 'pause' | 'resume' | 'read' | 'delete') {
    void action.run(async () => {
      const failed: string[] = [];
      for (const bot of selected) {
        try {
          if (name === 'read') {
            for (const chat of data.chats.filter(chat => chat.botId === bot.id)) {
              const ids = activity.unread.get(chat.sessionId) ?? [];
              for (let i = 0; i < ids.length; i += 100)
                await command(runtime, 'workbench.markRead', { sessionId: chat.sessionId, activityIds: ids.slice(i, i + 100) });
            }
          } else if (name === 'delete') await command(runtime, 'bots.delete', { id: bot.id });
          else if (bot.paused !== (name === 'pause')) await command(runtime, 'bots.pause', { id: bot.id, paused: name === 'pause' });
        } catch { failed.push(bot.id); }
      }
      if (!failed.length) { close(); return; }
      select(failed);
      setRemoving(false);
      throw new Error(failed.length + ' 项操作未完成，已保留选择。');
    });
  }
  return <div className={css.batch}>
    <button type="button" disabled={action.busy} onClick={() => select(selected.length === bots.length ? [] : bots.map(bot => bot.id))}>
      {selected.length === bots.length ? '清空' : '全选'} · {selected.length}
    </button>
    <button type="button" disabled={action.busy} onClick={close}>退出</button>
    <div>
      {removing ? <>
        <span>删除选中的 {selected.length} 个 Bot 及其设置和自动化？已有会话与主目录文件保留。没有独立主目录的 Bot 将丢失记忆。
          {selected.filter(bot => bot.homeDirectory).map(bot =>
            <small key={bot.id}>{bot.name} · <bdi>{bot.homeDirectory}</bdi></small>)}</span>
        <button type="button" disabled={action.busy} onClick={() => setRemoving(false)}>取消</button>
        <button type="button" disabled={locked} onClick={() => apply('delete')}>确认删除</button>
      </> : <>
        <button type="button" disabled={locked} onClick={() => apply('pause')}>暂停</button>
        <button type="button" disabled={locked} onClick={() => apply('resume')}>恢复</button>
        <button type="button" disabled={locked} onClick={() => apply('read')}>标为已读</button>
        <button type="button" disabled={locked} onClick={() => setRemoving(true)}>删除</button>
      </>}
    </div>
    {action.error && <p className={css.error} role="alert">{action.error}</p>}
  </div>;
}
