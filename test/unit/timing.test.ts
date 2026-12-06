import { describe, expect, it } from 'vitest';
import { cronProblem, dueTimesBetween, isValidTimeZone, latestDueBetween, nextDueAfter, type Timing } from '../../src/domain/timing.js';

const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const interval = (seconds: number, anchorAt = T0): Timing => ({ cron: null, intervalSeconds: seconds, timezone: 'UTC', anchorAt });
const cron = (expr: string, timezone = 'UTC'): Timing => ({ cron: expr, intervalSeconds: null, timezone, anchorAt: T0 });

describe('interval schedules', () => {
  const t = interval(60);

  it('first due time is one interval after the anchor, never the anchor itself', () => {
    expect(nextDueAfter(t, T0)).toBe(T0 + 60_000);
    expect(nextDueAfter(t, T0 - 5_000)).toBe(T0 + 60_000);
  });

  it('due times are anchor + k*interval: no drift from late ticks or long runs', () => {
    expect(nextDueAfter(t, T0 + 60_000)).toBe(T0 + 120_000);
    expect(nextDueAfter(t, T0 + 61_234)).toBe(T0 + 120_000);
    expect(nextDueAfter(t, T0 + 10 * 60_000 - 1)).toBe(T0 + 10 * 60_000);
  });

  it('latestDueBetween finds the latest passed due time within the window', () => {
    expect(latestDueBetween(t, T0, T0 + 185_000)).toBe(T0 + 180_000);
    expect(latestDueBetween(t, T0, T0 + 180_000)).toBe(T0 + 180_000); // inclusive
    expect(latestDueBetween(t, T0, T0 + 59_999)).toBeNull(); // nothing due yet
    expect(latestDueBetween(t, T0 + 181_000, T0 + 185_000)).toBeNull(); // before notBefore
  });

  it('dueTimesBetween lists [from, until), oldest first, with a cap', () => {
    expect(dueTimesBetween(t, T0 + 60_000, T0 + 240_000, 10)).toEqual({ times: [T0 + 60_000, T0 + 120_000, T0 + 180_000], truncated: false });
    expect(dueTimesBetween(t, T0 + 60_000, T0 + 240_000, 2)).toEqual({ times: [T0 + 60_000, T0 + 120_000], truncated: true });
    expect(dueTimesBetween(t, T0 + 60_000, T0 + 60_000, 10)).toEqual({ times: [], truncated: false });
    expect(dueTimesBetween(t, T0 + 60_000, T0 + 120_000, 0)).toEqual({ times: [], truncated: true });
  });
});

describe('cron schedules', () => {
  it('is evaluated in the schedule timezone', () => {
    // 09:00 in Jerusalem (UTC+2 in January) is 07:00 UTC.
    expect(iso(nextDueAfter(cron('0 9 * * *', 'Asia/Jerusalem'), T0))).toBe('2026-01-01T07:00:00.000Z');
  });

  it('supports 6-field (seconds) expressions', () => {
    expect(nextDueAfter(cron('*/5 * * * * *'), T0 + 1_000)).toBe(T0 + 5_000);
  });

  it('nextDueAfter is strictly after; latestDueBetween is inclusive', () => {
    const t = cron('0 * * * *');
    expect(nextDueAfter(t, T0)).toBe(T0 + 3_600_000);
    expect(latestDueBetween(t, T0, T0 + 3_600_000)).toBe(T0 + 3_600_000);
    expect(latestDueBetween(t, T0, T0 + 3 * 3_600_000 + 5)).toBe(T0 + 3 * 3_600_000);
    expect(latestDueBetween(t, T0 + 1, T0 + 3_599_999)).toBeNull();
  });

  it('latestDueBetween is null for a cron that has not fired yet at all', () => {
    const t = cron('0 0 0 1 1 * 2027'); // only 2027-01-01
    expect(latestDueBetween(t, 0, T0)).toBeNull();
  });

  it('DST spring forward: a local time that does not exist fires at the first valid instant after the gap (pinned croner behaviour)', () => {
    // Europe/Berlin 2026-03-29: clocks jump 02:00 -> 03:00, so "30 2 * * *" has no 02:30 that day.
    // croner fires at 03:00 local (01:00 UTC), not 03:30, and not skipped. Pinned so an upgrade can't change it silently.
    const t = cron('30 2 * * *', 'Europe/Berlin');
    const due = nextDueAfter(t, Date.UTC(2026, 2, 28, 12));
    expect(iso(due)).toBe('2026-03-29T01:00:00.000Z');
    // The next day is back to normal: 02:30 CEST = 00:30 UTC.
    expect(iso(nextDueAfter(t, due as number))).toBe('2026-03-30T00:30:00.000Z');
  });

  it('DST fall back: the repeated hour gives distinct UTC instants, so no instant is claimed twice', () => {
    // Europe/Berlin 2026-10-25: 03:00 -> 02:00. Collect the due times around the switch.
    const t = cron('30 * * * *', 'Europe/Berlin');
    const { times } = dueTimesBetween(t, Date.UTC(2026, 9, 24, 23), Date.UTC(2026, 9, 25, 3), 20);
    expect(new Set(times).size).toBe(times.length);
    expect(times.every((x, i) => i === 0 || x > (times[i - 1] as number))).toBe(true);
  });

  it('returns null when the schedule never fires again', () => {
    // 7 fields (sec min hour day month weekday year): fires once, at 2026-01-01 00:00:00 UTC = T0.
    const t = cron('0 0 0 1 1 * 2026');
    expect(nextDueAfter(t, T0 - 1)).toBe(T0);
    expect(nextDueAfter(t, T0)).toBeNull();
  });
});

describe('validation helpers', () => {
  it('cronProblem accepts valid cron and explains invalid or never-firing ones', () => {
    expect(cronProblem('*/5 * * * *', 'UTC', T0)).toBeNull();
    expect(cronProblem('not a cron', 'UTC', T0)).toMatch(/five, six, or seven/);
    expect(cronProblem('0 0 30 2 *', 'UTC', T0)).toBe('cron expression never fires');
  });

  it('isValidTimeZone', () => {
    expect(isValidTimeZone('Asia/Jerusalem')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Mars/Base')).toBe(false);
  });
});
