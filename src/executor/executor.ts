import type { Logger } from 'pino';
import type { Clock } from '../clock.js';
import type { Run, RunStatus } from '../domain/run.js';
import type { Schedule } from '../domain/schedule.js';
import type { FaultInjector } from '../faults.js';
import { newId } from '../ids.js';
import type { AttemptResult, Repository } from '../repo/repository.js';
import type { ProcessProbe } from './processProbe.js';
import type { ChildExit, ChildHandle, Spawner } from './spawner.js';

export interface ExecutorOptions {
  bootId: string;
  maxConcurrent: number;
  killGraceMs: number;
  /** Variables every command gets (PATH, HOME, LANG). Never the service's own environment. */
  baseEnv: Record<string, string>;
}

/** Called when a result cannot be saved. The process must exit so boot recovery re-runs the job (DESIGN.md §6.8). */
export type FatalHandler = (err: unknown, context: Record<string, unknown>) => void;

interface Started {
  run: Run;
  schedule: Schedule;
  attemptId: string;
  attemptNo: number;
  startedAt: number;
}

interface Active extends Started {
  handle: ChildHandle;
  done: Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref());

/**
 * Runs pending runs, at most `maxConcurrent` at a time, oldest due time first.
 *
 * Order of operations for one attempt (DESIGN.md §4.1):
 *   T2  commit "attempt running" (write-ahead: the intent is durable before anything runs)
 *       spawn the command in its own process group
 *   T2b save pid / process start time (best effort; used to kill an orphan after a crash)
 *   T3  commit the result
 * If the process dies anywhere between T2 and T3, boot recovery finds the attempt still `running`
 * and re-runs the job with the same idempotency key: at-least-once, and the duplicate is visible.
 */
export class Executor {
  private readonly active = new Map<string, Active>();
  private stopping = false;

  constructor(
    private readonly repo: Repository,
    private readonly clock: Clock,
    private readonly log: Logger,
    private readonly fault: FaultInjector,
    private readonly spawner: Spawner,
    private readonly probe: ProcessProbe,
    private readonly opts: ExecutorOptions,
    private readonly onFatal: FatalHandler,
  ) {}

  get activeCount(): number {
    return this.active.size;
  }

  /** Starts as many pending runs as the pool allows. Safe to call any time. */
  pump(): void {
    while (!this.stopping && this.active.size < this.opts.maxConcurrent) {
      const started = this.startNext();
      if (!started) return;
      this.launch(started);
    }
  }

  /** T2: one transaction moves the run pending → running and writes the attempt. */
  private startNext(): Started | null {
    const now = this.clock.now();
    return this.repo.transaction(() => {
      const run = this.repo.nextPendingRun(now);
      if (!run) return null;
      const schedule = this.repo.getSchedule(run.scheduleId) as Schedule;
      const attemptId = newId();
      const attemptNo = this.repo.markRunRunning(run.id, attemptId, schedule.revision);
      /* v8 ignore next -- single process: nothing else can take the run between SELECT and UPDATE */
      if (attemptNo === null) return null;
      this.repo.insertAttempt({ id: attemptId, runId: run.id, attemptNo, bootId: this.opts.bootId, startedAt: now });
      return { run, schedule, attemptId, attemptNo, startedAt: now };
    });
  }

  private launch(s: Started): void {
    const ctx = this.logContext(s);
    this.log.info(
      { event: 'run.started', ...ctx, possible_duplicate: s.attemptNo > 1, lateness_ms: s.startedAt - s.run.dueAt },
      s.attemptNo > 1 ? `run re-attempted (attempt ${s.attemptNo}, same idempotency key)` : 'run started',
    );
    this.fault('after_start');

    const handle = this.spawner.spawn({
      command: s.schedule.command,
      cwd: s.schedule.cwd,
      env: this.childEnv(s),
    });
    this.fault('after_spawn');

    if (handle.pid !== undefined) {
      try {
        this.repo.setAttemptProcess(s.attemptId, handle.pid, handle.pid, this.probe.startTicks(handle.pid));
      } catch (err) {
        // Best effort: without it a crash leaves an orphan recovery can't find (DESIGN.md §6.7a).
        this.log.warn({ event: 'attempt.pid_not_saved', ...ctx, err }, 'could not save pid');
      }
    }
    this.fault('while_running');

    const active: Active = { ...s, handle, done: Promise.resolve() };
    active.done = this.supervise(active).finally(() => {
      this.active.delete(s.attemptId);
      this.pump();
    });
    this.active.set(s.attemptId, active);
  }

  private async supervise(a: Active): Promise<void> {
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      this.log.warn({ event: 'run.timeout', ...this.logContext(a) }, 'run timed out; terminating process group');
      a.handle.killGroup('SIGTERM');
      killTimer = setTimeout(() => a.handle.killGroup('SIGKILL'), this.opts.killGraceMs);
    }, a.schedule.timeoutSeconds * 1000);

    const exit = await a.handle.exited;
    clearTimeout(timeoutTimer);
    clearTimeout(killTimer);
    // The run owns its process group: anything it left running in the background ends with it.
    a.handle.killGroup('SIGKILL');

    const now = this.clock.now();
    const result = toResult(exit, timedOut, now, now - a.startedAt);
    const { runStatus, reason } = runOutcome(result);
    this.fault('before_finish');

    let applied: boolean;
    try {
      applied = this.repo.transaction(() => {
        if (!this.repo.finishAttempt(a.attemptId, result)) return false;
        this.repo.finishRun(a.run.id, runStatus, reason, now);
        return true;
      });
    } catch (err) {
      this.onFatal(err, { event: 'run.result_not_saved', ...this.logContext(a), result });
      return;
    }

    const ctx = this.logContext(a);
    if (!applied) {
      // Shutdown already marked this attempt interrupted; the run will be re-attempted after restart.
      this.log.warn({ event: 'run.result_discarded', ...ctx, result }, 'attempt was already interrupted');
      return;
    }
    const tail = a.handle.outputTail();
    this.log.info(
      { event: 'run.finished', ...ctx, status: runStatus, reason, exit_code: result.exitCode, signal: result.signal, duration_ms: result.durationMs },
      `run ${runStatus}`,
    );
    this.log.debug({ event: 'run.output', ...ctx, stdout_tail: tail.stdout, stderr_tail: tail.stderr }, 'run output (tail)');
  }

  /**
   * Graceful shutdown (DESIGN.md §4.6): stop starting runs, give running ones `graceMs` to finish,
   * then mark the rest interrupted (cause `shutdown`, so they don't count toward the crash cap),
   * put their runs back to pending, and terminate their process groups.
   */
  async shutdown(graceMs: number): Promise<void> {
    this.stopping = true;
    const allDone = () => Promise.all([...this.active.values()].map((a) => a.done)).then(() => undefined);
    await Promise.race([allDone(), sleep(graceMs)]);
    if (this.active.size === 0) return;

    const now = this.clock.now();
    for (const a of this.active.values()) {
      this.repo.transaction(() => {
        if (this.repo.interruptAttempt(a.attemptId, 'shutdown', now)) {
          this.repo.settleInterruptedRun(a.run.id, 'pending', null, now);
        }
      });
      this.log.warn({ event: 'run.interrupted', cause: 'shutdown', ...this.logContext(a) }, 'run interrupted by shutdown; it will re-run after restart');
      a.handle.killGroup('SIGTERM');
    }
    await Promise.race([allDone(), sleep(this.opts.killGraceMs)]);
    for (const a of this.active.values()) a.handle.killGroup('SIGKILL');
    await Promise.race([allDone(), sleep(1000)]);
  }

  private childEnv(s: Started): Record<string, string> {
    return {
      ...this.opts.baseEnv,
      TZ: s.schedule.timezone,
      ...s.schedule.env,
      ...s.schedule.secretEnv,
      SCHEDULER_SCHEDULE_ID: s.schedule.id,
      SCHEDULER_SCHEDULE_NAME: s.schedule.name,
      SCHEDULER_RUN_ID: s.run.id,
      SCHEDULER_ATTEMPT: String(s.attemptNo),
      SCHEDULER_DUE_AT: new Date(s.run.dueAt).toISOString(),
      SCHEDULER_IDEMPOTENCY_KEY: s.run.idempotencyKey,
    };
  }

  private logContext(s: Started): Record<string, unknown> {
    return {
      schedule_id: s.schedule.id,
      schedule_name: s.schedule.name,
      run_id: s.run.id,
      attempt: s.attemptNo,
      attempt_id: s.attemptId,
      due_at: new Date(s.run.dueAt).toISOString(),
      idempotency_key: s.run.idempotencyKey,
    };
  }
}

export function toResult(exit: ChildExit, timedOut: boolean, now: number, durationMs: number): AttemptResult {
  const base = { finishedAt: now, durationMs };
  if (exit.kind === 'error') {
    return { ...base, status: 'spawn_failed', exitCode: null, signal: null, error: exit.error };
  }
  const status = timedOut ? 'timed_out' : exit.code === 0 ? 'succeeded' : 'failed';
  return { ...base, status, exitCode: exit.code, signal: exit.signal, error: null };
}

export function runOutcome(r: AttemptResult): { runStatus: RunStatus; reason: string | null } {
  switch (r.status) {
    case 'succeeded':
      return { runStatus: 'succeeded', reason: null };
    case 'timed_out':
      return { runStatus: 'timed_out', reason: 'timeout exceeded; process group terminated' };
    case 'spawn_failed':
      return { runStatus: 'failed', reason: `could not start: ${r.error}` };
    case 'failed':
      return {
        runStatus: 'failed',
        reason: r.signal ? `killed by signal ${r.signal}` : `exit code ${r.exitCode}`,
      };
  }
}
