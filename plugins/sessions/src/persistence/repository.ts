import { sql, type SQL } from 'drizzle-orm';
import { sqliteTable, text, SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { repositoryNamespace } from '@aork/sdk/server';
import type { OwnerRepository, RepositoryDeclaration, SyncTransaction, ReadSnapshot } from '@aork/sdk/server';
import type {NativeHistoryEntry} from '@aork/contracts/recovery';
import type { PlanEntry } from '@aork/contracts/session';
import type { Reconciliation } from '@aork/contracts/reconciliation';
import type { PromptContent } from '@aork/contracts/input';
import { sessionSchema, handoffRecordSchema } from '@aork/contracts/session';
import type { RuntimeRun } from '@aork/contracts/runtime';
import type { Session, SessionHandoff, Turn, SessionTimeline } from '@aork/contracts/session';
const namespace = repositoryNamespace('sessions');
const sessions = sqliteTable(`${namespace}sessions`, { id: text('id').primaryKey(), principal: text('principal').notNull(), record: text('record').notNull() });
const dialect = new SQLiteSyncDialect(); const p = (key: string) => sql.placeholder(key);
const statement = (query: SQL, mode: 'read' | 'write') => ({ sql: dialect.sqlToQuery(query).sql, mode });
export const persistence: RepositoryDeclaration = {
  namespace, migrations: [{ version: 1, statements: [
    `CREATE TABLE ${namespace}sessions (id TEXT PRIMARY KEY, principal TEXT NOT NULL, record TEXT NOT NULL)`,
    `CREATE INDEX ${namespace}principal ON ${namespace}sessions(principal)`,
  ] },{version:2,statements:[`CREATE TABLE ${namespace}runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, record TEXT NOT NULL)`]}, {version:3,statements:[
    `CREATE TABLE ${namespace}turns (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, record TEXT NOT NULL)`,
    `CREATE TABLE ${namespace}messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, record TEXT NOT NULL)`,
    `CREATE TABLE ${namespace}tools (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, record TEXT NOT NULL)`,
    `CREATE TABLE ${namespace}paused (session_id TEXT PRIMARY KEY)`,
  ]},{version:4,statements:[`CREATE TABLE ${namespace}inputs (id TEXT PRIMARY KEY, record TEXT NOT NULL)`]},{version:5,statements:[`CREATE TABLE ${namespace}reconciliation (run_id TEXT PRIMARY KEY, record TEXT NOT NULL)`]},{version:6,statements:[`CREATE TABLE ${namespace}replies (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, message_count INTEGER NOT NULL)`]},{version:7,statements:[`CREATE TABLE ${namespace}native_entries (generation TEXT NOT NULL, sequence INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY(generation,sequence))`,`CREATE TABLE ${namespace}native_active (session_id TEXT PRIMARY KEY, generation TEXT NOT NULL, source_run_id TEXT NOT NULL)`]},{version:8,statements:[
    `CREATE TABLE ${namespace}handoffs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, source_session_id TEXT NOT NULL, record TEXT NOT NULL)`,
    `CREATE INDEX ${namespace}handoff_source ON ${namespace}handoffs(source_session_id)`,
  ]},{version:9,statements:[`CREATE TABLE ${namespace}plan (session_id TEXT PRIMARY KEY, record TEXT NOT NULL)`]}], statements: {
    nextOrder:{sql:`SELECT coalesce(max(json_extract(record,'$.order')),-1) AS ordinal FROM (SELECT record FROM ${namespace}messages WHERE session_id=? UNION ALL SELECT record FROM ${namespace}tools WHERE session_id=?)`,mode:'read'},
    plan:{sql:`SELECT record FROM ${namespace}plan WHERE session_id=?`,mode:'read'},
    tool:{sql:`SELECT record FROM ${namespace}tools WHERE id=?`,mode:'read'},
    putPlan:{sql:`INSERT OR REPLACE INTO ${namespace}plan (session_id,record) VALUES (?,?)`,mode:'write'},
    nativeActive:{sql:`SELECT generation,source_run_id AS sourceRunId FROM ${namespace}native_active WHERE session_id=?`,mode:'read'},
    nativeEntries:{sql:`SELECT record FROM ${namespace}native_entries WHERE generation=? AND sequence>=? ORDER BY sequence LIMIT 25`,mode:'read'},
    insertNative:{sql:`INSERT INTO ${namespace}native_entries (generation,sequence,record) VALUES (?,?,?)`,mode:'write'},
    activateNative:{sql:`INSERT OR REPLACE INTO ${namespace}native_active (session_id,generation,source_run_id) VALUES (?,?,?)`,mode:'write'},
    insertReply:{sql:`INSERT INTO ${namespace}replies (id,session_id,message_count) VALUES (?,?,?)`,mode:'write'},
    replies:{sql:`SELECT id, message_count FROM ${namespace}replies WHERE session_id=? ORDER BY rowid`,mode:'read'},
    replyMessages:{sql:`SELECT record FROM ${namespace}messages WHERE session_id=? AND json_extract(record,'$.turnId')=? AND json_extract(record,'$.role')='agent' AND json_extract(record,'$.sequence')>? ORDER BY json_extract(record,'$.sequence') LIMIT 51`,mode:'read'},
    agentMessageCount:{sql:`SELECT count(*) AS count FROM ${namespace}messages WHERE session_id=? AND json_extract(record,'$.turnId')=? AND json_extract(record,'$.role')='agent'`,mode:'read'},
    allSessions:{sql:`SELECT principal, record FROM ${namespace}sessions ORDER BY rowid`,mode:'read'},

    input:{sql:`SELECT record FROM ${namespace}inputs WHERE id=?`,mode:'read'},
    insertInput:{sql:`INSERT INTO ${namespace}inputs (id,record) VALUES (?,?)`,mode:'write'},

    turns:{sql:`SELECT rowid AS ordinal,record FROM ${namespace}turns ORDER BY rowid`,mode:'read'},
    turn:{sql:`SELECT rowid AS ordinal,record FROM ${namespace}turns WHERE id=?`,mode:'read'},
    insertTurn:{sql:`INSERT INTO ${namespace}turns (id,session_id,record) VALUES (?,?,?)`,mode:'write'},
    dispatchTurn:{sql:`UPDATE ${namespace}turns SET record=? WHERE id=? AND json_extract(record,'$.state') IN ('accepted','queued')`,mode:'write'},
    message:{sql:`SELECT record FROM ${namespace}messages WHERE id=?`,mode:'read'},
    resume:{sql:`DELETE FROM ${namespace}paused WHERE session_id=?`,mode:'write'},
    updateTurn:{sql:`UPDATE ${namespace}turns SET record=? WHERE id=?`,mode:'write'},
    messages:{sql:`SELECT record FROM ${namespace}messages WHERE session_id=? ORDER BY rowid DESC LIMIT 1000`,mode:'read'},
    tools:{sql:`SELECT record FROM ${namespace}tools WHERE session_id=? ORDER BY rowid DESC LIMIT 200`,mode:'read'},
    insertMessage:{sql:`INSERT INTO ${namespace}messages (id,session_id,record) VALUES (?,?,?)`,mode:'write'},
    putTool:{sql:`INSERT OR REPLACE INTO ${namespace}tools (id,session_id,record) VALUES (?,?,?)`,mode:'write'},
    paused:{sql:`SELECT session_id FROM ${namespace}paused WHERE session_id=?`,mode:'read'},
    pause:{sql:`INSERT OR IGNORE INTO ${namespace}paused (session_id) VALUES (?)`,mode:'write'},
    runs:{sql:`SELECT record FROM ${namespace}runs ORDER BY rowid`,mode:'read'},
    run:{sql:`SELECT record FROM ${namespace}runs WHERE id=?`,mode:'read'},
    insertRun:{sql:`INSERT INTO ${namespace}runs (id,session_id,record) VALUES (?,?,?)`,mode:'write'},
    updateRun:{sql:`UPDATE ${namespace}runs SET record=? WHERE id=?`,mode:'write'},
    list: statement(sql`SELECT record FROM ${sessions} WHERE principal = ${p('principal')} ORDER BY rowid`, 'read'),
    get: statement(sql`SELECT principal,record FROM ${sessions} WHERE id = ${p('id')}`, 'read'),
    insert: statement(sql`INSERT INTO ${sessions} (id,principal,record) VALUES (${p('id')},${p('principal')},${p('record')})`, 'write'),
    update: statement(sql`UPDATE ${sessions} SET record = ${p('record')} WHERE id = ${p('id')}`, 'write'),
    reconciliation:{sql:`SELECT record FROM ${namespace}reconciliation WHERE run_id=?`,mode:'read'},
    putReconciliation:{sql:`INSERT OR REPLACE INTO ${namespace}reconciliation (run_id,record) VALUES (?,?)`,mode:'write'},
    handoff:{sql:`SELECT record FROM ${namespace}handoffs WHERE session_id=?`,mode:'read'},
    handoffsBySource:{sql:`SELECT record FROM ${namespace}handoffs WHERE source_session_id=? ORDER BY rowid DESC LIMIT 10`,mode:'read'},
    insertHandoff:{sql:`INSERT INTO ${namespace}handoffs (id,session_id,source_session_id,record) VALUES (?,?,?,?)`,mode:'write'},
    updateHandoff:{sql:`UPDATE ${namespace}handoffs SET record=? WHERE session_id=?`,mode:'write'},
  },
};
function readTurn(row:{ordinal:number;record:string}):Turn { const value=JSON.parse(row.record);return {...value,state:value.state==='accepted'?'queued':value.state,acceptanceOrder:value.acceptanceOrder??row.ordinal}; }
export function sessionRepository(binding: OwnerRepository) {
  return {
    /** Arrival order shared by messages and tool reports of one Session: each new record takes the next value. */
    nextOrder:(id:string,tx:SyncTransaction)=>binding.all<{ordinal:number}>('nextOrder',[id,id],tx)[0]!.ordinal+1,
    tool:(id:string,tx?:SyncTransaction|ReadSnapshot)=>{const row=binding.all<{record:string}>('tool',[id],tx)[0];return row?JSON.parse(row.record) as SessionTimeline['tools'][number]:undefined;},
    plan:(id:string,tx?:SyncTransaction|ReadSnapshot)=>{const row=binding.all<{record:string}>('plan',[id],tx)[0];return row?JSON.parse(row.record) as PlanEntry[]:undefined;},
    putPlan(tx:SyncTransaction,id:string,entries:PlanEntry[]){binding.run(tx,'putPlan',[id,JSON.stringify(entries)]);},
    allSessions:()=>binding.all<{principal:string;record:string}>('allSessions').map(row=>({principal:row.principal,session:sessionSchema.parse(JSON.parse(row.record))})),
    nativeActive:(id:string,tx?:SyncTransaction|ReadSnapshot)=>binding.all<{generation:string;sourceRunId:string}>('nativeActive',[id],tx)[0],
    nativeEntries:(generation:string,after:number,tx?:SyncTransaction|ReadSnapshot)=>binding.all<{record:string}>('nativeEntries',[generation,after],tx).map(row=>JSON.parse(row.record) as NativeHistoryEntry),
    insertNative(tx:SyncTransaction,generation:string,sequence:number,entry:NativeHistoryEntry){binding.run(tx,'insertNative',[generation,sequence,JSON.stringify(entry)]);},
    activateNative(tx:SyncTransaction,sessionId:string,generation:string,sourceRunId:string){binding.run(tx,'activateNative',[sessionId,generation,sourceRunId]);},

    replyMessages(sessionId:string,turnId:string,after:number,tx?:SyncTransaction|ReadSnapshot){return binding.all<{record:string}>('replyMessages',[sessionId,turnId,after],tx).map(row=>JSON.parse(row.record) as SessionTimeline['messages'][number]);},
    agentMessageCount(sessionId:string,turnId:string,tx?:SyncTransaction|ReadSnapshot){return binding.all<{count:number}>('agentMessageCount',[sessionId,turnId],tx)[0]!.count;},
    insertReply(tx:SyncTransaction,sessionId:string,turnId:string,count:number){binding.run(tx,'insertReply',[turnId,sessionId,count]);},
    replies(sessionId:string,tx?:SyncTransaction|ReadSnapshot){return binding.all<{id:string;message_count:number}>('replies',[sessionId],tx);},

    reconciliation(id:string,tx?:SyncTransaction|ReadSnapshot){const row=binding.all<{record:string}>('reconciliation',[id],tx)[0];return row?JSON.parse(row.record) as Reconciliation:undefined;},
    putReconciliation(tx:SyncTransaction,value:Reconciliation){binding.run(tx,'putReconciliation',[value.runId,JSON.stringify(value)]);},
    handoff:(sessionId:string,tx?:SyncTransaction|ReadSnapshot)=>{const row=binding.all<{record:string}>('handoff',[sessionId],tx)[0];return row?handoffRecordSchema.parse(JSON.parse(row.record)):undefined;},
    handoffsBySource:(sourceSessionId:string,tx?:SyncTransaction|ReadSnapshot)=>binding.all<{record:string}>('handoffsBySource',[sourceSessionId],tx).map(row=>handoffRecordSchema.parse(JSON.parse(row.record))),
    insertHandoff(tx:SyncTransaction,value:SessionHandoff){binding.run(tx,'insertHandoff',[value.id,value.sessionId,value.sourceSessionId,JSON.stringify(value)]);},
    updateHandoff(tx:SyncTransaction,value:SessionHandoff){binding.run(tx,'updateHandoff',[JSON.stringify(value),value.sessionId]);},
    input:(id:string,tx?:SyncTransaction|ReadSnapshot)=>{const row=binding.all<{record:string}>('input',[id],tx)[0];return row?JSON.parse(row.record) as PromptContent[]:undefined;},
    insertInput(tx:SyncTransaction,id:string,content:PromptContent[]){binding.run(tx,'insertInput',[id,JSON.stringify(content)]);},

    dispatchTurn(tx:SyncTransaction,turn:Turn){return binding.run(tx,'dispatchTurn',[JSON.stringify(turn),turn.id]).changes===1;},
    message(id:string,tx?:SyncTransaction|ReadSnapshot){const row=binding.all<{record:string}>('message',[id],tx)[0];return row?JSON.parse(row.record) as SessionTimeline['messages'][number]:undefined;},
    resume(tx:SyncTransaction,id:string){binding.run(tx,'resume',[id]);},
    turns:(tx?:SyncTransaction|ReadSnapshot)=>binding.all<{ordinal:number;record:string}>('turns',[],tx).map(readTurn),
    turn(id:string,tx?:SyncTransaction|ReadSnapshot){const row=binding.all<{ordinal:number;record:string}>('turn',[id],tx)[0];return row?readTurn(row):undefined;},
    insertTurn(tx:SyncTransaction,turn:Turn){binding.run(tx,'insertTurn',[turn.id,turn.sessionId,JSON.stringify(turn)]);},
    updateTurn(tx:SyncTransaction,turn:Turn){binding.run(tx,'updateTurn',[JSON.stringify(turn),turn.id]);},
    messages:(id:string,tx?:SyncTransaction|ReadSnapshot)=>binding.all<{record:string}>('messages',[id],tx).reverse().map(row=>JSON.parse(row.record) as SessionTimeline['messages'][number]),
    tools:(id:string,tx?:SyncTransaction|ReadSnapshot)=>binding.all<{record:string}>('tools',[id],tx).reverse().map(row=>JSON.parse(row.record) as SessionTimeline['tools'][number]),
    insertMessage(tx:SyncTransaction,sessionId:string,message:SessionTimeline['messages'][number]){binding.run(tx,'insertMessage',[message.id,sessionId,JSON.stringify(message)]);},
    putTool(tx:SyncTransaction,sessionId:string,tool:SessionTimeline['tools'][number]){binding.run(tx,'putTool',[`${tool.turnId}:${tool.toolCallId}`,sessionId,JSON.stringify(tool)]);},
    paused:(id:string,tx?:SyncTransaction|ReadSnapshot)=>binding.all('paused',[id],tx).length>0,
    pause(tx:SyncTransaction,id:string){binding.run(tx,'pause',[id]);},
    runs:(tx?:SyncTransaction|ReadSnapshot)=>binding.all<{record:string}>('runs',[],tx).map(row=>JSON.parse(row.record) as RuntimeRun),
    run(id:string,tx?:SyncTransaction|ReadSnapshot){const row=binding.all<{record:string}>('run',[id],tx)[0];return row?JSON.parse(row.record) as RuntimeRun:undefined;},
    insertRun(tx:SyncTransaction,run:RuntimeRun){binding.run(tx,'insertRun',[run.runId,run.sessionId,JSON.stringify(run)]);},
    updateRun(tx:SyncTransaction,run:RuntimeRun){binding.run(tx,'updateRun',[JSON.stringify(run),run.runId]);},
    list: (principal: string,tx?:SyncTransaction|ReadSnapshot) => binding.all<{ record: string }>('list', [principal],tx).map(row => sessionSchema.parse(JSON.parse(row.record))),
    get(id: string, tx?: SyncTransaction|ReadSnapshot) { const row = binding.all<{ principal: string; record: string }>('get', [id], tx)[0]; return row ? { principal: row.principal, session: sessionSchema.parse(JSON.parse(row.record)) } : undefined; },
    insert(tx: SyncTransaction, principal: string, session: Session) { binding.run(tx, 'insert', [session.id, principal, JSON.stringify(session)]); },
    update(tx: SyncTransaction, session: Session) { binding.run(tx, 'update', [JSON.stringify(session), session.id]); },
  };
}
