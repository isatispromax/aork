import type { OwnerRepository, ReadSnapshot, SyncTransaction } from '@aork/sdk/server';
import { publicJob, type PendingJob } from './persistence/repository.js';
import type { Post } from './types.js';
import type { GroupPage } from './group-types.js';

type Reader = ReadSnapshot | SyncTransaction;
type Row = { record: string };
export type StoredPost = Omit<Post, 'jobs'> & {
  /** Freeze the scope of member-to-member handoffs when the user sends. */
  eligible?: string[];
  memberKeys?: Record<string, string>;
  /** Prepared once inside the transaction that validated the visible preview. */
  outgoing?: Record<string, { text: string; binding: string }>;
};
export type HistoryPost = Post & Pick<StoredPost, 'memberKeys'>;

export function groupStatements(n: string) {
  const read = (sql: string) => ({ mode: 'read' as const, sql });
  // Cursors are post IDs scoped to this room. No offset drift if the user gets a new message.
  return {
    groupPost: read(`SELECT record FROM ${n}posts WHERE principal=? AND group_id=? AND id=?`),
    dispatchingGroupJob: read(`SELECT record FROM ${n}jobs WHERE principal=? AND session_id=? AND active=1 ORDER BY rowid LIMIT 1`),
    lastGroupJob: read(`SELECT j.record FROM ${n}posts p JOIN ${n}jobs j ON (j.principal=p.principal AND j.post_id=p.id)
      WHERE p.principal=? AND p.group_id=? AND json_extract(p.record,'$.threadId') IS ?
        AND json_extract(j.record,'$.botId')=? AND json_extract(p.record,?)=?
      ORDER BY p.rowid DESC LIMIT 1`),
    revisePost: { mode: 'write' as const, sql: `UPDATE ${n}posts SET record=? WHERE principal=? AND group_id=? AND id=?` },
    groupPage: read(`SELECT p.record FROM ${n}posts p WHERE p.principal=? AND p.group_id=?
      AND json_extract(p.record,'$.threadId') IS ?
      AND (? IS NULL OR p.rowid < (SELECT rowid FROM ${n}posts WHERE principal=p.principal AND group_id=p.group_id AND id=?))
      AND (?='' OR instr(lower(json_extract(p.record,'$.text')),lower(?))
        OR instr(lower(json_extract(p.record,'$.remoteAsks')),lower(?)) OR EXISTS (
        SELECT 1 FROM ${n}jobs j WHERE j.principal=p.principal AND j.post_id=p.id
        AND instr(lower(json_extract(j.record,'$.reply')),lower(?))))
      ORDER BY p.rowid DESC LIMIT ?`),
  };
}

export function groupStore(db: OwnerRepository) {
  function groupPost(principal: string, groupId: string, id: string, tx?: Reader): StoredPost | undefined {
    const row = db.all<Row>('groupPost', [principal, groupId, id], tx)[0];
    return row && JSON.parse(row.record);
  }
  function responses(principal: string, postId: string, tx: Reader): PendingJob[] {
    return db.all<Row>('responses', [principal, postId], tx).map(row => JSON.parse(row.record));
  }
  function posts(principal: string, groupId: string, tx: Reader, options: {
    threadId?: string | undefined;
    before?: string | undefined;
    search?: string | undefined;
    limit?: number;
    includeKeys?: boolean;
    liveReply?: (sessionId: string, turnId: string) => string | undefined;
  } = {}): GroupPage {
    const { threadId, before, search = '', limit = 50, liveReply } = options;
    const rows = db.all<Row>('groupPage', [
      principal, groupId, threadId ?? null, before ?? null, before ?? null, search, search, search, search, limit + 1,
    ], tx);
    let budget = 1900 * 1024;
    const page: Post[] = [];
    for (const row of rows.slice(0, limit)) {
      const { eligible, outgoing, memberKeys, ...post } = JSON.parse(row.record) as StoredPost;
      const jobs = responses(principal, post.id, tx).map(job => {
        const preview = job.status === 'running' && job.turnId ? liveReply?.(job.sessionId, job.turnId) : undefined;
        return { ...publicJob(job), botName: job.botName, reply: job.reply ?? '', ...(preview && { preview }) };
      });
      const value = { ...post, jobs, ...(options.includeKeys && { memberKeys }) };
      budget -= Buffer.byteLength(JSON.stringify(value)) + 1;
      if (budget < 0) break;
      page.push(value);
    }
    const cursor = page.at(-1)?.id;
    return { posts: page.reverse(), ...(cursor && rows.length > page.length && { before: cursor }) };
  }
  return {
    posts, groupPost, responses,
    history(principal: string, groupId: string, tx: Reader, threadId?: string) {
      return posts(principal, groupId, tx, { threadId, limit: 5, includeKeys: true }).posts as HistoryPost[];
    },
    dispatchingGroupJob(principal: string, sessionId: string, tx: Reader): PendingJob | undefined {
      const row = db.all<Row>('dispatchingGroupJob', [principal, sessionId], tx)[0];
      return row && JSON.parse(row.record);
    },
    lastGroupJob(principal: string, groupId: string, threadId: string | undefined, botId: string,
      memberKey: string, tx: Reader): PendingJob | undefined {
      const row = db.all<Row>('lastGroupJob', [principal, groupId, threadId ?? null, botId, '$.memberKeys."' + botId + '"', memberKey], tx)[0];
      return row && JSON.parse(row.record);
    },
    revisePost(tx: SyncTransaction, principal: string, post: StoredPost) {
      db.run(tx, 'revisePost', [JSON.stringify(post), principal, post.groupId, post.id]);
    },
  };
}
