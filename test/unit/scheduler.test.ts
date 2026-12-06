import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { FatalHandler } from '../../src/executor/executor.js';
import { noFaults } from '../../src/faults.js';
import type { Repository } from '../../src/repo/repository.js';
import { Scheduler, type SchedulerOptions } from '../../src/scheduler/scheduler.js';
import { FakeClock, captureLogger, makeSchedule, memoryRepo } from '../helpers/fakes.js';

const MIN = 60_000;
let clock: FakeClock;
let repo: Repository;
let logs: ReturnType<typeof captureLogger>;
let afterTick: Mock<() => void>;
let fatal: Mock<FatalHandler>;

const opts: SchedulerOptions = { maxTickMs: 1000, missedRowsCap: 100, maxConsecutiveFailures: 3 };
const make = (o: Partial<SchedulerOptions> = {}, fault = noFaults) =>
  new Scheduler(repo, clock, logs.log, fault, { ...opts, ...o }, afterTick, fatal);

beforeEach(() => {
  clock = new FakeClock();
  repo = memoryRepo().repo;
  logs = captureLogger();
  afterTick = vi.fn<() => void>();
  fatal = vi.fn<FatalHandler>();
});
afterEach(() => {
  vi.useRealTimers();
});

const runsOf = (id: string) => repo.listRuns(id, { limit: 1000 }).reverse();

describe('tick: claiming', () => {
  it('claims a due schedule once, moves next_due_at forward, and wakes the executor', () => {
    const s = makeSchedule(clock.t, { nextDueAt: clock.t + MIN });
    repo.insertSchedule(s);
    const sch = make();

    expect(sch.tick()).toHaveLength(0); // not due yet
    expect(afterTick).toHaveBeenCalledTimes(1); // executor is poked every tick anyway

    clock.advance(MIN);
    const [o] = sch.tick();
    expect(o).toMatchObject({ status: 'pending', dueAt: s.anchorAt + MIN, missed: 0 });
    expect(repo.getSchedule(s.id)?.nextDueAt).toBe(s.anchorAt + 2 * MIN);
    expect(runsOf(s.id).map((r) => [r.status, r.idempotencyKey])).toEqual([['pending', `${s.id}:2026-01-01T00:01:00.000Z`]]);
    expect(logs.events('run.claimed')).toHaveLength(1);
    expect(sch.lastTickAt).toBe(clock.t);

    expect(sch.tick()).toHaveLength(0); // same instant: nothing claimed twice
  });

  it('after downtime, runs the latest missed due time and records the others as missed (run_once)', () => {
    const s = makeSchedule(clock.t, { nextDueAt: clock.t + MIN });
    repo.insertSchedule(s);
    clock.advance(5 * MIN + 30_000); // down for 5 due times
    const [o] = make().tick();
    expect(o).toMatchObject({ status: 'pending', dueAt: s.anchorAt + 5 * MIN, missed: 4, missedTruncated: false });
    expect(runsOf(s.id).map((r) => r.status)).toEqual(['missed', 'missed', 'missed', 'missed', 'pending']);
    expect(runsOf(s.id)[0]?.statusReason).toMatch(/ran instead/);
    expect(logs.events('run.missed')[0]).toMatchObject({ count: 4, truncated: false });
  });

  it('caps missed rows per catch-up and says so in the log', () => {
    const s = makeSchedule(clock.t, { intervalSeconds: 1, nextDueAt: clock.t + 1000 });
    repo.insertSchedule(s);
    clock.advance(3600_000); // an hour of every-second due times
    const [o] = make({ missedRowsCap: 10 }).tick();
    expect(o).toMatchObject({ missed: 10, missedTruncated: true });
    expect(runsOf(s.id)).toHaveLength(11);
    expect(logs.events('run.missed')[0]?.msg).toMatch(/more than 10/);
  });

  it('overlap: a due time arriving while the previous run is active is skipped, with the reason and a log event', () => {
    const s = makeSchedule(clock.t, { nextDueAt: clock.t + MIN });
    repo.insertSchedule(s);
    const sch = make();
    clock.advance(MIN);
    const [first] = sch.tick();
    clock.advance(MIN);
    const [second] = sch.tick();
    expect(second).toMatchObject({ status: 'skipped', overlappedRunId: first?.runId });
    expect(runsOf(s.id)[1]).toMatchObject({ status: 'skipped', statusReason: `overlap: run ${first?.runId} was still pending` });
    expect(logs.events('run.skipped')[0]).toMatchObject({ reason: 'overlap', overlapped_run_id: first?.runId });
  });

  it('a due time already in the DB is never claimed again (UNIQUE), and that is logged', () => {
    const s = makeSchedule(clock.t, { nextDueAt: clock.t + MIN });
    repo.insertSchedule(s);
    const sch = make();
    clock.advance(MIN);
    sch.tick();
    // Simulate the clock jumping backwards: next_due_at is forced back to a claimed due time.
    repo.updateSchedule({ ...(repo.getSchedule(s.id) as any), nextDueAt: s.anchorAt + MIN });
    const [o] = sch.tick();
    expect(o?.status).toBe('duplicate');
    expect(runsOf(s.id)).toHaveLength(1);
    expect(logs.events('run.duplicate_claim_ignored')).toHaveLength(1);
  });

  it('a schedule that will never fire again is left with no next due time, and logged', () => {
    const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const s = makeSchedule(clock.t, { cron: '0 0 0 1 1 * 2026', intervalSeconds: null, nextDueAt: t0 });
    repo.insertSchedule(s);
    const [o] = make().tick();
    expect(o?.nextDueAt).toBeNull();
    expect(repo.getSchedule(s.id)?.nextDueAt).toBeNull();
    expect(logs.events('schedule.exhausted')).toHaveLength(1);
  });

  it('one broken schedule does not stop the others from being claimed', () => {
    const good = makeSchedule(clock.t, { nextDueAt: clock.t });
    const bad = makeSchedule(clock.t, { cron: '* * * * *', intervalSeconds: null, nextDueAt: clock.t });
    repo.insertSchedule(good);
    repo.insertSchedule(bad);
    // A cron the library rejects at runtime (e.g. after an upgrade): stored directly, bypassing validation.
    (repo as any).db.prepare(`UPDATE schedules SET cron = 'garbage' WHERE id = ?`).run(bad.id);
    const outcomes = make().tick();
    expect(outcomes.map((o) => o.schedule.id)).toEqual([good.id]);
    expect(runsOf(bad.id)).toHaveLength(0); // its savepoint rolled back cleanly
    expect(logs.events('schedule.claim_failed')[0]).toMatchObject({ schedule_id: bad.id });
  });

  it('the after_claim crash point fires only after the claim committed', () => {
    const s = makeSchedule(clock.t, { nextDueAt: clock.t });
    repo.insertSchedule(s);
    const fault = vi.fn((point: string): void => {
      if (point === 'after_claim') expect(runsOf(s.id)).toHaveLength(1);
    });
    make({}, fault).tick();
    expect(fault).toHaveBeenCalledWith('after_claim');
  });
});

describe('loop', () => {
  it('sleeps until the next due time (capped), ticks, and stops', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const s = makeSchedule(clock.t, { intervalSeconds: 1, nextDueAt: clock.t + 1000 });
    repo.insertSchedule(s);
    const sch = make();
    sch.start();
    expect(afterTick).toHaveBeenCalledTimes(1);
    clock.advance(1000);
    vi.advanceTimersByTime(1000);
    expect(runsOf(s.id)).toHaveLength(1);
    sch.stop();
    clock.advance(5000);
    vi.advanceTimersByTime(5000);
    expect(afterTick).toHaveBeenCalledTimes(2);
  });

  it('with nothing scheduled, sleeps the maximum tick; wake() re-plans immediately', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const sch = make();
    sch.wake(); // not running: no-op
    expect(afterTick).not.toHaveBeenCalled();
    sch.start();
    sch.wake();
    expect(afterTick).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1000);
    expect(afterTick).toHaveBeenCalledTimes(3);
    sch.stop();
    sch.stop(); // idempotent
  });

  it('a failed tick is logged and retried; repeated failures exit so the service restarts', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const boom = new Error('disk I/O error');
    vi.spyOn(repo, 'dueSchedules').mockImplementation(() => {
      throw boom;
    });
    vi.spyOn(repo, 'minNextDueAt').mockImplementation(() => {
      throw boom;
    });
    const sch = make({ maxConsecutiveFailures: 3 });
    sch.start();
    vi.advanceTimersByTime(1000);
    expect(logs.events('tick.failed').map((l) => l.consecutive_failures)).toEqual([1, 2]);
    expect(fatal).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(fatal).toHaveBeenCalledWith(boom, expect.objectContaining({ event: 'tick.failing_repeatedly', consecutive_failures: 3 }));
    vi.advanceTimersByTime(10_000);
    expect(logs.events('tick.failed')).toHaveLength(3); // stopped after the fatal
    expect(sch.lastTickAt).toBeNull(); // /healthz would report unhealthy meanwhile
  });

  it('bug B: a schedule whose claim always fails does not make the loop spin; the others are still claimed', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const bad = makeSchedule(clock.t, { cron: '* * * * *', intervalSeconds: null, nextDueAt: clock.t });
    repo.insertSchedule(bad);
    (repo as any).db.prepare(`UPDATE schedules SET cron = 'garbage' WHERE id = ?`).run(bad.id);
    const good = makeSchedule(clock.t, { intervalSeconds: 1, nextDueAt: clock.t + 500 });
    repo.insertSchedule(good);
    const sch = make();
    sch.start();
    // Before the fix, the overdue bad schedule made every delay 0: thousands of ticks here.
    vi.advanceTimersByTime(999);
    expect(logs.events('schedule.claim_failed')).toHaveLength(1);
    clock.advance(1000);
    vi.advanceTimersByTime(1);
    expect(logs.events('schedule.claim_failed')).toHaveLength(2); // one retry per full tick
    expect(runsOf(good.id)).toHaveLength(1); // claimed at most one tick late, not lost
    sch.stop();
  });

  it('bug B: failed ticks are spaced one full tick apart even while a schedule is overdue', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    repo.insertSchedule(makeSchedule(clock.t, { nextDueAt: clock.t - MIN })); // overdue: nextDelay() would be 0
    vi.spyOn(repo, 'dueSchedules').mockImplementation(() => {
      throw new Error('disk I/O error');
    });
    const sch = make({ maxConsecutiveFailures: 3 });
    sch.start();
    // Before the fix, all three failures and the fatal exit happened at once.
    vi.advanceTimersByTime(999);
    expect(logs.events('tick.failed')).toHaveLength(1);
    expect(fatal).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2001);
    expect(logs.events('tick.failed')).toHaveLength(3);
    expect(fatal).toHaveBeenCalledTimes(1);
  });

  it('if the delay query fails after a good tick, the loop waits a full tick and keeps going', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(repo, 'minNextDueAt').mockImplementationOnce(() => {
      throw new Error('disk I/O error');
    });
    const sch = make();
    sch.start();
    expect(afterTick).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(999);
    expect(afterTick).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(afterTick).toHaveBeenCalledTimes(2); // not crashed, not stopped
    expect(fatal).not.toHaveBeenCalled();
    sch.stop();
  });

  it('a success resets the failure count', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const spy = vi.spyOn(repo, 'dueSchedules');
    spy.mockImplementationOnce(() => {
      throw new Error('x');
    });
    spy.mockImplementationOnce(() => {
      throw new Error('x');
    });
    const sch = make({ maxConsecutiveFailures: 3 });
    sch.start(); // fail 1
    vi.advanceTimersByTime(1000); // fail 2
    vi.advanceTimersByTime(1000); // success
    spy.mockImplementationOnce(() => {
      throw new Error('x');
    });
    vi.advanceTimersByTime(1000); // fail 1 again
    expect(logs.events('tick.failed').map((l) => l.consecutive_failures)).toEqual([1, 2, 1]);
    expect(fatal).not.toHaveBeenCalled();
    sch.stop();
  });
});
