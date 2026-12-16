import { z } from 'zod';
import {runToolSummarySchema} from './tools.js';
import type {RunToolSnapshot} from './tools.js';

import type { FactSource, OwnerDescriptor, SyncTransaction } from '@aork/sdk/server';
import type { AgentLaunchSnapshot } from './agent.js';
import type { Workspace, WorkspaceClaimPermit } from './workspace.js';
import { turnStateSchema, toolDisplaySchema, turnSchema, type WorkflowAgentDetail } from './turn.js';
import { permissionFactSchema, type PermissionInteraction } from './interaction.js';
import { negotiatedInputSchema, configurationOperationSchema } from './input.js';
import type { PromptContent,ConfigurationChange,ConfigureRunInput,NegotiatedInput } from './input.js';
import { structuredInputFactSchema, inputDiagnosticFactSchema, type StructuredInput, type InputSubmission } from './structured-input.js';
export const ACP_RUNTIME = 'aork.runtime.acp@1';
export const runStateSchema = z.enum(['starting','ready','stopping','stopped','unknown']);
export const runSchema = z.object({
  runId:z.uuid(), sessionId:z.uuid(), generation:z.number().int().positive(), hostEpoch:z.uuid(), state:runStateSchema,
  directory:z.string(), profileRevision:z.number().int().positive(), providerDefinitionVersion:z.string(), detectedVersion:z.string(),
  protocolVersion:z.number().optional(), agentVersion:z.string().max(100).optional(), agentName:z.string().max(100).optional(), nativeSessionId:z.string().max(500).optional(),
  nativeBound:z.boolean().optional(),stateReference:z.string().optional(), loadSession:z.boolean().optional(), resumeSession:z.literal(true).optional(),
  nativeForkSupported: z.literal(true).optional(), nativeForked: z.literal(true).optional(), nativeRecoveredFrom: z.uuid().optional(),
  /** How this Run's native context relates to the Session's earlier work: `resumed` continued the source Run's
   * native session; `fallback` opened a fresh one when continuation was unsupported or definitively rejected. */
  nativeResume: z.discriminatedUnion('kind', [
    z.object({kind:z.literal('resumed'),sourceRunId:z.uuid()}).strict(),
    z.object({kind:z.literal('fallback'),sourceRunId:z.uuid(),reason:z.enum(['load-unsupported','load-failed'])}).strict(),
  ]).optional(),
  reason:z.string().max(500).optional(),
  processIdentity:z.object({pid:z.number().int().positive(),group:z.number().int().positive()}).strict().optional(),
  runtime:z.object({nodeVersion:z.string(),acpSdkVersion:z.string(),platform:z.string(),osRelease:z.string()}).strict(),
  environment:z.object({inherited:z.literal(false),names:z.array(z.string())}).strict(),
  pluginGraphHash:z.string(), usedPluginIds:z.array(z.string()), tools:runToolSummarySchema.optional(),
  negotiated:negotiatedInputSchema.optional(),configuration:configurationOperationSchema.optional(),

}).strict();
export const publicRunSchema=runSchema.omit({nativeSessionId:true,stateReference:true,nativeForkSupported:true,nativeForked:true,nativeRecoveredFrom:true});
/** Native IDs/state paths remain Runtime-owned, never browser launch authority. */
export function publicRun(run:RuntimeRun):z.infer<typeof publicRunSchema>{const{nativeSessionId,stateReference:_privateState,nativeForkSupported:_forkSupported,nativeForked:_forked,nativeRecoveredFrom:_recovered,...value}=run;return{...value,...(nativeSessionId?{nativeBound:true}:{})};}
export type RuntimeRun = z.infer<typeof runSchema>;
export const runtimeFactSchema = z.object({runId:z.uuid(),generation:z.number().int().positive(),hostEpoch:z.uuid(),state:runStateSchema,details:runSchema.partial().optional()}).strict();
export type RuntimeFact = z.infer<typeof runtimeFactSchema>;
const turnFactBase=z.object({runId:z.uuid(),generation:z.number().int().positive(),hostEpoch:z.uuid(),turnId:z.uuid()});
export const runtimeTurnFactSchema=z.discriminatedUnion('kind',[
  turnFactBase.extend({kind:z.literal('state'),state:turnStateSchema,dispatchPaused:z.boolean().optional(),authenticationRequired:turnSchema.shape.authenticationRequired,stopReason:z.string().max(100).optional(),reason:z.string().max(500).optional()}).strict(),
  turnFactBase.extend({kind:z.literal('promptSent'),sentAt:z.iso.datetime()}).strict(),
  turnFactBase.extend({kind:z.literal('promptRateLimited')}).strict(),
  // The original Turn still owns all output. Only an explicit promptRequired permits a new prompt.
  turnFactBase.extend({kind:z.literal('steer'),guideId:z.uuid(),outcome:z.enum(['injected','promptRequired','failed','delivery_unknown']),reason:z.string().max(500).optional()}).strict(),
  turnFactBase.extend({kind:z.literal('text'),sequence:z.number().int().positive(),text:z.string().max(4000),messageId:z.string().max(200).optional(),/** `thought` is the Agent's reasoning stream rather than its reply. */channel:z.enum(['thought']).optional()}).strict(),
  turnFactBase.extend({kind:z.literal('tool'),tool:toolDisplaySchema, workflowUpdate:z.literal(true).optional(), backgroundSubagentUpdate:z.literal(true).optional(), backgroundBashUpdate:z.literal(true).optional()}).strict(),
  turnFactBase.extend({kind:z.literal('usage'),usage:turnSchema.shape.usage.unwrap()}).strict(),
]);
export type RuntimeTurnFact=z.infer<typeof runtimeTurnFactSchema>;
export interface SteerInput { turnId:string; guideId:string; runId:string; generation:number; content:PromptContent[] }
export interface RunLaunch {
  run:RuntimeRun; toolSnapshot?:RunToolSnapshot; principal:string; claim:WorkspaceClaimPermit; owner:OwnerDescriptor; workspace:Workspace; agent:AgentLaunchSnapshot;
  initialConfiguration?: ConfigurationChange[];
  /** A launch with explicit choices must stop before readiness if any cannot be applied. */
  requiredOptions?: Record<string, string>;
  /** Latest stopped managed Run whose native session matches the captured fork point. */
  nativeForkSourceRunId?: string;
}
export interface RuntimeAgentTranscriptRequest {
  principal: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  runId: string;
  generation: number;
  inherited: boolean;
  agentId: string;
}

/** Owner-supplied stdio descriptors are resolved in memory only, just before
 * the Agent receives them. They are never part of a persisted RunLaunch. */
export type BotMcpSource = (principal: string, sessionId: string, workspaceId: string, runId: string) => {
  name: string; command: string; args: string[]; env: { name: string; value: string }[];
}[];

export interface AcpRuntime {
  registerBotMcp?(resolve: BotMcpSource): () => void;
  /** One non-interactive analysis of caller-supplied data, outside the user's directory.
   * Never resumes a chat, registers tools or accepts a program from the caller. */
  analyzeBotData?(input: { profileId: string; workspaceId: string; providerId: string; text: string; signal: AbortSignal }): Promise<string>;
  readonly facts:FactSource<RuntimeFact>;
  readonly turnFacts:FactSource<RuntimeTurnFact>;
  readonly permissionFacts:FactSource<z.infer<typeof permissionFactSchema>>;
  /** Optional additive form surface; older Runtime implementations remain permission-compatible. */
  readonly inputDiagnosticFacts?:FactSource<z.infer<typeof inputDiagnosticFactSchema>>;
  readonly inputFacts?:FactSource<z.infer<typeof structuredInputFactSchema>>;
  readonly versions:RuntimeRun['runtime'];
  readonly environmentNames:readonly string[];
  withAdmission<T>(usedPluginIds:readonly string[],operation:()=>Promise<T>,providerId?:string):Promise<T>;
  /** Excludes Run admission and upgrades or removal of the same Agent program. */
  withProgramMaintenance?<T>(providerId:string,programPaths:string|readonly string[],operation:()=>Promise<T>):Promise<T>;
  /** `resume` names a stopped Run of the same Session whose native session the new Run should continue;
   * the Runtime alone reads that native ID and decides whether it can reopen the saved session. */
  acceptStart(transaction:SyncTransaction,launch:RunLaunch,resume?:{sourceRunId:string}):void;
  acceptStop(transaction:SyncTransaction,owner:OwnerDescriptor,runId:string,generation:number):void;
  acceptPrompt(transaction:SyncTransaction,owner:OwnerDescriptor,input:{turnId:string;runId:string;generation:number;text:string;content:PromptContent[];configurationRevision?:number|undefined;configuration?:NegotiatedInput|undefined}):void;
  /** Adds input to the live Turn without opening a second session/prompt. */
  acceptSteer?(transaction:SyncTransaction,owner:OwnerDescriptor,input:SteerInput):void;
  acceptCancel(transaction:SyncTransaction,owner:OwnerDescriptor,turnId:string):void;
  acceptConfiguration(transaction:SyncTransaction,owner:OwnerDescriptor,input:ConfigureRunInput & {id:string}):z.infer<typeof configurationOperationSchema>;
  /** Commits only a durable intent; live-channel validation and ACP I/O follow outside the transaction. */
  acceptResponse(transaction:SyncTransaction,owner:OwnerDescriptor,principal:string,interaction:PermissionInteraction,optionId:string):void;
  acceptInputResponse?(transaction:SyncTransaction,owner:OwnerDescriptor,principal:string,interaction:StructuredInput,submission:InputSubmission):void;
  /** Reads a workflow Agent's visible child transcript for a Turn verified by the Sessions owner. */
  workflowAgentDetail?(request: RuntimeAgentTranscriptRequest & { workflowRunId: string }): Promise<WorkflowAgentDetail | undefined>;
  subagentDetail?(request: RuntimeAgentTranscriptRequest): Promise<WorkflowAgentDetail | undefined>;
  /** Explicit shutdown joins initialization and group cleanup; no lifetime HTTP lease. */
  shutdown():Promise<void>;
}
