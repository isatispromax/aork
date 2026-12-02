/** What stands above the composer card: the Agent's task list (deepseek-harness's TodoPanel,
 * MIT) and the inputs waiting to go (its QueueDock). The task list is the plan as the Agent last
 * reported it, folded to one line; the queue is what the reader sent while a Turn ran. */
import { useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { PlanEntry, SessionTimeline, Turn } from '@aork/contracts/session';
import { ChecklistIcon, ChevronDownIcon, StateDot } from './kit/index.js';
import { TurnDetails } from './turn-detail.js';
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

/** The inputs waiting to go, in the order they were accepted; while dispatch is paused, why,
 * and the one control that continues it. */
export function QueuePanel({ runtime, queued, timeline, paused, newContext, allowNewContext, onAllowNewContext, busy, working, canSend, timelineError, onRemove, onContinue }: {
  runtime: UiRuntime;
  queued: readonly Turn[];
  timeline: SessionTimeline | undefined;
  paused: boolean;
  /** Queued inputs belong to an earlier Run; continuing them needs the reader's explicit choice. */
  newContext: boolean;
  allowNewContext: boolean;
  onAllowNewContext(value: boolean): void;
  busy: boolean; working: boolean; canSend: boolean;
  timelineError: string;
  onRemove(turnId: string): void;
  onContinue(): void;
}) {
  const textOf = (turn: Turn) => timeline?.messages.find(message => message.id === `${turn.id}:user`);
  if (!queued.length && !paused) return null;
  return <section className={css.queue} aria-label="待发队列" data-queue>
    <header className={css.queueHeader}><strong>待发队列 · {queued.length}</strong><span>{paused ? '已暂停' : '按受理顺序执行'}</span></header>
    {queued.length > 0 && <ol className={css.queueList}>{queued.map(turn => { const message = textOf(turn); return <li key={turn.id} className={css.queueItem}>
      <span className={css.queueText}>{message?.text ?? '已保存的输入（文本未包含在有界视图）'}{message?.truncated && <small>（预览已缩略）</small>}</span>
      <TurnDetails runtime={runtime} turnId={turn.id} label={`查看完整排队输入 ${turn.acceptanceOrder}`} />
      <button type="button" className={css.queueRemove} disabled={busy} aria-label={`移除排队输入 ${turn.acceptanceOrder}`} onClick={() => onRemove(turn.id)}>移除</button>
    </li>; })}</ol>}
    {paused && <>
      <p className={css.queueNote} role="status">会话派发已暂停。继续只执行排队输入；交付结果未知或已中断的输入不会重发。</p>
      {newContext && <label className={css.queueChoice}><input type="checkbox" checked={allowNewContext} onChange={event => onAllowNewContext(event.target.checked)} />我选择在当前新运行的原生上下文中执行这些排队输入</label>}
      <button type="button" className={css.queueContinue} disabled={busy || working || !canSend || Boolean(timelineError) || (newContext && !allowNewContext)} onClick={onContinue}>继续队列</button>
    </>}
  </section>;
}
