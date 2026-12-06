import type { Logger } from 'pino';
import type { Clock } from '../clock.js';
import type { RunView } from '../domain/run.js';
import type { Schedule } from '../domain/schedule.js';
import type { ProcessProbe } from '../executor/processProbe.js';
import type { Repository } from '../repo/repository.js';

export interface RecoveryReport {
  interrupted: number;
  requeued: number;
  canceled: number;
  abandoned: number;
  orphansKilled: number;
  repairedRuns: number;
}

/**
 * Boot recovery (DESIGN.md §4.5). Runs once, before the scheduler and executor start.
 *
 * Every attempt still `running` from an earlier boot died with that boot, possibly after its
 * command had started. For each one:
 *  1. If its process group is still alive (same pid AND same process start time, so a reused pid is
 *     never killed), kill it, so the re-attempt doesn't run alongside it.
 *  2. Mark the attempt `interrupted` (cause `crash`).
 *  3. Settle the run: `abandoned` if it hit the crash cap (poison-pill guard), `canceled` if its
 *     schedule was deleted, otherwise back to `pending` (re-run with the same idempotency key).
 *
 * Runs left `pending` by an earlier boot need nothing: the executor starts them first.
 * Recovery is idempotent: if the service dies during recovery, the next boot redoes it.
 */
export function recover(
  repo: Repository,
  probe: ProcessProbe,
  clock: Clock,
  log: Logger,
  opts: { bootId: string; maxCrashAttempts: number },
): RecoveryReport {
  const report: RecoveryReport = { interrupted: 0, requeued: 0, canceled: 0, abandoned: 0, orphansKilled: 0, repairedRuns: 0 };

  for (const a of repo.staleRunningAttempts(opts.bootId)) {
    // Side effect first, outside the transaction: killing twice is harmless; skipping the kill is not.
    if (a.pid !== null && a.pgid !== null && a.procStartTicks !== null && probe.startTicks(a.pid) === a.procStartTicks) {
      probe.killGroup(a.pgid, 'SIGKILL');
      report.orphansKilled++;
      log.warn({ event: 'recovery.orphan_killed', attempt_id: a.id, run_id: a.runId, pgid: a.pgid }, 'killed orphaned process group from an earlier boot');
    }

    const now = clock.now();
    const outcome = repo.transaction(() => {
      repo.interruptAttempt(a.id, 'crash', now);
      // Foreign keys guarantee both exist: attempt → run → schedule (schedules are only soft-deleted).
      const run = repo.getRun(a.runId) as RunView;
      const schedule = repo.getSchedule(run.scheduleId) as Schedule;
      const crashes = repo.countCrashInterrupts(run.id);
      if (crashes >= opts.maxCrashAttempts) {
        repo.settleInterruptedRun(run.id, 'abandoned', `crash-retry cap reached (${crashes} attempts interrupted by crashes)`, now);
        return { run, status: 'abandoned' as const, crashes };
      }
      if (schedule.deletedAt !== null) {
        repo.settleInterruptedRun(run.id, 'canceled', 'schedule deleted', now);
        return { run, status: 'canceled' as const, crashes };
      }
      repo.settleInterruptedRun(run.id, 'pending', null, now);
      return { run, status: 'pending' as const, crashes };
    });

    report.interrupted++;
    if (outcome.status === 'pending') report.requeued++;
    if (outcome.status === 'canceled') report.canceled++;
    if (outcome.status === 'abandoned') report.abandoned++;
    const ctx = {
      run_id: a.runId,
      attempt_id: a.id,
      attempt: a.attemptNo,
      dead_boot_id: a.bootId,
      idempotency_key: outcome.run.idempotencyKey,
      crash_interruptions: outcome.crashes,
    };
    if (outcome.status === 'abandoned') {
      log.error({ event: 'run.abandoned', ...ctx }, 'run abandoned: it was interrupted by too many crashes');
    } else {
      log.warn(
        { event: 'run.interrupted', cause: 'crash', next: outcome.status, ...ctx },
        outcome.status === 'pending'
          ? 'attempt interrupted by a crash; run will be re-attempted with the same idempotency key (possible duplicate)'
          : 'attempt interrupted by a crash; schedule was deleted, run canceled',
      );
    }
  }

  // Defensive: a run marked running without a running attempt cannot happen (T2 writes both in one
  // transaction). If it ever does, put it back in the queue rather than leave it stuck forever.
  for (const run of repo.orphanRunningRuns()) {
    repo.settleInterruptedRun(run.id, 'pending', null, clock.now());
    report.repairedRuns++;
    log.error({ event: 'recovery.repaired_run', run_id: run.id }, 'run was running with no attempt; re-queued');
  }

  log.info({ event: 'recovery.done', ...report }, 'boot recovery finished');
  return report;
}
