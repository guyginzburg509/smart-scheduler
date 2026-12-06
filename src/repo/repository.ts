import type { Db } from '../db/database.js';
import type { Schedule, ScheduleStatus } from '../domain/schedule.js';
import type { Attempt, AttemptStatus, InterruptCause, Run, RunStatus, RunView } from '../domain/run.js';

/**
 * All SQL lives here. Every method is one statement or one transaction. State changes are
 * compare-and-set (`WHERE status = <expected>`) and report whether they applied, so a stale caller
 * can never overwrite a newer state.
 *
 * Callers that need several methods in one transaction wrap them in `repo.transaction(...)`.
 * better-sqlite3 is synchronous: nothing else in the process can run inside a transaction.
 */

type Row = Record<string, unknown>;

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function toSchedule(r: Row): Schedule {
  return {
    id: String(r.id),
    name: String(r.name),
    cron: str(r.cron),
    intervalSeconds: num(r.interval_seconds),
    timezone: String(r.timezone),
    command: String(r.command),
    env: JSON.parse(String(r.env_json)) as Record<string, string>,
    secretEnv: JSON.parse(String(r.secret_env_json)) as Record<string, string>,
    cwd: str(r.cwd),
    timeoutSeconds: Number(r.timeout_seconds),
    status: r.status as ScheduleStatus,
    revision: Number(r.revision),
    anchorAt: Number(r.anchor_at),
    nextDueAt: num(r.next_due_at),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    deletedAt: num(r.deleted_at),
  };
}

function toRun(r: Row): Run {
  return {
    id: String(r.id),
    scheduleId: String(r.schedule_id),
    dueAt: Number(r.due_at),
    scheduleRevision: Number(r.schedule_revision),
    idempotencyKey: String(r.idempotency_key),
    status: r.status as RunStatus,
    statusReason: str(r.status_reason),
    attemptCount: Number(r.attempt_count),
    lastAttemptId: str(r.last_attempt_id),
    finishedAt: num(r.finished_at),
    createdAt: Number(r.created_at),
  };
}

function toRunView(r: Row): RunView {
  return {
    ...toRun(r),
    startedAt: num(r.la_started_at),
    durationMs: num(r.la_duration_ms),
    exitCode: num(r.la_exit_code),
    signal: str(r.la_signal),
    firstStartedAt: num(r.first_started_at),
  };
}

function toAttempt(r: Row): Attempt {
  return {
    id: String(r.id),
    runId: String(r.run_id),
    attemptNo: Number(r.attempt_no),
    bootId: String(r.boot_id),
    status: r.status as AttemptStatus,
    interruptCause: str(r.interrupt_cause) as InterruptCause | null,
    pid: num(r.pid),
    pgid: num(r.pgid),
    procStartTicks: num(r.proc_start_ticks),
    startedAt: Number(r.started_at),
    finishedAt: num(r.finished_at),
    durationMs: num(r.duration_ms),
    exitCode: num(r.exit_code),
    signal: str(r.signal),
    error: str(r.error),
  };
}

const scheduleParams = (s: Schedule) => ({
  id: s.id,
  name: s.name,
  cron: s.cron,
  interval_seconds: s.intervalSeconds,
  timezone: s.timezone,
  command: s.command,
  env_json: JSON.stringify(s.env),
  secret_env_json: JSON.stringify(s.secretEnv),
  cwd: s.cwd,
  timeout_seconds: s.timeoutSeconds,
  status: s.status,
  revision: s.revision,
  anchor_at: s.anchorAt,
  next_due_at: s.nextDueAt,
  created_at: s.createdAt,
  updated_at: s.updatedAt,
  deleted_at: s.deletedAt,
});

const RUN_VIEW_SELECT = `
  SELECT r.*,
         la.started_at  AS la_started_at,
         la.duration_ms AS la_duration_ms,
         la.exit_code   AS la_exit_code,
         la.signal      AS la_signal,
         (SELECT fa.started_at FROM run_attempts fa WHERE fa.run_id = r.id AND fa.attempt_no = 1) AS first_started_at
    FROM runs r
    LEFT JOIN run_attempts la ON la.id = r.last_attempt_id`;

export interface NewRun {
  id: string;
  scheduleId: string;
  dueAt: number;
  scheduleRevision: number;
  idempotencyKey: string;
  status: Extract<RunStatus, 'pending' | 'skipped' | 'missed'>;
  statusReason: string | null;
  finishedAt: number | null;
  createdAt: number;
}

export interface AttemptResult {
  status: Extract<AttemptStatus, 'succeeded' | 'failed' | 'timed_out' | 'spawn_failed'>;
  finishedAt: number;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  error: string | null;
}

export class Repository {
  constructor(private readonly db: Db) {}

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  ping(): void {
    this.db.prepare('SELECT 1').get();
  }

  // --- meta -----------------------------------------------------------------------------------

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  // --- schedules ------------------------------------------------------------------------------

  insertSchedule(s: Schedule): void {
    this.db
      .prepare(
        `INSERT INTO schedules (id, name, cron, interval_seconds, timezone, command, env_json, secret_env_json,
           cwd, timeout_seconds, status, revision, anchor_at, next_due_at, created_at, updated_at, deleted_at)
         VALUES (@id, @name, @cron, @interval_seconds, @timezone, @command, @env_json, @secret_env_json,
           @cwd, @timeout_seconds, @status, @revision, @anchor_at, @next_due_at, @created_at, @updated_at, @deleted_at)`,
      )
      .run(scheduleParams(s));
  }

  /** Full update of a live schedule's row. */
  updateSchedule(s: Schedule): void {
    this.db
      .prepare(
        `UPDATE schedules SET name = @name, cron = @cron, interval_seconds = @interval_seconds,
           timezone = @timezone, command = @command, env_json = @env_json, secret_env_json = @secret_env_json,
           cwd = @cwd, timeout_seconds = @timeout_seconds, status = @status, revision = @revision,
           anchor_at = @anchor_at, next_due_at = @next_due_at, updated_at = @updated_at, deleted_at = @deleted_at
         WHERE id = @id`,
      )
      .run(scheduleParams(s));
  }

  /** Returns the schedule, including soft-deleted ones (callers decide what deleted means). */
  getSchedule(id: string): Schedule | undefined {
    const row = this.db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as Row | undefined;
    return row && toSchedule(row);
  }

  getLiveScheduleByName(name: string): Schedule | undefined {
    const row = this.db.prepare('SELECT * FROM schedules WHERE name = ? AND deleted_at IS NULL').get(name) as
      | Row
      | undefined;
    return row && toSchedule(row);
  }

  /** Live schedules, newest first (UUIDv7 ids sort by creation time). */
  listSchedules(opts: { status?: ScheduleStatus | undefined; beforeId?: string | undefined; limit: number }): Schedule[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM schedules
          WHERE deleted_at IS NULL
            AND (@status IS NULL OR status = @status)
            AND (@before IS NULL OR id < @before)
          ORDER BY id DESC LIMIT @limit`,
      )
      .all({ status: opts.status ?? null, before: opts.beforeId ?? null, limit: opts.limit }) as Row[];
    return rows.map(toSchedule);
  }

  listAllLiveSchedules(): Schedule[] {
    return (this.db.prepare('SELECT * FROM schedules WHERE deleted_at IS NULL ORDER BY name').all() as Row[]).map(
      toSchedule,
    );
  }

  dueSchedules(now: number): Schedule[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM schedules
          WHERE status = 'active' AND deleted_at IS NULL AND next_due_at IS NOT NULL AND next_due_at <= ?
          ORDER BY next_due_at`,
      )
      .all(now) as Row[];
    return rows.map(toSchedule);
  }

  minNextDueAt(): number | null {
    const row = this.db
      .prepare(`SELECT MIN(next_due_at) AS m FROM schedules WHERE status = 'active' AND deleted_at IS NULL`)
      .get() as Row;
    return num(row.m);
  }

  /** Compare-and-set: next_due_at only moves if nobody moved it first. */
  casNextDueAt(id: string, expected: number, next: number | null, now: number): boolean {
    return (
      this.db
        .prepare('UPDATE schedules SET next_due_at = ?, updated_at = ? WHERE id = ? AND next_due_at = ?')
        .run(next, now, id, expected).changes === 1
    );
  }

  // --- runs -----------------------------------------------------------------------------------

  /** Inserts a run unless one already exists for (schedule, due time). Returns whether it was inserted. */
  insertRun(r: NewRun): boolean {
    return (
      this.db
        .prepare(
          `INSERT INTO runs (id, schedule_id, due_at, schedule_revision, idempotency_key, status, status_reason,
             finished_at, created_at)
           VALUES (@id, @scheduleId, @dueAt, @scheduleRevision, @idempotencyKey, @status, @statusReason,
             @finishedAt, @createdAt)
           ON CONFLICT (schedule_id, due_at) DO NOTHING`,
        )
        .run(r).changes === 1
    );
  }

  /** The run of this schedule that is pending or running, if any (at most one, see overlap rule). */
  activeRun(scheduleId: string): Run | undefined {
    const row = this.db
      .prepare(`SELECT * FROM runs WHERE schedule_id = ? AND status IN ('pending', 'running') LIMIT 1`)
      .get(scheduleId) as Row | undefined;
    return row && toRun(row);
  }

  /** Oldest pending run whose schedule has nothing running. */
  nextPendingRun(now: number): Run | undefined {
    const row = this.db
      .prepare(
        `SELECT r.* FROM runs r
          WHERE r.status = 'pending' AND (r.not_before IS NULL OR r.not_before <= ?)
            AND NOT EXISTS (SELECT 1 FROM runs o WHERE o.schedule_id = r.schedule_id AND o.status = 'running')
          ORDER BY r.due_at, r.id LIMIT 1`,
      )
      .get(now) as Row | undefined;
    return row && toRun(row);
  }

  cancelPendingRuns(scheduleId: string, reason: string, now: number): number {
    return this.db
      .prepare(
        `UPDATE runs SET status = 'canceled', status_reason = ?, finished_at = ?
          WHERE schedule_id = ? AND status = 'pending'`,
      )
      .run(reason, now, scheduleId).changes;
  }

  getRun(id: string): RunView | undefined {
    const row = this.db.prepare(`${RUN_VIEW_SELECT} WHERE r.id = ?`).get(id) as Row | undefined;
    return row && toRunView(row);
  }

  /** History, newest first by (due_at, id); keyset pagination (DESIGN.md §5). */
  listRuns(scheduleId: string, opts: { before?: { dueAt: number; id: string } | undefined; limit: number }): RunView[] {
    const rows = this.db
      .prepare(
        `${RUN_VIEW_SELECT}
          WHERE r.schedule_id = @scheduleId
            AND (@beforeDue IS NULL OR r.due_at < @beforeDue OR (r.due_at = @beforeDue AND r.id < @beforeId))
          ORDER BY r.due_at DESC, r.id DESC LIMIT @limit`,
      )
      .all({
        scheduleId,
        beforeDue: opts.before?.dueAt ?? null,
        beforeId: opts.before?.id ?? null,
        limit: opts.limit,
      }) as Row[];
    return rows.map(toRunView);
  }

  /** T2 part 1: pending → running (CAS). Returns the new attempt number, or null if the run was not pending. */
  markRunRunning(runId: string, attemptId: string, revision: number): number | null {
    const row = this.db
      .prepare(
        `UPDATE runs SET status = 'running', attempt_count = attempt_count + 1, last_attempt_id = ?,
           schedule_revision = ?
          WHERE id = ? AND status = 'pending'
          RETURNING attempt_count`,
      )
      .get(attemptId, revision, runId) as Row | undefined;
    return row ? Number(row.attempt_count) : null;
  }

  /** Moves a running run to a final state (CAS on 'running'). */
  finishRun(runId: string, status: RunStatus, reason: string | null, now: number): boolean {
    return (
      this.db
        .prepare(
          `UPDATE runs SET status = ?, status_reason = ?, finished_at = ? WHERE id = ? AND status = 'running'`,
        )
        .run(status, reason, now, runId).changes === 1
    );
  }

  /** After an interrupted attempt: running → pending | canceled | abandoned. */
  settleInterruptedRun(runId: string, status: 'pending' | 'canceled' | 'abandoned', reason: string | null, now: number): void {
    this.db
      .prepare(
        `UPDATE runs SET status = ?, status_reason = ?, finished_at = ? WHERE id = ? AND status = 'running'`,
      )
      .run(status, reason, status === 'pending' ? null : now, runId);
  }

  // --- attempts -------------------------------------------------------------------------------

  insertAttempt(a: { id: string; runId: string; attemptNo: number; bootId: string; startedAt: number }): void {
    this.db
      .prepare(
        `INSERT INTO run_attempts (id, run_id, attempt_no, boot_id, status, started_at)
         VALUES (@id, @runId, @attemptNo, @bootId, 'running', @startedAt)`,
      )
      .run(a);
  }

  /** T2b: best effort, used by recovery to find and kill an orphaned process group. */
  setAttemptProcess(attemptId: string, pid: number, pgid: number, procStartTicks: number | null): void {
    this.db
      .prepare('UPDATE run_attempts SET pid = ?, pgid = ?, proc_start_ticks = ? WHERE id = ?')
      .run(pid, pgid, procStartTicks, attemptId);
  }

  /** T3 for the attempt (CAS on 'running'). False means someone else (shutdown) already settled it. */
  finishAttempt(attemptId: string, r: AttemptResult): boolean {
    return (
      this.db
        .prepare(
          `UPDATE run_attempts SET status = @status, finished_at = @finishedAt, duration_ms = @durationMs,
             exit_code = @exitCode, signal = @signal, error = @error
           WHERE id = @attemptId AND status = 'running'`,
        )
        .run({ ...r, attemptId }).changes === 1
    );
  }

  interruptAttempt(attemptId: string, cause: InterruptCause, now: number): boolean {
    return (
      this.db
        .prepare(
          `UPDATE run_attempts SET status = 'interrupted', interrupt_cause = ?, finished_at = ?,
             duration_ms = ? - started_at
           WHERE id = ? AND status = 'running'`,
        )
        .run(cause, now, now, attemptId).changes === 1
    );
  }

  /** Attempts still marked running by an earlier boot: their process died with that boot. */
  staleRunningAttempts(currentBootId: string): Attempt[] {
    return (
      this.db
        .prepare(`SELECT * FROM run_attempts WHERE status = 'running' AND boot_id <> ? ORDER BY started_at`)
        .all(currentBootId) as Row[]
    ).map(toAttempt);
  }

  countCrashInterrupts(runId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM run_attempts WHERE run_id = ? AND status = 'interrupted' AND interrupt_cause = 'crash'`,
      )
      .get(runId) as Row;
    return Number(row.c);
  }

  /** Runs marked running with no running attempt (cannot happen by design; repaired defensively at boot). */
  orphanRunningRuns(): Run[] {
    return (
      this.db
        .prepare(
          `SELECT r.* FROM runs r WHERE r.status = 'running'
             AND NOT EXISTS (SELECT 1 FROM run_attempts a WHERE a.run_id = r.id AND a.status = 'running')`,
        )
        .all() as Row[]
    ).map(toRun);
  }

  listAttempts(runId: string): Attempt[] {
    return (
      this.db.prepare('SELECT * FROM run_attempts WHERE run_id = ? ORDER BY attempt_no').all(runId) as Row[]
    ).map(toAttempt);
  }
}
