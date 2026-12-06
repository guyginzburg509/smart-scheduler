# 006 — Failure-handling audit, kill test, chaos test, unit tests, CI

- **Tool:** Claude Code (Claude Opus 5.5)
- **Commit:** `9292402` (failure-handling audit, kill/chaos tests, unit tests with 100% coverage gate, CI)
- **Outcome:** five failure-handling gaps found and fixed; automated kill test (external SIGKILL
  plus one crash at each of the 5 write-ahead fault points); seeded chaos test (random kills, faults
  and graceful stops, then invariant checks); 174 tests with a 100 % coverage gate on lines,
  branches, functions and statements; GitHub Actions CI; DESIGN.md §6–§7 updated.

## Prompt (unedited)

```
OK, let's continue. I just have one question (section #1):
1. What about all the failure handling around the scheduler? Are we done with them too?
2. Implement the automated kill test.
3. Then all the other unit tests with the coverage gate.
4. Make sure that the tests that fail the service randomly will be written too, and working in 100%.
```

```
Yes, commit and push with the message you suggested.
Then - could you upgrade my Node to 22.4.1, so that npm test will work properly?
```
The commit and push produced `9292402`. The Node part produced no commit: see below.

## Answer to question 1: no, not completely
The audit found five gaps, all fixed in this round:
- `spawn()` throwing synchronously would have left an attempt stuck `running` (now caught and
  recorded as a failed attempt).
- `pump()` could throw out of the tick (now logged as `executor.start_failed` and retried next tick).
- One bad schedule could roll back the whole tick (now a SAVEPOINT per schedule claim).
- A tick that fails forever looked alive (now `MAX_TICK_FAILURES` leads to a fatal exit and a restart).
- Durations used wall-clock time (now monotonic).
Known limits stay documented in DESIGN.md §6 (for example, two instances on one DB file).

## Pushback and judgment calls
- Node upgrade: 22.4.1 was the version already installed (the one too old for Vitest 5). Upgraded
  to the latest 22.x (22.23.5) instead, keeping the major version the owner chose. `npm ci` then
  still failed: better-sqlite3 13.x ships no prebuilt Windows binaries, and Visual Studio had no
  C++ toolset. Two options were put to the owner (install the C++ build tools, or pin
  better-sqlite3 to 12.4.1); the owner chose the build tools, so no project code changed.
  winget's Microsoft Store source failed on AVG's TLS interception; the install used the winget
  source only, with certificate checks left on.
- "Working in 100%" for random tests: the chaos test is seeded (`CHAOS_SEED`), so any failure
  can be replayed exactly. Reliability was measured, not assumed: before and after the final
  changes, the kill tests ran 3/3 and the chaos test ran 6/6 and 8/8 with random seeds at 20
  rounds (about 170 crashes), with zero invariant violations.
- 100 % coverage was reached by removing dead code and adding tests, not by excluding code.
  Exactly one `v8 ignore` remains (a CAS that cannot fail with a single process), with a reason.
- Three test failures were wrong expectations, not bugs: the croner DST gap (03:00, not 03:30),
  a wrong stdin test command, and a corruption test blocked by SQLite defensive mode (replaced
  by a damaged-page test plus a mocked-driver test).
- Vitest 5 needs Node ≥ 22.12; the local Node is 22.4.1, so tests run in Docker (`npm run
  test:docker`) and in CI on Node 24.
