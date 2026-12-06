# DESIGN.md — A scheduler you can trust

> **Status: Phase 1 (every must-have) is implemented and tested: kill tests, chaos test, unit tests
> with a 100 % coverage gate, CI on every push. Phase 2 (the nice-to-haves) is not started; see
> the README's "What I did not finish".** Where the implementation changed the design, the section
> says so: "changed during implementation", "audit fix" (found by a failure audit before the
> tests), or "review fix" (found by reading the code against this document afterwards).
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

The same picture as Mermaid (GitHub renders this block; rendered PNG/PDF versions go next to
this file in `design/`):

```mermaid
flowchart LR
    client([HTTP client])

    subgraph proc["One Node.js process (one container)"]
        direction LR
        api["Fastify API<br/>routes · auth · validation"]
        svc["ScheduleService<br/>CRUD · pause/resume · import/export"]
        sched["Scheduler loop (tick)<br/>claims due times"]
        exec["Executor<br/>bounded pool"]
        rec["Recovery<br/>runs once at boot"]
        repo["Repository<br/>all SQL · one transaction per method"]
    end

    db[("SQLite (WAL, synchronous=FULL)<br/>/data/scheduler.db<br/>Docker named volume")]
    child["Child process<br/>/bin/sh -c &lt;command&gt;<br/>own process group"]

    client -->|"HTTP on 127.0.0.1 + bearer token"| api
    api --> svc --> repo
    sched -->|"T1 claim: run = pending"| repo
    exec -->|"T2 start / T3 finish"| repo
    exec -->|"spawn after T2 commits"| child
    rec -->|"interrupted attempts → pending<br/>kill orphan process groups"| repo
    rec -.->|"kill orphan group"| child
    repo --> db
```

Rendered: [PNG](Architecture%20Flow%20Diagram.png) · [PDF](Architecture%20Flow%20Diagram.pdf)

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

### 3.1 Why SQLite

The brief fixes one instance, run locally with `docker compose up`. Given that, the database's
job is to make the guarantee true, and SQLite does that with the fewest moving parts:

- **No second service.** The database is a file inside the service's process. There's no network
  between the scheduler and its state, so there's no "the DB was unreachable" failure mode, no
  connection pool, and no startup ordering in compose. The kill test reasons about **one**
  process: kill it, and the state on disk is exactly what was committed.
- **Real transactions and constraints.** ACID transactions, `UNIQUE` and `CHECK` constraints,
  and foreign keys. The core guarantee ("a due time is never claimed twice") is a `UNIQUE`
  constraint enforced by the database, not by our code.
- **Durability we control.** WAL plus `synchronous=FULL`: when a commit returns, it is on disk.
  That's the property the write-ahead attempt (§4.1) depends on.
- **Synchronous driver.** `better-sqlite3` runs a transaction as one blocking call, so no other
  piece of our code can run in the middle of it (no `await` points inside a transaction). That
  removes a whole class of interleaving bugs that an async driver would let in.
- **Zero operations.** Backup is copying a file. Nothing to tune or upgrade.

| Alternative | Why not (for this brief) |
|---|---|
| **PostgreSQL** | The right choice for **several instances** (`FOR UPDATE SKIP LOCKED`, leases). Here it adds a second container, network failures between the service and its state, and an async driver with interleaving. The repo layer is SQL-shaped so this move stays contained. |
| **Redis** (+ BullMQ) | Durability depends on AOF fsync settings, which would become part of our guarantee; no relational constraints, so "claimed once" would be our code, not the DB. |
| **MongoDB** | Multi-document transactions need a replica set; unique constraints exist but the model adds nothing we need here. |
| **JSON file** | No transactions: atomic writes, partial-write recovery and locking would all be hand-written. That's dropped design 1 (§9). |
| **`node:sqlite`** (built into Node) | Same engine, but still marked experimental in Node 24; `better-sqlite3` is mature and widely used. |

Its limits, accepted: one writer at a time (thousands of small transactions per second is far
beyond what a scheduler needs), and one host (the brief rules out several machines).

### 3.2 Tables

```sql
schedules(
  id TEXT PK,                 -- UUIDv7, generated by the service. THE key: every API path uses it
  name TEXT NOT NULL,         -- human label, slug format (§3.4); unique among live schedules;
                              -- used only to match schedules across environments on import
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
  status_reason TEXT NULL,    -- why the *due time* ended this way: "overlap", "schedule paused",
                              -- "schedule deleted", "crash-retry cap reached"
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_attempt_id TEXT NULL REFERENCES run_attempts,  -- the attempt whose result is the run's result
  finished_at INTEGER NULL,   -- when the run reached a final state (also set for skipped/missed/canceled)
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
  started_at, finished_at, duration_ms, exit_code, signal, error TEXT NULL
  -- output capture (nice-to-have) would add stdout_tail / stderr_tail BLOB columns by a migration
)
UNIQUE(run_id, attempt_no);

meta(key PK, value)            -- last_boot_id (the schema version is SQLite's PRAGMA user_version)
```

### 3.3 Why two tables (`runs` + `run_attempts`)

They model two different things, and the guarantee is stated in terms of both:

- A **run** is a *due time*: "the 03:00 slot of schedule X". There is exactly one per due time.
- An **attempt** is a *process*: "the shell we started at 03:00:01 in boot `b7`". There are zero,
  one or several per run.

§1 says "a due time is never claimed twice" (a fact about runs) and "a command may execute more
than once, visibly" (a fact about attempts). One table can't hold both facts:

| One-table option | What breaks |
|---|---|
| **One row per attempt** (no `runs`) | `UNIQUE(schedule_id, due_at)` can't exist, since a re-attempt needs a second row for the same due time. "Never claimed twice" stops being a DB constraint and becomes our code's promise. The history API would list a crashed slot twice, and "did the 03:00 slot run?" becomes a `GROUP BY`. |
| **One row per run, overwritten on re-attempt** | The first attempt's pid, boot id and start time are gone after the second attempt writes over them. The duplicate becomes **quiet**, which the brief forbids. |
| **One row per run, attempts in a JSON column** | Works, but every attempt rewrites the whole array, and the forensic questions ("all attempts interrupted in boot `b7`", "attempts still `running`") stop being indexed queries. |

The two status fields look alike but are separate state machines with different values:

| | `runs.status` (a due time) | `run_attempts.status` (a process) |
|---|---|---|
| Values | `pending` `running` `succeeded` `failed` `timed_out` `skipped` `missed` `canceled` `abandoned` | `running` `succeeded` `failed` `timed_out` `interrupted` `spawn_failed` |
| Only here | `pending`, `skipped`, `missed`, `canceled`, `abandoned`: these runs may have **no** process at all | `interrupted`: never a final state for a run (the run goes back to `pending`) |
| Reason field | `status_reason`: why the slot ended this way (overlap, paused, deleted, cap) | `interrupt_cause`: why the process stopped (`crash` or `shutdown`) |

**No copied columns.** Revision 2 copied `started_at`, `duration_ms`, `exit_code` and `signal` from
the last attempt onto the run. That was duplication with a meaning that wasn't clear (start of the
first attempt or the last?). Now the run points at `last_attempt_id`, and the history API joins it
(cheap: one indexed lookup per row). `started_at`, `duration_ms` and `exit_code` in the API are the
last attempt's; `lateness_ms` is the **first** attempt's start minus `due_at`. Each fact is stored
once.

Retries (nice-to-have) need nothing new: a retry is just another attempt.

SQLite settings: `journal_mode=WAL`, `synchronous=FULL` (a commit is on disk before we act on it;
this costs a little write speed, which we can afford), `foreign_keys=ON`, `busy_timeout=5000`.
Schema migrations are numbered SQL files, applied in one transaction at boot.

### 3.4 Identifiers: `id` is the key, `name` is a label

Every schedule's key is a service-generated **UUIDv7** `id`. All API paths use it
(`/v1/schedules/:id`), every foreign key uses it, and it is never chosen by a caller.

`name` is a required, unique (among live schedules) **label** with a strict format:
`^[a-z0-9][a-z0-9._-]{0,99}$` (for example `nightly-tests`). It has two jobs only:
1. **Matching across environments on import.** Ids are generated per environment, so the
   `nightly-tests` in staging and the one in production have different ids. Matching on `name`
   lets an import update the right schedule instead of creating a copy.
2. **Idempotent create** (§5): a retried `POST` with the same name doesn't create a second schedule.

Why the format rule: no spaces, no capitals, no Unicode look-alikes, so two names can't look the
same but differ, and a name is always safe in logs and URLs. It is never put into a shell command
or concatenated into SQL.

**On guessable identifiers.** Hiding identifiers is not a security control here, for any id
format. Every route except `/healthz` requires the bearer token, and anyone holding it can list all
schedules anyway (one tenant, §10.8). Unguessable ids matter in multi-tenant systems where a broken
permission check lets user A open user B's object by guessing its id; this service has no such
boundary. A UUID is used as the key because it is generated by the service, stable, and can't
collide, not because it is secret (it shows up in URLs and logs).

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
        │  T3  FINISH: UPDATE attempt SET status, exit_code, signal, finished_at, duration;
        │            UPDATE run SET status, last_attempt_id, finished_at
        ▼
   run: succeeded | failed | timed_out
```

The same flow as a Mermaid sequence diagram, with the crash points (CP) from the table below:

```mermaid
sequenceDiagram
    autonumber
    participant S as Scheduler loop
    participant DB as SQLite
    participant E as Executor
    participant C as Child process

    Note over S,DB: CP0 · crash before T1 → next tick claims it
    S->>DB: T1 CLAIM — insert run (pending), move next_due_at (CAS)
    DB-->>S: committed
    Note over DB,E: CP1 · crash after T1 → run stays pending, started after reboot
    E->>DB: T2 START — insert attempt (running, boot_id), run → running (CAS)
    DB-->>E: committed (intent is durable)
    Note over E,C: CP2 · crash after T2, before spawn → possible duplicate (pid unknown)
    E->>C: spawn /bin/sh -c command (own process group)
    Note over E,C: CP3 · crash after spawn, before pid saved → orphan can't be found
    E->>DB: T2b — save pid, pgid, start time (best effort)
    Note over E,C: CP4 · crash while running → kill orphan group, re-run with same key
    C-->>E: exit (code or signal) / timeout
    E->>DB: T3 FINISH — attempt + run final status
    Note over E,DB: CP5 · T3 write fails → log result, exit non-zero → recovery re-runs
    DB-->>E: committed → run succeeded / failed / timed_out
```

Rendered: [PNG](The%20run%20lifecycle%20-%20Happy%20Path%20%28Sequence%20Diagram%29.png) · [PDF](The%20run%20lifecycle%20-%20Happy%20Path%20%28Sequence%20Diagram%29.pdf)

Crash at any point, and what recovery does (this is what the kill test checks at each point):

| Crash point | State on disk | Recovery action | Result |
|---|---|---|---|
| Before T1 | schedule.next_due_at ≤ now | Normal tick claims it (misfire policy applies) | Runs once |
| After T1, before T2 | run `pending` (claimed, no attempt yet) | Nothing special: after boot the executor starts every `pending` run, oldest `due_at` first. The misfire rule does **not** apply (the slot is already claimed, so it is owed) | Runs once, late; `lateness_ms` shows by how much |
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
  `runs(status='missed')` so the gap is **visible** in history. At most `MISSED_ROWS_CAP` (default
  100) `missed` rows are written per catch-up, so an every-second schedule after a week offline
  can't fill the database. Past the cap, the `run.missed` log event says so (`truncated: true`).
  *Changed during implementation:* the draft had a "summary row" past the cap. That clashed with
  the core rule that every run row is exactly one due time (`UNIQUE(schedule_id, due_at)`): a
  summary row would need a made-up due time and a new status, and would muddy history and
  pagination. So the overflow is reported in the log, not in the table.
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
- **A run owns its process group.** When the shell exits, anything it left running in the
  background (`some-daemon &`) is killed (`SIGKILL` to the group). The same thing already happens
  on timeout, shutdown and crash recovery, so the rule is the same in every case: a run's
  processes end with the run, and nothing from one run is still alive when the next one starts.
  A job that needs a long-lived process should use a real service manager, not the scheduler.
  *Added during implementation; agreed with the owner afterwards.*
- stdout/stderr are **always drained** (otherwise a chatty job blocks on a full pipe and hangs).
  Phase 1 keeps the last **4 KB** of each stream in memory and writes it to a `run.output` log event
  at **debug** level only (output may contain secrets, so it is off at the default `info` level).
  Storing output and serving it through the API is the phase 2 output-capture feature, which will
  decide the real size. *(The draft said 64 KB; reduced because one log line is the only place it
  goes in phase 1.)*
- Environment: a **clean** environment (PATH, HOME, LANG plus the schedule's `env` and
  `secret_env`) and never the service's own environment, which may hold secrets such as the API
  token. `TZ` is set to the schedule's timezone. The scheduler adds:
  `SCHEDULER_SCHEDULE_ID`, `SCHEDULER_SCHEDULE_NAME`, `SCHEDULER_RUN_ID`, `SCHEDULER_ATTEMPT`,
  `SCHEDULER_DUE_AT`, `SCHEDULER_IDEMPOTENCY_KEY`. User env keys starting with `SCHEDULER_` are rejected.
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
4. Runs left `pending` by an earlier boot (claimed, never started) need no special step: they are
   ordinary queue entries, and the executor starts them first because their `due_at` is oldest.
5. Open the HTTP port, then start the executor, then the tick loop. *Review fix:* the port used to
   open last, so if it was taken (say, a second copy started by mistake) the process exited just
   after starting jobs, leaving them orphaned and re-run on the next boot as duplicates for nothing.
   Now a taken port stops the boot before any job starts. Recovery (steps 1–3) still runs first;
   it only touches the DB and orphans of the *previous* boot, so it is safe to repeat.

### 4.6 Graceful shutdown (SIGTERM, e.g. a deploy)
Stop claiming, stop accepting HTTP, wait up to `SHUTDOWN_GRACE_SECONDS` for running children; for
any still running, signal their groups and mark the attempts `interrupted` with cause `shutdown`. They re-run on the next
boot, which is consistent with the guarantee, unless their schedule was deleted meanwhile: the executor
cancels a pending run of a deleted schedule instead of starting it (§6.25, review fix). Compose sets
`stop_grace_period` above that value.

### 4.7 The tick loop
Sleep until `min(next_due_at)`, capped at 1 s, and wake early when a schedule is created or resumed.
After a failed tick or a failed claim, sleep the full 1 s (§6.8b, §6.18a).
Each tick claims every due schedule in **one** transaction. Times are stored in UTC ms; cron is
evaluated in the schedule's timezone by `croner`.

---

## 5. API (v1)

| Method & path | Notes |
|---|---|
| `POST /v1/schedules` | Validates everything. `201` when created; `200` with the existing schedule when the same `name`, definition and status already exist (a retried POST); `409` when the name exists with a different definition or status. Returns `next_due_at`. |
| `GET /v1/schedules?status=&limit=&cursor=` | Keyset pagination |
| `GET /v1/schedules/:id` | `404` if deleted |
| `POST /v1/schedules/:id/pause` / `resume` | Idempotent: pausing a paused schedule returns `200` with the same state |
| `DELETE /v1/schedules/:id` | Soft delete; pending runs → `canceled`; a running attempt is allowed to finish and is recorded; history stays readable |
| `GET /v1/schedules/:id/runs?limit=&cursor=` | Newest first by `(due_at DESC, id DESC)`; cursor pagination (below). Each run has `attempt_count`, `possible_duplicate`, `lateness_ms` |
| `GET /v1/runs/:id` | Run plus its attempts (the "why did it run twice" view) |
| `GET /v1/export?include_secrets=` | `{ "version": 1, "exported_at", "schedules": [...] }`: definitions only, no ids, no history. By default each `secret_env` key is exported with value `null`; values appear only with an explicit `include_secrets=true`, which is written to the log as an audit event |
| `POST /v1/import?mode=upsert\|create_only&dry_run=` | Everything is validated first, then applied in **one transaction** (all or nothing); matched by `name`; importing the same file twice gives the same result |
| `GET /healthz` | No auth. `200` when the DB answers **and** the scheduler ticked recently (within `max(10 s, 5 × MAX_TICK_MS)`), else `503`. Body: `boot_id`, `db`, `last_tick_age_ms`, `active_runs`. Used by the compose healthcheck. *(The draft also had `/readyz`; one endpoint is enough here, since the only caller is Docker's healthcheck and the brief names only `/healthz`. A separate readiness probe matters for orchestrators such as Kubernetes.)* |
| `GET /metrics` | Prometheus **(planned, nice-to-have)** |

Errors use one JSON shape: `{ "error": { "code", "message", "details" } }`. The body limit is 1 MB.

**Pagination (`limit` and `cursor`).** A list response looks like
`{ "items": [...], "next_cursor": "eyJkIjoxNz..." }`. To get the next page, the client sends that
value back as `?cursor=`. `next_cursor` is `null` on the last page. The first request has no cursor.

The cursor is not a page number or an offset. It is a bookmark: the sort key of the **last item
of the page you just got**, encoded as base64url JSON (for runs `{ "d": due_at, "i": id }`; for
schedules `{ "i": id }`, since UUIDv7 ids sort by creation time). The next page is "everything
after that item":

```sql
WHERE schedule_id = ? AND (due_at, id) < (:d, :i)  ORDER BY due_at DESC, id DESC  LIMIT :limit
```

Why not `?page=2` or `?offset=50`: run history is newest first and new runs keep arriving at the
**top**. With offsets, every new run shifts all the pages down by one, so a client paging through
history sees the same run twice or skips one. A bookmark stays fixed on a row, so pages never
overlap or leave gaps, however many runs are added meanwhile. It is also fast at any depth (an index
seek, not "skip 10,000 rows"). Clients treat the cursor as opaque; a cursor that doesn't decode or
validate returns `400`. `limit` defaults to 50, maximum 200.

**API-level idempotency.** A client that retries `POST /v1/schedules` after a timeout must not
create two schedules. The unique live `name` is the natural idempotency key: re-posting an
**identical** definition and status returns `200` with the existing schedule; the same name with a
**different** definition or status returns `409` (a `200` would hide that the schedule is, say,
paused when the caller asked for active; status changes go through pause/resume. *Review fix*). Pause, resume, delete and import are idempotent by
construction. No separate `Idempotency-Key` header is needed.

---

## 6. Edge cases and failure modes

**Process / crash**
1. `SIGKILL` at each crash point in §4.1: covered by the table there and by the kill tests.
2. The child outlives the killed service (orphan), then a re-attempt would run alongside it. → pgid
   kill on recovery; in Docker, `init: true` (tini) plus container death take the whole tree.
3. PID reused after a reboot. → Compare the process start time (`/proc/<pid>/stat`) before killing.
4. A job that crashes the service every time. → Crash-retry cap → `abandoned`.
5. The job starts a background process. → Killed when the job's shell exits (§4.4). A process
   that leaves the group on purpose (`setsid`) escapes this: **documented limitation.**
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
8b. Every tick fails (disk full, DB broken) while the process stays up. → `/healthz` turns `503`, but
    Docker does not restart unhealthy containers, so the service would only *look* alive. After
    `MAX_TICK_FAILURES` (default 30, ~30 s) failed ticks in a row it exits non-zero; Docker restarts
    it and recovery runs. One success resets the count. *(Found in the post-implementation audit.)*
    After a failed tick the loop waits a full `MAX_TICK_MS` before retrying, so "30 failures" really
    means ~30 s. *Review fix:* before, an overdue schedule made the next delay 0, so all 30 failures
    (and the exit) happened within milliseconds, and a brief disk hiccup became a restart loop.
8c. Starting a run fails (T2 write error). → Its transaction rolled back, so the run is still
    `pending`. The error is logged and the executor retries on every tick (the scheduler pokes it
    each tick). Before the audit, the error escaped and nothing retried it until another event.
9. DB corrupt or unreadable at boot. → Fail fast with a non-zero exit; never start with empty state.
10. Crash in the middle of an import. → One transaction, so nothing is applied.
11. Power loss right after a commit. → `synchronous=FULL` makes the commit durable before we act on it.

**Time**

12. Downtime across many due times. → `misfire_policy` (§4.2), gaps visible, row cap.
13. DST. → What `croner` does, **pinned by tests** so a library upgrade can't change it silently:
    on spring-forward a local time that doesn't exist (`30 2 * * *` in Europe/Berlin on the switch
    day) fires at **03:00 local**, the first valid instant after the gap (not 03:30, not skipped);
    on fall-back the repeated hour gives distinct UTC instants. Due times and keys are UTC
    instants, so two real instants are two runs and one instant is never two.
14. Wall clock jumps backwards (NTP). → `UNIQUE(schedule_id, due_at)` stops a re-claim;
    `next_due_at` only moves forward (CAS). Run durations use a **monotonic** clock, so a jump
    during a run can't produce a negative or inflated duration. *(Monotonic durations: audit fix.)*
15. Wall clock jumps forward. → Treated as a misfire.
16. Interval drift. → Due times are computed as `anchor + k·interval`, never as `last_finish + interval`.
17. A cron expression that never fires (`0 0 30 2 *`). → Rejected when the schedule is created.
18. Many schedules due at the same instant. → One claim transaction plus the bounded pool; lateness
    is recorded.
18a. One schedule's claim throws (e.g. a stored cron that a library upgrade now rejects). → Each
    schedule is claimed inside its own SAVEPOINT: that schedule is skipped and logged
    (`schedule.claim_failed`), every other schedule is still claimed. Before the audit, one bad
    schedule rolled back the whole tick, every tick. *Review fix:* the failed schedule's
    `next_due_at` doesn't move, so it stays overdue and the next delay was 0: the loop spun at full
    CPU and logged thousands of failures a second. Now a tick with a failed claim is followed by a
    full `MAX_TICK_MS` wait. Trade-off: while a schedule is broken, other schedules may be claimed
    up to one tick (1 s) late; lateness is recorded on the run.

**Execution**

19. The job hangs. → Timeout, then the group is killed. **Limitation:** a process stuck in an
    uninterruptible kernel wait survives even `SIGKILL`; its attempt then stays `running` until
    the next restart's recovery.
20. The job floods stdout. → Always drained; only the last 4 KB is kept (§4.4).
21. The job reads stdin. → `ignore` (it gets EOF).
22. The `cwd` was removed after the schedule was created. → `spawn_failed` with the reason.
22a. `spawn()` itself throws after the attempt was committed (Node throws synchronously on some
    invalid arguments, e.g. a NUL byte). → Caught and recorded as `spawn_failed`, so the attempt
    never stays `running`. NUL bytes in command, env and cwd are also rejected at creation.
    *(Audit fix: before it, the attempt stayed `running` for the rest of the boot and blocked the
    schedule.)*
23. Non-UTF-8 output. → Phase 1 only logs the 4 KB tail (debug level), decoded as UTF-8 with
    replacement characters; nothing is stored. The tail is cut on a character boundary, so a valid
    multi-byte character is never split in half by the trimming (*review fix*). Storing raw bytes belongs to output capture (phase 2).
24. Overlap. → §4.3.
25. Schedule paused or deleted while it has a pending or running run. → Pending runs are canceled
    with a reason; a running one is allowed to finish. If the service crashes during that run,
    recovery re-runs it for a paused schedule and cancels it for a deleted one (§4.5). *Review fix:*
    a graceful shutdown during that run used to put it back to `pending` without checking, so a
    deleted schedule's job ran again after a deploy. Now the executor checks before every start: a
    pending run whose schedule is deleted is canceled (`schedule deleted`, event `run.canceled`).
    The check sits where every run starts, so it covers any path that leaves such a run pending.
25a. Import (`upsert`) changes a schedule while one of its runs is executing. → The running attempt
    keeps the old command; `next_due_at` is recomputed if the timing changed; the change is logged.

**API / input**

26. Both `cron` and `interval` set, or neither; interval ≤ 0 or below a minimum (1 s); a bad timezone;
    a bad cron; an empty command; oversized env or command; reserved env keys. → `400` with details.
27. Malformed JSON → `400`; oversized body → `413`; unknown fields → `400` (strict schemas).
28. A cursor that doesn't decode or fails validation → `400`. (No signature: a hand-made cursor
    can only point inside data the caller can already read, and it goes into a parameterized query.)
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
    **Owner's note (Guy):** secrets usually differ from one environment to the next, so storing
    secret *values* in a schedule (`secret_env`) may be the wrong model. It is kept for now. The
    likely better design: a schedule lists only the secret *names* it needs (e.g.
    `secret_refs: ["LICENSE_API_TOKEN"]`), and each environment supplies the values to the service
    (Docker secrets or the service's own environment). Then export never contains a secret, and
    moving a schedule between environments needs no secret handling at all. Candidate for phase 2.
33. SQL injection. → Parameterized statements only.

**Deployment**

34. Two service instances pointed at the same database file (e.g. two compose projects sharing a
    volume). → **Not guarded; documented limitation.** The brief says to assume one instance. The
    DB constraints still prevent a due time from being claimed twice, but recovery in one instance
    would treat the other's running attempts as crashed. A guard (an exclusive lock on the DB file
    at boot) is a small next step.

---

## 7. Testing strategy

The brief scores tests on whether they go at the **hard parts**. Coverage comes second, but it is
enforced.

### 7.1 The kill test and the chaos test (`test/kill/`)

Nothing is mocked. The harness (`test/kill/harness.ts`) starts the **real built service**
(`node dist/main.js`) as a separate OS process with its own temp database, talks to it over HTTP,
and kills it with real signals. Commands write `start <key> <attempt>` / `end <key> <attempt>
<code>` to a marker file, so every execution leaves its own record, independent of the DB.

| Test | What it does | What it proves |
|---|---|---|
| **Headline kill test** | Waits until a command is really running, `SIGKILL`s the service from outside, restarts it. | Attempt 1 `interrupted` (crash), attempt 2 `succeeded`, **same idempotency key**, `possible_duplicate: true`, different boot ids; recovery killed the orphaned command (`start1` with no `end1` in the marker file). |
| **One test per crash point** | `SCHEDULER_FAULT` makes the service `SIGKILL` itself exactly at CP1–CP5 (§4.1). | Each row of the crash table holds: e.g. `after_start` → the command never ran but the run shows a possible duplicate; `after_spawn` → the orphan can't be found and runs twice, visibly; `while_running` → the orphan is killed before it finishes; `before_finish` → re-run, visibly. |
| **Port clash after a crash** | `SIGKILL` mid-run, then a boot whose port is already taken, then a normal boot. | The failed boot starts no job (no attempt row, no `start` marker): it exits before running anything (§4.5 step 5). The normal boot then recovers as usual. |
| **Chaos test** | 12 rounds (default) of: `SIGKILL` at a random moment, a random crash point, or a graceful `SIGTERM`; three schedules, one overlapping, two whose commands fail at random. Seeded; the seed is printed and in every failure message (`CHAOS_SEED`, `CHAOS_ROUNDS`). | After a final clean run, **every invariant** below over the whole history. Also asserts it actually crashed things (at least one crash interruption), so it can't pass vacuously. |

The invariants (`checkGuarantee` in the harness), i.e. the guarantee written as checks:
1. A due time is never claimed twice (one run per `(schedule, due_at)`).
2. **No execution is unrecorded**: every `start` marker matches an attempt row. This is "never
   quietly run twice".
3. A run that executed more than once has `attempt_count > 1` (visible as `possible_duplicate`).
4. Recorded results are true: an attempt recorded `succeeded`/`failed` has exactly one `end`
   marker, with the same exit code.
5. **Nothing is lost silently**: consecutive due times of an interval schedule are exactly one
   interval apart (missed and skipped due times are rows too, so a gap would be a lost run).
6. Nothing is stuck: no attempt is still `running` after a graceful stop.
7. `abandoned` only after `MAX_CRASH_ATTEMPTS` crash interruptions.

**Stability.** "Passes once" is not the bar. Before this was committed: the kill tests 3× in a row,
the chaos test 8× with fresh random seeds at 20 rounds each (~170 crashes/restarts, every crash
point hit, outside `SIGKILL`s and graceful stops mixed in), and again after the final code changes;
zero failures and zero invariant violations.

### 7.2 Unit and API tests (`test/unit/`)

Fake `Clock`, `Spawner` and `ProcessProbe`; in-memory SQLite. They go after the failure paths:
write-ahead order (the DB says `running` before the command starts), every outcome (exit code,
signal, spawn error, `spawn()` throwing), timeout escalation `SIGTERM` → `SIGKILL`, the result
write failing (fatal handler), T2 failing (retried), the concurrency cap, graceful shutdown in both
outcomes and the race where a command finishes exactly as the grace period ends; recovery (orphan
kill only when pid **and** start time match, the crash cap, shutdowns not counting, deleted
schedules, idempotency); misfire with and without the row cap, overlap skip, a duplicate claim
rejected by the DB, a broken schedule isolated by its savepoint, repeated tick failures → exit; DST
pinned; validation of every input rule; import atomicity, dry run, secrets; every API route and
error code; a damaged DB file and a failed integrity check; a deleted schedule's interrupted run
being canceled rather than started; the tick loop never spinning on a failure; the output tail
cut on a UTF-8 character boundary. Real-process tests (`ShellSpawner`,
`/proc` probe) run on Linux.

### 7.3 Coverage and how to run

- **100 % of `src/`** (lines, branches, functions, statements), enforced by Vitest's v8 thresholds
  on Linux. `src/main.ts` is excluded by config: it only wires real dependencies together and runs
  as a separate process in the kill tests (v8 collects coverage in the test process only). There is
  exactly **one** `v8 ignore` in `src/` (the executor's compare-and-set guard, which a single
  process can't fail), and it states why. Other unreachable branches were deleted, not ignored.
- On Windows the POSIX-only tests are skipped, so the threshold is not applied there (the only
  place it is relaxed). **`npm run test:docker` runs the full suite, with the gate, on Linux from
  any OS.** `npm test` runs it natively on Linux (CI uses it); macOS is untested.
- Vitest 5 needs Node ≥ 22.12 locally.

### 7.4 What writing the tests found

The audit before the tests (DESIGN.md §6 items 8b, 8c, 14, 18a, 22a) found five failure-handling
gaps, two of which could leave a run stuck as `running`. Writing the tests then found: dead code
(an unused constant, unreachable guards in the scheduler and in recovery) flagged by the coverage
gate and removed rather than excluded; a DST expectation that was wrong (croner fires the missing 02:30 at
03:00, now pinned); and two of the tests' own mistakes. The chaos test has not found a guarantee
violation.

A later code review (reading the code against this document, not a test) found bugs in code that
had 100 % coverage:
- A deleted schedule's job re-ran after a graceful restart (§6.25).
- The tick loop could spin at full CPU: after a failed claim (§6.18a) or a failed tick (§6.8b),
  an overdue schedule made the next delay 0. The existing tick-failure test missed it because its
  mock also made the delay query fail, which happened to give the safe delay.
- A boot that couldn't open its port had already started jobs, orphaning them (§4.5 step 5).
- Re-creating a schedule with the same definition but a different status returned `200` (§5).
- The output tail could start with half a UTF-8 character (§6.23).

Each has a regression test that fails on the old code. Coverage shows that every line ran; it does
not show that every behaviour was checked.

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
- **Deployability:** multi-stage Dockerfile (`node:24-bookworm-slim`; dev dependencies pruned from
  the runtime image; non-root), compose with a named volume, `init: true`, `restart: unless-stopped`, a healthcheck,
  `stop_grace_period`; config from env only, validated at boot; migrations at boot.
  Building behind a TLS-inspecting proxy or antivirus: the Dockerfile accepts an optional build
  secret `extra_ca` (a PEM root certificate) for `npm ci`, supplied by a git-ignored
  `docker-compose.override.yml`. It never lands in an image layer, certificate checks stay on,
  and builds without it (CI, other machines) are unaffected.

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
3. Schedules are keyed by a generated UUIDv7 `id`. They also carry a unique `name` label in slug
   format; ids differ per environment, so import/export matches on `name` (§3.4).
4. Export holds definitions and pause state only, never run history or ids. Imported schedules
   compute `next_due_at` from the time of import (no backfill).
5. Minimum granularity is 1 second; 6-field cron (with seconds) is allowed.
5a. `timezone` is optional and defaults to `UTC`.
6. "Delete" keeps history (soft delete) for auditability.
7. No update/PATCH endpoint (not in the must-have list). Changing a schedule means delete and
   re-create, or import with `mode=upsert`.
8. Single tenant; one static API token is enough auth for this exercise.
9. Run history is kept forever for now (retention is a "what I did not finish" item).
10. The service runs in a **Linux container**. That includes Docker Desktop on **Windows** and macOS:
    there the container is a real Linux system (WSL 2 or a small VM), so everything works the same,
    and it is a tested target. What is *not* supported is running `node dist/main.js` directly on
    Windows outside Docker, because the execution layer relies on Linux features: commands run
    with `/bin/sh -c`, timeouts and recovery signal a whole **process group** (Windows has no
    process groups or POSIX signals), and the orphan check reads `/proc`. A native Windows port
    would need a second `Spawner` implementation (`cmd.exe`, `taskkill /T`, Job Objects); the
    interface allows it, but it is out of scope. For development on Windows: unit and API tests run
    natively (they use a fake spawner); the kill tests run in Docker (`npm run test:docker`) and in
    CI on Ubuntu.

---

## 11. Delivery plan

**Time budget.** The brief says about 4 hours, never more than 6. The order below spends the time
on what is reviewed first (the guarantee and the kill test) and cuts width, not depth: fixed
misfire and overlap policies, no PATCH, no metrics until phase 2. If time runs short, cut from
the end of phase 1's API list, never from recovery or the kill tests.

**Phase 1: must-have (to finish first).** Skeleton + config + DB/migrations → domain (time
computation, validation) → repo → scheduler tick + claim → executor → recovery → API (CRUD, runs,
import/export) → **kill tests** → Dockerfile/compose → CI → README. Small commits with an `llm-log/`
entry for each. *(What happened: the first three commits were large, one per working session; from
the review fixes on, each fix is its own commit with its test. History was not rewritten.)*

**Phase 2: nice-to-have, in order of value to the guarantee.**
1. `/metrics` (`/healthz` already exists in phase 1; the transition log events are the hooks).
2. Retries with exponential backoff and full jitter (`not_before` on `runs`; a retry is just another
   attempt with the same key).
3. Output capture (a migration adds `stdout_tail`/`stderr_tail` to `run_attempts`; the 4 KB tail is
   already collected in memory, §4.4).
4. Chaos mode in the service itself (`CHAOS=1`: random self-`SIGKILL` + random command failure).
   The test-level chaos (§7.1) already exists in phase 1; this would make it a runtime mode.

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

Still open: nothing blocks phase 1. The next steps are listed in the README ("What I did not
finish").
