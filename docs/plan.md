# Graveyard Shift Implementation Plan

> Implementer: **Tirion** (headless, one task per run). Reviewer: a sonnet subagent per Tirion diff. Orchestrator (Claude Code) writes only this plan, docs and prompts.

**Goal:** An unattended crew that resurrects past bug fixes from a repo's git history ("zombies"), finds the ones no test catches, has Tirion write a killing test, proves the kill deterministically and lands it through PR -> SonarQube gate -> merge.

**Architecture:** Node ESM CLI. Each zombie is one Omega durable workflow (`defineWorkflow` + `AgentWorkflowRunner`, checkpoints saved to disk as in cookbook 39) whose tool steps are plain modules: gravedigger, examiner, exorcist, judge, gate, undertaker. All side effects (git, gh, tirion, sonar HTTP) go through one injectable `exec`/`fetch` so tests run offline against a bundled fixture repo.

**Tech stack:** Node >= 22.18 (tested on 22, 24, 26), ESM `.mjs`, `node:test` + `node:assert`, `@future-agi/omega-core@1.8.0` pinned exactly. No other runtime deps.

**Spec:** `goal.md` sections 2, 4, 5, 6 (copied into the prompts that need them).

## Global constraints
- Only `@future-agi/omega-*` packages. `@omega/core` in Omega docs = `@future-agi/omega-core`; `@omega/core/testing` = `@future-agi/omega-core/testing`. Reference recipes are in `.ref/omega/` (gitignored).
- The crew only ever adds test files in the target. Never edits target source.
- Branch name per zombie: `zombie/<fix-sha>` (full 40-char sha). Before creating a branch or PR, look for an existing one and reuse it.
- Ledger states: `dug -> examined -> exorcising -> judged -> buried | at_large | skipped`. Ledger on disk, atomic writes (tmp + rename).
- Run log: one JSON line per event to `runs/<tag>-<iso-date>.log`, each with an ISO `ts`. Never rewritten.
- No secrets in code; read `GEMINI_API_KEY`, `GROQ_API_KEY`, `SONAR_TOKEN` from env. Preflight fails fast if a needed one is missing (skipped in `--dry-run` and demo).
- `npm test` runs offline, no keys, < 60 s.
- SonarQube gate "Sonar way": new code coverage >= 80%, duplication <= 3%, A ratings. Coverage is sent by a GitHub Action (lcov from `node --test --experimental-test-coverage`).

## Review focus (tests that pin them live in the owning task)
1. Kill -9 at any step, rerun: no step that finished runs again, no second branch/PR for the same sha (T4 chaos).
2. A fix commit that touches only tests/docs, or whose reverse patch conflicts with HEAD, or makes the build fail: `skipped` with a reason, never crashes the night (T1).
3. A "killing" test that reads source as text, deletes existing lines, or edits non-test files: Judge rejects it (T2).
4. Tirion usage-limit error: switch to the Claude profile, log it, retry ChatGPT after reset; stop at the Tirion-call cap (T5).
5. Test command hangs: timeout kills it and records `skipped: timeout` (T1).

---

### Task 1: Foundation (ledger, gravedigger, examiner, fixture, CI)
Files: `package.json` (scripts test/demo/chaos, `"type":"module"`), `src/exec.mjs`, `src/ledger.mjs`, `src/gravedigger.mjs`, `src/examiner.mjs`, `fixtures/make-fixture.mjs`, `test/*.test.mjs`, `.github/workflows/sonar.yml`, `sonar-project.properties`.
Interfaces produced:
- `run(cmd, args, {cwd, timeoutMs, env}) -> Promise<{code, stdout, stderr, timedOut}>` (src/exec.mjs). Never throws on non-zero exit.
- `openLedger(path) -> {get(sha), set(sha, patch), all()}`; `set` merges and writes atomically; records `history` of `{state, ts}`.
- `listFixCommits(repoDir, {limit=500}) -> [{sha, subject, date, sourceFiles}]`: non-merge commits whose subject matches `/\bfix/i`, keeping only commits that touch >= 1 source file (exclude test/, tests/, __tests__, *.test.*, *.spec.*, docs/, *.md, *.json, .github/).
- `digZombie(repoDir, sha, workDir) -> {status:'dug', worktree, patch} | {status:'skipped', reason}`: `git worktree add` at HEAD under workDir, `git apply -R` of the source-only hunks of `sha`; conflict -> skipped `conflict`. Patch text saved.
- `examine(worktree, testCmd, {timeoutMs}) -> {walking:boolean, code, logTail}`; tests pass -> walking; fail -> not walking (already protected); timeout -> `{walking:false, timedOut:true}`.
- `makeFixture(dir) -> {repoDir, walkingSha, protectedSha}`: creates a tiny git repo (lib `src/math.mjs`, tests via `node --test`) with one fix commit no test catches and one fix commit an existing test catches.
Tests: walking fixture sha -> dug + walking; protected sha -> not walking; docs-only commit excluded from list; conflicting patch -> skipped conflict; hanging test cmd -> timedOut; ledger survives reopen and keeps history.

### Task 2: Exorcist + Judge (local proof)
Files: `src/exorcist.mjs`, `src/judge.mjs`, `hooks/block-non-test-edits.json` (Tirion PreToolUse hook), `.tirion/agents/exorcist.md`, tests.
- `exorcise({worktreeHead, zombiePatch, sha, subject, attempt, tirion}) -> {ok, testFiles, tirionJson}`: runs `tirion --prompt <prompt> --format result-json --access workspace -C <worktreeHead> --hooks-config <hook> --timeout 900` via `run`; prompt includes the zombie patch and the rule "add one test file that fails if this patch is applied". Max 2 attempts (caller loops).
- `judge({repoDir, branchDir, zombiePatch, testCmd}) -> {pass, checks:{failsOnZombie, passesOnHead3x, onlyTestFiles, noDeletedLines, noSourceAsText}, redLog, greenLog}`. noSourceAsText: the new test must not call `readFileSync`/`readFile` on a non-test path.
Tests use a fake tirion (a script that writes a known killing test) against the fixture: kills -> pass; a test that edits source / deletes lines / reads source text -> each check false.

### Task 3: PR, gate, merge (idempotent)
Files: `src/gate.mjs`, tests with recorded gh/sonar responses.
- `ensurePr({repoDir, branch, title, body, gh}) -> {number, url, created:boolean}`: push branch, reuse an open/merged PR for the branch if present.
- `waitGate({sonar, projectKey, pr, timeoutMs, pollMs}) -> {status:'OK'|'ERROR'|'NONE'|'TIMEOUT', conditions}` via `api/qualitygates/project_status?projectKey=..&pullRequest=..`.
- `mergePr({gh, number}) -> {merged}` (squash; already merged = merged).
- Gate ERROR -> feed failing conditions back to the exorcist once (agents read the gate result).

### Task 4: Omega workflow, resume, CLI, demo, chaos
Files: `src/workflow.mjs`, `src/cli.mjs` (bin `graveyard`), `scripts/demo.mjs`, `scripts/chaos.mjs`.
- One `defineWorkflow` per zombie: steps dig, examine, exorcise, judge, gate, merge; file checkpoint store per sha (pattern from `.ref/omega/39-crash-safe-workflow`). Ledger updated at each step.
- Gravedigger's "is this a behaviour fix?" uses an Omega agent with `google:` model (`groq:` fallback); in demo/tests a scripted model (`liveOrScripted`).
- CLI: `graveyard night --repo <dir> --test-cmd "<cmd>" --tag <tag> [--max-zombies N] [--max-tirion-calls N] [--hours H] [--dry-run]`. `--dry-run` digs and examines only.
- `npm run demo`: fixture + scripted model + recorded fake tirion, no keys, prints each step; rerun after kill resumes.
- `npm run chaos`: 100 runs SIGKILLed at random points then resumed; asserts no finished step repeated, no duplicate branch; exits 0.

### Task 5: Survive the night
Budget cap (`--max-tirion-calls`, Omega budget `ctx.recordSpend` like cookbook 09), usage-limit detection in Tirion JSON -> switch to `--build-provider-profile claude-plan --build-base-model sonnet`, log `provider_switch`, retry ChatGPT after reset; per-step timeouts and retries; Stryker-free mutant refill deferred unless yield is short; memory of what killed past zombies (append to `runs/memory.jsonl`, fed to the exorcist prompt).

### Task 4b: Coroner (in Task 4 prompt, item 7)
Wraps every workflow step; unexpected errors never stop the night. Autopsy per failure in `.work/autopsies.jsonl` + run log; small model writes cause + decision retry | fallback_model | skip; max 4 retries per (sha, step); tirion usage limit = immediate profile switch, not a death. Undertaker lists every autopsy.

### Task 6: Undertaker (morning report)
`src/undertaker.mjs` -> `report/index.html` from ledger + run log: headstone per buried zombie (commit, date, days unprotected), WANTED poster per at_large with reason, overnight failures and every Coroner autopsy, needs-you list. No invented numbers.
