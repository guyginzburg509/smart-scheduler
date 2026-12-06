import type { Attempt, RunView } from '../domain/run.js';
import type { Schedule } from '../domain/schedule.js';

/** API response shapes (snake_case, ISO-8601 UTC times). Secret values never leave through these. */

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

export const scheduleView = (s: Schedule) => ({
  id: s.id,
  name: s.name,
  cron: s.cron,
  interval_seconds: s.intervalSeconds,
  timezone: s.timezone,
  command: s.command,
  env: s.env,
  secret_env_keys: Object.keys(s.secretEnv).sort(),
  cwd: s.cwd,
  timeout_seconds: s.timeoutSeconds,
  status: s.status,
  revision: s.revision,
  next_due_at: iso(s.nextDueAt),
  created_at: iso(s.createdAt),
  updated_at: iso(s.updatedAt),
});

export const runView = (r: RunView) => ({
  id: r.id,
  schedule_id: r.scheduleId,
  due_at: iso(r.dueAt),
  status: r.status,
  success: r.status === 'succeeded',
  status_reason: r.statusReason,
  started_at: iso(r.startedAt),
  finished_at: iso(r.finishedAt),
  duration_ms: r.durationMs,
  exit_code: r.exitCode,
  signal: r.signal,
  lateness_ms: r.firstStartedAt === null ? null : r.firstStartedAt - r.dueAt,
  attempt_count: r.attemptCount,
  possible_duplicate: r.attemptCount > 1,
  idempotency_key: r.idempotencyKey,
  schedule_revision: r.scheduleRevision,
});

export const attemptView = (a: Attempt) => ({
  id: a.id,
  attempt_no: a.attemptNo,
  boot_id: a.bootId,
  status: a.status,
  interrupt_cause: a.interruptCause,
  pid: a.pid,
  started_at: iso(a.startedAt),
  finished_at: iso(a.finishedAt),
  duration_ms: a.durationMs,
  exit_code: a.exitCode,
  signal: a.signal,
  error: a.error,
});
