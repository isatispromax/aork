import { z } from 'zod';
import { calendar, DAY, knownZone } from './automation-calendar.js';

const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, '请使用 24 小时制 HH:mm');
const cron = z.string().trim().max(256).refine(value => !!parseCron(value), '请输入有效的五段 Cron 表达式，日期须存在');

const rrule = z.string().trim().max(256).refine(value => !!parseRrule(value), '请输入有效的小时、每日或每周 RRULE。每周计划须包含 BYDAY，不能指定次数或多倍间隔。');
const timeZone = z.string().trim().min(1).max(64).refine(knownZone, '请填写有效的 IANA 时区，例如 Asia/Shanghai。').optional();

export const scheduleSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('once'), at: z.iso.datetime() }),
  z.strictObject({ kind: z.literal('hourly'), minute: z.int().min(0).max(59), timeZone }),
  z.strictObject({ kind: z.enum(['daily', 'weekdays']), time: clock, timeZone }),
  z.strictObject({ kind: z.literal('weekly'), day: z.int().min(0).max(6), time: clock, timeZone }),
  z.strictObject({ kind: z.literal('cron'), expression: cron, timeZone }),
  z.strictObject({ kind: z.literal('rrule'), expression: rrule, timeZone }),
]);
export type Schedule = z.infer<typeof scheduleSchema>;

export function describeSchedule(schedule: Schedule): string {
  const zone = schedule.kind !== 'once' ? schedule.timeZone : undefined;
  return label(schedule) + (zone ? ' · ' + zone : '');
}

function label(schedule: Schedule): string {
  switch (schedule.kind) {
    case 'once': return `仅一次 · ${new Date(schedule.at).toLocaleString('zh-CN', { hour12: false })}`;
    case 'hourly': return `每小时 ${String(schedule.minute).padStart(2, '0')} 分`;
    case 'daily': return `每天 ${schedule.time}`;
    case 'weekdays': return `周一至周五 ${schedule.time}`;
    case 'weekly': return `每周${'日一二三四五六'[schedule.day]} ${schedule.time}`;
    case 'rrule': return `RRULE · ${schedule.expression}`;
    case 'cron': return `Cron · ${schedule.expression}`;
  }
}

const days = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

/** Orca's RRULE dialect is deliberately narrower than iCalendar. Never run a
 * different schedule by quietly dropping an unsupported part of an import. */
function parseRrule(expression: string) {
  if (expression.length > 256 || /[^a-zA-Z0-9=;,]/.test(expression)) return;
  const fields = new Map<string, string>();
  for (const part of expression.toUpperCase().split(';')) {
    if (!part) continue;
    const [key, value, extra] = part.split('=');
    if (!key || !value || extra !== undefined || fields.has(key)) return;
    fields.set(key, value);
  }
  const freq = fields.get('FREQ');
  if (freq !== 'HOURLY' && freq !== 'DAILY' && freq !== 'WEEKLY') return;
  for (const [key, value] of fields) {
    if (key === 'FREQ' || key === 'BYMINUTE') continue;
    if (key === 'BYHOUR' && freq !== 'HOURLY') continue;
    if (key === 'BYDAY' && freq === 'WEEKLY') continue;
    if ((key === 'WKST' && days.includes(value)) || (key === 'INTERVAL' && value === '1') || (key === 'BYSECOND' && value === '0')) continue;
    return;
  }
  const minute = fields.get('BYMINUTE') ?? '0';
  const hour = fields.get('BYHOUR') ?? '9';
  if (!/^\d+$/.test(hour) || !/^\d+$/.test(minute)) return;
  const weekdays = fields.get('BYDAY')?.split(',').map(d => days.indexOf(d));
  if (freq === 'WEEKLY' && (!weekdays || weekdays.includes(-1))) return;
  return parseCron([minute, freq === 'HOURLY' ? '*' : hour, '*', '*', weekdays?.join(',') ?? '*'].join(' '));
}

const months = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ');
const weekdays = 'SUN MON TUE WED THU FRI SAT'.split(' ');
function named(source: string, names: string[], min: number) {
  return source.replace(/[a-zA-Z]+/g, (name, offset) => {
    const index = names.indexOf(name.toUpperCase());
    if (index < 0 || (offset > 0 && !',-'.includes(source[offset - 1]!)) || !',-/'.includes(source[offset + name.length] ?? '')) return '?';
    return String(index + min);
  });
}

/** A single N/step means N through the end of the field. */
function field(source: string, min: number, max: number, sundayAlias = false) {
  const values = new Set<number>();
  for (const term of source.split(',')) {
    const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(term);
    if (!match) return;
    const [, base, upper, stride] = match;
    if (base === '*' && upper !== undefined) return;
    const start = base === '*' ? min : Number(base);
    const end = upper !== undefined ? Number(upper) : base === '*' || stride !== undefined ? max : start;
    const step = Number(stride ?? 1);
    if (start < min || end > max || start > end || step < 1 || step > (sundayAlias ? 7 : max - min + 1)) return;
    for (let n = start; n <= end; n += step) values.add(sundayAlias && n === 7 ? 0 : n);
  }
  return values;
}

const maxDay = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function parseCron(expression: string) {
  if (expression.length > 256) return;
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return;
  const minutes = field(fields[0]!, 0, 59);
  const hours = field(fields[1]!, 0, 23);
  const dates = field(fields[2]!, 1, 31);
  const allowedMonths = field(named(fields[3]!, months, 1), 1, 12);
  const allowedDays = field(named(fields[4]!, weekdays, 0), 0, 7, true);
  if (!minutes || !hours || !dates || !allowedMonths || !allowedDays) return;
  // Restriction depends on spelling. For example, */2 still contains a wildcard, 1-31 does not.
  const eitherDay = !fields[2]!.includes('*') && !fields[4]!.includes('*');
  if (!eitherDay && ![...allowedMonths].some(month => maxDay[month]! >= Math.min(...dates))) return;
  const fixedTime = !fields[0]!.includes('*') && !fields[1]!.includes('*');
  return {
    hours, minutes, fixedTime,
    matchesDay(day: Date) {
      if (!allowedMonths.has(day.getUTCMonth() + 1)) return false;
      const date = dates.has(day.getUTCDate());
      const weekday = allowedDays.has(day.getUTCDay());
      return eitherDay ? date || weekday : date && weekday;
    },
  };
}

function recurringRule(schedule: Exclude<Schedule, { kind: 'once' }>) {
  if (schedule.kind === 'rrule') return parseRrule(schedule.expression);
  if (schedule.kind === 'cron') return parseCron(schedule.expression);
  if (schedule.kind === 'hourly') return parseCron(`${schedule.minute} * * * *`);
  const weekday = schedule.kind === 'weekly' ? schedule.day : schedule.kind === 'weekdays' ? '1-5' : '*';
  const [hour, minute] = schedule.time.split(':');
  return parseCron(`${minute} ${hour} * * ${weekday}`);
}

const MINUTE = 60_000;
// Stepped weekday filters can leave 40 years between two matching leap days around 2100.
const SCAN_DAYS = 40 * 366;

/** Strictly after the given instant. The Host calendar is the default unless a zone is specified. */
export function nextOccurrence(schedule: Schedule, after: Date): string | undefined {
  const anchor = after.getTime();
  if (!Number.isFinite(anchor)) return;
  if (schedule.kind === 'once') {
    const at = new Date(schedule.at);
    return at.getTime() > anchor ? at.toISOString() : undefined;
  }
  if (schedule.timeZone && !knownZone(schedule.timeZone)) return;
  const rule = recurringRule(schedule);
  if (!rule) return;
  const clock = calendar(schedule.timeZone);
  const today = Math.floor(clock.wall(anchor) / DAY) * DAY;
  const firstMinute = (Math.floor(anchor / MINUTE) + 1) * MINUTE;
  for (let i = 0; i < SCAN_DAYS; i++) {
    const day = today + i * DAY;
    if (!rule.matchesDay(new Date(day))) continue;
    if (rule.fixedTime) {
      let next = Infinity;
      for (const hour of rule.hours) for (const minute of rule.minutes) {
        const at = clock.instant(day + (hour * 60 + minute) * MINUTE);
        if (at > anchor && at < next) next = at;
      }
      if (Number.isFinite(next)) return new Date(next).toISOString();
    } else {
      // Hourly / wildcard rules visit both passes of a repeated hour.
      const end = clock.instant(day + DAY);
      for (let at = Math.max(firstMinute, clock.instant(day)); at < end; at += MINUTE) {
        const candidate = new Date(clock.wall(at));
        if (rule.hours.has(candidate.getUTCHours()) && rule.minutes.has(candidate.getUTCMinutes())) return new Date(at).toISOString();
      }
    }
  }
}
