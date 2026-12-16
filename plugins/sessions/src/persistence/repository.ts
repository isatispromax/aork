import { sql, type SQL } from 'drizzle-orm';
import { sqliteTable, text, SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { repositoryNamespace } from '@aork/sdk/server';
import type { OwnerRepository, RepositoryDeclaration, SyncTransaction, ReadSnapshot } from '@aork/sdk/server';
import type { PlanEntry } from '@aork/contracts/session';
import type { Reconciliation } from '@aork/contracts/reconciliation';
import type { PromptContent } from '@aork/contracts/input';
import { BACKGROUND_TASKS_LIMIT, sessionSchema, handoffRecordSchema, compareTurnOrder } from '@aork/contracts/session';
import type { RuntimeRun } from '@aork/contracts/runtime';
import type { BackgroundTaskIndex, BackgroundTasks, Session, SessionHandoff, Turn, SessionTimeline } from '@aork/contracts/session';
const namespace = repositoryNamespace('sessions');
const replyLimit = 8000;
const sessions = sqliteTable(`${namespace}sessions`, { id: text('id').primaryKey(), principal: text('principal').notNull(), record: text('record').notNull() });
const dialect = new SQLiteSyncDialect(); const p = (key: string) => sql.placeholder(key);
const statement = (query: SQL, mode: 'read' | 'write') => ({ sql: dialect.sqlToQuery(query).sql, mode });
const reportKind = `json_extract(report.record,'$.detail.kind')`;
const toolStatus = `json_extract(report.record,'$.status')`;
const taskStatus = `json_extract(report.record,'$.detail.status')`;
const legacyWorkflowLaunch = `json_extract(report.record,'$.text') GLOB 'Workflow launched in background. Task ID: ?*'`;
const backgroundReport = `(
  (${reportKind} IN ('subagent','bash') AND json_type(report.record,'$.detail.background')='true')
  OR (${reportKind}='workflow' AND json_extract(report.record,'$.detail.taskId')<>'')
  OR (${legacyWorkflowLaunch} AND (
    ${reportKind}='workflow' OR (${reportKind} IS NULL
      AND lower(coalesce(json_extract(report.record,'$.name'),json_extract(report.record,'$.title')))='workflow')
  ))
)`;
const taskOrigin = `FROM ${namespace}tools AS report
  JOIN ${namespace}turns AS turn ON (turn.id=json_extract(report.record,'$.turnId') AND turn.session_id=report.session_id)
  LEFT JOIN ${namespace}runs AS run ON (run.id=json_extract(turn.record,'$.runId') AND run.session_id=report.session_id)`;
const matchingRun = `json_extract(run.record,'$.generation')=json_extract(turn.record,'$.generation')`;
const runState = `json_extract(run.record,'$.state')`;
const liveTurn = `json_extract(turn.record,'$.state') IN ('dispatching','running','cancelling')`;
const trackingAvailable = `json_type(report.record,'$.detail.trackingUnavailable') IS NOT 'true'`;
export const persistence: RepositoryDeclaration = {
  // Migration 7 created the native-history tables of the retired explicit recovery. Nothing reads or
  // writes them now, but its statements stay declared unchanged: rewriting them would make every
  // existing data directory fail its checksum check, for the sake of two unused tables.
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
    turnsOf: { sql: `SELECT rowid AS ordinal, record FROM ${namespace}turns WHERE session_id=? ORDER BY rowid`, mode: 'read' },
    latestTurn: { sql: `SELECT rowid AS ordinal, record FROM ${namespace}turns WHERE session_id=?
      AND (? OR json_extract(record,'$.state')<>'removed') ORDER BY rowid DESC LIMIT 1`, mode: 'read' },
    latestRun: { sql: `SELECT record FROM ${namespace}runs WHERE session_id=? ORDER BY rowid DESC LIMIT 1`, mode: 'read' },
    backgroundWork: { sql: `SELECT 1 ${taskOrigin}
      WHERE report.session_id=? AND run.id=? AND ${backgroundReport}
        AND coalesce(${taskStatus},${toolStatus},'unknown') NOT IN ('completed','cancelled','failed')
      LIMIT 1`, mode: 'read' },
    // Count newer characters in one pass over this Turn. Fetch text only for the tail,
    // without re-scanning thousands of thought chunks for each page of a live reply.
    replyTail: { sql: `SELECT json_extract(message.record,'$.text') AS part FROM (
      SELECT rowid AS ordinal, sum(length(json_extract(record,'$.text'))) OVER
        (ORDER BY rowid DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS newer
      FROM ${namespace}messages WHERE session_id=? AND id>=? AND id<? AND json_extract(record,'$.role')='agent'
    ) AS tail JOIN ${namespace}messages AS message ON (message.rowid=tail.ordinal)
    WHERE coalesce(newer,0)<? ORDER BY tail.ordinal`, mode: 'read' },
    copyForkMessages: { sql: `INSERT INTO ${namespace}messages (id,session_id,record)
      SELECT new_turn || substr(id, length(old_turn) + 1), ?,
        json_set(record, '$.id', new_turn || substr(id, length(old_turn) + 1), '$.turnId', new_turn)
      FROM (SELECT id, record, rowid AS ordinal, json_extract(record, '$.turnId') AS old_turn,
        json_extract(?, '$."' || json_extract(record, '$.turnId') || '"') AS new_turn FROM ${namespace}messages WHERE session_id=?)
      WHERE new_turn IS NOT NULL ORDER BY ordinal`, mode: 'write' },
    copyForkTools: { sql: `INSERT INTO ${namespace}tools (id,session_id,record)
      SELECT new_turn || ':' || json_extract(record, '$.toolCallId'), ?, json_set(record, '$.turnId', new_turn)
      FROM (SELECT record, rowid AS ordinal, json_extract(?, '$."' || json_extract(record, '$.turnId') || '"') AS new_turn
        FROM ${namespace}tools WHERE session_id=?)
      WHERE new_turn IS NOT NULL ORDER BY ordinal`, mode: 'write' },
    copyForkReplies: { sql: `INSERT INTO ${namespace}replies (id,session_id,message_count)
      SELECT new_turn, ?, message_count
      FROM (SELECT message_count, rowid AS ordinal, json_extract(?, '$."' || id || '"') AS new_turn
        FROM ${namespace}replies WHERE session_id=?)
      WHERE new_turn IS NOT NULL ORDER BY ordinal`, mode: 'write' },
    forkTranscript: { sql: `SELECT message.record FROM ${namespace}messages AS message
      WHERE message.session_id=? AND EXISTS (
        SELECT id FROM ${namespace}turns WHERE id=json_extract(message.record,'$.turnId') AND json_extract(record,'$.state')='completed')
        AND json_extract(message.record,'$.role') IN ('user','agent')
        AND coalesce(json_extract(message.record,'$.guide'),'injected')='injected'
      ORDER BY message.rowid DESC LIMIT 301`, mode: 'read' },
    nextOrder:{sql:`SELECT coalesce(max(json_extract(record,'$.order')),-1) AS ordinal FROM (SELECT record FROM ${namespace}messages WHERE session_id=? UNION ALL SELECT record FROM ${namespace}tools WHERE session_id=?)`,mode:'read'},
    plan:{sql:`SELECT record FROM ${namespace}plan WHERE session_id=?`,mode:'read'},
    tool:{sql:`SELECT record FROM ${namespace}tools WHERE id=?`,mode:'read'},
    putPlan:{sql:`INSERT OR REPLACE INTO ${namespace}plan (session_id,record) VALUES (?,?)`,mode:'write'},
    insertReply:{sql:`INSERT INTO ${namespace}replies (id,session_id,message_count) VALUES (?,?,?)`,mode:'write'},
    replies:{sql:`SELECT id, message_count FROM ${namespace}replies WHERE session_id=? ORDER BY rowid`,mode:'read'},
    latestLiveReply: { sql: `SELECT reply.id FROM ${namespace}replies AS reply JOIN ${namespace}turns AS turn USING (id)
      WHERE reply.session_id = ? AND json_extract(turn.record, '$.inherited') IS NOT 1 ORDER BY reply.rowid DESC LIMIT 1`, mode: 'read' },
    replyMessages:{sql:`SELECT record FROM ${namespace}messages WHERE session_id=? AND json_extract(record,'$.turnId')=? AND json_extract(record,'$.role')='agent' AND json_extract(record,'$.sequence')>? ORDER BY json_extract(record,'$.sequence') LIMIT 51`,mode:'read'},
    agentMessageCount:{sql:`SELECT count(*) AS count FROM ${namespace}messages WHERE session_id=? AND json_extract(record,'$.turnId')=? AND json_extract(record,'$.role')='agent'`,mode:'read'},
    workspaceSessions: { sql: `SELECT id FROM ${namespace}sessions WHERE json_extract(record,'$.workspaceId')=? LIMIT 2`, mode: 'read' },
    allSessions:{sql:`SELECT principal, record FROM ${namespace}sessions ORDER BY rowid`,mode:'read'},

    input:{sql:`SELECT record FROM ${namespace}inputs WHERE id=?`,mode:'read'},
    insertInput:{sql:`INSERT INTO ${namespace}inputs (id,record) VALUES (?,?)`,mode:'write'},
    updateInput: { sql: `UPDATE ${namespace}inputs SET record=? WHERE id=?`, mode: 'write' },
    deleteGuideInput: { sql: `DELETE FROM ${namespace}inputs WHERE id=?`, mode: 'write' },
    updateMessage: { sql: `UPDATE ${namespace}messages SET id=?, record=? WHERE id=?`, mode: 'write' },
    // Queued inputs can change position. Carried History must reflect delivery order.
    dispatchMessage: { sql: `INSERT OR REPLACE INTO ${namespace}messages (id,session_id,record)
      SELECT id,session_id,record FROM ${namespace}messages WHERE id=?`, mode: 'write' },

    turns:{sql:`SELECT rowid AS ordinal,record FROM ${namespace}turns ORDER BY rowid`,mode:'read'},
    turn:{sql:`SELECT rowid AS ordinal,record FROM ${namespace}turns WHERE id=?`,mode:'read'},
    insertTurn:{sql:`INSERT INTO ${namespace}turns (id,session_id,record) VALUES (?,?,?)`,mode:'write'},
    dispatchTurn:{sql:`UPDATE ${namespace}turns SET record=? WHERE id=? AND json_extract(record,'$.state') IN ('accepted','queued')`,mode:'write'},
    message:{sql:`SELECT record FROM ${namespace}messages WHERE id=?`,mode:'read'},
    resume:{sql:`DELETE FROM ${namespace}paused WHERE session_id=?`,mode:'write'},
    updateTurn:{sql:`UPDATE ${namespace}turns SET record=? WHERE id=?`,mode:'write'},
    messages:{sql:`SELECT record FROM ${namespace}messages WHERE session_id=? ORDER BY rowid DESC LIMIT 1000`,mode:'read'},
    tools:{sql:`SELECT record FROM ${namespace}tools WHERE session_id=? ORDER BY rowid DESC LIMIT 200`,mode:'read'},
    backgroundTasks: { sql: `SELECT report.record AS tool, turn.record, turn.rowid AS ordinal
      ${taskOrigin}
      WHERE report.session_id=? AND ${backgroundReport}
      ORDER BY CASE WHEN json_extract(turn.record,'$.inherited') IS NOT 1
        AND ${matchingRun} AND ${runState} IN ('ready','stopping')
        AND (${trackingAvailable} OR ${liveTurn})
        AND coalesce(${taskStatus},${toolStatus}) IN ('pending','in_progress','running','paused')
        THEN 0 ELSE 1 END,
        turn.rowid DESC, json_extract(report.record,'$.order') DESC, report.rowid DESC
      LIMIT ${BACKGROUND_TASKS_LIMIT + 1}`, mode: 'read' },
    backgroundTaskIndex: { sql: `SELECT
      session.id AS sessionId,
      json_extract(session.record,'$.workspaceId') AS workspaceId,
      json_extract(session.record,'$.name') AS sessionName,
      turn.id AS turnId,
      json_extract(report.record,'$.toolCallId') AS toolCallId,
      CASE WHEN ${reportKind} IN ('subagent','bash') THEN ${reportKind} ELSE 'workflow' END AS kind,
      substr(CASE WHEN ${reportKind}='subagent' THEN coalesce(
        nullif(trim(json_extract(report.record,'$.detail.description')),''),
        nullif(trim(json_extract(report.record,'$.detail.name')),''), '子代理')
        WHEN ${reportKind}='bash' THEN coalesce(
          nullif(trim(json_extract(report.record,'$.detail.description')),''),
          nullif(trim(json_extract(report.record,'$.title')),''), '后台终端')
        ELSE coalesce(nullif(trim(json_extract(report.record,'$.detail.name')),''),
          CASE WHEN lower(trim(json_extract(report.record,'$.title'))) <> 'workflow'
            THEN nullif(trim(json_extract(report.record,'$.title')),'') END,
          nullif(trim(json_extract(report.record,'$.detail.description')),''), '工作流')
        END, 1, 160) AS title,
      CASE WHEN ${reportKind}='subagent' THEN CASE
        WHEN ${toolStatus} IN ('completed','failed') THEN ${toolStatus}
        WHEN ${liveTurn} OR (${matchingRun} AND ${runState}='ready' AND ${trackingAvailable})
          THEN CASE WHEN ${toolStatus}='pending' THEN 'pending' ELSE 'running' END
        ELSE 'unknown' END
      WHEN ${reportKind}='bash' THEN CASE
        WHEN ${taskStatus} IN ('completed','failed','cancelled') THEN ${taskStatus}
        WHEN ${matchingRun} AND ${runState} IN ('ready','stopping') AND ${taskStatus} IN ('pending','in_progress')
          THEN CASE WHEN ${taskStatus}='pending' THEN 'pending' ELSE 'running' END
        ELSE 'unknown' END
      ELSE CASE
        WHEN ${taskStatus} IN ('completed','failed','cancelled') THEN ${taskStatus}
        WHEN ${matchingRun} AND ${runState} IN ('ready','stopping') AND ${taskStatus} IN ('running','paused') THEN ${taskStatus}
        WHEN ${taskStatus} IN ('running','paused') THEN 'unknown'
        WHEN ${toolStatus}='failed' THEN 'failed'
        WHEN ${legacyWorkflowLaunch} THEN 'unknown'
        WHEN ${toolStatus}='completed' THEN 'completed'
        WHEN ${liveTurn} THEN CASE WHEN ${toolStatus}='pending' THEN 'pending' ELSE 'running' END
        ELSE 'unknown' END END AS status,
      count(*) OVER () AS count
      ${taskOrigin}
      JOIN ${namespace}sessions AS session ON (session.id=report.session_id)
      WHERE session.principal=? AND json_extract(session.record,'$.status')='open'
        AND json_extract(turn.record,'$.inherited') IS NOT 1 AND ${backgroundReport}
      ORDER BY (status IN ('pending','running','paused')) DESC, report.rowid DESC
      LIMIT ${BACKGROUND_TASKS_LIMIT}`, mode: 'read' },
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
    deleteSession: { sql: `DELETE FROM ${namespace}sessions WHERE id=?`, mode: 'write' },
    deleteInputs: { sql: `DELETE FROM ${namespace}inputs WHERE id IN (SELECT id FROM ${namespace}turns WHERE session_id=?)`, mode: 'write' },
    deleteReconciliation: { sql: `DELETE FROM ${namespace}reconciliation WHERE run_id IN (SELECT id FROM ${namespace}runs WHERE session_id=?)`, mode: 'write' },
    deleteNativeEntries: { sql: `DELETE FROM ${namespace}native_entries WHERE generation IN (
      SELECT id FROM ${namespace}runs WHERE session_id=? UNION SELECT generation FROM ${namespace}native_active WHERE session_id=?)`, mode: 'write' },
    deleteNativeActive: { sql: `DELETE FROM ${namespace}native_active WHERE session_id=?`, mode: 'write' },
    deleteRuns: { sql: `DELETE FROM ${namespace}runs WHERE session_id=?`, mode: 'write' },
    deleteTurns: { sql: `DELETE FROM ${namespace}turns WHERE session_id=?`, mode: 'write' },
    deleteMessages: { sql: `DELETE FROM ${namespace}messages WHERE session_id=?`, mode: 'write' },
    deleteTools: { sql: `DELETE FROM ${namespace}tools WHERE session_id=?`, mode: 'write' },
    deleteReplies: { sql: `DELETE FROM ${namespace}replies WHERE session_id=?`, mode: 'write' },
    deletePlan: { sql: `DELETE FROM ${namespace}plan WHERE session_id=?`, mode: 'write' },
    deleteHandoff: { sql: `DELETE FROM ${namespace}handoffs WHERE session_id=?`, mode: 'write' },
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
    latestTurn(id: string, tx?: SyncTransaction, includeRemoved = false) {
      const row = binding.all<{ ordinal: number; record: string }>('latestTurn', [id, Number(includeRemoved)], tx)[0];
      return row && readTurn(row);
    },
    latestRun(id: string, tx?: SyncTransaction) {
      const row = binding.all<{ record: string }>('latestRun', [id], tx)[0];
      return row ? JSON.parse(row.record) as RuntimeRun : undefined;
    },
    hasBackgroundWork(sessionId: string, runId: string, tx: SyncTransaction) {
      return binding.all('backgroundWork', [sessionId, runId], tx).length > 0;
    },
    replyTail(sessionId: string, turnId: string, tx?: SyncTransaction | ReadSnapshot) {
      const rows = binding.all<{ part: string }>('replyTail', [sessionId, `${turnId}:`, `${turnId};`, replyLimit], tx);
      // SQLite counts code points. Preserve the public UTF-16 budget without splitting a pair.
      return rows.map(row => row.part).join('').slice(-replyLimit).replace(/^[\uDC00-\uDFFF]/, '');
    },
    turnsOf: (id: string, tx?: SyncTransaction | ReadSnapshot) => binding.all<{ ordinal: number; record: string }>('turnsOf', [id], tx).map(readTurn).sort(compareTurnOrder),
    copyForkHistory(tx: SyncTransaction, sourceSessionId: string, sessionId: string, turns: { sourceId: string; child: Turn }[]) {
      for (const { child } of turns) this.insertTurn(tx, child);
      const turnIds = JSON.stringify(Object.fromEntries(turns.map(({ sourceId, child }) => [sourceId, child.id])));
      binding.run(tx, 'copyForkMessages', [sessionId, turnIds, sourceSessionId]);
      binding.run(tx, 'copyForkTools', [sessionId, turnIds, sourceSessionId]);
      binding.run(tx, 'copyForkReplies', [sessionId, turnIds, sourceSessionId]);
    },
    forkTranscript(id: string, tx?: SyncTransaction) {
      return binding.all<{ record: string }>('forkTranscript', [id], tx).map(row => JSON.parse(row.record) as SessionTimeline['messages'][number]);
    },
    /** Arrival order shared by messages and tool reports of one Session: each new record takes the next value. */
    nextOrder:(id:string,tx:SyncTransaction)=>binding.all<{ordinal:number}>('nextOrder',[id,id],tx)[0]!.ordinal+1,
    tool:(id:string,tx?:SyncTransaction|ReadSnapshot)=>{const row=binding.all<{record:string}>('tool',[id],tx)[0];return row?JSON.parse(row.record) as SessionTimeline['tools'][number]:undefined;},
    plan:(id:string,tx?:SyncTransaction|ReadSnapshot)=>{const row=binding.all<{record:string}>('plan',[id],tx)[0];return row?JSON.parse(row.record) as PlanEntry[]:undefined;},
    putPlan(tx:SyncTransaction,id:string,entries:PlanEntry[]){binding.run(tx,'putPlan',[id,JSON.stringify(entries)]);},
    isOnlySessionInWorkspace(tx: SyncTransaction, workspaceId: string, sessionId: string) {
      const rows = binding.all<{ id: string }>('workspaceSessions', [workspaceId], tx);
      return rows.length === 1 && rows[0]!.id === sessionId;
    },
    allSessions:()=>binding.all<{principal:string;record:string}>('allSessions').map(row=>({principal:row.principal,session:sessionSchema.parse(JSON.parse(row.record))})),

    replyMessages(sessionId:string,turnId:string,after:number,tx?:SyncTransaction|ReadSnapshot){return binding.all<{record:string}>('replyMessages',[sessionId,turnId,after],tx).map(row=>JSON.parse(row.record) as SessionTimeline['messages'][number]);},
    agentMessageCount(sessionId:string,turnId:string,tx?:SyncTransaction|ReadSnapshot){return binding.all<{count:number}>('agentMessageCount',[sessionId,turnId],tx)[0]!.count;},
    insertReply(tx:SyncTransaction,sessionId:string,turnId:string,count:number){binding.run(tx,'insertReply',[turnId,sessionId,count]);},
    replies(sessionId:string,tx?:SyncTransaction|ReadSnapshot){return binding.all<{id:string;message_count:number}>('replies',[sessionId],tx);},
    latestLiveReply(sessionId: string, tx: SyncTransaction) { return binding.all<{ id: string }>('latestLiveReply', [sessionId], tx)[0]?.id; },

    reconciliation(id:string,tx?:SyncTransaction|ReadSnapshot){const row=binding.all<{record:string}>('reconciliation',[id],tx)[0];return row?JSON.parse(row.record) as Reconciliation:undefined;},
    putReconciliation(tx:SyncTransaction,value:Reconciliation){binding.run(tx,'putReconciliation',[value.runId,JSON.stringify(value)]);},
    handoff:(sessionId:string,tx?:SyncTransaction|ReadSnapshot)=>{const row=binding.all<{record:string}>('handoff',[sessionId],tx)[0];return row?handoffRecordSchema.parse(JSON.parse(row.record)):undefined;},
    handoffsBySource:(sourceSessionId:string,tx?:SyncTransaction|ReadSnapshot)=>binding.all<{record:string}>('handoffsBySource',[sourceSessionId],tx).map(row=>handoffRecordSchema.parse(JSON.parse(row.record))),
    insertHandoff(tx:SyncTransaction,value:SessionHandoff){binding.run(tx,'insertHandoff',[value.id,value.sessionId,value.sourceSessionId,JSON.stringify(value)]);},
    updateHandoff(tx:SyncTransaction,value:SessionHandoff){binding.run(tx,'updateHandoff',[JSON.stringify(value),value.sessionId]);},
    input:(id:string,tx?:SyncTransaction|ReadSnapshot)=>{const row=binding.all<{record:string}>('input',[id],tx)[0];return row?JSON.parse(row.record) as PromptContent[]:undefined;},
    insertInput(tx:SyncTransaction,id:string,content:PromptContent[]){binding.run(tx,'insertInput',[id,JSON.stringify(content)]);},
    updateInput(tx: SyncTransaction, id: string, content: PromptContent[]) { binding.run(tx, 'updateInput', [JSON.stringify(content), id]); },
    deleteGuideInput(tx: SyncTransaction, id: string) { binding.run(tx, 'deleteGuideInput', [id]); },
    updateMessage(tx: SyncTransaction, id: string, message: SessionTimeline['messages'][number]) {
      binding.run(tx, 'updateMessage', [message.id, JSON.stringify(message), id]);
    },

    dispatchTurn(tx:SyncTransaction,turn:Turn){
      if (binding.run(tx,'dispatchTurn',[JSON.stringify(turn),turn.id]).changes !== 1) return false;
      binding.run(tx, 'dispatchMessage', [`${turn.id}:user`]);
      return true;
    },
    message(id:string,tx?:SyncTransaction|ReadSnapshot){const row=binding.all<{record:string}>('message',[id],tx)[0];return row?JSON.parse(row.record) as SessionTimeline['messages'][number]:undefined;},
    resume(tx:SyncTransaction,id:string){binding.run(tx,'resume',[id]);},
    turns:(tx?:SyncTransaction|ReadSnapshot)=>binding.all<{ordinal:number;record:string}>('turns',[],tx).map(readTurn),
    turn(id:string,tx?:SyncTransaction|ReadSnapshot){const row=binding.all<{ordinal:number;record:string}>('turn',[id],tx)[0];return row?readTurn(row):undefined;},
    insertTurn(tx:SyncTransaction,turn:Turn){binding.run(tx,'insertTurn',[turn.id,turn.sessionId,JSON.stringify(turn)]);},
    updateTurn(tx:SyncTransaction,turn:Turn){binding.run(tx,'updateTurn',[JSON.stringify(turn),turn.id]);},
    messages:(id:string,tx?:SyncTransaction|ReadSnapshot)=>binding.all<{record:string}>('messages',[id],tx).reverse().map(row=>JSON.parse(row.record) as SessionTimeline['messages'][number]),
    tools:(id:string,tx?:SyncTransaction|ReadSnapshot)=>binding.all<{record:string}>('tools',[id],tx).reverse().map(row=>JSON.parse(row.record) as SessionTimeline['tools'][number]),
    backgroundTasks(id: string, tx: ReadSnapshot): BackgroundTasks['tasks'] {
      return binding.all<{ tool: string; ordinal: number; record: string }>('backgroundTasks', [id], tx).map(row => {
        const { id, runId, generation, state, inherited } = readTurn(row);
        return { tool: JSON.parse(row.tool) as SessionTimeline['tools'][number], turn: { id, runId, generation, state, inherited } };
      });
    },
    backgroundTaskIndex(principal: string, tx: ReadSnapshot): BackgroundTaskIndex {
      type Row = Omit<BackgroundTaskIndex['items'][number], 'sessionName'> & { sessionName: string | null; count: number };
      const rows = binding.all<Row>('backgroundTaskIndex', [principal], tx);
      const count = rows[0]?.count ?? 0;
      const items = rows.map(({ count: _count, sessionName, ...item }) => ({ ...item, ...(sessionName === null ? {} : { sessionName }) }));
      return { count, items, ...(count > items.length ? { truncated: true } : {}) };
    },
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
    delete(tx: SyncTransaction, id: string) {
      binding.run(tx, 'deleteInputs', [id]);
      binding.run(tx, 'deleteReconciliation', [id]);
      binding.run(tx, 'deleteNativeEntries', [id, id]);
      for (const statement of ['deleteNativeActive', 'deleteRuns', 'deleteTurns', 'deleteMessages',
        'deleteTools', 'deleteReplies', 'deletePlan', 'resume', 'deleteHandoff', 'deleteSession']) {
        binding.run(tx, statement, [id]);
      }
    },
  };
}
