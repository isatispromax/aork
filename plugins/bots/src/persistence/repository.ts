import { AorkError } from '@aork/sdk';
import { repositoryNamespace, type OwnerRepository, type ReadSnapshot, type RepositoryDeclaration, type SyncTransaction } from '@aork/sdk/server';
import type { BotsOverview, Chat, Job, Post } from '../types.js';

const n = repositoryNamespace('bots');
const read = (sql: string) => ({ mode: 'read' as const, sql });
const write = (sql: string) => ({ mode: 'write' as const, sql });
export const persistence: RepositoryDeclaration = {
  namespace: n,
  migrations: [{ version: 1, statements: [
    `CREATE TABLE ${n}rosters (principal TEXT PRIMARY KEY, due TEXT, record TEXT NOT NULL)`,
    `CREATE TABLE ${n}chats (principal TEXT NOT NULL, session_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, record TEXT NOT NULL)`,
    `CREATE INDEX ${n}bot_chats ON ${n}chats(principal,bot_id)`,
    `CREATE TABLE ${n}jobs (principal TEXT NOT NULL, id TEXT PRIMARY KEY, session_id TEXT NOT NULL, post_id TEXT, automation_id TEXT, active INTEGER NOT NULL, record TEXT NOT NULL)`,
    `CREATE INDEX ${n}jobs_active ON ${n}jobs(active)`,
    `CREATE INDEX ${n}jobs_by_post ON ${n}jobs(principal,post_id)`,
    `CREATE INDEX ${n}jobs_by_automation ON ${n}jobs(principal,automation_id)`,
    `CREATE INDEX ${n}jobs_by_session ON ${n}jobs(principal,session_id)`,
    `CREATE TABLE ${n}posts (principal TEXT NOT NULL, id TEXT PRIMARY KEY, group_id TEXT NOT NULL, record TEXT NOT NULL)`,
    `CREATE INDEX ${n}group_posts ON ${n}posts(principal,group_id)`,
  ] }],
  statements: {
    roster: read(`SELECT record FROM ${n}rosters WHERE principal=?`),
    due: read(`SELECT principal FROM ${n}rosters WHERE due<=?`),
    save: write(`INSERT OR REPLACE INTO ${n}rosters (principal,due,record) VALUES (?,?,?)`),
    link: write(`INSERT INTO ${n}chats (principal,session_id,bot_id,record) VALUES (?,?,?,?)`),
    chat: read(`SELECT record FROM ${n}chats WHERE principal=? AND session_id=?`),
    chats: read(`SELECT record FROM ${n}chats WHERE principal=? ORDER BY rowid DESC LIMIT 500`),
    unlink: write(`DELETE FROM ${n}chats WHERE principal=? AND bot_id=?`),
    removeChat: write(`DELETE FROM ${n}chats WHERE principal=? AND session_id=?`),
    enqueue: write(`INSERT INTO ${n}jobs (principal,id,session_id,post_id,automation_id,active,record) VALUES (?,?,?,?,?,1,?)`),
    updateJob: write(`UPDATE ${n}jobs SET active=?,record=? WHERE principal=? AND id=?`),
    job: read(`SELECT record FROM ${n}jobs WHERE principal=? AND id=?`),
    previous: read(`SELECT record FROM ${n}jobs WHERE principal=? AND automation_id=? ORDER BY rowid DESC LIMIT 1`),
    sessionJob: read(`SELECT record FROM ${n}jobs WHERE principal=? AND session_id=?`),
    active: read(`SELECT principal,record FROM ${n}jobs WHERE active=1 ORDER BY rowid`),
    recent: read(`SELECT record FROM ${n}jobs WHERE principal=? ORDER BY rowid DESC LIMIT 150`),
    post: write(`INSERT INTO ${n}posts (principal,id,group_id,record) VALUES (?,?,?,?)`),
    posts: read(`SELECT record FROM ${n}posts WHERE principal=? AND group_id=? ORDER BY rowid DESC LIMIT 50`),
    responses: read(`SELECT record FROM ${n}jobs WHERE principal=? AND post_id=? ORDER BY rowid`),
    deletePosts: write(`DELETE FROM ${n}posts WHERE principal=? AND group_id=?`),
    removeGroupHistory: write(`DELETE FROM ${n}jobs WHERE principal=? AND active=0 AND post_id IN (SELECT id FROM ${n}posts WHERE principal=? AND group_id=?)`),
  },
};

export type Roster = Pick<BotsOverview, 'bots' | 'enabled' | 'automations' | 'groups'>;
export interface PendingJob extends Job {
  botName: string;
  runId?: string;
  prompt?: string;
  turnId?: string;
  previousTurnId?: string;
  reply?: string;
  history?: string;
}
type RecordRow = { record: string };
type Reader = ReadSnapshot | SyncTransaction;
function parse<T>(row: RecordRow): T { return JSON.parse(row.record); }
export const unsettled = (job: Job) => job.status === 'pending' || job.status === 'starting' || job.status === 'running';

export function storeFor(db: OwnerRepository) {
  function one<T>(name: string, principal: string, id: string, tx?: Reader) {
    const row = db.all<RecordRow>(name, [principal, id], tx)[0];
    return row && parse<T>(row);
  }
  return {
    load(principal: string, tx?: Reader): Roster {
      const row = db.all<RecordRow>('roster', [principal], tx)[0];
      return row ? parse<Roster>(row) : { enabled: true, bots: [], groups: [], automations: [] };
    },
    save(tx: SyncTransaction, principal: string, state: Roster) {
      const record = JSON.stringify(state);
      if (Buffer.byteLength(record) > 1024 * 1024) throw new AorkError('BOTS_LIMIT', 'Bot 设置总量超过 1 MiB，请缩短记忆或减少自动化。', 409);
      const active = new Set(state.bots.filter(bot => !bot.paused).map(bot => bot.id));
      const due = state.enabled && state.automations.flatMap(a => a.enabled && a.nextAt && active.has(a.botId) ? [a.nextAt] : []).sort()[0];
      db.run(tx, 'save', [principal, due || null, record]);
    },
    due: (now: string) => db.all<{principal:string}>('due', [now]),
    link(tx: SyncTransaction, principal: string, chat: Chat) {
      db.run(tx, 'link', [principal, chat.sessionId, chat.botId, JSON.stringify(chat)]);
    },
    unlink(tx: SyncTransaction, principal: string, id: string) { db.run(tx, 'unlink', [principal, id]); },
    chat: (principal: string, id: string, tx?: Reader) => one<Chat>('chat', principal, id, tx),
    chats: (principal: string, tx: Reader) => db.all<RecordRow>('chats', [principal], tx).map(parse<Chat>),
    enqueue(tx: SyncTransaction, principal: string, job: PendingJob) {
      db.run(tx, 'enqueue', [principal, job.id, job.sessionId, job.postId ?? null, job.automationId ?? null, JSON.stringify(job)]);
    },
    update(tx: SyncTransaction, principal: string, job: PendingJob) {
      db.run(tx, 'updateJob', [Number(unsettled(job)), JSON.stringify(job), principal, job.id]);
    },
    job: (principal: string, id: string, tx: Reader) => one<PendingJob>('job', principal, id, tx),
    previous: (principal: string, id: string, tx: Reader) => one<PendingJob>('previous', principal, id, tx),
    sessionJob: (principal: string, id: string, tx: Reader) => one<PendingJob>('sessionJob', principal, id, tx),
    active: (tx?: Reader) => db.all<RecordRow & {principal:string}>('active', [], tx).map(row => ({ principal: row.principal, job: parse<PendingJob>(row) })),
    recent: (principal: string, tx: Reader) => db.all<RecordRow>('recent', [principal], tx).map(parse<PendingJob>),
    post(tx: SyncTransaction, principal: string, post: Omit<Post, 'jobs'>) {
      db.run(tx, 'post', [principal, post.id, post.groupId, JSON.stringify(post)]);
    },
    posts(principal: string, groupId: string, tx: Reader, liveReply?: (sessionId: string, turnId: string) => string | undefined) {
      const posts: Post[] = [];
      let budget = 1900 * 1024;
      for (const row of db.all<RecordRow>('posts', [principal, groupId], tx)) {
        const post = parse<Omit<Post, 'jobs'>>(row);
        const jobs = db.all<RecordRow>('responses', [principal, post.id], tx).map(item => {
          const job = parse<PendingJob>(item);
          const preview = job.status === 'running' && job.turnId ? liveReply?.(job.sessionId, job.turnId) : undefined;
          return { ...publicJob(job), botName: job.botName, reply: job.reply ?? '', ...(preview && { preview }) };
        });
        const value = { ...post, jobs };
        budget -= Buffer.byteLength(JSON.stringify(value)) + 1;
        if (budget < 0) break;
        posts.push(value);
      }
      return posts.reverse();
    },
    deleteGroup(tx: SyncTransaction, principal: string, id: string) {
      db.run(tx, 'removeGroupHistory', [principal, principal, id]);
      db.run(tx, 'deletePosts', [principal, id]);
    },
  };
}

export function publicJob({ prompt, reply, runId, turnId, previousTurnId, history, botName, ...job }: PendingJob): Job {
  return job;
}
export type Store = ReturnType<typeof storeFor>;
