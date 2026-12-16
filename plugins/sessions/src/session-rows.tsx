import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import type { UiRuntime, ViewProps } from '@aork/sdk/client';
import { openWorkbenchItem } from '@aork/contracts/workbench';
import { readWorkbenchSelection } from '@aork/contracts/workspace';
import { isSessionWorking } from '@aork/contracts/session';
import type { SessionRowsContext, SessionsProjection } from '@aork/contracts/session';
import { ActivityIndicator } from '@aork/ui';
import { HandoffModalHost } from './handoff.js';
import { RowMenu } from './row-menu.js';
import type { MenuAnchor, MenuItem } from './row-menu.js';
import { useBrowserData, type BrowserData } from './browser-data.js';
import { sessionTitle } from './data.js';
import { EllipsisIcon, ForkIcon, PinIcon } from './icons.js';
import { KeyIcon, QuestionIcon } from './kit/icons.js';
import { selectSession, useSessionManagement } from './session-management.js';
import styles from './session-rows.module.css';

/** The Session rows of the Workspace browser (`aork.workspace.navigation@1`), in the shape of
 * deepseek-harness's ui-workspace: the browser owns the tree and draws the Workspace rows; this view
 * draws what sits under one of them — status icon, title, time or status label, pin marker and a
 * ··· menu — or the single flat list, or the search results. One instance per group, so a group's
 * watermark, drag and dialogs die with it when the group folds. */

/** Non-status rows visible per group until the user asks for more. */
const WATERMARK_BASE = 5;
/** Search shows its best matches first and stops here; the query narrows the rest. */
const SEARCH_LIMIT = 20;

type ProjectionEntry = SessionsProjection['sessions'][number];
type RowStatus = 'permission' | 'form' | 'running' | 'unread' | 'failed';
const statusLabels: Record<RowStatus, { description: string; badge?: string }> = {
  permission: { description: '等待授权', badge: '待授权' },
  form: { description: '等待回答', badge: '待回答' },
  running: { description: '运行中' },
  unread: { description: '有未读回复', badge: '未读' },
  failed: { description: '最近一轮执行失败' },
};

function rowStatus(entry: ProjectionEntry, { pending, unread }: BrowserData): RowStatus | undefined {
  const sessionId = entry.session.id;
  const request = pending.get(sessionId);
  if (request) return request.kind;
  if (isSessionWorking(entry)) return 'running';
  if (unread.has(sessionId)) return 'unread';
  if (entry.currentTurn?.state === 'failed') return 'failed';
  return undefined;
}

/** dsh's compact relative time: 刚刚, then a count and its unit, without "ago". */
export function relativeTime(iso: string | undefined, fallback: string, now: number): string {
  const time = Date.parse(iso ?? fallback);
  if (Number.isNaN(time)) return '';
  const minutes = Math.round((now - time) / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} 天`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months} 个月`;
  return `${Math.round(months / 12)} 年`;
}

/** A row drag in flight: the row, the ghost's position and the row the insertion marker sits on. */
interface Drag { sessionId: string; x: number; y: number; over: { id: string; half: 'before' | 'after' } | undefined }

export function SessionRows({ runtime, context }: ViewProps): ReactNode {
  const ctx = context as SessionRowsContext | undefined;
  if (!ctx || !ctx.scope) return null;
  return <Rows runtime={runtime} ctx={ctx} />;
}

function Rows({ runtime, ctx }: { runtime: UiRuntime; ctx: SessionRowsContext }) {
  const data = useBrowserData(runtime);
  const [chosen, setChosen] = useState(readWorkbenchSelection(location.hash));
  useEffect(() => { const change = () => setChosen(readWorkbenchSelection(location.hash)); addEventListener('hashchange', change); return () => removeEventListener('hashchange', change); }, []);
  const [watermark, setWatermark] = useState(WATERMARK_BASE);
  const management = useSessionManagement(runtime);
  const [handoffFor, setHandoffFor] = useState<string>();
  const [menu, setMenu] = useState<MenuAnchor>();
  const menuFor = useRef<ProjectionEntry | undefined>(undefined);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState<Drag>();
  const list = useRef<HTMLOListElement>(null);
  const scope = ctx.scope;
  const search = scope.kind === 'search';
  const groupWorkspaceId = scope.kind === 'group' ? scope.workspaceId : undefined;
  const registered = useMemo(() => new Set(data.workspaces?.workspaces.map(item => item.id)), [data.workspaces]);
  const workspaceName = (id: string) => data.workspaces?.workspaces.find(item => item.id === id)?.name ?? '未分组';
  const needle = search ? scope.query.trim().toLowerCase() : '';
  const now = Date.now();
  const rows = useMemo(() => {
    const compare = (a: ProjectionEntry, b: ProjectionEntry) => {
      if (Boolean(a.session.pinned) !== Boolean(b.session.pinned)) return a.session.pinned ? -1 : 1;
      if (ctx.orderBy === 'manual') {
        // Saved positions lead; Sessions never dragged follow by recency, newest first.
        const left = a.session.order ?? Number.MAX_SAFE_INTEGER; const right = b.session.order ?? Number.MAX_SAFE_INTEGER;
        if (left !== right) return left - right;
      }
      return Date.parse(b.session.updatedAt ?? b.session.createdAt) - Date.parse(a.session.updatedAt ?? a.session.createdAt);
    };
    return (data.projection?.sessions ?? []).filter((entry) => {
      if (entry.session.status === 'archived') return false;
      // While registered the Bot owns this row. After deletion the retained history is ungrouped.
      if (entry.session.workspace.managedBy === 'bots' && (!data.workspaces || registered.has(entry.session.workspaceId))) return false;
      if (scope.kind === 'group') {
        // Until the Workspace list lands nothing is known to be ungrouped: the bucket waits for it.
        if (scope.workspaceId === null) return data.workspaces !== undefined && !registered.has(entry.session.workspaceId);
        return entry.session.workspaceId === scope.workspaceId;
      }
      if (scope.kind === 'flat') return true;
      return (entry.session.name ?? '').toLowerCase().includes(needle) || entry.session.id.toLowerCase().includes(needle) || workspaceName(entry.session.workspaceId).toLowerCase().includes(needle);
    }).sort(compare);
  }, [data.projection, data.workspaces, registered, scope, ctx.orderBy]);
  // Rows that need attention, the shown Session and a revealed one are never below the watermark.
  const forced = rows.reduce((last, entry, index) => rowStatus(entry, data) || entry.session.id === chosen.sessionId || entry.session.id === ctx.revealSessionId ? Math.max(last, index) : last, -1);
  const limit = search ? SEARCH_LIMIT : Math.max(watermark, forced + 1);
  const visible = rows.slice(0, limit);
  useEffect(() => {
    const id = ctx.revealSessionId;
    if (!id) return;
    const node = list.current?.querySelector<HTMLElement>(`[data-session-row="${id}"]`);
    if (!node) return;
    node.scrollIntoView({ block: 'nearest' });
    ctx.onRevealed?.(id);
  }, [ctx.revealSessionId, ctx.onRevealed, limit, rows.length]);
  function select(entry: ProjectionEntry) {
    // Reveal the first unread answer, including replies outside the compact timeline.
    // The tracker still requires the answer itself to be visible before acknowledging it.
    const reply = data.unread.get(entry.session.id);
    if (reply && rowStatus(entry, data) === 'unread') {
      openWorkbenchItem(reply, 'reply', reply.activityId);
    } else {
      selectSession(entry.session);
    }
  }
  function menuItems(): readonly MenuItem[] {
    const entry = menuFor.current;
    if (!entry) return [];
    const touch: MenuItem[] = [];
    if (groupWorkspaceId && matchMedia('(any-pointer: coarse)').matches) {
      const index = rows.findIndex(row => row.session.id === entry.session.id);
      for (const step of [-1, 1]) {
        const other = rows[index + step];
        if (index < 0 || !other || Boolean(other.session.pinned) !== Boolean(entry.session.pinned)) continue;
        touch.push({
          id: step < 0 ? 'move-up' : 'move-down', label: step < 0 ? '上移会话' : '下移会话',
          run() {
            const ids = rows.map(row => row.session.id);
            ids[index] = other.session.id;
            ids[index + step] = entry.session.id;
            void commitOrder(groupWorkspaceId, ids);
          },
        });
      }
    }
    return [
      ...touch,
      ...management.items(entry),
      { id: 'handoff', label: '交接到新会话…', run: () => setHandoffFor(entry.session.id) },
    ];
  }
  async function commitOrder(workspaceId: string, orderedIds: string[]) {
    try {
      await runtime.command('sessions.reorder', { workspaceId, orderedIds }, crypto.randomUUID(), { version: 1 });
      ctx.onManualOrder();
    } catch (failure) { setError(failure instanceof Error ? failure.message : '排序结果未确认，可重试'); }
  }
  /** The row under the pointer and which of its halves — above or below it — the pointer is in. */
  const rowAt = (x: number, y: number): Drag['over'] => {
    const target = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-session-row]');
    if (!target || !list.current?.contains(target)) return undefined;
    const rect = target.getBoundingClientRect();
    return { id: target.dataset.sessionRow!, half: y < rect.top + rect.height / 2 ? 'before' : 'after' };
  };
  // Pointer drag inside this list only: a Session reorders within its group, and a drag selects manual order.
  const gesture = useRef<{ sessionId: string; startX: number; startY: number; active: boolean } | null>(null);
  const canDrag = typeof groupWorkspaceId === 'string';
  useEffect(() => {
    if (!dragging) return;
    const move = (event: PointerEvent) => setDragging(current => current ? { ...current, x: event.clientX, y: event.clientY, over: rowAt(event.clientX, event.clientY) } : current);
    const up = (event: PointerEvent) => setDragging(current => {
      const over = rowAt(event.clientX, event.clientY);
      if (current && groupWorkspaceId && over && over.id !== current.sessionId) {
        const ids = rows.map(item => item.session.id).filter(id => id !== current.sessionId);
        const at = ids.indexOf(over.id) + (over.half === 'after' ? 1 : 0);
        commitOrder(groupWorkspaceId, [...ids.slice(0, at), current.sessionId, ...ids.slice(at)]);
      }
      return undefined;
    });
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up); };
  }, [dragging, rows, canDrag, groupWorkspaceId]);
  function rowPointerDown(event: ReactPointerEvent<HTMLElement>, entry: ProjectionEntry) {
    if (event.pointerType === 'touch') return;
    if (!event.isPrimary || event.button !== 0 || !(event.target instanceof HTMLElement)) return;
    // The row body drags; a press that begins on the ··· button does not.
    if (event.target.closest('button')) return;
    if (canDrag) gesture.current = { sessionId: entry.session.id, startX: event.clientX, startY: event.clientY, active: false };
  }
  function rowPointerMove(event: ReactPointerEvent<HTMLElement>) {
    const start = gesture.current;
    if (!start || dragging) return;
    if (Math.abs(event.clientX - start.startX) < 6 && Math.abs(event.clientY - start.startY) < 6) return;
    gesture.current = null;
    setDragging({ sessionId: start.sessionId, x: event.clientX, y: event.clientY, over: undefined });
  }
  function rowPointerEnd() { gesture.current = null; }
  const openMenu = (event: ReactMouseEvent<HTMLElement>, entry: ProjectionEntry) => {
    const trigger = event.currentTarget;
    const box = trigger.getBoundingClientRect();
    menuFor.current = entry;
    setMenu({ x: box.right, y: box.bottom, align: 'end', returnTo: trigger });
  };
  const label = scope.kind === 'search' ? '搜索结果' : scope.kind === 'flat' ? '会话' : `会话 · ${scope.workspaceId === null ? '未分组' : workspaceName(scope.workspaceId)}`;
  return <div className={styles.root} style={{ '--rows-indent': `${ctx.depth * 12}px` } as CSSProperties} data-session-rows={scope.kind}>
    {(error || ((search || scope.kind === 'flat') && data.error)) && <p role="alert" className={styles.error}>{error || data.error}</p>}
    <ol ref={list} className={styles.rows} role="group" aria-label={label}>
      {visible.map(entry => {
        const status = rowStatus(entry, data);
        const { description, badge: badgeText } = status ? statusLabels[status] : {};
        const mark = <span className={styles.slot} title={description}>{status && <StatusMark status={status} />}</span>;
        const badge = status && badgeText && <span className={`${styles.badge} ${styles[status]}`} aria-hidden="true">{badgeText}</span>;
        const selected = entry.session.id === chosen.sessionId;
        const menuOpen = menu !== undefined && menuFor.current?.session.id === entry.session.id;
        return search
          ? <li key={entry.session.id} role="treeitem" aria-selected={selected} aria-label={sessionTitle(entry.session)} aria-description={description} data-session-row={entry.session.id} data-row-key={`session:${entry.session.id}`} tabIndex={0}
              className={`${styles.searchRow}${selected ? ` ${styles.selected}` : ''}`} onClick={() => select(entry)}
              onKeyDown={event => openOnEnter(event, () => select(entry))}>
            <span className={styles.searchHeading}>
              {mark}
              <span className={styles.searchTitle}>{sessionTitle(entry.session)}</span>
              {badge}
            </span>
            <span className={styles.searchMeta}><span className={styles.searchWorkspace}>{workspaceName(entry.session.workspaceId)}</span></span>
          </li>
          : <li key={entry.session.id} role="treeitem" aria-selected={selected} aria-label={sessionTitle(entry.session)} aria-description={description} data-session-row={entry.session.id} data-row-key={`session:${entry.session.id}`} tabIndex={0}
              className={`${styles.row}${selected ? ` ${styles.selected}` : ''}${menuOpen ? ` ${styles.menuOpen}` : ''}${dragging?.sessionId === entry.session.id ? ` ${styles.dragging}` : ''}${dragging?.over?.id === entry.session.id ? ` ${dragging.over.half === 'before' ? styles.dropBefore : styles.dropAfter}` : ''}`}
              onClick={() => select(entry)} onKeyDown={event => openOnEnter(event, () => select(entry))}
              onContextMenu={event => { event.preventDefault(); openMenu(event, entry); }}
              onPointerDown={event => rowPointerDown(event, entry)} onPointerMove={rowPointerMove} onPointerUp={rowPointerEnd} onPointerCancel={rowPointerEnd}>
            {mark}
            <span className={styles.title} title={sessionTitle(entry.session)}>{sessionTitle(entry.session)}</span>
            {badge}
            <span className={styles.resting}>
              {!badgeText && <span className={styles.time}>{relativeTime(entry.session.updatedAt, entry.session.createdAt, now)}</span>}
              {entry.session.forkedFrom && <span className={styles.pin} role="img" aria-label="分叉会话"><ForkIcon /></span>}
              {entry.session.pinned && <span className={styles.pin} role="img" aria-label="已置顶"><PinIcon /></span>}
            </span>
            <span className={styles.actions} onClick={stop}>
              <button type="button" className={styles.iconButton} aria-label={`会话“${sessionTitle(entry.session)}”的操作`} title="更多操作" onClick={event => openMenu(event, entry)}><EllipsisIcon /></button>
            </span>
          </li>;
      })}
    </ol>
    {rows.length > visible.length && !search && <button type="button" className={styles.watermark} aria-expanded={false} onClick={() => setWatermark(current => {
      const remaining = rows.length - visible.length;
      return remaining <= 5 ? rows.length : Math.min(rows.length, Math.max(current, limit) + 5);
    })}>展开其余 {rows.length - visible.length} 个会话</button>}
    {!search && rows.length === visible.length && watermark > WATERMARK_BASE && <button type="button" className={styles.watermark} aria-expanded={true} onClick={() => setWatermark(WATERMARK_BASE)}>收起</button>}
    {search && !rows.length && <p className={styles.empty}>无匹配会话</p>}
    {search && rows.length > visible.length && <p className={styles.limit}>仅显示前 {visible.length} 条结果，请缩小搜索范围。</p>}
    {dragging && (() => {
      const entry = rows.find(item => item.session.id === dragging.sessionId);
      return entry ? <div className={styles.ghost} style={{ left: dragging.x + 10, top: dragging.y + 8 }} aria-hidden="true">{sessionTitle(entry.session)}</div> : null;
    })()}
    {menu && <RowMenu anchor={menu} label="会话操作" items={menuItems()} dismiss={() => setMenu(undefined)} />}
    {management.dialog}
    {management.feedback}
    {handoffFor && <HandoffModalHost runtime={runtime} sourceSessionId={handoffFor} close={() => setHandoffFor(undefined)} busy={false} />}
  </div>;
}

function openOnEnter(event: ReactKeyboardEvent<HTMLElement>, open: () => void): void {
  if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  open();
}

/** The strip's clicks stay in the strip: the ··· button acts without also opening the row. */
const stop = (event: ReactMouseEvent<HTMLElement>) => event.stopPropagation();

function StatusMark({ status }: { status: RowStatus }) {
  if (status === 'running') return <ActivityIndicator size={12} />;
  if (status === 'permission') return <KeyIcon className={styles.permission} />;
  if (status === 'form') return <QuestionIcon className={styles.form} />;
  return <span aria-hidden="true" className={`${styles.dot} ${styles[status]}`} />;
}
