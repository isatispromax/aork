// Adapted from Orca automation-schedule-calendar.ts. See ../third-party/orca/LICENSE.
const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;

export function knownZone(timeZone: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return !/^[+-]/.test(timeZone);
  } catch {
    return false;
  }
}

/** Wall times are kept as UTC fields, so scanning even decades of sparse cron dates
 * needs no Intl calls until a day matches. Only matching instants need their offset. */
export function calendar(timeZone?: string) {
  const format = timeZone && new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  });
  const offsets = new Map<number, number>();
  function offsetAt(timestamp: number): number {
    if (!format) return -new Date(timestamp).getTimezoneOffset() * MINUTE;
    // All supported modern offset changes occur on quarter-hour boundaries.
    const bucket = Math.floor(timestamp / (15 * MINUTE)) * 15 * MINUTE;
    const cached = offsets.get(bucket);
    if (cached !== undefined) return cached;
    const p = Object.fromEntries(format.formatToParts(bucket).map(part => [part.type, Number(part.value)]));
    const offset = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!) - bucket;
    offsets.set(bucket, offset);
    return offset;
  }
  return {
    wall(instant: number) { return instant + offsetAt(instant); },
    instant(wall: number) {
      // The first pass of a repeated hour wins. A skipped time shifts forward by the gap.
      const before = offsetAt(wall - DAY);
      const after = offsetAt(wall + DAY);
      if (before === after) return wall - before;
      const first = wall - before;
      const second = wall - after;
      const firstFits = offsetAt(first) === before;
      const secondFits = offsetAt(second) === after;
      return secondFits ? (firstFits ? Math.min(first, second) : second) : first;
    },
  };
}
