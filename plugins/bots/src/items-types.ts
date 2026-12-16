import type { Bot, BotsOverview } from './types.js';
import type { GroupAttachment } from './group-types.js';

export const itemStatuses = ['planned', 'working', 'waiting', 'needs_you', 'done', 'canceled'] as const;
export type ItemStatus = typeof itemStatuses[number];
export const itemLabels: Record<ItemStatus, string> = {
  planned: '计划中', working: '进行中', waiting: '等待外部进展', needs_you: '需要你处理', done: '已完成', canceled: '已取消',
};

export interface ItemQuestion {
  prompt: string;
  options: string[];
  recommended?: number | undefined;
  multi?: boolean | undefined;
}
export interface ItemLink {
  ref: string;
  // A file keeps its original Workspace when the item changes hands.
  workspaceId?: string;
}
export interface ItemEvent {
  at: string;
  actor: string;
  kind: 'created' | 'edited' | 'status' | 'comment' | 'answer' | 'assigned' | 'snooze' | 'dispatch' | 'reply' | 'failure' | 'checkBack';
  status?: ItemStatus;
  text?: string;
  sessionId?: string;
  jobId?: string;
  attachments?: GroupAttachment[];
}
export interface BotItem {
  id: string;
  number: number;
  version: number;
  readVersion?: number;
  clearedVersion?: number;
  botId: string;
  assignee: string;
  sessionId: string;
  title: string;
  description: string;
  doneMeans: string;
  links: ItemLink[];
  workerSessions?: string[];
  automationIds?: string[];
  status: ItemStatus;
  note?: string;
  questions?: ItemQuestion[];
  snoozedUntil?: string;
  createdAt: string;
  updatedAt: string;
  events: ItemEvent[];
}

declare module './types.js' {
  interface BotsOverview {
    items?: BotItem[];
    lastItemNumber?: number;
  }
}

export function isOpen({ status }: Pick<BotItem, 'status'>) {
  return status !== 'done' && status !== 'canceled';
}

export function isSnoozed(item: BotItem, now = Date.now()) {
  return isOpen(item) && Boolean(item.snoozedUntil && Date.parse(item.snoozedUntil) > now);
}

export function needsYouCount(items: BotItem[] | undefined, botId: string, now = Date.now()) {
  return items?.filter(item => item.botId === botId && item.status === 'needs_you'
    && item.clearedVersion !== item.version && !isSnoozed(item, now)).length ?? 0;
}

export function isUnread(item: BotItem) {
  return item.readVersion === 0 || (item.readVersion !== item.version && item.events.at(-1)?.actor !== '我');
}

const day = 86_400_000;
type Work = Pick<BotsOverview, 'jobs' | 'chats' | 'automations'>;

export function hasLinkedWork(item: BotItem, { jobs, chats, automations }: Work, callerSession?: string) {
  // A plan waiting for this item to close cannot itself block closure.
  if (automations.some(a => a.enabled && item.automationIds?.includes(a.id)
    && !(a.waitFor?.kind === 'item' && a.waitFor.id === item.id))) return true;
  const sources = new Set(item.events.filter(e => e.kind === 'dispatch').map(e => e.sessionId));
  return jobs.some(job => {
    if (job.sessionId === callerSession || !['pending', 'starting', 'running'].includes(job.status)) return false;
    if (job.automationId && item.automationIds?.includes(job.automationId)) return true;
    if (!job.workerId) return sources.has(job.sessionId);
    const source = chats.find(c => c.sessionId === job.sessionId)?.worker?.sourceSessionId;
    return item.workerSessions?.includes(job.sessionId) || (source && sources.has(source));
  });
}

function staleAt(item: BotItem, threshold: Bot['itemsStale'] = 5) {
  if (threshold === 'never' || !isOpen(item) || item.status === 'needs_you') return Infinity;
  const activity = Math.max(Date.parse(item.updatedAt), item.snoozedUntil ? Date.parse(item.snoozedUntil) : 0);
  return activity + threshold * day;
}

export function nextItemChange(items: BotItem[], threshold: Bot['itemsStale'], now: number) {
  let next = Infinity;
  for (const item of items) {
    const at = isSnoozed(item, now) ? Date.parse(item.snoozedUntil!) : staleAt(item, threshold);
    if (at > now) next = Math.min(next, at);
  }
  return next;
}

export function isStale(item: BotItem, threshold: Bot['itemsStale'], work: Work, now = Date.now()) {
  return now >= staleAt(item, threshold) && !hasLinkedWork(item, work);
}

export function waitingCheckDue(item: BotItem, now = Date.now()) {
  if (item.status !== 'waiting' || item.assignee === 'owner' || isSnoozed(item, now)) return false;
  const last = item.events.findLast(e => e.kind === 'created' || e.kind === 'status' || e.kind === 'checkBack');
  return last?.kind !== 'checkBack' && now - Date.parse(last?.at ?? item.createdAt) >= 3 * day;
}
