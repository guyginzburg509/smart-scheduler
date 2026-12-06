# smart-scheduler

A small scheduling service: callers register shell commands on a cron expression or an interval,
and the service runs them on time, records every run, and survives restarts.

**Guarantee: at-least-once per due time.** Every due time of an active schedule gets a durable
record and runs to a recorded outcome, even if the service is killed at any point. A command can
run twice only if the service dies while it is running; the re-run has the **same idempotency
key** and is flagged `possible_duplicate`, so a duplicate is never quiet. The scheduler can't make
your command idempotent; it gives the command `SCHEDULER_IDEMPOTENCY_KEY` so it can dedupe itself.

The design, the reasoning behind it, the edge cases and the dropped designs are in
**[design/DESIGN.md](design/DESIGN.md)**. Start with §1 (the guarantee) and §4 (the run lifecycle).

---

## Run it

```sh
API_TOKEN=some-long-random-token-1234 docker compose up --build
```

- The API listens on `http://127.0.0.1:8080` (localhost only).
- Data lives in the named volume `scheduler-data`, so it survives restarts and rebuilds.
  `docker compose down -v` deletes it.
- Without `API_TOKEN`, compose falls back to a development token (`change-me-local-dev-token`) and
  the service logs a warning. Every route except `/healthz` needs `Authorization: Bearer <token>`.
- Commands run inside the container, as a non-root user, with `/bin/sh -c`. "A binary available
  to the service" means a binary in the image.
- Works with Docker Desktop on Windows and macOS (the container is Linux). Running
  `node dist/main.js` directly on Windows is not supported (DESIGN.md §10.10).

Configuration is by environment variable, validated at boot (a bad value stops the service with a
clear message):

| Variable | Default | Meaning |
|---|---|---|
| `API_TOKEN` | none (compose: dev token) | Bearer token, at least 16 characters. Required unless `AUTH_DISABLED=true` |
| `PORT` | `8080` | HTTP port |
| `DB_PATH` | `./data/scheduler.db` (compose: `/data/scheduler.db`) | SQLite file |
| `LOG_LEVEL` | `info` | `debug` also logs the last 4 KB of each command's output |
| `MAX_CONCURRENT_RUNS` | `8` | Commands running at once; the rest wait as `pending` |
| `SHUTDOWN_GRACE_SECONDS` | `30` | On SIGTERM, how long running commands get to finish |
| `KILL_GRACE_SECONDS` | `10` | SIGTERM → SIGKILL delay for a command's process group |
| `MAX_CRASH_ATTEMPTS` | `3` | A run interrupted by this many crashes becomes `abandoned` |
| `MAX_TICK_MS` | `1000` | Longest the scheduler sleeps between ticks |
| `MAX_TICK_FAILURES` | `30` | Failed ticks in a row before the service exits to be restarted |
| `MISSED_ROWS_CAP` | `100` | Max `missed` rows written per schedule after downtime |

## Run the tests

```sh
npm run test:docker     # everything, on Linux in Docker, from any OS (needs only Docker)
npm test                # everything, natively on Linux (Node >= 22.12); CI runs this
```

Both build the service, run every test, and enforce **100 % coverage** of `src/` (lines,
branches, functions, statements). Elsewhere, `npm test` runs what it can: on Windows the kill,
chaos and real-process tests are skipped (they need Linux process groups and `/proc`) and the
coverage gate is not applied. macOS has not been tested; use `npm run test:docker` there.

What the tests cover (DESIGN.md §7):

- **The kill test** ([test/kill/kill.test.ts](test/kill/kill.test.ts)): starts the real service,
  `SIGKILL`s it while a command is running, restarts it, and checks that the run was re-attempted
  with the same idempotency key, the duplicate is visible, the orphaned command was killed, and
  the command's own marker file agrees with the database. Then one crash at each of the five
  points of the run lifecycle, and a crash followed by a boot whose port is taken.
- **The chaos test** ([test/kill/chaos.test.ts](test/kill/chaos.test.ts)): rounds of random
  `SIGKILL`s, random crash points and graceful stops, with commands that fail at random; then
  checks seven invariants over the whole history. Seeded: the seed is printed, and
  `CHAOS_SEED=<seed> CHAOS_ROUNDS=<n>` replays a run exactly.
- **Unit and API tests** ([test/unit/](test/unit/)): failure paths with a fake clock, a fake
  process spawner and an in-memory database; every API route and error code.

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs the type check and `npm test` on
every push, then builds the image, starts it with `docker compose up`, and checks that a schedule
really runs.

## The API

All bodies are JSON. Times are ISO-8601 UTC. Errors look like
`{"error": {"code": "...", "message": "...", "details": ...}}`.

| Method & path | What it does |
|---|---|
| `POST /v1/schedules` | Create. `201` when created; `200` with the existing schedule if the same name, definition and status already exist (a safe retry); `409 name_conflict` if the name exists with something different |
| `GET /v1/schedules?status=&limit=&cursor=` | List live schedules, newest first |
| `GET /v1/schedules/:id` | Read one (`404` once deleted) |
| `POST /v1/schedules/:id/pause` | Stop future runs; cancels pending ones; a running one finishes. Idempotent |
| `POST /v1/schedules/:id/resume` | Resume; timing restarts from now (no catch-up). Idempotent |
| `DELETE /v1/schedules/:id` | Soft delete (`204`); its run history stays readable. Idempotent |
| `GET /v1/schedules/:id/runs?limit=&cursor=` | Run history, newest first, paginated |
| `GET /v1/runs/:id` | One run with all its attempts: the "why did it run twice" view |
| `GET /v1/export?include_secrets=false` | All schedules as JSON (definitions only). Secret values are `null` unless `include_secrets=true`, which is audit-logged |
| `POST /v1/import?mode=upsert\|create_only&dry_run=false` | Import an export file, matched by name. All or nothing: every error is listed and nothing is applied unless all of it can be |
| `GET /healthz` | No auth. `200` if the database answers and the scheduler ticked recently, else `503` |

**A schedule** has `name` (slug: lowercase letters, digits, `.`, `_`, `-`), exactly one of `cron`
(5 or 6 fields, evaluated in `timezone` by the croner library) or `interval_seconds`, `command`,
and optionally `timezone` (IANA, default `UTC`), `env`, `secret_env` (write-only: responses show
only its keys), `cwd` (absolute path), `timeout_seconds` (default 3600) and `status`
(`active`/`paused`).

**A run** is one due time. It has `due_at`, `started_at`, `duration_ms`, `exit_code`, `signal`,
`success` (exit code 0), `status` (`pending`, `running`, `succeeded`, `failed`, `timed_out`,
`skipped`, `missed`, `canceled`, `abandoned`), `status_reason`, `lateness_ms`, `attempt_count`,
`possible_duplicate` and `idempotency_key`. Due times missed during downtime are recorded as
`missed` (only the latest one runs); a due time that arrives while the previous run is still going
is recorded as `skipped` with reason `overlap`.

**Pagination:** a list returns `{"items": [...], "next_cursor": "..."}`. Pass `next_cursor` back as
`?cursor=` for the next page; it is `null` on the last page. `limit` is 1–200, default 50.

**Every command gets** a clean environment (`PATH`, `HOME`, `LANG`, `TZ`, its `env` and
`secret_env`) plus `SCHEDULER_SCHEDULE_ID`, `SCHEDULER_SCHEDULE_NAME`, `SCHEDULER_RUN_ID`,
`SCHEDULER_ATTEMPT`, `SCHEDULER_DUE_AT` and `SCHEDULER_IDEMPOTENCY_KEY`.

### Example

```sh
T="Authorization: Bearer some-long-random-token-1234"

curl -s -X POST localhost:8080/v1/schedules -H "$T" -H 'content-type: application/json' -d '{
  "name": "licence-check",
  "cron": "*/5 * * * *",
  "timezone": "Europe/Berlin",
  "command": "echo checking licence for run $SCHEDULER_IDEMPOTENCY_KEY",
  "timeout_seconds": 60
}'
# → 201 {"id": "0193...", "next_due_at": "...", ...}

curl -s "localhost:8080/v1/schedules/<id>/runs?limit=10" -H "$T"
curl -s localhost:8080/v1/runs/<run-id> -H "$T"

curl -s localhost:8080/v1/export -H "$T" > schedules.json
curl -s -X POST "localhost:8080/v1/import?dry_run=true" -H "$T" -H 'content-type: application/json' -d @schedules.json
```

## What I did not finish

In the order I would do them:

1. **Retries with backoff** (nice-to-have). The schema already has `runs.not_before`; a retry
   would be another attempt with the same idempotency key, using exponential backoff with full
   jitter.
2. **`/metrics`** (nice-to-have): runs by status, lateness, pool saturation, last tick age. The
   log events per state change are the hooks.
3. **Output capture through the API** (nice-to-have). The last 4 KB of each stream is already
   collected; it is only logged (at debug level), not stored. Needs a migration and a size policy.
4. **A chaos mode in the service** (nice-to-have). Chaos exists as a test (random kills, crash
   points, failing commands); a runtime `CHAOS=1` mode does not.
5. **A guard against two instances on one database file** (an exclusive lock at boot). Not
   guarded today; DESIGN.md §6.34.
6. **Per-schedule misfire and overlap policies.** Phase 1 has fixed rules: after downtime only
   the latest due time runs; an overlapping due time is skipped.
7. **Secrets:** store secret *names* per schedule and let each environment supply the values,
   instead of storing values in the database unencrypted (DESIGN.md §6.32).
8. **Run history retention.** History is kept forever.
9. **A `PATCH` endpoint.** Today a schedule is changed by import (`mode=upsert`) or by delete and
   re-create.

Known limitations are listed in DESIGN.md §6 (for example, a process that leaves its process group
on purpose with `setsid` is not killed when its run ends).

## Repository map

```
src/            the service (TypeScript)
  api/          HTTP routes, auth, pagination, response shapes
  scheduler/    the tick loop: turns due times into run records
  executor/     runs commands, timeouts, graceful shutdown
  recovery/     boot recovery after a crash
  repo/, db/    all SQL; migrations
  domain/       schedule validation and due-time arithmetic
test/kill/      kill and chaos tests against the real service
test/unit/      unit and API tests
design/         DESIGN.md
llm-log/        the prompts used to build this, unedited, with the commits they produced
```

## Notes

I spent about 4 hours on this tasks, 1.5 hours of them on the design and everything related to it.