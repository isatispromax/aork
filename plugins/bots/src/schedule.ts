import { z } from 'zod';

const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, '请使用 24 小时制 HH:mm');
const cron = z.string().trim().max(256).refine(value => !!parseCron(value), '请输入有效的五段数字 Cron 表达式，日期须存在');

export const scheduleSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('once'), at: z.iso.datetime() }),
  z.strictObject({ kind: z.literal('hourly'), minute: z.int().min(0).max(59) }),
  z.strictObject({ kind: z.enum(['daily', 'weekdays']), time: clock }),
  z.strictObject({ kind: z.literal('weekly'), day: z.int().min(0).max(6), time: clock }),
  z.strictObject({ kind: z.literal('cron'), expression: cron }),
]);
export type Schedule = z.infer<typeof scheduleSchema>;

export function describeSchedule(schedule: Schedule): string {
  switch (schedule.kind) {
    case 'once': return `仅一次 · ${new Date(schedule.at).toLocaleString('zh-CN', { hour12: false })}`;
    case 'hourly': return `每小时 ${String(schedule.minute).padStart(2, '0')} 分`;
    case 'daily': return `每天 ${schedule.time}`;
    case 'weekdays': return `周一至周五 ${schedule.time}`;
    case 'weekly': return `每周${'日一二三四五六'[schedule.day]} ${schedule.time}`;
    case 'cron': return `Cron · ${schedule.expression}`;
  }
}

/** Orca's numeric cron dialect. A single N/step means N through the end of the field. */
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
  const fields = expression.trim().split(/[ \t]+/);
  if (fields.length !== 5) return;
  const minutes = field(fields[0]!, 0, 59);
  const hours = field(fields[1]!, 0, 23);
  const dates = field(fields[2]!, 1, 31);
  const months = field(fields[3]!, 1, 12);
  const weekdays = field(fields[4]!, 0, 7, true);
  if (!minutes || !hours || !dates || !months || !weekdays) return;
  // Restriction depends on spelling. For example, */2 still contains a wildcard, 1-31 does not.
  const eitherDay = !fields[2]!.includes('*') && !fields[4]!.includes('*');
  if (!eitherDay && ![...months].some(month => maxDay[month]! >= Math.min(...dates))) return;
  const fixedTime = !fields[0]!.includes('*') && !fields[1]!.includes('*');
  return {
    hours, minutes, fixedTime,
    matchesDay(day: Date) {
      if (!months.has(day.getMonth() + 1)) return false;
      const date = dates.has(day.getDate());
      const weekday = weekdays.has(day.getDay());
      return eitherDay ? date || weekday : date && weekday;
    },
  };
}

function recurringRule(schedule: Exclude<Schedule, { kind: 'once' }>) {
  if (schedule.kind === 'cron') return parseCron(schedule.expression);
  if (schedule.kind === 'hourly') return parseCron(`${schedule.minute} * * * *`);
  const weekday = schedule.kind === 'weekly' ? schedule.day : schedule.kind === 'weekdays' ? '1-5' : '*';
  const [hour, minute] = schedule.time.split(':');
  return parseCron(`${minute} ${hour} * * ${weekday}`);
}

const MINUTE = 60_000;
// Stepped weekday filters can leave 40 years between two matching leap days around 2100.
const SCAN_DAYS = 40 * 366;

/** Strictly after the given instant. Recurring schedules use the Host's local calendar. */
export function nextOccurrence(schedule: Schedule, after: Date): string | undefined {
  const anchor = after.getTime();
  if (!Number.isFinite(anchor)) return;
  if (schedule.kind === 'once') {
    const at = new Date(schedule.at);
    return at.getTime() > anchor ? at.toISOString() : undefined;
  }
  const rule = recurringRule(schedule);
  if (!rule) return;
  const day = new Date(anchor);
  day.setHours(0, 0, 0, 0);
  const firstMinute = (Math.floor(anchor / MINUTE) + 1) * MINUTE;
  for (let i = 0; i < SCAN_DAYS; i++) {
    const tomorrow = new Date(day);
    tomorrow.setDate(day.getDate() + 1);
    tomorrow.setHours(0, 0, 0, 0);
    if (rule.matchesDay(day)) {
      if (rule.fixedTime) {
        // Local Date picks the first repeated time and shifts a missing time by the DST gap.
        let next = Infinity;
        const candidate = new Date(day);
        for (const hour of rule.hours) for (const minute of rule.minutes) {
          const at = candidate.setHours(hour, minute, 0, 0);
          if (at > anchor && at < next) next = at;
        }
        if (Number.isFinite(next)) return new Date(next).toISOString();
      } else {
        // Hourly / wildcard rules visit both passes of a repeated hour. Scan only matching dates.
        const candidate = new Date(day);
        for (let at = Math.max(firstMinute, day.getTime()); at < tomorrow.getTime(); at += MINUTE) {
          candidate.setTime(at);
          if (rule.hours.has(candidate.getHours()) && rule.minutes.has(candidate.getMinutes())) return candidate.toISOString();
        }
      }
    }
    day.setTime(tomorrow.getTime());
  }
}
