import type { OwnerRepository, RepositoryDeclaration, SyncTransaction } from '@aork/sdk/server';
import type { PromptContent, NegotiatedInput } from '@aork/contracts/input';
import type { PermissionInteraction } from '@aork/contracts/interaction';
import type { StructuredInput, InputSubmission } from '@aork/contracts/structured-input';
import type { ExecutionWriterSnapshot } from '@aork/contracts/reconciliation';
import type { RunLaunch, SteerInput } from '@aork/contracts/runtime';
export interface WriterCoverage { version:1; policy:'posix-group'; runner:{pluginId:string;version:string}; registeredWork:'none'|'unsettled'|'settled'; participantRequired:boolean; participant?:ExecutionWriterSnapshot }
export interface Operation {
  launch: Omit<RunLaunch, 'claim'>;
  state: 'pending' | 'attempting' | 'ready' | 'stopping' | 'stopped' | 'unknown';
  /** Resumes an earlier stopped Run. The Runtime alone reads the native session ID. */
  resume?: { sourceRunId: string; nativeSessionId: string };
  attempt?: 'spawn' | 'initialize' | 'authenticate' | 'session.new' | 'session.load' | 'session.resume' | 'session.fork' | 'stop';
  interruption?: { state: Operation['state']; attempt?: Operation['attempt'] };
  writers?: WriterCoverage;
  stopRequested: boolean;
  processIdentity?: Readonly<{ pid: number; group: number }>;
  /** The launch-resolved Claude configuration directory, private to the Runtime repository. */
  workflowConfigDirectory?: string;
}
export interface PromptOperation {
  turnId:string;runId:string;generation:number;text:string;content?:PromptContent[];configurationRevision?:number|undefined;configuration?:NegotiatedInput|undefined;
  hostEpoch:string;state:'pending'|'attempting'|'running'|'terminal';progress:boolean;cancelRequested:boolean;
  /** At most one outstanding guide per prompt, fenced by its Run generation and Host epoch. */
  steer?: Pick<SteerInput, 'guideId' | 'content'> & { state:'pending'|'attempting' };
  settledGuideIds?: string[];
}
export interface ResponseOperation {interaction:PermissionInteraction|StructuredInput;optionId?:string;submission?:InputSubmission;state:'pending'|'attempting'|'terminal'}
export const persistence:RepositoryDeclaration={namespace:'plugin_runtime_hacp__',migrations:[{version:1,statements:['CREATE TABLE plugin_runtime_hacp__operations (run_id TEXT PRIMARY KEY, record TEXT NOT NULL)']},{version:2,statements:['CREATE TABLE plugin_runtime_hacp__prompts (turn_id TEXT PRIMARY KEY, record TEXT NOT NULL)']},{version:3,statements:['CREATE TABLE plugin_runtime_hacp__responses (interaction_id TEXT PRIMARY KEY, record TEXT NOT NULL)']}],statements:{
  responses:{sql:'SELECT record FROM plugin_runtime_hacp__responses ORDER BY rowid',mode:'read'},
  putResponse:{sql:'INSERT OR REPLACE INTO plugin_runtime_hacp__responses (interaction_id,record) VALUES (?,?)',mode:'write'},
  prompts:{sql:'SELECT record FROM plugin_runtime_hacp__prompts ORDER BY rowid',mode:'read'},
  prompt:{sql:'SELECT record FROM plugin_runtime_hacp__prompts WHERE turn_id=?',mode:'read'},
  insertPrompt:{sql:'INSERT INTO plugin_runtime_hacp__prompts (turn_id,record) VALUES (?,?)',mode:'write'},
  updatePrompt:{sql:'UPDATE plugin_runtime_hacp__prompts SET record=? WHERE turn_id=?',mode:'write'},
  active:{sql:"SELECT record FROM plugin_runtime_hacp__operations WHERE json_extract(record, '$.state') NOT IN ('stopped','unknown') ORDER BY rowid",mode:'read'},
  list:{sql:'SELECT record FROM plugin_runtime_hacp__operations ORDER BY rowid',mode:'read'},
  get:{sql:'SELECT record FROM plugin_runtime_hacp__operations WHERE run_id=?',mode:'read'},
  insert:{sql:'INSERT INTO plugin_runtime_hacp__operations (run_id,record) VALUES (?,?)',mode:'write'},
  update:{sql:'UPDATE plugin_runtime_hacp__operations SET record=? WHERE run_id=?',mode:'write'},
}};
export function operationRepository(binding:OwnerRepository){return {
  responses:(tx?:SyncTransaction)=>binding.all<{record:string}>('responses',[],tx).map(row=>JSON.parse(row.record) as ResponseOperation),
  putResponse(tx:SyncTransaction,record:ResponseOperation){binding.run(tx,'putResponse',[record.interaction.id,JSON.stringify(record)]);},
  prompts:(tx?:SyncTransaction)=>binding.all<{record:string}>('prompts',[],tx).map(row=>JSON.parse(row.record) as PromptOperation),
  prompt:(id:string,tx?:SyncTransaction)=>{const row=binding.all<{record:string}>('prompt',[id],tx)[0];return row?JSON.parse(row.record) as PromptOperation:undefined;},
  insertPrompt(tx:SyncTransaction,record:PromptOperation){binding.run(tx,'insertPrompt',[record.turnId,JSON.stringify(record)]);},
  updatePrompt(tx:SyncTransaction,record:PromptOperation){binding.run(tx,'updatePrompt',[JSON.stringify(record),record.turnId]);},
  active:(tx?:SyncTransaction)=>binding.all<{record:string}>('active',[],tx).map(row=>JSON.parse(row.record) as Operation),
  list:(tx?:SyncTransaction)=>binding.all<{record:string}>('list',[],tx).map(row=>JSON.parse(row.record) as Operation),
  get:(runId:string,tx?:SyncTransaction)=>{const row=binding.all<{record:string}>('get',[runId],tx)[0];return row?JSON.parse(row.record) as Operation:undefined;},
  insert(tx:SyncTransaction,record:Operation){binding.run(tx,'insert',[record.launch.run.runId,JSON.stringify(record)]);},
  update(tx:SyncTransaction,record:Operation){binding.run(tx,'update',[JSON.stringify(record),record.launch.run.runId]);},
};}
