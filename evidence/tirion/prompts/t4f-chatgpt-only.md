Graveyard Shift: small fixes before tonight's run. No new dependencies, no NOSONAR, don't commit. Don't touch docs/, README.md, .ref/ or evidence/.

1. Tirion now runs on ChatGPT only. Delete the usage-limit switch to claude-plan and the 60-minute switch-back from src/workflow.mjs (look for 'claude-plan' and profileSwitchedAt), from src/cli.mjs profileState and from their tests. On a usage limit:
   - log `usage_limit` with the sha;
   - leave the zombie's ledger state as it was, so a later night can retry it;
   - stop all further Tirion work for this night.
2. The same goes for Tirion call-budget exhaustion. src/workflow.mjs currently sets at_large at about :199 and :221. Instead, keep the previous state, log `tirion_budget_spent` once, and stop Tirion work.
3. src/workflow.mjs at about :207: the at-large reason is `deps.consumeTirionCall ? 'tirion_budget' : 'exorcist_failed'`, which is wrong. A zombie whose 2 attempts failed gets `exorcist_failed`. Use `judge_failed` only when a Judge verdict exists and failed.
4. src/cli.mjs report subcommand: `--repo` must map to `repoDir`. Right now it becomes `repo`, and writeReport ignores it.
5. Refill per glob. Each refill runs Stryker on the next single `--mutate` entry that hasn't been done yet, recorded in <stateDir>/refill.json. Once Tirion work has stopped (from 1 or 2), the night keeps refilling the remaining globs while hours remain. This is CPU only. It queues survivors as ledger entries so the next night can pick them up, and logs `refill_done` per glob. The night ends with reason `globs_exhausted`, `hours`, or the existing reasons.
Tests: one per item, using fakes. `npm test`, `GRAVEYARD_NO_SAY=1 npm run demo` and `CHAOS_N=10 npm run chaos` must exit 0, and src files must keep at least 80% line coverage. Give a short summary.
