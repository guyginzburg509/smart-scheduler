# 001 — Initial design

- **Tool:** Claude Code (Claude Opus 5.5)
- **Commit:** `8ab67b0` (first commit including design docs etc.)
- **Outcome:** DESIGN.md draft, .gitignore, git init. No code yet.

## Prompt (unedited)

```
My home assignment for Limitless Labs AI - the instructions are the file Backend Take-Home Brief v6.pdf, under this path:
C:\Users\W\Downloads\Limitless Labs Home Assignment\Assignment

The project will be created under this path:
C:\Users\W\Downloads\Limitless Labs Home Assignment

Please review the pdf file thoroghly and create a DESIGN.md file.
Let's discuss it, of course, before starting to develop.

Regarding the open points in the assignment document:
1. Language - I prefer Node JS, unless you think another language is recommended specifically for this assignment.
2. Let's start with the Must Have features and finish them first - but make the design flexible enough to add the Nice to have features afterwards.
3. Regarding the guarantee — I want to pick the at-least-once, and make the code and flow idempotent (with a unique idempotency key), so duplicates will be handled properly.
4. Regarding tests: put emphasis on the test they asked - One test that kills the service mid-run and shows the guarantee still holds.
But also suggest and add other tests.
Let's create unit tests that cover as much as possible from code (try to make it 100% coverage).
5. Please think about all possible edge cases and present them to me in the design. I wanna cover as many failure cases as possible.
6. When writing the code, please put a lot of emphasis on Scalability, Observability, Reliability, Testability, Resilience, Security, Deployability and Balancing the Trade-Offs.
7. In addition, put emphasis on section 5 - "How we review it" (especially the first two sub-sections, as stated in the pdf file).
8. Please init the git repo using git init, so I can upload it to github.
```

## Notes / where I pushed back
- (add your own notes here, e.g. the model pointed out that the scheduler cannot make an arbitrary
  shell command idempotent; it can only make its own claims idempotent and pass an idempotency key)
