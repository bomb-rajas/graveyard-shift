Fix one bug. Change only what it needs. Do not commit.

Bug: in the `examine` handler of `src/workflow.mjs`, a signal can arrive while `materializeZombie` rebuilds a mutant's worktree. `killAll` kills `git worktree add` or `git apply`, so `materializeZombie` throws (`mutant worktree: ...` or `mutant patch does not apply: ...`) before the `interrupted()` check on the next line. The catch in `resultTool` then asks the Coroner, and a `skip` answer writes `skipped` / `coroner:...` to the ledger. `skipped` is terminal, so the zombie is lost.

Wanted:
1. In the `examine` handler only: if `materializeZombie` throws and `interrupted()` is true, return `{ skip: true, reason: 'interrupted' }`, write nothing to the ledger and do not ask the Coroner. The zombie stays `dug`.
2. If it throws without a signal, rethrow the same error. The Coroner path is unchanged.

Tests, in `test/signal-stop.test.mjs`, reusing `test/helpers/night.mjs` and the setup already in that file (no copied setup: SonarQube fails above 3% duplicated new lines):
- A mutant zombie in state `dug`: the signal aborts while the worktree rebuild inside `examine` is running and makes it fail, with an injected `coroner` that answers `skip`. The ledger entry stays `dug` and the Coroner is never called. This must fail on the current `src`. Make sure the failure happens in `examine`, not in the earlier `dig` step.
- The same failure without an abort still reaches the Coroner and ends `skipped`.
- Wait on markers, not fixed sleeps. Clean up any process a test starts.

Out of scope: every other known gap, including the same call in other handlers. Do not change or skip existing tests.

When done, run `node --test test/signal-stop.test.mjs`, then `npm test` once. If a test you did not touch times out, run that file alone and report both results; do not edit it. Say plainly what you ran and what failed.
