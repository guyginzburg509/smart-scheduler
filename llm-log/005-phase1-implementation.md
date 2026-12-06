# 005 — Phase 1 implementation (service + Docker)

- **Tool:** Claude Code (Claude Opus 5.5)
- **Commit:** "implemented phase 1 scheduler service and docker setup" (the second commit)
- **Outcome:** src/ (config, SQLite + migrations, domain, repository, scheduler, executor,
  recovery, service, API), Dockerfile, docker-compose.yml. Tested by hand in Docker, including a
  real SIGKILL mid-run. DESIGN.md synced with the code.

## Prompts (unedited, in order)

```
OK, all answers sound good to me.
Let's start coding, and implement the basics:
Just create all that is needed to have the scheduler running and working properly, including the docker infra.
Then, after we test that it's working, we'll commit the code to github.
```

```
Why does the code differ from the design doc?
Are the issues you listed, new ones that came up while developing?
```

```
OK, agreed.
Let's update the design doc first,
And then commit (and push) to github with this comment:
"implemented phase 1 scheduler service and docker setup"
```

## What the manual test showed
- SIGKILL of the Node process during an 8-second job: Docker restarted the container, recovery
  marked attempt 1 `interrupted` (cause `crash`), attempt 2 ran with the same idempotency key and
  succeeded, the run showed `possible_duplicate: true`. The job's marker file had
  `start (attempt 1)`, `start (attempt 2)`, `end (attempt 2)`, matching the DB exactly.
- Graceful restart (SIGTERM) during a job: the service waited for it to finish; no duplicate.
- Success, failure (exit 3), timeout, missing cwd, overlap skip, validation errors, idempotent
  create/pause/delete, export/import (secrets hidden, dry run, all-or-nothing), pagination,
  schedules surviving a rebuild.

## Problems hit while building
- AVG Antivirus intercepts HTTPS, so `npm ci` inside the Docker build failed certificate checks
  (same cause as the earlier `git push` failure). Fixed without turning verification off: an
  optional `extra_ca` build secret in the Dockerfile, fed by a git-ignored
  `docker-compose.override.yml` with AVG's root exported from the Windows certificate store.
- Library majors newer than the model assumed (TypeScript 7, zod 4, croner 11, uuid 14). The
  model probed their APIs before writing code (e.g. croner's `previousRuns`, null `nextRun` for a
  cron that never fires) instead of writing from memory.
- Two rough edges found in the manual test and fixed: framework error codes (`FST_ERR_…`) leaking
  into responses, and a generic "Invalid key in record" message for bad env keys.

## Notes / where I pushed back
- The model reported four places where the code differed from DESIGN.md as if they were simply
  facts. I asked why and whether they were new issues. Its answer: only one was a real problem
  found while coding (a "summary row" for missed runs would break the one-row-per-due-time rule);
  the other three were its own judgment calls made silently (no `/readyz`, a 4 KB output tail
  instead of 64 KB, killing leftover background processes when a job exits). The last one changes
  what users see, so it should have been raised before it was built. I agreed to keep all four,
  and the doc now marks each one as changed during implementation.
