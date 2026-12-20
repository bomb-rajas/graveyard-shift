You are working on "Graveyard Shift" (read docs/plan.md). A second review of the Task 1 code found these bugs. Fix each test-first, small changes, no new deps.

1. src/exec.mjs runWithInput: no 'error' handler on child.stdin, so EPIPE (child exits before reading a big patch) crashes the process. Add the handler; test with a 5 MB input to `true`.
2. src/gravedigger.mjs listFixCommits: the 1 MB tail cap in run() truncates `git log` on big repos and keeps the OLDEST commits. Filter in git (`--grep=fix -i --no-merges`, regexp-ignore-case) and give run() a `maxBytes` option (default 1 MB tail) that callers can raise or set to Infinity; use no cap for git log and patch generation.
3. Patch generation: capture the diff as a Buffer (add `encoding: 'buffer'` option to run, no cap) and write the .patch / pipe to `git apply -R` as bytes, so non-UTF-8 files and >1 MB patches survive. Add `--literal-pathspecs` (or `git --literal-pathspecs`) to path-limited git calls.
4. prepareWorktree: appending to `git rev-parse --git-path info/exclude` modifies the main repo's shared exclude file. Keep that (it's harmless) but make it idempotent and race-safe (append only if the exact line is absent; use appendFile with a check) and narrow the catch so only the initial lstat ENOENT is swallowed; create info/ if missing. Add a `// shortcut:` comment noting it edits the shared exclude.
5. test/foundation.test.mjs conflict test: pass `-c commit.gpgsign=false` and `--no-verify` and assert code 0. The "subject filter, excludes merge commits" test must really test it: in that test's repo add a `feat:` source commit and a `--no-ff` merge whose subject contains "fix", assert both excluded.
6. src/ledger.mjs: update in-memory entries only after the write succeeds; unlink tmp on failure; treat a parsed non-plain-object (null, array) as corrupt. Test: failing set (e.g. make dir read-only or inject a failing writer) then valid set.
7. src/examiner.mjs baseline: pass through timedOut and error; test a failing baseline (`node -e "process.exit(3)"`) returns ok:false code 3.

Rules: plain ESM, don't touch docs/, README.md, .ref/, evidence/. `npm test` must exit 0. Do not commit. Short summary reply.

ALSO (SonarQube, main): fix at the root, no NOSONAR/suppression:
- hooks/block-non-test-edits.mjs:25 javascript:S8786 "Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking." Rewrite that check without a backtracking-prone regex (e.g. split/tokenize the command) keeping the hook tests green.
