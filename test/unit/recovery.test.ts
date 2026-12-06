import { beforeEach, describe, expect, it } from 'vitest';
import { idempotencyKey, newId } from '../../src/ids.js';
import { recover } from '../../src/recovery/recovery.js';
import type { Repository } from '../../src/repo/repository.js';
import { FakeClock, FakeProbe, captureLogger, makeSchedule, memoryRepo } from '../helpers/fakes.js';

let clock: FakeClock;
let repo: Repository;
let probe: FakeProbe;
let logs: ReturnType<typeof captureLogger>;

const run = (bootId = 'dead-boot') => recover(repo, probe, clock, logs.log, { bootId, maxCrashAttempts: 3 });

/** A run whose latest attempt is still "running" from a boot that died. */
function crashedRun(opts: { pid?: number; ticks?: number; priorCrashes?: number; priorShutdowns?: number; deleted?: boolean } = {}) {
  const s = makeSchedule(clock.t, opts.deleted ? { deletedAt: clock.t } : {});
  repo.insertSchedule(s);
  const runId = newId();
  repo.insertRun({ id: runId, scheduleId: s.id, dueAt: clock.t, scheduleRevision: 1, idempotencyKey: idempotencyKey(s.id, clock.t), status: 'pending', statusReason: null, finishedAt: null, createdAt: clock.t });
  const causes = [...Array(opts.priorCrashes ?? 0).fill('crash'), ...Array(opts.priorShutdowns ?? 0).fill('shutdown')] as ('crash' | 'shutdown')[];
  let n = 0;
  for (const cause of causes) {
    const id = newId();
    repo.markRunRunning(runId, id, 1);
    repo.insertAttempt({ id, runId, attemptNo: ++n, bootId: `old-${n}`, startedAt: clock.t });
    repo.interruptAttempt(id, cause, clock.t);
    repo.settleInterruptedRun(runId, 'pending', null, clock.t);
  }
  const attemptId = newId();
  repo.markRunRunning(runId, attemptId, 1);
  repo.insertAttempt({ id: attemptId, runId, attemptNo: n + 1, bootId: 'dead-boot', startedAt: clock.t });
  if (opts.pid !== undefined) repo.setAttemptProcess(attemptId, opts.pid, opts.pid, opts.ticks ?? null);
  return { runId, attemptId, scheduleId: s.id };
}

beforeEach(() => {
  clock = new FakeClock();
  repo = memoryRepo().repo;
  probe = new FakeProbe();
  logs = captureLogger();
});

describe('recovery', () => {
  it('re-queues a run whose attempt died with the previous boot (same idempotency key, next attempt)', () => {
    const { runId, attemptId } = crashedRun();
    const report = run('new-boot');
    expect(report).toMatchObject({ interrupted: 1, requeued: 1 });
    expect(repo.getRun(runId)).toMatchObject({ status: 'pending', attemptCount: 1 });
    expect(repo.listAttempts(runId)[0]).toMatchObject({ id: attemptId, status: 'interrupted', interruptCause: 'crash' });
    expect(logs.events('run.interrupted')[0]).toMatchObject({ cause: 'crash', next: 'pending', dead_boot_id: 'dead-boot' });
  });

  it('kills the orphaned process group only when pid AND process start time match', () => {
    crashedRun({ pid: 4242, ticks: 99 });
    probe.ticks.set(4242, 99);
    expect(run('new-boot').orphansKilled).toBe(1);
    expect(probe.killed).toEqual([{ pgid: 4242, signal: 'SIGKILL' }]);
    expect(logs.events('recovery.orphan_killed')).toHaveLength(1);
  });

  it.each([
    ['the pid was reused by another process (start time differs)', { pid: 4242, ticks: 99 }, 100],
    ['the process is gone', { pid: 4242, ticks: 99 }, undefined],
    ['no start time was recorded (not Linux)', { pid: 4242 }, 99],
    ['no pid was recorded (crash before it was saved)', {}, undefined],
  ])('never kills when %s', (_why, opts, liveTicks) => {
    crashedRun(opts);
    if (liveTicks !== undefined) probe.ticks.set(4242, liveTicks);
    run('new-boot');
    expect(probe.killed).toEqual([]);
  });

  it('abandons a run after MAX_CRASH_ATTEMPTS crash interruptions (poison pill)', () => {
    const { runId } = crashedRun({ priorCrashes: 2 });
    expect(run('new-boot')).toMatchObject({ abandoned: 1, requeued: 0 });
    expect(repo.getRun(runId)).toMatchObject({ status: 'abandoned', statusReason: 'crash-retry cap reached (3 attempts interrupted by crashes)' });
    expect(logs.events('run.abandoned')).toHaveLength(1);
  });

  it('interruptions by graceful shutdown (deploys) do not count toward the cap', () => {
    const { runId } = crashedRun({ priorShutdowns: 5, priorCrashes: 1 });
    run('new-boot');
    expect(repo.getRun(runId)?.status).toBe('pending');
  });

  it('cancels instead of re-running when the schedule was deleted', () => {
    const { runId } = crashedRun({ deleted: true });
    expect(run('new-boot')).toMatchObject({ canceled: 1 });
    expect(repo.getRun(runId)).toMatchObject({ status: 'canceled', statusReason: 'schedule deleted' });
    expect(logs.events('run.interrupted')[0]?.msg).toMatch(/canceled/);
  });

  it('leaves attempts of the current boot alone, and is idempotent', () => {
    crashedRun();
    expect(run('dead-boot').interrupted).toBe(0); // "dead-boot" is us here
    run('new-boot');
    expect(run('new-boot').interrupted).toBe(0); // second pass finds nothing
  });

  it('repairs a run marked running with no running attempt', () => {
    const { runId, attemptId } = crashedRun();
    repo.interruptAttempt(attemptId, 'crash', clock.t); // attempt settled, run left "running"
    expect(run('new-boot').repairedRuns).toBe(1);
    expect(repo.getRun(runId)?.status).toBe('pending');
    expect(logs.events('recovery.repaired_run')).toHaveLength(1);
  });
});
