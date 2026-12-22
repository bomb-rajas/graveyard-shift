# Follow-up: five blockers in the Stryker crash fix

You wrote commit 38edc99 on this branch from the brief `evidence/tirion/prompts/t11-stryker-crash.md`. That brief still applies, except where this one changes it. A review ran the code and proved the problems below. Fix each at its cause with the smallest change, and write a test first that fails without the fix.

## Must fix

1. **`src/exec.mjs`, `killGroupOnExit`.** The `exit` handler rethrows every error except `ESRCH`. On macOS, `process.kill(-pid, 'SIGKILL')` returns `EPERM` when the group holds only exited processes, and the throw crashes the whole night. Ignore `EPERM` as well.

2. **`src/cli.mjs`, main loop.** `if (result.stopTirion === 'hours') { endReason = 'hours'; break; }` ends the night too early. Here `hours` means only that the next Tirion slot is after the deadline; there may still be time for Stryker. Treat it like the call cap: `stopTirion('hours')`, then keep refilling until the real deadline or until no range is left. Zombies and mutants that still need Tirion stay queued for the next night with their ledger state unchanged. With refill off, the night ends with `hours`.

3. **`src/cli.mjs`, SIGINT and SIGTERM during a refill.** The signal handler kills the children, but the night loop keeps running. It sees the killed Stryker as a failed attempt, starts another one, or records the range as failed and moves `nextGlob`. Once a signal arrives, start no new attempt, range or zombie, write nothing to `refill.json`, and leave no Stryker process running. The next start runs that range again. This must hold for a signal during attempt 1 and during attempt 2.

4. **`src/refill.mjs` and `runRefillRange`, setup errors.** Rule 1 of the first brief ("fails twice, record it") was too wide. Only a failure of the Stryker run itself (crash, bad exit, timeout, missing or unreadable report) counts against a range. An error before Stryker starts (`npm view` fails, or the clone or worktree cannot be made) says nothing about the range: do not add it to `failed` and do not move `nextGlob`. Retry the setup up to 5 times with 60 seconds between tries, and never wait past the deadline or after a signal. If it still fails, log `refill_unavailable` with the error, stop refilling for this night, and finish any other work. If nothing else is left, the stop reason is `refill_unavailable`. Let tests shorten the wait.

5. **`src/cli.mjs`, stop reason after a restart.** If every range in the list was already recorded as failed on earlier nights, tonight tries none and logs `globs_exhausted`, which claims at least one succeeded. In that case the reason is `refill_failures`. When ranges were tried tonight, keep the current rule.

## Also fix, both small

6. A `refill.json` that is not valid JSON makes the night throw with no `stop` line. Handle it at the start of the night the way an unreadable `budget.json` is handled: stop with an error that names the file. Do not overwrite the file.
7. `src/undertaker.mjs` lists failed ranges from every night, because it reads them from `refill.json`. List only this night's, from the `refill_skipped` lines in the run log. Add plain words for the `refill_unavailable` stop reason.

## Rules

- Exactly one `stop` line for each night that ends by itself, with the true reason.
- Tests use fakes and need no network. A test that starts a grandchild process must kill it in its own cleanup, even when the test fails.
- Do not weaken, skip or delete an existing test. If a test asserts behaviour that this brief changes, update only that assertion and name it in your report.
- Do not edit `test/interrupt.test.mjs`, `runs/`, `docs/run1-report/`, or anything in `evidence/`.
- No new dependencies. No refactoring outside these items. Do not commit.
- Every file in `src/` stays at 80% line coverage or more.
- This Mac can be heavily loaded. If `test/interrupt.test.mjs`, `test/chaos.test.mjs` or the exec timeout test in `test/foundation.test.mjs` fails, rerun it alone and report both results. Do not change it.

Finish by running `npm test`. Report, for each item, what you changed and which test fails without it, then the real test counts and exit code. Say plainly what you did not check.
