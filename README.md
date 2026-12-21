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

Omega saves a checkpoint and a durable task journal per candidate. Restart with the same state directory and target checkout. Finished ledger entries are skipped, an unfinished workflow can resume from its saved checkpoint, and the push, PR, and merge handlers check for existing effects. The [workflow](src/workflow.mjs) and [chaos harness](scripts/chaos.mjs) implement and exercise these paths.

In the local `npm run demo` fixture, we pressed Ctrl+C after Judge, during a simulated push. After restarting with the same state, push was the first completed step. The fixture recorded one simulated PR and one merge. The scripted fixture substitutes for Tirion, GitHub, and SonarQube Cloud. A separate `CHAOS_N=10` run included three targeted scenarios and recorded 12 interruptions with zero duplicate branches, PRs, or merges.

## First overnight run

The run log spans **6 h 3 min** on the [team's `node-semver` fork](https://github.com/bomb-rajas/node-semver), from **22:26 IST on December 20** to **04:29 IST on December 21, 2026**. It recorded these outcomes.

| Outcome | Run 1 |
| --- | --- |
| Buried | **6** Stryker mutants caught by regression-test PRs. All six PRs merged with passing SonarQube Cloud checks. [#3](https://github.com/bomb-rajas/node-semver/pull/3) · [#4](https://github.com/bomb-rajas/node-semver/pull/4) · [#5](https://github.com/bomb-rajas/node-semver/pull/5) · [#6](https://github.com/bomb-rajas/node-semver/pull/6) · [#7](https://github.com/bomb-rajas/node-semver/pull/7) · [#8](https://github.com/bomb-rajas/node-semver/pull/8) |
| At large | **9** candidates remained uncaught, including 6 mutants and 3 historical fixes. |
| Skipped | **71** candidates. 38 reverse-patch conflicts, 19 classified as outside behavior fixes, 13 already caught by the existing suite, and 1 Coroner response the parser could not read. |
| Stryker refill | **10 of 32** configured ranges finished. The next range failed twice with a heap exhaustion error. |
| Tirion calls | **30** used by 23:31 IST. Stryker activity continued after the Tirion budget ran out. |

The run ended after the refill failures even though the final stop code said `queue_empty`. Report generation then rejected a legitimate historical commit title containing `undefined`. We regenerated a report from the archived log and ledger. Its tally matches the source data, and it still needs the original budget snapshot and a review of its links before release. The overnight log and ledger are preserved for submission.

The project's [SonarQube Cloud dashboard](https://sonarcloud.io/dashboard?id=bomb-rajas_graveyard-shift&branch=main) shows the quality gate on `main`.

## Quick start

Use Node.js **26.13.1** with npm, Git and a POSIX shell to reproduce the verified local run below. Run the commands from the repository root.

```bash
git clone https://github.com/bomb-rajas/graveyard-shift
cd graveyard-shift
npm ci
npm test
npm run demo
CHAOS_N=10 npm run chaos
```

The demo creates a local fixture under `.demo/`. It prints a report path after a successful run. Keep `.demo/` when checking restart behavior. `npm run demo -- --reset` starts over on that fixture. The chaos harness tests random interruptions and three targeted publish interruptions, then checks for duplicate branches, PRs, or merges in the fixture.

On Ubuntu 24.04 under WSL, Node 26.13.1 passed all 48 tests, the clean fixture demo, and the chaos check above. `package.json` declares a minimum of Node 22.18. On this setup the directory argument in `node --test test/` failed on Node 22.24.0 and 24.24.0. The fixture demo and chaos harness also use this form for their baseline test.

### Run your own shift

Use a clean clone of your own fork and confirm the target test command passes on `HEAD`. A live run requires [Tirion on `PATH`](https://www.tirioncode.com/docs/platforms/), an authenticated `gh`, a SonarQube Cloud project with PR analysis enabled on the fork, and a model credential and SonarQube token. Copy `.env.example` to `.env` and set `GEMINI_API_KEY` or `GROQ_API_KEY`, plus `SONAR_TOKEN`. The CLI reads the exported environment. `REPORT_WEBHOOK_URL` is reserved in the example file.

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

Use `--dry-run` to inspect candidates without publishing. Use `--refill --mutate 'functions/diff.js,internal/identifiers.js'` to enable Stryker for those ranges. Use `--max-tirion-calls` and `--max-model-usd` to bound calls and Omega model spend. When the Tirion budget or usage limit stops test-writing, the workflow records the stop and preserves state.

### Regenerate a report or replay a receipt

```bash
node src/cli.mjs report --state-dir PATH_TO_STATE --log PATH_TO_LOG --out PATH_TO_REPORT
npm run exhume -- SHA --repo PATH_TO_TARGET --test-file-cmd 'npx tap --no-coverage -R terse {files}' \
  --receipts PATH_TO_RECEIPTS --test-dir test/integration
```

For replay, use a receipt with the saved patch when the candidate requires one. The command prints the red and green test output and the verdict. See [`scripts/exhume.mjs`](scripts/exhume.mjs) and [`src/exhume.mjs`](src/exhume.mjs).

## Tools and credits

- **Tirion** wrote the product code and tests. The repository contains [build transcripts and prompts](evidence/tirion/). The live workflow also uses Tirion to propose regression tests.
- **Omega** (`@future-agi/omega-core` 1.8.0) runs the per-candidate workflow and supervises the Tirion process. **SonarQube Cloud** supplies the PR quality gate. **StrykerJS** supplies surviving mutants for the optional refill queue.
- **Claude Code** supported planning, specifications, review, and documentation. **Codex** supported review, local validation, documentation, and submission preparation.
- Credits to **Rajas Bamb, Anshul, and Rishab Nagota**. The approach builds on [mutation testing with Stryker](https://stryker-mutator.io/).

[Apache-2.0 license](LICENSE)
