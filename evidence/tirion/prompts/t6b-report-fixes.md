Fix the "Graveyard Shift" morning report (src/undertaker.mjs and its tests, plus the small src/workflow.mjs changes listed below). A design reviewer found these problems in the first real report, which came from a real run. Items are ranked. Do 1-8 for sure, then as many of 9-15 as fit. Honesty comes first: every number must be computed from the ledger or the log, never narrated.

The review (verbatim, from showcase/report-review.md):
# Review of live3 report (report.html vs report-design.md)

Checked against ledger `targets/live3-state/ledger.json` (73 entries: 69 skipped = 37 conflict + 20 not_behaviour_fix + 12 not_walking, 3 at_large, 1 buried), `spend.json`, `budget.json`, receipt and obituary. Sums add up (1+3+69+0=73). Ground truth (1 buried, 3 at large) matches. I did not have the run log, so the run-log claims (shift times, 0.39 hours, "Profile switches: none") are unverified.

Generator: `graveyard-shift/src/undertaker.mjs` (`writeReport`); line numbers are from that file.

1. **honesty** – "examined / walking" line is wrong.
   Now: `4 entries examined, 4 were walking` (obituary: `We examined 4 entries; 4 were walking.`).
   The ledger has 12 `not_walking` skips (walking:false), so at least 16 entries were run for walking. Only 4 entries carry an `examined` history state, because the skipped ones go `dug → skipped`. Spec §2: `n fix commits examined, m were walking`.
   Fix: count every entry that got a walking verdict, `walking !== undefined`, as examined (lines 28-31). Also write "4 of 16 examined were walking".
   Undertaker's check: line 29 also adds SHAs from `step_done`/`examine` events in the run log. So either live3's log has no such events for the `not_walking` skips, or the wrong log was passed. Check `--log` before changing the count.

2. **honesty** – at-large posters imply the Judge ran, but the ledger has no verdict.
   Now: `<blockquote>judge_failed</blockquote>` and obituary `the Judge recorded: judge_failed`.
   All 3 at_large entries have no `verdict` field. `judge_failed` is also set when Tirion/the Exorcist fails (src/workflow.mjs:201, 215) or the call budget runs out, so the cause is not necessarily a Judge check. Spec §4: show the failing Judge check quoted exactly (red on zombie / green 3x / …).
   Fix: lines 57-58 and 91. Read the check from `entry.verdict.checks` or the `exorcise_failed` log event's `judge`. Print `unknown` when absent. Don't say "Judge" for an Exorcist failure. src/workflow.mjs:201 should store the real reason.

3. **honesty** – the headstone says "unknown" for its headline number.
   Now: `fixed unknown · re-buried 20 Dec 2026, 5:57 PM IST` and `Unprotected for unknown`.
   Spec §3: "Unprotected for" is the headline number. It is unknown because `repoDir` is not passed (the report shows `Target: unknown`). `git show` is skipped at lines 43-44, and the CLI report call at src/cli.mjs:133 or :154 must pass `repoDir`.
   Fix: pass `repoDir` in both calls, or store the fix author date in the ledger or receipt at dig time so the report doesn't need the repo.

4. **design gap** – subject lines are missing. Commits show as bare 40-char SHAs.
   Now: `<h3>6466ba9b540252db405fdd2a289dd4651495beea</h3>`, the poster line `2471d7543e2e63d9d95358e2405e7e1cde926c36`, every Turned-away "Subject" cell (e.g. `69b305d8a243c1ae9e0982dbe67217ab2bb9474b`), and `"subject": "6466ba9b..."` in the receipt.
   Spec §3-5: subject shortened to about 60 characters, short sha plus subject. The ledger has no `subject`, so the fallback `entry.id` is used (lines 42, 58, 71, 75).
   Fix: look up the subject with `git show -s --format=%s` for all entries, not only buried ones (loop at line 41), or save it in the ledger at dig time. At minimum, never use the full SHA as a subject.

5. **design gap** – the Turned-away table is useless as is, and the reason codes aren't in the spec.
   Now: 69 rows of `<td>69b305d</td><td>69b305d8a243c1ae9e0982dbe67217ab2bb9474b</td><td>not_behaviour_fix</td>`. Reasons are `not_behaviour_fix`, `not_walking` and `conflict`. The spec lists `worktree, root_commit, no_source_files, no_patch, conflict`.
   Fix: line 71 (needs item 4's subjects). Put the per-reason counts (line 72-73) above the table, and wrap the table in `<details>` (works without JS). Add plain-English labels for the codes ("conflict: patch did not apply"), and update the spec's list.

6. **wording** – "1 were buried" style grammar in the obituary, and the obituary names no one clearly.
   Now: `1 were buried, 3 remain at large, 69 were turned away` and `The longest-unprotected headstone is 6466ba9b540252db405fdd2a289dd4651495beea.`
   Fix: line 91, use a plural helper ("1 was buried"). Say "the only headstone", not "longest-unprotected", when there is one, and show a short SHA plus subject. Also, `needs` is flattened into run-together text: `Wanted: 2471d75…; the Judge recorded: judge_failed.  2471d75… — at large 3f222b1… — at large`. It repeats the wanted line and has no separators. For `say` this is hard to listen to. The obituary has no explicit "what needs you" sentence or the PR link (spec: about 100 words, template-filled). The file has no trailing newline.

7. **honesty** – the Spend section doesn't match its sources.
   Now: `Tirion calls: 7 · Model spend: $0.004`.
   `budget.json` says `{"calls":7}` but `spend.json` says `{"usd":0.004,"calls":4}`. The two sources disagree, so the page should show the cap and name its source. Spec §9: calls and the cap, plus Omega model spend "from the ledger snapshot". There is no cap and no unit or currency source.
   Fix: line 77-88. Print `7 of <cap>` (or "no cap known"), name the source file, and flag a mismatch with `spend.calls`.

8. **design gap** – "What needs you" has no links and uses full SHAs. Spec §8: every item has a link.
   Now: `<li>2471d7543e2e63d9d95358e2405e7e1cde926c36 — at large</li>` (×3).
   The open PR (bomb-rajas/node-semver#2, Sonar gate `OK`) is not listed as "open, not merged", though spec §8 requires PRs open but not merged. The code (line 75) only lists non-buried entries with a PR, so a buried PR is never shown.
   Fix: line 75. Add a "review and merge PR #2" item with its link. Link at-large items to the commit URL (`https://github.com/<ghRepo>/commit/<sha>`).

9. **design gap** – the headstone lacks several spec fields.
   Now: `fixed unknown · re-buried … <a>PR</a> <a>SonarQube</a> <a>Receipt</a>`.
   Missing per spec §3: the epitaph (the model line), and the `npm run exhume <short-sha>` footer link. The test file (`test/integration/lrucache-delete.js`) is in the receipt but is not shown. Wanted posters (§4) are missing "last seen" (fix date) and "reward: one test that fails when it returns".
   Fix: lines 58 and 69.

10. **design gap** – the masthead and sections don't follow the spec.
    Now: `Target: unknown · Run id: live3-20261220-121709.log`. The run id includes a `.log` extension (`logPath.split('/').pop()`, line 80). The "repo plus target" is `unknown`. Section titles differ from the mock: `Tally`, `Graveyard`, `WANTED`, `Turned away` against `The tally`, `The graveyard`, `At large`, `Turned away at the gate`. The Tally is one line of text, not four tombstone counters (spec §2). The "Still digging: 0" and "Turned away: 69" labels are fine but not tombstones.
    Fix: line 80-81. Strip `.log`, and pass `repoDir`/`ghRepo` for the Target. Match the headings and counter markup to the mock.

11. **design gap** – the "What broke overnight" section is thin and may mislead.
    Now: `Profile switches: none.` `Refill failures: none.` `Stop reason: queue_empty.`
    It omits the spec §7 items (usage-limit sleeps, timeouts, restarts, resumes). "none" can mean "not logged". Autopsies are shown as `No deaths overnight.` along with an empty table (an empty `<tbody>`), which is the spec's empty state but should hide the table.
    Fix: lines 85-86. Render the table only when there are rows. Name the log events checked, e.g. "no `profile_switch` events in the log".

12. **formatting** – the full 40-char SHA is used where a short SHA works. It is in the headstone heading, poster body, the What-needs-you list, receipt `id` (kept in full, which is fine for the filename), and the obituary (also read aloud by `say`, which reads 40 hex characters).
    Fix: lines 58, 69, 75, 91: use `short()`.

13. **formatting** – dates and time zones. `20 Dec 2026, 5:47 PM IST` is clear. But the receipt's `"buriedTs": "2026-12-20T12:27:09.742Z"` is UTC while the page is IST. That is acceptable but not labelled, and the "0.39 hours" shift is not in hours and minutes. Also, `Shift: … 5:47 PM … – … 6:11 PM` – 0.39 h is about 23 min, which matches.
    Fix: line 80, show `24 min` and the date once.

14. **accessibility** – structure gaps.
    Now: the `<main>` content has no `<header>`/landmarks beyond `main`, no `<section aria-labelledby>` as in the mock, the `<h3>` in headstones is a 40-char hash, and links have the text "PR", "SonarQube", "Receipt", repeated per headstone without context (needs `aria-label` such as "PR #2"). `.poster strong{color:#8b1111}` on `#f3e3c3` is fine. `.skipped{color:#8b949e}` is declared but the class is never used. No JS is used, so it works offline. Relative link `receipts/<sha>.json` resolves correctly beside report.html. The `<html>` has no `<head>`/`<body>` tags (valid HTML, but less clear).
    Fix: line 78-89. Wrap sections as in the mock, and give links descriptive text.

15. **design gap** – the footer is missing the links the spec asks for.
    Now: `Generated by the Undertaker from live3-state. No numbers were typed by hand.`
    Spec §10: add `runs/<id>/` and links to the raw log and the ledger. The claim "No numbers were typed by hand" is fine for the numbers, but the page prints `Tirion calls: 7` from `budget.json` while the spend file says 4 (see 7). Fix: line 89. Also note `stateDir` is printed as a bare name, not a path.

Corrections and decisions on top of the review:
- PR #2 on bomb-rajas/node-semver is MERGED. "What needs you" must list only PRs whose ledger state is not buried. Query `gh pr view <n> --repo <ghRepo> --json state` only when ghRepo is given, and tolerate failure.
- Item 2: in src/workflow.mjs, record the real failure reason on the ledger entry: `exorcist_failed` (Tirion produced no passing verdict), `judge_failed` (there is a verdict and it failed; store `verdict` with the checks object), `tirion_budget` or `usage_limit`. The report shows plain-English labels for these.
- Items 3 and 4: at dig time, store `subject`, `author_date` (ISO) and `fix_date` on the ledger entry (git show -s --format=%s%n%aI <sha>). The report uses them, and falls back to git in repoDir only for old entries. Do NOT edit src/cli.mjs: another job owns it right now. Passing repoDir from cli to the end-of-night report is done later.
- Item 7: the Tirion call count comes from one place, budget.json calls. Show the cap (from the log's start event or the options) next to it.
- Keep the existing exports and CLI flags working. Update test/undertaker.test.mjs with a test per fix. The tests must check: correct examined count from a mixed ledger, at-large reason labels, short SHA + subject, singular/plural grammar, and no 40-char SHA anywhere in the visible text.
- `npm test`, `GRAVEYARD_NO_SAY=1 npm run demo` and `CHAOS_N=10 npm run chaos` must exit 0, and every src file must stay at or above 80% line coverage. No new dependencies. Don't touch docs/, README.md, .ref/ or evidence/. Don't commit. Give a short summary of what's done and what isn't.

File ownership (parallel jobs are running): edit only src/undertaker.mjs, src/workflow.mjs, test/undertaker.test.mjs and tests for workflow ledger fields. Don't touch src/cli.mjs, src/exorcist.mjs, src/judge.mjs, scripts/, hooks/ or package.json.
