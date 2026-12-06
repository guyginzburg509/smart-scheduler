import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Schedule } from '../../src/domain/schedule.js';
import { Executor, runOutcome, toResult, type ExecutorOptions, type FatalHandler } from '../../src/executor/executor.js';
import type { FaultInjector } from '../../src/faults.js';
import { idempotencyKey, newId } from '../../src/ids.js';
import type { Repository } from '../../src/repo/repository.js';
import { FakeClock, FakeProbe, FakeSpawner, captureLogger, flush, makeSchedule, memoryRepo } from '../helpers/fakes.js';

let clock: FakeClock;
let repo: Repository;
let spawner: FakeSpawner;
let probe: FakeProbe;
let logs: ReturnType<typeof captureLogger>;
let fatal: Mock<FatalHandler>;
let fault: Mock<FaultInjector>;

const opts: ExecutorOptions = { bootId: 'boot-1', maxConcurrent: 8, killGraceMs: 10_000, baseEnv: { PATH: '/bin', HOME: '/h', LANG: 'C' } };
const make = (o: Partial<ExecutorOptions> = {}) => new Executor(repo, clock, logs.log, fault, spawner, probe, { ...opts, ...o }, fatal);

/** A schedule with one pending run due now. */
function pending(over: Partial<Schedule> = {}): { schedule: Schedule; runId: string } {
  const schedule = makeSchedule(clock.t, over);
  repo.insertSchedule(schedule);
  const runId = newId();
  repo.insertRun({
    id: runId,
    scheduleId: schedule.id,
    dueAt: clock.t - 5,
    scheduleRevision: 1,
    idempotencyKey: idempotencyKey(schedule.id, clock.t - 5),
    status: 'pending',
    statusReason: null,
    finishedAt: null,
    createdAt: clock.t,
  });
  return { schedule, runId };
}

const attempts = (runId: string) => repo.listAttempts(runId);

beforeEach(() => {
  clock = new FakeClock();
  repo = memoryRepo().repo;
  spawner = new FakeSpawner();
  probe = new FakeProbe();
  logs = captureLogger();
  fatal = vi.fn<FatalHandler>();
  fault = vi.fn<FaultInjector>();
});
afterEach(() => vi.useRealTimers());

describe('one attempt, start to finish', () => {
  it('writes the attempt BEFORE spawning, saves the pid after, and records success', async () => {
    const { schedule, runId } = pending({ env: { A: '1' }, secretEnv: { S: 'x' }, cwd: '/w', timezone: 'Asia/Jerusalem' });
    probe.ticks.set(1000, 555);
    spawner.spawn = vi.fn(spawner.spawn.bind(spawner)).mockImplementation((req) => {
      // Write-ahead: when the command starts, the DB already says "running".
      expect(repo.getRun(runId)?.status).toBe('running');
      expect(attempts(runId)[0]?.status).toBe('running');
      return FakeSpawner.prototype.spawn.call(spawner, req);
    });
    const ex = make();
    ex.pump();
    expect(ex.activeCount).toBe(1);
    expect(attempts(runId)[0]).toMatchObject({ attemptNo: 1, bootId: 'boot-1', pid: 1000, pgid: 1000, procStartTicks: 555 });

    const req = spawner.requests[0];
    expect(req).toMatchObject({ command: schedule.command, cwd: '/w' });
    expect(req?.env).toEqual({
      PATH: '/bin',
      HOME: '/h',
      LANG: 'C',
      TZ: 'Asia/Jerusalem',
      A: '1',
      S: 'x',
      SCHEDULER_SCHEDULE_ID: schedule.id,
      SCHEDULER_SCHEDULE_NAME: schedule.name,
      SCHEDULER_RUN_ID: runId,
      SCHEDULER_ATTEMPT: '1',
      SCHEDULER_DUE_AT: new Date(clock.t - 5).toISOString(),
      SCHEDULER_IDEMPOTENCY_KEY: idempotencyKey(schedule.id, clock.t - 5),
    });

    clock.advance(250);
    spawner.last.exit({ kind: 'exit', code: 0, signal: null });
    await flush();
    expect(repo.getRun(runId)).toMatchObject({ status: 'succeeded', statusReason: null, exitCode: 0, durationMs: 250 });
    expect(spawner.last.signals).toEqual(['SIGKILL']); // leftover background processes are killed
    expect(ex.activeCount).toBe(0);
    expect(logs.events('run.started')[0]).toMatchObject({ possible_duplicate: false, lateness_ms: 5 });
    expect(logs.events('run.finished')[0]).toMatchObject({ status: 'succeeded' });
    expect(logs.events('run.output')[0]).toMatchObject({ stdout_tail: 'out', stderr_tail: 'err' });
    expect(fault.mock.calls.map((c) => c[0])).toEqual(['after_start', 'after_spawn', 'while_running', 'before_finish']);
  });

  it.each([
    [{ kind: 'exit', code: 3, signal: null }, 'failed', 'exit code 3'],
    [{ kind: 'exit', code: null, signal: 'SIGSEGV' }, 'failed', 'killed by signal SIGSEGV'],
    [{ kind: 'error', error: 'spawn /bin/sh ENOENT' }, 'failed', 'could not start: spawn /bin/sh ENOENT'],
  ] as const)('records %j as %s', async (exit, status, reason) => {
    const { runId } = pending();
    make().pump();
    spawner.last.exit(exit);
    await flush();
    expect(repo.getRun(runId)).toMatchObject({ status, statusReason: reason });
  });

  it('a re-attempt is logged as a possible duplicate with the same key', async () => {
    const { runId } = pending();
    // attempt 1 was interrupted by a crash in an earlier boot
    repo.markRunRunning(runId, 'old', 1);
    repo.insertAttempt({ id: 'old', runId, attemptNo: 1, bootId: 'boot-0', startedAt: clock.t });
    repo.interruptAttempt('old', 'crash', clock.t);
    repo.settleInterruptedRun(runId, 'pending', null, clock.t);
    make().pump();
    expect(spawner.requests[0]?.env.SCHEDULER_ATTEMPT).toBe('2');
    expect(logs.events('run.started')[0]).toMatchObject({ attempt: 2, possible_duplicate: true });
  });

  it('a pid that cannot be saved is logged, and the run still completes', async () => {
    const { runId } = pending();
    vi.spyOn(repo, 'setAttemptProcess').mockImplementation(() => {
      throw new Error('disk full');
    });
    make().pump();
    expect(logs.events('attempt.pid_not_saved')).toHaveLength(1);
    spawner.last.exit({ kind: 'exit', code: 0, signal: null });
    await flush();
    expect(repo.getRun(runId)?.status).toBe('succeeded');
  });
});

describe('failure handling', () => {
  it('spawn() throwing after the attempt was saved is recorded as spawn_failed, never left running', async () => {
    const { runId } = pending();
    spawner.throwNext = new TypeError('The argument contains null bytes');
    make().pump();
    await flush();
    expect(attempts(runId)[0]).toMatchObject({ status: 'spawn_failed', error: 'The argument contains null bytes' });
    expect(repo.getRun(runId)?.status).toBe('failed');
  });

  it('a non-Error thrown by spawn() is recorded too', async () => {
    const { runId } = pending();
    spawner.spawn = () => {
      throw 'weird';
    };
    make().pump();
    await flush();
    expect(attempts(runId)[0]?.error).toBe('weird');
  });

  it('if the result cannot be saved, the fatal handler runs (the process will exit and recovery re-runs it)', async () => {
    const { runId } = pending();
    const boom = new Error('SQLITE_FULL');
    vi.spyOn(repo, 'finishAttempt').mockImplementation(() => {
      throw boom;
    });
    make().pump();
    spawner.last.exit({ kind: 'exit', code: 0, signal: null });
    await flush();
    expect(fatal).toHaveBeenCalledWith(boom, expect.objectContaining({ event: 'run.result_not_saved', run_id: runId }));
    expect(attempts(runId)[0]?.status).toBe('running'); // nothing half-written
  });

  it('if starting a run fails (DB error), pump logs it and does not throw; the run stays pending', () => {
    const { runId } = pending();
    vi.spyOn(repo, 'insertAttempt').mockImplementationOnce(() => {
      throw new Error('SQLITE_IOERR');
    });
    const ex = make();
    expect(() => ex.pump()).not.toThrow();
    expect(logs.events('executor.start_failed')).toHaveLength(1);
    expect(repo.getRun(runId)?.status).toBe('pending'); // T2 rolled back
    ex.pump(); // the next tick retries
    expect(repo.getRun(runId)?.status).toBe('running');
  });

  it('timeout: SIGTERM to the group, SIGKILL after the grace period, status timed_out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { runId } = pending({ timeoutSeconds: 5 });
    spawner.diesOn = ['SIGKILL']; // ignores SIGTERM
    make({ killGraceMs: 2000 }).pump();
    vi.advanceTimersByTime(5000);
    expect(spawner.last.signals).toEqual(['SIGTERM']);
    expect(logs.events('run.timeout')).toHaveLength(1);
    vi.advanceTimersByTime(2000);
    expect(spawner.last.signals).toEqual(['SIGTERM', 'SIGKILL']);
    await flush();
    expect(repo.getRun(runId)).toMatchObject({ status: 'timed_out', signal: 'SIGKILL' });
  });
});

describe('pool', () => {
  it('runs at most maxConcurrent at once; the rest wait as pending and start as slots free up', async () => {
    const runs = [pending(), pending(), pending()].map((p) => p.runId);
    const ex = make({ maxConcurrent: 2 });
    ex.pump();
    expect(spawner.children).toHaveLength(2);
    expect(repo.getRun(runs[2] as string)?.status).toBe('pending');
    spawner.children[0]?.exit({ kind: 'exit', code: 0, signal: null });
    await flush();
    expect(spawner.children).toHaveLength(3);
  });
});

describe('graceful shutdown', () => {
  it('returns at once when nothing runs, and starts nothing afterwards', async () => {
    const ex = make();
    await ex.shutdown(1000);
    pending();
    ex.pump();
    expect(spawner.children).toHaveLength(0);
  });

  it('waits for running commands that finish within the grace period', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { runId } = pending();
    const ex = make();
    ex.pump();
    const done = ex.shutdown(30_000);
    spawner.last.exit({ kind: 'exit', code: 0, signal: null });
    await done;
    expect(repo.getRun(runId)?.status).toBe('succeeded');
  });

  it('interrupts commands still running after the grace period: cause shutdown, run back to pending, result discarded', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { runId } = pending();
    spawner.diesOn = ['SIGKILL']; // ignores SIGTERM, so the SIGKILL escalation is exercised too
    const ex = make({ killGraceMs: 1000 });
    ex.pump();
    const done = ex.shutdown(5000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(attempts(runId)[0]).toMatchObject({ status: 'interrupted', interruptCause: 'shutdown' });
    expect(repo.getRun(runId)?.status).toBe('pending');
    expect(spawner.last.signals).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(spawner.last.signals).toContain('SIGKILL');
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(logs.events('run.interrupted')[0]).toMatchObject({ cause: 'shutdown' });
    expect(logs.events('run.result_discarded')).toHaveLength(1);
    expect(attempts(runId)[0]?.status).toBe('interrupted'); // the late exit did not overwrite it
  });

  it('race: a command that finished at the very end of the grace period keeps its real result', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { runId } = pending();
    const ex = make({ killGraceMs: 1000 });
    ex.pump();
    // The result is committed by T3 just before shutdown tries to interrupt the attempt.
    const realInterrupt = repo.interruptAttempt.bind(repo);
    vi.spyOn(repo, 'interruptAttempt').mockImplementation((id, cause, now) => {
      repo.finishAttempt(id, { status: 'succeeded', finishedAt: now, durationMs: 1, exitCode: 0, signal: null, error: null });
      repo.finishRun(runId, 'succeeded', null, now);
      return realInterrupt(id, cause, now);
    });
    const done = ex.shutdown(5000);
    await vi.advanceTimersByTimeAsync(8000);
    await done;
    expect(repo.getRun(runId)?.status).toBe('succeeded'); // not put back to pending, not re-run
    expect(attempts(runId)[0]?.status).toBe('succeeded');
  });

  it('bug A: a schedule deleted mid-run, then a graceful restart: its run is canceled, never started again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { schedule, runId } = pending();
    const ex = make({ killGraceMs: 1000 });
    ex.pump();
    // Deleted while running (delete lets a running run finish), then a deploy interrupts it.
    repo.updateSchedule({ ...schedule, deletedAt: clock.t, nextDueAt: null });
    const done = ex.shutdown(5000);
    await vi.advanceTimersByTimeAsync(8000);
    await done;
    expect(repo.getRun(runId)?.status).toBe('pending'); // shutdown re-queues without looking at the schedule

    // Next boot: another schedule also has a pending run, due later.
    clock.advance(1000);
    const other = pending();
    spawner.requests.length = 0;
    make().pump();
    expect(repo.getRun(runId)).toMatchObject({ status: 'canceled', statusReason: 'schedule deleted' });
    expect(attempts(runId)).toHaveLength(1); // only the interrupted attempt; no second one
    expect(spawner.requests.map((r) => r.env.SCHEDULER_RUN_ID)).toEqual([other.runId]); // the queue moved on
    expect(logs.events('run.canceled')[0]).toMatchObject({ run_id: runId, reason: 'schedule deleted' });
  });
});

describe('result mapping', () => {
  it('toResult', () => {
    expect(toResult({ kind: 'exit', code: 0, signal: null }, false, 9, 1)).toMatchObject({ status: 'succeeded', exitCode: 0 });
    expect(toResult({ kind: 'exit', code: 1, signal: null }, false, 9, 1).status).toBe('failed');
    expect(toResult({ kind: 'exit', code: null, signal: 'SIGTERM' }, true, 9, 1).status).toBe('timed_out');
    expect(toResult({ kind: 'error', error: 'x' }, false, 9, 1)).toMatchObject({ status: 'spawn_failed', error: 'x' });
  });

  it('runOutcome', () => {
    const r = toResult({ kind: 'exit', code: 0, signal: null }, false, 9, 1);
    expect(runOutcome(r)).toEqual({ runStatus: 'succeeded', reason: null });
    expect(runOutcome({ ...r, status: 'timed_out' }).runStatus).toBe('timed_out');
  });
});
