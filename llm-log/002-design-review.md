# 002 — Design review (revision 2)

- **Tool:** Claude Code (Claude Opus 5.5)
- **Commit:** `8ab67b0` (first commit including design docs etc.)
- **Outcome:** design/DESIGN.md revision 2. No code yet.

## Prompt A (unedited)

Re-sent in a new session; word for word the same as the prompt in `001-design.md`. The model
found the existing draft and reviewed it instead of starting over.

## Prompt B (unedited)

```
I have a question:
1. Regarding section 2 (stuck run): Aren't retries are something that is listed as "nice to have"?

Regarding the decisions from me:
1. I'm actually not sure what you meant regarding this:
You refer to the case in which the service crashed, but you're talking about the process Id of the command... So if the command started, it has process Id (which can be saved to DB), so why can't we tell if it "never started" from "started, then crashed"?
2. No, I think secrets mustn't be exported in plaintext since it's not secure... Let's make if when the caller asks explicitly.
3. TypeScript, it'd give us some benefits of error detection, safer refactoring, self-documenting code and end-to-end type safety.
4. No, keep it in the design folder.
5. Yes

And yes, create a short 002 entry for this revision in the prompt log.
```

## What changed
- Revision 1 said a crash before the command started means the command "ran once". That was
  false: the pid is only known after `spawn()` returns, so nothing on disk tells "never started"
  apart from "started, pid not saved yet". Now every unfinished attempt counts as possibly run.
- A failed result write used to leave the run stuck as `running`. The service now exits, and boot
  recovery re-runs the job.
- Only crashes count toward the "abandon after 3 interrupted attempts" cap, not deploys.
- Missed-run and overlap behaviour fixed to one option each for phase 1, to protect the time budget.
- Secrets moved to a write-only `secret_env`; export leaves them out unless `include_secrets=true`.
- The go-signal wrapper (it would close the pid gap) is recorded as a dropped design.

## Notes / where I pushed back
- Asked whether retrying the result write fell under the "nice to have" retries. It didn't (those
  re-run failed commands), but the question showed the retry added nothing. The model removed it:
  the service exits and recovery handles the run.
- Asked why a pid can't tell "never started" from "started". The answer: the pid exists only after
  `spawn()`, and saving it is a second write. Writing the pid before the intent would allow a run
  with no record at all, which is worse.
- Rejected the model's proposal to export secrets in plaintext; export includes them only on
  explicit request.
- Kept DESIGN.md in `design/` rather than moving it to the root as the model proposed.
