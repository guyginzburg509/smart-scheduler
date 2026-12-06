# 004 — Design questions (revision 3)

- **Tool:** Claude Code (Claude Opus 5.5)
- **Commit:** "implemented phase 1 scheduler service and docker setup" (the second commit)
- **Outcome:** design/DESIGN.md revision 3: Mermaid diagrams (architecture, run lifecycle),
  "Why SQLite" (§3.1), runs vs run_attempts explained and the copied columns removed (§3.3),
  id vs name (§3.4), cursor pagination explained (§5), Windows/Docker scope clarified (§10.10).

Earlier prompts not logged on their own: "The no-reply address. Set the git comment to 'first
commit including design docs etc.'." (produced commit `8ab67b0`, the first commit).

## Prompt (unedited)

```
I have a few issues with the design:
1. Regarding the architechture modules diagram - keep the one you made, but also add a Mermaid diagram code (mmd code).
I'll generate a visual diagram manually, save it in a pdf and png format, and put it under the design folder.
2. Just a side note: the secrets usually differ from one env to another, so I'm not sure we should have added the secret_env parameter, but it's OK for now, leave it as is. You can add my comment in the design doc.
3. Please add an explanation why we chose SQLite over other databases.
4. Regarding the SQL tables - runs + run_attempts - I'm still not fully convinced we need both...
They both have status field and status_reason or interrupt_cause, which are quite the same.
Some other fields also similar. Please explain to me more thoroughly why we still need both.
5. Section 4.1 diagram - also, create an mmd code so I can generate it visually to look nice and clear.
6. Regarding the GET /v1/schedules API: what is the cursor parameter? Is it the position to start from?
(Same question for GET /v1/schedules/:id/runs API)
7. What happens if the service crashed after it wrote the run to DB, but before it started running? Perhaps I missed it in the design doc, just want to make sure it's properly covered.
8. The assumption (or decision) regarding the Schedule Id: a unique human name - I'm not sure I'm comfortable with it.
Not sure that a "free text" such as this one is good as a key...
Wouldn't it be better if we create a unique Id of it?
I mean - a number OR a hashed string or something similar.
If the key would be such a human name, theoretically, hackers could easily understand it and use it for their favors.
Again - I'm not 100% sure if we should change it at this step - I'm asking for your opinion.
9. Regarding this assumption:
"The target OS is Linux (container). Windows is not supported as a runtime."
Does it mean that it won't work on an independent Windows process?
Because I do want it to work on a docker that runs on Windows.
10. After this discussion is over, please modify the design document status at the top of it.
```

## Notes / where I pushed back
- Challenged the need for both `runs` and `run_attempts`. Both stay: one is a due time, the other a
  process, and merging them either drops the DB-enforced "claimed once" or makes duplicates quiet.
  But the challenge found real duplication: revision 2 copied the last attempt's start, duration
  and exit code onto the run. Those columns were removed in favour of `last_attempt_id`.
- Challenged the human `name` as a key. It turned out the draft already used a UUIDv7 `id` as the
  key and `name` only for import matching, but the doc said so badly ("unique human name").
  Clarified, and `name` is now restricted to a slug format. The model's view: hiding ids is not
  the security control here; the bearer token is.
- Questioned `secret_env`: secrets differ per environment. Kept for now; the alternative (schedules
  reference secret names, each environment supplies the values) is noted for phase 2.
- Asked that the service must work in Docker on Windows. It does; only running natively on
  Windows outside Docker is out of scope, and the doc now says that precisely.
- The model also dropped the cursor signature ("tamper-checked") it had proposed earlier, since it
  protected nothing.
