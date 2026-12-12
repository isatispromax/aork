import { useRef, useState } from 'react';
import type { Session } from '@aork/contracts/session';
import { withWorkbenchSelection } from '@aork/contracts/workspace';
import type { UiRuntime } from '@aork/sdk/client';
import type { CommandReceipt } from '@aork/sdk/durable';
import { ForkIcon } from './icons.js';
import css from './turn.module.css';

export function ForkReplyButton({ runtime, sessionId, turnId }: { runtime: UiRuntime; sessionId: string; turnId: string }) {
  const commandId = useRef<string>(undefined);
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function fork() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    commandId.current ??= crypto.randomUUID();
    const sourceHash = location.hash;
    let leftSource = false;
    const watchNavigation = () => { leftSource = true; };
    addEventListener('hashchange', watchNavigation);
    try {
      const { result } = await runtime.command<CommandReceipt<Session>>(
        'sessions.fork', { sourceSessionId: sessionId, sourceTurnId: turnId }, commandId.current, { version: 1 },
      );
      commandId.current = undefined;
      if (!leftSource && location.hash === sourceHash) {
        location.hash = withWorkbenchSelection(sourceHash, {
          workspaceId: result.workspaceId, sessionId: result.id, creatingSession: false,
        });
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '分叉失败，请重试');
    } finally {
      removeEventListener('hashchange', watchNavigation);
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <span className={css.forkAction}>
    <button type="button" className={css.replyButton} disabled={busy} aria-label="从此回复分叉" aria-busy={busy}
      title={busy ? '正在创建分叉…' : '从此回复分叉'} onClick={() => void fork()}><ForkIcon /></button>
    {error && <span className={css.errorSummary} role="alert">{error}</span>}
  </span>;
}
