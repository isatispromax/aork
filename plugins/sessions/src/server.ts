import { z } from 'zod';
import {TOOLS_SERVICE} from '@aork/contracts/tools';
import type {ToolsService} from '@aork/contracts/tools';
import { RUNTIME_RECONCILIATION, EXECUTION_WRITERS, SESSION_RECONCILIATION, recheckRunSchema, reconciliationSchema, type Reconciliation, type ReconciliationPreparation, type RuntimeReconciliation } from '@aork/contracts/reconciliation';
import { ACP_RUNTIME, runSchema,publicRun,publicRunSchema } from '@aork/contracts/runtime';

import type { AcpRuntime, RuntimeRun } from '@aork/contracts/runtime';
import { createHash, randomUUID } from 'node:crypto';
import { AorkError, isAorkError } from '@aork/sdk';
import type { BrowserEventDraft, ServerPluginContext, ReadSnapshot, SyncTransaction, RequestContext, ScopedState } from '@aork/sdk/server';
import { WORKSPACE_SERVICE } from '@aork/contracts/workspace';
import type { WorkspaceService } from '@aork/contracts/workspace';
import { AGENT_PROFILES_SERVICE, AGENT_PROVIDER_REGISTRY, LAUNCH_OVERRIDES } from '@aork/contracts/agent';
import type { AgentLaunchSnapshot, AgentProfilesService, AgentProviderRegistry, LaunchEnvironmentOverrides } from '@aork/contracts/agent';
import { sessionReferencesSchema, completedReplyFactSchema, archivedSessionRepliesFactSchema, deletedSessionFactSchema, SESSIONS_SERVICE, archiveSessionSchema, createSessionSchema, renameSessionSchema, setPinSchema, reorderSchema, sessionEntrySchema, sessionSchema, sessionsOverviewSchema, sessionsProjectionSchema, sessionEnvironmentsSchema, turnSchema, sendTextSchema, cancelTurnSchema, timelineMessageSchema, toolDisplaySchema, removeQueuedTurnSchema, continueQueueSchema, queueStateSchema, SESSION_TURN_DETAIL, turnDetailSchema, createLinkedSessionSchema, sendHandoffSchema, startRunSchema, handoffRecordSchema, handoffPageSchema, agentOptionsSchema, agentOptionRecordSchema, sessionArchivePolicySchema, setArchivePolicySchema } from '@aork/contracts/session';
import type { Turn, SessionHandoff, ArtifactVersionReader, AgentOptionRecord } from '@aork/contracts/session';
import type { Session } from '@aork/contracts/session';
import type { SessionAutomation, SessionsService } from '@aork/contracts/session';
import { SESSION_SUBAGENT_DETAIL, SESSION_WORKFLOW_AGENT_DETAIL, WORKFLOW_AGENT_DETAIL_LIMITS, workflowAgentDetailSchema } from '@aork/contracts/session';
import { projectWorkflowPhases } from '@aork/contracts/workflow-phases';
import { BACKGROUND_TASKS_LIMIT, SESSION_BACKGROUND_TASK_INDEX, SESSION_BACKGROUND_TASKS, backgroundTaskIndexSchema, backgroundTasksSchema } from '@aork/contracts/session';
import type { BackgroundTasks } from '@aork/contracts/session';
import { sessionRepository } from './persistence/repository.js';
import { autoArchiveCandidates, archivePolicyKey, keptArchivePolicy } from './archive-policy.js';
import { boundedTimeline } from './timeline.js';
import { changeQueuedTurnSchema, compareTurnOrder } from '@aork/contracts/session';
import { editQueuedTurn, followupTarget, moveQueuedTurn, queuedTurn, requireEditable, turnChanged } from './queue.js';
import { captureInput } from './input.js';
import { registerDeviceUploads } from './device-uploads.js';
import { configureRunSchema, type PromptContent } from '@aork/contracts/input';
import { clearConfiguration, exactNativeForkSource, keepNegotiatedConfiguration, portableTranscript, registerFork, savedConfiguration, withForkTranscript } from './fork.js';
export { persistence } from './persistence/repository.js';
/** Observations include Profile and Workspace IDs and are visible only to the same identity. */
const agentOptionsKey = (principal: string, providerId: string) => `agent-options:${JSON.stringify([principal, providerId])}`;
function readAgentOptions(state: ScopedState, key: string): AgentOptionRecord | undefined {
  const raw = state.get(key);
  if (typeof raw !== 'string') return undefined;
  try { const record = agentOptionRecordSchema.safeParse(JSON.parse(raw)); return record.success ? record.data : undefined; } catch { return undefined; }
}

function keptAgentOptions(state: ScopedState, principal: string, providerId: string): AgentOptionRecord | undefined {
  const recent = readAgentOptions(state, agentOptionsKey(principal, providerId));
  if (recent) return recent;
  const legacy = readAgentOptions(state, `agentOptions:${providerId}`);
  return legacy && { providerId: legacy.providerId, adapterVersion: legacy.adapterVersion, negotiated: legacy.negotiated };
}

function keepAgentOptions(state: ScopedState, principal: string, session: Session, run: RuntimeRun) {
  if (!run.negotiated) return;
  const { id: profileId, providerId, origin } = session.profile;
  const { detectedVersion: adapterVersion, profileRevision, negotiated } = run;
  const key = agentOptionsKey(principal, providerId);
  const previous = readAgentOptions(state, key);
  let modelReasoning = previous?.adapterVersion === adapterVersion ? previous.modelReasoning : undefined;
  const model = negotiated.configOptions.find(option => option.type === 'select' && option.category === 'model');
  if (model?.type === 'select') {
    const workspaceId = origin === 'connection' || (origin === 'default' && profileRevision === 1) ? session.workspaceId : undefined;
    const thought = negotiated.configOptions.find(option => option.type === 'select' && option.category === 'thought_level') ?? null;
    const observation = { modelId: model.currentValue, profileId, profileRevision, ...(workspaceId ? { workspaceId } : {}), thought };
    const remaining = modelReasoning?.filter(item => item.modelId !== observation.modelId || item.profileId !== profileId
      || item.profileRevision !== profileRevision || item.workspaceId !== workspaceId) ?? [];
    modelReasoning = [observation, ...remaining].slice(0, 16);
  }
  state.set(key, JSON.stringify(agentOptionRecordSchema.parse({ providerId, adapterVersion, negotiated, modelReasoning })));
}

/** How often the automatic archival rule is checked between the start-up check and a saved rule. */
const ARCHIVE_CHECK_MS = 60 * 60 * 1000;
type Principal = Pick<RequestContext, 'identity'>;
type StartRunInput = z.infer<typeof startRunSchema>;
type SendInput = z.infer<typeof sendTextSchema>;
type SessionInput = z.infer<typeof createSessionSchema>;
export async function activate(context: ServerPluginContext) {
  const repository = sessionRepository(context.repository);
  const tools=context.service<ToolsService>(TOOLS_SERVICE);
  let runtime:AcpRuntime|undefined;try{runtime=context.service<AcpRuntime>(ACP_RUNTIME);}catch(error){if(!isAorkError(error)||error.code!=='SERVICE_UNAVAILABLE')throw error;}
  const requireRuntime=()=>{if(!runtime)throw new AorkError('RUNTIME_UNAVAILABLE','ACP Runtime is disabled; history remains readable and existing Claims remain protected',409);return runtime;};
  const workspaces = context.service<WorkspaceService>(WORKSPACE_SERVICE);
  const deviceUpload = registerDeviceUploads(context, workspaces);
  const profiles = context.service<AgentProfilesService>(AGENT_PROFILES_SERVICE);
  const providers = context.service<AgentProviderRegistry>(AGENT_PROVIDER_REGISTRY);
  // Registered by the artifacts owner, which depends on Sessions; no reverse dependency edge.
  let artifactVersions:ArtifactVersionReader|undefined;
  const participants = new Map<string, Parameters<SessionsService['registerArchiveParticipant']>[0] | undefined>();
  const replyStream=context.factStream('completedReplies',completedReplyFactSchema);
  const archivedReplyStream = context.factStream('archivedReplies', archivedSessionRepliesFactSchema);
  const deletedSessionStream = context.factStream('deletedSessions', deletedSessionFactSchema);
  function recordArchivedReplies(tx: SyncTransaction, principal: string, sessionId: string) {
    const throughActivityId = repository.latestLiveReply(sessionId, tx);
    if (throughActivityId) archivedReplyStream.append(tx, sessionId, { principal, sessionId, throughActivityId });
  }
  type ContextRegistration = Parameters<SessionAutomation['registerContextProvider']>;
  const contextProviders = new Map<ContextRegistration[1], { owner: string; requiredOptions: ContextRegistration[2] }>();
  const service: SessionsService = {
    automation: {
      async prepareSession(principal, { workspaceId, providerId, profileId }) {
        const payload = createSessionSchema.parse({ workspaceId, providerId, profileId });
        return (await createSession.prepare(payload, { identity: principal })).profileId;
      },
      createSession(tx, principal, spec) {
        const { continueFrom, ...creation } = spec;
        const payload = createSessionSchema.parse(creation);
        const { result, events } = createSession.execute(payload, { profileId: spec.profileId }, tx, { identity: principal });
        if (continueFrom) {
          const source = repository.get(continueFrom, tx);
          if (!source || source.principal !== principal || source.session.workspaceId !== result.workspaceId)
            throw new AorkError('SESSION_UNAVAILABLE', '无法续接其他身份或工作区的会话。', 409);
          const completed = repository.turnsOf(continueFrom, tx).filter(turn => turn.state === 'completed');
          const cutoff = completed.at(-1);
          if (cutoff) {
            repository.copyForkHistory(tx, continueFrom, result.id, completed.map(turn => ({
              sourceId: turn.id, child: { ...turn, id: randomUUID(), sessionId: result.id, inherited: true },
            })));
            const { truncated } = portableTranscript(repository.forkTranscript(result.id, tx));
            result.forkedFrom = { sessionId: continueFrom, turnId: cutoff.id, ...(truncated && { contextTruncated: true }) };
            repository.update(tx, result);
          }
        }
        context.publishEvents(tx, principal, events, createSession.events);
        return result;
      },
      hasCurrentProfile(tx, session) {
        const profile = profiles.snapshot(session.profile.id, tx);
        return profile.revision === session.profile.revision
          && profile.providerDefinitionVersion === session.profile.providerDefinitionVersion;
      },
      async startRun(principal, sessionId, guard) {
        const payload = startRunSchema.parse({ sessionId });
        const request = { identity: principal };
        await startRun.admit(payload, request, async () => {
          const prepared = await startRun.prepare(payload, request);
          context.transactions.run(tx => {
            const { result, events } = startRun.execute(payload, prepared, tx, request);
            guard(tx, result.runId);
            context.publishEvents(tx, principal, events, startRun.events);
          });
        });
      },
      stopIfIdle(principal, sessionId, runId, turnId) {
        context.transactions.run(tx => {
          if (repository.get(sessionId, tx)?.principal !== principal) return;
          const run = repository.latestRun(sessionId, tx);
          if (!run || run.runId !== runId) return;
          // A removed input still counts here: never stop a Run used by a later sender.
          const turn = repository.latestTurn(sessionId, tx, true);
          if (turnId === undefined) {
            if (turn?.runId === run.runId || (run.state !== 'starting' && !isRunIdle(run, tx))) return;
          } else {
            if (!turn || turn.id !== turnId || turn.inherited || run.runId !== turn.runId
              || !isRunIdle(run, tx) || repository.hasBackgroundWork(sessionId, run.runId, tx)) return;
          }
          const { events } = stopRun(tx, run, true);
          context.publishEvents(tx, principal, events, runEvents);
        });
      },
      async sendText(principal, sessionId, text, guard, expected) {
        const payload = sendTextSchema.parse({ sessionId, text, ...(expected.attachments && { attachments: expected.attachments }) });
        const request = { identity: principal };
        const prepared = await sendText.prepare(payload, request);
        return context.transactions.run(tx => {
          if (prepared.runId !== expected.runId || (repository.latestTurn(sessionId, tx)?.id ?? null) !== expected.turnId || repository.paused(sessionId, tx))
            throw new AorkError('SESSION_INPUT_CHANGED', '会话的输入或队列状态已变化，自动化已停止发送。', 409);
          const { result, events } = sendText.execute(payload, prepared, tx, request);
          guard(tx, result);
          context.publishEvents(tx, principal, events, sendText.events);
          return result;
        });
      },
      removeIfQueued(tx, principal, sessionId, turnId) {
        if (repository.get(sessionId, tx)?.principal !== principal) return false;
        const turn = repository.turn(turnId, tx);
        if (!turn || turn.sessionId !== sessionId || !queuedTurn(turn)) return false;
        const { events } = removeQueuedInput(tx, turn, 'Automation cancelled before dispatch. Original input is retained in history.');
        context.publishEvents(tx, principal, events, turnEvents);
        return true;
      },
      cancelTurn(tx, principal, sessionId, turnId) {
        if (repository.get(sessionId, tx)?.principal !== principal) return false;
        const turn = repository.turn(turnId, tx);
        if (!turn || turn.sessionId !== sessionId || (!activeTurn(turn) && !queuedTurn(turn))) return false;
        const { events } = cancelOwnedTurn(tx, turn);
        context.publishEvents(tx, principal, events, turnEvents);
        return true;
      },
      inspect(principal, sessionId, tx) {
        const row = repository.get(sessionId, tx);
        if (!row || row.principal !== principal) return;
        const run = repository.latestRun(sessionId, tx);
        return {
          session: row.session, runState: run?.state ?? 'not-started', runId: run?.runId,
          turn: repository.latestTurn(sessionId, tx), dispatchPaused: repository.paused(sessionId, tx),
        };
      },
      readTurn(principal, sessionId, turnId, tx, options) {
        if (repository.get(sessionId, tx)?.principal !== principal) return;
        const turn = repository.turn(turnId, tx);
        if (!turn || turn.sessionId !== sessionId) return;
        const showReply = turn.state === 'completed' || (options?.includePartial && activeTurn(turn));
        return { turn, reply: showReply ? repository.replyTail(sessionId, turnId, tx) : '',
          ...(options?.includeInput && { input: repository.message(`${turn.id}:user`, tx)?.text }) };
      },
      registerContextProvider(owner, provider, requiredOptions) {
        contextProviders.set(provider, { owner: context.verifyOwner(owner).pluginId, requiredOptions });
        return () => { contextProviders.delete(provider); };
      },
    },
    replyFacts:replyStream.source,
    archivedReplyFacts: archivedReplyStream.source,
    deletedSessionFacts: deletedSessionStream.source,
    requireSource(principal,source,tx){const row=repository.get(source.sessionId,tx);const turn=repository.turn(source.turnId,tx);if(!row||row.principal!==principal||!turn||turn.sessionId!==source.sessionId||turn.state==='removed')throw new AorkError('SESSION_SOURCE_UNAVAILABLE','Choose an owned Session and an existing, non-removed Turn',404);return{sessionId:source.sessionId,turnId:source.turnId,workspaceId:row.session.workspaceId};},
    isOnlySessionInWorkspace: repository.isOnlySessionInWorkspace,
    getSession: (id, tx) => repository.get(id, tx)?.session,
    requireOpenSession(id, tx) {
      const session = repository.get(id, tx)?.session;
      if (!session || session.status !== 'open') throw new AorkError('SESSION_UNAVAILABLE', 'Session is archived or unavailable', 409);
      workspaces.requireWorkspace(session.workspaceId, tx);
      return session;
    },
    registerArchiveParticipant(participant) {
      if (!/^[a-z][a-z0-9.-]*$/.test(participant.id) || participants.get(participant.id)) throw new AorkError('SESSION_ARCHIVE_POLICY_CONFLICT', 'Archive policy requires a unique stable ID', 409);
      participants.set(participant.id, participant);
      return () => { if (participants.get(participant.id) === participant) participants.set(participant.id, undefined); };
    },
    registerArtifactVersions(reader) { artifactVersions = reader; return () => { if (artifactVersions === reader) artifactVersions = undefined; }; },
  };
  context.provide(SESSIONS_SERVICE, service);
  context.transactions.run(tx => {
    const backfillArchivedReplies = context.state.get('archiveNotificationsBackfilled') !== true;
    for (const { principal, session } of repository.allSessions()) {
      tools.createSelection(tx, { sessionId: session.id, principal, workspaceId: session.workspaceId }, []);
      if (session.status === 'archived') {
        tools.archiveSelection(tx, session.id);
        if (backfillArchivedReplies) recordArchivedReplies(tx, principal, session.id);
      }
    }
    if (backfillArchivedReplies) context.state.set('archiveNotificationsBackfilled', true);
  });
  const activeTurn=(turn:Turn)=>['dispatching','running','cancelling'].includes(turn.state);
  const nextAcceptanceOrder = (turns: Turn[]) => turns.reduce((latest, turn) => Math.max(latest, turn.acceptanceOrder, turn.queueOrder ?? 0), 0) + 1;
  const sessionEvents={'sessions.sessionChanged':{version:1,payload:sessionSchema}};
  const replyCompletedSchema = completedReplyFactSchema.pick({ activityId: true, sessionId: true, turnId: true });
  const turnEvents={'sessions.queueChanged':{version:1,payload:queueStateSchema},'sessions.turnChanged':{version:1,payload:turnSchema},'sessions.replyCompleted':{version:1,payload:replyCompletedSchema},'sessions.messageAdded':{version:1,payload:timelineMessageSchema},'sessions.messageChanged':{version:1,payload:timelineMessageSchema},'sessions.toolChanged':{version:1,payload:toolDisplaySchema},...sessionEvents};
  const handoffEvents={...turnEvents,'sessions.handoffChanged':{version:1,payload:handoffRecordSchema}};
  /** Session browser recency: presentation-only, tolerant of old records without it. */
  const touchSession=(tx:SyncTransaction,sessionId:string)=>{const row=repository.get(sessionId,tx);if(!row)return;const updated=sessionSchema.parse({...row.session,updatedAt:new Date().toISOString()});repository.update(tx,updated);};
  function settleGuide(tx: SyncTransaction, turn: Turn, outcome: 'injected' | 'promptRequired' | 'failed' | 'delivery_unknown') {
    const { pendingGuideId: id, ...parent } = turn;
    const events: BrowserEventDraft[] = [];
    if (!id) return events;
    repository.updateTurn(tx, parent);
    events.push(turnChanged(parent));
    const message = repository.message(`${turn.id}:guide:${id}`, tx);
    if (!message) return events;
    if (outcome === 'promptRequired' && turn.state !== 'cancelling') {
      // Only a definitive "not injected" can become a regular prompt. Reuse its captured bytes.
      const { sessionId, runId, generation } = parent;
      const followup = turnSchema.parse({ id, sessionId, runId, generation, state: 'queued',
        acceptanceOrder: nextAcceptanceOrder(repository.turns(tx)), createdAt: new Date().toISOString(),
        ...(turn.configuration ? { configuration: turn.configuration, configurationRun: { runId, generation } } : {}),
        ...(message.attachments ? { attachments: message.attachments } : {}) });
      repository.insertTurn(tx, followup);
      const input = { id: `${id}:user`, turnId: id, role: 'user' as const, sequence: 0, text: message.text, order: message.order };
      repository.updateMessage(tx, message.id, input);
      events.push(turnChanged(followup), { type: 'sessions.messageAdded', version: 1, entityId: id, payload: input });
    } else {
      repository.deleteGuideInput(tx, id);
      const updated = { ...message, guide: outcome === 'promptRequired' ? 'failed' as const : outcome };
      repository.updateMessage(tx, message.id, updated);
      events.push({ type: 'sessions.messageChanged', version: 1, entityId: turn.id, payload: updated });
    }
    return events;
  }
  if(runtime)context.consumeFacts(runtime.turnFacts,{id:'turnProjection',events:turnEvents,apply(fact,tx){
    const value=fact.payload;
    const turn=repository.turn(value.turnId,tx);if(!turn)return{principal:'',events:[]};const row=repository.get(turn.sessionId,tx);const run=repository.run(turn.runId,tx);
    if(!row||!run||run.runId!==value.runId||run.generation!==value.generation||run.hostEpoch!==value.hostEpoch)return{principal:row?.principal??'',events:[]};
    if (value.kind === 'steer') {
      return { principal: row.principal, events: value.guideId === turn.pendingGuideId
        ? settleGuide(tx, turn, value.outcome) : [] };
    }
    const workflowUpdate = value.kind === 'tool' && value.workflowUpdate === true;
    const backgroundSubagentUpdate = value.kind === 'tool' && value.backgroundSubagentUpdate === true;
    const backgroundBashUpdate = value.kind === 'tool' && value.backgroundBashUpdate === true;
    if(!activeTurn(turn)&&!workflowUpdate&&!backgroundSubagentUpdate&&!backgroundBashUpdate)return{principal:row.principal,events:[]};
    if (value.kind === 'state') {
      // The stop command already paused any retained queue. A cooperative cancel or an input
      // cancelled before writing may release the current Turn without blocking a later message.
      const cleanCancel = turn.state === 'cancelling' && value.state === 'cancelled'
        && (value.stopReason === 'cancelled' || value.dispatchPaused === false);
      if (value.dispatchPaused || (!cleanCancel && ['cancelled', 'failed', 'interrupted', 'delivery_unknown'].includes(value.state))) {
        repository.pause(tx, turn.sessionId);
        context.publishEvents(tx, row.principal, [{ type: 'sessions.queueChanged', version: 1, entityId: turn.sessionId, payload: { sessionId: turn.sessionId, dispatchPaused: true } }], turnEvents);
      }
    }
    // Thought is the Agent's reasoning, kept beside its reply; each record takes the Session's next arrival order.
    if(value.kind==='text'){const thought=value.channel==='thought';const message={id:`${turn.id}:${thought?'thought:':''}${value.sequence}`,turnId:turn.id,role:thought?'thought' as const:'agent' as const,sequence:value.sequence,text:value.text,order:repository.nextOrder(turn.sessionId,tx),...(value.messageId?{messageId:value.messageId}:{})};repository.insertMessage(tx,turn.sessionId,message);return{principal:row.principal,events:[{type:'sessions.messageAdded',version:1,entityId:turn.id,payload:message}]};}
    if(value.kind==='tool'){
      // A report keeps the place where it first arrived: a later update of the same call
      // replaces it there instead of moving it to the end of the Turn.
      if(value.tool.turnId!==turn.id)return{principal:row.principal,events:[]};
      const { detail } = value.tool;
      const prior=repository.tool(`${turn.id}:${value.tool.toolCallId}`,tx);
      if (workflowUpdate) {
        const previous = prior?.detail;
        if (detail?.kind !== 'workflow' || previous?.kind !== 'workflow' ||
          (!detail.taskId && (!detail.runId || detail.runId !== previous.runId)) ||
          (previous.taskId !== undefined && detail.taskId !== previous.taskId) ||
          (previous.runId !== undefined && detail.runId !== previous.runId)) return { principal: row.principal, events: [] };
      }
      if (backgroundSubagentUpdate && (detail?.kind !== 'subagent' || detail.background !== true ||
        prior?.detail?.kind !== 'subagent' || prior.detail.background !== true ||
        ((prior.status === 'completed' || prior.status === 'failed') && prior.status !== value.tool.status))) {
        return { principal: row.principal, events: [] };
      }
      if (backgroundBashUpdate && (detail?.kind !== 'bash' || prior?.detail?.kind !== 'bash' ||
        (prior.detail.taskId !== undefined && prior.detail.taskId !== detail.taskId) ||
        (['completed', 'failed'].includes(prior.detail.status) && prior.detail.status !== detail.status))) {
        return { principal: row.principal, events: [] };
      }
      const tool={...value.tool,order:prior?.order??repository.nextOrder(turn.sessionId,tx)};repository.putTool(tx,turn.sessionId,tool);if(detail?.kind==='plan')repository.putPlan(tx,turn.sessionId,detail.entries);
      return{principal:row.principal,events:[{type:'sessions.toolChanged',version:1,entityId:turn.id,payload:tool}]};}
    const update = { ...turn };
    if (value.kind === 'usage') update.usage = value.usage;
    else if (value.kind === 'promptSent') update.promptSentAt = value.sentAt;
    else if (value.kind === 'promptRateLimited') update.rateLimited = true;
    else {
      update.state = turn.state === 'cancelling' && ['dispatching', 'running'].includes(value.state) ? 'cancelling' : value.state;
      if (value.state === 'running') update.hasAgentProgress = true;
      if (value.stopReason) update.stopReason = value.stopReason;
      if (value.reason) update.reason = value.reason;
      if (value.state === 'failed' && value.authenticationRequired) update.authenticationRequired = true;
      if (!turn.endedAt && ['completed', 'cancelled', 'failed', 'interrupted', 'delivery_unknown'].includes(value.state)) update.endedAt = new Date().toISOString();
    }
    const updated = turnSchema.parse(update);
    repository.updateTurn(tx, updated);
    if(value.kind==='state'&&['completed','cancelled','failed','interrupted','delivery_unknown'].includes(updated.state))touchSession(tx,turn.sessionId);
    const replyMessageCount = value.kind === 'state' && updated.state === 'completed'
      ? repository.agentMessageCount(turn.sessionId, turn.id, tx)
      : 0;
    const events: BrowserEventDraft[] = [];
    if (replyMessageCount) {
      const reply = { activityId: turn.id, sessionId: turn.sessionId, turnId: turn.id };
      repository.insertReply(tx, turn.sessionId, turn.id, replyMessageCount);
      replyStream.append(tx, turn.id, {
        ...reply,
        principal: row.principal,
        workspaceId: row.session.workspaceId,
        ...(row.session.name !== undefined ? { sessionName: row.session.name } : {}),
        source: 'live-completion',
      });
      // Consumers can prefer the exact reply before handling the generic completion.
      events.push({ type: 'sessions.replyCompleted', version: 1, entityId: turn.id, payload: reply });
    }
    events.push({ type: 'sessions.turnChanged', version: 1, entityId: turn.id, payload: updated });
    return { principal: row.principal, events };
  }});
  const runEvents={...turnEvents,'sessions.runChanged':{version:1,payload:publicRunSchema}};
  context.durableCommand('sessions.configureRun',{
    version:1,payload:configureRunSchema,result:publicRunSchema,events:runEvents,
    execute(payload, _prepared, tx, request) {
      const run = repository.run(payload.runId, tx);
      if (!run) throw new AorkError('RUN_UNAVAILABLE', 'Run is unavailable', 404);
      const session = requireOwnedSession(run.sessionId, request.identity, tx);
      service.requireOpenSession(session.id, tx);
      if (!payload.duringTurn && repository.turns(tx).some(turn => turn.runId === run.runId && activeTurn(turn))) {
        throw new AorkError('RUN_CONFIGURATION_BUSY', 'Wait for the current Turn before changing configuration', 409);
      }
      const configuration = requireRuntime().acceptConfiguration(tx, context.owner, { ...payload, id: randomUUID() });
      const updated = { ...run, configuration };
      repository.updateRun(tx, updated);
      return { result: publicRun(updated), events: [{ type: 'sessions.runChanged', version: 1, entityId: run.runId, payload: publicRun(updated) }] };
    },
  });
  if(runtime)context.consumeFacts(runtime.facts,{id:'runProjection',events:runEvents,apply(fact,tx){
    const run=repository.run(fact.entityId,tx);if(!run)return{principal:'',events:[]};
    const row=repository.get(run.sessionId,tx);if(!row)return{principal:'',events:[]};
    if((run.state==='stopping'&&fact.payload.state==='ready')||fact.payload.generation!==run.generation||fact.payload.hostEpoch!==run.hostEpoch||run.state==='stopped'||run.state==='unknown')return{principal:row.principal,events:[]};
    const details={...fact.payload.details};
    // A command writes accepted configuration synchronously. Older Runtime facts
    // may still be awaiting this projection and cannot rewind that owner state.
    if(details.configuration&&(details.configuration.sequence??0)<(run.configuration?.sequence??0))delete details.configuration;
    if(details.negotiated&&run.negotiated&&details.negotiated.revision<run.negotiated.revision)delete details.negotiated;
    const updated=runSchema.parse({...run,...details,state:fact.payload.state});repository.updateRun(tx,updated);
    const applied = details.configuration?.state === 'applied' ? details.configuration.change : undefined;
    if (updated.state === 'ready') {
      if (details.negotiated || applied) keepNegotiatedConfiguration(context.state, row.session.id, run.negotiated, updated.negotiated, applied);
      if (details.negotiated) keepAgentOptions(context.state, row.principal, row.session, updated);
    }
    if(['stopped','unknown'].includes(updated.state)&&repository.turns(tx).some(turn=>turn.sessionId===run.sessionId&&(activeTurn(turn)||queuedTurn(turn)))){repository.pause(tx,run.sessionId);context.publishEvents(tx,row.principal,[{type:'sessions.queueChanged',version:1,entityId:run.sessionId,payload:{sessionId:run.sessionId,dispatchPaused:true}}],turnEvents);}
    if(updated.state==='stopped')workspaces.releaseClaim(tx,context.owner,run.runId);
    else if(updated.state==='unknown')workspaces.blockClaim(tx,context.owner,run.runId,updated.reason??'Execution stop is unverified');
    return{principal:row.principal,events:[{type:'sessions.runChanged',version:1,entityId:run.runId,payload:publicRun(updated)}]};
  }});
  context.transactions.run(tx=>{for(const run of repository.runs(tx))if(run.state!=='stopped'&&run.state!=='unknown'&&run.hostEpoch!==context.owner.hostEpoch){const updated={...run,...(run.configuration&&['accepted','dispatching'].includes(run.configuration.state)?{configuration:{...run.configuration,state:run.configuration.state==='accepted'?'failed' as const:'delivery_unknown' as const,reason:'Host restarted before a definitive configuration result; no configuration is automatically resent.'}}:{}),state:'unknown' as const,reason:'Previous Host execution cannot be verified. No operation is automatically resent.'};repository.updateRun(tx,updated);workspaces.blockClaim(tx,context.owner,run.runId,updated.reason);const row=repository.get(run.sessionId,tx);if(row)context.publishEvents(tx,row.principal,[{type:'sessions.runChanged',version:1,entityId:run.runId,payload:publicRun(updated)}],runEvents);}});
  const requireOwnedSession=(id:string,identity:string|undefined,tx?:import('@aork/sdk/server').SyncTransaction)=>{const row=repository.get(id,tx);if(!row||row.principal!==identity)throw new AorkError('SESSION_UNAVAILABLE','Session is unavailable',404);if(row.session.status!=='open')throw new AorkError('SESSION_UNAVAILABLE','Session is archived',409);return row.session;};
  const startRun = {
    version:1,payload:startRunSchema,result:publicRunSchema,events:runEvents,
    admit<T>(payload: StartRunInput, request: Principal, commit: () => Promise<T>) {
      const session = requireOwnedSession(payload.sessionId, request.identity);
      return requireRuntime().withAdmission([], () => workspaces.withRunAdmission
        ? workspaces.withRunAdmission(session.workspaceId, commit)
        : workspaces.withWritePermission(session.workspaceId, commit), session.profile.providerId);
    },
    async prepare(payload: StartRunInput, request: Principal) {
      const session = requireOwnedSession(payload.sessionId, request.identity);
      const agent = await profiles.prepareLaunch(session.profile);
      if ((await workspaces.inspectDirectory(session.workspaceId)).status !== 'available')
        throw new AorkError('WORKSPACE_DIRECTORY_CHANGED', 'Registered directory changed during Run preparation', 409);
      return { agent };
    },
    execute(payload: StartRunInput, { agent }: { agent: AgentLaunchSnapshot }, tx: SyncTransaction, request: Principal) {
      const session=requireOwnedSession(payload.sessionId,request.identity,tx);service.requireOpenSession(session.id,tx);profiles.validateLaunch(agent,tx);
      if(agent.profile.revision!==session.profile.revision)throw new AorkError('PROFILE_REVISION_CHANGED','Saved Session Profile changed; create a new Session explicitly',409);
      const prior=repository.runs(tx).filter(run=>run.sessionId===session.id);if(prior.some(run=>run.state!=='stopped'))throw new AorkError('SESSION_RUN_ACTIVE','End the current Run before starting another',409);
      const workspace=workspaces.requireWorkspace(session.workspaceId,tx);
      const runRef={runId:randomUUID(),generation:prior.length+1,hostEpoch:context.owner.hostEpoch};
      const toolSnapshot=tools.captureRun(tx,{sessionId:session.id,run:runRef});
      // Runtime admission fences a context provider together with its own Sessions only.
      const contextOwners: string[] = [];
      let requiredOptions: Record<string, string> | undefined;
      for (const [provider, registration] of contextProviders) {
        if (!provider(tx, request.identity!, session.id)) continue;
        contextOwners.push(registration.owner);
        const choices = registration.requiredOptions?.(tx, request.identity!, session.id);
        if (!choices) continue;
        if (requiredOptions) throw new AorkError('RUN_OPTIONS_CONFLICT', '多个插件同时指定了会话启动选项。', 409);
        requiredOptions = choices;
      }
      const usedPluginIds=[...new Set([context.pluginId,...contextOwners,...(context.owner.serviceOwners[EXECUTION_WRITERS]?[context.owner.serviceOwners[EXECUTION_WRITERS]!.pluginId]:[]),context.owner.serviceOwners[TOOLS_SERVICE]!.pluginId,...toolSnapshot.tools.map(tool=>tool.ownerPluginId),...(context.owner.serviceOwners['aork.interactions@1']?[context.owner.serviceOwners['aork.interactions@1']!.pluginId]:[]),...(context.owner.serviceOwners[LAUNCH_OVERRIDES]?[context.owner.serviceOwners[LAUNCH_OVERRIDES]!.pluginId]:[]),agent.providerOwner.pluginId,...['aork.workspace@1','aork.agent.profiles@1','aork.agent.providers@1','aork.runtime.acp@1','aork.runner.local@1'].map(id=>context.owner.serviceOwners[id]!.pluginId)])];
      const run:RuntimeRun=runSchema.parse({...runRef,sessionId:session.id,tools:{grantId:toolSnapshot.grantId,selectionRevision:toolSnapshot.selectionRevision,tools:toolSnapshot.tools.map(({id,definitionVersion})=>({id,definitionVersion}))},state:'starting',directory:workspace.directory,profileRevision:agent.profile.revision,providerDefinitionVersion:agent.providerDefinitionVersion,detectedVersion:agent.detectedVersion,runtime:requireRuntime().versions,environment:{inherited:false,names:requireRuntime().environmentNames},pluginGraphHash:context.owner.pluginGraphHash,usedPluginIds});
      const initialConfiguration = savedConfiguration(context.state, session.id, prior.findLast(run => run.negotiated)?.negotiated);
      const nativeForkSourceRunId = prior.length ? undefined : exactNativeForkSource(repository, session, request.identity!, tx);
      // The Session's latest Run that left a native session is continued: the Runtime loads it when the
      // Agent can and otherwise opens a fresh native context, reporting which on the Run. Every prior
      // Run is stopped here, so none of their writers can still hold the Workspace.
      const resumeSource = prior.filter(run => run.nativeBound).at(-1);
      const claim=workspaces.reserveClaim(tx,context.owner,run.runId,workspace.id,usedPluginIds);repository.insertRun(tx,run);requireRuntime().acceptStart(tx,{run,toolSnapshot,claim,principal:request.identity!,owner:context.owner,workspace,agent,...(requiredOptions ? { requiredOptions } : {}),...(initialConfiguration?.length?{initialConfiguration}:{}),...(nativeForkSourceRunId?{nativeForkSourceRunId}:{})},resumeSource?{sourceRunId:resumeSource.runId}:undefined);

      const result = publicRun(run);
      const events: BrowserEventDraft[] = [{ type: 'sessions.runChanged', version: 1, entityId: run.runId, payload: result }];
      // Stop and recovery can leave a pause with no pending input. A new Run can take fresh
      // messages immediately in that case. Any retained input still requires explicit continuation.
      if (repository.paused(session.id, tx) && !repository.turnsOf(session.id, tx).some(turn => queuedTurn(turn) || activeTurn(turn))) {
        repository.resume(tx, session.id);
        events.push({ type: 'sessions.queueChanged', version: 1, entityId: session.id, payload: { sessionId: session.id, runId: run.runId, dispatchPaused: false } });
      }
      return { result, events };

    },
  };
  context.durableCommand('sessions.startRun', startRun);
  function isRunIdle(run: RuntimeRun, tx: SyncTransaction) {
    return run.state === 'ready'
      && !repository.turnsOf(run.sessionId, tx).some(turn => activeTurn(turn) || queuedTurn(turn))
      && !(run.configuration && ['accepted', 'dispatching', 'delivery_unknown'].includes(run.configuration.state));
  }
  function stopRun(tx: SyncTransaction, run: RuntimeRun, requireIdle: boolean) {
    requireRuntime().acceptStop(tx, context.owner, run.runId, run.generation);
    const events: BrowserEventDraft[] = [];
    if (!requireIdle) {
      repository.pause(tx, run.sessionId);
      events.push({ type: 'sessions.queueChanged', version: 1, entityId: run.sessionId, payload: { sessionId: run.sessionId, dispatchPaused: true } });
    }
    const updated = { ...run, state: 'stopping' as const };
    repository.updateRun(tx, updated);
    events.push({ type: 'sessions.runChanged', version: 1, entityId: run.runId, payload: publicRun(updated) });
    return { result: publicRun(updated), events };
  }
  context.durableCommand('sessions.endRun',{
    version:1,payload:z.object({runId:z.uuid(),requireIdle:z.literal(true).optional()}).strict(),result:publicRunSchema,events:{...runEvents,...turnEvents},
    execute(payload,_prepared,tx,request){const run=repository.run(payload.runId,tx);if(!run)throw new AorkError('RUN_UNAVAILABLE','Run is unavailable',404);requireOwnedSession(run.sessionId,request.identity,tx);
      if(run.state==='stopped')return{result:publicRun(run),events:[]};if(run.state==='unknown')throw new AorkError('RUN_OWNERSHIP_UNKNOWN','This Run has no live owned process handle; Workspace remains blocked. Use local maintenance.',409);
      // Releasing the directory for a fork must preserve source work accepted since the reader saw it idle.
      if (payload.requireIdle && !isRunIdle(run, tx))
        throw new AorkError('SESSION_RUN_NOT_IDLE','原会话正在处理任务或还有排队消息。请等它空闲后再结束运行。',409);
      return stopRun(tx, run, !!payload.requireIdle);
    },
  });
  context.transactions.run(tx=>{for(const turn of repository.turns(tx))if(activeTurn(turn)||queuedTurn(turn)){const run=repository.run(turn.runId,tx);if(!run||run.hostEpoch!==context.owner.hostEpoch){const row=repository.get(turn.sessionId,tx);if(!row)continue;if(!repository.paused(turn.sessionId,tx)){repository.pause(tx,turn.sessionId);context.publishEvents(tx,row.principal,[{type:'sessions.queueChanged',version:1,entityId:turn.sessionId,payload:{sessionId:turn.sessionId,dispatchPaused:true}}],turnEvents);}if(activeTurn(turn)){const updated={...turn,state:turn.hasAgentProgress||turn.state==='running'?'interrupted' as const:'delivery_unknown' as const,reason:'Host restarted; dispatch is paused and no input is automatically resent.'};repository.updateTurn(tx,updated);context.publishEvents(tx,row.principal,[{type:'sessions.turnChanged',version:1,entityId:turn.id,payload:updated}],turnEvents);}}}});
  const reconciliationEvents = { ...runEvents, 'sessions.reconciliationChanged': { version: 1, payload: reconciliationSchema } };
  type PreparedCheck = { run: RuntimeRun; principal: string; service?: RuntimeReconciliation; token?: ReconciliationPreparation; diagnostic?: Reconciliation };
  async function prepareCheck(run: RuntimeRun, principal: string): Promise<PreparedCheck> {
    if (run.state === 'stopped') return {run,principal,diagnostic:reconciliationSchema.parse({runId:run.runId,generation:run.generation,status:'verified-stopped',reason:'managed-stop-confirmed',observedAt:new Date().toISOString(),coverage:repository.reconciliation(run.runId)?.coverage??'unknown',actions:[]})};
    let reconciler: RuntimeReconciliation;
    try { reconciler = context.service<RuntimeReconciliation>(RUNTIME_RECONCILIATION); }
    catch (error) {
      if (!isAorkError(error) || error.code !== 'SERVICE_UNAVAILABLE') throw error;
      return { run, principal, diagnostic: reconciliationSchema.parse({runId:run.runId,generation:run.generation,status:'blocked',reason:'authority-unavailable',observedAt:new Date().toISOString(),coverage:'unknown',actions:['check-again','restore-authority']}) };
    }
    return {run,principal,service:reconciler,token:await reconciler.prepare(run.runId,principal)};
  }
  function applyCheck(tx: SyncTransaction, prepared: PreparedCheck) {
    const run = repository.run(prepared.run.runId, tx); const row = run && repository.get(run.sessionId, tx);
    if (!run || !row || row.principal !== prepared.principal || JSON.stringify(run) !== JSON.stringify(prepared.run)) throw new AorkError('RECONCILIATION_PREPARATION_STALE','Run changed during the check; request a fresh check',409);
    const diagnostic = prepared.service && prepared.token ? prepared.service.apply(tx,prepared.token) : prepared.diagnostic!;
    if (diagnostic.generation !== run.generation) throw new AorkError('RECONCILIATION_PREPARATION_STALE','Run generation changed during the check',409);
    const current=repository.runs(tx).filter(value=>value.sessionId===run.sessionId).at(-1);
    const affectsCurrent=current?.runId===run.runId&&current.generation===run.generation;
    repository.putReconciliation(tx,diagnostic);
    const events: import('@aork/sdk/server').BrowserEventDraft[] = [
      {type:'sessions.reconciliationChanged',version:1,entityId:run.runId,payload:diagnostic},
    ];
    if(affectsCurrent){repository.pause(tx,run.sessionId);events.push({type:'sessions.queueChanged',version:1,entityId:run.sessionId,payload:{sessionId:run.sessionId,dispatchPaused:true}});}
    if (diagnostic.status === 'verified-stopped') {
      workspaces.releaseClaim(tx,context.owner,run.runId);
      if (run.state !== 'stopped') { const updated=runSchema.parse({...run,state:'stopped',reason:'Managed writers were verified stopped. Queued inputs remain paused.'}); repository.updateRun(tx,updated); events.push({type:'sessions.runChanged',version:1,entityId:run.runId,payload:publicRun(updated)}); }
    } else workspaces.blockClaim(tx,context.owner,run.runId,'Managed writer stop is unverified; inspect locally and check again.');
    return {result:diagnostic,events};
  }
  // Activation is awaited by the Host. External observations finish before the
  // queue timer exists and before HTTP admission opens; no old ACP is adopted.
  for (const run of repository.runs().filter(run=>run.state==='unknown')) {
    const row=repository.get(run.sessionId); if (!row) continue;
    const prepared=await prepareCheck(run,row.principal);
    context.transactions.run(tx=>{const result=applyCheck(tx,prepared);context.publishEvents(tx,row.principal,result.events,reconciliationEvents);});
  }
  context.durableCommand('sessions.recheckRun',{
    version:1,payload:recheckRunSchema,result:reconciliationSchema,events:reconciliationEvents,
    async prepare(payload,request){const run=repository.run(payload.runId);if(!run)throw new AorkError('RUN_UNAVAILABLE','Run is unavailable',404);requireOwnedSession(run.sessionId,request.identity);return prepareCheck(run,request.identity!);},
    execute(payload,prepared,tx,request){const run=repository.run(payload.runId,tx);if(!run)throw new AorkError('RUN_UNAVAILABLE','Run is unavailable',404);requireOwnedSession(run.sessionId,request.identity,tx);return applyCheck(tx,prepared);},
  });
  function readReconciliation(parameters:Readonly<Record<string,string>>,request:RequestContext,tx?:ReadSnapshot|SyncTransaction) {
    const parsed=recheckRunSchema.safeParse(parameters);if(!parsed.success)throw new AorkError('RUN_QUERY_INVALID','Choose a valid Run ID',400);
    const run=repository.run(parsed.data.runId,tx);const row=run&&repository.get(run.sessionId,tx);if(!run||!row||row.principal!==request.identity)throw new AorkError('RUN_UNAVAILABLE','Run is unavailable',404);
    return {reconciliation:repository.reconciliation(run.runId,tx)??null};
  }
  context.snapshot(SESSION_RECONCILIATION,{maxBytes:4096,read:readReconciliation});
  context.resource(SESSION_RECONCILIATION,{maxBytes:4096,read(parameters,request){return{bytes:Buffer.from(JSON.stringify(readReconciliation(parameters,request))),mediaType:'application/json'};}});
  function nativeRunLineage(run: RuntimeRun, findRun: (id: string) => RuntimeRun | undefined) {
    const lineage = new Map<string, RuntimeRun>();
    let current: RuntimeRun | undefined = run;
    while (current?.sessionId === run.sessionId && !lineage.has(current.runId)) {
      lineage.set(current.runId, current);
      current = current.nativeRecoveredFrom ? findRun(current.nativeRecoveredFrom) : undefined;
    }
    return lineage;
  }
  function queueRequiresNewContext(run: RuntimeRun, runs: readonly RuntimeRun[], queued: readonly Turn[]) {
    if (!queued.length) return false;
    const byId = new Map(runs.map(candidate => [candidate.runId, candidate]));
    const lineage = nativeRunLineage(run, id => byId.get(id));
    return queued.some(turn => lineage.get(turn.runId)?.generation !== turn.generation);
  }
  /** Recent conversation prefixed to a prompt whose native context does not already contain it: a
   * fork's prompt before its own first completed Turn, or any Session's later Run that continued no
   * native session (the Agent cannot load it, or the load was rejected). A Run natively continuous
   * with the latest completed Turn carries nothing; the Agent already holds that history. */
  function carriedTranscriptForRun(session: Session, run: RuntimeRun, tx?: SyncTransaction) {
    const nativeRuns = nativeRunLineage(run, id => repository.run(id, tx));
    for (const nativeRun of nativeRuns.values()) if (nativeRun.nativeForked) return;
    const completed = repository.turnsOf(session.id, tx).filter(turn => !turn.inherited && turn.state === 'completed');
    if (completed.some(turn => nativeRuns.has(turn.runId))) return;
    const history = repository.forkTranscript(session.id, tx);
    if (!session.forkedFrom) return history.length ? portableTranscript(history).transcript : undefined;
    if (!history.length) throw new AorkError('SESSION_FORK_CONTEXT_UNAVAILABLE', '分叉会话的来源对话内容不可用。', 409);
    return portableTranscript(history).transcript;
  }
  // Keep the accepted input editable and free of private instructions. Recheck providers at
  // dispatch since a long queue can outlive a policy or memory change. A provider failure must
  // only pause that Session, never terminate the scheduler or silently drop a required prefix.
  function promptForSession(tx: SyncTransaction, principal: string, sessionId: string,
    input: PromptContent[], transcript?: string) {
    if (!contextProviders.size) return withForkTranscript(input, transcript);
    try {
      const prefixes: string[] = [];
      for (const provider of contextProviders.keys()) {
        const prefix = provider(tx, principal, sessionId);
        if (prefix) prefixes.push(prefix);
      }
      if (!prefixes.length) return withForkTranscript(input, transcript);
      if (transcript) prefixes.push(transcript);
      const content = withForkTranscript(input, prefixes.join('\n\n'));
      if (Buffer.byteLength(JSON.stringify(content)) > 512 * 1024)
        throw new AorkError('RUN_INPUT_TOO_LARGE', '本次消息与会话上下文合计超出 ACP 输入大小上限。', 409);
      return content;
    } catch (error) {
      if (isAorkError(error) && error.code === 'RUN_INPUT_TOO_LARGE') throw error;
      const message = isAorkError(error) && error.status === 409 ? error.message : '无法载入会话上下文，请稍后重试。';
      throw new AorkError('SESSION_CONTEXT_UNAVAILABLE', message, 409);
    }
  }
  // Promoting a queued message and cancelling its predecessor share a transaction. The normal
  // dispatcher waits for the terminal fact, so even a slow ACP cancel cannot overlap prompts.
  function sendNow(tx: SyncTransaction, target: Turn, item: Turn, queue: Turn[], events: BrowserEventDraft[]) {
    if (repository.paused(item.sessionId, tx)) throw new AorkError('SESSION_DISPATCH_PAUSED', '请先继续队列。', 409);
    if (target.generation !== item.generation || target.runId !== item.runId) throw new AorkError('RUN_NOT_READY', '连接已变化，请先继续队列。', 409);
    if (queue.some(turn => turn.sendNow)) throw new AorkError('SESSION_TURN_ACTIVE', '有消息正在发送。', 409);
    requireRuntime().acceptCancel(tx, context.owner, target.id);
    const cancelling = { ...target, state: 'cancelling' as const };
    repository.updateTurn(tx, cancelling);
    events.push(turnChanged(cancelling));
    const promoted = { ...item, sendNow: true as const };
    return moveQueuedTurn(repository, tx, queue, promoted, queue.find(turn => turn.id !== item.id)?.id ?? null, events);
  }
  async function prepareText(payload: SendInput, request: Principal) {
    const session = requireOwnedSession(payload.sessionId, request.identity);
    const run = repository.runs().filter(item => item.sessionId === session.id).at(-1);
    if (!run || run.state !== 'ready') throw new AorkError('RUN_NOT_READY', 'Prepare a ready Run before sending input', 409);
    const expected = payload.expectedConfiguration;
    if (expected && (expected.runId !== run.runId || expected.revision !== run.negotiated?.revision))
      throw new AorkError('RUN_CONFIGURATION_CHANGED', 'Agent 配置已变化，请确认当前选项后重新发送。', 409);
    const captured = await captureInput(workspaces, artifactVersions, request.identity!, session.workspaceId, payload.text, payload.attachments ?? [], run.negotiated, deviceUpload);
    const transcript = carriedTranscriptForRun(session, run);
    if (transcript && Buffer.byteLength(JSON.stringify(withForkTranscript(captured.content, transcript))) > 512 * 1024)
      throw new AorkError('RUN_INPUT_TOO_LARGE', '本次消息与继承的上下文合计超出 ACP 输入大小上限。', 413);
    return { ...captured, transcript, runId: run.runId, generation: run.generation, revision: run.negotiated?.revision };
  }
  const sendText = {
    version:1,payload:sendTextSchema,result:turnSchema,events:turnEvents,
    prepare: prepareText,
    execute(payload: SendInput, prepared: Awaited<ReturnType<typeof prepareText>>, tx: SyncTransaction, request: Principal) {
      const session=requireOwnedSession(payload.sessionId,request.identity,tx);service.requireOpenSession(session.id,tx);
      const turns = repository.turns(tx);
      const sessionTurns = turns.filter(turn => turn.sessionId === session.id).sort(compareTurnOrder);
      const queued = sessionTurns.filter(queuedTurn);
      if (queued.length + Number(sessionTurns.some(turn => turn.pendingGuideId)) >= 100) throw new AorkError('SESSION_QUEUE_FULL','Remove queued inputs or wait before adding more',409);
      const run=repository.runs(tx).filter(run=>run.sessionId===session.id).at(-1);if(!run||run.state!=='ready')throw new AorkError('RUN_NOT_READY','Prepare a ready Run before sending text',409);
      if(run.runId!==prepared.runId||run.generation!==prepared.generation||run.negotiated?.revision!==prepared.revision)throw new AorkError('RUN_CONFIGURATION_CHANGED','Run configuration changed while preparing input; retry with current options',409);
      if(run.configuration&&['accepted','dispatching','delivery_unknown'].includes(run.configuration.state))throw new AorkError('RUN_CONFIGURATION_BUSY','Wait for a confirmed Run configuration',409);
      const events: BrowserEventDraft[] = [];
      const target = payload.followup && followupTarget(sessionTurns, payload.followup.turnId, run.runId);
      const content = promptForSession(tx, request.identity!, session.id, prepared.content,
        payload.followup?.delivery === 'guide' ? undefined : prepared.transcript);
      if (target && payload.followup?.delivery === 'guide') {
        const runtime = requireRuntime();
        if (!runtime.acceptSteer || !run.negotiated?.prompt.steering) throw new AorkError('STEER_UNSUPPORTED', '当前 Agent 不支持运行中引导。', 409);
        const guideId = randomUUID();
        runtime.acceptSteer(tx, context.owner, { turnId: target.id, guideId, runId: run.runId, generation: run.generation, content });
        const updated = { ...target, pendingGuideId: guideId };
        const message = timelineMessageSchema.parse({ id: `${target.id}:guide:${guideId}`, turnId: target.id, role: 'user' as const, sequence: 0,
          text: payload.text, order: repository.nextOrder(session.id, tx), guide: 'pending' as const,
          ...(prepared.attachments.length ? { attachments: prepared.attachments } : {}) });
        repository.insertInput(tx, guideId, prepared.content);
        repository.updateTurn(tx, updated);
        repository.insertMessage(tx, session.id, message);
        touchSession(tx, session.id);
        return { result: updated, events: [turnChanged(updated), { type: 'sessions.messageAdded', version: 1, entityId: target.id, payload: message }] };
      }
      // An explicit new send is sufficient to move on from an empty, idle pause.
      if (!queued.length && !sessionTurns.some(activeTurn) && repository.paused(session.id, tx)) {
        repository.resume(tx, session.id);
        events.push({ type: 'sessions.queueChanged', version: 1, entityId: session.id, payload: { sessionId: session.id, runId: run.runId, dispatchPaused: false } });
      }
      const turn=turnSchema.parse({id:randomUUID(),sessionId:session.id,runId:run.runId,generation:run.generation,configuration:run.negotiated,configurationRun:{runId:run.runId,generation:run.generation},...(prepared.attachments.length?{attachments:prepared.attachments}:{}),state:'queued',acceptanceOrder:nextAcceptanceOrder(turns),createdAt:new Date().toISOString()});
      repository.insertTurn(tx,turn);repository.insertInput(tx,turn.id,prepared.content);touchSession(tx,session.id);const message={id:`${turn.id}:user`,turnId:turn.id,role:'user' as const,sequence:0,text:payload.text,order:repository.nextOrder(session.id,tx)};repository.insertMessage(tx,session.id,message);
      if (target) {
        const result = sendNow(tx, target, turn, [...queued, turn], events);
        events.push({ type: 'sessions.messageAdded', version: 1, entityId: turn.id, payload: message });
        return { result, events };
      }
      events.push({type:'sessions.turnChanged',version:1,entityId:turn.id,payload:turn},{type:'sessions.messageAdded',version:1,entityId:turn.id,payload:message});
      // An untitled Session takes its name from the next accepted input that yields one.
      const title=session.autoTitle&&session.name===undefined?titleOf(payload.text):undefined;
      // The title replaces the provisional one: the flag leaves the record entirely rather than
      // being set to undefined, which the durable serializer does not accept.
      if(title){const {autoTitle:_provisional,...untitled}=rowOf(tx,session.id);const titled=sessionSchema.parse({...untitled,name:title,updatedAt:new Date().toISOString()});repository.update(tx,titled);events.push({type:'sessions.sessionChanged',version:1,entityId:titled.id,payload:titled});}
      return{result:turn,events};
    },
  };
  context.durableCommand('sessions.sendText', sendText);
  const rowOf=(tx:import('@aork/sdk/server').SyncTransaction,id:string)=>repository.get(id,tx)!.session;
  // Acceptance/receipt and dispatch intent are separate transactions. No ACP I/O occurs here.
  let scheduling=true;
  const dispatchTimer=setInterval(()=>{
    if(!scheduling||!runtime)return;
    // A Session's eligibility or stale authority must not roll back another
    // Session's dispatch. Each reservation still commits with its Runtime intent.
    let sessionIds:Set<string>;try{sessionIds=new Set(repository.turns().filter(queuedTurn).map(turn=>turn.sessionId));}catch{scheduling=false;return;}
    for(const sessionId of sessionIds){
      try{context.transactions.run(tx=>{
        const turns=repository.turnsOf(sessionId,tx);
        if(turns.some(activeTurn)||repository.paused(sessionId,tx))return;
        const turn=turns.find(queuedTurn);if(!turn || turn.queueEditId)return;
        const row=repository.get(sessionId,tx);if(!row||row.session.status!=='open')return;
        service.requireOpenSession(sessionId,tx);
        const run=repository.runs(tx).filter(run=>run.sessionId===sessionId).at(-1);
        if(!run||run.runId!==turn.runId||run.generation!==turn.generation||run.hostEpoch!==context.owner.hostEpoch||run.state!=='ready')return;
        if (run.configuration && ['accepted', 'dispatching', 'delivery_unknown'].includes(run.configuration.state)) return;
        const text=repository.message(`${turn.id}:user`,tx)?.text;if(text===undefined)throw new AorkError('TURN_INPUT_MISSING','Accepted input is unavailable',500);
        const { sendNow: _reserved, ...accepted } = turn;
        const updated={...accepted,state:'dispatching' as const};if(!repository.dispatchTurn(tx,updated))return;
        const content=promptForSession(tx,row.principal,sessionId,repository.input(turn.id,tx)??[{type:'text',text}],carriedTranscriptForRun(row.session,run,tx));
        // Revisions are local to each Run. Use the replacement Run's revision for dispatch while
        // retaining the captured settings for Runtime's equality check and the original Turn record.
        const fromPreviousRun = turn.configurationRun && turn.configurationRun.runId !== run.runId;
        const configuration = fromPreviousRun && turn.configuration && run.negotiated
          ? { ...turn.configuration, revision: run.negotiated.revision }
          : turn.configuration;
        requireRuntime().acceptPrompt(tx,context.owner,{turnId:turn.id,runId:run.runId,generation:run.generation,text,content,configurationRevision:configuration?.revision,configuration});
        context.publishEvents(tx,row.principal,[{type:'sessions.turnChanged',version:1,entityId:turn.id,payload:updated}],turnEvents);
      });}catch(error){
        if(isAorkError(error)&&error.status===409){
          try{context.transactions.run(tx=>{const row=repository.get(sessionId,tx);if(!row||repository.paused(sessionId,tx))return;repository.pause(tx,sessionId);context.publishEvents(tx,row.principal,[{type:'sessions.queueChanged',version:1,entityId:sessionId,payload:{sessionId,dispatchPaused:true}}],turnEvents);});}
          catch{scheduling=false;break;}
        }else{scheduling=false;break;}
      }
    }
  },20);
  context.effect(()=>()=>{scheduling=false;clearInterval(dispatchTimer);});
  context.durableCommand('sessions.changeQueuedTurn', {
    version: 1, payload: changeQueuedTurnSchema, result: turnSchema, events: turnEvents,
    execute(change, _prepared, tx, request) {
      const turn = repository.turn(change.turnId, tx);
      if (!turn) throw new AorkError('TURN_UNAVAILABLE', '找不到排队消息。', 404);
      requireOwnedSession(turn.sessionId, request.identity, tx);
      if (!queuedTurn(turn)) throw new AorkError('TURN_ALREADY_DISPATCHED', '消息已离开队列。', 409);
      const paused = repository.paused(turn.sessionId, tx);
      if (change.action !== 'edit' && change.action !== 'unlock') requireEditable(turn, paused);
      const events: BrowserEventDraft[] = [];
      if (change.action === 'move' || change.action === 'sendNow') {
        const turns = repository.turnsOf(turn.sessionId, tx);
        const queue = turns.filter(queuedTurn);
        if (change.action === 'move') {
          if (!paused && queue.some(item => item.sendNow && item.id === change.beforeTurnId))
            throw new AorkError('QUEUE_CHANGED', '请等待正在发送的消息。', 409);
          return { result: moveQueuedTurn(repository, tx, queue, turn, change.beforeTurnId, events), events };
        }
        service.requireOpenSession(turn.sessionId, tx);
        const target = followupTarget(turns, change.activeTurnId, turn.runId);
        const current = repository.run(turn.runId, tx);
        if (!current || current.generation !== turn.generation || current.state !== 'ready' || current.hostEpoch !== context.owner.hostEpoch)
          throw new AorkError('RUN_NOT_READY', '当前连接已变化。', 409);
        if (current.configuration && ['accepted', 'dispatching', 'delivery_unknown'].includes(current.configuration.state))
          throw new AorkError('RUN_CONFIGURATION_BUSY', '请等待 Agent 选项生效。', 409);
        if (turn.configurationRun?.runId === current.runId && turn.configuration?.revision !== current.negotiated?.revision)
          throw new AorkError('RUN_CONFIGURATION_CHANGED', '排队时的 Agent 选项已变化，请使用当前选项重新发送。', 409);
        return { result: sendNow(tx, target, turn, queue, events), events };
      }
      const result = editQueuedTurn(repository, tx, turn, change, events);
      repository.updateTurn(tx, result);
      events.push(turnChanged(result));
      return { result, events };
    },
  });
  function removeQueuedInput(tx: SyncTransaction, turn: Turn, reason: string) {
    const { queueEditId: _edit, sendNow: _reserved, ...input } = turn;
    const result = { ...input, state: 'removed' as const, reason };
    repository.updateTurn(tx, result);
    return { result, events: [turnChanged(result)] };
  }
  context.durableCommand('sessions.removeQueuedTurn',{
    version:1,payload:removeQueuedTurnSchema,result:turnSchema,events:turnEvents,
    execute(payload,_prepared,tx,request){
      const turn=repository.turn(payload.turnId,tx);
      if(!turn)throw new AorkError('TURN_UNAVAILABLE','Turn is unavailable',404);
      requireOwnedSession(turn.sessionId,request.identity,tx);
      requireEditable(turn, repository.paused(turn.sessionId, tx));
      return removeQueuedInput(tx, turn, 'User removed input before dispatch. Original input is retained in history.');
    },
  });
  context.durableCommand('sessions.continueQueue',{
    version:1,payload:continueQueueSchema,result:queueStateSchema,events:turnEvents,
    execute(payload,_prepared,tx,request){const session=requireOwnedSession(payload.sessionId,request.identity,tx);service.requireOpenSession(session.id,tx);requireRuntime();const runs=repository.runs(tx).filter(run=>run.sessionId===session.id);const run=runs.at(-1);if(!run||run.runId!==payload.runId||run.state!=='ready'||run.hostEpoch!==context.owner.hostEpoch)throw new AorkError('RUN_NOT_READY','Continue requires the current ready Run',409);
      const turns=repository.turns(tx).filter(turn=>turn.sessionId===session.id);if(turns.some(activeTurn))throw new AorkError('SESSION_TURN_ACTIVE','Wait for the current prompt to finish before continuing the queue',409);
      // A Run that continued the previous native session kept the context those inputs were written for;
      // only a fresh native context asks the reader to confirm them again.
      const queued = turns.filter(queuedTurn);
      if (!payload.allowNewContext && queueRequiresNewContext(run, runs, queued)) throw new AorkError('QUEUE_NEW_CONTEXT_CONFIRMATION_REQUIRED','Queued inputs belong to a previous Run. Explicitly choose the new native context before continuing.',409);
      const events: BrowserEventDraft[] = [];
      for (const turn of queued) {
        if (!turn.sendNow && turn.runId === run.runId && turn.generation === run.generation) continue;
        const configurationRun = turn.configurationRun ?? { runId: turn.runId, generation: turn.generation };
        const { sendNow: _reserved, ...retained } = turn;
        const updated = { ...retained, runId: run.runId, generation: run.generation, ...(turn.configuration ? { configurationRun } : {}) };
        repository.updateTurn(tx, updated);
        events.push({ type: 'sessions.turnChanged', version: 1, entityId: turn.id, payload: updated });
      }
      repository.resume(tx,session.id);const result={sessionId:session.id,dispatchPaused:false,runId:run.runId};return{result,events:[...events,{type:'sessions.queueChanged',version:1,entityId:session.id,payload:result}]};},
  });
  function cancelOwnedTurn(tx: SyncTransaction, turn: Turn) {
    if (turn.state === 'cancelling') return { result: turn, events: [] };
    if (!activeTurn(turn) && !queuedTurn(turn)) return { result: turn, events: [] };
    if (queuedTurn(turn)) requireEditable(turn, repository.paused(turn.sessionId, tx));
    if (activeTurn(turn)) requireRuntime().acceptCancel(tx, context.owner, turn.id);
    const updated = { ...turn, state: queuedTurn(turn) ? 'cancelled' as const : 'cancelling' as const };
    repository.updateTurn(tx, updated);
    const events: BrowserEventDraft[] = [{ type: 'sessions.turnChanged', version: 1, entityId: turn.id, payload: updated }];
    if (!repository.paused(turn.sessionId, tx) && repository.turnsOf(turn.sessionId, tx).some(queuedTurn)) {
      repository.pause(tx, turn.sessionId);
      events.push({ type: 'sessions.queueChanged', version: 1, entityId: turn.sessionId, payload: { sessionId: turn.sessionId, dispatchPaused: true } });
    }
    return { result: updated, events };
  }
  context.durableCommand('sessions.cancelTurn',{
    version:1,payload:cancelTurnSchema,result:turnSchema,events:turnEvents,
    execute(payload, _prepared, tx, request) {
      const turn = repository.turn(payload.turnId, tx);
      if (!turn) throw new AorkError('TURN_UNAVAILABLE', 'Turn is unavailable', 404);
      requireOwnedSession(turn.sessionId, request.identity, tx);
      return cancelOwnedTurn(tx, turn);
    },
  });
  /** The title an untitled Session takes from its first input: its first line without heading,
   * quote or list markers, to sixty characters. Whitespace-only input yields none. */
  function titleOf(text:string){const line=text.split('\n').map(value=>value.trim()).find(value=>value!=='')?.replace(/^(?:#+|>)\s*/,'').replace(/^(?:[-*+]|\d+[.)])\s+/,'').trim()??'';return Array.from(line).slice(0,60).join('')||undefined;}
  function referenceName(name:string|undefined){
    // Fifty UUID/linkage summaries plus256 serialized UTF-8 bytes per label
    // fit under the existing32768-byte snapshot limit, even for escaped names.
    // An untitled Session has no label at all; the reader falls back to its identity.
    if(name===undefined)return {} as {name?:string;nameTruncated?:true};
    if(Buffer.byteLength(JSON.stringify(name))<=256)return {name};
    let preview='';let bytes=2;
    for(const point of name){
      const charge=Buffer.byteLength(JSON.stringify(point))-2;
      if(bytes+charge>256)break;
      preview+=point;bytes+=charge;
    }
    return {name:preview,nameTruncated:true as const};
  }
  context.snapshot('sessions.references',{maxBytes:32768,read(parameters,request,tx){
    const ids=parameters.ids?.split(',')??[];if(Object.keys(parameters).some(key=>key!=='ids')||ids.length>50||ids.some(id=>!z.uuid().safeParse(id).success))throw new AorkError('SESSION_QUERY_INVALID','Choose up to fifty Session references',400);
    return sessionReferencesSchema.parse({sessions:ids.flatMap(id=>{const row=repository.get(id,tx);return row&&row.principal===request.identity?[{id:row.session.id,...referenceName(row.session.name),workspaceId:row.session.workspaceId}]:[];})});
  }});
  context.snapshot('sessions.reply',{maxBytes:1024*1024,read(parameters,request,tx){
    const parsed=z.object({turnId:z.uuid(),after:z.string().regex(/^(0|[1-9][0-9]{0,8})$/).default('0')}).strict().safeParse(parameters);if(!parsed.success)throw new AorkError('REPLY_QUERY_INVALID','Choose a valid completed reply page',400);
    const turn=repository.turn(parsed.data.turnId,tx);const row=turn&&repository.get(turn.sessionId,tx);if(!turn||!row||row.principal!==request.identity||!repository.replies(turn.sessionId,tx).some(reply=>reply.id===turn.id))throw new AorkError('REPLY_UNAVAILABLE','Completed reply is unavailable',404);
    const rows=repository.replyMessages(turn.sessionId,turn.id,Number(parsed.data.after),tx);const messages=rows.slice(0,50);while(messages.length>1&&Buffer.byteLength(JSON.stringify(messages))>900000)messages.pop();
    return {activityId:turn.id,sessionId:turn.sessionId,turnId:turn.id,messages,...(rows.length>messages.length?{next:String(messages.at(-1)!.sequence)}:{})};
  }});
  function readTimeline(parameters:Readonly<Record<string,string>>,request:RequestContext,tx?:ReadSnapshot|SyncTransaction){
    const id=z.uuid().safeParse(parameters.sessionId);if(!id.success)throw new AorkError('SESSION_QUERY_INVALID','Choose a Session');const row=repository.get(id.data,tx);if(!row||row.principal!==request.identity)throw new AorkError('SESSION_UNAVAILABLE','Session is unavailable',404);
    const turns=repository.turnsOf(id.data,tx);const recent=repository.messages(id.data,tx);const tools=repository.tools(id.data,tx);const loaded=new Set(recent.map(message=>message.id));
    // A long active stream can push accepted user messages outside the recent
    // chunk window. Keep a preview of every actionable input discoverable.
    const retained = turns.filter(turn => activeTurn(turn) || queuedTurn(turn)).flatMap(turn => {
      const keys = [`${turn.id}:user`];
      if (turn.pendingGuideId) keys.push(`${turn.id}:guide:${turn.pendingGuideId}`);
      return keys.flatMap(key => {
        const message = !loaded.has(key) && repository.message(key, tx);
        return message ? [message] : [];
      });
    });
    const replies=repository.replies(id.data,tx);
    // At most150 final Turn IDs; reserve their fixed UUID-summary charge while
    // preserving the accepted900k bound for the entire composed public DTO.
    const plan=repository.plan(id.data,tx);
    const value=boundedTimeline({sessionId:id.data,completedReplies:[],dispatchPaused:repository.paused(id.data,tx),turns,messages:[...retained,...recent],tools,...(plan?{plan}:{}),truncated:recent.length===1000||tools.length===200},Math.min(150,replies.length)*110);
    // Read IDs describe only the final display result, after all accepted input
    // summaries, protected previews and Agent-chunk byte compaction have run.
    const included=new Set(value.turns.filter(turn=>!turn.inherited).map(turn=>turn.id));
    value.completedReplies=replies.filter(reply=>included.has(reply.id)&&value.messages.filter(message=>message.turnId===reply.id&&message.role==='agent'&&!message.truncated).length===reply.message_count).map(reply=>({activityId:reply.id,turnId:reply.id}));
    return value;
  }
  function readTurnDetail(parameters:Readonly<Record<string,string>>,request:RequestContext,tx?:ReadSnapshot|SyncTransaction){
    const parsed=z.object({turnId:z.uuid()}).strict().safeParse(parameters);if(!parsed.success)throw new AorkError('SESSION_QUERY_INVALID','Choose a Turn');const turn=repository.turn(parsed.data.turnId,tx);const row=turn&&repository.get(turn.sessionId,tx);if(!turn||!row||row.principal!==request.identity)throw new AorkError('TURN_UNAVAILABLE','Turn is unavailable',404);
    const input=repository.message(`${turn.id}:user`,tx);if(!input)throw new AorkError('TURN_INPUT_MISSING','Original input is unavailable',500);
    return turnDetailSchema.parse({sessionId:turn.sessionId,turn,input});
  }
  context.resource(SESSION_TURN_DETAIL,{maxBytes:64*1024,read(parameters,request){return{bytes:Buffer.from(JSON.stringify(readTurnDetail(parameters,request))),mediaType:'application/json'};}});
  context.snapshot(SESSION_TURN_DETAIL,{maxBytes:64*1024,read:readTurnDetail});
  const agentToolAddress = z.object({ sessionId: z.uuid(), turnId: z.uuid(), toolCallId: z.string().min(1).max(200) });
  function agentToolAccess({ sessionId, turnId, toolCallId }: z.infer<typeof agentToolAddress>, request: RequestContext) {
    const row = repository.get(sessionId);
    const turn = repository.turn(turnId);
    if (!row || row.principal !== request.identity || !turn || turn.sessionId !== sessionId) {
      throw new AorkError('AGENT_TRANSCRIPT_UNAVAILABLE', 'Agent transcript is unavailable', 404);
    }
    const tool = repository.tool(`${turnId}:${toolCallId}`);
    return { tool, location: {
      principal: row.principal, workspaceId: row.session.workspaceId, sessionId, turnId,
      runId: turn.runId, generation: turn.generation, inherited: turn.inherited === true,
    } };
  }
  context.resource(SESSION_WORKFLOW_AGENT_DETAIL, { maxBytes: WORKFLOW_AGENT_DETAIL_LIMITS.bytes, async read(parameters, request) {
    const parsed = agentToolAddress.extend({ agentId: z.string().min(1).max(128) }).strict().safeParse(parameters);
    if (!parsed.success) throw new AorkError('WORKFLOW_AGENT_QUERY_INVALID', 'Choose a workflow Agent', 400);
    const { turnId, agentId } = parsed.data;
    const { tool, location } = agentToolAccess(parsed.data, request);
    const workflow = tool?.turnId === turnId && tool.detail?.kind === 'workflow' ? tool.detail : undefined;
    const agent = workflow?.agents?.find(candidate => candidate.id === agentId);
    if (!agent) throw new AorkError('WORKFLOW_AGENT_UNAVAILABLE', 'Workflow Agent is unavailable', 404);

    const native = workflow?.runId && runtime?.workflowAgentDetail ? await runtime.workflowAgentDetail({
      ...location, workflowRunId: workflow.runId, agentId,
    }) : undefined;
    const ongoing = ['start', 'running', 'in_progress', 'pending', 'waiting', 'queued', 'paused'].includes(agent.state);
    const preview = {
      entries: agent.result ? [{ id: 'preview', kind: ongoing ? 'text' as const : 'result' as const, text: agent.result }] : [],
      ...(agent.resultTruncated ? { truncated: true as const } : {}),
    };
    const value = workflowAgentDetailSchema.parse({ label: agent.label, ...(native ?? preview) });
    return { bytes: Buffer.from(JSON.stringify(value)), mediaType: 'application/json' };
  } });
  context.resource(SESSION_SUBAGENT_DETAIL, { maxBytes: WORKFLOW_AGENT_DETAIL_LIMITS.bytes, async read(parameters, request) {
    const parsed = agentToolAddress.strict().safeParse(parameters);
    if (!parsed.success) throw new AorkError('SUBAGENT_QUERY_INVALID', 'Choose a subagent', 400);
    const { turnId, toolCallId } = parsed.data;
    const { tool, location } = agentToolAccess(parsed.data, request);
    if (!tool || tool.turnId !== turnId || tool.detail?.kind !== 'subagent') {
      throw new AorkError('AGENT_TRANSCRIPT_UNAVAILABLE', 'Agent transcript is unavailable', 404);
    }
    const nativeId = /^subagent:([\w-]{1,100})(?::generation:[0-9]+)?$/u.exec(toolCallId)?.[1];
    const native = nativeId ? await runtime?.subagentDetail?.({ ...location, agentId: nativeId }) : undefined;
    const value = workflowAgentDetailSchema.parse({ label: tool.detail.name, entries: [], ...native });
    return { bytes: Buffer.from(JSON.stringify(value)), mediaType: 'application/json' };
  } });
  context.resource('sessions.timeline',{maxBytes:1024*1024,read(parameters,request){return{bytes:Buffer.from(JSON.stringify(readTimeline(parameters,request))),mediaType:'application/json'};}});
  context.snapshot('sessions.timeline',{maxBytes:1024*1024,read:readTimeline});
  const backgroundTasksMaxBytes = 1024 * 1024;
  context.snapshot(SESSION_BACKGROUND_TASKS, { maxBytes: backgroundTasksMaxBytes, read(parameters, request, tx) {
    const parsed = z.object({ sessionId: z.uuid() }).strict().safeParse(parameters);
    if (!parsed.success) throw new AorkError('SESSION_QUERY_INVALID', 'Choose a Session', 400);
    const { sessionId } = parsed.data;
    const row = repository.get(sessionId, tx);
    if (!row || row.principal !== request.identity) throw new AorkError('SESSION_UNAVAILABLE', 'Session is unavailable', 404);
    const value: BackgroundTasks = { sessionId, tasks: [] };
    let bytes = Buffer.byteLength(JSON.stringify(value)) + Buffer.byteLength(',"truncated":true');
    for (const record of repository.backgroundTasks(sessionId, tx)) {
      const task = record.tool.detail?.kind === 'workflow'
        ? { ...record, tool: { ...record.tool, detail: projectWorkflowPhases(record.tool.detail) } }
        : record;
      bytes += Buffer.byteLength(JSON.stringify(task)) + (value.tasks.length ? 1 : 0);
      if (value.tasks.length >= BACKGROUND_TASKS_LIMIT || bytes > backgroundTasksMaxBytes) {
        value.truncated = true;
        break;
      }
      value.tasks.push(task);
    }
    return backgroundTasksSchema.parse(value);
  } });
  context.snapshot(SESSION_BACKGROUND_TASK_INDEX, { maxBytes: 128 * 1024, read(parameters, request, tx) {
    if (Object.keys(parameters).length) throw new AorkError('SESSION_QUERY_INVALID', 'The background task index accepts no parameters', 400);
    if (!request.identity) throw new AorkError('AUTHENTICATION_REQUIRED', 'Sign in to view background tasks', 401);
    return backgroundTaskIndexSchema.parse(repository.backgroundTaskIndex(request.identity, tx));
  } });
  function projection(session: Session, tx?: ReadSnapshot | SyncTransaction) {
    const turns = repository.turnsOf(session.id, tx);
    const runs = repository.runs(tx).filter(run => run.sessionId === session.id);
    const run = runs.at(-1);
    const dispatchPaused = repository.paused(session.id, tx);
    return {
      session, dispatchPaused,
      ...(dispatchPaused && run?.state === 'ready' && queueRequiresNewContext(run, runs, turns.filter(queuedTurn)) ? { queueRequiresNewContext: true as const } : {}),
      linkedTo: repository.handoffsBySource(session.id, tx).map(value => ({ sessionId: value.sessionId })),
      currentTurn: turns.filter(activeTurn).at(-1) ?? turns.filter(turn => !queuedTurn(turn)).at(-1),
      execution: run ? publicRun(run) : { state: 'not-started' as const },
    };
  }
  context.snapshot('sessions.overview',{maxBytes:1024*1024,read(_parameters,request,tx){return sessionsProjectionSchema.parse({sessions:repository.list(request.identity!,tx).map(session=>projection(session,tx))});}});
  async function entry(session: Session) {
    let status = 'open'; try { workspaces.requireWorkspace(session.workspaceId); } catch { status = 'unavailable'; }
    return sessionEntrySchema.parse({...projection(session),environment:{status,directory:await workspaces.inspectDirectory(session.workspaceId)}});
  }
  context.query('sessions.environments',{access:'authenticated',async execute(request){return sessionEnvironmentsSchema.parse({environments:await Promise.all(repository.list(request.identity!).map(async session=>{const value=await entry(session);return{sessionId:session.id,environment:value.environment};}))});}});
  context.query('sessions.overview', { access: 'authenticated', async execute(request) {
    return sessionsOverviewSchema.parse({ sessions: await Promise.all(repository.list(request.identity!).map(entry)) });
  } });
  // The version is compared by the reader against the type's current detection; detecting here would probe every adapter again.
  context.query('sessions.agentOptions', { access: 'authenticated', execute(request) {
    return agentOptionsSchema.parse({ options: providers.list().flatMap(provider => {
      const record = keptAgentOptions(context.state, request.identity!, provider.id);
      return record ? [record] : [];
    }) });
  } });
  context.resource('sessions.detail', { maxBytes: 1024 * 1024, async read(parameters, request) {
    const input = archiveSessionSchema.safeParse(parameters); if (!input.success) throw new AorkError('SESSION_QUERY_INVALID', 'Choose a valid Session ID');
    const row = repository.get(input.data.id); if (!row || row.principal !== request.identity) throw new AorkError('SESSION_UNAVAILABLE', 'Session is unavailable', 404);
    return { bytes: Buffer.from(JSON.stringify(await entry(row.session))), mediaType: 'application/json' };
  } });
  async function selectProfile(input: { workspaceId: string; profileId?: string | undefined; providerId?: string | undefined }, principal: string) {
    if (input.providerId === undefined) return input.profileId;
    const connection = context.owner.serviceOwners[LAUNCH_OVERRIDES]
      ? context.service<LaunchEnvironmentOverrides>(LAUNCH_OVERRIDES)
      : undefined;
    const usesSupplier = connection?.connectionUsesCredential?.(input.workspaceId, input.providerId);
    const profile = usesSupplier && profiles.ensureConnectionDefault
      ? await profiles.ensureConnectionDefault(input.providerId, principal)
      : await profiles.ensureDefault(input.providerId, principal);
    return profile.id;
  }
  const createSession = {
    version: 1, payload: createSessionSchema, result: sessionSchema,
    events: { 'sessions.created': { version: 1, payload: sessionSchema } },
    async prepare(payload: SessionInput, request: Principal) {
      return { profileId: (await selectProfile(payload, request.identity!))! };
    },
    execute(payload: SessionInput, prepared: { profileId: string }, transaction: SyncTransaction, request: Principal) {
      const workspace = workspaces.requireWorkspace(payload.workspaceId, transaction);
      const profile = profiles.snapshot(prepared.profileId, transaction);
      const provider = providers.get(profile.providerId);
      if (!provider) throw new AorkError('PROVIDER_UNAVAILABLE', 'Agent Provider is not registered', 409);
      const { stateDirectory: _privateStateDirectory, ...selection } = profile;
      const {tools:_toolRefs,providerId:_providerId,...sessionInput}=payload;
      // Without a name the Session is titled after its first accepted input.
      const session = sessionSchema.parse({ ...sessionInput, id: randomUUID(), status: 'open', createdAt: new Date().toISOString(), ...(payload.name === undefined ? { autoTitle: true } : {}), workspace, profile: selection, providerLabel: provider.label });
      repository.insert(transaction, request.identity!, session);
      tools.createSelection(transaction,{sessionId:session.id,principal:request.identity!,workspaceId:workspace.id},payload.tools);
      return { result: session, events: [{ type: 'sessions.created', version: 1, entityId: session.id, payload: session }] };
    },
  };
  context.durableCommand('sessions.create', createSession);
  registerFork(context, repository, { tools, workspaces, profiles, providers }, selectProfile);
  const archivedEvents={'sessions.archived':{version:1,payload:sessionSchema}};
  function assertSessionRunsStopped(tx: SyncTransaction, id: string, message: string) {
    if (repository.runs(tx).some(run => run.sessionId === id && run.state !== 'stopped')) {
      throw new AorkError('SESSION_RUN_ACTIVE', message, 409);
    }
  }
  /** Archives one Session and its tool selection. The command and the automatic check share it: what
   * archival must refuse is thrown here, before anything of this Session is written. */
  function archiveSession(tx: SyncTransaction, principal: string, session: Session) {
    assertSessionRunsStopped(tx, session.id, 'Active or unknown Runs must be resolved before archival');
    for (const participant of participants.values()) {
      if (!participant) throw new AorkError('SESSION_ARCHIVE_POLICY_UNAVAILABLE', 'Execution ownership must be verified before archiving', 409);
      const outcome: unknown = participant.assertCanArchive(structuredClone(session), tx);
      if (outcome && typeof outcome === 'object' && 'then' in outcome) {
        void Promise.resolve(outcome).catch(() => {});
        throw new AorkError('SESSION_ARCHIVE_POLICY_INVALID', 'Archive policy must complete synchronously', 409);
      }
    }
    tools.archiveSelection(tx,session.id);
    const archived = { ...session, status: 'archived' as const }; repository.update(tx, archived);
    if (session.status !== 'archived') recordArchivedReplies(tx, principal, session.id);
    return archived;
  }
  context.durableCommand('sessions.archive', {
    version: 1, payload: archiveSessionSchema, result: sessionSchema,
    events: archivedEvents,
    execute({ id }, _prepared, transaction, request) {
      const row = repository.get(id, transaction);
      if (!row || row.principal !== request.identity) throw new AorkError('SESSION_UNAVAILABLE', 'Session is unavailable', 404);
      const session = archiveSession(transaction, row.principal, row.session);
      return { result: session, events: [{ type: 'sessions.archived', version: 1, entityId: session.id, payload: session }] };
    },
  });
  // Session browser presentation commands. They never change execution state and
  // publish the same sessionChanged event the browser snapshot resyncs on.
  const requireOwnedRow=(id:string,identity:string|undefined,tx?:SyncTransaction)=>{const row=repository.get(id,tx);if(!row||row.principal!==identity)throw new AorkError('SESSION_UNAVAILABLE','Session is unavailable',404);return row;};
  context.durableCommand('sessions.unarchive', {
    version: 1, payload: archiveSessionSchema, result: sessionSchema, events: sessionEvents,
    execute({ id }, _prepared, tx, request) {
      const { session } = requireOwnedRow(id, request.identity, tx);
      if (session.status === 'open') return { result: session, events: [] };
      if (!tools.restoreSelection) throw new AorkError('TOOL_SELECTION_RESTORE_UNAVAILABLE', '当前工具插件不支持恢复已归档的会话配置', 409);
      tools.restoreSelection(tx, id);
      // Restoring counts as activity: the Session has otherwise been idle since before its archival,
      // and the next automatic check would archive it again at once.
      const restored = sessionSchema.parse({ ...session, status: 'open' as const, updatedAt: new Date().toISOString() });
      repository.update(tx, restored);
      return { result: restored, events: [{ type: 'sessions.sessionChanged', version: 1, entityId: id, payload: restored }] };
    },
  });
  context.durableCommand('sessions.delete', {
    version: 1, payload: archiveSessionSchema, result: archiveSessionSchema,
    events: { 'sessions.deleted': { version: 1, payload: archiveSessionSchema } },
    execute({ id }, _prepared, tx, request) {
      const { principal, session } = requireOwnedRow(id, request.identity, tx);
      if (session.status !== 'archived') throw new AorkError('SESSION_NOT_ARCHIVED', '请先归档会话再删除', 409);
      assertSessionRunsStopped(tx, id, '会话的运行仍在进行或状态未知，请先确认运行已停止');
      tools.deleteSelection?.(tx, id);
      repository.delete(tx, id);
      clearConfiguration(context.state, id);
      deletedSessionStream.append(tx, id, { principal, sessionId: id });
      const result = { id };
      return { result, events: [{ type: 'sessions.deleted', version: 1, entityId: id, payload: result }] };
    },
  });
  context.snapshot('sessions.archivePolicy',{maxBytes:4096,read(_parameters,request){return keptArchivePolicy(context.state,request.identity!);}});
  context.query('sessions.archivePolicy',{access:'authenticated',execute(request){return keptArchivePolicy(context.state,request.identity!);}});
  context.command('sessions.setArchivePolicy',{access:'authenticated',execute(payload,request){
    const parsed=setArchivePolicySchema.safeParse(payload);
    if(!parsed.success)throw new AorkError('SESSION_ARCHIVE_POLICY_INVALID','Choose a whole number of days from 0 to 3650',400);
    const kept=keptArchivePolicy(context.state,request.identity!);
    context.state.set(archivePolicyKey(request.identity!),JSON.stringify(sessionArchivePolicySchema.parse({...kept,inactiveDays:parsed.data.inactiveDays})));
    // A saved rule applies at once rather than at the next hourly check.
    autoArchive();
    return keptArchivePolicy(context.state,request.identity!);
  }});
  context.durableCommand('sessions.rename',{
    version:1,payload:renameSessionSchema,result:sessionSchema,events:sessionEvents,
    execute(payload,_prepared,tx,request){const row=requireOwnedRow(payload.id,request.identity,tx);if(row.session.status!=='open')throw new AorkError('SESSION_UNAVAILABLE','Session is archived',409);
      // A manual rename claims the title: the autoTitle flag leaves the record entirely rather than
      // being set to undefined, which the durable serializer does not accept.
      const {autoTitle:_provisional,...untitled}=row.session;const session=sessionSchema.parse({...untitled,name:payload.name,updatedAt:new Date().toISOString()});repository.update(tx,session);
      return{result:session,events:[{type:'sessions.sessionChanged',version:1,entityId:session.id,payload:session}]};},
  });
  context.durableCommand('sessions.setPin',{
    version:1,payload:setPinSchema,result:sessionSchema,events:sessionEvents,
    execute(payload,_prepared,tx,request){const row=requireOwnedRow(payload.id,request.identity,tx);if(row.session.status!=='open')throw new AorkError('SESSION_UNAVAILABLE','Session is archived',409);
      const session=sessionSchema.parse({...row.session,pinned:payload.pinned||undefined});repository.update(tx,session);
      return{result:session,events:[{type:'sessions.sessionChanged',version:1,entityId:session.id,payload:session}]};},
  });
  context.durableCommand('sessions.reorder',{
    version:1,payload:reorderSchema,result:z.object({orderedIds:z.array(z.uuid()).max(500)}).strict(),events:sessionEvents,
    execute(payload,_prepared,tx,request){
      const updates:Session[]=[];const seen=new Set<string>();
      payload.orderedIds.forEach((sessionId,index)=>{
        const row=requireOwnedRow(sessionId,request.identity,tx);
        if(row.session.workspaceId!==payload.workspaceId)throw new AorkError('SESSION_QUERY_INVALID','Reordered sessions must belong to one Workspace',400);
        if(seen.has(sessionId))throw new AorkError('SESSION_QUERY_INVALID','Reordered sessions must be unique',400);
        seen.add(sessionId);
        updates.push(sessionSchema.parse({...row.session,order:index}));
      });
      for(const session of updates)repository.update(tx,session);
      return{result:{orderedIds:payload.orderedIds},events:updates.map(session=>({type:'sessions.sessionChanged' as const,version:1 as const,entityId:session.id,payload:session}))};
    },
  });
  // Context handoff: an explicit linked new Session. The source Session, its inputs,
  // Interactions and artifact associations stay untouched and readable; no native
  // session identity is copied across Providers and nothing claims lossless migration.
  const requireReadableSource=(id:string,identity:string|undefined,tx?:SyncTransaction)=>{const row=repository.get(id,tx);if(!row||row.principal!==identity)throw new AorkError('SESSION_UNAVAILABLE','Source Session is unavailable',404);return row;};
  const safeCarryName=(path:string)=>{const base=path.split('/').at(-1)??'file';const cleaned=base.replace(/[^A-Za-z0-9._-]+/g,'_').replace(/^\.+/,'').slice(-96);return cleaned||'file';};
  async function resolveCarry(payload:z.infer<typeof createLinkedSessionSchema>,principal:string){
    const files:SessionHandoff['carry']['files']=[];const versions:SessionHandoff['carry']['artifactVersions']=[];
    for(const file of payload.carry.files){
      const bytes=await workspaces.files.download(file.workspaceId,file.path);
      if(file.workspaceId===payload.workspaceId){files.push({path:file.path,kind:file.kind});continue;}
      const digest=createHash('sha256').update(bytes).digest('hex');
      const path=`.aork-handoff-${createHash('sha256').update(`${payload.sourceSessionId}:${file.path}`).digest('hex').slice(0,12)}-${safeCarryName(file.path)}`;
      try{await workspaces.files.upload(payload.workspaceId,path,bytes);}
      catch(error){
        // A retried handoff recreates the same deterministic path; identical immutable
        // bytes are an already-copied carry, different bytes are a correctable conflict.
        if(!isAorkError(error)||error.code!=='WORKSPACE_FILE_EXISTS')throw error;
        const existing=await workspaces.files.download(payload.workspaceId,path);
        if(createHash('sha256').update(existing).digest('hex')!==digest||existing.byteLength!==bytes.byteLength)throw new AorkError('HANDOFF_FILE_CONFLICT','A different file already occupies the controlled handoff path; rename it or choose another target Workspace',409);
      }
      files.push({path,kind:file.kind});
    }
    for(const selection of payload.carry.artifactVersions){
      if(!artifactVersions)throw new AorkError('ARTIFACTS_UNAVAILABLE','Artifact versions cannot be carried while the artifacts capability is disabled',409);
      const version=artifactVersions.inspectVersion(principal,selection.versionId);
      if(version.content.kind!=='captured-file')throw new AorkError('ARTIFACT_EXTERNAL_REFERENCE','External artifact references carry no local bytes to carry',409);
      versions.push({versionId:version.id,artifactId:version.artifactId,ordinal:version.ordinal,kind:selection.kind,filename:version.content.filename,size:version.content.size,sha256:version.content.sha256});
    }
    return {...(payload.carry.summary!==undefined?{summary:payload.carry.summary}:{}),files,artifactVersions:versions};
  }
  const handoffCreationEvents={'sessions.created':{version:1,payload:sessionSchema},'sessions.handoffChanged':{version:1,payload:handoffRecordSchema}};
  context.durableCommand('sessions.createLinked',{
    version:1,payload:createLinkedSessionSchema,result:sessionSchema,events:handoffCreationEvents,
    async prepare(payload,request){requireReadableSource(payload.sourceSessionId,request.identity);const carry=await resolveCarry(payload,request.identity!);return {carry};},
    execute(payload,prepared,transaction,request){
      requireReadableSource(payload.sourceSessionId,request.identity,transaction);
      const workspace=workspaces.requireWorkspace(payload.workspaceId,transaction);
      const profile=profiles.snapshot(payload.profileId,transaction);
      const provider=providers.get(profile.providerId);
      if(!provider)throw new AorkError('PROVIDER_UNAVAILABLE','Agent Provider is not registered',409);
      const { stateDirectory: _privateStateDirectory, ...profileSelection } = profile;
      const { carry: _carriedSelection, sourceSessionId: _sourceSelection, ...creation } = payload;
      // A handoff Session never inherits a native session identity; it starts from an
      // explicit user-selected carry only, on whichever Provider the user chose.
      const session=sessionSchema.parse({...creation,id:randomUUID(),status:'open',createdAt:new Date().toISOString(),workspace,profile:profileSelection,providerLabel:provider.label,linkedFrom:{sessionId:payload.sourceSessionId}});
      const handoff=handoffRecordSchema.parse({id:randomUUID(),sessionId:session.id,sourceSessionId:payload.sourceSessionId,createdAt:new Date().toISOString(),state:'pending',carry:prepared.carry});
      repository.insert(transaction,request.identity!,session);
      // Linked Sessions carry an empty tool selection like sessions.create's default,
      // so a later startRun can capture its Run grant over the same public seam.
      tools.createSelection(transaction,{sessionId:session.id,principal:request.identity!,workspaceId:workspace.id},[]);
      repository.insertHandoff(transaction,handoff);
      return {result:session,events:[{type:'sessions.created',version:1,entityId:session.id,payload:session},{type:'sessions.handoffChanged',version:1,entityId:session.id,payload:handoff}]};
    },
  });
  const HANDOFF_DEFAULT_TEXT='[上下文交接] 继续之前的工作；仅携带以下明确选择的内容，见附件。';
  context.durableCommand('sessions.sendHandoff',{
    version:1,payload:sendHandoffSchema,result:turnSchema,events:handoffEvents,
    async prepare(payload,request){
      const session=requireOwnedSession(payload.sessionId,request.identity);
      const handoff=repository.handoff(session.id);
      if(!handoff)throw new AorkError('HANDOFF_UNAVAILABLE','This Session has no handoff context to send',404);
      if(handoff.state!=='pending')throw new AorkError('HANDOFF_ALREADY_SENT','This handoff context was already sent as an input',409);
      const run=repository.runs().filter(run=>run.sessionId===session.id).at(-1);
      if(!run||run.state!=='ready')throw new AorkError('RUN_NOT_READY','Prepare a ready Run before sending handoff context',409);
      const text=handoff.carry.summary??HANDOFF_DEFAULT_TEXT;
      const attachments=[...handoff.carry.files.map(file=>({path:file.path,kind:file.kind})),...handoff.carry.artifactVersions.map(version=>({artifactVersionId:version.versionId,kind:version.kind}))];
      const captured=await captureInput(workspaces,artifactVersions,request.identity!,session.workspaceId,text,attachments,run.negotiated);
      return {...captured,text,runId:run.runId,generation:run.generation,revision:run.negotiated?.revision};
    },
    execute(payload,prepared,transaction,request){
      const session=requireOwnedSession(payload.sessionId,request.identity,transaction);service.requireOpenSession(session.id,transaction);
      const handoff=repository.handoff(session.id,transaction);
      if(!handoff)throw new AorkError('HANDOFF_UNAVAILABLE','This Session has no handoff context to send',404);
      if(handoff.state!=='pending')throw new AorkError('HANDOFF_ALREADY_SENT','This handoff context was already sent as an input',409);
      promptForSession(transaction, request.identity!, session.id, prepared.content);
      const turns=repository.turns(transaction);if(turns.filter(turn=>turn.sessionId===session.id&&queuedTurn(turn)).length>=100)throw new AorkError('SESSION_QUEUE_FULL','Remove queued inputs or wait before adding more',409);
      const run=repository.runs(transaction).filter(run=>run.sessionId===session.id).at(-1);if(!run||run.state!=='ready')throw new AorkError('RUN_NOT_READY','Prepare a ready Run before sending handoff context',409);
      if(run.runId!==prepared.runId||run.generation!==prepared.generation||run.negotiated?.revision!==prepared.revision)throw new AorkError('RUN_CONFIGURATION_CHANGED','Run configuration changed while preparing handoff context; retry with current options',409);
      if(run.configuration&&['accepted','dispatching','delivery_unknown'].includes(run.configuration.state))throw new AorkError('RUN_CONFIGURATION_BUSY','Wait for a confirmed Run configuration',409);
      const turn=turnSchema.parse({id:randomUUID(),sessionId:session.id,runId:run.runId,generation:run.generation,configuration:run.negotiated,configurationRun:{runId:run.runId,generation:run.generation},...(prepared.attachments.length?{attachments:prepared.attachments}:{}),state:'queued',acceptanceOrder:nextAcceptanceOrder(turns),createdAt:new Date().toISOString()});
      repository.insertTurn(transaction,turn);repository.insertInput(transaction,turn.id,prepared.content);
      const message={id:`${turn.id}:user`,turnId:turn.id,role:'user' as const,sequence:0,text:prepared.text,order:repository.nextOrder(session.id,transaction)};
      repository.insertMessage(transaction,session.id,message);
      const sent=handoffRecordSchema.parse({...handoff,state:'sent',turnId:turn.id});
      repository.updateHandoff(transaction,sent);
      return {result:turn,events:[{type:'sessions.handoffChanged',version:1,entityId:session.id,payload:sent},{type:'sessions.turnChanged',version:1,entityId:turn.id,payload:turn},{type:'sessions.messageAdded',version:1,entityId:turn.id,payload:message}]};
    },
  });
  /** One automatic archival check, identity by identity: each gets one short transaction, and a
   * Session that archival refuses — an archive participant's, for one — is skipped alone. Returns
   * how many Sessions were archived. */
  function autoArchive(): number {
    let archived = 0;
    for (const principal of new Set(repository.allSessions().map(row => row.principal))) {
      archived += context.transactions.run(tx => {
        const policy = keptArchivePolicy(context.state, principal);
        if (policy.inactiveDays === 0) return 0;
        const sessions = repository.list(principal, tx);
        const ids = new Set(sessions.map(session => session.id));
        const events: import('@aork/sdk/server').BrowserEventDraft[] = [];
        for (const session of autoArchiveCandidates({
          sessions,
          runs: repository.runs(tx).filter(run => ids.has(run.sessionId)),
          turns: repository.turns(tx).filter(turn => ids.has(turn.sessionId)),
        }, policy, Date.now())) {
          try { const archivedSession = archiveSession(tx, principal, session); events.push({ type: 'sessions.archived', version: 1, entityId: archivedSession.id, payload: archivedSession }); }
          catch (error) { if (!isAorkError(error)) throw error; }
        }
        if (!events.length) return 0;
        context.state.set(archivePolicyKey(principal), JSON.stringify(sessionArchivePolicySchema.parse({ ...policy, lastAutoArchiveAt: new Date().toISOString() })));
        context.publishEvents(tx, principal, events, archivedEvents);
        return events.length;
      });
    }
    return archived;
  }
  // The start-up check follows the restart reconciliation, so a Session is judged by its Runs as
  // that left them: stopped where the stop was verified, and unverified otherwise. Plugins that
  // register archive participants activate after this one and are asked from the next check on.
  // A failed later check ends the timer: archival is not urgent, and the next start checks again.
  autoArchive();
  const archiveTimer = setInterval(() => { try { autoArchive(); } catch { clearInterval(archiveTimer); } }, ARCHIVE_CHECK_MS);
  context.effect(() => () => clearInterval(archiveTimer));
  function readHandoff(parameters:Readonly<Record<string,string>>,request:RequestContext,tx?:ReadSnapshot|SyncTransaction){
    const parsed=sendHandoffSchema.safeParse(parameters);if(!parsed.success)throw new AorkError('SESSION_QUERY_INVALID','Choose a valid Session',400);
    const row=repository.get(parsed.data.sessionId,tx);if(!row||row.principal!==request.identity)throw new AorkError('SESSION_UNAVAILABLE','Session is unavailable',404);
    return handoffPageSchema.parse({handoff:repository.handoff(parsed.data.sessionId,tx)??null});
  }
  context.snapshot('sessions.handoff',{maxBytes:32*1024,read:readHandoff});
  context.resource('sessions.handoff',{maxBytes:32*1024,read(parameters,request){return{bytes:Buffer.from(JSON.stringify(readHandoff(parameters,request))),mediaType:'application/json'};}});
}
