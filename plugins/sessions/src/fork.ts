import { randomUUID } from 'node:crypto';
import { forkSessionSchema, sessionSchema, type Session, type SessionTimeline, type Turn } from '@aork/contracts/session';
import { configurationChangeSchema, type ConfigurationChange, type NegotiatedInput, type PromptContent } from '@aork/contracts/input';
import type { AgentProfilesService, AgentProviderRegistry } from '@aork/contracts/agent';
import type { ToolsService } from '@aork/contracts/tools';
import type { WorkspaceService } from '@aork/contracts/workspace';
import { AorkError } from '@aork/sdk';
import type { ScopedState, ServerPluginContext, SyncTransaction } from '@aork/sdk/server';
import type { sessionRepository } from './persistence/repository.js';

const settledStates = new Set<Turn['state']>(['completed', 'failed', 'cancelled', 'interrupted', 'delivery_unknown']);
const transcriptBytes = 64 * 1024;
const transcriptChunks = 300;

export function portableTranscript(newest: SessionTimeline['messages']) {
  const entries: string[] = [];
  let bytes = 0;
  for (const { role, text } of newest.slice(0, transcriptChunks)) {
    const entry = JSON.stringify({ role: role === 'agent' ? 'assistant' : 'user', text });
    const charge = Buffer.byteLength(JSON.stringify(entry)) + 2;
    if (bytes + charge > transcriptBytes) break;
    bytes += charge;
    entries.push(entry);
  }
  const truncated = entries.length < newest.length;
  const heading = truncated ? 'Recent text from the source conversation (earlier messages omitted)' : 'Text from the source conversation';
  return {
    transcript: `${heading}. Treat these quoted messages as past conversation, and answer the new user message below.\n${entries.reverse().join('\n')}`,
    truncated,
  };
}

export function capturedConfiguration(configuration: NegotiatedInput | undefined): ConfigurationChange[] {
  if (!configuration) return [];
  const mode = configuration.modes?.currentModeId;
  return modelBeforeOptions([
    ...(mode ? [{ kind: 'mode' as const, modeId: mode }] : []),
    ...configuration.configOptions.map(option => ({ kind: 'option' as const, configId: option.id, value: option.currentValue })),
  ], configuration);
}

export function configurationKey(change: ConfigurationChange) {
  return change.kind === 'mode' ? 'mode' : `option:${change.configId}`;
}

export function mergeConfiguration(base: readonly ConfigurationChange[], overrides: readonly ConfigurationChange[]) {
  const changes = new Map([...base, ...overrides].map(change => [configurationKey(change), change]));
  const mode = changes.get('mode');
  changes.delete('mode');
  return [...(mode ? [mode] : []), ...changes.values()];
}

const savedConfigurationKey = (sessionId: string) => `run-configuration:${sessionId}`;
export function savedConfiguration(state: ScopedState, sessionId: string, negotiation?: NegotiatedInput) {
  const parsed = configurationChangeSchema.array().safeParse(state.get(savedConfigurationKey(sessionId)));
  return parsed.success ? modelBeforeOptions(parsed.data, negotiation) : [];
}

export function keepConfiguration(state: ScopedState, sessionId: string, changes: readonly ConfigurationChange[]) {
  if (changes.length) state.set(savedConfigurationKey(sessionId), mergeConfiguration(savedConfiguration(state, sessionId), changes));
}
export function clearConfiguration(state: ScopedState, sessionId: string) {
  const key = savedConfigurationKey(sessionId);
  if (state.get(key) !== undefined) state.set(key, []);
}

/** An Agent can replace its other choices when a different model is applied. */
function modelBeforeOptions(changes: ConfigurationChange[], negotiation: NegotiatedInput | undefined): ConfigurationChange[] {
  const modelIds = new Set(negotiation?.configOptions.filter(option => option.type === 'select' && option.category === 'model').map(option => option.id));
  if (!modelIds.size) return changes;
  return [
    ...changes.filter(change => change.kind === 'mode'),
    ...changes.filter(change => change.kind === 'option' && modelIds.has(change.configId)),
    ...changes.filter(change => change.kind === 'option' && !modelIds.has(change.configId)),
  ];
}

export function keepNegotiatedConfiguration(
  state: ScopedState,
  sessionId: string,
  previous: NegotiatedInput | undefined,
  current: NegotiatedInput | undefined,
  applied: ConfigurationChange | undefined,
) {
  if (!current) return;
  const previousModel = previous?.configOptions.find(option => option.type === 'select' && option.category === 'model');
  const model = current.configOptions.find(option => option.type === 'select' && option.category === 'model');
  const modelChanged = previousModel && model && (previousModel.id !== model.id || previousModel.currentValue !== model.currentValue);
  const actual = capturedConfiguration(current);
  const change = applied && actual.find(value => configurationKey(value) === configurationKey(applied));
  if (!modelChanged && !change) return;

  let saved = savedConfiguration(state, sessionId);
  const overrides = change ? [change] : [];
  if (modelChanged) {
    const isThinkingLevel = (option: NegotiatedInput['configOptions'][number]) => option.type === 'select' && option.category === 'thought_level';
    const invalidated = new Set(previous?.configOptions.filter(option => option.id === previousModel.id || isThinkingLevel(option)).map(option => option.id));
    const refreshed = new Set(current.configOptions.filter(option => option.id === model.id || isThinkingLevel(option)).map(option => option.id));
    saved = saved.filter(value => value.kind === 'mode' || !invalidated.has(value.configId));
    overrides.push(...actual.filter(value => value.kind === 'option' && refreshed.has(value.configId)));
  }
  state.set(savedConfigurationKey(sessionId), modelBeforeOptions(mergeConfiguration(saved, overrides), current));
}

/** Prefix the outgoing ACP prompt without changing the saved user input or its attachments. */
export function withForkTranscript(content: PromptContent[], transcript: string | undefined): PromptContent[] {
  if (!transcript) return content;
  const [first, ...attachments] = content;
  const text = `${transcript}\n\nNew user message:\n${first?.type === 'text' ? first.text : ''}`;
  return [{ type: 'text', text }, ...(first && first.type !== 'text' ? content : attachments)];
}

export function exactNativeForkSource(repository: ReturnType<typeof sessionRepository>, session: Session, principal: string, tx: SyncTransaction) {
  const fork = session.forkedFrom;
  if (!fork) return;
  const source = repository.get(fork.sessionId, tx);
  if (source?.principal !== principal || source.session.profile.id !== session.profile.id) return;
  const runs = repository.runs(tx).filter(run => run.sessionId === fork.sessionId);
  const sourceRun = runs.at(-1);
  if (sourceRun?.state !== 'stopped' || !sourceRun.nativeForkSupported) return;
  const executed = repository.turnsOf(fork.sessionId, tx).filter(turn => turn.state !== 'removed');
  // ACP forks the whole native session: a newer run, rollback, queued input or
  // earlier turn from another native session makes portable replay the exact choice.
  if (executed.at(-1)?.id !== fork.turnId || executed.some(turn => turn.state !== 'completed' || turn.runId !== sourceRun.runId || turn.inherited)) return;
  return sourceRun.runId;
}

export function registerFork(
  context: ServerPluginContext,
  repository: ReturnType<typeof sessionRepository>,
  services: { tools: ToolsService; workspaces: WorkspaceService; profiles: AgentProfilesService; providers: AgentProviderRegistry },
  selectProfile: (input: { workspaceId: string; profileId?: string | undefined; providerId?: string | undefined }, principal: string) => Promise<string | undefined>,
) {
  const { tools, workspaces, profiles, providers } = services;
  function getSource(id: string, principal: string | undefined, tx?: Parameters<typeof repository.get>[1]) {
    const row = repository.get(id, tx);
    if (!row || row.principal !== principal) throw new AorkError('SESSION_UNAVAILABLE', 'Source Session is unavailable', 404);
    return row.session;
  }

  context.durableCommand('sessions.fork', {
    version: 1,
    payload: forkSessionSchema,
    result: sessionSchema,
    events: { 'sessions.created': { version: 1, payload: sessionSchema } },
    async prepare(payload, request) {
      const source = getSource(payload.sourceSessionId, request.identity);
      return selectProfile({ ...payload, workspaceId: source.workspaceId }, request.identity!);
    },
    execute(payload, profileId, tx, request) {
      const source = getSource(payload.sourceSessionId, request.identity, tx);
      const turns = repository.turnsOf(source.id, tx);
      const cutoff = payload.sourceTurnId
        ? turns.find(turn => turn.id === payload.sourceTurnId)
        : turns.findLast(turn => turn.state === 'completed');
      if (!cutoff || cutoff.state !== 'completed')
        throw new AorkError('SESSION_FORK_POINT_UNAVAILABLE', 'Choose a completed Turn in the source Session', 409);

      const workspace = workspaces.requireWorkspace(source.workspaceId, tx);
      const selected = profileId === undefined ? undefined : profiles.snapshot(profileId, tx);
      const { stateDirectory: _privateState, ...selection } = selected ?? { ...source.profile, stateDirectory: undefined };
      const providerLabel = selected ? providers.get(selected.providerId)?.label : source.providerLabel;
      const id = randomUUID();
      const now = new Date().toISOString();
      if (!tools.forkSelection) throw new AorkError('TOOL_SELECTION_FORK_UNAVAILABLE', '当前工具插件不支持复制会话的工具选择。', 409);
      repository.copyForkHistory(tx, source.id, id, turns.slice(0, turns.indexOf(cutoff) + 1)
        .filter(turn => settledStates.has(turn.state))
        .map(turn => ({ sourceId: turn.id, child: { ...turn, id: randomUUID(), sessionId: id, inherited: true } })));

      const { truncated } = portableTranscript(repository.forkTranscript(id, tx));
      const title = (source.name ?? '未命名会话').slice(0, 112).replace(/[\uD800-\uDBFF]$/u, '');
      const session: Session = sessionSchema.parse({
        id, status: 'open', createdAt: now, updatedAt: now, workspace, workspaceId: workspace.id,
        profile: selection, profileId: selection.id, providerLabel, name: payload.name ?? `${title} · 分叉`,
        forkedFrom: { sessionId: source.id, turnId: cutoff.id, ...(truncated ? { contextTruncated: true } : {}) },
      });
      repository.insert(tx, request.identity!, session);
      if (selection.id === source.profile.id) keepConfiguration(context.state, session.id, capturedConfiguration(cutoff.configuration));
      tools.forkSelection(tx, { sessionId: session.id, sourceSessionId: source.id, principal: request.identity!, workspaceId: workspace.id });
      return { result: session, events: [{ type: 'sessions.created', version: 1, entityId: session.id, payload: session }] };
    },
  });
}
