import { z } from 'zod';
import {runToolSummarySchema} from './tools.js';
import type {RunToolSnapshot} from './tools.js';
import type {NativeRecoveryRuntime,NativeRecoveryPreparation} from './recovery.js';

import type { FactSource, OwnerDescriptor, SyncTransaction } from '@aork/sdk/server';
import type { AgentLaunchSnapshot } from './agent.js';
import type { Workspace, WorkspaceClaimPermit } from './workspace.js';
import { turnStateSchema, toolDisplaySchema, turnSchema } from './turn.js';
import { permissionFactSchema, type PermissionInteraction } from './interaction.js';
import { negotiatedInputSchema, configurationOperationSchema } from './input.js';
import type { PromptContent,ConfigurationChange,NegotiatedInput } from './input.js';
import { structuredInputFactSchema, inputDiagnosticFactSchema, type StructuredInput, type InputSubmission } from './structured-input.js';
export const ACP_RUNTIME = 'aork.runtime.acp@1';
export const runStateSchema = z.enum(['starting','ready','stopping','stopped','unknown']);
export const runSchema = z.object({
  runId:z.uuid(), sessionId:z.uuid(), generation:z.number().int().positive(), hostEpoch:z.uuid(), state:runStateSchema,
  directory:z.string(), profileRevision:z.number().int().positive(), providerDefinitionVersion:z.string(), detectedVersion:z.string(),
  protocolVersion:z.number().optional(), agentVersion:z.string().max(100).optional(), agentName:z.string().max(100).optional(), nativeSessionId:z.string().max(500).optional(),
  nativeBound:z.boolean().optional(),stateReference:z.string().optional(), loadSession:z.boolean().optional(), reason:z.string().max(500).optional(),
  processIdentity:z.object({pid:z.number().int().positive(),group:z.number().int().positive()}).strict().optional(),
  runtime:z.object({nodeVersion:z.string(),acpSdkVersion:z.string(),platform:z.string(),osRelease:z.string()}).strict(),
  environment:z.object({inherited:z.literal(false),names:z.array(z.string())}).strict(),
  pluginGraphHash:z.string(), usedPluginIds:z.array(z.string()), tools:runToolSummarySchema.optional(),
  negotiated:negotiatedInputSchema.optional(),configuration:configurationOperationSchema.optional(),

}).strict();
export const publicRunSchema=runSchema.omit({nativeSessionId:true,stateReference:true});
/** Native IDs/state paths remain Runtime-owned, never browser launch authority. */
export function publicRun(run:RuntimeRun):z.infer<typeof publicRunSchema>{const{nativeSessionId,stateReference:_privateState,...value}=run;return{...value,...(nativeSessionId?{nativeBound:true}:{})};}
export type RuntimeRun = z.infer<typeof runSchema>;
export const runtimeFactSchema = z.object({runId:z.uuid(),generation:z.number().int().positive(),hostEpoch:z.uuid(),state:runStateSchema,details:runSchema.partial().optional()}).strict();
export type RuntimeFact = z.infer<typeof runtimeFactSchema>;
const turnFactBase=z.object({runId:z.uuid(),generation:z.number().int().positive(),hostEpoch:z.uuid(),turnId:z.uuid()});
export const runtimeTurnFactSchema=z.discriminatedUnion('kind',[
  turnFactBase.extend({kind:z.literal('state'),state:turnStateSchema,dispatchPaused:z.boolean().optional(),stopReason:z.string().max(100).optional(),reason:z.string().max(500).optional()}).strict(),
  turnFactBase.extend({kind:z.literal('text'),sequence:z.number().int().positive(),text:z.string().max(4000),messageId:z.string().max(200).optional(),/** `thought` is the Agent's reasoning stream rather than its reply. */channel:z.enum(['thought']).optional()}).strict(),
  turnFactBase.extend({kind:z.literal('tool'),tool:toolDisplaySchema}).strict(),
  turnFactBase.extend({kind:z.literal('usage'),usage:turnSchema.shape.usage.unwrap()}).strict(),
]);
export type RuntimeTurnFact=z.infer<typeof runtimeTurnFactSchema>;
export interface RunLaunch {
  run:RuntimeRun; toolSnapshot?:RunToolSnapshot; principal:string; claim:WorkspaceClaimPermit; owner:OwnerDescriptor; workspace:Workspace; agent:AgentLaunchSnapshot;
}
export interface AcpRuntime {
  readonly recovery?:NativeRecoveryRuntime;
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
  withProgramMaintenance?<T>(providerId:string,programPath:string,operation:()=>Promise<T>):Promise<T>;
  acceptStart(transaction:SyncTransaction,launch:RunLaunch,recovery?:NativeRecoveryPreparation):void;
  acceptStop(transaction:SyncTransaction,owner:OwnerDescriptor,runId:string,generation:number):void;
  acceptPrompt(transaction:SyncTransaction,owner:OwnerDescriptor,input:{turnId:string;runId:string;generation:number;text:string;content:PromptContent[];configurationRevision?:number|undefined;configuration?:NegotiatedInput|undefined}):void;
  acceptCancel(transaction:SyncTransaction,owner:OwnerDescriptor,turnId:string):void;
  acceptConfiguration(transaction:SyncTransaction,owner:OwnerDescriptor,input:{runId:string;generation:number;expectedRevision:number;id:string;change:ConfigurationChange}):z.infer<typeof configurationOperationSchema>;
  /** Commits only a durable intent; live-channel validation and ACP I/O follow outside the transaction. */
  acceptResponse(transaction:SyncTransaction,owner:OwnerDescriptor,principal:string,interaction:PermissionInteraction,optionId:string):void;
  acceptInputResponse?(transaction:SyncTransaction,owner:OwnerDescriptor,principal:string,interaction:StructuredInput,submission:InputSubmission):void;
  /** Explicit shutdown joins initialization and group cleanup; no lifetime HTTP lease. */
  shutdown():Promise<void>;
}
