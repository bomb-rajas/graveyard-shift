# Fix A: shared test setup, one weak test, one signal check

The SonarQube gate fails on this branch: 8.0% duplicated new lines, limit 3%. All of it is test code. Fix the duplication itself. Do not touch SonarQube settings, exclusions or suppressions.

## 1. Remove the duplicated test code
- `test/signal-stop.test.mjs` and `test/stryker-followup.test.mjs` both define `setupDir`, `withEnv`, `nightEvents`, `startedPids`, `alive`, `sleep`, `SURVIVOR_SOURCE`, `TEST_CMD`, `TERMINAL`, `ROOT` and `LF`. Move what both use into one new file, `test/helpers/night.mjs`, and import it. If `test/refill-crash.test.mjs` has the same helpers, import them there too.
- `test/signal-stop.test.mjs` from about line 168 (12 lines) and line 189 (14 lines) repeats `test/pace.test.mjs` from about line 164 and line 185. Move that setup into a helper that both files call.
- Keep every test and every assertion. This part changes no behaviour.

## 2. Make one signal test prove its fix
In `test/signal-stop.test.mjs`, "a signal before a due slot opens no slot, spawns no Tirion and keeps the zombie queued" also passes on the old code, because its slot is due about 10 minutes after the signal. Set `lastCallAt` so the slot falls due about 15 s after the CLI starts. Send SIGTERM about 2.5 s before it is due, and only once the fake Stryker is running. If Stryker is not running by then, fail with a clear message. Keep all its assertions.

Prove it: in a temporary directory outside the repo, put this branch's files with `src/` from commit a8a05d6 (`git archive`). The test must fail there and pass here. Report both results.

## 3. Signal check in the scratch worktree loop
In `src/refill.mjs`, the loop that uses `WORKTREE_TRIES` starts another `git worktree add` after a signal, and that process outlives the CLI. At the top of each pass, if `signal?.aborted`, throw the same "refill interrupted; nothing recorded" error used before the Stryker spawn. Add one test: a signal during a failing `git worktree add` starts no second one and writes no `refill.json` entry. It must fail without your change.

## Rules
- Smallest change that does this. No new dependencies. No other changes in `src/`.
- Do not weaken, skip or delete tests. Do not edit `test/interrupt.test.mjs`, `runs/`, `docs/run1-report/` or `evidence/`.
- Every file in `src/` stays at 80% line coverage or more.
- Run the changed test files, then `npm test`, `npm run demo` and `CHAOS_N=10 npm run chaos`. Report exit codes and counts. If a timing test fails under load, rerun it alone and report both results.
- Leave no processes running. Do not commit.
