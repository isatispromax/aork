import { z } from 'zod';
import { nextOccurrence } from './schedule.js';
import { eventLabels, providers } from './connector-model.js';
import { isSnoozed, itemLabels } from './items-types.js';
import type { Bot, BotsOverview, Job } from './types.js';

// Host-local presets match Orca's Look Around / Tidy Up windows.
export const intervals = {
  'every-4h': { hours: '8,12,16,20', label: '每 4 小时（08:00 至 20:00）' },
  'every-2h': { hours: '8,10,12,14,16,18,20', label: '每 2 小时（08:00 至 20:00）' },
  'twice-daily': { hours: '8,13', label: '每天两次（08:00 和 13:00）' },
  mornings: { hours: '8', label: '每天早上 08:00' },
};
export const upkeepSettingsSchema = z.strictObject({
  look: z.boolean(),
  every: z.enum(['every-4h', 'every-2h', 'twice-daily', 'mornings']),
  weekdaysOnly: z.boolean(),
  focus: z.string().trim().max(500),
  tidy: z.enum(['off', 'night', 'week']),
  at: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
});
export type UpkeepSettings = z.infer<typeof upkeepSettingsSchema>;
export const defaults: UpkeepSettings = {
  look: true, every: 'every-4h', weekdaysOnly: true, focus: '', tidy: 'night', at: '03:00',
};

export interface Suggestion {
  id: string;
  title: string;
  why: string;
  sessionId?: string;
  page?: 'items' | 'clock' | 'connectors';
}

export interface AnalysisStatus {
  status: 'running' | 'done' | 'empty' | 'failed' | 'unavailable';
  token?: string;
  started?: number;
  count?: number;
}
export type MemoryHistory = {
  id: string; at: string; before: string; digest: string;
  reason: '编辑' | '导入' | '审核' | '整理' | '撤销';
  sources?: string[];
};
export interface UpkeepState {
  settings: UpkeepSettings;
  nextLook?: string;
  nextTidy?: string;
  lookedAt?: string;
  suggestions?: string[];
  dismissed?: string[];
  // Queue owner Turn references, never duplicate the messages in the roster.
  pending?: { sessionId: string; turnId: string }[];
  recentInputs?: { sessionId: string; turnId: string }[];
  check?: AnalysisStatus;
  organize?: AnalysisStatus;
  reasons?: Record<string, string>;
  history?: MemoryHistory[];
  newChat?: boolean;
  lastTidy?: { at: string; merged: number; learned: number; skipped: number };
  undo?: { id: string; at: string; before: string; digest: string };
}

declare module './types.js' {
  interface BotsOverview { upkeep?: Record<string, UpkeepState> }
}
type State = Pick<BotsOverview, 'bots' | 'enabled' | 'upkeep'>;

export function nextLook(settings: UpkeepSettings, after: Date, timeZone?: string) {
  const expression = '0 ' + intervals[settings.every].hours + ' * * ' + (settings.weekdaysOnly ? '1-5' : '*');
  return nextOccurrence({ kind: 'cron', expression, timeZone }, after)!;
}

export function nextTidy({ tidy, at }: UpkeepSettings, after: Date, timeZone?: string) {
  return nextOccurrence(tidy === 'week' ? { kind: 'weekly', day: 1, time: at, timeZone }
    : { kind: 'daily', time: at, timeZone }, after)!;
}

export function initialUpkeep(bot: Bot, timeZone?: string): UpkeepState {
  return { settings: defaults, nextLook: nextLook(defaults, new Date(bot.createdAt), timeZone) };
}

export function upkeepFor(state: State, bot: Bot): UpkeepState {
  return ((state.upkeep ??= {})[bot.id] ??= initialUpkeep(bot));
}

/** The Host already indexes the earliest due occurrence for each owner. */
export function upkeepDue(state: State): string[] {
  if (!state.enabled) return [];
  const times: string[] = [];
  for (const bot of state.bots) {
    if (bot.paused) continue;
    const task = state.upkeep?.[bot.id] ?? initialUpkeep(bot);
    if (task.settings.look && task.nextLook) times.push(task.nextLook);
    if (task.settings.tidy !== 'off' && task.newChat && task.nextTidy) times.push(task.nextTidy);
  }
  return times;
}

export function resumeUpkeep(state: State, now: Date, botId?: string) {
  for (const bot of state.bots) {
    if (botId && botId !== bot.id) continue;
    const task = upkeepFor(state, bot);
    if (task.settings.look && task.nextLook && task.nextLook <= now.toISOString()) task.nextLook = nextLook(task.settings, now);
    if (task.nextTidy && task.nextTidy <= now.toISOString()) task.nextTidy = nextTidy(task.settings, now);
  }
}

/** Manual edits supersede pending requests as well as the old undo snapshot. */
export function forgetTidyHistory(state: State, id: string) {
  const task = state.upkeep?.[id];
  if (!task) return;
  delete task.undo;
  delete task.pending;
  delete task.recentInputs;
  delete task.organize;
  delete task.newChat;
  delete task.nextTidy;
  delete task.lastTidy;
}

type Signals = Pick<BotsOverview, 'items' | 'automations' | 'connectors'>;

/** Rebuild the text from current records instead of retaining deleted item titles,
 * resolved requests or old errors as additional copies inside a Bot's memory. */
export function suggest(state: Signals, jobs: Job[], botId: string, task: UpkeepState, now: number) {
  const found: Suggestion[] = [];
  const deliveries: Suggestion[] = [];
  const terms = task.settings.focus.toLowerCase().split(/[\s,，、]+/).filter(Boolean);
  function add(item: Suggestion) {
    if (task.dismissed?.includes(item.id)) return;
    const text = (item.title + ' ' + item.why).toLowerCase();
    if (!terms.length || terms.some(term => text.includes(term))) found.push(item);
  }
  for (const c of state.connectors ?? []) {
    if (c.botId !== botId || !c.enabled) continue;
    const title = providers[c.provider].title + ' · ' + c.scope;
    if (c.requests.length) add({ id: 'request:' + c.id + ':' + c.requests[0]!.at, title,
      why: c.requests.length + ' 项访问申请待确认', page: 'connectors' });
    if (c.lastError) add({ id: 'connector:' + c.id, title, why: '上次连接失败，请检查连接配置。', page: 'connectors' });
    const pending = c.deliveries.find(entry => entry.state === 'uncertain');
    if (pending) add({ id: 'uncertain:' + pending.jobId, title, why: '回复发送结果未确认，请核对原消息。', page: 'connectors' });
    const latest = c.deliveries.find(entry => entry.state === 'local' && Date.parse(entry.at) > now - 86_400_000);
    if (latest && jobs.some(job => job.id === latest.jobId && job.botId === botId && job.status === 'completed')) {
      deliveries.push({ id: 'delivery:' + latest.jobId, title, why: eventLabels[latest.event] + '，请查看处理结果。', sessionId: latest.sessionId });
    }
  }
  for (const item of state.items ?? []) {
    if (item.botId !== botId || isSnoozed(item, now) || !['needs_you', 'waiting'].includes(item.status)) continue;
    add({ id: 'item:' + item.id + ':' + item.version, title: '#' + item.number + ' · ' + item.title,
      why: itemLabels[item.status] + (item.note ? ' · ' + item.note.slice(0, 200) : ''), page: 'items' });
  }
  const seen = new Set<string>();
  for (const plan of state.automations) {
    if (plan.botId !== botId || !plan.lastError) continue;
    add({ id: 'clock:' + plan.id, title: plan.name, why: plan.lastError, page: 'clock' });
    seen.add(plan.id);
  }
  for (const job of jobs) {
    if (job.botId !== botId) continue;
    const key = job.automationId ?? job.sessionId;
    if (seen.has(key)) continue;
    seen.add(key);
    if (job.status === 'failed') add({
      id: 'job:' + job.id, title: job.title, why: '执行失败，请检查原会话。', sessionId: job.sessionId,
    });
  }
  for (const delivery of deliveries) add(delivery);
  return found.slice(0, 5);
}
