import type { AttachmentReference } from '@aork/contracts/input';
import { attachmentReferenceSchema, INPUT_LIMITS } from '@aork/contracts/input';
import type { NegotiatedInput } from '@aork/contracts/input';
import { useMemo, useSyncExternalStore } from 'react';
import { composerState } from './composer-draft.js';
import { negotiatedInputSchema } from '@aork/contracts/input';
import { sendTextSchema } from '@aork/contracts/session';
import type { AgentOptionRecord } from '@aork/contracts/session';
import type { ProviderDetection } from '@aork/contracts/agent';

/** What the new-Session surface hands the Session it just created: the first input waits here
 * until the Session's Agent is ready, then goes out once. Kept per tab, so a reload while the
 * Agent starts loses nothing and sends nothing twice. */
export interface FirstSend {
  text: string;
  attachments: AttachmentReference[];
  /** The mode and options chosen before the Agent advertised its own; applied once it has. */
  configuration: { modeId?: string | undefined; options: Record<string, string> };
  /** The selected thinking level only applies if its model is active after negotiation. */
  modelReasoning?: ModelReasoningChoice;
  /** Command identities kept across retries: a replayed receipt starts no second Run or Turn. */
  startCommandId: string;
  sendCommandId: string;
  /** Stopping during startup must keep an unsent message paused across a reload or reconnect. */
  paused?: true;
  /** The configuration used by an in-flight send. Retries reuse it with the original command ID. */
  expectedConfiguration?: { runId: string; revision: number };
}
const firstSendKey = (identity: string, sessionId: string) => `aork.firstSend:${identity}:${sessionId}`;
function read(key: string): unknown { try { return JSON.parse(sessionStorage.getItem(key) ?? 'null'); } catch { return null; /* storage unavailable: nothing is handed over */ } }
function write(key: string, value: unknown) { try { sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* the Session then starts without a pending first input */ } }
function remove(key: string) { try { sessionStorage.removeItem(key); } catch { /* nothing stored */ } }
function configurationOf(value: Record<string, unknown>): FirstSend['configuration'] {
  const modeId = typeof value.modeId === 'string' && value.modeId ? value.modeId : undefined;
  const options: Record<string, string> = {};
  if (value.options && typeof value.options === 'object' && !Array.isArray(value.options)) for (const [name, choice] of Object.entries(value.options as Record<string, unknown>)) if (typeof choice === 'string') options[name] = choice;
  return { ...(modeId !== undefined ? { modeId } : {}), options };
}

export interface ModelReasoningChoice { modelId: string; optionId: string; value: string }
export type SavedAgentConfiguration = FirstSend['configuration'] & { modelReasoning?: ModelReasoningChoice[] };

function isModelReasoningChoice(value: unknown): value is ModelReasoningChoice {
  if (!value || typeof value !== 'object') return false;
  const choice = value as Record<string, unknown>;
  return typeof choice.modelId === 'string' && typeof choice.optionId === 'string' && typeof choice.value === 'string';
}

export function savedAgentConfiguration(value: unknown): SavedAgentConfiguration {
  if (!value || typeof value !== 'object') return { options: {} };
  const raw = value as Record<string, unknown>;
  const configuration = configurationOf(raw);
  const modelReasoning = Array.isArray(raw.modelReasoning) ? raw.modelReasoning.filter(isModelReasoningChoice).slice(0, 16) : [];
  return modelReasoning.length ? { ...configuration, modelReasoning } : configuration;
}

export function rememberModelReasoning(configuration: SavedAgentConfiguration, choice: ModelReasoningChoice): SavedAgentConfiguration {
  return { ...configuration, modelReasoning: [choice, ...(configuration.modelReasoning ?? []).filter(item => item.modelId !== choice.modelId)].slice(0, 16) };
}
export function readFirstSend(identity: string, sessionId: string): FirstSend | undefined {
  const saved = read(firstSendKey(identity, sessionId));
  if (!saved || typeof saved !== 'object') return undefined;
  const value = saved as Record<string, unknown>;
  const attachments = attachmentReferenceSchema.array().max(INPUT_LIMITS.attachments).safeParse(value.attachments ?? []);
  if (typeof value.text !== 'string' || !value.text.trim() || !attachments.success || typeof value.startCommandId !== 'string' || typeof value.sendCommandId !== 'string') return undefined;
  const expectedConfiguration = sendTextSchema.shape.expectedConfiguration.safeParse(value.expectedConfiguration);
  return {
    text: value.text, attachments: attachments.data,
    configuration: configurationOf(value.configuration && typeof value.configuration === 'object' ? value.configuration as Record<string, unknown> : {}),
    ...(isModelReasoningChoice(value.modelReasoning) ? { modelReasoning: value.modelReasoning } : {}),
    startCommandId: value.startCommandId, sendCommandId: value.sendCommandId,
    ...(value.paused === true ? { paused: true } : {}),
    ...(expectedConfiguration.success && expectedConfiguration.data ? { expectedConfiguration: expectedConfiguration.data } : {}),
  };
}
export const writeFirstSend = (identity: string, sessionId: string, value: FirstSend) => write(firstSendKey(identity, sessionId), value);
export const clearFirstSend = (identity: string, sessionId: string) => remove(firstSendKey(identity, sessionId));

/** The Agent type the reader last picked, offered again on the next new Session. */
export interface AgentChoice { providerId: string; profileId?: string }
const choiceKey = (identity: string) => `aork.agentType:${identity}`;
export function readAgentChoice(identity: string): AgentChoice | undefined {
  const saved = read(choiceKey(identity));
  if (!saved || typeof saved !== 'object') return undefined;
  const value = saved as Record<string, unknown>;
  if (typeof value.providerId !== 'string') return undefined;
  return { providerId: value.providerId, ...(typeof value.profileId === 'string' ? { profileId: value.profileId } : {}) };
}
export const writeAgentChoice = (identity: string, choice: AgentChoice) => write(choiceKey(identity), choice);

/** What an Agent type last negotiated (its modes, models and options). The new-Session surface has
 * no Run to ask, so it offers these and the first Run applies the choice once it is ready. */
const optionsKey = (identity: string, providerId: string) => `aork.agentOptions:${identity}:${providerId}`;
export function readAgentOptions(identity: string, providerId: string): NegotiatedInput | undefined {
  const parsed = negotiatedInputSchema.safeParse(read(optionsKey(identity, providerId)));
  return parsed.success ? parsed.data : undefined;
}
export const writeAgentOptions = (identity: string, providerId: string, negotiated: NegotiatedInput) => write(optionsKey(identity, providerId), negotiated);
/** What the new-Session surface offers a type: what the Sessions owner kept from the type's latest Run, when that Run ran the adapter the type now shows; otherwise what this tab kept itself. A kept record of another adapter version is not offered: the type's choices may have changed with it. */
export function matchingAgentOptionRecord(choice: AgentChoice | undefined, kept: readonly AgentOptionRecord[] | undefined, detected: ProviderDetection | undefined) {
  return kept?.find(item => item.providerId === choice?.providerId && detected?.status === 'available' && detected.version === item.adapterVersion);
}

export function offeredAgentOptions(identity: string, choice: AgentChoice | undefined, kept: readonly AgentOptionRecord[] | undefined, detected: ProviderDetection | undefined): NegotiatedInput | undefined {
  if (!choice) return undefined;
  const record = matchingAgentOptionRecord(choice, kept, detected);
  return record?.negotiated ?? readAgentOptions(identity, choice.providerId);
}
/** The mode and options chosen for an Agent type, kept across Sessions. */
const configurationKey = (identity: string, providerId: string) => `aork.agentConfiguration:${identity}:${providerId}`;
export function readAgentConfiguration(identity: string, providerId: string): SavedAgentConfiguration {
  return savedAgentConfiguration(read(configurationKey(identity, providerId)));
}
export const writeAgentConfiguration = (identity: string, providerId: string, configuration: SavedAgentConfiguration) => write(configurationKey(identity, providerId), configuration);

/** Where a Session's first input is: shown by the transcript as the message waiting to go, and
 * driven by its composer. Shared in memory so both read one state; a fresh page reads the tab's
 * saved copy. */
export interface FirstSendState {
  first: FirstSend | undefined;
  /** What the composer is doing with it now. */
  stage: 'starting' | 'configuring' | 'sending' | '';
  /** Why it is not going anywhere, and can be retried or taken back into the draft. */
  error: string;
  /** Counts the reader's retries: an ended Agent starts again only when this moves. */
  retry: number;
  /** The reader asked the waiting input to stop: the composer ends the Run that carries it and its
   * deliver pipeline sends no further step. Cleared by a retry or a fresh input. */
  abort: boolean;
}
const emptyState: FirstSendState = Object.freeze({ first: undefined, stage: '', error: '', retry: 0, abort: false });
const stores = new Map<string, { state: FirstSendState; listeners: Set<() => void> }>();
function storeOf(identity: string, sessionId: string) {
  let store = stores.get(`${identity}:${sessionId}`);
  if (!store) {
    const key = `${identity}:${sessionId}`;
    const first = readFirstSend(identity, sessionId);
    const state = { ...emptyState, first };
    if (first?.paused) { state.abort = true; state.error = '消息已暂停，等待你确认发送。'; }
    store = { state, listeners: new Set() };
    stores.set(key, store);
  }
  return store;
}
export function readFirstSendState(identity: string, sessionId: string): FirstSendState { return storeOf(identity, sessionId).state; }
export function updateFirstSendState(identity: string, sessionId: string, patch: Partial<FirstSendState> | ((current: FirstSendState) => Partial<FirstSendState>)) {
  const store = storeOf(identity, sessionId);
  const next = { ...store.state, ...(typeof patch === 'function' ? patch(store.state) : patch) };
  if (next.first !== store.state.first) { if (next.first) writeFirstSend(identity, sessionId, next.first); else clearFirstSend(identity, sessionId); }
  // A reload between dispatch and acknowledgement must never dispatch again on its own.
  // Keep the command ID so an explicit retry can recover a receipt without duplicating a Turn.
  if (next.first && next.stage === 'sending' && store.state.stage !== 'sending') {
    writeFirstSend(identity, sessionId, { ...next.first, paused: true });
  }
  store.state = next;
  for (const listener of store.listeners) listener();
}
export function clearFirstSendState(identity: string, sessionId: string) {
  const key = `${identity}:${sessionId}`; const store = stores.get(key);
  if (store) { store.state = { ...emptyState }; for (const listener of store.listeners) listener(); }
  clearFirstSend(identity, sessionId);
}

/** The first-input state of one Session, re-rendering its readers on every change. */
export function useFirstSendState(identity: string, sessionId: string): FirstSendState {
  const { subscribe, read } = useMemo(() => {
    const key = `${identity}:${sessionId}`;
    const subscribe = (listener: () => void) => { const store = storeOf(identity, sessionId); store.listeners.add(listener); return () => { storeOf(identity, sessionId).listeners.delete(listener); }; };
    const read = () => storeOf(identity, sessionId).state;
    return { subscribe, read };
  }, [identity, sessionId]);
  return useSyncExternalStore(subscribe, read, read);
}

/** Keep the send ID on retry. A confirmed stopped Run needs a new start command,
 * since replaying the old receipt cannot bring its process back. */
export function retryFirstSend(identity: string, sessionId: string, stopped = false) {
  updateFirstSendState(identity, sessionId, current => {
    const retry = { retry: current.retry + 1, error: '', abort: false };
    if (!current.first || (!current.first.paused && !stopped)) return retry;
    const { paused: _paused, ...first } = current.first;
    return { ...retry, first: { ...first, startCommandId: crypto.randomUUID() } };
  });
}
/** Keep a waiting input paused during a manual stop or reconnect, including after a reload. */
export function abortFirstSend(identity: string, sessionId: string) {
  updateFirstSendState(identity, sessionId, current => ({
    abort: true, first: current.first && { ...current.first, paused: true },
  }));
}
/** The waiting input goes back to the Session's draft to be changed and sent again. It stays
 * waiting while the composer is mid-operation or holding an input of uncertain fate. */
export function takeBackFirstSend(identity: string, sessionId: string): boolean {
  const first = readFirstSendState(identity, sessionId).first;
  if (!first) return false;
  const composer = composerState(`aork.composer:${identity}:${sessionId}`);
  const { draft, operation } = composer.getSnapshot();
  if (operation || draft.uncertain || draft.text.trim()) return false;
  composer.save({ text: first.text, attachments: first.attachments, commandId: crypto.randomUUID() });
  clearFirstSendState(identity, sessionId);
  return true;
}
