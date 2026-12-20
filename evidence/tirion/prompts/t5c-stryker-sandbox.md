Fix the Stryker refill in "Graveyard Shift" (src/refill.mjs). A real dry run against bomb-rajas/node-semver failed twice with: `StrykerJS did not produce a readable mutation report: ENOENT ... stryker-clone/reports/mutation/mutation.json`. Running the generated config by hand shows the cause: `tempDirName` is an absolute path in the state dir, outside the clone, so the Stryker sandbox can't resolve the target's node_modules ("Error: Cannot find package 'tap' imported from .../stryker-temp/sandbox-XXXX/x", then "There were failed tests in the initial test run"). With `tempDirName: '.stryker-tmp'` (relative, inside the clone) the same config runs its initial test run fine (56 mutants in functions/diff.js; initial run 13 s).

Fix:
1. Use `tempDirName: '.stryker-tmp'` (inside the clone) and `cleanTempDir: 'always'`. Make sure the clone's git status ignores it (add it to the clone's .git/info/exclude) so nothing gets dug from it.
2. When Stryker fails and there's no report, put the last 40 lines of its stdout+stderr in the thrown error. Today the error drops the real cause.
3. `--max-zombies 0` should mean "dig no fix commits, go straight to refill". Today the night processed all 73 fix commits anyway. Any explicit value N ≥ 0 caps it. A missing flag means no cap.
4. Add a test for each of 1–3: the generated config has a relative tempDirName, the error text includes Stryker output (use a fake npx/Stryker on PATH or the existing fake pattern), and maxZombies 0 skips the fix-commit loop.

`npm test`, `npm run demo` and `CHAOS_N=10 npm run chaos` must exit 0, and every src file stays at or above 80% line coverage. No new dependencies. Don't touch docs/, README.md, .ref/ or evidence/. Don't commit. Give a short summary of what's done and what isn't.
