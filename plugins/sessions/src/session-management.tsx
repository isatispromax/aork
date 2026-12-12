import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Session, SessionsProjection } from '@aork/contracts/session';
import { readWorkbenchSelection, withWorkbenchSelection } from '@aork/contracts/workspace';
import type { UiRuntime, ViewProps } from '@aork/sdk/client';
import { sessionTitle } from './data.js';
import type { MenuItem } from './row-menu.js';
import styles from './session-rows.module.css';

type SessionTarget = Pick<Session, 'id' | 'workspaceId'>;
type ProjectedSession = SessionsProjection['sessions'][number];

export function selectSession(session: SessionTarget) {
  location.hash = withWorkbenchSelection(location.hash, {
    workspaceId: session.workspaceId, sessionId: session.id, creatingSession: false,
  });
}

export function useSessionManagement(runtime: UiRuntime) {
  const [renaming, setRenaming] = useState<Session>();
  const [deleting, setDeleting] = useState<Session>();
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const attempt = useRef<{ key: string; id: string }>(undefined);

  async function command(name: string, payload: Record<string, unknown>, success: string) {
    if (inFlight.current) return false;
    inFlight.current = true;
    setBusy(true);
    setError('');
    setStatus('');
    const key = JSON.stringify([name, payload]);
    if (attempt.current?.key !== key) attempt.current = { key, id: crypto.randomUUID() };
    try {
      await runtime.command(name, payload, attempt.current.id, { version: 1 });
      attempt.current = undefined;
      setStatus(success);
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '会话操作失败，请重试');
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function copy(session: Session, field: 'link' | 'id') {
    setError('');
    setStatus('');
    const url = new URL(location.pathname, location.origin);
    url.hash = withWorkbenchSelection('', { workspaceId: session.workspaceId, sessionId: session.id });
    try {
      await navigator.clipboard.writeText(field === 'link' ? url.href : session.id);
      setStatus(field === 'link' ? '已复制会话链接' : '已复制会话 ID');
    } catch {
      setError('复制失败，请重试');
    }
  }

  function restore(session: Session) {
    return command('sessions.unarchive', { id: session.id }, '会话已恢复');
  }

  function requestDelete(session: Session) {
    setError('');
    setDeleting(session);
  }

  async function deleteArchived(session: Session) {
    if (!await command('sessions.delete', { id: session.id }, '会话已删除')) return;
    setDeleting(undefined);
    const selection = readWorkbenchSelection(location.hash);
    if (selection.sessionId === session.id) {
      location.replace(`#${withWorkbenchSelection(location.hash, {
        workspaceId: null, sessionId: null, creatingSession: true, settings: selection.settings,
      })}`);
    }
  }

  function items({ session, execution, currentTurn }: ProjectedSession): MenuItem[] {
    const { id, pinned } = session;
    const archived = session.status === 'archived';
    const activeRun = execution.state !== 'not-started' && execution.state !== 'stopped';
    return [
      ...(archived ? [] : [
        { id: 'pin', label: pinned ? '取消置顶' : '置顶', disabled: busy, run: () => void command('sessions.setPin', { id, pinned: !pinned }, pinned ? '会话已取消置顶' : '会话已置顶') },
        { id: 'rename', label: '重命名…', run: () => setRenaming(session) },
        ...(currentTurn && !currentTurn.inherited && runtime.bootstrap.plugins.some(plugin => plugin.id === 'workbench') ? [
          { id: 'unread', label: '标记为未读', disabled: busy, run: () => void command('workbench.markUnread', { sessionId: id }, '会话已标记为未读') },
        ] : []),
      ]),
      { id: 'copy-link', label: '复制会话链接', separatorBefore: true, run: () => void copy(session, 'link') },
      { id: 'copy-id', label: '复制会话 ID', run: () => void copy(session, 'id') },
      archived
        ? { id: 'restore', label: '恢复会话', separatorBefore: true, disabled: busy, run: () => void restore(session) }
        : { id: 'archive', label: '归档会话', separatorBefore: true, disabled: busy || activeRun,
          title: activeRun ? '结束或核对运行后可以归档' : '归档后可在 设置 → 会话 中恢复',
          run: () => void command('sessions.archive', { id }, '会话已归档') },
    ];
  }

  const feedback = <>
    {error && !deleting && <p role="alert" className={styles.error}>{error}</p>}
    {status && <span role="status" className={styles.hidden}>{status}</span>}
  </>;
  const dialog = deleting ? createPortal(
    <DeleteDialog session={deleting} busy={busy} error={error} confirm={() => void deleteArchived(deleting)} close={() => {
      setError('');
      setDeleting(undefined);
    }} />, document.body,
  ) : renaming ? createPortal(<RenameDialog runtime={runtime} session={renaming} close={() => setRenaming(undefined)} />, document.body) : null;
  return { items, restore, requestDelete, busy, feedback, dialog };
}

function DeleteDialog({ session, busy, error, confirm, close }: {
  session: Session; busy: boolean; error: string; confirm(): void; close(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const node = dialog.current;
    node?.showModal();
    cancel.current?.focus();
    return () => { node?.close(); if (before?.isConnected) before.focus(); };
  }, []);
  return <dialog ref={dialog} className={styles.dialog} aria-labelledby={titleId} aria-describedby={descriptionId}
    onCancel={event => {
      event.preventDefault();
      if (!busy) close();
    }}>
    <form onSubmit={event => { event.preventDefault(); confirm(); }}>
      <h2 id={titleId}>删除会话</h2>
      <p className={styles.dialogDescription} id={descriptionId}>删除后，将无法在 Aork 的会话历史中查看或恢复「{sessionTitle(session)}」及其对话。</p>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <footer>
        <button ref={cancel} type="button" disabled={busy} onClick={close}>取消</button>
        <button type="submit" className={styles.danger} disabled={busy}>{busy ? '正在删除…' : '永久删除'}</button>
      </footer>
    </form>
  </dialog>;
}

function RenameDialog({ runtime, session, close }: { runtime: UiRuntime; session: Session; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(session.name ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const node = dialog.current;
    node?.showModal();
    return () => { node?.close(); if (before?.isConnected) before.focus(); };
  }, []);
  const trimmed = name.trim();
  async function submit() {
    if (busy || !trimmed) return;
    setBusy(true);
    setError('');
    try {
      await runtime.command('sessions.rename', { id: session.id, name: trimmed }, crypto.randomUUID(), { version: 1 });
      close();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '重命名结果未确认，可重试');
    } finally {
      setBusy(false);
    }
  }
  return <dialog ref={dialog} className={styles.dialog} aria-labelledby="session-rename-title" onCancel={event => {
    event.preventDefault();
    if (!busy) close();
  }}>
    <form onSubmit={event => { event.preventDefault(); void submit(); }} onKeyDown={event => {
      if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault();
    }}>
      <h2 id="session-rename-title">重命名会话</h2>
      <input className={styles.input} aria-label="会话名称" data-modal-autofocus maxLength={120} value={name} disabled={busy}
        autoFocus onFocus={event => event.target.select()} onChange={event => { setName(event.target.value); setError(''); }} />
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <footer>
        <button type="button" disabled={busy} onClick={close}>取消</button>
        <button type="submit" className={styles.primary} disabled={busy || !trimmed}>{busy ? '正在保存…' : '重命名'}</button>
      </footer>
    </form>
  </dialog>;
}
