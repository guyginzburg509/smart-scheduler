import type { Logger } from 'pino';
import type { Clock } from '../clock.js';
import { timingOf, type Schedule } from '../domain/schedule.js';
import { dueTimesBetween, latestDueBetween, nextDueAfter } from '../domain/timing.js';
import type { FaultInjector } from '../faults.js';
import { idempotencyKey, newId } from '../ids.js';
import type { Repository } from '../repo/repository.js';

export interface SchedulerOptions {
  maxTickMs: number;
  missedRowsCap: number;
}

/** What one claim did for one schedule; used for logging after the transaction commits. */
interface ClaimOutcome {
  schedule: Schedule;
  runId: string;
  dueAt: number;
  status: 'pending' | 'skipped' | 'duplicate';
  overlappedRunId: string | null;
  missed: number;
  missedTruncated: boolean;
  nextDueAt: number | null;
}

/**
 * The tick loop: turns due times into durable `runs` rows (T1 in DESIGN.md §4.1).
 *
 * Every due schedule is claimed in ONE transaction. A due time can never be claimed twice: the
 * runs table has UNIQUE(schedule_id, due_at) and next_due_at moves forward by compare-and-set.
 *
 * Phase 1 rules:
 *  - Misfire `run_once` (§4.2): if several due times passed (downtime), the latest one runs and the
 *    earlier ones are recorded as `missed`, so the gap is visible in history.
 *  - Overlap `skip` (§4.3): if the schedule still has a pending or running run, the new due time is
 *    recorded as `skipped` with reason `overlap`, and logged.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private _lastTickAt: number | null = null;

  constructor(
    private readonly repo: Repository,
    private readonly clock: Clock,
    private readonly log: Logger,
    private readonly fault: FaultInjector,
    private readonly opts: SchedulerOptions,
    /** Called after a tick that created pending runs (wakes the executor). */
    private readonly onClaimed: () => void,
  ) {}

  get lastTickAt(): number | null {
    return this._lastTickAt;
  }

  start(): void {
    this.running = true;
    this.loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Re-plan the next wake-up now (a schedule was created, resumed or imported). */
  wake(): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.loop();
  }

  private loop(): void {
    this.timer = null;
    if (!this.running) return;
    try {
      this.tick();
    } catch (err) {
      // A failed tick changes nothing (the transaction rolled back); the next tick retries.
      this.log.error({ event: 'tick.failed', err }, 'scheduler tick failed');
    }
    const now = this.clock.now();
    const next = this.repo.minNextDueAt();
    const delay = next === null ? this.opts.maxTickMs : Math.min(Math.max(next - now, 0), this.opts.maxTickMs);
    this.timer = setTimeout(() => this.loop(), delay);
  }

  /** Claims every due schedule. Public so tests can drive it with a fake clock. */
  tick(): ClaimOutcome[] {
    const now = this.clock.now();
    const outcomes = this.repo.transaction(() =>
      this.repo.dueSchedules(now).map((s) => this.claim(s, now)),
    );
    this._lastTickAt = now;
    if (outcomes.length === 0) return outcomes;

    this.fault('after_claim');
    for (const o of outcomes) this.logOutcome(o);
    if (outcomes.some((o) => o.status === 'pending')) this.onClaimed();
    return outcomes;
  }

  private claim(s: Schedule, now: number): ClaimOutcome {
    const expected = s.nextDueAt as number;
    const timing = timingOf(s);
    // The due time that runs: the latest one that has passed (misfire rule run_once).
    const dueAt = latestDueBetween(timing, expected, now) ?? expected;
    const missed = dueTimesBetween(timing, expected, dueAt, this.opts.missedRowsCap);

    for (const missedAt of missed.times) {
      this.repo.insertRun({
        id: newId(),
        scheduleId: s.id,
        dueAt: missedAt,
        scheduleRevision: s.revision,
        idempotencyKey: idempotencyKey(s.id, missedAt),
        status: 'missed',
        statusReason: `not run: due while the service was down or busy; due time ${new Date(dueAt).toISOString()} ran instead`,
        finishedAt: now,
        createdAt: now,
      });
    }

    const active = this.repo.activeRun(s.id);
    const runId = newId();
    const inserted = this.repo.insertRun({
      id: runId,
      scheduleId: s.id,
      dueAt,
      scheduleRevision: s.revision,
      idempotencyKey: idempotencyKey(s.id, dueAt),
      status: active ? 'skipped' : 'pending',
      statusReason: active ? `overlap: run ${active.id} was still ${active.status}` : null,
      finishedAt: active ? now : null,
      createdAt: now,
    });

    const nextDueAt = nextDueAfter(timing, now);
    this.repo.casNextDueAt(s.id, expected, nextDueAt, now);

    return {
      schedule: s,
      runId,
      dueAt,
      // 'duplicate': the DB already had a run for this due time (UNIQUE constraint); nothing was added.
      status: !inserted ? 'duplicate' : active ? 'skipped' : 'pending',
      overlappedRunId: active?.id ?? null,
      missed: missed.times.length,
      missedTruncated: missed.truncated,
      nextDueAt,
    };
  }

  private logOutcome(o: ClaimOutcome): void {
    const base = {
      schedule_id: o.schedule.id,
      schedule_name: o.schedule.name,
      run_id: o.runId,
      due_at: new Date(o.dueAt).toISOString(),
      idempotency_key: idempotencyKey(o.schedule.id, o.dueAt),
    };
    if (o.missed > 0) {
      this.log.warn(
        { event: 'run.missed', schedule_id: o.schedule.id, count: o.missed, truncated: o.missedTruncated },
        o.missedTruncated
          ? `more than ${o.missed} due times were missed; only ${o.missed} recorded`
          : `${o.missed} due time(s) missed`,
      );
    }
    if (o.status === 'duplicate') {
      this.log.warn({ event: 'run.duplicate_claim_ignored', ...base }, 'due time already claimed; not claimed again');
    } else if (o.status === 'skipped') {
      this.log.warn({ event: 'run.skipped', reason: 'overlap', overlapped_run_id: o.overlappedRunId, ...base }, 'run skipped: previous run still active');
    } else {
      this.log.info({ event: 'run.claimed', ...base }, 'run claimed');
    }
    if (o.nextDueAt === null) {
      this.log.warn({ event: 'schedule.exhausted', schedule_id: o.schedule.id }, 'schedule will not fire again');
    }
  }
}
