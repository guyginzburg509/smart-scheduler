# 003 — Settling the open decisions + GitHub setup

- **Tool:** Claude Code (Claude Opus 5.5)
- **Commit:** `8ab67b0` (first commit including design docs etc.)
- **Outcome:** design/DESIGN.md §4.3 and §12 updated (all decisions closed). GitHub CLI re-authenticated.

## Prompts (unedited, in order)

```
1. Please explain this point again to me, so I'll be 100% on top of this.
2. Yes, leave it out of the public repo

Another important issue: I logged in my github account, but will you be able to make the push?
I need to create a new repo, named 'smart-scheduler' and set it as public etc.
It needs to be under my user - guyginzburg509.
Will you have permissions to do it?
```

```
It says "Enter the code displayed in the app or on the device you're signing in to. Never use a code sent by someone else.", but I didn't get any code anywhere... Where should I get it?
```

```
Regarding the The two open behaviours:
A. Missed runs - I agree, use run_once.
B. Overlap - I partially agree...
Is there a way we can compare the metadata of the jobs, so we can detect if they're identical?
If yes, I'd do this:
If the overlapping job is identical - use your proposal (skip);
If not - queue it.
The reason is that maybe the job is different or the data is different - which could affect the results.
Can we do such a thing and detect the difference?
```

```
OK, let's stick with your call about the Overlapping - skip with reason overlap (but document it in the logs), since I don't wanna do something which is out of scope.

The command 'gh auth login' worked
```

## Notes / where I pushed back
- Proposed: overlap → skip if the job is identical, queue if it differs. The model's answer:
  overlapping runs always belong to the same schedule, so they differ only when the schedule was
  changed mid-run; that can be detected (a `revision` number, not a hash, because hashing secrets
  can leak them), but changes in the *data* a command reads can't be. The queue path adds a new
  crash-recovery state for a rare case, so I chose to stay in scope: always skip, log it, and
  store `schedule_revision` on every run so a definition change is still visible.
- gh was "logged in" but its stored token was invalid; it needed `gh auth login` again.
