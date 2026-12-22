# Task: replace two slow regexes in one test file

Edit only `test/node-test-args.test.mjs`. Do not touch any other file. Do not commit.

`SHELL_DIR_RE` and `ARRAY_DIR_RE` backtrack badly: 2,000 repeats of `['--test',` take 17 seconds. Remove both and write `hasBareTestDirArg(source)` with plain token checks:

- Look at each line of `source` that contains `--test`.
- Split the line into tokens on whitespace, quotes, backticks, commas and square brackets (one simple character class with `+`, no nested quantifiers).
- Return true if a token after the `--test` token is exactly `test`, `test/`, `./test` or `./test/`.
- Known limit: an argument array spread over several lines is not detected. Say so in one short comment.

Keep every existing assertion. Add:
- `./test/` in shell form and in array form returns true.
- A quoted flag before the directory, `['node', '--test', '--test-reporter=dot', 'test/']`, returns true.
- 20,000 repeats of `['--test',` return false. No timing assertion.
Build the bad strings by concatenation, as the file already does.

Finish: run `node --test test/node-test-args.test.mjs`; it must pass. Report the result.
