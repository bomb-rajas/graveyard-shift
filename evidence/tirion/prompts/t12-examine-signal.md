Fix one bug. Change only what it needs. Do not commit.

Bug: when SIGINT or SIGTERM arrives while `examine` runs a zombie's build or test command, `killAll` kills that command. The `examine` handler in `src/workflow.mjs` reads the non-zero exit as "not walking" and writes `skipped` / `not_walking` to the ledger. `skipped` is terminal, so the zombie is lost for good.

Wanted:
1. `src/cli.mjs` passes `signal: interruption.signal` to `runZombie`. `onSignal` already aborts it before it kills the children.
2. In the `examine` handler, once `deps.signal` is aborted (check before starting, after `materializeZombie`, and after `examine()` returns), write nothing to the ledger, set `deps._stopTirion = 'interrupted'` and return `{ skip: true, reason: 'interrupted' }`, as the other handlers do. The zombie stays `dug`.
3. The next start must examine it again, even if the process exited after the checkpoint for the interrupted `examine` step was saved but before the workflow finished. Today `runZombie` would resume after `examine` in that case. A ledger state of `dug` means `examine` has not recorded a result, so a saved checkpoint and journal must not skip it.
4. No signal: behaviour is unchanged. A zombie whose tests really fail is still `skipped` / `not_walking`.

Tests, in `test/signal-stop.test.mjs`, reusing `test/helpers/night.mjs` (no copied setup: SonarQube fails above 3% duplicated new lines):
- A real CLI night (fakes, as in the test "a signal before a due slot…"): the test command passes for the baseline, then hangs in the zombie's examine and writes a marker. Send SIGTERM once the marker exists. The CLI exits 130, the ledger entry is not terminal, and the hanging command is gone. This must fail on the old `src`.
- The next `runZombie` on that state examines again and gets past `examine`.
- Item 3: a saved mid-workflow checkpoint after an interrupted `examine` still leads to a new examine.
- Wait on markers, not fixed sleeps. Give waits generous limits; this machine is often busy.

Out of scope: every other known gap, including signals in other steps, usage limits, the call cap, and existing test timeouts. Do not change or skip existing tests.

When done, run `node --test test/signal-stop.test.mjs`, then `npm test` once. If a test you did not touch times out, run that file alone and report both results; do not edit it. Say plainly what you ran and what failed.
