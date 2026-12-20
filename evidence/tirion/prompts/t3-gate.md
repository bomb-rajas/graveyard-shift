You are building "Graveyard Shift". Read docs/plan.md (Global constraints, Tasks 1-3). Tasks 1-2 are done. Implement ONLY Task 3, test-first. Every subprocess goes through run() from src/exec.mjs; every HTTP call through an injected fetch (default globalThis.fetch). Tests must run offline using fakes.

src/gate.mjs exports:
- ensurePr({worktree, branch, base='main', remote='origin', repo, title, body, exec=run}) -> {number, url, created}
  1) `gh pr list -R <repo> --head <branch> --state all --json number,url,state` ; if one exists (OPEN or MERGED), return it with created:false (do not push again if MERGED).
  2) else: `git -C worktree checkout -B <branch>`, `git add -A`, commit only if there are staged changes (`git -c user.name=graveyard-shift -c user.email=graveyard-shift@users.noreply.github.com commit -m <title>`), `git push --force-with-lease <remote> <branch>`, then `gh pr create -R <repo> --base <base> --head <branch> --title <title> --body <body>`; parse URL and number from output. If create fails because a PR already exists, re-run step 1.
- waitGate({projectKey, pr, token, timeoutMs=1800000, pollMs=30000, fetch, sleep}) -> {status:'OK'|'ERROR'|'TIMEOUT', conditions}
  GET https://sonarcloud.io/api/qualitygates/project_status?projectKey=<k>&pullRequest=<n> with Basic auth `<token>:`. Status NONE or HTTP 404 (analysis not ready yet) => keep polling. Return failing conditions (status ERROR entries) for feedback.
- mergePr({repo, number, exec=run}) -> {merged}: if `gh pr view <n> -R <repo> --json state` is MERGED => merged:true; else `gh pr merge <n> -R <repo> --squash --delete-branch=false`; merged = exit 0 (re-check state on failure).
- gateFeedback(conditions) -> string: one line per failing condition, e.g. "new_coverage is 61.2, must be >= 80", for the exorcist's next attempt.
Tests: ensurePr reuses existing OPEN and MERGED PRs without pushing (assert the fake exec saw no `git push`), creates when none; waitGate polls NONE then OK; returns ERROR with conditions; times out with a fake sleep; mergePr is idempotent; gateFeedback text.

Rules: plain ESM, no new deps, small code; don't touch docs/, README.md, .ref/, evidence/. `npm test` must exit 0. Do not commit. Short summary reply.
