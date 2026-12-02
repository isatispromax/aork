/** The docked composer of an existing Session: the composer card at the foot of the conversation
 * (deepseek-harness's InputBar as a sticky footer), with what stands above it — the queue of
 * inputs waiting to go, the Agent's task list — and the Session's own line under it. The cards
 * that take the composer over (an approval, a question) are the container's to seat above it. Sending is what it was (accepted once, queued
 * behind a running Turn, cancellable); what is new is that a message typed before the Session's
 * Agent is ready waits as the Session's first input and goes out by itself once it is. */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ViewProps } from '@aork/sdk/client';
import type { CommandReceipt } from '@aork/sdk/durable';
import type { ConfigurationChange, SessionInputContext } from '@aork/contracts/input';
import { SESSION_INPUT_EXTENSIONS, SESSION_INPUT_OPTIONS } from '@aork/contracts/input';
import { publicRunSchema } from '@aork/contracts/runtime';
import type { RuntimeRun } from '@aork/contracts/runtime';
import { sessionsProjectionSchema, sendTextSchema } from '@aork/contracts/session';
import type { SessionsProjection, Turn } from '@aork/contracts/session';
import { TOOL_SELECTION } from '@aork/contracts/tools';
import { Composer as ComposerCard } from './composer.js';
import { AgentTypeLabel } from './agent-type.js';
import { ConfigChips } from './config-chips.js';
import { AddContext, AttachmentList } from './attachments.js';
import { QueuePanel, TaskDock } from './dock.js';
import { abortFirstSend, clearFirstSendState, readFirstSendState, updateFirstSendState, useFirstSendState, writeAgentConfiguration, writeAgentOptions } from './first-send.js';
import type { FirstSend } from './first-send.js';
import { useSelection, useSessions, useTimeline } from './data.js';
import { composerState } from './composer-draft.js';
import chip from './chips.module.css';

const turnProgress = (turn: Turn) => ({ accepted: 0, queued: 0, removed: 4, dispatching: 1, running: 2, cancelling: 3, completed: 4, cancelled: 4, failed: 4, delivery_unknown: 4, interrupted: 4 })[turn.state];
const activeTurn = (turn: Turn | undefined) => turn && ['dispatching', 'running', 'cancelling'].includes(turn.state);
const queuedTurn = (turn: Turn) => turn.state === 'queued' || turn.state === 'accepted';
const failed = (failure: unknown, fallback: string) => failure instanceof Error ? failure.message : fallback;
const failureCode = (failure: unknown) => failure instanceof Error && 'code' in failure && typeof failure.code === 'string' ? failure.code : undefined;
/** Rejections after which the same draft is a new input: nothing was accepted. */
const rejectedSendCodes = new Set(['SESSION_QUEUE_FULL', 'INVALID_PAYLOAD', 'INVALID_REQUEST', 'REQUEST_TOO_LARGE', 'SESSION_TURN_ACTIVE', 'RUN_NOT_READY', 'SESSION_DISPATCH_PAUSED', 'SESSION_UNAVAILABLE', 'RUNTIME_UNAVAILABLE', 'RUN_INPUT_UNSUPPORTED', 'RUN_INPUT_TOO_LARGE', 'RUN_INPUT_FORMAT_UNSUPPORTED', 'RUN_CONFIGURATION_BUSY', 'RUN_CONFIGURATION_CHANGED', 'WORKSPACE_PATH_INVALID', 'WORKSPACE_FILE_FAILED', 'WORKSPACE_SYMLINK_REJECTED', 'WORKSPACE_FILE_TOO_LARGE', 'WORKSPACE_NOT_FILE', 'WORKSPACE_PATH_OUTSIDE', 'WORKSPACE_DIRECTORY_CHANGED', 'WORKSPACE_FILE_CHANGED']);
const stateLabels: Record<string, string> = { loading: '正在读取运行状态…', 'not-started': '尚未启动', starting: '正在启动 Agent…', ready: 'Agent 已就绪', stopping: '正在结束运行', stopped: '运行已结束', unknown: '运行状态未知' };
const firstStages: Record<string, string> = { starting: '正在启动 Agent…', configuring: '正在应用所选的模式与选项…', sending: '正在发送…' };

export function Composer({ runtime }: ViewProps) { const { sessionId } = useSelection(); return sessionId ? <SessionComposer key={sessionId} runtime={runtime} sessionId={sessionId} /> : null; }

function SessionComposer({ runtime, sessionId }: ViewProps & { sessionId: string }) {
  const identity = runtime.bootstrap.access.identity ?? '';
  const { overview, error: queryError } = useSessions(runtime, sessionId);
  const { timeline, error: timelineError } = useTimeline(runtime, sessionId);
  const pending = useFirstSendState(identity, sessionId);
  const [allowNewContext, setAllowNewContext] = useState(false);
  const queueCommands = useRef(new Map<string, string>());
  const store = composerState(`aork.composer:${identity}:${sessionId}`);
  const { draft, operation } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const busy = operation !== null;
  const [error, setError] = useState('');
  const [receivedTurn, setReceivedTurn] = useState<Turn>();
  const [cancel, setCancel] = useState<{ turnId: string; commandId: string }>();
  const [stopCommand, setStopCommand] = useState<{ runId: string; commandId: string }>();
  /** The configuration sequence this tab accepted, kept until a projection carrying it arrives:
   * snapshots older than the acceptance must not unlock the option chips again. */
  const [accepted, setAccepted] = useState<{ runId: string; sequence: number }>();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const entry = overview?.sessions.find(item => item.session.id === sessionId);
  const execution = entry && entry.execution.state !== 'not-started' ? entry.execution : undefined;
  const latched = accepted !== undefined && execution?.runId === accepted.runId && (execution.configuration?.sequence ?? 0) < accepted.sequence;
  const state = entry?.execution.state ?? 'loading';
  const queued = timeline?.turns.filter(queuedTurn) ?? [];
  const newContext = Boolean(execution && queued.some(item => item.runId !== execution.runId || item.generation !== execution.generation));
  const authoritative = entry?.currentTurn;
  // The receipt of a command is ahead of the projection until the next snapshot: the further of the two is the truth.
  const turn = receivedTurn && (!authoritative || (receivedTurn.id === authoritative.id ? turnProgress(receivedTurn) > turnProgress(authoritative) : receivedTurn.acceptanceOrder >= authoritative.acceptanceOrder)) ? receivedTurn : authoritative;
  const working = Boolean(activeTurn(turn));
  const configuring = Boolean(execution?.configuration && ['accepted', 'dispatching', 'delivery_unknown'].includes(execution.configuration.state));
  // A message goes out while the Agent is ready, or waits for it while the Session has no Agent
  // yet or its last one ended. An uncertain Run keeps the Workspace protected and takes nothing.
  const waiting = Boolean(pending.first);
  const canSend = Boolean(entry && entry.session.status === 'open' && entry.environment.status === 'open' && entry.environment.directory.status === 'available' && !queryError && !waiting && !configuring && ['not-started', 'starting', 'ready', 'stopped'].includes(entry.execution.state));
  useEffect(() => { if (receivedTurn && authoritative && ((authoritative.id === receivedTurn.id && turnProgress(authoritative) >= turnProgress(receivedTurn)) || authoritative.acceptanceOrder > receivedTurn.acceptanceOrder)) setReceivedTurn(undefined); }, [receivedTurn, authoritative]);

  // ── The first input: start the Agent, apply what was chosen for it, send it once ────────────
  const starting = useRef(false); const delivering = useRef(false); const attempted = useRef(-1);
  const runState = entry?.execution.state; const runReason = entry && entry.execution.state !== 'not-started' ? entry.execution.reason : undefined;
  useEffect(() => {
    const first = pending.first;
    if (!first || !entry || pending.error || starting.current) return;
    // A never-started Session starts at once; an ended Agent starts again only when the reader asks.
    const never = entry.execution.state === 'not-started';
    if (!never && !(entry.execution.state === 'stopped' && pending.retry !== attempted.current)) return;
    attempted.current = pending.retry;
    starting.current = true;
    updateFirstSendState(identity, sessionId, { stage: 'starting', error: '' });
    let live = true;
    runtime.command('sessions.startRun', { sessionId }, first.startCommandId, { version: 1 })
      .catch(failure => { if (live) updateFirstSendState(identity, sessionId, { stage: '', error: failed(failure, 'Agent 启动结果未确认') }); })
      .finally(() => { starting.current = false; });
    return () => { live = false; };
  }, [pending.first, pending.error, pending.retry, runState, runtime, identity, sessionId]);
  // An Agent that failed to start, or whose stop cannot be confirmed, leaves the input waiting with the reason.
  useEffect(() => {
    if (!pending.first || !entry || pending.error || (starting.current && !pending.abort)) return;
    if (entry.execution.state === 'unknown') updateFirstSendState(identity, sessionId, { stage: '', error: '上一次运行无法确认已停止，工作区保持保护；请先在「会话与运行详情」里核对。' });
    else if (entry.execution.state === 'stopped') updateFirstSendState(identity, sessionId, { stage: '', error: entry.execution.reason ?? 'Agent 未能启动。' });
  }, [pending.first, pending.error, runState, runReason, identity, sessionId]);
  const runId = execution?.runId; const runGeneration = execution?.generation; const negotiated = execution?.negotiated;
  const providerId = entry?.session.profile.providerId;
  // What this Run negotiated is what the new-Session surface offers for the type next: cache it per type.
  useEffect(() => {
    if (!negotiated || !providerId) return;
    writeAgentOptions(identity, providerId, negotiated);
  }, [identity, providerId, runId, runGeneration, negotiated?.revision]);
  useEffect(() => {
    const first = pending.first; const run = execution;
    if (!first || !run || run.state !== 'ready' || pending.error || delivering.current) return;
    delivering.current = true;
    void deliver(first, run).catch(failure => { if (mounted.current) updateFirstSendState(identity, sessionId, stopAsked() ? { stage: '' } : { stage: '', error: failed(failure, '发送结果未确认，可重试') }); }).finally(() => { delivering.current = false; });
  }, [pending.first, pending.error, runState, runId, runGeneration, negotiated?.revision]);
  /** Whether the reader asked the waiting input to stop; read fresh, since deliver outlives a render. */
  function stopAsked() { return readFirstSendState(identity, sessionId).abort; }
  /** Waits until the Run's configuration change lands; the Run is read again for each try. */
  async function settledConfiguration(id: string): Promise<RuntimeRun | undefined> {
    for (let tries = 0; tries < 60; tries++) {
      await new Promise(resolve => setTimeout(resolve, 250));
      try {
        const envelope = await runtime.snapshot<unknown>('sessions.overview', {});
        const found = sessionsProjectionSchema.parse(envelope.snapshot).sessions.find(item => item.execution.state !== 'not-started' && item.execution.runId === id);
        const current = found && found.execution.state !== 'not-started' ? publicRunSchema.parse(found.execution) : undefined;
        if (!current || current.state !== 'ready') return undefined;
        if (!current.configuration || !['accepted', 'dispatching'].includes(current.configuration.state)) return current;
      } catch { /* read again on the next try */ }
    }
    return undefined;
  }
  async function deliver(first: FirstSend, run: RuntimeRun) {
    if (stopAsked()) { updateFirstSendState(identity, sessionId, { stage: '' }); return; }
    // What was chosen for this Agent type before it advertised anything is applied first, one
    // setting at a time; a choice the Agent does not offer is dropped rather than guessed.
    if (run.negotiated && (first.configuration.modeId || Object.keys(first.configuration.options).length)) {
      updateFirstSendState(identity, sessionId, { stage: 'configuring' });
      let revision = run.negotiated.revision;
      const changes: ConfigurationChange[] = [];
      const mode = first.configuration.modeId;
      if (mode && run.negotiated.modes && mode !== run.negotiated.modes.currentModeId && run.negotiated.modes.availableModes.some(item => item.id === mode)) changes.push({ kind: 'mode', modeId: mode });
      for (const [id, value] of Object.entries(first.configuration.options)) { const option = run.negotiated.configOptions.find(item => item.id === id); if (option?.type === 'select' && option.currentValue !== value && option.options.some(choice => choice.value === value)) changes.push({ kind: 'option', configId: id, value }); }
      for (const change of changes) {
        await runtime.command<CommandReceipt<RuntimeRun>>('sessions.configureRun', { runId: run.runId, generation: run.generation, expectedRevision: revision, change }, crypto.randomUUID(), { version: 1 });
        if (stopAsked()) break;
        const settled = await settledConfiguration(run.runId);
        if (!settled) break;
        if (stopAsked()) break;
        revision = settled.negotiated?.revision ?? revision + 1;
      }
    }
    if (stopAsked()) { updateFirstSendState(identity, sessionId, { stage: '' }); return; }
    updateFirstSendState(identity, sessionId, { stage: 'sending' });
    await runtime.command('sessions.sendText', { sessionId, text: first.text, ...(first.attachments.length ? { attachments: first.attachments } : {}) }, first.sendCommandId, { version: 1 });
    clearFirstSendState(identity, sessionId);
  }

  // ── Sending into a ready Agent ────────────────────────────────────────────────────────────
  async function submit(retry = false) {
    const { draft: current, operation } = store.getSnapshot();
    if (operation || (!retry && (!canSend || current.uncertain))) return;
    const attempt = retry ? current.uncertain : { text: current.text, commandId: current.commandId, ...(current.attachments?.length ? { attachments: current.attachments } : {}) };
    if (!attempt?.text.trim()) return;
    const payload = { sessionId, text: attempt.text, ...(attempt.attachments?.length ? { attachments: attempt.attachments } : {}) };
    const checked = sendTextSchema.safeParse(payload);
    if (!checked.success) { setError(checked.error.issues[0]?.message ?? '输入无效'); return; }
    // No ready Agent yet: the message becomes the Session's waiting first input instead.
    if (execution?.state !== 'ready') {
      updateFirstSendState(identity, sessionId, { first: { text: attempt.text, attachments: attempt.attachments ?? [], configuration: { options: {} }, startCommandId: crypto.randomUUID(), sendCommandId: crypto.randomUUID() }, stage: '', error: '', retry: 0, abort: false });
      store.save({ text: '', attachments: [], commandId: crypto.randomUUID() });
      return;
    }
    store.setOperation('send');
    setError('');
    store.save({ ...current, uncertain: attempt });
    try {
      const receipt = await runtime.command<CommandReceipt<Turn>>('sessions.sendText', payload, attempt.commandId, { version: 1 });
      if (receipt.result.state !== 'queued' && receipt.result.state !== 'accepted') setReceivedTurn(receipt.result);
      const latest = store.getSnapshot().draft;
      store.save({ text: latest.commandId === attempt.commandId ? '' : latest.text, attachments: JSON.stringify(latest.attachments ?? []) === JSON.stringify(attempt.attachments ?? []) ? [] : latest.attachments ?? [], commandId: crypto.randomUUID() });
    } catch (failure) {
      if (rejectedSendCodes.has(String(failureCode(failure)))) { const { text, attachments = [] } = store.getSnapshot().draft; store.save({ text, attachments, commandId: crypto.randomUUID() }); }
      setError(failed(failure, '发送结果未确认'));
    } finally { store.setOperation(null); }
  }
  async function cancelTurn() {
    if (!turn || !activeTurn(turn) || turn.state === 'cancelling' || store.getSnapshot().operation || pending.stage) return;
    const attempt = cancel?.turnId === turn.id ? cancel : { turnId: turn.id, commandId: crypto.randomUUID() }; setCancel(attempt); store.setOperation('turn-control'); setError('');
    try { const receipt = await runtime.command<CommandReceipt<Turn>>('sessions.cancelTurn', { turnId: attempt.turnId }, attempt.commandId, { version: 1 }); setReceivedTurn(receipt.result); }
    catch (failure) { setError(failed(failure, '取消结果未确认，可重试')); }
    finally { store.setOperation(null); }
  }
  /** Stops the waiting first input: the Run that carries it is ended, the deliver pipeline halts
   * before sending, and the input falls to its error branch (重试启动 / 编辑消息). */
  async function stopFirstRun() {
    if (!firstStoppable || !runId || store.getSnapshot().operation) return;
    const attempt = stopCommand?.runId === runId ? stopCommand : { runId, commandId: crypto.randomUUID() }; setStopCommand(attempt);
    abortFirstSend(identity, sessionId); store.setOperation('turn-control'); setError('');
    try { await runtime.command('sessions.endRun', { runId: attempt.runId }, attempt.commandId, { version: 1 }); }
    catch (failure) { updateFirstSendState(identity, sessionId, { abort: false }); setError(failed(failure, '停止结果未确认，可重试')); }
    finally { store.setOperation(null); }
  }
  async function queueAction(name: 'removeQueuedTurn' | 'continueQueue', turnId?: string) {
    if (store.getSnapshot().operation) return;
    const key = name === 'removeQueuedTurn' ? `${name}:${turnId}` : `${name}:${execution?.runId}:${allowNewContext}`;
    const commandId = queueCommands.current.get(key) ?? crypto.randomUUID(); queueCommands.current.set(key, commandId);
    store.setOperation('turn-control'); setError('');
    try { await runtime.command(`sessions.${name}`, name === 'removeQueuedTurn' ? { turnId } : { sessionId, runId: execution?.runId, allowNewContext }, commandId, { version: 1 }); queueCommands.current.delete(key); }
    catch (failure) { setError(failed(failure, '队列操作结果未确认，可重试')); }
    finally { store.setOperation(null); }
  }
  async function configure(change: ConfigurationChange) {
    if (!execution || !execution.negotiated || configuring || busy) return;
    store.setOperation('turn-control'); setError('');
    try {
      const receipt = await runtime.command<CommandReceipt<RuntimeRun>>('sessions.configureRun', { runId: execution.runId, generation: execution.generation, expectedRevision: execution.negotiated.revision, change }, crypto.randomUUID(), { version: 1 });
      if (receipt.result.configuration?.sequence !== undefined) setAccepted({ runId: receipt.result.runId, sequence: receipt.result.configuration.sequence });
      // What was chosen on this Session is what the type starts from again on the next one.
      if (providerId) {
        const options = Object.fromEntries(execution.negotiated.configOptions.map(option => [option.id, String(option.currentValue)]));
        const chosen = change.kind === 'mode' ? { modeId: change.modeId, options } : { ...(execution.negotiated.modes ? { modeId: execution.negotiated.modes.currentModeId } : {}), options: { ...options, [change.configId]: String(change.value) } };
        writeAgentConfiguration(identity, providerId, chosen);
      }
    }
    catch (failure) { setError(failed(failure, '配置结果未确认，请刷新运行状态。')); }
    finally { store.setOperation(null); }
  }
  async function startRun() {
    if (busy || state !== 'not-started') return;
    store.setOperation('turn-control'); setError('');
    try { await runtime.command('sessions.startRun', { sessionId }, crypto.randomUUID(), { version: 1 }); }
    catch (failure) { setError(failed(failure, '运行操作失败')); }
    finally { store.setOperation(null); }
  }
  const attachments = draft.attachments ?? [];
  const locked = busy || Boolean(draft.uncertain) || waiting;
  const inputContext: SessionInputContext = { version: 1, sessionId, attachments, disabled: locked, onAttachmentsChange(next) { const { draft: current, operation } = store.getSnapshot(); if (!operation && !current.uncertain && !waiting) store.save({ ...current, attachments: next, commandId: crypto.randomUUID() }); } };
  const firstStage = waiting && !pending.error ? firstStages[pending.stage] ?? '' : '';
  const sendingNow = operation === 'send' || Boolean(firstStage) && pending.stage !== 'starting';
  // The waiting first input can be stopped while its Run exists but the message itself has not gone
  // out: starting once the Run is up (endRun), configuring until the pipeline halts. A startRun
  // still in flight has no Run to end, and a sent message cannot be taken back.
  const firstStoppable = waiting && !pending.error && Boolean(runId) && (runState === 'starting' || runState === 'ready') && (pending.stage === 'starting' || pending.stage === 'configuring');
  const primary = firstStoppable
    ? { kind: 'stop' as const, label: '停止', disabled: busy, onClick: () => void stopFirstRun() }
    : working && !draft.text.trim() && !waiting
      ? { kind: 'stop' as const, label: '取消当前轮次', disabled: busy || turn?.state === 'cancelling', onClick: () => void cancelTurn() }
      : { kind: sendingNow ? 'sending' as const : 'send' as const, label: working || entry?.dispatchPaused ? '加入队列' : '发送消息', disabled: busy || !canSend || !draft.text.trim() || Boolean(draft.uncertain), onClick: () => void submit() };
  const trouble = error || queryError || timelineError;
  const directoryLost = entry !== undefined && entry.environment.directory.status !== 'available';
  return <ComposerCard variant="docked" inputId={`message-${sessionId}`} value={draft.text} onChange={text => store.save({ ...store.getSnapshot().draft, text, commandId: crypto.randomUUID() })} onSubmit={() => void submit()} placeholder={firstStage || (working || entry?.dispatchPaused ? '追加消息（排队到本轮之后）…' : '描述你想完成的工作…')} maxLength={16000} inputLabel="消息输入" locked={locked}
    accessories={<AttachmentList attachments={attachments} disabled={locked} onRemove={item => inputContext.onAttachmentsChange(attachments.filter(value => value !== item))} />}
    leading={runtime.renderView(SESSION_INPUT_OPTIONS, inputContext)}
    trailing={<>
      {entry && <AgentTypeLabel runtime={runtime} providerId={entry.session.profile.providerId} />}
      {execution?.negotiated && <ConfigChips negotiated={execution.negotiated} current={{ modeId: execution.negotiated.modes?.currentModeId, options: Object.fromEntries(execution.negotiated.configOptions.map(option => [option.id, String(option.currentValue)])) }} pending={configuring || latched} disabled={busy || working} onChange={change => void configure(change)} />}
    </>}
    primary={primary}
    onStop={() => { if (firstStoppable) void stopFirstRun(); else void cancelTurn(); }}
    above={<>
      <QueuePanel runtime={runtime} queued={queued} timeline={timeline} paused={Boolean(entry?.dispatchPaused)} newContext={newContext} allowNewContext={allowNewContext} onAllowNewContext={setAllowNewContext} busy={busy} working={working} canSend={canSend} timelineError={timelineError} onRemove={id => void queueAction('removeQueuedTurn', id)} onContinue={() => void queueAction('continueQueue')} />
      <TaskDock plan={timeline?.plan} running={working} />
    </>}
    under={<>
      {operation === 'send' && <p className={chip.status} role="status">正在提交消息…</p>}
      {draft.uncertain && operation !== 'send' && <p className={chip.status} role="status">发送结果未确认。<button type="button" className={chip.link} disabled={busy} onClick={() => void submit(true)}>重试原输入</button>（重试会查询或受理同一条输入，不会创建另一轮）</p>}
      {pending.error && <p className={chip.status} role="alert" data-tone="error">{pending.error}</p>}
      {trouble && <p className={chip.status} role="alert" data-tone="error">{trouble}</p>}
      {!trouble && !pending.error && !firstStage && <p className={chip.status} data-run-state={state}>
        {state === 'not-started' && <>{stateLabels['not-started']} · <button type="button" className={chip.link} disabled={busy || !entry || entry.environment.status !== 'open'} onClick={() => void startRun()}>启动运行</button>，或直接发送消息</>}
        {state === 'starting' && stateLabels.starting}
        {state === 'ready' && (working || entry?.dispatchPaused ? 'Enter 加入队列 · Shift+Enter 换行 · 连按两次 Esc 停止' : 'Enter 发送 · Shift+Enter 换行')}
        {state === 'stopping' && stateLabels.stopping}
        {state === 'stopped' && <>{stateLabels.stopped} · 发送消息时会重新启动 Agent</>}
        {state === 'unknown' && stateLabels.unknown}
        {directoryLost && ' 目录不可用；历史仍保留，启动前须重新验证工作区。'}
      </p>}
    </>}
  />;
}

/** The "＋" panel of an existing Session: Workspace files as context, and under them the Session's
 * tools for its next Run and whatever other plugins let the reader attach. */
export function InputOptions({ runtime, context }: ViewProps) {
  if (!context || typeof context !== 'object' || !('version' in context) || !('sessionId' in context) || !('disabled' in context) || !('onAttachmentsChange' in context)) return null;
  const input = context as unknown as SessionInputContext;
  if (input.version !== 1 || typeof input.sessionId !== 'string' || typeof input.disabled !== 'boolean' || typeof input.onAttachmentsChange !== 'function') return null;
  return <SessionAddContext runtime={runtime} input={input} />;
}
function SessionAddContext({ runtime, input }: { runtime: ViewProps['runtime']; input: SessionInputContext }) {
  const [overview, setOverview] = useState<SessionsProjection>();
  useEffect(() => { let active = true; const stop = runtime.observeSnapshot<unknown>('sessions.overview', {}, { next(value) { if (active) { const parsed = sessionsProjectionSchema.safeParse(value); if (parsed.success) setOverview(parsed.data); } }, error() { /* the Session view reports its own failure */ } }, { owners: ['sessions'] }); return () => { active = false; void stop(); }; }, [runtime]);
  const entry = overview?.sessions.find(item => item.session.id === input.sessionId);
  const execution = entry && entry.execution.state !== 'not-started' ? entry.execution : undefined;
  const negotiated = execution?.negotiated;
  return <AddContext runtime={runtime} workspaceId={entry?.session.workspaceId} attachments={input.attachments} capabilities={{ text: !negotiated || negotiated.prompt.embeddedContext, image: negotiated?.prompt.image === true, audio: negotiated?.prompt.audio === true }} disabled={input.disabled} onAttachmentsChange={input.onAttachmentsChange}>
    {runtime.renderExtensions(SESSION_INPUT_EXTENSIONS, input)}
    {entry && <section aria-label="下次运行的工具" className={chip.label}>{runtime.renderView(TOOL_SELECTION)}</section>}
  </AddContext>;
}
