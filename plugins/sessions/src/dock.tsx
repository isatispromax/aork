/** The Agent's task list (deepseek-harness's TodoPanel, MIT) and the queued inputs
 * above the composer. */
import { useMemo, useRef, useState } from 'react';
import type { PlanEntry, SessionTimeline } from '@aork/contracts/session';
import { ChecklistIcon, ChevronDownIcon, EditIcon, StateDot } from './kit/index.js';
import css from './dock.module.css';

const statusLabels: Record<string, string> = { completed: '已完成', in_progress: '进行中', pending: '待办' };
/** The glyph behind each label (dsh TodoPanel): the in-progress row carries the kit's rotating
 * arc; the rest carry the solid state dots. The labeled span stays the accessible name. */
const glyphStates: Record<string, 'done' | 'ongoing' | 'idle'> = { completed: 'done', in_progress: 'ongoing', pending: 'idle' };

/** The rows of a task list (ZCode's todo block): a status glyph and the task. The rotating arc
 * takes the 14px slot; the solid done/idle dots keep their default 10px dot (dsh TodoPanel). */
export function TaskList({ entries }: { entries: ReadonlyArray<{ content: string; status: string }> }) {
  return <ul className={css.tasks}>{entries.map((entry, index) => <li key={index} className={css.task} data-status={entry.status}>
    <span className={css.taskGlyph} role="img" aria-label={statusLabels[entry.status] ?? entry.status}><StateDot state={glyphStates[entry.status] ?? 'idle'} size={entry.status === 'in_progress' ? 14 : undefined} /></span>
    <span className={css.taskText}>{entry.content}</span>
  </li>)}</ul>;
}

/** "已完成 2 · 进行中 1 · 待办 3": zero counts are omitted as noise. */
export function progressLabel(entries: ReadonlyArray<{ status: string }>): string {
  const count = (status: string) => entries.filter(entry => entry.status === status).length;
  const done = count('completed'); const active = count('in_progress');
  const parts = [done > 0 ? `已完成 ${done}` : '', active > 0 ? `进行中 ${active}` : '', entries.length - done - active > 0 ? `待办 ${entries.length - done - active}` : ''].filter(Boolean);
  return parts.join(' · ') || '暂无任务';
}

/** The Session's plan, docked above the composer. Folded by default; it shows while a Turn runs
 * or something is still to be done, and stays as long as the reader keeps it open. */
export function TaskDock({ plan, running }: { plan: ReadonlyArray<PlanEntry> | undefined; running: boolean }) {
  const [expanded, setExpanded] = useState(false);
  if (!plan?.length) return null;
  const complete = plan.every(entry => entry.status === 'completed');
  if (!running && complete && !expanded) return null;
  return <section className={css.dock} aria-label="任务" data-task-dock>
    <button type="button" className={css.dockHeader} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      <span className={css.dockIcon} aria-hidden="true"><ChecklistIcon size={16} /></span>
      <span className={css.dockTitle}>任务</span>
      <span className={css.dockProgress}>{progressLabel(plan)}</span>
      {/* One chevron that turns over (100ms ease), not two swapped icons. */}
      <span className={css.dockChevron} aria-hidden="true"><ChevronDownIcon size={14} /></span>
    </button>
    {/* The list stays mounted and folds on the stylesheet's grid track, so expand and collapse
       animate instead of snapping (dsh flow-motion's cadence); folded rows are inert. */}
    <div className={css.dockBody} data-open={expanded || undefined} inert={!expanded || undefined}><div className={css.dockItem}><TaskList entries={plan} /></div></div>
  </section>;
}

/** The Host owns order and edit locks. A drag only previews its destination. */
export function QueuePanel({ queued, timeline, paused, newContext, allowNewContext, onAllowNewContext, busy,
  onRemove, onSendNow, onEdit, editingTurnId, onUnlock, onMove, action }: {
  queued: Readonly<SessionTimeline['turns']>;
  timeline: SessionTimeline | undefined;
  paused: boolean;
  /** Queued inputs belong to an earlier Run; continuing them needs the reader's explicit choice. */
  newContext: boolean;
  allowNewContext: boolean;
  onAllowNewContext(value: boolean): void;
  busy: boolean;
  onRemove(turnId: string): void;
  onSendNow?: ((turnId: string) => void) | undefined;
  onEdit?: ((turnId: string, text: string) => void) | undefined;
  editingTurnId?: string | undefined;
  onUnlock?: ((turnId: string) => void) | undefined;
  onMove?: ((turnId: string, beforeTurnId: string | null) => void) | undefined;
  action: { label: string; disabled: boolean; run(): void } | undefined;
}) {
  const list = useRef<HTMLOListElement>(null);
  const [drag, setDrag] = useState<{ id: string; over: string }>();
  const inputs = useMemo(() => queued.length ? new Map(timeline?.messages.map(item => [item.id, item])) : undefined, [queued.length, timeline?.messages]);
  if (!queued.length && !paused) return null;

  function move(from: number, to: number) {
    const item = queued[from];
    if (busy || !item || item.queueEditId || item.id === editingTurnId || !queued[to] || from === to) return;
    // Dropping down the list places the item after the target, up places it before.
    onMove?.(item.id, queued[to > from ? to + 1 : to]?.id ?? null);
  }
  function rowAt(y: number) {
    const panel = list.current;
    if (!panel) return;
    const rect = panel.getBoundingClientRect();
    if (y < rect.top || y >= rect.bottom) return;
    const row = document.elementFromPoint(rect.left + rect.width / 2, y)?.closest<HTMLElement>('[data-queue-item-id]');
    return row && panel.contains(row) ? row.dataset.queueItemId : undefined;
  }
  const from = drag ? queued.findIndex(turn => turn.id === drag.id) : -1;
  return <section className={css.queue} aria-label="待发队列" data-queue data-queue-count={queued.length}>
    {paused && <div className={css.queueBanner}>
      <div className={css.queueNotice}>
        <p role="status">队列<span>已暂停</span></p>
        <p className={css.queueNote}>继续后按顺序发送待发消息，已中断或发送结果不明的消息不会重发。</p>
        {newContext && <label className={css.queueChoice}><input type="checkbox" checked={allowNewContext} onChange={event => onAllowNewContext(event.target.checked)} />确认在本次连接中发送待发消息</label>}
      </div>
      {action && <button type="button" className={css.queueContinue} disabled={action.disabled} onClick={action.run}>{action.label}</button>}
    </div>}
    {queued.length > 0 && <ol className={css.queueList} ref={list}>{queued.map((turn, index) => {
      const { id, acceptanceOrder } = turn;
      const message = inputs?.get(`${id}:user`);
      const count = turn.attachments?.length ?? turn.attachmentCount ?? 0;
      const editing = editingTurnId === id;
      const locked = editing || Boolean(turn.queueEditId);
      const sortable = !busy && queued.length > 1 && !locked;
      return <li key={id} className={css.queueItem} data-queue-item-id={id} data-dragging={drag?.id === id || undefined}
        data-drop={drag?.over === id && from >= 0 && from !== index ? (from < index ? 'after' : 'before') : undefined}>
        {onMove && <button type="button" className={css.queueGrip} aria-label={`拖拽排序 ${acceptanceOrder}`} aria-keyshortcuts="ArrowUp ArrowDown"
          title="拖拽排序，也可使用 ↑ ↓ 键" disabled={!sortable}
          onKeyDown={event => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            event.preventDefault();
            if (!event.repeat) move(index, index + (event.key === 'ArrowUp' ? -1 : 1));
          }}
          onPointerDown={event => {
            if (event.isPrimary && event.button === 0) event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={event => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            const over = rowAt(event.clientY);
            if (drag?.over !== over || drag?.id !== id) setDrag(over && over !== id ? { id, over } : undefined);
          }}
          onPointerUp={event => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            const over = rowAt(event.clientY);
            if (over) move(index, queued.findIndex(item => item.id === over));
          }}
          onLostPointerCapture={() => setDrag(undefined)}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            {[3, 8, 13].map(y => <g key={y}><circle cx="5.5" cy={y} r="1.15" /><circle cx="10.5" cy={y} r="1.15" /></g>)}
          </svg>
        </button>}
        <div className={css.queueText}>
          <span title={message?.text}>{message?.text ?? '已保存的输入（预览不可用）'}{message?.truncated && '…'}</span>
          {count > 0 && <small>{turn.attachments?.map(item => 'path' in item ? item.path : 'filename' in item ? item.filename : '产物').join('、') ?? `${count} 个附件`}</small>}
        </div>
        {locked ? <>
          <span className={css.queueLock}>{editing ? '正在下方编辑' : '正在其他窗口编辑'}</span>
          {!editing && onUnlock && <button type="button" className={css.queueContinue} disabled={busy} onClick={() => onUnlock(id)}>解除</button>}
        </> : <>
          {onSendNow && <button type="button" className={css.queueSend} disabled={busy} aria-label="立即发送"
            title="立即发送" onClick={() => onSendNow(id)}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8 11V2m-4 4 4-4 4 4M2 14h12" />
            </svg>立即
          </button>}
          {onEdit && message && !message.truncated && <button type="button" disabled={busy} aria-label={`编辑排队输入 ${acceptanceOrder}`} title="编辑" onClick={() => onEdit(id, message.text)}>
            <EditIcon size={16} />
          </button>}
          <button type="button" className={css.queueRemove} disabled={busy} aria-label={`移除排队输入 ${acceptanceOrder}`} title="移除待发送消息" onClick={() => onRemove(id)}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
              <path d="M2 4h12M6 4V2h4v2M3.5 4l.5 9q0 1 1 1h6q1 0 1-1l.5-9M6.5 7v4m3-4v4" />
            </svg>
          </button>
        </>}
      </li>;
    })}</ol>}
  </section>;
}
