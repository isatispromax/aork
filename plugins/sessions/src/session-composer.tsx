/** The docked composer owns the draft, pending queue and activity above the input.
 * The first input waits for a ready Agent. During a Turn the reader can queue a new
 * message, interrupt and send it first, or guide an Agent that supports steering. */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ViewProps } from '@aork/sdk/client';
import type { CommandReceipt } from '@aork/sdk/durable';
import type { ConfigurationChange, SessionInputContext } from '@aork/contracts/input';
import { SESSION_DRAFT_ACTIONS, SESSION_INPUT_EXTENSIONS, SESSION_INPUT_OPTIONS, type SessionDraftContext } from '@aork/contracts/input';
import { publicRunSchema } from '@aork/contracts/runtime';
import type { RuntimeRun } from '@aork/contracts/runtime';
import { compareTurnOrder, sessionsProjectionSchema, sendTextSchema } from '@aork/contracts/session';
import type { QueuedTurnChange, SessionsProjection, Turn } from '@aork/contracts/session';
import { WORKBENCH_REOPEN_SESSION } from '@aork/contracts/workbench';
import { TOOL_SELECTION } from '@aork/contracts/tools';
import { Composer as ComposerCard } from './composer.js';
import { ConfigChips, PermissionChip } from './config-chips.js';
import { isReasoningSelect, permissionModeOption, primaryModel, reasoningOption } from './model-options.js';
import { AddContext, AttachmentList } from './attachments.js';
import { QueuePanel, TaskDock } from './dock.js';
import { ComposerActivity } from './composer-activity.js';
import { abortFirstSend, clearFirstSendState, readAgentConfiguration, readFirstSendState, rememberModelReasoning, updateFirstSendState, writeAgentConfiguration, writeAgentOptions } from './first-send.js';
import type { FirstSend, SavedAgentConfiguration } from './first-send.js';
import { runStatusText, useSelection, useSessions, useTimeline } from './data.js';
import { composerState } from './composer-draft.js';
import { deliveryLabels, followupActions, useFollowupMode, type Delivery } from './followup.js';
import { useRunControl } from './run-control.js';
import chip from './chips.module.css';

const turnProgress = (turn: Turn) => ({ accepted: 0, queued: 0, removed: 4, dispatching: 1, running: 2, cancelling: 3, completed: 4, cancelled: 4, failed: 4, delivery_unknown: 4, interrupted: 4 })[turn.state];
const activeTurn = (turn: Turn | undefined) => turn && ['dispatching', 'running', 'cancelling'].includes(turn.state);
const queuedTurn = (turn: Turn) => turn.state === 'queued' || turn.state === 'accepted';
const failed = (failure: unknown, fallback: string) => failure instanceof Error ? runStatusText(failure.message) : fallback;
const failureCode = (failure: unknown) => failure instanceof Error && 'code' in failure && typeof failure.code === 'string' ? failure.code : undefined;
/** Rejections after which the same draft is a new input: nothing was accepted. */
const rejectedSendCodes = new Set(['ATTACHMENT_UNAVAILABLE', 'SESSION_CONTEXT_UNAVAILABLE', 'SESSION_QUEUE_FULL', 'INVALID_PAYLOAD', 'INVALID_REQUEST', 'REQUEST_TOO_LARGE', 'SESSION_TURN_ACTIVE', 'RUN_NOT_READY', 'SESSION_DISPATCH_PAUSED', 'SESSION_UNAVAILABLE', 'RUNTIME_UNAVAILABLE', 'RUN_INPUT_UNSUPPORTED', 'RUN_INPUT_TOO_LARGE', 'RUN_INPUT_FORMAT_UNSUPPORTED', 'RUN_CONFIGURATION_BUSY', 'RUN_CONFIGURATION_CHANGED', 'WORKSPACE_PATH_INVALID', 'WORKSPACE_FILE_FAILED', 'WORKSPACE_SYMLINK_REJECTED', 'WORKSPACE_FILE_TOO_LARGE', 'WORKSPACE_NOT_FILE', 'WORKSPACE_PATH_OUTSIDE', 'WORKSPACE_DIRECTORY_CHANGED', 'WORKSPACE_FILE_CHANGED']);
const stateLabels: Record<string, string> = { loading: '正在读取运行状态…', 'not-started': '尚未启动', starting: '正在启动 Agent…', ready: 'Agent 已就绪', stopping: '正在结束运行', stopped: '运行已结束', unknown: '运行状态未知' };
const firstStages: Record<string, string> = { starting: '正在启动 Agent…', configuring: '正在应用所选的模式与选项…', sending: '正在发送…' };
const shortcut = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '') ? '⌘+Enter' : 'Ctrl+Enter';
const followupErrors = new Set(['FOLLOWUP_TARGET_CHANGED', 'STEER_TURN_ENDED', 'STEER_UNSUPPORTED', 'STEER_BUSY', 'STEER_INVALID', 'TURN_UNAVAILABLE']);

export function Composer(props: ViewProps) {
  const { sessionId } = useSelection();
  return sessionId ? <SessionComposer key={sessionId} {...props} sessionId={sessionId} /> : null;
}

function SessionComposer({ runtime, sessionId }: ViewProps & { sessionId: string }) {
  const identity = runtime.bootstrap.access.identity ?? '';
  const { mode } = useFollowupMode(identity);
  const { overview, projection, error: queryError } = useSessions(runtime, sessionId);
  const { timeline, error: timelineError } = useTimeline(runtime, sessionId);
  const [approvedRun, setApprovedRun] = useState<string>();
  const queueCommands = useRef(new Map<string, string>());
  const store = composerState(`aork.composer:${identity}:${sessionId}`);
  const { draft, operation } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const busy = operation !== null;
  const [error, setError] = useState('');
  const [receivedTurn, setReceivedTurn] = useState<Turn>();
  const [cancel, setCancel] = useState<{ turnId: string; commandId: string }>();
  /** The configuration sequence this tab accepted, kept until a projection carrying it arrives:
   * snapshots older than the acceptance must not unlock the option chips again. */
  const [accepted, setAccepted] = useState<{ runId: string; sequence: number }>();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const entry = overview?.sessions.find(item => item.session.id === sessionId);
  const taskExecution = projection?.sessions.find(item => item.session.id === sessionId)?.execution;
  const execution = entry && entry.execution.state !== 'not-started' ? entry.execution : undefined;
  const { state, canStart, canStop, sessionOpen, pending, awaitingStart, change, error: controlError } = useRunControl(runtime, sessionId, entry, queryError);
  const readyRun = state === 'ready' && execution?.state === 'ready' ? execution : undefined;
  const latched = accepted !== undefined && execution?.runId === accepted.runId && (execution.configuration?.sequence ?? 0) < accepted.sequence;
  const queued = timeline?.turns.filter(turn => queuedTurn(turn) && (!turn.sendNow || timeline.dispatchPaused)) ?? [];
  const paused = Boolean((timeline?.dispatchPaused ?? entry?.dispatchPaused) && (!timeline || queued.length > 0));
  const showQueueReconnect = paused && state === 'stopped' && queued.length > 0;
  const newContext = Boolean(readyRun && entry?.queueRequiresNewContext);
  const allowNewContext = Boolean(newContext && readyRun?.runId === approvedRun);
  const authoritative = entry?.currentTurn;
  // The receipt of a command is ahead of the projection until the next snapshot: the further of the two is the truth.
  const turn = receivedTurn && (!authoritative || (receivedTurn.id === authoritative.id ? turnProgress(receivedTurn) > turnProgress(authoritative) : compareTurnOrder(receivedTurn, authoritative) > 0)) ? receivedTurn : authoritative;
  const working = Boolean(activeTurn(turn));
  const followupTurn = working && turn?.state !== 'cancelling' && readyRun && !paused ? turn : undefined;
  const supportsGuide = readyRun?.negotiated?.prompt.steering === true;
  const { primary: defaultDelivery, modified } = followupActions(mode, supportsGuide);
  const edit = draft.edit;
  const inputValue = edit?.text ?? draft.text;
  const editingItem = edit && queued.find(item => item.id === edit.turnId);
  // The lock receipt may precede the timeline snapshot. Only a previously observed lock
  // can disappear. Until then cancellation must still release the lock on the Host.
  const [observedEdit, setObservedEdit] = useState<string>();
  const editId = edit?.editId;
  const lockId = editingItem?.queueEditId;
  useEffect(() => { if (!editId || lockId === editId) setObservedEdit(editId); }, [editId, lockId]);
  const editLost = Boolean(edit && timeline && lockId !== editId && (observedEdit === editId || lockId || !editingItem));
  const jumpToLatest = () => dispatchEvent(new CustomEvent(WORKBENCH_REOPEN_SESSION, { detail: { sessionId } }));
  const configurationPending = execution?.state === 'ready' && (latched || Boolean(execution.configuration && ['accepted', 'dispatching', 'delivery_unknown'].includes(execution.configuration.state)));
  // A message goes out while the Agent is ready, or waits for it while the Session has no Agent
  // yet or its last one ended. An uncertain Run keeps the Workspace protected and takes nothing.
  const waiting = Boolean(pending.first);
  useEffect(() => {
    if (!waiting) return;
    const pauseUnsent = () => {
      const current = readFirstSendState(identity, sessionId);
      if (!current.first || current.abort || current.error || current.stage === 'sending') return;
      abortFirstSend(identity, sessionId);
      updateFirstSendState(identity, sessionId, { stage: '', error: '网络已断开，恢复连接后请确认发送。' });
    };
    if (!navigator.onLine) pauseUnsent();
    window.addEventListener('offline', pauseUnsent);
    return () => window.removeEventListener('offline', pauseUnsent);
  }, [identity, sessionId, waiting]);
  const canSend = Boolean(sessionOpen && !waiting && !awaitingStart && !configurationPending && ['not-started', 'starting', 'ready', 'stopped'].includes(state));
  const canContinue = Boolean(paused && readyRun && canSend && !working && timeline && !timelineError && (!newContext || allowNewContext));
  useEffect(() => { if (receivedTurn && authoritative && ((authoritative.id === receivedTurn.id && turnProgress(authoritative) >= turnProgress(receivedTurn)) || compareTurnOrder(authoritative, receivedTurn) > 0)) setReceivedTurn(undefined); }, [receivedTurn, authoritative]);

  // ── The first input: start the Agent, apply what was chosen for it, send it once ────────────
  const starting = useRef(false); const delivering = useRef(false); const attempted = useRef<string>(undefined);
  const runState = entry?.execution.state;
  const runReason = execution?.reason && runStatusText(execution.reason);
  useEffect(() => {
    const first = pending.first;
    if (!first || !entry || pending.error || pending.abort || starting.current || !navigator.onLine) return;
    // A never-started Session starts at once, and so does an ended one for each input once the reader
    // sends or retries it: the Run continues the previous native session when the Agent can load it.
    const never = entry.execution.state === 'not-started';
    const attempt = `${first.startCommandId}:${pending.retry}`;
    if (!never && !(entry.execution.state === 'stopped' && attempt !== attempted.current)) return;
    attempted.current = attempt;
    starting.current = true;
    updateFirstSendState(identity, sessionId, { stage: 'starting', error: '' });
    let live = true;
    runtime.command('sessions.startRun', { sessionId }, first.startCommandId, { version: 1 })
      .catch(failure => { if (live) updateFirstSendState(identity, sessionId, { stage: '', error: failed(failure, 'Agent 启动结果未确认') }); })
      .finally(() => { starting.current = false; });
    return () => { live = false; };
  }, [pending.first, pending.error, pending.abort, pending.retry, runState, runtime, identity, sessionId]);
  // An Agent that failed to start, or whose stop cannot be confirmed, leaves the input waiting with the reason.
  useEffect(() => {
    if (!pending.first || !entry || pending.error || (starting.current && !pending.abort)) return;
    if (entry.execution.state === 'unknown') updateFirstSendState(identity, sessionId, { stage: '', error: '上一次运行无法确认已停止，工作区保持保护；请先在「会话与运行详情」里核对。' });
    else if (entry.execution.state === 'stopped') updateFirstSendState(identity, sessionId, { stage: '', error: pending.abort ? '消息已暂停，等待你确认发送。' : runReason ?? 'Agent 未能启动。' });
  }, [pending.first, pending.error, pending.abort, runState, runReason, identity, sessionId]);
  const runId = execution?.runId; const runGeneration = execution?.generation; const negotiated = execution?.negotiated;
  const providerId = entry?.session.profile.providerId;
  // What this Run negotiated is what the new-Session surface offers for the type next: cache it per type.
  useEffect(() => {
    if (!negotiated || !providerId) return;
    writeAgentOptions(identity, providerId, negotiated);
  }, [identity, providerId, runId, runGeneration, negotiated?.revision]);
  const configurationResult = execution?.configuration;
  useEffect(() => {
    if (!providerId || !negotiated || !accepted || accepted.runId !== runId
      || configurationResult?.sequence !== accepted.sequence || configurationResult.state !== 'applied') return;
    const model = primaryModel(negotiated);
    const thought = reasoningOption(negotiated);
    const options = Object.fromEntries(negotiated.configOptions.filter(option => !model || !isReasoningSelect(option))
      .map(option => [option.id, String(option.currentValue)]));
    let saved: SavedAgentConfiguration = { ...readAgentConfiguration(identity, providerId), modeId: negotiated.modes?.currentModeId, options };
    const change = configurationResult.change;
    if (model && thought && change.kind === 'option' && change.configId === thought.id) {
      saved = rememberModelReasoning(saved, { modelId: model.currentValue, optionId: thought.id, value: thought.currentValue });
    }
    writeAgentConfiguration(identity, providerId, saved);
  }, [identity, providerId, runId, accepted, negotiated?.revision, configurationResult?.sequence, configurationResult?.state]);
  useEffect(() => {
    const first = pending.first; const run = execution;
    if (!first || !run || run.state !== 'ready' || pending.error || pending.abort || delivering.current || pending.stage === 'sending' || !navigator.onLine) return;
    delivering.current = true;
    void deliver(first, run).catch(failure => {
      // The response can arrive while a different page is open. Do not retry an uncertain
      // request when the user comes back to this Session.
      const current = readFirstSendState(identity, sessionId);
      if (current.first && (current.first.sendCommandId === first.sendCommandId || failureCode(failure) === 'RUN_CONFIGURATION_CHANGED')) {
        updateFirstSendState(identity, sessionId, stopAsked() ? { stage: '' } : { stage: '', error: failed(failure, '发送结果未确认，可重试') });
      }
    }).finally(() => { delivering.current = false; });
  }, [pending.first, pending.error, pending.abort, runState, runId, runGeneration, negotiated?.revision]);
  /** Whether the reader asked the waiting input to stop; read fresh, since deliver outlives a render. */
  function stopAsked() { return readFirstSendState(identity, sessionId).abort; }
  /** Waits until the Run's configuration change lands; the Run is read again for each try. */
  async function settledConfiguration(id: string, operation: NonNullable<RuntimeRun['configuration']>): Promise<RuntimeRun | undefined> {
    for (let tries = 0; tries < 60; tries++) {
      await new Promise(resolve => setTimeout(resolve, 250));
      try {
        const envelope = await runtime.snapshot<unknown>('sessions.overview', {});
        const found = sessionsProjectionSchema.parse(envelope.snapshot).sessions.find(item => item.execution.state !== 'not-started' && item.execution.runId === id);
        const current = found && found.execution.state !== 'not-started' ? publicRunSchema.parse(found.execution) : undefined;
        if (!current || current.state !== 'ready') return undefined;
        const observed = current.configuration;
        if (!observed) continue;
        if (observed.id === operation.id && !['accepted', 'dispatching'].includes(observed.state)) return current;
        if (operation.sequence !== undefined && observed.sequence !== undefined && observed.sequence > operation.sequence) return current;
      } catch { /* read again on the next try */ }
    }
    return undefined;
  }
  async function deliver(first: FirstSend, run: RuntimeRun) {
    if (stopAsked()) { updateFirstSendState(identity, sessionId, { stage: '' }); return; }
    let expectedConfiguration = first.expectedConfiguration;
    // What was chosen for this Agent type before it advertised anything is applied first, one
    // setting at a time; a choice the Agent does not offer is dropped rather than guessed.
    if (!expectedConfiguration && run.negotiated && (first.configuration.modeId || Object.keys(first.configuration.options).length || first.modelReasoning)) {
      updateFirstSendState(identity, sessionId, { stage: 'configuring' });
      let advertised: NonNullable<RuntimeRun['negotiated']> = run.negotiated;
      const selected: ConfigurationChange[] = [];
      function matchesSelection(change: ConfigurationChange) {
        return change.kind === 'mode'
          ? advertised.modes?.currentModeId === change.modeId
          : advertised.configOptions.find(option => option.id === change.configId)?.currentValue === change.value;
      }
      async function apply(change: ConfigurationChange) {
        selected.push(change);
        if (matchesSelection(change)) return;
        const receipt = await runtime.command<CommandReceipt<RuntimeRun>>('sessions.configureRun', { runId: run.runId, generation: run.generation, expectedRevision: advertised.revision, change }, crypto.randomUUID(), { version: 1 });
        if (stopAsked()) return;
        const operation = receipt.result.configuration;
        if (!operation) throw new Error('Agent 选项未确认应用，请重试。');
        const settled = await settledConfiguration(run.runId, operation);
        if (stopAsked()) return;
        if (settled?.configuration && settled.configuration.id !== operation.id) {
          throw new Error('Agent 选项在发送前已被其他操作更改，请重试。');
        }
        if (!settled?.negotiated || settled.configuration?.state !== 'applied') {
          throw new Error(settled?.configuration?.reason ?? 'Agent 选项未确认应用，请重试。');
        }
        advertised = settled.negotiated;
        if (!matchesSelection(change)) {
          throw new Error('Agent 未应用所选选项，请重试。');
        }
      }
      const { modeId, options } = first.configuration;
      const permissions = permissionModeOption(advertised);
      const hasPermissionChoice = permissions?.options.some(item => item.value === options[permissions.id]);
      if (!hasPermissionChoice && modeId && advertised.modes?.availableModes.some(item => item.id === modeId)) {
        await apply({ kind: 'mode', modeId });
      }
      const modelId = primaryModel(advertised)?.id;
      const requestedModel = modelId ? options[modelId] : undefined;
      // Changing the model can refresh the settings it supports. Apply it before the other options.
      const optionIds = modelId ? new Set([modelId, ...Object.keys(options)]) : new Set(Object.keys(options));
      for (const id of optionIds) {
        if (stopAsked()) break;
        const value = options[id];
        const option = advertised.configOptions.find(item => item.id === id);
        if (option && isReasoningSelect(option) && requestedModel !== undefined && primaryModel(advertised)?.currentValue !== requestedModel) continue;
        if (option?.type === 'select' && value !== undefined && option.options.some(choice => choice.value === value)) {
          await apply({ kind: 'option', configId: id, value });
        } else if (option?.type === 'boolean' && (value === 'true' || value === 'false')) {
          await apply({ kind: 'option', configId: id, value: value === 'true' });
        }
      }
      const modelReasoning = first.modelReasoning;
      const thought = reasoningOption(advertised);
      if (!stopAsked() && modelReasoning && thought && primaryModel(advertised)?.currentValue === modelReasoning.modelId
        && thought.id === modelReasoning.optionId && thought.options.some(choice => choice.value === modelReasoning.value)) {
        await apply({ kind: 'option', configId: thought.id, value: modelReasoning.value });
      }
      if (!stopAsked() && selected.some(change => !matchesSelection(change))) {
        throw new Error('Agent 应用新选项时更改了先前选择，请检查选项后重试。');
      }
      expectedConfiguration = { runId: run.runId, revision: advertised.revision };
    }
    if (stopAsked()) { updateFirstSendState(identity, sessionId, { stage: '' }); return; }
    updateFirstSendState(identity, sessionId, {
      stage: 'sending',
      ...(expectedConfiguration && !first.expectedConfiguration ? { first: { ...first, expectedConfiguration } } : {}),
    });
    try {
      await runtime.command('sessions.sendText', { sessionId, text: first.text, ...(first.attachments.length ? { attachments: first.attachments } : {}), ...(expectedConfiguration ? { expectedConfiguration } : {}) }, first.sendCommandId, { version: 1 });
    } catch (failure) {
      if (expectedConfiguration && failureCode(failure) === 'RUN_CONFIGURATION_CHANGED') {
        const { expectedConfiguration: _stale, ...retry } = first;
        updateFirstSendState(identity, sessionId, { first: { ...retry, sendCommandId: crypto.randomUUID() } });
      }
      throw failure;
    }
    clearFirstSendState(identity, sessionId);
  }

  // ── Sending into a ready Agent ────────────────────────────────────────────────────────────
  async function submit(delivery: Delivery = 'queue', retry = false) {
    const { draft: current, operation } = store.getSnapshot();
    if (!navigator.onLine || operation || current.edit || (!retry && (!canSend || current.uncertain))) return;
    if (!retry && delivery !== 'queue' && (!followupTurn || followupTurn.pendingGuideId)) return;
    const attempt = retry ? current.uncertain : {
      text: current.text, commandId: current.commandId,
      ...(delivery !== 'queue' && followupTurn ? { followup: { delivery, turnId: followupTurn.id } } : {}),
      ...(current.attachments?.length ? { attachments: current.attachments } : {}),
    };
    if (!attempt?.text.trim()) return;
    const payload = { sessionId, text: attempt.text, ...(attempt.attachments?.length ? { attachments: attempt.attachments } : {}),
      ...(attempt.followup ? { followup: attempt.followup } : {}) };
    const checked = sendTextSchema.safeParse(payload);
    if (!checked.success) { setError(checked.error.issues[0]?.message ?? '输入无效'); return; }
    // A retry must reach the receipt lookup with its original command ID even after the Run ends.
    if (!retry && execution?.state !== 'ready') {
      updateFirstSendState(identity, sessionId, { first: { text: attempt.text, attachments: attempt.attachments ?? [], configuration: { options: {} }, startCommandId: crypto.randomUUID(), sendCommandId: crypto.randomUUID() }, stage: '', error: '', retry: 0, abort: false });
      store.save({ text: '', attachments: [], commandId: crypto.randomUUID() });
      return;
    }
    store.setOperation('send');
    setError('');
    store.save({ ...current, uncertain: attempt });
    try {
      const receipt = await runtime.command<CommandReceipt<Turn>>('sessions.sendText', payload, attempt.commandId, { version: 1 });
      if (attempt.followup) jumpToLatest();
      else if (!queuedTurn(receipt.result)) setReceivedTurn(receipt.result);
      const latest = store.getSnapshot().draft;
      store.save({ text: latest.commandId === attempt.commandId ? '' : latest.text, attachments: JSON.stringify(latest.attachments ?? []) === JSON.stringify(attempt.attachments ?? []) ? [] : latest.attachments ?? [], commandId: crypto.randomUUID() });
    } catch (failure) {
      const code = String(failureCode(failure));
      if (rejectedSendCodes.has(code) || followupErrors.has(code)) { const { text, attachments = [] } = store.getSnapshot().draft; store.save({ text, attachments, commandId: crypto.randomUUID() }); }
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
  async function queueAction(name: 'removeQueuedTurn' | 'continueQueue' | 'changeQueuedTurn', payload: QueuedTurnChange | { turnId: string } | { sessionId: string; runId: string; allowNewContext: boolean }) {
    if (store.getSnapshot().operation) return;
    const key = `${name}:${JSON.stringify(payload)}`;
    const commandId = queueCommands.current.get(key) ?? crypto.randomUUID(); queueCommands.current.set(key, commandId);
    store.setOperation('turn-control'); setError('');
    try {
      await runtime.command(`sessions.${name}`, payload, commandId, { version: 1 });
      queueCommands.current.delete(key);
      if ('action' in payload && payload.action === 'sendNow') jumpToLatest();
      return true;
    }
    catch (failure) {
      switch (failureCode(failure)) {
        case 'RUN_NOT_READY':
          setError('Agent 运行状态已变化，请等待状态更新后重试。');
          break;
        case 'QUEUE_NEW_CONTEXT_CONFIRMATION_REQUIRED':
          setError('请确认在本次连接中发送待发消息，再继续队列。');
          break;
        case 'QUEUE_EDIT_EXPIRED':
        case 'TURN_ALREADY_DISPATCHED':
          if ('action' in payload && payload.action === 'unlock') return true;
          setError(failed(failure, '消息已解锁，请确认队列状态。'));
          break;
        default:
          setError(failed(failure, '队列操作结果未确认，可重试'));
      }
    }
    finally { store.setOperation(null); }
  }
  const changeQueue = (change: QueuedTurnChange) => queueAction('changeQueuedTurn', change);
  async function beginEdit(turnId: string, text: string) {
    const editId = crypto.randomUUID();
    if (!await changeQueue({ action: 'lock', turnId, editId, expectedText: text })) return;
    store.save({ ...store.getSnapshot().draft, edit: { turnId, editId, text } });
    requestAnimationFrame(() => document.getElementById(`message-${sessionId}`)?.focus({ preventScroll: true }));
  }
  async function finishEdit(save: boolean) {
    if (!edit || busy) return;
    const { turnId, editId, text } = edit;
    if (save && (!text.trim() || editLost)) return;
    if (save) {
      const checked = sendTextSchema.shape.text.safeParse(text);
      if (!checked.success) { setError(checked.error.issues[0]?.message ?? '输入无效'); return; }
    }
    if (!editLost && !await changeQueue(save ? { action: 'edit', turnId, editId, text } : { action: 'unlock', turnId, editId })) return;
    const { edit: _closed, ...original } = store.getSnapshot().draft;
    store.save(original);
  }
  async function configure(change: ConfigurationChange) {
    if (execution?.state !== 'ready' || !execution.negotiated || configurationPending || turn?.state === 'cancelling' || !sessionOpen || store.getSnapshot().operation) return;
    const currentValue = change.kind === 'mode' ? execution.negotiated.modes?.currentModeId
      : execution.negotiated.configOptions.find(option => option.id === change.configId)?.currentValue;
    if (currentValue === (change.kind === 'mode' ? change.modeId : change.value)) return;
    store.setOperation('turn-control'); setError('');
    try {
      const receipt = await runtime.command<CommandReceipt<RuntimeRun>>('sessions.configureRun', { runId: execution.runId, generation: execution.generation, expectedRevision: execution.negotiated.revision, change, duringTurn: true }, crypto.randomUUID(), { version: 1 });
      if (receipt.result.configuration?.sequence !== undefined) setAccepted({ runId: receipt.result.runId, sequence: receipt.result.configuration.sequence });
    }
    catch (failure) { setError(failed(failure, '配置结果未确认，请刷新运行状态。')); }
    finally { store.setOperation(null); }
  }
  const attachments = draft.attachments ?? [];
  const locked = busy || Boolean(draft.uncertain) || waiting;
  const inputContext: SessionInputContext = { version: 1, sessionId, attachments, disabled: locked || Boolean(edit), onAttachmentsChange(next) { const { draft: current, operation } = store.getSnapshot(); if (!operation && !current.uncertain && !current.edit && !waiting) store.save({ ...current, attachments: next, commandId: crypto.randomUUID() }); } };
  const actions: SessionDraftContext = {
    sessionId, ...(entry ? { workspaceId: entry.session.workspaceId } : {}),
    text: draft.text, disabled: locked, hasAttachments: attachments.length > 0,
    replaceText(text) {
      const current = store.getSnapshot();
      if (locked || current.operation || current.draft !== draft || text.length > 16000) return;
      store.save({ ...draft, text, commandId: crypto.randomUUID() });
      document.getElementById('message-' + sessionId)?.focus();
    },
  };
  const firstStage = waiting && !pending.error ? firstStages[pending.stage] ?? '' : '';
  const sendingNow = operation === 'send' || Boolean(firstStage) && pending.stage !== 'starting';
  // The waiting first input can be stopped while its Run exists but the message itself has not gone
  // out: starting once the Run is up (endRun), configuring until the pipeline halts. A startRun
  // still in flight has no Run to end, and a sent message cannot be taken back.
  const firstStoppable = waiting && !pending.error && canStop && (pending.stage === 'starting' || pending.stage === 'configuring');
  const delivery = followupTurn ? defaultDelivery : 'queue';
  const canSubmit = canSend && !locked && Boolean(inputValue.trim());
  const send = () => edit ? void finishEdit(true) : void submit(delivery);
  const primary = edit
    ? { kind: 'send' as const, label: '保存排队消息', disabled: busy || editLost || !edit.text.trim(), onClick: send }
    : firstStoppable
    ? { kind: 'stop' as const, label: '停止', disabled: busy, onClick: () => void change('stop') }
    : working && !draft.text.trim() && !waiting
      ? { kind: 'stop' as const, label: '取消当前轮次', disabled: busy || turn?.state === 'cancelling', onClick: () => void cancelTurn() }
      : { kind: sendingNow ? 'sending' as const : 'send' as const, label: working || paused ? deliveryLabels[delivery] : '发送消息',
        disabled: !canSubmit || Boolean(delivery === 'guide' && followupTurn?.pendingGuideId), onClick: send };
  const configurationError = execution?.state === 'ready' && configurationResult?.state === 'failed' ? configurationResult.reason : undefined;
  const headerControls = runtime.bootstrap.ui.providers['aork.sessions.header@1'] === 'sessions:header';
  const trouble = error || queryError || timelineError || configurationError || (!headerControls && controlError);
  const startFailure = state === 'stopped' && !execution?.processIdentity && !pending.first ? runReason : undefined;
  const showRunHint = (!trouble && !pending.error && !firstStage) || ((state === 'stopped' || state === 'not-started') && !waiting)
    || Boolean(followupTurn && inputValue.trim() && !waiting);
  const directoryLost = entry !== undefined && entry.environment.directory.status !== 'available';
  const configLocked = !sessionOpen || state !== 'ready' || locked || Boolean(edit) || turn?.state === 'cancelling';
  const currentConfig = {
    modeId: negotiated?.modes?.currentModeId,
    options: Object.fromEntries(negotiated?.configOptions.map(option => [option.id, String(option.currentValue)]) ?? []),
  };
  const placeholder = edit ? '编辑排队消息…' : delivery === 'guide' ? '引导当前任务…'
    : working || paused ? '追加消息（排队到本轮之后）…' : '描述你想完成的工作…';
  const alternatives: Delivery[] = delivery === 'guide' ? ['queue', 'startNow'] : supportsGuide ? ['startNow', 'guide'] : ['startNow'];
  return <ComposerCard variant="docked" inputId={`message-${sessionId}`} value={inputValue}
    onChange={text => {
      const { draft: current } = store.getSnapshot();
      store.save(current.edit ? { ...current, edit: { ...current.edit, text } } : { ...current, text, commandId: crypto.randomUUID() });
    }} onSubmit={send} modifiedSubmit={followupTurn && !edit && inputValue.trim()
      ? { label: deliveryLabels[modified], disabled: !canSubmit || Boolean(modified !== 'queue' && followupTurn.pendingGuideId), run: () => void submit(modified) } : undefined}
    placeholder={firstStage || placeholder} maxLength={16000} inputLabel="消息输入" locked={locked}
    accessories={edit ? <div className={chip.editBar}>
      <span>{editLost ? '此消息已解锁，请复制需要保留的修改' : '编辑排队消息'}</span>
      <button type="button" className={chip.link} disabled={busy} onClick={() => void finishEdit(false)}>取消编辑</button>
    </div> : <>
      {runtime.renderExtensions(SESSION_DRAFT_ACTIONS, actions)}
      <AttachmentList attachments={attachments} disabled={locked} onRemove={item => inputContext.onAttachmentsChange(attachments.filter(value => value !== item))} />
    </>}
    leading={<>
      {runtime.renderView(SESSION_INPUT_OPTIONS, inputContext)}
      {negotiated && <PermissionChip negotiated={negotiated} current={currentConfig} pending={configurationPending} disabled={configLocked} onChange={change => void configure(change)} />}
    </>}
    trailing={negotiated && <ConfigChips negotiated={negotiated} current={currentConfig} pending={configurationPending} disabled={configLocked} onChange={change => void configure(change)} />}
    primary={primary}
    onStop={() => { if (edit) void finishEdit(false); else if (firstStoppable) void change('stop'); else void cancelTurn(); }}
    above={<>
      <TaskDock plan={timeline?.plan} running={working} />
      <ComposerActivity runtime={runtime} timeline={timeline} execution={taskExecution} />
      <QueuePanel queued={queued} timeline={timeline} paused={paused} newContext={newContext} allowNewContext={allowNewContext}
        onAllowNewContext={value => setApprovedRun(value ? readyRun?.runId : undefined)} busy={busy}
        onRemove={turnId => void queueAction('removeQueuedTurn', { turnId })}
        onSendNow={followupTurn && !followupTurn.pendingGuideId && canSend
          ? turnId => void changeQueue({ action: 'sendNow', turnId, activeTurnId: followupTurn.id }) : undefined}
        onMove={(turnId, beforeTurnId) => void changeQueue({ action: 'move', turnId, beforeTurnId })}
        onEdit={edit || locked ? undefined : beginEdit} editingTurnId={edit?.turnId}
        onUnlock={turnId => {
          const editId = queued.find(item => item.id === turnId)?.queueEditId;
          if (editId) void changeQueue({ action: 'unlock', turnId, editId });
        }}
        action={showQueueReconnect ? { label: '重新连接 Agent', disabled: busy || !canStart, run: () => void change('start') }
          : readyRun ? { label: '继续队列', disabled: busy || !canContinue, run: () => { if (canContinue) void queueAction('continueQueue', { sessionId, runId: readyRun.runId, allowNewContext }); } } : undefined} />
    </>}
    under={<>
      {operation === 'send' && <p className={chip.status} role="status">正在提交消息…</p>}
      {draft.uncertain && operation !== 'send' && <p className={chip.status} role="status">发送结果未确认。<button type="button" className={chip.link} disabled={busy} onClick={() => void submit('queue', true)}>重试原输入</button>（重试会查询或受理同一条输入，不会创建另一轮）</p>}
      {pending.error && <p className={chip.status} role="alert" data-tone="error">{pending.error}</p>}
      {trouble && <p className={chip.status} role="alert" data-tone="error">{trouble}</p>}
      {startFailure && <p className={chip.status} role="alert" data-tone="error">{startFailure}</p>}
      {execution?.state === 'ready' && runReason && <p className={chip.status} role="status" data-tone="warning">{runReason}</p>}
      {showRunHint && <p className={chip.status} data-run-state={state}>
        {state === 'not-started' && <>{stateLabels['not-started']} · <button type="button" className={chip.link} disabled={busy || !canStart} onClick={() => void change('start')}>启动运行</button>，或直接发送消息</>}
        {state === 'starting' && stateLabels.starting}
        {state === 'ready' && (edit ? 'Enter 保存 · Shift+Enter 换行' : followupTurn && inputValue.trim() ? <span className={chip.followups}>
          <span>Enter {deliveryLabels[delivery]}</span>
          {alternatives.map(action => <button key={action} type="button" className={chip.link} aria-label={deliveryLabels[action]}
            title={action === 'startNow' ? '中断当前响应，优先发送此消息' : action === 'guide' ? '不打断当前任务，补充指令' : '当前任务结束后按顺序发送'}
            disabled={!canSubmit || Boolean(action !== 'queue' && followupTurn.pendingGuideId)}
            onClick={() => void submit(action)}>{action === modified && <kbd>{shortcut}</kbd>}{deliveryLabels[action]}</button>)}
        </span> : working || paused ? `Enter ${deliveryLabels[delivery]} · Shift+Enter 换行 · 连按两次 Esc 停止` : 'Enter 发送 · Shift+Enter 换行')}
        {state === 'stopping' && stateLabels.stopping}
        {state === 'stopped' && headerControls && (showQueueReconnect ? '重新连接后可继续队列' : '发送消息时自动连接 Agent')}
        {state === 'stopped' && !headerControls && <>{stateLabels.stopped}{!showQueueReconnect && <> · <button type="button" className={chip.link} disabled={busy || !canStart} onClick={() => void change('start')}>重新连接 Agent</button></>}</>}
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
  return <AddContext runtime={runtime} workspaceId={entry?.session.workspaceId} attachments={input.attachments} capabilities={{ text: !negotiated || negotiated.prompt.embeddedContext, image: negotiated?.prompt.image ?? true, unconfirmed: !negotiated, audio: negotiated?.prompt.audio === true }} disabled={input.disabled} onAttachmentsChange={input.onAttachmentsChange}>
    {runtime.renderExtensions(SESSION_INPUT_EXTENSIONS, input)}
    {entry && <section aria-label="下次运行的工具" className={chip.label}>{runtime.renderView(TOOL_SELECTION)}</section>}
  </AddContext>;
}
