import { Cron } from 'croner';

/**
 * Pure due-time arithmetic. All values are UTC epoch ms.
 *
 * - Interval schedules are due at `anchorAt + k * interval` (k >= 1). Due times never drift with
 *   how long a run took or how late a tick was.
 * - Cron schedules are evaluated in the schedule's IANA timezone by croner (we don't parse cron
 *   ourselves). DST: a local time that doesn't exist (spring forward) fires at the next valid
 *   instant; due times are UTC instants, so two real instants are always two runs.
 */
export interface Timing {
  cron: string | null;
  intervalSeconds: number | null;
  timezone: string;
  anchorAt: number;
}

const cronFor = (t: Timing): Cron => new Cron(t.cron as string, { timezone: t.timezone });

/** Returns a human-readable problem with this cron expression, or null if it is usable. */
export function cronProblem(expr: string, timezone: string, now: number): string | null {
  let cron: Cron;
  try {
    cron = new Cron(expr, { timezone });
  } catch (err) {
    return (err as Error).message;
  }
  return cron.nextRun(new Date(now)) === null ? 'cron expression never fires' : null;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The first due time strictly after `after`, or null if the schedule never fires again. */
export function nextDueAfter(t: Timing, after: number): number | null {
  if (t.intervalSeconds !== null) {
    const step = t.intervalSeconds * 1000;
    const k = Math.max(1, Math.floor((after - t.anchorAt) / step) + 1);
    return t.anchorAt + k * step;
  }
  return cronFor(t).nextRun(new Date(after))?.getTime() ?? null;
}

/** The latest due time d with notBefore <= d <= at, or null if there is none. */
export function latestDueBetween(t: Timing, notBefore: number, at: number): number | null {
  let latest: number | null;
  if (t.intervalSeconds !== null) {
    const step = t.intervalSeconds * 1000;
    const k = Math.floor((at - t.anchorAt) / step);
    latest = k >= 1 ? t.anchorAt + k * step : null;
  } else {
    // previousRuns is strictly before its reference, so +1 ms makes `at` itself count.
    latest = cronFor(t).previousRuns(1, new Date(at + 1))[0]?.getTime() ?? null;
  }
  return latest !== null && latest >= notBefore ? latest : null;
}

/**
 * Due times d with from <= d < until, oldest first, at most `limit` of them.
 * `truncated` is true when more exist past the limit.
 */
export function dueTimesBetween(
  t: Timing,
  from: number,
  until: number,
  limit: number,
): { times: number[]; truncated: boolean } {
  const times: number[] = [];
  let d = nextDueAfter(t, from - 1);
  while (d !== null && d < until) {
    if (times.length === limit) return { times, truncated: true };
    times.push(d);
    d = nextDueAfter(t, d);
  }
  return { times, truncated: false };
}
