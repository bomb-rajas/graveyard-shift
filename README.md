# Graveyard Shift

> Your old bugs aren't dead. We checked.

Graveyard Shift audits a repository for gaps in regression coverage. It takes a historical bug fix, reverses it in an isolated Git worktree, and runs the existing tests. If the suite stays green, the bug is *walking*: it can return without a test catching it. An Omega workflow asks Tirion to write the missing test. A deterministic Judge checks that it fails against the reverted or mutated code and passes against current code. Live pull requests must pass the SonarQube Cloud quality gate before merging.

Built by Cron Artists for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift).

## The crew

```mermaid
flowchart TD
    H[Historical fixes] --> C[Classify]
    M[Stryker survivors] --> C
    C --> G[Gravedigger prepares worktrees]
    G --> E[Examiner runs the existing suite]
    E -->|Tests still pass| T[Exorcist asks Tirion for a regression test]
    E -->|Already caught| S[Skipped]
    T --> J[Judge checks red and green]
    J -->|Pass| P[Open PR and wait for SonarQube Cloud]
    P -->|Gate OK| B[Merge and mark buried]
    J -->|Attempts exhausted| A[At large]
    P -->|Gate unresolved| A
```

| Stage | What it does |
| --- | --- |
| Classify and dig | Candidates come from fix commits in Git history. The classifier checks whether a commit is a behavior fix. Gravedigger reverse-applies source hunks in a worktree. Optional Stryker refill runs mutation testing by code range and queues surviving mutants. [`gravedigger.mjs`](src/gravedigger.mjs) · [`refill.mjs`](src/refill.mjs) |
| Examine and write | Examiner tests the changed version. For a coverage gap, Exorcist runs Tirion as a supervised CLI subagent. It supplies an edit guard for the test directory and uses the default Tirion Build profile. [`examiner.mjs`](src/examiner.mjs) · [`exorcist.mjs`](src/exorcist.mjs) · [`exorcist-hooks.json`](hooks/exorcist-hooks.json) |
| Judge and publish | Judge verifies that the patch only adds test files, with no deleted lines. New tests must pass three times on current code and fail on the changed version. Timeouts and recognized load errors fail validation. The live workflow checks the SonarQube Cloud PR gate before squash-merging. [`judge.mjs`](src/judge.mjs) · [`gate.mjs`](src/gate.mjs) |
| Record and report | Coroner records failed steps and retry, fallback model, or skip decisions. Undertaker reads the run log and ledger to generate `report.html`, receipts, and an obituary. [`coroner.mjs`](src/coroner.mjs) · [`undertaker.mjs`](src/undertaker.mjs) |

## Restarting a shift

Omega emits checkpoints, which we persist per candidate; Omega's journal records tool calls, and `runner.resume` restarts from both. Restart with the same state directory and target checkout. Finished ledger entries are skipped, an unfinished workflow can resume from its saved checkpoint, and the push, PR, and merge handlers check for existing effects. The [workflow](src/workflow.mjs) and [chaos harness](scripts/chaos.mjs) implement and exercise these paths.

In the local `npm run demo` fixture, we pressed Ctrl+C (SIGINT) after Judge, during a simulated push. After restarting with the same state, push was the first completed step. The fixture recorded one simulated PR and one merge. The scripted fixture substitutes for Tirion, GitHub, and SonarQube Cloud. The `CHAOS_N=10` harness sends SIGKILL at random points plus three targeted publish scenarios; our runs recorded 12 and 13 interruptions across 13 fixture runs, with zero duplicate branches, PRs, or merges.

## First overnight run

The run log spans **6 h 3 min** on the [team's `node-semver` fork](https://github.com/bomb-rajas/node-semver), from **22:26 IST on December 20** to **04:29 IST on December 21, 2026**. It recorded these outcomes.

| Outcome | Run 1 |
| --- | --- |
| Buried | **6** Stryker mutants caught by regression-test PRs. All six PRs merged with passing SonarQube Cloud checks. [#3](https://github.com/bomb-rajas/node-semver/pull/3) · [#4](https://github.com/bomb-rajas/node-semver/pull/4) · [#5](https://github.com/bomb-rajas/node-semver/pull/5) · [#6](https://github.com/bomb-rajas/node-semver/pull/6) · [#7](https://github.com/bomb-rajas/node-semver/pull/7) · [#8](https://github.com/bomb-rajas/node-semver/pull/8) |
| At large | **9** candidates remained uncaught, including 6 mutants and 3 historical fixes. |
| Skipped | **71** candidates. 38 reverse-patch conflicts, 19 classified as outside behavior fixes, 13 already caught by the existing suite, and 1 Coroner response the parser could not read. |
| Stryker refill | **10 of 32** configured ranges finished. The next range failed twice (the first with a heap out-of-memory error; the second shows only a native crash trace). |
| Tirion calls | **30** used by 23:31 IST. Stryker activity continued after the Tirion budget ran out. |

The run ended after the refill failures even though the final stop code said `queue_empty`. Report generation then rejected a legitimate historical commit title containing `undefined`. We regenerated the report from the original log, ledger and `budget.json` (30 Tirion calls). The raw log is in [`runs/`](runs/run1-20261220-165552.log); the report, receipts and obituary are in [`docs/run1-report/`](docs/run1-report/).

The project's [SonarQube Cloud dashboard](https://sonarcloud.io/summary/new_code?id=bomb-rajas_graveyard-shift&branch=main) shows the quality gate on `main`.

## Quick start

Use Node.js **26** (tested on 26.13.1) with npm, Git and a POSIX shell. Node 22 and 24 are not supported yet: `npm test` and `npm run demo` fail there (see the note below). Run the commands from the repository root.

```bash
git clone https://github.com/bomb-rajas/graveyard-shift
cd graveyard-shift
npm ci
npm test
npm run demo
CHAOS_N=10 npm run chaos
```

The demo creates a local fixture under `.demo/`. It prints a report path after a successful run. Keep `.demo/` when checking restart behavior. `npm run demo -- --reset` starts over on that fixture. The chaos harness tests random interruptions and three targeted publish interruptions, then checks for duplicate branches, PRs, or merges in the fixture.

On Node 26.13.1, the 89 tests on `main` pass, as did the fixture demo and the chaos check above. Two timing tests (`test/interrupt.test.mjs` SIGINT, `test/foundation.test.mjs` exec timeout) can fail under heavy load and pass when rerun. Node 22 and 24 currently fail, on WSL and on macOS: `node --test test/` throws MODULE_NOT_FOUND (22.24.0, 24.24.0), and the demo and chaos preflights fail the same way. `package.json` still declares `engines >=22.18`; that is wrong until the fix lands.

### Run your own shift

Graveyard Shift has run live only on a JavaScript repository (`node-semver`, `tap`, Stryker); other stacks are untested. Use a clean clone of your own fork and confirm the target test command passes on `HEAD`. A live run requires [Tirion on `PATH`](https://www.tirioncode.com/docs/platforms/), an authenticated `gh`, a SonarQube Cloud project with PR analysis enabled on the fork, and a model credential and SonarQube token. Copy `.env.example` to `.env` and set `GEMINI_API_KEY` or `GROQ_API_KEY`, plus `SONAR_TOKEN`. The CLI reads the exported environment. `REPORT_WEBHOOK_URL` is reserved in the example file.

Example for a `node-semver` fork, with `YOUR_USER` and `YOUR_SONAR_PROJECT` replaced.

```bash
set -a
. ./.env
set +a
node src/cli.mjs night --repo ../run-semver \
  --test-cmd 'npx tap --no-coverage -j2 -R terse' \
  --test-file-cmd 'npx tap --no-coverage -R terse {files}' \
  --test-dir test/integration \
  --gh-repo YOUR_USER/node-semver --sonar-project YOUR_SONAR_PROJECT \
  --tag trial --state-dir ../trial-state --hours 1 --max-tirion-calls 4
```

Use `--dry-run` to inspect candidates without publishing. Use `--refill --mutate 'functions/diff.js,internal/identifiers.js'` to enable Stryker for those ranges. `--max-tirion-calls` caps Tirion calls. `--max-model-usd` caps an estimate, not measured spend: each classifier or Coroner call is charged a flat $0.001. When the Tirion budget or usage limit stops test-writing, the workflow records the stop and preserves state.

### Regenerate a report or replay a receipt

```bash
node src/cli.mjs report --state-dir PATH_TO_STATE --log PATH_TO_LOG --out PATH_TO_REPORT
npm run exhume -- SHA --repo PATH_TO_TARGET --test-file-cmd 'npx tap --no-coverage -R terse {files}' \
  --receipts PATH_TO_RECEIPTS --test-dir test/integration
```

The six run1 receipts are evidence only: their patch files are not shipped and `npm run exhume` accepts a full commit hash only. For a fix commit, the command prints the red and green test output and the verdict. See [`scripts/exhume.mjs`](scripts/exhume.mjs) and [`src/exhume.mjs`](src/exhume.mjs).

## Tools and credits

- **Tirion** (ChatGPT sign-in, headless `--prompt` runs with `--format result-json` and `--access workspace`, plus a PreToolUse hook that blocks edits outside the test directory) wrote the source and tests. Build transcripts and prompts for 28 commits are in [`evidence/tirion/`](evidence/tirion/). Four later commits (PRs #3–#6: Undertaker, workflow and Exorcist fixes) are Tirion-assisted but have no transcripts in the repo. In run 1 Tirion wrote the regression tests (30 calls).
- **Omega** (`@future-agi/omega-core` 1.8.0): durable workflow and tool journal, `runner.resume`, supervision of the Tirion process, and the Gemini/Groq models for the classifier and Coroner. Not used: Omega memory, planner/verifier agents, the nightly schedule.
- **SonarQube Cloud**: automatic analysis on `bomb-rajas_graveyard-shift` and `bomb-rajas_node-semver`. On the `node-semver` fork, `SonarCloud Code Analysis` is a required check, and the gate poller reads the PR gate before merging. Automatic analysis does not apply the 80% new-code coverage condition.
- **StrykerJS 10** supplies surviving mutants for the optional refill queue. **`gh`** handles pushes, PRs and merges.
- **Claude Code** supported planning, specifications, review, and documentation. **Codex** supported review, local validation, documentation, and submission preparation.
- Credits to **Rajas Bamb, Anshul, and Rishab Nagota**. The approach builds on [mutation testing with Stryker](https://stryker-mutator.io/).

[Apache-2.0 license](LICENSE)
