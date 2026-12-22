# Fix A, second follow-up: signals and stop reasons

You are on branch rajas/stryker-crash at a8a05d6. A review ran this code with fakes and found the problems below. Fix them with the smallest change that fully works. Read src/cli.mjs, src/pace.mjs, src/refill.mjs, src/workflow.mjs, test/stryker-followup.test.mjs and test/refill-crash.test.mjs first.

## Must fix

1. **After SIGINT or SIGTERM, no Tirion call may start.** Today, if a slot falls due while the CLI is stopping (it waits up to 5 s for children), `release()` in src/pace.mjs still writes budget.json, logs `tirion_slot_open`, and Tirion starts and outlives the CLI.
   - Give `createTirionPacer` the abort signal from src/cli.mjs. Once it is aborted, no slot is released: budget.json is unchanged and `tirion_slot_open` is not logged. Check it right before the slot is released, also when pacing is off (`paceMs` 0), and end the wait promptly.
   - Return a distinct slot value, `'interrupted'`. Handle it at all four places in src/workflow.mjs that take a slot (`exorcise` first call, `exorcise` second attempt, `judge` retry, gate fix in `wait_gate`). It must not change the ledger state in a way that loses the zombie, must not mark it `at_large`, and must not log `tirion_budget_spent`. The next night picks the zombie up again.
   - Also make sure Tirion is not spawned if the signal arrives between the slot being released and the spawn.

2. **The final `stop` reason must be true.** In src/cli.mjs `endReason`, `hours` from Tirion pacing wins even when the deadline has not passed. Example: the next slot is after `--hours`, refill then fails in setup, and the night ends after 2 seconds with `stop=hours`. It must be `refill_unavailable`. In general: if Tirion stopped because its next slot is past the deadline and refill then ended for its own reason, log refill's reason. Use `hours` only when the deadline really ended the night, or when refill is off and the next slot is past the deadline. Keep exactly one `stop` line, and keep `tirion_stopped`.

## Also fix

3. In src/refill.mjs, check the signal right before Stryker is spawned. A signal during an earlier step whose failure is ignored (for example `git rev-parse` in src/gravedigger.mjs) must not lead to a Stryker process.
4. A failed download of Stryker by `npx` must count as a setup error, not as a failed range. Add a setup step before the run: `npx --yes @stryker-mutator/core@<version> --version`, using the same version constant, environment and signal as the run. It must respect the test overrides that replace Stryker with a fake, so that no test uses the network.
5. If creating the scratch worktree for mutants fails after Stryker has already run, retry only that step. Do not run Stryker again. Keep the existing number of tries, and end in `refill_unavailable` as now.

## Tests

Add tests that fail on a8a05d6 and pass with your change:
- a signal shortly before a due slot, with a refill running: no new `tirion_slot_open`, budget.json unchanged, no Tirion process left, the zombie not lost on the next start;
- the pacer returns `'interrupted'` when aborted, both while waiting and with pacing off;
- `'interrupted'` at the `judge` retry and at the gate fix leaves the zombie resumable;
- next slot past the deadline plus failing setup: one `stop` line with `refill_unavailable`;
- a failing Stryker download records no range;
- a failing scratch worktree step runs Stryker once.

Kill every process a test starts, also when the test fails.

## Rules

- No new dependencies. No unrelated refactoring.
- Do not weaken, skip or delete existing tests, and do not lengthen their timeouts. Do not edit test/interrupt.test.mjs.
- Do not edit runs/, docs/run1-report/, evidence/ or sonar settings.
- Every file in src/ stays at 80% line coverage or more (`node --test --experimental-test-coverage "test/**/*.test.mjs"`).
- The machine is shared and can be slow. If a timing test you did not touch fails, run it alone and report both results. Do not change it.
- Run `npm test`, `npm run demo` and `CHAOS_N=10 npm run chaos` at the end and report the real exit codes.
- Do not commit or push.
