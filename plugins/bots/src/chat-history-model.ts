import type { SessionsProjection } from '@aork/contracts/session';
import type { Chat, Job } from './types.js';

export const chatSources = {
  home: '主会话', chat: '独立会话', automation: '自动化', group: '群聊', worker: 'Worker', connector: '连接器', peer: '跨工作台',
};
export type ChatSource = keyof typeof chatSources;
export type ChatHistoryPage = { rows: { sessionId: string; source: ChatSource }[]; next?: string };
export type ChatSession = SessionsProjection['sessions'][number];
export type ChatState = 'working' | 'planned' | 'completed' | 'archived' | 'failed' | 'cancelled' | 'idle' | 'waiting';
export type HistoryRow = { chat: Chat; title: string; at: string; status: ChatState; source: ChatSource;
  blocked?: string | undefined; error?: string | undefined };

export function blockedReason(entry: ChatSession | undefined, job: Job | undefined, pending: boolean) {
  if (!entry || entry.execution.state === 'unknown') return '无法确认运行状态，请核对后再归档或删除。';
  if (!['stopped', 'not-started'].includes(entry.execution.state))
    return '请先停止此会话的运行，再归档或删除。';
  // Ending a run pauses dispatch even when there are no queued inputs.
  if (pending || (job && ['pending', 'starting', 'running'].includes(job.status)) ||
      (entry.currentTurn && ['accepted', 'queued', 'dispatching', 'running', 'cancelling'].includes(entry.currentTurn.state)))
    return '请先处理待办或排队中的输入，再归档或删除。';
}

export function filterHistory(rows: HistoryRow[], text: string, source: string, status: string) {
  const match = text.trim().toLocaleLowerCase();
  return rows.filter(row => (!source || row.source === source) &&
    (!status || (status === 'open' ? row.status !== 'archived' : row.status === status)) &&
    (!match || row.title.toLocaleLowerCase().includes(match)));
}
