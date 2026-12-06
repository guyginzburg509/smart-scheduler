# DESIGN.md — A scheduler you can trust

> **Status: DRAFT for discussion (revision 2). Nothing is implemented yet.**
> This file is written for whoever picks the service up after me. Once code exists, this file must
> describe what the code *actually* does. Any section that is still only a plan is marked **(planned)**.

---

## 0. TL;DR

- **Guarantee: at-least-once per due time.** Every time a schedule comes due while it is active, that
  due time gets a durable record and runs to a recorded outcome at least once. A duplicate run can
  happen only in one narrow, documented window, and when it does it is **never quiet**: it shows up as
  a second *attempt* of the same *run*, with the same idempotency key and the reason the first attempt
  ended.
- **Idempotency lives in two layers:**
  1. *Scheduler-internal*: a due time is claimed at most once (`UNIQUE(schedule_id, due_at)`), and every
     state change is a guarded, single-transaction compare-and-set. Replaying recovery, imports or
     pause/resume is safe.
  2. *Job-level*: each run gets a stable `SCHEDULER_IDEMPOTENCY_KEY` (the same across re-attempts). The
     scheduler **cannot** make an arbitrary shell command idempotent; it gives the command what it
     needs to dedupe itself. This split is stated honestly in the README.
- **Stack:** Node.js 24 LTS + TypeScript, Fastify, SQLite (`better-sqlite3`, WAL, `synchronous=FULL`),
  `croner` for cron/timezones, `zod` for validation, `pino` for logs, Vitest for tests. One process,
  one container, one Docker volume.
- **Proof:** a kill test that `SIGKILL`s the real service process **at chosen crash points** (and at
  random points), restarts it, and checks that nothing was lost, nothing was claimed twice, and every
  duplicate run is visible.

---

## 1. The guarantee, stated precisely

**Definition.** A *run* is one due time of one schedule: `(schedule_id, due_at)`. An *attempt*
is one physical execution of a run's command.

**Claim (at-least-once).** For every active schedule, and for every due time the scheduler *claims*
(see §4.2 for which due times it claims after downtime), the run is executed until it ends in a
final state (`succeeded`, `failed`, `timed_out`, or `abandoned` after the crash-retry cap, §6),
even if the service is killed at any instruction along the way.

**What can be duplicated, and when.** A command can run more than once for the same run **only**
if the service dies between committing the attempt as `running` (T2 in §4.1) and committing its
result (T3). On restart, that attempt is marked `interrupted` (with the boot id of the process that
died) and a new attempt starts with the **same idempotency key**. Outside that window, nothing is
duplicated.

Note that the window starts at the T2 *commit*, not at the spawn. A crash between the commit and
the `spawn()` call means the command did not run, but nothing on disk can tell that case apart from
"spawned, then crashed before the pid was written" (the pid is only known after `spawn()` returns).
So recovery treats every unfinished attempt as *possibly executed*. Claiming "this one never ran"
would be a claim the code can't prove.

**How a duplicate is made visible.** A run with more than one attempt carries
`possible_duplicate: true` in the history API, and `GET /v1/runs/:id` lists every attempt with its
`boot_id` and how it ended.

**What is never duplicated.** A due time is never claimed twice. This is enforced by the database
(a unique constraint), not by application logic.

**Why at-least-once over at-most-once.**
- The workloads in the brief (nightly test suites, licence checks, hourly reports) are far worse
  *missed* than *repeated*: a missed licence check or report goes unnoticed, while a repeated one is
  wasted work that is easy to spot.
- A missed run leaves nothing to look at. A duplicate run leaves a record (two attempts, one
  `interrupted`), and the brief says "someone has to find out why".
- At-least-once plus an idempotency key lets job authors build effectively-once on top. At-most-once
  cannot be turned into "always runs".

---

## 2. Architecture

```
                 ┌──────────────────────── one Node.js process ─────────────────────────┐
 HTTP client ──▶ │ Fastify API ──▶ ScheduleService ──▶ Repository (SQLite, WAL)         │
                 │                                       ▲          ▲                    │
                 │ Scheduler loop (tick) ── claim due ───┘          │                    │
                 │ Executor (bounded pool) ── start/finish attempt ─┘ ──spawn──▶ /bin/sh -c│
                 │ Recovery (on boot) ── interrupted attempts → re-queue                 │
                 └───────────────────────────────────────────────────────────────────────┘
                                           │
                                   /data/scheduler.db  (Docker volume)
```

Modules (each one injected, so each can be tested on its own):

| Module | Responsibility | Injected dependencies |
|---|---|---|
| `domain/` | Types, state machine, validation (zod), next-due-time computation | `Clock` |
| `repo/` | All SQL; each method is one transaction | `Database` |
| `scheduler/` | Tick loop: claims due times → `runs(pending)` and moves `next_due_at` forward | `Repo`, `Clock`, `Timer` |
| `executor/` | Pulls pending runs, writes the attempt **before** spawning, runs the child, records the result | `Repo`, `Spawner`, `Clock` |
| `recovery/` | On boot: finds unfinished attempts from earlier boots, kills orphaned process groups, re-queues | `Repo`, `ProcessProbe` |
| `api/` | HTTP routes, error mapping, pagination cursors, import/export | services |
| `faults/` | Test-only crash points (`SCHEDULER_FAULT=crash_after_claim`, …) | env |

`Clock`, `Spawner` and `ProcessProbe` are interfaces. Production uses the real ones; unit tests use
fakes. This is what makes the hard paths testable without sleeping or killing anything for real.

---

## 3. Data model (SQLite)

```sql
schedules(
  id TEXT PK,                 -- UUIDv7 (sorts by time)
  name TEXT NOT NULL,         -- stable key across environments (used by import)
  cron TEXT NULL, interval_seconds INTEGER NULL,   -- exactly one is set (CHECK)
  timezone TEXT NOT NULL,     -- IANA name, checked with Intl
  command TEXT NOT NULL,
  env_json TEXT NOT NULL DEFAULT '{}', cwd TEXT NULL,
  secret_env_json TEXT NOT NULL DEFAULT '{}',  -- write-only: never returned, never logged (§6.32)
  timeout_seconds INTEGER NOT NULL DEFAULT 3600,
  -- overlap_policy / misfire_policy columns arrive in phase 2 (a migration); phase 1 uses fixed
  -- defaults, see §4.2 and §4.3
  status TEXT NOT NULL,       -- active | paused
  revision INTEGER NOT NULL DEFAULT 1,  -- +1 on every real definition change (identical import: no change)
  anchor_at INTEGER NOT NULL, -- interval schedules count from here (no drift)
  next_due_at INTEGER NULL,   -- UTC ms; NULL while paused
  created_at, updated_at, deleted_at NULL           -- soft delete keeps history
)
UNIQUE INDEX schedules_name_live ON schedules(name) WHERE deleted_at IS NULL;
INDEX schedules_due ON schedules(next_due_at) WHERE status='active' AND deleted_at IS NULL;

runs(                          -- one row per (schedule, due time)
  id TEXT PK, schedule_id TEXT NOT NULL REFERENCES schedules,
  due_at INTEGER NOT NULL,
  schedule_revision INTEGER NOT NULL,     -- which version of the definition this run used
  idempotency_key TEXT NOT NULL UNIQUE,   -- "<schedule_id>:<due_at ISO>"
  status TEXT NOT NULL,       -- pending | running | succeeded | failed | timed_out
                              -- | skipped | missed | canceled | abandoned
  status_reason TEXT NULL,    -- e.g. "overlap", "schedule paused", "crash-retry cap reached"
  attempt_count INTEGER NOT NULL DEFAULT 0,
  started_at, finished_at, duration_ms, exit_code, signal,   -- copied from the last attempt
  not_before INTEGER NULL,    -- retry backoff (planned, nice-to-have)
  created_at
)
UNIQUE(schedule_id, due_at);                          -- ← the "never claimed twice" guarantee
INDEX runs_history ON runs(schedule_id, due_at DESC, id DESC);
INDEX runs_queue ON runs(status, due_at) WHERE status IN ('pending','running');

run_attempts(                  -- one row per physical execution
  id TEXT PK, run_id TEXT NOT NULL REFERENCES runs, attempt_no INTEGER NOT NULL,
  boot_id TEXT NOT NULL,      -- which service process ran it (forensics)
  status TEXT NOT NULL,       -- running | succeeded | failed | timed_out | interrupted | spawn_failed
  interrupt_cause TEXT NULL,  -- crash | shutdown  (only `crash` counts toward the poison-pill cap)
  pid INTEGER NULL, pgid INTEGER NULL,
  proc_start_ticks INTEGER NULL,  -- from /proc/<pid>/stat; guards the orphan kill against PID reuse
  started_at, finished_at, duration_ms, exit_code, signal, error TEXT NULL,
  stdout_tail BLOB NULL, stderr_tail BLOB NULL        -- planned (nice-to-have: output capture)
)
UNIQUE(run_id, attempt_no);

meta(key PK, value)            -- schema_version, last_boot_id, …
```

Why two tables (`runs` + `run_attempts`)? The brief's "save each run" fields (due, started,
duration, exit code, success) live on `runs`, so the history API stays simple. `run_attempts` is
the audit trail that answers "why did this run twice?". Retries (nice-to-have) need nothing new: a
retry is just another attempt.

SQLite settings: `journal_mode=WAL`, `synchronous=FULL` (a commit is on disk before we act on it;
this costs a little write speed, which we can afford), `foreign_keys=ON`, `busy_timeout=5000`.
Schema migrations are numbered SQL files, applied in one transaction at boot.

---

## 4. The run lifecycle (the part that must be right)

### 4.1 Happy path: each arrow is one committed transaction

```
 [schedule.next_due_at <= now]
        │  T1  CLAIM: INSERT run(pending) ON CONFLICT(schedule_id,due_at) DO NOTHING;
        │            UPDATE schedule SET next_due_at = next(due_at) WHERE next_due_at = :old  (CAS)
        ▼
   run: pending
        │  T2  START: INSERT attempt(running, boot_id); UPDATE run SET status='running'
        │            WHERE status='pending'   (CAS: only one executor wins)
        ▼                       ── COMMIT, *then* spawn ──  (write-ahead: intent is durable first)
   child running  ── T2b: UPDATE attempt SET pid,pgid  (best effort, used to kill orphans)
        │  T3  FINISH: UPDATE attempt + run SET status, exit_code, finished_at, duration
        ▼
   run: succeeded | failed | timed_out
```

Crash at any point, and what recovery does (this is what the kill test checks at each point):

| Crash point | State on disk | Recovery action | Result |
|---|---|---|---|
| Before T1 | schedule.next_due_at ≤ now | Normal tick claims it (misfire policy applies) | Runs once |
| After T1, before T2 | run `pending` | Executor picks it up | Runs once |
| After T2, before spawn | attempt `running`, `pid NULL` | Attempt → `interrupted`, new attempt, **same key** | Runs once in fact, but recorded as a *possible* duplicate (indistinguishable from the next row) |
| After spawn, before T2b | attempt `running`, `pid NULL`, child alive | Same as above. The orphan **can't be killed** (no pgid); in Docker it already died with the container | **Possible 2×, visible** |
| After T2b, before T3 | attempt `running`, pid set | Kill orphaned pgid if alive (start time matches); attempt → `interrupted`; new attempt, **same key** | **Runs ≥ 2× (the documented window), visible** |
| T3 write fails, service still up | attempt `running` in *this* boot | Log the result and **exit non-zero at once**, so recovery runs on the restart (no in-process retry: §6.8) | Re-run on the next boot, visible |
| After T3 | run final | Nothing | Runs once |

### 4.2 Misfires: due times missed while down or paused
Assumption: after a long outage, "run every missed due time back to back" is rarely wanted (36
licence checks in a row is noise), but some jobs do need it (an hourly report per hour). So this is
a per-schedule `misfire_policy`.
**Phase 1 implements `run_once` only**, as a fixed rule; the other two policies are a phase 2
migration. Every extra policy multiplies the cases the kill tests have to cover (brief §6: "the
most common mistake is building more features").
- `run_once` **(phase 1 behaviour)**: run the most recent missed due time; the others are written as
  `runs(status='missed')` so the gap is **visible** in history (capped at N rows per catch-up, with a
  summary row past that, so an every-second schedule after a week offline can't fill the database).
- `run_all`: claim and run every missed due time in order (capped, same as above).
- `skip`: record them as `missed`, resume from the next future due time.

Pause → resume does **not** catch up: the paused window counts as deliberate, and `next_due_at`
is recomputed from *now*.

### 4.3 Overlap: next due time arrives while the previous run is still running
A schedule never has two attempts running at once (this also keeps crash recovery simple).
`overlap_policy` (**phase 1: `skip` only**, fixed; `queue` is phase 2). Every skip writes a
`run.skipped` log event (with `schedule_id`, the skipped `due_at`, and the `run_id` it overlapped
with), so the logs and the history API tell the same story.

Overlap only happens between runs of the **same** schedule; different schedules never block each
other. Two such runs have the same definition, unless the schedule was changed (import `upsert`)
while one was running. To make that case visible, each schedule has a `revision` that goes up on
every real definition change, and each run stores the `schedule_revision` it was claimed from.
*Considered and deferred:* "skip if the revision is the same, queue if it changed". It is cheap to
detect but adds a new crash-recovery state (a queued run waiting behind a running one) for a rare
case. It goes to phase 2 with the caller-declared `queue` option. The scheduler can never detect
that the *data* a command reads changed; only the job's owner knows that, which is why `queue`
will be a per-schedule choice.
- `skip`: the new due time is recorded as `skipped` with reason `overlap`.
- `queue`: the new due time stays `pending` until the previous run finishes (at most one queued;
  more than that coalesce into `skipped`).

### 4.4 Executing a command
- `/bin/sh -c <command>`, `detached: true` (own process group, so a timeout or recovery kills the
  whole tree), `stdin: ignore`.
- stdout/stderr are **always drained** (otherwise a chatty job blocks on a full pipe and hangs).
  Phase 1 keeps the last 64 KB in a ring buffer and logs it; phase 2 stores it (output capture).
- Environment: a **clean** environment (PATH, HOME, LANG plus the schedule's `env` and
  `secret_env`) and never the
  service's own environment, which may hold secrets such as the API token. The scheduler adds:
  `SCHEDULER_SCHEDULE_ID`, `SCHEDULER_RUN_ID`, `SCHEDULER_ATTEMPT`, `SCHEDULER_DUE_AT`,
  `SCHEDULER_IDEMPOTENCY_KEY`. User env keys starting with `SCHEDULER_` are rejected.
- Timeout: `SIGTERM` to the process group, `SIGKILL` 10 s later → status `timed_out`.
- Success means exit code 0. A non-zero code, a death by signal, or a spawn error (e.g. missing
  `cwd`) is a failure, and the reason is recorded.
- Global concurrency limit (`MAX_CONCURRENT_RUNS`, default 8). Runs that don't fit wait durably as
  `pending`. Lateness (`started_at - due_at`) is recorded, so a saturated pool shows up in the data.

### 4.5 Recovery on boot (runs before the scheduler starts ticking)
1. New `boot_id`. Migrate the DB.
2. For every attempt with `status='running' AND boot_id != current`: if `pgid` is set and still alive
   (checked against the process start time to guard against PID reuse), kill the group. Mark the
   attempt `interrupted`. Set the run back to `pending`.
   If the schedule was **deleted** in the meantime, the run becomes `canceled` instead (reason
   `schedule deleted`), not re-run. If it was **paused**, the run is still re-run: the due time was
   claimed while the schedule was active, so it is owed (pause stops *future* claims, §6.25).
3. **Poison-pill guard:** a run with ≥ `MAX_CRASH_ATTEMPTS` (default 3) attempts interrupted by a
   **crash** becomes `abandoned`, so a command that crashes the host can't cause an endless
   restart-and-rerun loop. Attempts interrupted by a graceful shutdown (deploys) do **not** count, or
   three deploys in a row during a long nightly job would abandon it.
   This is the one deliberate exception to at-least-once, and it is stated in §1.
4. Start the executor, then the tick loop, then mark the service ready.

### 4.6 Graceful shutdown (SIGTERM, e.g. a deploy)
Stop claiming, stop accepting HTTP, wait up to `SHUTDOWN_GRACE_SECONDS` for running children; for
any still running, signal their groups and mark the attempts `interrupted` with cause `shutdown`. They re-run on the next
boot, which is consistent with the guarantee. Compose sets `stop_grace_period` above that value.

### 4.7 The tick loop
Sleep until `min(next_due_at)`, capped at 1 s, and wake early when a schedule is created or resumed.
Each tick claims every due schedule in **one** transaction. Times are stored in UTC ms; cron is
evaluated in the schedule's timezone by `croner`.

---

## 5. API (v1)

| Method & path | Notes |
|---|---|
| `POST /v1/schedules` | Validates everything. `409` on a duplicate live `name`. Returns `next_due_at`. |
| `GET /v1/schedules?status=&limit=&cursor=` | Keyset pagination |
| `GET /v1/schedules/:id` | `404` if deleted |
| `POST /v1/schedules/:id/pause` / `resume` | Idempotent: pausing a paused schedule returns `200` with the same state |
| `DELETE /v1/schedules/:id` | Soft delete; pending runs → `canceled`; a running attempt is allowed to finish and is recorded; history stays readable |
| `GET /v1/schedules/:id/runs?limit=&cursor=` | Newest first by `(due_at DESC, id DESC)`; opaque, tamper-checked cursor. Each run has `attempt_count`, `possible_duplicate`, `lateness_ms` |
| `GET /v1/runs/:id` | Run plus its attempts (the "why did it run twice" view) |
| `GET /v1/export?include_secrets=` | `{ "version": 1, "exported_at", "schedules": [...] }`: definitions only, no ids, no history. By default each `secret_env` key is exported with value `null`; values appear only with an explicit `include_secrets=true`, which is written to the log as an audit event |
| `POST /v1/import?mode=upsert\|create_only&dry_run=` | Everything is validated first, then applied in **one transaction** (all or nothing); matched by `name`; importing the same file twice gives the same result |
| `GET /healthz`, `GET /readyz` | Readiness = DB reachable **and** a tick happened recently **(planned, but cheap; compose's healthcheck uses it)** |
| `GET /metrics` | Prometheus **(planned, nice-to-have)** |

Errors use one JSON shape: `{ "error": { "code", "message", "details" } }`. The body limit is 1 MB.

**API-level idempotency.** A client that retries `POST /v1/schedules` after a timeout must not
create two schedules. The unique live `name` is the natural idempotency key: re-posting an
**identical** definition returns `200` with the existing schedule; the same name with a
**different** definition returns `409`. Pause, resume, delete and import are idempotent by
construction. No separate `Idempotency-Key` header is needed.

---

## 6. Edge cases and failure modes

**Process / crash**
1. `SIGKILL` at each crash point in §4.1: covered by the table there and by the kill tests.
2. The child outlives the killed service (orphan), then a re-attempt would run alongside it. → pgid
   kill on recovery; in Docker, `init: true` (tini) plus container death take the whole tree.
3. PID reused after a reboot. → Compare the process start time (`/proc/<pid>/stat`) before killing.
4. A job that crashes the service every time. → Crash-retry cap → `abandoned`.
5. The job spawns a daemon that leaves its process group. → **Documented limitation.**
6. `SIGTERM` during a deploy: graceful path in §4.6.
7. Zombie processes in the container. → tini as PID 1.
7a. Crash after spawn but before the pid is written. → The orphan can't be found; inside Docker it
    died with the container; outside Docker it is a **documented limitation** (§4.1 table).
7b. Repeated deploys during a long job. → Shutdown interruptions don't count toward the cap (§4.5).

**Storage**

8. Disk full, or a DB write fails after the child finished. → Write the result to the structured
   log and **exit non-zero immediately**. Staying up would leave the attempt `running` for this
   boot forever, which blocks the schedule (overlap `skip`) and is never recovered. Exiting hands
   it to boot recovery, which the kill tests already cover: a visible re-run. No in-process retry
   of the write: with one connection SQLite has no lock contention to wait out, and a full or
   broken disk doesn't heal in seconds. A retry would add a code path without adding safety.
   (This is unrelated to the nice-to-have "retries when a command fails", which re-runs the
   *command*.)
8a. SQLite on a Windows bind mount (Docker Desktop). → WAL locking is unreliable on such mounts,
    so compose uses a **named volume**, never a host bind mount, for `/data`.
9. DB corrupt or unreadable at boot. → Fail fast with a non-zero exit; never start with empty state.
10. Crash in the middle of an import. → One transaction, so nothing is applied.
11. Power loss right after a commit. → `synchronous=FULL` makes the commit durable before we act on it.

**Time**

12. Downtime across many due times. → `misfire_policy` (§4.2), gaps visible, row cap.
13. DST spring-forward (02:30 doesn't exist) and fall-back (01:30 happens twice). → Whatever
    `croner` does, pinned by tests and documented; the key uses the UTC instant, so two real instants
    are two runs.
14. Wall clock jumps backwards (NTP). → `UNIQUE(schedule_id, due_at)` stops a re-claim;
    `next_due_at` only moves forward (CAS).
15. Wall clock jumps forward. → Treated as a misfire.
16. Interval drift. → Due times are computed as `anchor + k·interval`, never as `last_finish + interval`.
17. A cron expression that never fires (`0 0 30 2 *`). → Rejected when the schedule is created.
18. Many schedules due at the same instant. → One claim transaction plus the bounded pool; lateness
    is recorded.

**Execution**

19. The job hangs. → Timeout, then the group is killed.
20. The job floods stdout. → Always drained, ring buffer.
21. The job reads stdin. → `ignore` (it gets EOF).
22. The `cwd` was removed after the schedule was created. → `spawn_failed` with the reason.
23. Non-UTF-8 output. → Stored as bytes, decoded leniently in the API.
24. Overlap. → §4.3.
25. Schedule paused or deleted while it has a pending or running run. → Pending runs are canceled
    with a reason; a running one is allowed to finish. If the service crashes during that run,
    recovery re-runs it for a paused schedule and cancels it for a deleted one (§4.5).
25a. Import (`upsert`) changes a schedule while one of its runs is executing. → The running attempt
    keeps the old command; `next_due_at` is recomputed if the timing changed; the change is logged.

**API / input**

26. Both `cron` and `interval` set, or neither; interval ≤ 0 or below a minimum (1 s); a bad timezone;
    a bad cron; an empty command; oversized env or command; reserved env keys. → `400` with details.
27. Malformed JSON → `400`; oversized body → `413`; unknown fields → `400` (strict schemas).
28. A cursor that was tampered with → `400`.
29. An import with duplicate names, an unknown `version`, or partly invalid content. → Rejected as a
    whole, with every error listed.
30. Concurrent pause and delete on the same schedule. → Guarded updates; the last valid transition
    wins, and an invalid one (resume after delete) returns `404`/`409`.

**Security**

31. This service *is* remote code execution by design. → Bearer-token auth on every route except
    `/healthz` (`API_TOKEN` env; the service refuses to start without it unless `AUTH_DISABLED=true`
    is set explicitly); compose publishes the port on `127.0.0.1` only; the container runs as a
    non-root user with a read-only root filesystem except `/data` and `/tmp`.
32. Secrets in schedule env. → A schedule has two maps: `env` (plain config, returned and exported
    as is) and `secret_env` (write-only). Secret values are never logged and never returned by
    `GET`; the response lists the keys only. Export sends secret keys with value `null` unless the
    caller asks explicitly with `include_secrets=true` (logged as an audit event). On import, a
    `null` secret means "keep the value the target already has"; if the target has none, the whole
    import is rejected with a list of the missing secrets (all or nothing, §6.29). Teams usually
    want different secrets per environment anyway, so the default export is the useful one.
    **Limitation:** secrets sit unencrypted in the SQLite file; encryption at rest is in "What I did
    not finish".
33. SQL injection. → Parameterized statements only.

---

## 7. Testing strategy

The brief scores tests on whether they go at the **hard parts**. Coverage comes second, but it is
enforced.

| Layer | What | How |
|---|---|---|
| **Kill tests (the headline)** | For each crash point in §4.1: start the real service (`node dist/main.js`, temp DB), create a schedule whose command appends `$SCHEDULER_IDEMPOTENCY_KEY:start/end` to a marker file and sleeps; `SIGKILL` the service **and its process group** at the chosen point (via `SCHEDULER_FAULT`, or by polling for the `running` state); restart; then assert: (a) every due time in the window has exactly one `runs` row; (b) every run ends in a final state; (c) a duplicate execution appears only as an `interrupted` attempt plus a later one with the same key; (d) the marker file matches the DB exactly. | Vitest, child processes, Linux |
| **Randomized kill loop** | Kill at random times N times in a row (seeded) against an every-second schedule; the same invariants must hold after each restart. A lightweight first version of the chaos mode. | Same harness |
| **Orphan test** | Kill only the service, so the child survives; on restart, recovery must kill the child before re-running. | Same harness |
| **Unit** | Next-due-time computation (cron, interval, timezones, DST, property-based with `fast-check`), state-machine transitions, CAS conflicts, misfire and overlap policies, recovery decisions, the poison-pill cap, import validation, cursor encoding, env sanitizing. | Fake `Clock`, `Spawner`, `ProcessProbe`; in-memory SQLite |
| **API** | Every route, every error code, pagination order and stability while rows are being inserted, import atomicity. | `fastify.inject()` |
| **Container smoke** | `docker compose up`, create a schedule, `docker kill`, `docker compose up`, check history. | CI job |

Coverage: Vitest v8. The goal is **100 % of `src/`**, enforced in CI. If a line truly can't be
reached in a test, it carries an explicit `/* v8 ignore */` with a reason, never a silent exclusion.
One command: `npm test` (unit + API + kill tests). CI runs it on Ubuntu, then the container smoke test.

Note: the kill tests depend on POSIX signals and process groups. They run in Linux (CI and Docker),
not natively on Windows. `npm run test:docker` runs the whole suite inside a container for local
use on Windows.

---

## 8. Cross-cutting concerns

- **Reliability / resilience:** write-ahead attempts, CAS transitions, boot recovery, timeouts,
  poison-pill cap, graceful shutdown, durable queue (pending runs live in the DB, not in memory).
- **Observability:** pino JSON logs, each line carrying `schedule_id`, `run_id`, `attempt`,
  `idempotency_key`, `boot_id`; one log event per state transition, so logs and DB tell the same
  story. Lateness and duration are on every run. **(planned)** `/metrics`: runs by status,
  lateness histogram, pool saturation, last tick age.
- **Scalability (within "one instance"):** indexed due-time lookups, keyset pagination, bounded
  pool, batched claims. The repo interface is SQL-shaped so that swapping in Postgres later (claims
  with `FOR UPDATE SKIP LOCKED` plus a lease) is a contained change. Multi-instance is **out of
  scope** per the brief.
- **Security:** §6 items 31–33.
- **Testability:** injected clock, spawner and probe; fault points; pure domain functions.
- **Deployability:** multi-stage Dockerfile (`node:22-bookworm-slim`, `npm ci --omit=dev`,
  non-root), compose with a named volume, `init: true`, `restart: unless-stopped`, a healthcheck,
  `stop_grace_period`; config from env only, validated at boot; migrations at boot.

---

## 9. Designs I dropped

1. **In-memory timers (`node-cron` / `setTimeout` per schedule) with schedules saved to a JSON
   file.** This is what you usually build in the first hour. Dropped because nothing durable says
   "this due time was claimed or started", so after a crash you can't tell *did not run* from
   *ran but the result was lost*. It also needs hand-written atomic file writes.
2. **Redis + a job queue (BullMQ), or Postgres with a separate worker container.** Real
   queue semantics and a path to many workers. Dropped because the brief says one instance: it adds
   a second stateful service whose durability settings (Redis AOF fsync) would become part of my
   guarantee, and it makes the kill test harder to reason about. The SQLite schema keeps the same
   claim → start → finish shape, so moving later is possible.
3. **At-most-once (mark the run done before spawning).** Simpler, and never duplicates. Dropped for
   the reasons in §1: a lost run leaves nothing behind, while a duplicate leaves a record.
4. *(Considered)* **Letting children survive a restart and re-attaching to them.** You can't
   recover a pipe or wait for the exit code of a process you didn't spawn, and container restarts
   kill them anyway. Dropped in favour of killing the group and re-running.
5. *(Considered)* **A "go-signal" wrapper to close the pid gap (§1).** Spawn a tiny wrapper that
   blocks on stdin, save its pid, then write "go" so it `exec`s the real command. If the service
   died before "go", the wrapper reads EOF and exits without running anything, so recovery could
   tell "never ran" from "possibly ran". Dropped because it doesn't change the guarantee or the
   recovery action (re-run with the same key either way); it only makes `possible_duplicate` more
   precise, at the cost of an extra process layer around every command.

---

## 10. Assumptions (things the brief didn't say)

1. Jobs run **inside the service's container**, so "a binary available to the service" means a
   binary in that image. Extra tools need a derived image or a mounted volume.
2. The service host clock is correct (NTP). There is no external time source.
3. Schedules have a unique human `name`; ids are per environment, and import/export matches on
   `name`.
4. Export holds definitions and pause state only, never run history or ids. Imported schedules
   compute `next_due_at` from the time of import (no backfill).
5. Minimum granularity is 1 second; 6-field cron (with seconds) is allowed.
6. "Delete" keeps history (soft delete) for auditability.
7. No update/PATCH endpoint (not in the must-have list). Changing a schedule means delete and
   re-create, or import with `mode=upsert`.
8. Single tenant; one static API token is enough auth for this exercise.
9. Run history is kept forever for now (retention is a "what I did not finish" item).
10. The target OS is Linux (container). Windows is not supported as a runtime.

---

## 11. Delivery plan

**Time budget.** The brief says about 4 hours, never more than 6. The order below spends the time
on what is reviewed first (the guarantee and the kill test) and cuts width, not depth: fixed
misfire and overlap policies, no PATCH, no metrics until phase 2. If time runs short, cut from
the end of phase 1's API list, never from recovery or the kill tests.

**Phase 1: must-have (to finish first).** Skeleton + config + DB/migrations → domain (time
computation, validation) → repo → scheduler tick + claim → executor → recovery → API (CRUD, runs,
import/export) → **kill tests** → Dockerfile/compose → CI → README. Small commits with an `llm-log/`
entry for each.

**Phase 2: nice-to-have, in order of value to the guarantee.**
1. `/healthz` + `/metrics` (hooks already exist through the transition events).
2. Retries with exponential backoff and full jitter (`not_before` on `runs`; a retry is just another
   attempt with the same key).
3. Output capture (`stdout_tail`/`stderr_tail` columns already in the schema).
4. Chaos mode (`CHAOS=1`: random self-`SIGKILL` + random command failure), plus the bugs it found.

---

## 12. Decisions taken, and questions still open

Decided:
1. **Secrets are not exported in plaintext by default**; only with an explicit
   `include_secrets=true` (§5, §6.32). Plaintext export is a leak waiting to happen.
2. **TypeScript** (strict mode): type errors caught before running, safer refactoring, and types
   shared from the zod schemas through the repo to the API responses.
3. **`DESIGN.md` lives in `design/`**; the README links to it from the top.
4. **Bearer-token auth stays** (§6.31): the service runs arbitrary commands over HTTP.
5. **No in-process retry of the result write**; exit and let recovery handle it (§6.8).

6. **Misfire: `run_once`** is the only phase 1 behaviour (§4.2); `run_all`/`skip` are phase 2.
7. **The brief PDF is not published** (`.gitignore`).
8. **Overlap: `skip`** always in phase 1, with reason `overlap` and a `run.skipped` log event;
   runs record `schedule_revision`. Revision-aware queueing is deferred (§4.3).

Nothing is open. Ready to implement phase 1.
