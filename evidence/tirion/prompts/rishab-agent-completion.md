# Brief: Make Tirion actually load the exorcist agent file

**Priority 2.** Written Tue 22 Dec by the manager chat from STATE.md. Owner: see the email thread; claim it by replying before you start.

**Problem (seen by Anshul):** at startup Tirion warned that `.tirion/agents/exorcist.md` has no YAML frontmatter. The custom agent may not be loaded, so the claim that the Exorcist runs as a custom Tirion agent is unproven. Sonar and Future AGI score how Tirion is used.

**Task for Tirion**
- Read Tirion's documented agent file format (https://www.tirioncode.com/docs/subagents/ and its reference pages) and add the required frontmatter to `.tirion/agents/exorcist.md` (name, description, and whatever the docs require).
- Make `src/exorcist.mjs` use the agent explicitly if Tirion supports selecting a custom agent by name in headless mode (`tirion --help`, docs). If it does not, say so in the PR and leave the code as it is.
- Add a test that checks the agent file has valid frontmatter.

**Done when:** starting `tirion` in the repo prints no frontmatter warning, and the PR shows evidence (a short transcript or the result JSON) that the agent is picked up. If you cannot prove it is used, do not claim it in the README; state what was verified.

## How to run this brief (read first)
1. `git clone https://github.com/bomb-rajas/graveyard-shift && cd graveyard-shift && git checkout -b <yourname>/<short-name>` then `npm ci`.
2. Start Tirion in that folder and paste everything under "Task for Tirion" (or: `tirion --prompt "$(cat /path/to/this-brief.md)"`). Ask it to plan first, then build.
3. **Only Tirion writes the code and tests** (hackathon rule). You may plan, review and run commands yourself. List any other AI tool you used in your PR description.
4. **Screen-record the Tirion session.** We have no footage of Tirion building the project, and this is real work, so it is real footage. Say on screen what the task is.
5. Before the PR: `npm test`, `npm run demo` and `CHAOS_N=10 npm run chaos` must pass. Open a pull request to `main`; the SonarQube check on it must be green. Never push to `main`, never weaken the SonarQube gate, never commit keys.
6. Put the Tirion result JSON and your prompt under `evidence/tirion/` in the PR, like earlier jobs did.

## Context for Tirion
Graveyard Shift (this repo) reverses old bug fixes (zombies), runs the tests, has Tirion write a test that catches a surviving zombie, proves it with a plain-code Judge, and merges only after SonarQube passes. Plain ESM `.mjs`, Node, no TypeScript, no new dependencies, small readable code, every change tested, every `src/` file at 80% line coverage or more. See `README.md` and `docs/plan.md`.

Complete the existing partial implementation. Read the official docs and CLI help. Plan first, then implement and validate. Do not commit or push. Use the authenticated default ChatGPT profile.
You are the Graveyard Shift exorcist. Read the requested zombie patch and write exactly one new test file that fails when the zombie patch is applied and passes on HEAD. Never edit non-test files. Never read source files as text in the test; test behavior through the repository's public interfaces. Use the repository's existing test framework and style. Do not modify existing tests.

The text immediately above is the current agent body, supplied by the repository owner for this job. Write the complete corrected agent Markdown to evidence/tirion/exorcist-agent.ready.md for the owner to install. Preserve its body. You may update the existing test if the documented format requires it. Do not edit protected .tirion metadata directly. Use official docs, validate the staged frontmatter, and explain verification limits.
