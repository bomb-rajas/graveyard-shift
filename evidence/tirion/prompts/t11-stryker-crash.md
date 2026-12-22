# Task: one crashing Stryker range must not end the night

Work in this repository only. Plain ESM `.mjs`, `node:test`, no new dependencies. Smallest change that fully works.

## Problem
In a real night, Stryker ran out of memory on `classes/semver.js:150-350`. The night retried that range, gave up on all remaining ranges, left Stryker worker processes running, and logged the stop reason `queue_empty`, which was wrong.

## Behaviour
1. `src/cli.mjs`: the shared function `runRefillRange` is used by the main loop and by `refillWhileWaiting` (refill during a wait for a Tirion slot). Fix it there, so both paths behave the same. When a refill range fails twice, record it, log `refill_skipped` with the range and the error, and go on with the next range. A failed range never ends the night by itself.
2. Save failed ranges in `<state-dir>/refill.json` next to `nextGlob`, as `failed: [{ range, error }]`, written atomically. `nextGlob` moves past a failed range, so a restart does not run it again. An old file without `failed` is still valid.
   A range cut short because the `--hours` deadline arrived is not a failed range: do not record it, do not move `nextGlob`, do not retry it, and stop with `hours`. The next night runs it again.
3. `src/refill.mjs`: run Stryker with `NODE_OPTIONS=--max-old-space-size=4096`, appended to an existing `NODE_OPTIONS` value, not replacing it.
4. Split large ranges before running: an entry `path:start-end` longer than 100 lines becomes consecutive ranges of at most 100 lines. An entry without a line range stays as it is. Do the split once, where the mutate list is read, so `nextGlob` always indexes the split list.
5. `src/exec.mjs` `run()`: new option `killGroupOnExit`, default off. When on, send SIGKILL to the child's process group as soon as the child itself exits, whatever the exit code, so orphaned workers die and `run()` returns promptly even if they hold the output pipes open. Ignore ESRCH. Use it for the Stryker call only.
6. Exactly one stop reason per night, and a true one:
   - `hours`: time is up
   - `max_zombies`, `usage_limit`: as today
   - `tirion_budget_spent`: the call cap ended the night. Replace the reason `max_tirion_calls` with this everywhere it is produced or read.
   - `globs_exhausted`: every range was tried and at least one succeeded
   - `refill_failures`: every range that was tried in this night failed
   - `queue_empty`: only when refill is off and the queue ran out
   When Tirion work stops but refill goes on (call cap or usage limit), that is not the end of the night: log it as `tirion_stopped` with the reason, and log `stop` once, when the night really ends. `max_zombies` works the same way while mutants are still being processed.
   The `stop` line also carries `failed_ranges` (a count) when it is above 0. `src/undertaker.mjs` must show these reasons in plain words and list the skipped ranges. Old logs with old reasons must still render: `runs/run1-20261220-165552.log` is real evidence. Do not edit it.

## Tests
Use a fake Stryker (see `test/helpers/fake-stryker.mjs`), no real Stryker and no network:
- One range always crashes and starts a long-lived grandchild that inherits stdout. The night skips the range, runs the others, queues their mutants, logs `refill_skipped`, ends with `globs_exhausted` and `failed_ranges: 1`, and the grandchild is gone from the process list afterwards. Always clean it up in the test, also on failure.
- All ranges crash: `refill_failures`.
- Restart after a failed range: it is not run again.
- A range cut short by the deadline: stop reason `hours`, nothing in `failed`, and the next night runs that range.
- Call cap reached with refill still going: one `tirion_stopped`, later exactly one `stop`.
- Splitting: `a.js:150-350`, `a.js:1-100`, `a.js:1-101`, and `a.js`.
- `run()` without the new option behaves as before.
- Each stop reason is logged once and only once.
Keep the queue reload at the top of the night loop and the `readBudget` start check: they are recent fixes with tests in `test/pace.test.mjs`. Existing tests, demo and chaos must stay green. Do not weaken, skip or loosen any existing test or timeout. `test/interrupt.test.mjs` can time out when the machine is busy: if it fails, run it alone and report it, do not edit it. Keep line coverage of every `src/` file at 80% or more (`npm run coverage`).

Do not touch `runs/`, `docs/run1-report/`, or anything else in `evidence/`.

## Finish
Run `npm test` and `npm run coverage`. Do not commit. Report the changed files, the test totals and the coverage per `src/` file.
