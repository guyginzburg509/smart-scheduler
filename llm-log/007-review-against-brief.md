# 007 — Review against the brief, review fixes, docs

- **Tool:** Claude Code (Claude Opus 5.5)
- **Commits:** `16dc2c1`, `4fe90ab` (bugs A and B), `a17b054`, `d95d946`, `34a6ba3` (smaller
  issues), then the docs commit "docs: README, DESIGN.md brought in line with the code, llm-log
  hashes".
- **Outcome:** the code was checked line by line against the brief, the owner's original requests
  and DESIGN.md. Found: no README, two real bugs in fully covered code, three smaller issues, and
  several DESIGN.md statements that were no longer true. Each fix is its own commit with a
  regression test that fails on the old code.

## Prompts (unedited, in order)

```
OK, what's left now is:
1. Let's go over the assignment instructions (pdf file) and verify we covered all the must have stuff, and also all the other requirements except the nice to have. Of course, need to verify all this vs. the code itself.
2. Go over the things I asked at my first message of this session, and verify all this vs. the code itself.
These were my requests:
a. Regarding the guarantee — at-least-once, and make the code and flow idempotent (with a unique idempotency key), so duplicates will be handled properly.
b. Regarding tests: put emphasis on the test they asked - One test that kills the service mid-run and shows the guarantee still holds.
c. Is it possible to get to 100% coverage using the tests now?
d. All possible edge cases - cover as many failure cases as possible.
e. Emphasis on Scalability, Observability, Reliability, Testability, Resilience, Security, Deployability and Balancing the Trade-Offs.
f. Emphasis on section 5 in the pdf - "How we review it" (especially the first two sub-sections).
3. See what we can improve in the code.
I'll make a code review now too.
```
No commit: a written review. It produced the plan for the prompts below.

```
OK. I'm still reviewing the code, so let's go with you plan - start with fixing A and B - and make a small commit for each (with its test of course).
```
Produced `16dc2c1` (A) and `4fe90ab` (B).

```
Yes, push the fixes and continue to step C (smaller issues)
```
Produced `a17b054`, `d95d946`, `34a6ba3`.

```
Yes, push the 3 commits, and move to D
```
Produced the docs commit (README, DESIGN.md, llm-log).

## What the review found
- **A.** A schedule deleted mid-run, then a graceful restart: shutdown put the run back to
  `pending` without checking, so the deleted schedule's job ran again. Crash recovery handled
  this case; graceful shutdown didn't. This broke the stated guarantee.
- **B.** The tick loop could spin at 100 % CPU: a schedule whose claim always failed stayed
  overdue, so the next delay was 0. A failing tick with an overdue schedule hit the 30-failure
  exit within milliseconds instead of ~30 s.
- **C.** The port opened after jobs started (a taken port orphaned them); creating a schedule
  with the same definition but a different status returned 200; the output tail could start
  with half a UTF-8 character.
- **D.** No README; DESIGN.md claimed `stdout_tail` columns that don't exist, a Node 22 base
  image (it is 24), a `schema_version` meta key (it is `PRAGMA user_version`), and a status line
  and closing line that were out of date.

## Pushback and judgment calls
- Coverage was 100 % before the review, and both real bugs were in covered code. Said so in
  DESIGN.md §7.4 rather than letting the number stand as proof.
- Bug A was fixed where every run starts (the executor's start transaction), not in the
  shutdown path that exposed it, so any future path that leaves such a run pending is covered.
- Bug B's fix has a cost, stated in DESIGN.md §6.18a: while one schedule is broken, others may be
  claimed up to one tick (1 s) late.
- After fix B the coverage gate flagged the delay query's error handler as no longer run. It
  was kept (without it, a DB error there would crash the process from a timer) and given its
  own test, instead of being deleted or excluded.
- Each new test was run against the old code first, to show it fails there. For the UTF-8 fix,
  the first such run failed only because a class wasn't exported yet; it was re-run against the
  old logic with just the export added, where the two boundary tests failed.
- The commit history has three large commits before this round. It was not rewritten (the
  brief forbids it); every fix from here on is its own commit.
