import { TOOLS_SERVICE } from '@aork/contracts/tools';
import type {ToolsService,RunToolHandle} from '@aork/contracts/tools';
import {WORKSPACE_RUN_FILES} from '@aork/contracts/workspace';
import type {WorkspaceRunFiles,WorkspaceRunAuthority} from '@aork/contracts/workspace';
import type {OwnerDescriptor} from '@aork/sdk/server';

import { AsyncLocalStorage } from 'node:async_hooks';
import { release } from 'node:os';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import * as acpUnstable from '@agentclientprotocol/sdk/unstable';
import { AorkError, isAorkError } from '@aork/sdk';
import { pickEnvironment, resolveLoginShellEnvironment } from '@aork/sdk/server';
import type { ServerPluginContext,SyncTransaction } from '@aork/sdk/server';
import { RUNNER_SERVICE, RUNNER_INSPECTION } from '@aork/contracts/runner';
import type { LocalRunner, ManagedProcess, RecordedProcessInspection } from '@aork/contracts/runner';
import { WORKSPACE_SERVICE } from '@aork/contracts/workspace';
import type { WorkspaceService } from '@aork/contracts/workspace';
import { AGENT_PROFILES_SERVICE, AGENT_PROVIDER_REGISTRY, CC_SWITCH_TOOL_IDS, HOST_LAUNCH_ENVIRONMENT_NAMES, LAUNCH_ENVIRONMENT, LAUNCH_OVERRIDES, ccSwitchProviderId, mergeLaunchOverrides } from '@aork/contracts/agent';
import type { AgentLaunchDescription, AgentProfilesService, AgentProviderRegistry, LaunchEnvironmentGrant, LaunchEnvironmentOverrides, LaunchEnvironmentService } from '@aork/contracts/agent';
import { ACP_RUNTIME, runtimeFactSchema, runSchema } from '@aork/contracts/runtime';
import type { AcpRuntime, BotMcpSource, RuntimeAgentTranscriptRequest, RuntimeRun } from '@aork/contracts/runtime';
import { boundedIngress } from './ingress.js';
import { analyzeBotData } from './restricted-agent.js';
import { turnEngine, usesClaudeAir } from './turns.js';
import { claudeWorkflowConfigDirectory, createClaudeWorkflowReader, readClaudeSubagentDetail, readClaudeWorkflowAgentDetail } from './claude-workflow-journal.js';
import { operationRepository } from './persistence/repository.js';
import type { Operation } from './persistence/repository.js';
import { negotiatedInput } from './negotiated.js';
import { steeringProtocol } from './steering.js';
import { configurationEngine } from './configuration.js';
import { applyInitialConfiguration, applyRequiredOptions } from './initial-configuration.js';
import { EXECUTION_WRITERS, executionWriterSnapshotSchema, type ExecutionWriters } from '@aork/contracts/reconciliation';
import { provideReconciliation } from './reconciliation.js';
export { persistence } from './persistence/repository.js';

function usesProgram(launch: AgentLaunchDescription, path: string): boolean {
  return launch.executable === path || launch.nativeExecutable?.path === path || (launch.executable === process.execPath && launch.arguments.includes(path));
}

type AcpWireMessage = acp.Stream['readable'] extends ReadableStream<infer T> ? T : never;
const AIR_SESSION_UPDATE = '_aork/airSessionUpdate';
const AIR_SESSION_UPDATES = new Set([
  'async_task_spawned', 'async_task_progress', 'async_task_state_update',
  'subagent_spawned', 'subagent_state_update',
]);

function rawSessionUpdate(params: unknown): { sessionId: string; update: Record<string, unknown> } | undefined {
  if (!params || typeof params !== 'object' || !('sessionId' in params) || typeof params.sessionId !== 'string' ||
    !('update' in params) || !params.update || typeof params.update !== 'object' || Array.isArray(params.update)) return;
  return { sessionId: params.sessionId, update: params.update as Record<string, unknown> };
}

/** Route supported AIR discriminators to a custom SDK handler so the SDK's standard
 * session-update validation leaves them untouched and dispatch order stays consistent. */
function airNotifications(stream: acp.Stream, observe: (sessionId: string, update: Record<string, unknown>) => void): acp.Stream {
  return {
    writable: stream.writable,
    readable: stream.readable.pipeThrough(new TransformStream<AcpWireMessage, AcpWireMessage>({
      transform(message, controller) {
        if ('method' in message && message.method === acp.methods.client.session.update && !('id' in message)) {
          const params = rawSessionUpdate(message.params);
          if (params) {
            const type = params.update.sessionUpdate;
            if (typeof type === 'string' && AIR_SESSION_UPDATES.has(type)) {
              controller.enqueue({ ...message, method: AIR_SESSION_UPDATE });
              return;
            }
            if (type === 'session_info_update') observe(params.sessionId, params.update);
          }
        }
        controller.enqueue(message);
      },
    })),
  };
}

function airSubagentState(state: unknown): acpUnstable.StateUpdate | undefined {
  switch (state) {
    case 'completed': return { state: 'idle', stopReason: 'end_turn' };
    case 'failed': return { state: 'idle', stopReason: 'error' };
    case 'cancelled': return { state: 'idle', stopReason: 'cancelled' };
    case 'disconnected': return { state: 'unknown' };
    default: return undefined;
  }
}

/** The sign-in a terminal method names, as the Agent advertised it. Only what the Agent itself
 * published is shown: its own command hint, or the arguments it asks to be appended. The adapter's
 * invocation stays server-side, so the reader is never told how the Agent is launched, and the
 * method's environment (which may hold secrets) is never read. */
function signInCommand(method:{id:string;name:string;description?:string|null;args?:readonly string[]|null;_meta?:Record<string,unknown>|null}|undefined):string{
  const meta=method?._meta?.['terminal-auth'];const named=meta&&typeof meta==='object'?meta as Record<string,unknown>:undefined;
  const command=named&&typeof named.command==='string'?[named.command,...(Array.isArray(named.args)?named.args.filter((value):value is string=>typeof value==='string'):[])].join(' '):undefined;
  if(command)return `请在服务器上运行：${command.slice(0,300)}`;
  const args=Array.isArray(method?.args)?method.args.filter((value):value is string=>typeof value==='string'):[];
  if(args.length)return `请在服务器上完成该 Agent 的登录（它请求的附加参数：${args.join(' ').slice(0,200)}）`;
  return method?.description?`请在服务器上完成：${method.description.slice(0,200)}`:'请在服务器上完成该 Agent 的登录';
}
/** Runtime alone owns ACP. */
export function activate(context:ServerPluginContext){
  const repository=operationRepository(context.repository);
  const tools=context.service<ToolsService>(TOOLS_SERVICE);
  const runFiles=context.service<WorkspaceRunFiles>(WORKSPACE_RUN_FILES);
  // One launch-environment facade per graph generation: its grants live per binding,
  // so a graph change rebinds to the current owner and old one-use grants fail closed.
  let launchEnvironment:LaunchEnvironmentService=context.service<LaunchEnvironmentService>(LAUNCH_ENVIRONMENT);
  let launchEnvironmentGraph=context.owner.pluginGraphHash;
  const currentLaunchEnvironment=()=>{const graph=context.owner.pluginGraphHash;if(graph!==launchEnvironmentGraph){launchEnvironment=context.service<LaunchEnvironmentService>(LAUNCH_ENVIRONMENT);launchEnvironmentGraph=graph;}return launchEnvironment;};
  // Workspace-scoped provider bindings (agent-proxy), rebound per graph generation like the
  // launch-environment facade. Absent entirely while the overrides owner is disabled; the
  // manifest declares the optional dependency, so service() never hits SERVICE_UNDECLARED.
  let launchOverrides:LaunchEnvironmentOverrides|undefined;let launchOverridesGraph=context.owner.pluginGraphHash;
  const currentLaunchOverrides=()=>{const owner=context.owner.serviceOwners[LAUNCH_OVERRIDES];if(!owner)return undefined;if(!launchOverrides||launchOverridesGraph!==context.owner.pluginGraphHash){launchOverrides=context.service<LaunchEnvironmentOverrides>(LAUNCH_OVERRIDES);launchOverridesGraph=context.owner.pluginGraphHash;}return launchOverrides;};
  let botMcpSource: BotMcpSource | undefined;
  const authorities=new Map<string,WorkspaceRunAuthority>();
  const selectedSessions=(consumer:OwnerDescriptor,owner:OwnerDescriptor)=>{context.verifyOwner(consumer);context.verifyOwner(owner);const selected=context.owner.serviceOwners['aork.sessions@1'];if(consumer.pluginId!==owner.pluginId||consumer.version!==owner.version||consumer.hostEpoch!==owner.hostEpoch||consumer.pluginId!==selected?.pluginId||consumer.version!==selected.version)throw new AorkError('RUN_OWNER_INVALID','Only the actual selected Session lifecycle consumer may mutate a Run',403);};
  const selectedInteractions=(consumer:OwnerDescriptor,owner:OwnerDescriptor)=>{context.verifyOwner(consumer);context.verifyOwner(owner);const selected=context.owner.serviceOwners['aork.interactions@1'];if(consumer.pluginId!==owner.pluginId||consumer.version!==owner.version||consumer.hostEpoch!==owner.hostEpoch||consumer.pluginId!==selected?.pluginId||consumer.version!==selected.version)throw new AorkError('RUN_OWNER_INVALID','Only the actual selected Interactions consumer may respond',403);};

  const workspaces=context.service<WorkspaceService>(WORKSPACE_SERVICE);
  const profiles=context.service<AgentProfilesService>(AGENT_PROFILES_SERVICE);
  const providers=context.service<AgentProviderRegistry>(AGENT_PROVIDER_REGISTRY);
  const runner=context.service<LocalRunner>(RUNNER_SERVICE);
  const facts=context.factStream('runs',runtimeFactSchema);
  let closing=false; let admissionClosed=0;
  interface ProgramAdmission { providerId: string | undefined; invalidatedPaths: Set<string> }
  const admissionScope = new AsyncLocalStorage<ProgramAdmission>();
  const admissions = new Set<ProgramAdmission>();
  const programMaintenance = new Map<string, readonly string[]>();
  const live=new Map<string,{process?:ManagedProcess;tools?:RunToolHandle;close?:()=>void;task:Promise<void>;stopping:boolean;stopTask?:Promise<void>;outcome?:{confirmed:boolean;reason?:string}}>();
  // One-use in-memory launch environment grants from the Profiles owner. Never
  // persisted, replayed after restart, or exposed in facts, receipts or errors.
  const grants=new Map<string,{grant:LaunchEnvironmentGrant;generation:number;hostEpoch:string}>();
  const turns=turnEngine(context,repository,()=>!closing&&!admissionClosed);
  const terminal=(operation:Operation)=>operation.state==='stopped'||operation.state==='unknown';
  function reconcileToolGrant(tx:import('@aork/sdk/server').SyncTransaction,operation:Operation){
    try{tools.revokeInTransaction(tx,operation.launch.run,'run-terminal');}
    catch(error){
      // Global shutdown revokes descriptors and closes ordinary cross-owner writes.
      // The selected-caller gate stays intact; Tools reconciles in its own cleanup scope.
      if(closing&&isAorkError(error)&&(error.code==='OWNER_INVALID'||error.code==='PLUGIN_STOPPED'))return;
      throw error;
    }
  }
  const publish=(operation:Operation,state:RuntimeRun['state'],details:Partial<RuntimeRun>|((current:Operation)=>Partial<RuntimeRun>)={},complete?: (tx:SyncTransaction)=>void)=>context.transactions.run(tx=>{
    const current=repository.get(operation.launch.run.runId,tx);if(!current||current.launch.run.generation!==operation.launch.run.generation||current.launch.run.hostEpoch!==operation.launch.run.hostEpoch)return;
    if(current.state==='stopped'||current.state==='unknown')return;
    if(state==='ready'&&(current.stopRequested||current.state==='stopping'||closing))return;
    if(state==='stopped'||state==='unknown')reconcileToolGrant(tx,current);
    const applied=typeof details==='function'?details(current):details;const updated={...current.launch.run,...applied,state,...(applied.nativeSessionId?{nativeBound:true}:{})};
    const{nativeSessionId:_privateNative,stateReference:_privateState,...display}=applied;
    complete?.(tx);
    repository.update(tx,{...current,...(state==='unknown'&&!current.interruption?{interruption:{state:current.state,...(current.attempt?{attempt:current.attempt}:{})}}:{}),state:state==='starting'?'attempting':state,launch:{...current.launch,run:updated}});
    facts.append(tx,current.launch.run.runId,{runId:current.launch.run.runId,generation:current.launch.run.generation,hostEpoch:current.launch.run.hostEpoch,state,details:{...display,...(applied.nativeSessionId?{nativeBound:true}:{})}});return updated;

  });
  const configurations=configurationEngine(context,repository,publish);
  // Before any listener/admission: fence attempts from an earlier Host. Never replay or signal stored PIDs.
  context.transactions.run(tx=>{for(const op of repository.list(tx))if(!terminal(op)&&op.launch.run.hostEpoch!==context.owner.hostEpoch){const intent=op.launch.run.configuration;const configuration=intent&&['accepted','dispatching'].includes(intent.state)?{...intent,state:intent.state==='accepted'?'failed' as const:'delivery_unknown' as const,reason:'Host restarted before a definitive configuration result; no configuration is automatically resent.'}:intent;repository.update(tx,{...op,interruption:op.interruption??{state:op.state,...(op.attempt?{attempt:op.attempt}:{})},state:'unknown',launch:{...op.launch,run:{...op.launch.run,...(configuration?{configuration}:{})}}});facts.append(tx,op.launch.run.runId,{runId:op.launch.run.runId,generation:op.launch.run.generation,hostEpoch:op.launch.run.hostEpoch,state:'unknown',details:{...(configuration?{configuration}:{}),reason:'Previous Host execution is uncertain; dispatch is paused and the Workspace remains blocked.'}});}});
  function attempting(op:Operation,attempt:Operation['attempt']){
    return context.transactions.run(tx=>{const current=repository.get(op.launch.run.runId,tx);if(!current||terminal(current)||current.stopRequested||closing)throw new AorkError('RUN_STOPPING','Run is stopping',409);repository.update(tx,{...current,state:'attempting',...(attempt?{attempt}:{})});});
  }
  async function participantStopped(runId:string):Promise<boolean>{
    const op=repository.get(runId);if(!op)return false;
    if(op.writers?.participantRequired===false)return true;
    const captured=op.writers?.participant;const selected=context.owner.serviceOwners[EXECUTION_WRITERS];
    if(!captured||!selected||captured.owner.pluginId!==selected.pluginId||captured.owner.version!==selected.version)return false;
    // Resolve the facade per call: a graph change rebinds it to the current owner,
    // and an owned cleanup may still resolve its declared services for terminal proof.
    const writers=context.service<ExecutionWriters>(EXECUTION_WRITERS);
    const record=JSON.stringify(op);const graph=context.owner.pluginGraphHash;
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      const prepared=await Promise.race([writers.prepare(op.launch.run,captured),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new AorkError('RUN_WRITERS_UNAVAILABLE','Managed writer observation did not finish',409)),2000);})]);
      return context.transactions.run(tx=>{const current=repository.get(runId,tx);if(!current||JSON.stringify(current)!==record||context.owner.pluginGraphHash!==graph)return false;const outcome=writers.apply(tx,prepared);return outcome==='stopped'&&captured.coverage==='complete';});
    }catch{return false;}finally{if(timer)clearTimeout(timer);}
  }
  function stop(op:Operation,owned:NonNullable<ReturnType<typeof live.get>>,reason?:string){
    if(owned.stopTask)return owned.stopTask;owned.stopping=true;grants.delete(op.launch.run.runId);
    try{context.transactions.run(tx=>{const current=repository.get(op.launch.run.runId,tx);if(current&&!terminal(current))repository.update(tx,{...current,state:'stopping',attempt:'stop'});});}catch{/* A storage failure still requires stopping the live owned group; it never authorizes Claim release. */}
    const stopReason=reason??'Run ended; managed execution was stopped.';owned.tools?.revoke();const authority=authorities.get(op.launch.run.runId);if(authority){runFiles.close(authority);authorities.delete(op.launch.run.runId);}try{context.transactions.run(tx=>tools.revokeInTransaction(tx,op.launch.run,'run-ended'));}catch{}try{configurations.revoke(op.launch.run.runId);}catch{/* Physical cleanup still proceeds after configuration persistence failure. */}turns.revoke(op.launch.run.runId,stopReason);owned.close?.();

    owned.stopTask=(async()=>{
    let confirmed=false;try{confirmed=owned.process?(await owned.process.stop()).confirmed:!owned.tools;}catch{}
    // A bounded process stop can return unknown while a real Host writer is still pending.
    // Never await that drain without a bound here or publish stopped from abort alone.
    if(confirmed){try{await owned.tools?.drain();const authority=authorities.get(op.launch.run.runId);if(authority){runFiles.close(authority);authorities.delete(op.launch.run.runId);}}catch{confirmed=false;}}
    // A stop chain that began live can outlive its scope into disposal, where its
    // ordinary repository reads are fenced. Defer writer coverage to the joined owned
    // teardown instead of rejecting: it re-derives the participant check in its cleanup scope.
    if(confirmed){try{confirmed=await participantStopped(op.launch.run.runId);}catch(error){if(!isAorkError(error)||error.code!=='PLUGIN_STOPPED')throw error;confirmed=false;}}

    await turns.stopped(op.launch.run.runId,confirmed,stopReason);
    owned.outcome={confirmed,...(reason?{reason}:{})};
    try{publish(op,confirmed?'stopped':'unknown',confirmed?(reason?{reason}:{}):{reason:'Managed process group or registered work could not be confirmed stopped; Workspace remains blocked.'});if(confirmed)live.delete(op.launch.run.runId);}catch{/* Revoked ordinary callbacks cannot write. The joined owned teardown retries this outcome in its cleanup scope. */}
    })();return owned.stopTask;
  }
  async function start(op:Operation,owned:NonNullable<ReturnType<typeof live.get>>){
    let phase='process launch';
    // `settingUp` spans everything before readiness. Only a Run that is resuming a native session
    // treats what arrives in that window as history being loaded: it is not live Turn output, and
    // its requests create no work to answer for. Any other start answers for its Run as before.
    let settingUp=true;
    // Set only when this Run was asked to continue an earlier Run's native session (Operation.resume).
    let nativeResume:NonNullable<RuntimeRun['nativeResume']>|undefined;
    try{
      if((await workspaces.inspectDirectory(op.launch.workspace.id)).status!=='available')throw new AorkError('WORKSPACE_DIRECTORY_CHANGED','Registered directory changed before process launch',409);
      attempting(op,'spawn');
      const held=grants.get(op.launch.run.runId);
      if(!held||held.generation!==op.launch.run.generation||held.hostEpoch!==op.launch.run.hostEpoch)throw new AorkError('RUN_LAUNCH_GRANT_MISSING','The accepted launch environment authorization is missing; start a new Run explicitly',409);
      // The managed Agent runs on the server account's own ground: the login shell's PATH and
      // home, proxies and locale, limited to the fixed host allowlist. A Provider plan overrides
      // any of these names; nothing else of the Host environment is inherited.
      const host=pickEnvironment(await resolveLoginShellEnvironment(),HOST_LAUNCH_ENVIRONMENT_NAMES);
      // These CLIs must resolve XDG locations relative to their isolated HOME.
      if (op.launch.agent.providerOwner.pluginId === 'cc-switch') {
        for (const name of Object.keys(host)) if (name.startsWith('XDG_')) delete host[name];
      }
      let environment:Record<string,string>={PATH:host.PATH??'/usr/bin:/bin:/usr/sbin:/sbin',LANG:host.LANG||host.LC_ALL||'C.UTF-8',...host};
      let environmentNames:string[]|undefined;
      const spawned:{process?:ManagedProcess}={};
      // The grant is consumed synchronously at the last moment before the spawn;
      // assembled values and any credential live only inside this callback scope.
      const resolveConnectionOverrides=()=>currentLaunchOverrides()?.resolveOverrides({
        workspaceId:op.launch.workspace.id,
        providerId:op.launch.agent.profile.providerId,
        profileId:op.launch.agent.profile.id,
        authentication:op.launch.agent.profile.authentication,
      })??{};
      currentLaunchEnvironment().consume(held.grant,(providerEnvironment,overrides)=>{
        for(const[name,value]of Object.entries(providerEnvironment))environment[name]=value;
        environment=mergeLaunchOverrides(environment,overrides??resolveConnectionOverrides());
        environmentNames=[...Object.keys(environment).sort(),...(process.platform==='darwin'?['__CF_USER_TEXT_ENCODING']:[])].sort();
        spawned.process=runner.spawn(context.owner,{executable:op.launch.agent.launch.executable,arguments:op.launch.agent.launch.arguments,cwd:op.launch.workspace.directory,environment},{changed(state){context.transactions.run(tx=>{const current=repository.get(op.launch.run.runId,tx);if(!current?.writers)throw new AorkError('RUN_WRITER_COVERAGE_MISSING','Managed work requires durable writer coverage',409);repository.update(tx,{...current,writers:{...current.writers,registeredWork:state}});});}});
      },resolveConnectionOverrides);
      grants.delete(op.launch.run.runId);
      const managed=spawned.process;
      if(!managed)throw new AorkError('RUNNER_SPAWN_FAILED','Agent process could not be started',503);
      owned.process=managed;
      const workflowCapability = usesClaudeAir(op.launch.agent.profile.providerId);
      const workflowConfigDirectory = workflowCapability ? claudeWorkflowConfigDirectory(environment) : undefined;
      context.transactions.run(tx=>{const current=repository.get(op.launch.run.runId,tx)!;repository.update(tx,{...current,processIdentity:managed.identity,...(workflowConfigDirectory ? { workflowConfigDirectory } : {})});});
      const closeProtocol=(reason:string)=>{turns.revoke(op.launch.run.runId,reason);owned.close?.();return stop(op,owned,reason);};
      const boundedWire=boundedIngress(acp.ndJsonStream(Writable.toWeb(managed.stdin),Readable.toWeb(managed.stdout) as ReadableStream<Uint8Array>,{maxMessageBytes:1024*1024}),reason=>{void closeProtocol(reason).catch(()=>{});},{
        before:(id,message)=>turns.beforeResponse(op,id,message),
        written:(id,success)=>turns.responseWritten(op,id,success),
        promptWriting:()=>turns.promptWriting(op),
      });
      const wire = airNotifications(boundedWire, (sessionId, update) => {
        if (workflowCapability && !settingUp) turns.claudeStatus(op, sessionId, update);
      });
      const receiveAirUpdate = ({ params }: { params: ReturnType<typeof rawSessionUpdate> }) => {
        if (!params) return;
        const { sessionId, update } = params;
        switch (update.sessionUpdate) {
          case 'async_task_spawned':
          case 'async_task_progress':
          case 'async_task_state_update':
            if (!settingUp) turns.workflowTask(op, sessionId, update);
            break;
          case 'subagent_spawned':
          case 'subagent_state_update': {
            // Negotiating AIR also changes Claude's native subagent dialect. Keep the
            // existing subagent projection fed from equivalent parent-session updates.
            if (!workflowCapability || (op.resume && settingUp) || typeof update.subagentSessionId !== 'string') break;
            if (update.sessionUpdate === 'subagent_spawned') {
              const title = typeof update.name === 'string' ? update.name : undefined;
              const description = typeof update.task === 'string' ? update.task : undefined;
              turns.update(op, { sessionId, prompt: update.prompt, update: {
                sessionUpdate: 'subagent_update', sessionId: update.subagentSessionId,
                state: { state: 'running' }, ...(title ? { title } : {}), ...(description ? { description } : {}),
              } });
            } else {
              const state = airSubagentState(update.state);
              if (state) turns.update(op, { sessionId, update: { sessionUpdate: 'subagent_update', sessionId: update.subagentSessionId, state } });
            }
            break;
          }
        }
      };
// Preserve raw schema keys until our strict subset validator runs. The SDK
      // built-in parser can discard unknown constraints before a handler sees them.
      // Use the unstable v1 client entrypoint solely so SessionUpdateRouter accepts
      // `subagent_update`; all other unstable sessionUpdate variants are dropped here.
      const connection=acpUnstable.client().onNotification(AIR_SESSION_UPDATE,rawSessionUpdate,receiveAirUpdate).onNotification(acpUnstable.methods.client.session.update,({params})=>{
        if(op.resume&&settingUp)return;
        if(params.update.sessionUpdate==='subagent_update'){turns.update(op,{sessionId:params.sessionId,update:params.update});return;}
        if(params.update.sessionUpdate==='prompt_suggestions_update'||params.update.sessionUpdate==='session_message'||params.update.sessionUpdate==='session_message_chunk')return;
        const stable=params as unknown as acp.SessionNotification;
        configurations.update(op,stable);turns.update(op,stable);
      }).onRequest(acpUnstable.methods.client.session.requestPermission,ctx=>op.resume&&settingUp?Promise.resolve({outcome:{outcome:'cancelled' as const}}):turns.permission(op,ctx as unknown as Parameters<typeof turns.permission>[1],closeProtocol)).onRequest(acpUnstable.methods.client.elicitation.create,(raw:unknown)=>raw,ctx=>op.resume&&settingUp?Promise.resolve({action:'cancel' as const}):turns.input(op,ctx as unknown as Parameters<typeof turns.input>[1],closeProtocol)).connect(wire);
      owned.close=()=>connection.close();
      // Real adapters start their own CLI behind these requests (a bundled Agent, an app
      // server); orca and t3code allow them tens of seconds. The public failure reason stays fixed.
      const bounded=async<T>(operation:Promise<T>,milliseconds=60000)=>{let timer:ReturnType<typeof setTimeout>|undefined;try{return await Promise.race([operation,new Promise<never>((_,reject)=>{timer=setTimeout(()=>{connection.close();reject(new AorkError('ACP_TIMEOUT','Agent setup did not finish',409));},milliseconds);})]);}finally{if(timer)clearTimeout(timer);}};
      phase='ACP initialization';attempting(op,'initialize');
      // fs and terminal are answered by nothing here: saying so lets a capable Agent fall back to its own tools.
      // subagents: {} opts into native subagent_update snapshots (child transcripts stay out of scope).
      const initialized=await bounded(connection.agent.request(acpUnstable.methods.agent.initialize,{protocolVersion:acpUnstable.PROTOCOL_VERSION,clientInfo:{name:'aork',version:'0.1.0'},clientCapabilities:{elicitation:{form:{}},fs:{readTextFile:false,writeTextFile:false},terminal:false,subagents:{},...(workflowCapability?{_meta:{jetbrains:{air:{version:1,capabilities:['asyncTasks','sessionFailure']}}}}:{})}}),20000);
      if(initialized.protocolVersion!==acp.PROTOCOL_VERSION)throw new AorkError('ACP_PROTOCOL_UNSUPPORTED','Agent did not negotiate the supported ACP protocol',409);
      const capabilities = initialized.agentCapabilities;
      const loadSession = capabilities?.loadSession === true;
      const resumeSession = capabilities?.sessionCapabilities?.resume != null;
      phase='tool bridge setup';
      if(op.launch.toolSnapshot){const authority=authorities.get(op.launch.run.runId);if(!authority)throw new AorkError('WORKSPACE_AUTHORITY_INVALID','Run admission authority is unavailable',409);owned.tools=await tools.openRun(op.launch.toolSnapshot,{registerJob:cancel=>owned.process!.registerJob(cancel),currentScope:()=>{const current=repository.get(op.launch.run.runId);const prompt=repository.prompts().find(prompt=>prompt.runId===op.launch.run.runId&&['attempting','running'].includes(prompt.state));return{ready:!owned.stopping&&!closing&&current?.state==='ready'&&!current.stopRequested,...(prompt?{turnId:prompt.turnId}:{})};},// A user-initiated Run end already owns the stop reason; a bridge failure observed
// after that end is a consequence of it, not an independent failure worth reporting.
onFailure:()=>{if(!owned.stopping&&!repository.get(op.launch.run.runId)?.stopRequested)void stop(op,owned,'Tool bridge authorization ended; managed execution was stopped.').catch(()=>{});}},authority);}
      const mcpServers:acp.McpServer[] = owned.tools?.descriptor?[{name:'aork',...owned.tools.descriptor}]:[];
      if (botMcpSource && op.launch.workspace.managedBy === 'bots' && op.launch.run.usedPluginIds.includes('bots')) {
        const { principal, run, workspace } = op.launch;
        mcpServers.push(...botMcpSource(principal, run.sessionId, workspace.id, run.runId));
      }
      let native:acp.NewSessionResponse;
      let nativeForked = false;
      const sourceId = op.launch.nativeForkSourceRunId;
      const source = sourceId ? repository.get(sourceId) : undefined;
      const sourceRun = source?.launch.run;
      const sourceProfile = source?.launch.agent.profile;
      const target = op.launch.agent;
      const canFork = capabilities?.sessionCapabilities?.fork != null &&
        source?.state === 'stopped' && source.launch.principal === op.launch.principal &&
        source.launch.workspace.id === op.launch.workspace.id && sourceRun?.nativeForkSupported === true &&
        sourceProfile?.id === target.profile.id && sourceProfile.revision === target.profile.revision &&
        sourceProfile.stateDirectory === target.profile.stateDirectory && sourceProfile.providerId === target.profile.providerId &&
        sourceRun.providerDefinitionVersion === target.providerDefinitionVersion && sourceRun.detectedVersion === target.detectedVersion &&
        sourceRun.agentName === initialized.agentInfo?.name && sourceRun.agentVersion === initialized.agentInfo?.version;
      const open=async()=>{
        if(op.resume){
          const method = loadSession ? acp.methods.agent.session.load
            : resumeSession ? acp.methods.agent.session.resume
            : undefined;
          if (!method) {
            nativeResume = { kind: 'fallback', sourceRunId: op.resume.sourceRunId, reason: 'load-unsupported' };
          } else {
            phase = 'native Session resume';
            attempting(op, method === acp.methods.agent.session.load ? 'session.load' : 'session.resume');
            const sessionId = op.resume.nativeSessionId;
            try {
              const continued = await bounded(connection.agent.request(method, { sessionId, cwd: op.launch.workspace.directory, mcpServers }));
              nativeResume = { kind: 'resumed', sourceRunId: op.resume.sourceRunId };
              return { ...continued, sessionId };
            } catch (error) {
              // Only a definitive rejection can fall back to a fresh native session on this connection.
              if (!(error instanceof acp.RequestError) || error.code === -32000) throw error;
              nativeResume = { kind: 'fallback', sourceRunId: op.resume.sourceRunId, reason: 'load-failed' };
            }
          }
        }
        if (canFork && sourceRun.nativeSessionId) {
          phase = 'native Session fork';
          attempting(op, 'session.fork');
          try {
            const child = await bounded(connection.agent.request(acpUnstable.methods.agent.session.fork, {
              sessionId: sourceRun.nativeSessionId, cwd: op.launch.workspace.directory, mcpServers,
            }));
            if (child.sessionId !== sourceRun.nativeSessionId) {
              nativeForked = true;
              return child as acp.NewSessionResponse;
            }
          } catch (error) {
            // Definitive adapter rejections can use the owned text snapshot in a fresh session.
            // A lost connection remains a stopped Run with no unsupervised replay.
            if (!(error instanceof acp.RequestError) || error.code === -32000) throw error;
          }
        }
        phase='native Session creation';attempting(op,'session.new');return bounded(connection.agent.request(acp.methods.agent.session.new,{cwd:op.launch.workspace.directory,mcpServers}));
      };
      try{native=await open();}
      catch(error){
        // -32000: the Agent wants its own sign-in finished first. A method the Agent completes
        // itself is run and the open retried once (as t3code does); a terminal sign-in is the
        // maintainer's to run, and the command the Agent advertised names it.
        if(!(error instanceof acp.RequestError)||error.code!==-32000)throw error;
        const methods=initialized.authMethods??[];
        // In this schema an Agent-completed method is one without `type`; `terminal` and `env_var` cannot run headless.
        const method=methods.find(candidate=>!('type' in candidate));
        if(!method){throw new AorkError('NATIVE_AUTHENTICATION_REQUIRED',`Agent 需要登录后才能开始。${signInCommand(methods.find(candidate=>'type' in candidate&&candidate.type==='terminal'))}`,409);}
        attempting(op,'authenticate');await bounded(connection.agent.request(acp.methods.agent.authenticate,{methodId:method.id}),120000);native=await open();
      }

      const agent=connection.agent as unknown as acp.ClientContext;
      let initialConfigurationWarning: string | undefined;
      if (op.launch.initialConfiguration?.length) {
        phase = 'saved Agent configuration';
        const initial = await applyInitialConfiguration(agent, native, op.launch.initialConfiguration, bounded);
        native = initial.session;
        if (initial.unavailable) initialConfigurationWarning = `Agent 无法恢复 ${initial.unavailable} 项保存的选项，已使用当前可用的配置。`;
      }
      if (op.launch.requiredOptions) {
        phase = 'required Agent configuration';
        native = await applyRequiredOptions(agent, native, op.launch.requiredOptions, bounded);
      }
      const workflowReader = workflowCapability ? createClaudeWorkflowReader(environment, op.launch.workspace.directory) : undefined;
      const steering = steeringProtocol(op.launch.agent.profile.providerId, op.launch.run.detectedVersion, initialized._meta);
      turns.ready(op,agent,native.sessionId,reason=>stop(op,owned,reason),workflowReader,steering);
      configurations.ready(op,agent,native.sessionId,reason=>stop(op,owned,reason));
      const ready = publish(op, 'ready', {
        negotiated: negotiatedInput({ ...capabilities?.promptCapabilities, steering: !!steering }, native),
        processIdentity: managed.identity,
        protocolVersion: initialized.protocolVersion,
        ...(environmentNames ? { environment: { inherited: false, names: environmentNames } } : {}),
        ...(initialized.agentInfo?.version !== undefined ? { agentVersion: initialized.agentInfo.version } : {}),
        ...(initialized.agentInfo?.name !== undefined ? { agentName: initialized.agentInfo.name } : {}),
        nativeSessionId: native.sessionId,
        stateReference: op.launch.agent.profile.stateDirectory,
        loadSession,
        ...(resumeSession ? { resumeSession: true } : {}),
        ...(initialConfigurationWarning ? { reason: initialConfigurationWarning } : {}),
        ...(capabilities?.sessionCapabilities?.fork != null ? { nativeForkSupported: true } : {}),
        ...(nativeForked ? { nativeForked: true } : {}),
        ...(nativeResume ? { nativeResume } : {}),
        ...(nativeResume?.kind === 'resumed' ? { nativeRecoveredFrom: nativeResume.sourceRunId } : {}),
      });
      if(!ready)throw new AorkError('RUN_STOPPING','Native setup was stopped before readiness',409);settingUp=false;
      // Unexpected connection/leader exit is not process-tree stop proof. The actual owned group is stopped first.
      void Promise.race([connection.closed,managed.exited]).then(async()=>{const current=repository.get(op.launch.run.runId);if(current&&!terminal(current)&&!owned.stopping)await stop(op,owned,'Agent connection or managed process exited; managed execution was stopped.');}).catch(()=>{});
    }catch(error){
      const safeReasons:Record<string,string>={
        RUN_REQUIRED_OPTIONS_UNAVAILABLE:'Agent 未能应用指定的模型、推理强度或权限，已停止启动。请检查 Bot 的启动选项。',
        CREDENTIAL_REFERENCE_INVALID:'此连接缺少 API 凭据。请在该 Agent 的代理设置中选择凭据。',
        CREDENTIAL_UNREADABLE:'此连接的 API 凭据不可用。请在该 Agent 的代理设置中检查凭据。',
        LAUNCH_OVERRIDE_INVALID:'此连接配置不可用。请在该 Agent 的代理设置中检查供应商和请求地址。',
        AGENT_PROXY_UNAVAILABLE:'本地路由服务未启动。请在 Agent 代理设置中启动路由或选择直连。',
        ROUTE_PROVIDER_UNSUPPORTED:'当前路由目标仅支持官方直连。请在 Agent 配置中切回官方直连，或选择其他路由供应商。',
      };
      const reason=isAorkError(error)?(error.code==='NATIVE_AUTHENTICATION_REQUIRED'?error.message.slice(0,500):safeReasons[error.code]):undefined;
      await stop(op,owned,reason??`${phase} failed or was interrupted; managed execution was stopped.`);
    }
  }
  function dispatch(){if(closing)return;for(const [id,authority] of authorities)if(!repository.get(id)){runFiles.close(authority);authorities.delete(id);}for(const prompt of repository.prompts())if(prompt.cancelRequested)live.get(prompt.runId)?.tools?.cancelTurn(prompt.turnId);configurations.tick();turns.tick();for(const op of repository.active()){

    if(op.launch.run.hostEpoch!==context.owner.hostEpoch||terminal(op))continue;
    let owned=live.get(op.launch.run.runId);
    if(!owned&&op.state==='pending'&&grants.has(op.launch.run.runId)){
      owned={task:Promise.resolve(),stopping:false};live.set(op.launch.run.runId,owned);
      const target=owned;target.task=start(op,target).catch(()=>{try{publish(op,'unknown',{reason:'Runtime persistence or cleanup failed; Workspace remains blocked.'});}catch{}});
    }
    if(op.stopRequested&&owned&&!owned.stopping){const target=owned;const prior=target.task;target.task=(async()=>{turns.revoke(op.launch.run.runId,'Run ended; managed execution was stopped.');target.close?.();await prior;await stop(op,target);})().catch(()=>{});}
  }}
  async function refreshOwnedWork(op:Operation,owned:NonNullable<ReturnType<typeof live.get>>){
    if(!closing||!owned.process||op.writers?.registeredWork!=='unsettled')return;
    // A live owned handle, not a recorded PID, freshly observes the ended group and
    // every registered completion. Record that fact in this caller's cleanup scope.
    try{if((await owned.process.inspectStopped()).confirmed)context.transactions.run(tx=>{const current=repository.get(op.launch.run.runId,tx);if(current?.writers&&current.launch.run.hostEpoch===op.launch.run.hostEpoch&&current.launch.run.generation===op.launch.run.generation)repository.update(tx,{...current,writers:{...current.writers,registeredWork:'settled'}});});}catch{/* A later owned cleanup caller retries; failure never authorizes release. */}
  }
  async function flushTerminalOutcomes(){
    turns.flushStopped();
    for(const [runId,owned]of live){const op=repository.get(runId);if(op)await refreshOwnedWork(op,owned);}
    for(const [runId,owned] of live){const op=repository.get(runId);if(op&&!terminal(op)&&owned.outcome){const {confirmed,reason}=owned.outcome;/* A stop chain that began live can outlive its scope into disposal; re-derive writer coverage here where the owned cleanup context can still complete the participant check. */const covered=confirmed||op.writers?.participantRequired===false||await participantStopped(runId);publish(op,covered?'stopped':'unknown',covered?(reason?{reason}:{}):{reason:'Managed process group or registered work could not be confirmed stopped; Workspace remains blocked.'});if(covered)live.delete(runId);}}
    for(const op of repository.active())if(op.launch.run.hostEpoch===context.owner.hostEpoch&&!live.has(op.launch.run.runId)){const authority=authorities.get(op.launch.run.runId);if(authority){runFiles.close(authority);authorities.delete(op.launch.run.runId);}const covered=op.writers?.participantRequired===false||await participantStopped(op.launch.run.runId);publish(op,covered?'stopped':'unknown',covered?{}:{reason:'Managed writer completion is unverified; Workspace remains blocked.'});}

  }
  let shutdownTask:Promise<void>|undefined;
  async function claudeAgentLocation(request: RuntimeAgentTranscriptRequest) {
    const operation = repository.get(request.runId);
    if (!operation || operation.launch.principal !== request.principal || operation.launch.workspace.id !== request.workspaceId) return undefined;
    const { run, agent } = operation.launch;
    if (!run.nativeSessionId || !usesClaudeAir(agent.profile.providerId) || run.generation !== request.generation) return undefined;
    if (!request.inherited) {
      const prompt = repository.prompt(request.turnId);
      if (run.sessionId !== request.sessionId || !prompt || prompt.runId !== request.runId || prompt.generation !== run.generation || prompt.hostEpoch !== run.hostEpoch) return undefined;
    }
    let config = operation.workflowConfigDirectory;
    // Older runs have no captured configuration path. The built-in Claude provider can
    // reconstruct its standard path from the persisted Run or the host login home.
    if (!config && agent.profile.providerId === 'claude' && agent.providerOwner.pluginId === 'providers-acp') {
      if (agent.profile.authentication !== 'host-login') config = run.stateReference;
      else if (!run.environment.names.includes('CLAUDE_CONFIG_DIR')) config = claudeWorkflowConfigDirectory(await resolveLoginShellEnvironment());
    }
    if (!config && agent.profile.providerId === 'cc-switch.claude' && agent.providerOwner.pluginId === 'cc-switch' && agent.profile.authentication === 'host-login') {
      const provider = providers.get(agent.profile.providerId);
      if (provider?.version === agent.providerDefinitionVersion) {
        const owner = providers.owner(provider.id);
        const fixed = provider.launchEnvironment?.['host-login']?.fixed;
        if (owner.pluginId === agent.providerOwner.pluginId && owner.version === agent.providerOwner.version && fixed) {
          config = claudeWorkflowConfigDirectory(fixed);
        }
      }
    }
    if (!config) return undefined;
    return { config, directory: operation.launch.workspace.directory, sessionId: run.nativeSessionId };
  }
  async function workflowAgentDetail(request: RuntimeAgentTranscriptRequest & { workflowRunId: string }) {
    const location = await claudeAgentLocation(request);
    if (location) return readClaudeWorkflowAgentDetail(location.config, location.directory, location.sessionId, request.workflowRunId, request.agentId);
  }
  async function subagentDetail(request: RuntimeAgentTranscriptRequest) {
    const location = await claudeAgentLocation(request);
    if (location) return readClaudeSubagentDetail(location.config, location.directory, location.sessionId, request.agentId);
  }
  const service:AcpRuntime={facts:facts.source,turnFacts:turns.facts,permissionFacts:turns.permissions,inputFacts:turns.inputs,inputDiagnosticFacts:turns.diagnostics,workflowAgentDetail,subagentDetail,versions:Object.freeze({nodeVersion:process.versions.node,acpSdkVersion:'2.7.0',platform:process.platform,osRelease:release()}),environmentNames:Object.freeze(process.platform==='darwin'?['PATH','LANG','__CF_USER_TEXT_ENCODING']:['PATH','LANG']),
    async withAdmission(_ids, operation, providerId) {
      if (closing || admissionClosed) throw new AorkError('RUN_ADMISSION_CLOSED', 'Run admission is closed for a Plugin change', 409);
      if (providerId && providerId !== 'custom' ? programMaintenance.has(providerId) : programMaintenance.size > 0) {
        throw new AorkError('AGENT_PROGRAM_MAINTENANCE', 'Agent 程序正在升级或卸载，请稍后启动会话', 409);
      }
      const admission = { providerId, invalidatedPaths: new Set([...programMaintenance.values()].flat()) };
      admissions.add(admission);
      try { return await admissionScope.run(admission, operation); }
      finally { admissions.delete(admission); }
    },
    async withProgramMaintenance(providerId, programPaths, operation) {
      const paths = typeof programPaths === 'string' ? [programPaths] : [...programPaths];
      const lockedPaths = new Set([...programMaintenance.values()].flat());
      if (closing || admissionClosed || programMaintenance.has(providerId) || paths.some(path => lockedPaths.has(path))) {
        throw new AorkError('AGENT_PROGRAM_MAINTENANCE', 'Agent 程序正在维护，请稍后重试', 409);
      }
      const inUse = repository.list().some(item => item.state !== 'stopped' && (
        item.launch.agent.profile.providerId === providerId || item.launch.agent.profile.providerId === 'custom' || paths.some(path => usesProgram(item.launch.agent.launch, path))
      ));
      const preparing = [...admissions].some(admission => !admission.providerId || admission.providerId === providerId || admission.providerId === 'custom');
      if (preparing || inUse) {
        throw new AorkError('AGENT_PROGRAM_IN_USE', '请先结束使用此 Agent 的运行，再升级或卸载', 409);
      }
      programMaintenance.set(providerId, paths);
      for (const admission of admissions) for (const path of paths) admission.invalidatedPaths.add(path);
      try { return await operation(); }
      finally { programMaintenance.delete(providerId); }
    },
acceptStart(tx,launch,resume){runSchema.parse(launch.run);if(launch.run.state!=='starting'||launch.run.hostEpoch!==launch.owner.hostEpoch||launch.run.profileRevision!==launch.agent.profile.revision)throw new AorkError('RUN_CONTEXT_INVALID','Run needs a current starting generation and its captured Profile',409);context.verifyOwner(launch.owner);workspaces.verifyClaim(tx,launch.claim,launch.owner,launch.run.runId,launch.workspace.id);profiles.validateLaunch(launch.agent,tx);const registered=workspaces.requireWorkspace(launch.workspace.id,tx);if(registered.directory!==launch.workspace.directory||launch.run.directory!==registered.directory||launch.run.pluginGraphHash!==context.owner.pluginGraphHash)throw new AorkError('RUN_CONTEXT_INVALID','Run launch no longer matches its current Workspace and Host graph',409);if(launch.owner.serviceOwners['aork.sessions@1']?.pluginId!==launch.owner.pluginId)throw new AorkError('RUN_OWNER_INVALID','Only the selected Session lifecycle owner can admit a Run',409);const admission=admissionScope.getStore();if(closing||admissionClosed||!admission||!admissions.has(admission)||launch.run.hostEpoch!==context.owner.hostEpoch)throw new AorkError('RUN_ADMISSION_CLOSED','Run admission is closed',409);if(launch.toolSnapshot)tools.assertCaptured(tx,launch.toolSnapshot);
      if (launch.toolSnapshot?.tools.length && launch.agent.providerOwner.pluginId === 'cc-switch'
        && ['cc-switch.openclaw', 'cc-switch.pi'].includes(launch.agent.profile.providerId)) {
        throw new AorkError('AGENT_SESSION_TOOLS_UNSUPPORTED', '此 Agent 暂不支持通过 ACP 加载会话工具，请取消选择会话工具后重试。', 409);
      }
      if ([...admission.invalidatedPaths].some(path => usesProgram(launch.agent.launch, path))) {
        throw new AorkError('AGENT_PROGRAM_MAINTENANCE', 'Agent 程序正在升级或卸载，请稍后启动会话', 409);
      }
      const authority=runFiles.bindRunAuthority(tx,launch.claim,launch.owner,launch.run,launch.workspace.id);authorities.set(launch.run.runId,authority);
      // Only the Runtime reads the saved native ID. A resume source is this Session's own stopped Run,
      // checked here in the same transaction that admits the new Run.
      const resumeSource=resume?repository.get(resume.sourceRunId,tx):undefined;
      const resumeNativeSessionId=resumeSource?.launch.run.nativeSessionId;
      const continued=resumeNativeSessionId?{sourceRunId:resumeSource!.launch.run.runId,nativeSessionId:resumeNativeSessionId}:undefined;
      if(resume&&(!continued||resumeSource!.state!=='stopped'||resumeSource!.launch.run.sessionId!==launch.run.sessionId||resumeSource!.launch.principal!==launch.principal||resumeSource!.launch.workspace.id!==launch.workspace.id))throw new AorkError('RUN_CONTEXT_INVALID','Native resume needs a stopped Run of the same Session with a saved native session',409);
      const {claim:_permit,...snapshot}=launch;const selectedWriter=context.owner.serviceOwners[EXECUTION_WRITERS];const participant=selectedWriter?executionWriterSnapshotSchema.parse(context.service<ExecutionWriters>(EXECUTION_WRITERS).capture(tx,launch.run)):undefined;if(participant&&!launch.run.usedPluginIds.includes(participant.owner.pluginId))throw new AorkError('RUN_WRITER_GRAPH_INVALID','Run must capture its selected writer participant',409);if(participant&&(participant.owner.pluginId!==selectedWriter?.pluginId||participant.owner.version!==selectedWriter.version))throw new AorkError('RUN_WRITER_OWNER_INVALID','Writer coverage must belong to the selected participant',409);const grant=currentLaunchEnvironment().bind(launch.agent,{runId:launch.run.runId,generation:launch.run.generation,hostEpoch:launch.run.hostEpoch});grants.set(launch.run.runId,{grant,generation:launch.run.generation,hostEpoch:launch.run.hostEpoch});repository.insert(tx,{...(continued?{resume:continued}:{}),launch:snapshot,state:'pending',stopRequested:false,writers:{version:1,policy:'posix-group',runner:{...context.owner.serviceOwners[RUNNER_SERVICE]!},registeredWork:'none',participantRequired:Boolean(selectedWriter||context.owner.serviceOwners['aork.tools@1']),...(participant?{participant}:{})}});},
    acceptPrompt:(tx,owner,input)=>turns.accept(tx,owner,input),
    acceptSteer:(tx,owner,input)=>turns.steer(tx,owner,input),
    acceptCancel:(tx,owner,turnId)=>turns.cancel(tx,owner,turnId),
    acceptConfiguration:(tx,owner,input)=>configurations.accept(tx,owner,input),
    acceptResponse:(tx,owner,principal,interaction,optionId)=>turns.response(tx,owner,principal,interaction,optionId),
    acceptInputResponse:(tx,owner,principal,interaction,submission)=>turns.inputResponse(tx,owner,principal,interaction,submission),
    acceptStop(tx,owner,runId,generation){context.verifyOwner(owner);const op=repository.get(runId,tx);if(!op||op.launch.owner.pluginId!==owner.pluginId||op.launch.run.generation!==generation)throw new AorkError('RUN_UNAVAILABLE','Run is unavailable',404);if(op.launch.run.hostEpoch!==context.owner.hostEpoch||op.state==='unknown')throw new AorkError('RUN_OWNERSHIP_UNKNOWN','This Run has no live owned process handle; use local maintenance',409);if(op.state==='stopped')return;tools.revokeInTransaction(tx,op.launch.run,'user-ended');repository.update(tx,{...op,stopRequested:true,state:op.state==='pending'?'pending':'stopping'});},

    shutdown(){
if(!shutdownTask){closing=true;shutdownTask=(async()=>{clearInterval(timer);grants.clear();for(const [runId,owned] of live){try{configurations.revoke(runId);}catch{/* Physical cleanup must proceed even when configuration persistence fails. */}turns.revoke(runId,'Host shutdown stopped managed execution.');owned.close?.();/* Start the stop inside this owned cleanup before close-driven watcher microtasks can win the race outside a live scope. */try{const op=repository.get(runId);if(op&&!terminal(op))void stop(op,owned,'Host shutdown stopped managed execution.').catch(()=>{});}catch{/* A storage failure still requires the live owned group stop below. */}}await Promise.all([...live.entries()].map(async([runId,owned])=>{await owned.task;if(owned.stopTask)await owned.stopTask.catch(()=>{});const op=repository.get(runId);if(op&&!terminal(op))await stop(op,owned,'Host shutdown stopped managed execution.');}));const drains=await Promise.allSettled([...live.values()].map(owned=>owned.tools?.drain()));await configurations.drain();await turns.drain();const failed=drains.find(result=>result.status==='rejected');if(failed?.status==='rejected')throw failed.reason;})();}
      // Each caller attaches its own flush, rather than caching the first
      // caller's cleanup authority together with the physical stop task.
      return shutdownTask.then(async()=>{try{await flushTerminalOutcomes();}catch(error){if(!isAorkError(error)||error.code!=='PLUGIN_STOPPED')throw error;}});
    },
  };
  context.lifecycleGuard({acquireChange(affected){admissionClosed++;const relevant=repository.list().filter(op=>!terminal(op)||op.state==='unknown').filter(op=>op.launch.run.usedPluginIds.some(id=>affected.includes(id)));return{state:relevant.some(op=>op.state==='unknown')?'unknown':admissions.size||relevant.length?'busy':'idle',release(){admissionClosed--;}};}});
  provideReconciliation(context,repository,()=>context.service<RecordedProcessInspection>(RUNNER_INSPECTION),runId=>live.get(runId)?.process);
  context.provideScoped<AcpRuntime>(ACP_RUNTIME,consumer=>({...service,
    registerBotMcp(resolve) {
      context.verifyOwner(consumer);
      if (consumer.pluginId !== 'bots' || botMcpSource)
        throw new AorkError('BOT_MCP_DENIED', 'Only the current Bots owner may supply local MCP servers', 403);
      const source: BotMcpSource = (...args) => { context.verifyOwner(consumer); return resolve(...args); };
      botMcpSource = source;
      return () => { if (botMcpSource === source) botMcpSource = undefined; };
    },
    analyzeBotData(input) {
      context.verifyOwner(consumer);
      if (consumer.pluginId !== 'bots') throw new AorkError('BOT_ANALYSIS_DENIED', 'Only Bots may request background analysis', 403);
      return service.withAdmission([consumer.pluginId], () => analyzeBotData(input, {
        context, profiles, runner, workspaces, currentLaunchEnvironment, currentLaunchOverrides,
        check() { context.verifyOwner(consumer); if (closing || admissionClosed) throw new AorkError('RUN_ADMISSION_CLOSED', 'Host is stopping', 409); },
      }), input.providerId);
    },
    workflowAgentDetail(request){selectedSessions(consumer,consumer);return workflowAgentDetail(request);},
    subagentDetail(request){selectedSessions(consumer,consumer);return subagentDetail(request);},
    withAdmission(ids,operation,providerId){selectedSessions(consumer,consumer);return service.withAdmission(ids,operation,providerId);},
    withProgramMaintenance(providerId, programPaths, operation) {
      context.verifyOwner(consumer);
      const ccSwitchAgent = consumer.pluginId === 'cc-switch' && CC_SWITCH_TOOL_IDS.some(tool => providerId === ccSwitchProviderId(tool));
      if (consumer.pluginId !== 'agent-applications' && !ccSwitchAgent) throw new AorkError('AGENT_PROGRAM_MAINTENANCE_OWNER', 'Only the Agent application manager can maintain programs', 403);
      return service.withProgramMaintenance!(providerId, programPaths, operation);
    },
    acceptStart(tx,launch,resume){selectedSessions(consumer,launch.owner);service.acceptStart(tx,launch,resume);},
    acceptStop(tx,owner,id,generation){selectedSessions(consumer,owner);service.acceptStop(tx,owner,id,generation);},
    acceptPrompt(tx,owner,input){selectedSessions(consumer,owner);service.acceptPrompt(tx,owner,input);},
    acceptSteer(tx,owner,input){selectedSessions(consumer,owner);service.acceptSteer!(tx,owner,input);},
    acceptCancel(tx,owner,id){selectedSessions(consumer,owner);service.acceptCancel(tx,owner,id);},
    acceptConfiguration(tx,owner,input){selectedSessions(consumer,owner);return service.acceptConfiguration(tx,owner,input);},
    acceptResponse(tx,owner,principal,interaction,option){selectedInteractions(consumer,owner);service.acceptResponse(tx,owner,principal,interaction,option);},
    acceptInputResponse(tx,owner,principal,interaction,submission){selectedInteractions(consumer,owner);service.acceptInputResponse!(tx,owner,principal,interaction,submission);},
  }));

  const timer=setInterval(dispatch,20);context.effect(()=>async()=>{try{await service.shutdown();}finally{await flushTerminalOutcomes();}});
}
