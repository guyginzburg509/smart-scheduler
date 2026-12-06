import type { Logger } from 'pino';
import type { Clock } from '../clock.js';
import type { Attempt, RunView } from '../domain/run.js';
import {
  ImportDocument,
  ScheduleInput,
  sameDefinition,
  sameTiming,
  timingOf,
  toDefinition,
  type Schedule,
  type ScheduleDefinition,
  type ScheduleStatus,
} from '../domain/schedule.js';
import { nextDueAfter } from '../domain/timing.js';
import { AppError, notFound } from '../errors.js';
import { newId } from '../ids.js';
import type { Repository } from '../repo/repository.js';

export interface ImportResult {
  dry_run: boolean;
  created: string[];
  updated: string[];
  unchanged: string[];
}

/** Thrown inside the import transaction to roll back a dry run after computing its result. */
class DryRunRollback extends Error {
  constructor(readonly result: ImportResult) {
    super('dry run');
  }
}

/**
 * Schedule rules that the API calls. Each public method is one transaction. `onChanged` wakes the
 * scheduler when timing may have changed, so a new schedule doesn't wait for the next idle tick.
 */
export class ScheduleService {
  constructor(
    private readonly repo: Repository,
    private readonly clock: Clock,
    private readonly log: Logger,
    private readonly onChanged: () => void,
  ) {}

  /**
   * Idempotent create (DESIGN.md §5): the live `name` is the natural idempotency key. The same name
   * with an identical definition and status returns the existing schedule; anything else is 409.
   * A different status is a conflict too: answering 200 would tell the caller its schedule is
   * active when it is paused (or the reverse). Status changes go through pause/resume.
   */
  create(body: unknown): { schedule: Schedule; created: boolean } {
    const input = ScheduleInput.parse(body);
    const def = toDefinition(input, input.secret_env);
    const result = this.repo.transaction(() => {
      const existing = this.repo.getLiveScheduleByName(def.name);
      if (existing) {
        if (sameDefinition(existing, def) && existing.status === input.status) return { schedule: existing, created: false };
        const what = sameDefinition(existing, def) ? `status ${existing.status} (use pause/resume)` : 'a different definition';
        throw new AppError(409, 'name_conflict', `a schedule named '${def.name}' already exists with ${what}`, {
          id: existing.id,
        });
      }
      const schedule = this.newSchedule(def, input.status, this.clock.now());
      this.repo.insertSchedule(schedule);
      return { schedule, created: true };
    });
    if (result.created) {
      this.log.info({ event: 'schedule.created', schedule_id: result.schedule.id, schedule_name: def.name }, 'schedule created');
      this.onChanged();
    }
    return result;
  }

  list(opts: { status?: ScheduleStatus | undefined; beforeId?: string | undefined; limit: number }): Schedule[] {
    return this.repo.listSchedules(opts);
  }

  get(id: string): Schedule {
    const s = this.repo.getSchedule(id);
    if (!s || s.deletedAt !== null) throw notFound('schedule');
    return s;
  }

  /** Pausing stops future claims and cancels pending runs; a running run is allowed to finish. Idempotent. */
  pause(id: string): Schedule {
    const now = this.clock.now();
    const { schedule, changed } = this.repo.transaction(() => {
      const s = this.get(id);
      if (s.status === 'paused') return { schedule: s, changed: false };
      const paused: Schedule = { ...s, status: 'paused', nextDueAt: null, updatedAt: now };
      this.repo.updateSchedule(paused);
      this.repo.cancelPendingRuns(id, 'schedule paused', now);
      return { schedule: paused, changed: true };
    });
    if (changed) this.log.info({ event: 'schedule.paused', schedule_id: id }, 'schedule paused');
    return schedule;
  }

  /** Resuming does not catch up on the paused window (DESIGN.md §4.2): timing restarts from now. Idempotent. */
  resume(id: string): Schedule {
    const now = this.clock.now();
    const { schedule, changed } = this.repo.transaction(() => {
      const s = this.get(id);
      if (s.status === 'active') return { schedule: s, changed: false };
      const resumed: Schedule = { ...s, status: 'active', anchorAt: now, updatedAt: now };
      resumed.nextDueAt = nextDueAfter(timingOf(resumed), now);
      this.repo.updateSchedule(resumed);
      return { schedule: resumed, changed: true };
    });
    if (changed) {
      this.log.info({ event: 'schedule.resumed', schedule_id: id }, 'schedule resumed');
      this.onChanged();
    }
    return schedule;
  }

  /** Soft delete: history stays readable; pending runs are canceled; a running run finishes. Idempotent. */
  delete(id: string): void {
    const now = this.clock.now();
    const changed = this.repo.transaction(() => {
      const s = this.repo.getSchedule(id);
      if (!s) throw notFound('schedule');
      if (s.deletedAt !== null) return false;
      this.repo.updateSchedule({ ...s, deletedAt: now, nextDueAt: null, updatedAt: now });
      this.repo.cancelPendingRuns(id, 'schedule deleted', now);
      return true;
    });
    if (changed) this.log.info({ event: 'schedule.deleted', schedule_id: id }, 'schedule deleted');
  }

  /** Run history. Readable for deleted schedules too (that is why delete is soft). */
  listRuns(scheduleId: string, opts: { before?: { dueAt: number; id: string } | undefined; limit: number }): RunView[] {
    if (!this.repo.getSchedule(scheduleId)) throw notFound('schedule');
    return this.repo.listRuns(scheduleId, opts);
  }

  getRun(id: string): { run: RunView; attempts: Attempt[] } {
    const run = this.repo.getRun(id);
    if (!run) throw notFound('run');
    return { run, attempts: this.repo.listAttempts(id) };
  }

  /**
   * Definitions only: no ids, no history. Secret values are `null` unless `includeSecrets`
   * (DESIGN.md §6.32); the caller logs that as an audit event.
   */
  export(includeSecrets: boolean): Record<string, unknown> {
    const schedules = this.repo.listAllLiveSchedules().map((s) => ({
      name: s.name,
      ...(s.cron !== null ? { cron: s.cron } : { interval_seconds: s.intervalSeconds }),
      timezone: s.timezone,
      command: s.command,
      env: s.env,
      secret_env: Object.fromEntries(Object.entries(s.secretEnv).map(([k, v]) => [k, includeSecrets ? v : null])),
      cwd: s.cwd,
      timeout_seconds: s.timeoutSeconds,
      status: s.status,
    }));
    return { version: 1, exported_at: new Date(this.clock.now()).toISOString(), schedules };
  }

  /**
   * All or nothing, in one transaction (DESIGN.md §5): everything is validated, every problem is
   * reported, and nothing is applied unless all of it can be. Matched by `name`. Importing the same
   * file twice gives the same result (the second time, everything is `unchanged`).
   */
  import(body: unknown, opts: { mode: 'upsert' | 'create_only'; dryRun: boolean }): ImportResult {
    const doc = ImportDocument.parse(body);
    const seen = new Set<string>();
    const dupes = doc.schedules.map((s) => s.name).filter((n) => (seen.has(n) ? true : (seen.add(n), false)));
    if (dupes.length > 0) {
      throw new AppError(400, 'import_rejected', 'duplicate names in import', { errors: [...new Set(dupes)].map((n) => `${n}: duplicate name`) });
    }

    const now = this.clock.now();
    const result: ImportResult = { dry_run: opts.dryRun, created: [], updated: [], unchanged: [] };
    try {
      this.repo.transaction(() => {
        const errors: string[] = [];
        for (const item of doc.schedules) {
          const existing = this.repo.getLiveScheduleByName(item.name);
          const secretEnv: Record<string, string> = {};
          for (const [k, v] of Object.entries(item.secret_env)) {
            const value = v ?? existing?.secretEnv[k];
            if (value === undefined) errors.push(`${item.name}: secret ${k} has no value here (exported without secrets)`);
            else secretEnv[k] = value;
          }
          const def = toDefinition(item, secretEnv);

          if (!existing) {
            this.repo.insertSchedule(this.newSchedule(def, item.status, now));
            result.created.push(item.name);
          } else if (sameDefinition(existing, def) && existing.status === item.status) {
            result.unchanged.push(item.name);
          } else if (opts.mode === 'create_only') {
            errors.push(`${item.name}: already exists with a different definition (mode=create_only)`);
          } else {
            this.repo.updateSchedule(this.applyUpdate(existing, def, item.status, now));
            if (existing.status === 'active' && item.status === 'paused') {
              this.repo.cancelPendingRuns(existing.id, 'schedule paused by import', now);
            }
            result.updated.push(item.name);
          }
        }
        if (errors.length > 0) throw new AppError(400, 'import_rejected', 'import rejected; nothing was applied', { errors });
        if (opts.dryRun) throw new DryRunRollback(result);
      });
    } catch (err) {
      if (err instanceof DryRunRollback) return err.result;
      throw err;
    }
    this.log.info({ event: 'schedules.imported', created: result.created.length, updated: result.updated.length, unchanged: result.unchanged.length }, 'import applied');
    this.onChanged();
    return result;
  }

  private newSchedule(def: ScheduleDefinition, status: ScheduleStatus, now: number): Schedule {
    const s: Schedule = {
      ...def,
      id: newId(),
      status,
      revision: 1,
      anchorAt: now,
      nextDueAt: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    if (status === 'active') s.nextDueAt = nextDueAfter(timingOf(s), now);
    return s;
  }

  /**
   * Upsert of an existing schedule. A run already executing keeps the old command (DESIGN.md §6.25a).
   * `revision` goes up only on a real definition change; timing restarts from now if the timing
   * changed or the schedule is being resumed.
   */
  private applyUpdate(existing: Schedule, def: ScheduleDefinition, status: ScheduleStatus, now: number): Schedule {
    const updated: Schedule = {
      ...existing,
      ...def,
      status,
      revision: sameDefinition(existing, def) ? existing.revision : existing.revision + 1,
      updatedAt: now,
    };
    if (status === 'paused') {
      updated.nextDueAt = null;
    } else if (existing.status === 'paused' || !sameTiming(existing, def)) {
      updated.anchorAt = now;
      updated.nextDueAt = nextDueAfter(timingOf(updated), now);
    }
    return updated;
  }
}
