import {nativeHistoryChangedSchema,nativeHistoryQuerySchema,nativeHistoryPageSchema,recoverNativeSchema} from '@aork/contracts/recovery';
import { z } from 'zod';
import {TOOLS_SERVICE} from '@aork/contracts/tools';
import type {ToolsService} from '@aork/contracts/tools';
import { RUNTIME_RECONCILIATION, EXECUTION_WRITERS, SESSION_RECONCILIATION, recheckRunSchema, reconciliationSchema, type Reconciliation, type ReconciliationPreparation, type RuntimeReconciliation } from '@aork/contracts/reconciliation';
import { ACP_RUNTIME, runSchema,publicRun,publicRunSchema } from '@aork/contracts/runtime';

import type { AcpRuntime, RuntimeRun } from '@aork/contracts/runtime';
import { createHash, randomUUID } from 'node:crypto';
import { AorkError, isAorkError } from '@aork/sdk';
import type { ServerPluginContext, ReadSnapshot, SyncTransaction, RequestContext, ScopedState } from '@aork/sdk/server';
import { WORKSPACE_SERVICE } from '@aork/contracts/workspace';
import type { WorkspaceService } from '@aork/contracts/workspace';
import { AGENT_PROFILES_SERVICE, AGENT_PROVIDER_REGISTRY, LAUNCH_OVERRIDES } from '@aork/contracts/agent';
import type { AgentProfilesService, AgentProviderRegistry } from '@aork/contracts/agent';
import { sessionReferencesSchema, completedReplyFactSchema, SESSIONS_SERVICE, archiveSessionSchema, createSessionSchema, renameSessionSchema, setPinSchema, reorderSchema, sessionEntrySchema, sessionSchema, sessionsOverviewSchema, sessionsProjectionSchema, sessionEnvironmentsSchema, turnSchema, sendTextSchema, cancelTurnSchema, timelineMessageSchema, toolDisplaySchema, removeQueuedTurnSchema, continueQueueSchema, queueStateSchema, SESSION_TURN_DETAIL, turnDetailSchema, createLinkedSessionSchema, sendHandoffSchema, handoffRecordSchema, handoffPageSchema, agentOptionsSchema, agentOptionRecordSchema } from '@aork/contracts/session';
import type { Turn, SessionHandoff, ArtifactVersionReader, AgentOptionRecord } from '@aork/contracts/session';
import type { Session } from '@aork/contracts/session';
import type { SessionsService } from '@aork/contracts/session';
import { sessionRepository } from './persistence/repository.js';
import { boundedTimeline } from './timeline.js';
import { captureInput } from './input.js';
import { configureRunSchema } from '@aork/contracts/input';
export { persistence } from './persistence/repository.js';
/** Where the Sessions owner keeps what an Agent type last negotiated: one record per type, in this Plugin's own state as the record's JSON text. */
const agentOptionsKey = (providerId: string) => `agentOptions:${providerId}`;
/** The record kept for a type, or nothing: absent, unreadable or malformed. */
function keptAgentOptions(state: ScopedState, providerId: string): AgentOptionRecord | undefined {
  const raw = state.get(agentOptionsKey(providerId));
  if (typeof raw !== 'string') return undefined;
  try { const record = agentOptionRecordSchema.safeParse(JSON.parse(raw)); return record.success ? record.data : undefined; } catch { return undefined; }
}

export async function activate(context: ServerPluginContext) {
  const repository = sessionRepository(context.repository);
  const tools=context.service<ToolsService>(TOOLS_SERVICE);
  let runtime:AcpRuntime|undefined;try{runtime=context.service<AcpRuntime>(ACP_RUNTIME);}catch(error){if(!isAorkError(error)||error.code!=='SERVICE_UNAVAILABLE')throw error;}
  const requireRuntime=()=>{if(!runtime)throw new AorkError('RUNTIME_UNAVAILABLE','ACP Runtime is disabled; history remains readable and existing Claims remain protected',409);return runtime;};
  const workspaces = context.service<WorkspaceService>(WORKSPACE_SERVICE);
  const profiles = context.service<AgentProfilesService>(AGENT_PROFILES_SERVICE);
  const providers = context.service<AgentProviderRegistry>(AGENT_PROVIDER_REGISTRY);
  // Registered by the artifacts owner, which depends on Sessions; no reverse dependency edge.
  let artifactVersions:ArtifactVersionReader|undefined;
  const participants = new Map<string, Parameters<SessionsService['registerArchiveParticipant']>[0] | undefined>();
  const replyStream=context.factStream('completedReplies',completedReplyFactSchema);
  const service: SessionsService = {
    replyFacts:replyStream.source,
    requireSource(principal,source,tx){const row=repository.get(source.sessionId,tx);const turn=repository.turn(source.turnId,tx);if(!row||row.principal!==principal||!turn||turn.sessionId!==source.sessionId||turn.state==='removed')throw new AorkError('SESSION_SOURCE_UNAVAILABLE','Choose an owned Session and an existing, non-removed Turn',404);return{sessionId:source.sessionId,turnId:source.turnId,workspaceId:row.session.workspaceId};},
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
  context.transactions.run(tx=>{for(const row of repository.allSessions()){tools.createSelection(tx,{sessionId:row.session.id,principal:row.principal,workspaceId:row.session.workspaceId},[]);if(row.session.status==='archived')tools.archiveSelection(tx,row.session.id);}});
  const activeTurn=(turn:Turn)=>['dispatching','running','cancelling'].includes(turn.state);
  const queuedTurn=(turn:Turn)=>turn.state==='queued'||turn.state==='accepted';
  const sessionEvents={'sessions.sessionChanged':{version:1,payload:sessionSchema}};
  const turnEvents={'sessions.queueChanged':{version:1,payload:queueStateSchema},'sessions.turnChanged':{version:1,payload:turnSchema},'sessions.messageAdded':{version:1,payload:timelineMessageSchema},'sessions.toolChanged':{version:1,payload:toolDisplaySchema},...sessionEvents};
  const handoffEvents={...turnEvents,'sessions.handoffChanged':{version:1,payload:handoffRecordSchema}};
  /** Session browser recency: presentation-only, tolerant of old records without it. */
  const touchSession=(tx:SyncTransaction,sessionId:string)=>{const row=repository.get(sessionId,tx);if(!row)return;const updated=sessionSchema.parse({...row.session,updatedAt:new Date().toISOString()});repository.update(tx,updated);};
  if(runtime)context.consumeFacts(runtime.turnFacts,{id:'turnProjection',events:turnEvents,apply(fact,tx){
    const turn=repository.turn(fact.payload.turnId,tx);if(!turn)return{principal:'',events:[]};const row=repository.get(turn.sessionId,tx);const run=repository.run(turn.runId,tx);if(!row||!run||run.generation!==fact.payload.generation||run.hostEpoch!==fact.payload.hostEpoch||!activeTurn(turn))return{principal:row?.principal??'',events:[]};
    const value=fact.payload;if(value.kind==='state'&&(value.dispatchPaused||['cancelled','failed','interrupted','delivery_unknown'].includes(value.state))){repository.pause(tx,turn.sessionId);context.publishEvents(tx,row.principal,[{type:'sessions.queueChanged',version:1,entityId:turn.sessionId,payload:{sessionId:turn.sessionId,dispatchPaused:true}}],turnEvents);}
    // Thought is the Agent's reasoning, kept beside its reply; each record takes the Session's next arrival order.
    if(value.kind==='text'){const thought=value.channel==='thought';const message={id:`${turn.id}:${thought?'thought:':''}${value.sequence}`,turnId:turn.id,role:thought?'thought' as const:'agent' as const,sequence:value.sequence,text:value.text,order:repository.nextOrder(turn.sessionId,tx),...(value.messageId?{messageId:value.messageId}:{})};repository.insertMessage(tx,turn.sessionId,message);return{principal:row.principal,events:[{type:'sessions.messageAdded',version:1,entityId:turn.id,payload:message}]};}
    if(value.kind==='tool'){
      // A report keeps the place where it first arrived: a later update of the same call
      // replaces it there instead of moving it to the end of the Turn.
      const detail=value.tool.detail?.kind==='plan'?value.tool.detail:undefined;const prior=repository.tool(`${value.tool.turnId}:${value.tool.toolCallId}`,tx);
      const tool={...value.tool,order:prior?.order??repository.nextOrder(turn.sessionId,tx)};repository.putTool(tx,turn.sessionId,tool);if(detail)repository.putPlan(tx,turn.sessionId,detail.entries);
      return{principal:row.principal,events:[{type:'sessions.toolChanged',version:1,entityId:turn.id,payload:tool}]};}
    const updated=turnSchema.parse(value.kind==='usage'?{...turn,usage:value.usage}:{...turn,...(value.state==='running'?{hasAgentProgress:true}:{}),...(value.stopReason?{stopReason:value.stopReason}:{}),...(value.reason?{reason:value.reason}:{}),...(value.kind==='state'&&!turn.endedAt&&['completed','cancelled','failed','interrupted','delivery_unknown'].includes(value.state)?{endedAt:new Date().toISOString()}:{}),state:turn.state==='cancelling'&&['dispatching','running'].includes(value.state)?'cancelling':value.state});repository.updateTurn(tx,updated);
    if(value.kind==='state'&&['completed','cancelled','failed','interrupted','delivery_unknown'].includes(updated.state))touchSession(tx,turn.sessionId);
    if(value.kind==='state'&&updated.state==='completed'){
      const count=repository.agentMessageCount(turn.sessionId,turn.id,tx);
      if(count){repository.insertReply(tx,turn.sessionId,turn.id,count);replyStream.append(tx,turn.id,{principal:row.principal,activityId:turn.id,sessionId:turn.sessionId,turnId:turn.id,workspaceId:row.session.workspaceId,...(row.session.name!==undefined?{sessionName:row.session.name}:{}),source:'live-completion'});}
    }
    return{principal:row.principal,events:[{type:'sessions.turnChanged',version:1,entityId:turn.id,payload:updated}]};
  }});
  const runEvents={...turnEvents,'sessions.runChanged':{version:1,payload:publicRunSchema}};
  context.durableCommand('sessions.configureRun',{
    version:1,payload:configureRunSchema,result:publicRunSchema,events:runEvents,
    execute(payload,_prepared,tx,request){const run=repository.run(payload.runId,tx);if(!run)throw new AorkError('RUN_UNAVAILABLE','Run is unavailable',404);const session=requireOwnedSession(run.sessionId,request.identity,tx);service.requireOpenSession(session.id,tx);if(repository.turns(tx).some(turn=>turn.runId===run.runId&&activeTurn(turn)))throw new AorkError('RUN_CONFIGURATION_BUSY','Wait for the current Turn before changing configuration',409);const configuration=requireRuntime().acceptConfiguration(tx,context.owner,{...payload,id:randomUUID()});const updated={...run,configuration};repository.updateRun(tx,updated);return{result:publicRun(updated),events:[{type:'sessions.runChanged',version:1,entityId:run.runId,payload:publicRun(updated)}]};},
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
    // What a ready Run negotiated is what its type offers the next new Session before that has a Run to ask: kept per type, the type's latest Run wins.
    if(updated.state==='ready'&&updated.negotiated)context.state.set(agentOptionsKey(row.session.profile.providerId),JSON.stringify(agentOptionRecordSchema.parse({providerId:row.session.profile.providerId,adapterVersion:updated.detectedVersion,negotiated:updated.negotiated})));
    if(['stopped','unknown'].includes(updated.state)&&repository.turns(tx).some(turn=>turn.sessionId===run.sessionId&&(activeTurn(turn)||queuedTurn(turn)))){repository.pause(tx,run.sessionId);context.publishEvents(tx,row.principal,[{type:'sessions.queueChanged',version:1,entityId:run.sessionId,payload:{sessionId:run.sessionId,dispatchPaused:true}}],turnEvents);}
    if(updated.state==='stopped')workspaces.releaseClaim(tx,context.owner,run.runId);
    else if(updated.state==='unknown')workspaces.blockClaim(tx,context.owner,run.runId,updated.reason??'Execution stop is unverified');
    return{principal:row.principal,events:[{type:'sessions.runChanged',version:1,entityId:run.runId,payload:publicRun(updated)}]};
  }});
  context.transactions.run(tx=>{for(const run of repository.runs(tx))if(run.state!=='stopped'&&run.state!=='unknown'&&run.hostEpoch!==context.owner.hostEpoch){const updated={...run,...(run.configuration&&['accepted','dispatching'].includes(run.configuration.state)?{configuration:{...run.configuration,state:run.configuration.state==='accepted'?'failed' as const:'delivery_unknown' as const,reason:'Host restarted before a definitive configuration result; no configuration is automatically resent.'}}:{}),state:'unknown' as const,reason:'Previous Host execution cannot be verified. No operation is automatically resent.'};repository.updateRun(tx,updated);workspaces.blockClaim(tx,context.owner,run.runId,updated.reason);const row=repository.get(run.sessionId,tx);if(row)context.publishEvents(tx,row.principal,[{type:'sessions.runChanged',version:1,entityId:run.runId,payload:publicRun(updated)}],runEvents);}});
  const requireOwnedSession=(id:string,identity:string|undefined,tx?:import('@aork/sdk/server').SyncTransaction)=>{const row=repository.get(id,tx);if(!row||row.principal!==identity)throw new AorkError('SESSION_UNAVAILABLE','Session is unavailable',404);if(row.session.status!=='open')throw new AorkError('SESSION_UNAVAILABLE','Session is archived',409);return row.session;};
  function registerStart(name:string,recover:boolean){context.durableCommand(name,{
    version:1,payload:recoverNativeSchema,result:publicRunSchema,events:runEvents,
    admit(payload,request,commit){const session=requireOwnedSession(payload.sessionId,request.identity);return requireRuntime().withAdmission([],()=>workspaces.withWritePermission(session.workspaceId,()=>commit()),session.profile.providerId);},
    async prepare(payload,request){const session=requireOwnedSession(payload.sessionId,request.identity);const agent=await profiles.prepareLaunch(session.profile);if((await workspaces.inspectDirectory(session.workspaceId)).status!=='available')throw new AorkError('WORKSPACE_DIRECTORY_CHANGED','Registered directory changed during Run preparation',409);const source=repository.runs().filter(run=>run.sessionId===session.id&&(run.nativeBound||run.nativeSessionId)).at(-1);
      if(recover){if(repository.runs().some(run=>run.sessionId===session.id&&run.state!=='stopped'))throw new AorkError('SESSION_RUN_ACTIVE','Old managed writers must be confirmed stopped before native recovery',409);if(!source||!runtime?.recovery)throw new AorkError('NATIVE_RECOVERY_UNAVAILABLE','Native recovery is unavailable; saved history remains readable',409);return{agent,recovery:await runtime.recovery.prepareRecovery(source.runId,request.identity!,agent)};}return{agent};},
    execute(payload,prepared,tx,request){const {agent}=prepared;
      const session=requireOwnedSession(payload.sessionId,request.identity,tx);service.requireOpenSession(session.id,tx);profiles.validateLaunch(agent,tx);
      if(agent.profile.revision!==session.profile.revision)throw new AorkError('PROFILE_REVISION_CHANGED','Saved Session Profile changed; create a new Session explicitly',409);
      const prior=repository.runs(tx).filter(run=>run.sessionId===session.id);if(prior.some(run=>run.state!=='stopped'))throw new AorkError('SESSION_RUN_ACTIVE','End the current Run before starting another',409);
      const workspace=workspaces.requireWorkspace(session.workspaceId,tx);
      const runRef={runId:randomUUID(),generation:prior.length+1,hostEpoch:context.owner.hostEpoch};
      const toolSnapshot=tools.captureRun(tx,{sessionId:session.id,run:runRef});
      const usedPluginIds=[...new Set([context.pluginId,...(context.owner.serviceOwners[EXECUTION_WRITERS]?[context.owner.serviceOwners[EXECUTION_WRITERS]!.pluginId]:[]),context.owner.serviceOwners[TOOLS_SERVICE]!.pluginId,...toolSnapshot.tools.map(tool=>tool.ownerPluginId),...(context.owner.serviceOwners['aork.interactions@1']?[context.owner.serviceOwners['aork.interactions@1']!.pluginId]:[]),...(context.owner.serviceOwners[LAUNCH_OVERRIDES]?[context.owner.serviceOwners[LAUNCH_OVERRIDES]!.pluginId]:[]),agent.providerOwner.pluginId,...['aork.workspace@1','aork.agent.profiles@1','aork.agent.providers@1','aork.runtime.acp@1','aork.runner.local@1'].map(id=>context.owner.serviceOwners[id]!.pluginId)])];
      const run:RuntimeRun=runSchema.parse({...runRef,sessionId:session.id,tools:{grantId:toolSnapshot.grantId,selectionRevision:toolSnapshot.selectionRevision,tools:toolSnapshot.tools.map(({id,definitionVersion})=>({id,definitionVersion}))},state:'starting',directory:workspace.directory,profileRevision:agent.profile.revision,providerDefinitionVersion:agent.providerDefinitionVersion,detectedVersion:agent.detectedVersion,runtime:requireRuntime().versions,environment:{inherited:false,names:requireRuntime().environmentNames},pluginGraphHash:context.owner.pluginGraphHash,usedPluginIds});
      const claim=workspaces.reserveClaim(tx,context.owner,run.runId,workspace.id,usedPluginIds);repository.insertRun(tx,run);requireRuntime().acceptStart(tx,{run,toolSnapshot,claim,principal:request.identity!,owner:context.owner,workspace,agent},prepared.recovery);

      return{result:publicRun(run),events:[{type:'sessions.runChanged',version:1,entityId:run.runId,payload:publicRun(run)}]};

    },
  });}
  registerStart('sessions.startRun',false);registerStart('sessions.recoverNative',true);
  const nativeEvents={'sessions.nativeHistoryChanged':{version:1,payload:nativeHistoryChangedSchema}};
  if(runtime?.recovery)context.consumeFacts(runtime.recovery.historyFacts,{id:'nativeHistoryProjection',events:nativeEvents,apply(fact,tx){const value=fact.payload;const run=repository.run(value.generation,tx);const row=run&&repository.get(value.sessionId,tx);if(!run||!row||run.sessionId!==value.sessionId)return{principal:row?.principal??'',events:[]};if(value.kind==='entry'){repository.insertNative(tx,value.generation,value.sequence,value.entry);return{principal:row.principal,events:[]};}const active=repository.nativeActive(value.sessionId,tx);const prior=active&&repository.run(active.generation,tx);if(prior&&prior.generation>run.generation)return{principal:row.principal,events:[]};repository.activateNative(tx,value.sessionId,value.generation,value.sourceRunId);const {kind:_kind,count:_count,...changed}=value;return{principal:row.principal,events:[{type:'sessions.nativeHistoryChanged',version:1,entityId:value.sessionId,payload:changed}]};}});
  function readNativeHistory(parameters:Readonly<Record<string,string>>,request:RequestContext,tx?:ReadSnapshot|SyncTransaction){
    const parsed=nativeHistoryQuerySchema.safeParse(parameters);if(!parsed.success)throw new AorkError('NATIVE_HISTORY_QUERY_INVALID','Choose a valid Session and history page',400);const {sessionId,after,generation}=parsed.data;const row=repository.get(sessionId,tx);if(!row||row.principal!==request.identity)throw new AorkError('SESSION_UNAVAILABLE','Session is unavailable',404);
    const active=repository.nativeActive(sessionId,tx);if(generation&&generation!==active?.generation)throw new AorkError('NATIVE_HISTORY_CHANGED','History changed; reload its first page',409);const entries=[];let bytes=512;if(active)for(const entry of repository.nativeEntries(active.generation,after,tx)){const size=Buffer.byteLength(JSON.stringify(entry));if(bytes+size>50*1024)break;entries.push(entry);bytes+=size;}return nativeHistoryPageSchema.parse({sessionId,generation:active?.generation??null,sourceRunId:active?.sourceRunId??null,entries,next:active&&entries.length&&repository.nativeEntries(active.generation,after+entries.length,tx).length?after+entries.length:null});
  }
  context.snapshot('sessions.nativeHistory',{maxBytes:64*1024,read:readNativeHistory});
  context.resource('sessions.nativeHistory',{maxBytes:64*1024,read(parameters,request){return{bytes:Buffer.from(JSON.stringify(readNativeHistory(parameters,request))),mediaType:'application/json'};}});
  context.durableCommand('sessions.endRun',{
    version:1,payload:z.object({runId:z.uuid()}).strict(),result:publicRunSchema,events:{...runEvents,...turnEvents},
    execute(payload,_prepared,tx,request){const run=repository.run(payload.runId,tx);if(!run)throw new AorkError('RUN_UNAVAILABLE','Run is unavailable',404);requireOwnedSession(run.sessionId,request.identity,tx);
      if(run.state==='stopped')return{result:publicRun(run),events:[]};if(run.state==='unknown')throw new AorkError('RUN_OWNERSHIP_UNKNOWN','This Run has no live owned process handle; Workspace remains blocked. Use local maintenance.',409);
      requireRuntime().acceptStop(tx,context.owner,run.runId,run.generation);repository.pause(tx,run.sessionId);const updated={...run,state:'stopping' as const};repository.updateRun(tx,updated);return{result:publicRun(updated),events:[{type:'sessions.queueChanged',version:1,entityId:run.sessionId,payload:{sessionId:run.sessionId,dispatchPaused:true}},{type:'sessions.runChanged',version:1,entityId:run.runId,payload:publicRun(updated)}]};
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
  context.durableCommand('sessions.sendText',{
    version:1,payload:sendTextSchema,result:turnSchema,events:turnEvents,
    async prepare(payload,request){const session=requireOwnedSession(payload.sessionId,request.identity);const run=repository.runs().filter(run=>run.sessionId===session.id).at(-1);if(!run||run.state!=='ready')throw new AorkError('RUN_NOT_READY','Prepare a ready Run before sending input',409);const captured=await captureInput(workspaces,artifactVersions,request.identity!,session.workspaceId,payload.text,payload.attachments??[],run.negotiated);return{...captured,runId:run.runId,generation:run.generation,revision:run.negotiated?.revision};},
    execute(payload,prepared,tx,request){
      const session=requireOwnedSession(payload.sessionId,request.identity,tx);service.requireOpenSession(session.id,tx);
      const turns=repository.turns(tx);if(turns.filter(turn=>turn.sessionId===session.id&&queuedTurn(turn)).length>=100)throw new AorkError('SESSION_QUEUE_FULL','Remove queued inputs or wait before adding more',409);
      const run=repository.runs(tx).filter(run=>run.sessionId===session.id).at(-1);if(!run||run.state!=='ready')throw new AorkError('RUN_NOT_READY','Prepare a ready Run before sending text',409);
      if(run.runId!==prepared.runId||run.generation!==prepared.generation||run.negotiated?.revision!==prepared.revision)throw new AorkError('RUN_CONFIGURATION_CHANGED','Run configuration changed while preparing input; retry with current options',409);
      if(run.configuration&&['accepted','dispatching','delivery_unknown'].includes(run.configuration.state))throw new AorkError('RUN_CONFIGURATION_BUSY','Wait for a confirmed Run configuration',409);
      const turn=turnSchema.parse({id:randomUUID(),sessionId:session.id,runId:run.runId,generation:run.generation,configuration:run.negotiated,configurationRun:{runId:run.runId,generation:run.generation},...(prepared.attachments.length?{attachments:prepared.attachments}:{}),state:'queued',acceptanceOrder:(turns.at(-1)?.acceptanceOrder??0)+1,createdAt:new Date().toISOString()});
      repository.insertTurn(tx,turn);repository.insertInput(tx,turn.id,prepared.content);touchSession(tx,session.id);const message={id:`${turn.id}:user`,turnId:turn.id,role:'user' as const,sequence:0,text:payload.text,order:repository.nextOrder(session.id,tx)};repository.insertMessage(tx,session.id,message);
      const events:import('@aork/sdk/server').BrowserEventDraft[]=[{type:'sessions.turnChanged',version:1,entityId:turn.id,payload:turn},{type:'sessions.messageAdded',version:1,entityId:turn.id,payload:message}];
      // An untitled Session takes its name from the next accepted input that yields one.
      const title=session.autoTitle&&session.name===undefined?titleOf(payload.text):undefined;
      // The title replaces the provisional one: the flag leaves the record entirely rather than
      // being set to undefined, which the durable serializer does not accept.
      if(title){const {autoTitle:_provisional,...untitled}=rowOf(tx,session.id);const titled=sessionSchema.parse({...untitled,name:title,updatedAt:new Date().toISOString()});repository.update(tx,titled);events.push({type:'sessions.sessionChanged',version:1,entityId:titled.id,payload:titled});}
      return{result:turn,events};
    },
  });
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
        const turns=repository.turns(tx).filter(turn=>turn.sessionId===sessionId);
        if(turns.some(activeTurn)||repository.paused(sessionId,tx))return;
        const turn=turns.find(queuedTurn);if(!turn)return;
        const row=repository.get(sessionId,tx);if(!row||row.session.status!=='open')return;
        service.requireOpenSession(sessionId,tx);
        const run=repository.runs(tx).filter(run=>run.sessionId===sessionId).at(-1);
        if(!run||run.runId!==turn.runId||run.generation!==turn.generation||run.hostEpoch!==context.owner.hostEpoch||run.state!=='ready')return;
        const text=repository.message(`${turn.id}:user`,tx)?.text;if(text===undefined)throw new AorkError('TURN_INPUT_MISSING','Accepted input is unavailable',500);
        const updated={...turn,state:'dispatching' as const};if(!repository.dispatchTurn(tx,updated))return;
        requireRuntime().acceptPrompt(tx,context.owner,{turnId:turn.id,runId:run.runId,generation:run.generation,text,content:repository.input(turn.id,tx)??[{type:'text',text}],configurationRevision:turn.configuration?.revision,configuration:turn.configuration});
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
  context.durableCommand('sessions.removeQueuedTurn',{
    version:1,payload:removeQueuedTurnSchema,result:turnSchema,events:turnEvents,
    execute(payload,_prepared,tx,request){const turn=repository.turn(payload.turnId,tx);if(!turn)throw new AorkError('TURN_UNAVAILABLE','Turn is unavailable',404);requireOwnedSession(turn.sessionId,request.identity,tx);if(!queuedTurn(turn))throw new AorkError('TURN_ALREADY_DISPATCHED','Only queued input can be removed; it may already have been dispatched',409);const updated={...turn,state:'removed' as const,reason:'User removed input before dispatch. Original input is retained in history.'};repository.updateTurn(tx,updated);return{result:updated,events:[{type:'sessions.turnChanged',version:1,entityId:turn.id,payload:updated}]};},
  });
  context.durableCommand('sessions.continueQueue',{
    version:1,payload:continueQueueSchema,result:queueStateSchema,events:turnEvents,
    execute(payload,_prepared,tx,request){const session=requireOwnedSession(payload.sessionId,request.identity,tx);service.requireOpenSession(session.id,tx);requireRuntime();const run=repository.runs(tx).filter(run=>run.sessionId===session.id).at(-1);if(!run||run.runId!==payload.runId||run.state!=='ready'||run.hostEpoch!==context.owner.hostEpoch)throw new AorkError('RUN_NOT_READY','Continue requires the current ready Run',409);
      const turns=repository.turns(tx).filter(turn=>turn.sessionId===session.id);if(turns.some(activeTurn))throw new AorkError('SESSION_TURN_ACTIVE','Wait for the current prompt to finish before continuing the queue',409);
      const queued=turns.filter(queuedTurn);if(queued.some(turn=>turn.runId!==run.runId||turn.generation!==run.generation)&&!payload.allowNewContext)throw new AorkError('QUEUE_NEW_CONTEXT_CONFIRMATION_REQUIRED','Queued inputs belong to a previous Run. Explicitly choose the new native context before continuing.',409);
      const events:import('@aork/sdk/server').BrowserEventDraft[]=[];for(const turn of queued)if(turn.runId!==run.runId||turn.generation!==run.generation){const updated={...turn,runId:run.runId,generation:run.generation};repository.updateTurn(tx,updated);events.push({type:'sessions.turnChanged',version:1,entityId:turn.id,payload:updated});}
      repository.resume(tx,session.id);const result={sessionId:session.id,dispatchPaused:false,runId:run.runId};return{result,events:[...events,{type:'sessions.queueChanged',version:1,entityId:session.id,payload:result}]};},
  });
  context.durableCommand('sessions.cancelTurn',{
    version:1,payload:cancelTurnSchema,result:turnSchema,events:turnEvents,
    execute(payload,_prepared,tx,request){const turn=repository.turn(payload.turnId,tx);if(!turn)throw new AorkError('TURN_UNAVAILABLE','Turn is unavailable',404);requireOwnedSession(turn.sessionId,request.identity,tx);if(!activeTurn(turn)&&!queuedTurn(turn))return{result:turn,events:[]};repository.pause(tx,turn.sessionId);if(activeTurn(turn))requireRuntime().acceptCancel(tx,context.owner,turn.id);const updated={...turn,state:queuedTurn(turn)?'cancelled' as const:'cancelling' as const};repository.updateTurn(tx,updated);return{result:updated,events:[{type:'sessions.turnChanged',version:1,entityId:turn.id,payload:updated},{type:'sessions.queueChanged',version:1,entityId:turn.sessionId,payload:{sessionId:turn.sessionId,dispatchPaused:true}}]};},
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
    const turns=repository.turns(tx).filter(turn=>turn.sessionId===id.data);const recent=repository.messages(id.data,tx);const tools=repository.tools(id.data,tx);const loaded=new Set(recent.map(message=>message.id));
    // A long active stream can push accepted user messages outside the recent
    // chunk window. Keep a preview of every actionable input discoverable.
    const retained=turns.filter(turn=>activeTurn(turn)||queuedTurn(turn)).flatMap(turn=>{const key=`${turn.id}:user`;if(loaded.has(key))return[];const message=repository.message(key,tx);return message?[message]:[];});
    const replies=repository.replies(id.data,tx);
    // At most150 final Turn IDs; reserve their fixed UUID-summary charge while
    // preserving the accepted900k bound for the entire composed public DTO.
    const plan=repository.plan(id.data,tx);
    const value=boundedTimeline({sessionId:id.data,completedReplies:[],dispatchPaused:repository.paused(id.data,tx),turns,messages:[...retained,...recent],tools,...(plan?{plan}:{}),truncated:recent.length===1000||tools.length===200},Math.min(150,replies.length)*110);
    // Read IDs describe only the final display result, after all accepted input
    // summaries, protected previews and Agent-chunk byte compaction have run.
    const included=new Set(value.turns.map(turn=>turn.id));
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
  context.resource('sessions.timeline',{maxBytes:1024*1024,read(parameters,request){return{bytes:Buffer.from(JSON.stringify(readTimeline(parameters,request))),mediaType:'application/json'};}});
  context.snapshot('sessions.timeline',{maxBytes:1024*1024,read:readTimeline});
  function projection(session:Session,tx?:ReadSnapshot|SyncTransaction){const turns=repository.turns(tx).filter(turn=>turn.sessionId===session.id);const runs=repository.runs(tx).filter(run=>run.sessionId===session.id);return {session,dispatchPaused:repository.paused(session.id,tx),linkedTo:repository.handoffsBySource(session.id,tx).map(value=>({sessionId:value.sessionId})),currentTurn:turns.filter(activeTurn).at(-1)??turns.filter(turn=>!queuedTurn(turn)).at(-1),execution:runs.length?publicRun(runs.at(-1)!):{state:'not-started' as const},nativeHistory:{restorable:false as const,reason:!runs.length?'never-started' as const:!runtime?.recovery?'runtime-unavailable' as const:runs.some(run=>run.state!=='stopped')?'execution-active' as const:runs.some(run=>(run.nativeBound||run.nativeSessionId)&&run.loadSession)?'check-required' as const:'load-unsupported' as const}};}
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
  context.query('sessions.agentOptions', { access: 'authenticated', execute() {
    return agentOptionsSchema.parse({ options: providers.list().flatMap(provider => { const record = keptAgentOptions(context.state, provider.id); return record ? [record] : []; }) });
  } });
  context.resource('sessions.detail', { maxBytes: 1024 * 1024, async read(parameters, request) {
    const input = archiveSessionSchema.safeParse(parameters); if (!input.success) throw new AorkError('SESSION_QUERY_INVALID', 'Choose a valid Session ID');
    const row = repository.get(input.data.id); if (!row || row.principal !== request.identity) throw new AorkError('SESSION_UNAVAILABLE', 'Session is unavailable', 404);
    return { bytes: Buffer.from(JSON.stringify(await entry(row.session))), mediaType: 'application/json' };
  } });
  context.durableCommand('sessions.create', {
    version: 1, payload: createSessionSchema, result: sessionSchema,
    events: { 'sessions.created': { version: 1, payload: sessionSchema } },
    // An Agent type chosen alone names no Profile: the type's default one is used, and created now if missing.
    async prepare(payload, request) { return { profileId: payload.providerId === undefined ? payload.profileId! : (await profiles.ensureDefault(payload.providerId, request.identity!)).id }; },
    execute(payload, prepared, transaction, request) {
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
  });
  context.durableCommand('sessions.archive', {
    version: 1, payload: archiveSessionSchema, result: sessionSchema,
    events: { 'sessions.archived': { version: 1, payload: sessionSchema } },
    execute(payload, _prepared, transaction, request) {
      const row = repository.get(payload.id, transaction);
      if (!row || row.principal !== request.identity) throw new AorkError('SESSION_UNAVAILABLE', 'Session is unavailable', 404);
      if(repository.runs(transaction).some(run=>run.sessionId===row.session.id&&run.state!=='stopped'))throw new AorkError('SESSION_RUN_ACTIVE','Active or unknown Runs must be resolved before archival',409);
      for (const participant of participants.values()) {
        if (!participant) throw new AorkError('SESSION_ARCHIVE_POLICY_UNAVAILABLE', 'Execution ownership must be verified before archiving', 409);
        const outcome: unknown = participant.assertCanArchive(structuredClone(row.session), transaction);
        if (outcome && typeof outcome === 'object' && 'then' in outcome) {
          void Promise.resolve(outcome).catch(() => {});
          throw new AorkError('SESSION_ARCHIVE_POLICY_INVALID', 'Archive policy must complete synchronously', 409);
        }
      }
      tools.archiveSelection(transaction,row.session.id);
      const session = { ...row.session, status: 'archived' as const }; repository.update(transaction, session);
      return { result: session, events: [{ type: 'sessions.archived', version: 1, entityId: session.id, payload: session }] };
    },
  });
  // Session browser presentation commands. They never change execution state and
  // publish the same sessionChanged event the browser snapshot resyncs on.
  const requireOwnedRow=(id:string,identity:string|undefined,tx?:SyncTransaction)=>{const row=repository.get(id,tx);if(!row||row.principal!==identity)throw new AorkError('SESSION_UNAVAILABLE','Session is unavailable',404);return row;};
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
      const turns=repository.turns(transaction);if(turns.filter(turn=>turn.sessionId===session.id&&queuedTurn(turn)).length>=100)throw new AorkError('SESSION_QUEUE_FULL','Remove queued inputs or wait before adding more',409);
      const run=repository.runs(transaction).filter(run=>run.sessionId===session.id).at(-1);if(!run||run.state!=='ready')throw new AorkError('RUN_NOT_READY','Prepare a ready Run before sending handoff context',409);
      if(run.runId!==prepared.runId||run.generation!==prepared.generation||run.negotiated?.revision!==prepared.revision)throw new AorkError('RUN_CONFIGURATION_CHANGED','Run configuration changed while preparing handoff context; retry with current options',409);
      if(run.configuration&&['accepted','dispatching','delivery_unknown'].includes(run.configuration.state))throw new AorkError('RUN_CONFIGURATION_BUSY','Wait for a confirmed Run configuration',409);
      const turn=turnSchema.parse({id:randomUUID(),sessionId:session.id,runId:run.runId,generation:run.generation,configuration:run.negotiated,configurationRun:{runId:run.runId,generation:run.generation},...(prepared.attachments.length?{attachments:prepared.attachments}:{}),state:'queued',acceptanceOrder:(turns.at(-1)?.acceptanceOrder??0)+1,createdAt:new Date().toISOString()});
      repository.insertTurn(transaction,turn);repository.insertInput(transaction,turn.id,prepared.content);
      const message={id:`${turn.id}:user`,turnId:turn.id,role:'user' as const,sequence:0,text:prepared.text,order:repository.nextOrder(session.id,transaction)};
      repository.insertMessage(transaction,session.id,message);
      const sent=handoffRecordSchema.parse({...handoff,state:'sent',turnId:turn.id});
      repository.updateHandoff(transaction,sent);
      return {result:turn,events:[{type:'sessions.handoffChanged',version:1,entityId:session.id,payload:sent},{type:'sessions.turnChanged',version:1,entityId:turn.id,payload:turn},{type:'sessions.messageAdded',version:1,entityId:turn.id,payload:message}]};
    },
  });
  function readHandoff(parameters:Readonly<Record<string,string>>,request:RequestContext,tx?:ReadSnapshot|SyncTransaction){
    const parsed=sendHandoffSchema.safeParse(parameters);if(!parsed.success)throw new AorkError('SESSION_QUERY_INVALID','Choose a valid Session',400);
    const row=repository.get(parsed.data.sessionId,tx);if(!row||row.principal!==request.identity)throw new AorkError('SESSION_UNAVAILABLE','Session is unavailable',404);
    return handoffPageSchema.parse({handoff:repository.handoff(parsed.data.sessionId,tx)??null});
  }
  context.snapshot('sessions.handoff',{maxBytes:32*1024,read:readHandoff});
  context.resource('sessions.handoff',{maxBytes:32*1024,read(parameters,request){return{bytes:Buffer.from(JSON.stringify(readHandoff(parameters,request))),mediaType:'application/json'};}});
}
