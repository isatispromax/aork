import { afterEach, expect, test, vi } from 'vitest';
import { describeSchedule, nextOccurrence, scheduleSchema, type Schedule } from '../plugins/bots/src/schedule.ts';

const cron = (expression: string): Schedule => ({ kind: 'cron', expression });
const local = (wall: string) => new Date(wall).toISOString();
const next = (schedule: Schedule, after: string) => nextOccurrence(scheduleSchema.parse(schedule), new Date(after));

test('one-off schedules use the specified instant and never repeat', () => {
  const at = '2027-01-02T18:14:30.001Z';
  const once = { kind: 'once', at } as const;
  expect(next(once, '2027-01-02T18:14:30Z')).toBe(at);
  expect(next(once, at)).toBeUndefined();
  expect(next(once, '2027-01-03T00:00:00Z')).toBeUndefined();
});

test('recurrences use the Host clock, roll over days and exclude the exact anchor', () => {
  const friday = '2027-01-01T23:59:00';
  expect(next({ kind: 'hourly', minute: 5 }, friday)).toBe(local('2027-01-02T00:05'));
  expect(next({ kind: 'daily', time: '23:59' }, friday)).toBe(local('2027-01-02T23:59'));
  expect(next({ kind: 'weekdays', time: '09:00' }, friday)).toBe(local('2027-01-04T09:00'));
  expect(next({ kind: 'weekly', time: '09:00', day: 0 }, friday)).toBe(local('2027-01-03T09:00'));
  expect(next(cron('0 9 * * 7'), friday)).toBe(local('2027-01-03T09:00'));
  expect(next(cron('* * * * *'), '2027-01-01T23:59:59.999')).toBe(local('2027-01-02T00:00'));
  expect(describeSchedule({ kind: 'weekly', time: '09:00', day: 0 })).toBe('每周日 09:00');
});

test('cron steps and unordered lists resolve to the earliest matching time', () => {
  expect(next(cron('45,15 18,9 * * 1-5'), '2027-01-01T09:00')).toBe(local('2027-01-01T09:15'));
  expect(next(cron('5/20 8-18/2 * * 1-5'), '2027-01-01T08:05')).toBe(local('2027-01-01T08:25'));
  expect(next(cron('*/15 8-18/2 * * 1-5'), '2027-01-01T08:46')).toBe(local('2027-01-01T10:00'));
});

test('day fields are alternatives only when neither uses a wildcard', () => {
  const after = '2027-01-01T11:00';
  expect(next(cron('0 9 2 * 1'), after)).toBe(local('2027-01-02T09:00'));
  expect(next(cron('0 9 31 * 1'), after)).toBe(local('2027-01-04T09:00'));
  expect(next(cron('0 9 */2 * 1'), after)).toBe(local('2027-01-11T09:00'));
  expect(next(cron('0 9 31 2 1'), after)).toBe(local('2027-02-01T09:00'));
  expect(next(cron('0 9 29 2 *'), '2096-03-01T00:00')).toBe(local('2104-02-29T09:00'));
  expect(next(cron('0 9 29 2 */7'), '2088-03-01T00:00')).toBe(local('2128-02-29T09:00'));
});

test('rejects invalid dates, fields, out-of-range steps, nondecimal numbers and extra keys', () => {
  const invalid = [
    { kind: 'hourly', minute: 60 }, { kind: 'daily', time: '24:00' }, { kind: 'weekdays', time: '09:60' },
    { kind: 'weekly', day: 7, time: '09:00' }, { kind: 'once', at: '2027-02-29T00:00:00Z' },
    { kind: 'once', at: '2027-01-02T01:00:00' }, { kind: 'daily', time: '09:00', day: 6 },
    ...['', '0 9 1 1', '0 9 1 1 1 1', '0 9 31 4 *', '0 9 30 2 *', '1e1 * * * *', '*/90 * * * *',
      '0 * * * */8', '0 * * * 5-1', '0 -1 * * *', '0 24 * * *', '0,,3 * * * *', '*/0 * * * *',
      '60 * * * *', '0 * 0 * *', '0 * * 13 *', '0 * * * 8', '0'.repeat(300) + ' * * * *'].map(cron),
  ];
  for (const input of invalid) expect(scheduleSchema.safeParse(input).success, JSON.stringify(input)).toBe(false);
  expect(nextOccurrence(cron('* * 30 2 *'), new Date())).toBeUndefined();
});

afterEach(() => vi.unstubAllEnvs());

test.skipIf(process.platform === 'win32')('DST shifts a missing fixed time, repeats only elapsed hourly schedules', () => {
  vi.stubEnv('TZ', 'America/New_York');
  expect(next({ kind: 'daily', time: '02:30' }, '2027-03-14T05:00:00Z')).toBe('2027-03-14T07:30:00.000Z');
  const first = '2027-11-07T05:30:00.000Z';
  expect(next(cron('30 1 * * *'), '2027-11-07T04:00:00Z')).toBe(first);
  expect(next(cron('30 1 * * *'), first)).toBe('2027-11-08T06:30:00.000Z');
  expect(next({ kind: 'hourly', minute: 30 }, first)).toBe('2027-11-07T06:30:00.000Z');
});

test('Orca RRULEs preserve named weekdays, defaults and neutral parts without silently dropping unsupported input', () => {
  const rrule = (expression: string): Schedule => ({ kind: 'rrule', expression, timeZone: 'UTC' });
  const friday = '2027-01-01T10:00:00Z';
  expect(next(rrule('freq=WeEkLy;byday=mo,Fr;BYHOUR=9;BYMINUTE=15;wkst=su'), friday)).toBe('2027-01-04T09:15:00.000Z');
  expect(next(rrule('FREQ=HOURLY;BYMINUTE=00'), friday)).toBe('2027-01-01T11:00:00.000Z');
  expect(next(rrule('FREQ=DAILY;INTERVAL=1;BYSECOND=0;'), friday)).toBe('2027-01-02T09:00:00.000Z');
  for (const expression of [
    'FREQ=WEEKLY', 'FREQ=DAILY;BYDAY=MO', 'FREQ=DAILY;COUNT=1', 'FREQ=HOURLY;BYHOUR=10',
    'FREQ=WEEKLY;BYDAY=MO,,FR', 'FREQ=DAILY;INTERVAL=2', 'FREQ=DAILY;BYHOUR=09;BYHOUR=12',
    'FREQ=DAILY;BYHOUR=0x10', 'FREQ=DAILY;BYMINUTE=60', 'FREQ=DAıLY', 'FREQ=DAILY;BYMINUTE=1,2',
  ]) expect(scheduleSchema.safeParse(rrule(expression)).success, expression).toBe(false);
});

test('named cron fields and recurring zone selection follow the destination calendar', () => {
  expect(next({ kind: 'cron', expression: '30 0 * JAN,feb MON-FRI', timeZone: 'Asia/Shanghai' }, '2027-01-01T00:00:00Z'))
    .toBe('2027-01-03T16:30:00.000Z');
  const zone = { timeZone: 'America/New_York' };
  const first = '2027-11-07T05:30:00.000Z';
  expect(next({ kind: 'rrule', expression: 'FREQ=DAILY;BYHOUR=2;BYMINUTE=30', ...zone }, '2027-03-14T05:00:00Z')).toBe('2027-03-14T07:30:00.000Z');
  expect(next({ kind: 'daily', time: '01:30', ...zone }, first)).toBe('2027-11-08T06:30:00.000Z');
  expect(next({ kind: 'hourly', minute: 30, ...zone }, first)).toBe('2027-11-07T06:30:00.000Z');
  expect(scheduleSchema.safeParse({ kind: 'daily', time: '01:30', timeZone: 'Unknown/Zone' }).success).toBe(false);
  for (const expression of ['0 0 * FEB2 *', '0 0 * * MO', '0 0 * * MON/FRI']) {
    expect(scheduleSchema.safeParse(cron(expression)).success).toBe(false);
  }
});
