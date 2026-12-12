import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Session } from '@aork/contracts/session';
import type { UiRuntime } from '@aork/sdk/client';
import type { CommandReceipt } from '@aork/sdk/durable';
import { AgentTypeChip, useSessionAgents } from './agent-type.js';
import { composerState } from './composer-draft.js';
import { useTimeline } from './data.js';
import { readFirstSendState, useFirstSendState, writeAgentChoice, type AgentChoice } from './first-send.js';
import { BotIcon } from './kit/index.js';
import { selectSession } from './session-management.js';
import css from './conversation.module.css';

interface SessionAgentProps {
  runtime: UiRuntime;
  session: Session;
  sessionOpen: boolean;
}

// Fork availability changes with completed turns, even when later turns fail or run.
const forkPointEvents = ['sessions.turnChanged'];

export function SessionAgent({ runtime, session, sessionOpen }: SessionAgentProps) {
  return <div className={css.headerAgent}>
    {session.status === 'archived'
      ? <div className={css.agentIdentity} data-agent-type={session.profile.providerId} title={`${session.providerLabel} · ${session.profile.name}`}>
        <BotIcon size={16} /><span>{session.providerLabel}</span>
      </div>
      : <SessionAgentPicker runtime={runtime} session={session} sessionOpen={sessionOpen} />}
  </div>;
}

function SessionAgentPicker({ runtime, session, sessionOpen }: SessionAgentProps) {
  const identity = runtime.bootstrap.access.identity ?? '';
  const sessionId = session.id;
  const { entries, error: agentsError, emptyText } = useSessionAgents(runtime);
  const { timeline } = useTimeline(runtime, sessionOpen ? sessionId : null, forkPointEvents);
  const { first } = useFirstSendState(identity, sessionId);
  const store = composerState(`aork.composer:${identity}:${sessionId}`);
  const composerLocked = useSyncExternalStore(store.subscribe, () => {
    const { draft, operation } = store.getSnapshot();
    return Boolean(operation || draft.uncertain);
  });
  const [error, setError] = useState('');
  const forkAttempt = useRef<{ key: string; commandId: string }>(undefined);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const replyTurns = new Set(timeline?.messages.filter(message => message.role === 'agent' && message.text.trim()).map(message => message.turnId));
  const forkPoint = timeline?.turns.findLast(turn => turn.state === 'completed' && replyTurns.has(turn.id));

  async function switchAgent(choice: AgentChoice) {
    const current = store.getSnapshot();
    if (!forkPoint || !sessionOpen || readFirstSendState(identity, sessionId).first || current.operation || current.draft.uncertain) return;
    const payload = {
      sourceSessionId: sessionId,
      sourceTurnId: forkPoint.id,
      ...(choice.profileId ? { profileId: choice.profileId } : { providerId: choice.providerId }),
    };
    const key = JSON.stringify(payload);
    if (forkAttempt.current?.key !== key) forkAttempt.current = { key, commandId: crypto.randomUUID() };
    const sourceHash = location.hash;
    store.setOperation('turn-control');
    setError('');
    try {
      const { result } = await runtime.command<CommandReceipt<Session>>('sessions.fork', payload, forkAttempt.current.commandId, { version: 1 });
      forkAttempt.current = undefined;
      writeAgentChoice(identity, choice);
      const target = composerState(`aork.composer:${identity}:${result.id}`);
      const targetDraft = target.getSnapshot().draft;
      if (!targetDraft.text && !targetDraft.attachments?.length && !targetDraft.uncertain) {
        target.save({ text: current.draft.text, attachments: current.draft.attachments ?? [], commandId: targetDraft.commandId });
      }
      if (mounted.current && location.hash === sourceHash) selectSession(result);
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : '创建续聊分叉失败，可重试');
    } finally {
      store.setOperation(null);
    }
  }

  return <>
    <AgentTypeChip runtime={runtime} entries={entries} error={agentsError} emptyText={emptyText}
      choice={{ providerId: session.profile.providerId, profileId: session.profile.id }}
      session={{ label: session.providerLabel, profileName: session.profile.name, canFork: sessionOpen && Boolean(forkPoint) }}
      onChange={choice => void switchAgent(choice)} disabled={composerLocked || Boolean(first)} />
    {error && <p className={`${css.error} ${css.agentError}`} role="alert">{error}</p>}
  </>;
}
