# Task: spread Tirion calls across the night

Work in this repository only. Plain ESM `.mjs`, `node:test`, no new dependencies. Smallest change that fully works.

## Problem
A real night used all 30 Tirion calls in its first hour, so nothing could be buried for the remaining five. Calls must be paced: with `--hours H` and `--max-tirion-calls N`, about one call every `H * 60 / N` minutes.

## Behaviour
1. New flag `--tirion-pace-minutes <number>` in `src/cli.mjs` `parseArgs`. Default when `--hours` is given: `hours * 60 / maxTirionCalls`. Default without `--hours`: 0. `0` means today's behaviour, no waiting. Reject negative or non-numeric values with a clear error. `--dry-run` never waits.
2. The pace lives in the callback `consumeTirionCall` (`src/cli.mjs`, passed to `runZombie`). Move it into a small new module `src/pace.mjs` with an injectable clock and sleep, so tests need no real waiting.
   - `<state-dir>/budget.json` becomes `{ "calls": n, "lastCallAt": <epoch ms> }`. A file without `lastCallAt` is still valid: the next call is due at once.
   - The first call is due at once. Every later call is due at `lastCallAt + pace`. Do not use a fixed grid from the start of the night: after a long Stryker range that would release several calls in a burst.
   - The cap check comes first: at the cap return `'cap'` at once, without waiting.
   - Write the file atomically (temporary file, then rename), before the call starts, as today.
   - A restart derives the next slot from the saved file, so a kill neither loses nor repeats a slot.
3. While a slot is not due, do CPU-only work: if refill is on and ranges are left, run the next Stryker range, then check the slot again. When there is nothing left to do, sleep in steps of at most 30 seconds. New mutants join the queue after the current zombie, exactly as refill results do now. Use the same refill code path and its failure handling, not a copy. Never run two refills at once.
4. If the next slot is later than the `--hours` deadline, do not wait for it: stop the night with reason `hours`, not `tirion_budget_spent`. A bare `false` cannot carry this, so the callback returns `true`, `'cap'` or `'hours'`. It has three call sites in `src/workflow.mjs`, and all three must handle all three values: the `exorcise` step (about line 184), the `judge` step (about line 213) and the gate fix in `wait_gate` (about line 267). `'cap'` behaves exactly as `false` does today at each site. `'hours'` sets `deps._stopTirion = 'hours'`, logs no `tirion_budget_spent`, and leaves the zombie's ledger entry as it was before the step asked, so a later night picks it up. In `wait_gate` that means the open PR must not be marked `at_large` with `gate_error`, and `gateFixAttempted` must not stay set.
5. In the `exorcise` step (`src/workflow.mjs`), ask for the first call before the ledger state changes to `exorcising`. A process killed during the wait must resume with that zombie still able to be exorcised.
6. SIGINT and SIGTERM during a wait must end the process as fast as they do now.
7. Log `tirion_slot_wait` once per wait, with `sha`, `next_at` (ISO) and `wait_s`; log `tirion_slot_open` when the call is released, with `sha`, `calls` and `max`. Use the existing run log function. No log line when the pace is 0.

## Tests (`test/pace.test.mjs`, fake clock and sleep, no real waiting)
- With 1 hour and 6 calls, six calls are released 10 minutes apart; the seventh returns `'cap'` at once.
- A call that comes late (long refill) is released at once, and the next one waits a full pace from it: no burst.
- State written by one instance is honoured by a new instance: no slot skipped, none repeated.
- Old `budget.json` without `lastCallAt`; pace 0 never sleeps or logs; bad flag values are rejected.
- Slot after the deadline gives the `hours` stop, and the zombie's ledger entry is unchanged: one test for each of the three call sites, `exorcise`, `judge` and `wait_gate`.
- Refill runs during a wait, and only one at a time.
Existing tests, demo and chaos must stay green. Keep line coverage of every `src/` file at 80% or more (`npm run coverage`).

Document the flag in the README where the other `night` flags are described, in one line. Do not touch `runs/`, `docs/run1-report/` or anything else in `evidence/`.

## Finish
Run `npm test` and `npm run coverage`. Do not commit. Report the changed files, the test totals and the coverage per `src/` file.
