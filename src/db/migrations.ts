/**
 * Schema migrations, applied in order at boot. Never edit a migration that has shipped; add a new one.
 * Kept in TypeScript (not .sql files) so the build output is self-contained.
 */
export const MIGRATIONS: readonly string[] = [
  /* 1: initial schema (DESIGN.md §3.2) */ `
  CREATE TABLE schedules (
    id               TEXT PRIMARY KEY,
    name             TEXT NOT NULL,
    cron             TEXT,
    interval_seconds INTEGER,
    timezone         TEXT NOT NULL,
    command          TEXT NOT NULL,
    env_json         TEXT NOT NULL DEFAULT '{}',
    secret_env_json  TEXT NOT NULL DEFAULT '{}',
    cwd              TEXT,
    timeout_seconds  INTEGER NOT NULL,
    status           TEXT NOT NULL CHECK (status IN ('active', 'paused')),
    revision         INTEGER NOT NULL DEFAULT 1,
    anchor_at        INTEGER NOT NULL,
    next_due_at      INTEGER,
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL,
    deleted_at       INTEGER,
    CHECK ((cron IS NULL) <> (interval_seconds IS NULL))
  ) STRICT;

  CREATE UNIQUE INDEX schedules_name_live ON schedules(name) WHERE deleted_at IS NULL;
  CREATE INDEX schedules_due ON schedules(next_due_at) WHERE status = 'active' AND deleted_at IS NULL;

  CREATE TABLE runs (
    id                TEXT PRIMARY KEY,
    schedule_id       TEXT NOT NULL REFERENCES schedules(id),
    due_at            INTEGER NOT NULL,
    schedule_revision INTEGER NOT NULL,
    idempotency_key   TEXT NOT NULL UNIQUE,
    status            TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed',
                        'timed_out', 'skipped', 'missed', 'canceled', 'abandoned')),
    status_reason     TEXT,
    attempt_count     INTEGER NOT NULL DEFAULT 0,
    last_attempt_id   TEXT,
    finished_at       INTEGER,
    not_before        INTEGER,
    created_at        INTEGER NOT NULL,
    -- The "never claimed twice" guarantee is this constraint, not application logic.
    UNIQUE (schedule_id, due_at)
  ) STRICT;

  CREATE INDEX runs_history ON runs(schedule_id, due_at DESC, id DESC);
  CREATE INDEX runs_queue ON runs(status, due_at) WHERE status IN ('pending', 'running');

  CREATE TABLE run_attempts (
    id               TEXT PRIMARY KEY,
    run_id           TEXT NOT NULL REFERENCES runs(id),
    attempt_no       INTEGER NOT NULL,
    boot_id          TEXT NOT NULL,
    status           TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'timed_out',
                       'interrupted', 'spawn_failed')),
    interrupt_cause  TEXT CHECK (interrupt_cause IN ('crash', 'shutdown')),
    pid              INTEGER,
    pgid             INTEGER,
    proc_start_ticks INTEGER,
    started_at       INTEGER NOT NULL,
    finished_at      INTEGER,
    duration_ms      INTEGER,
    exit_code        INTEGER,
    signal           TEXT,
    error            TEXT,
    UNIQUE (run_id, attempt_no)
  ) STRICT;

  CREATE INDEX run_attempts_running ON run_attempts(status) WHERE status = 'running';

  CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT;
  `,
];
