# Task: give the exorcist agent file valid frontmatter

Work in this repository only. Plain ESM `.mjs`, `node:test`, no new dependencies. Smallest change that fully works.

## Problem
`.tirion/agents/exorcist.md` has no YAML frontmatter, so Tirion warns about it at startup and does not register the agent. The documented format is YAML frontmatter between two `---` lines, then the instructions as the Markdown body. `name` and `description` are required. `name` starts with a lowercase ASCII letter and continues with lowercase letters, digits, `-` or `_`. Custom agents are read-only unless they declare `capabilities`; the known values are `edit` and `shell`.

## Change
1. `.tirion/agents/exorcist.md`: add frontmatter with
   - `name: exorcist`
   - a one-line `description` saying it writes one regression test that passes on HEAD and fails when the zombie patch is applied
   - `capabilities: [edit, shell]`, because it writes a test file and runs the tests
   Keep the existing instructions word for word as the body.
2. Add `test/agent-file.test.mjs`. It reads the file and asserts: it starts with a `---` line and has a closing `---` line; `name` equals `exorcist` and matches the documented pattern; `description` is not empty; `capabilities` contains only `edit` and `shell`, and both; the body after the frontmatter is not empty. No YAML library: these are simple one-line `key: value` fields. Also assert that the same check rejects the old form of the file, plain text with no frontmatter.

Do not change `src/exorcist.mjs`: headless Tirion has no option that selects a custom agent. Do not change the README. Do not touch `runs/` or `evidence/`.

## Finish
Run `node --test test/agent-file.test.mjs`; it must pass. Do not commit. Report the files you changed.
