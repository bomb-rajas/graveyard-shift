You are fixing problems a review found in the Tirion pacing change on this branch (`src/pace.mjs`, `src/workflow.mjs`, `src/cli.mjs`). Work test first: write each test, see it fail for the stated reason, then fix. Smallest change that fully works, no new dependencies, no refactoring around it.

## 1. A stopped zombie is never picked up again (`runZombie` in `src/workflow.mjs`)
When a night stops for `hours`, `tirion_budget_spent` or `usage_limit`, the remaining steps are skipped and the workflow still finishes, so `<stateDir>/<sha>/checkpoint.json` is saved with phase `finished`. The next night resumes it, runs no step, and the zombie is stuck for ever.
- In `runZombie`, if the saved checkpoint's phase is `finished` and the ledger state is not `buried`, `at_large` or `skipped`, remove `checkpoint.json` and `journal.json` and run from the start. An unfinished checkpoint still resumes as today.
- A run from the start must not lose progress:
  - `classify` does not ask the model again when the ledger state is already `dug`, `examined`, `exorcising` or `judged`.
  - `dig` and `examine` leave a `judged` entry unchanged and do not mark it skipped, so `push`, `open_pr` and `wait_gate` continue with the same branch and PR and no Tirion call is repeated.

## 2. A kill while waiting for the attempt-2 slot loses the zombie (`exorcise` step)
The ledger already says `exorcising`, so on restart the resumed `exorcise` step returns `not_walking`.
- When the state is `exorcising` and `testFiles` is missing or empty, run the step again from attempt 1.
- When the state is `exorcising` with test files, keep today's behaviour: go on to `judge`.
- Make sure stale `testFiles` from an earlier night cannot be mistaken for this night's: clear them when `exorcise` starts.

## 3. A call can start after the deadline (`src/pace.mjs`)
Refill during a wait can run past the deadline, and the slot is then released. Return `'hours'` whenever the deadline has passed at the moment of release, including when no wait was needed. Do not count that call in `budget.json`.

## 4. An unreadable `budget.json`
It now throws inside a workflow step, and the zombie ends as `skipped`. It must not reset the count to 0 either, because that would overspend. In `night()` in `src/cli.mjs`, read it once at the start with `readBudget` instead of the `try { ... } catch {}`: a missing file means 0, and an unreadable or invalid file stops the night before any zombie starts, with an error that names the file.

## 5. Mutants found during a wait are stranded (`night()` in `src/cli.mjs`)
When a refill during a wait queues mutants and a later refill fails twice, the loop breaks on `refillDone` without reading the queue again. When the queue runs out, reload it with `queueEntries()` first, and only refill or stop if it is still empty. Do not do this once Tirion work has stopped. No endless loop: a zombie is tried at most once per night.

## Tests
Add them to `test/pace.test.mjs`, using its existing helpers. No real waiting.
- For each site (`exorcise`, `judge`, `wait_gate`): the first night stops with `hours`; then a second night, with a newly opened ledger, the same state dir and slots available, buries the zombie. For `wait_gate`, also check that the PR number is unchanged, the classifier was not asked again, and the only new Tirion call is the gate fix.
- The same second-night check for `'cap'` at `exorcise`.
- `hours` on attempt 2 inside `exorcise`, then a second night that buries it.
- A real kill during the attempt-2 wait: run the first night in a child process, SIGKILL it while it waits, then restart on the same state dir and check that the zombie is buried.
- A refill that passes the deadline returns `'hours'` and leaves `budget.json` unchanged.
- A corrupt `budget.json` stops `night` with an error naming the file, and no ledger entry becomes `skipped`.
- Item 5, through `night()` or the CLI with the fake Stryker the existing refill tests use.
Do not weaken, skip or loosen any existing test or timeout. `test/interrupt.test.mjs` can time out when the machine is busy: if it fails, run it alone and report it, do not edit it.

Do not change the stop log lines or the report (a separate task). Do not touch `runs/`, `docs/run1-report/`, `node_modules` or anything in `evidence/`.

## Finish
Run `npm test`, `npm run demo`, `CHAOS_N=10 npm run chaos` and `npm run coverage` (every `src/` file at 80% lines or more). Do not commit. Report the changed files, test totals, coverage per `src/` file, and anything you could not do.
