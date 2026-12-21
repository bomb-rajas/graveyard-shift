import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, runWithInput } from '../src/exec.mjs';
import { makeFixture } from '../fixtures/make-fixture.mjs';
import { exorcise } from '../src/exorcist.mjs';
import { judge } from '../src/judge.mjs';
import { openLedger } from '../src/ledger.mjs';
import { runZombie } from '../src/workflow.mjs';
import { isTestFile } from '../src/paths.mjs';

async function setup(t, mode = 'kill', runExorcist = true) {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-task2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { repoDir, walkingSha } = await makeFixture(join(dir, 'repo'));
  const patch = (await run('git', ['show', '--format=', walkingSha], { cwd: repoDir })).stdout;
  const branchDir = join(dir, 'branch');
  const zombieDir = join(dir, 'zombie');
  for (const path of [branchDir, zombieDir]) assert.equal((await run('git', ['worktree', 'add', '--detach', path, 'HEAD'], { cwd: repoDir })).code, 0);
  await writeFile(join(dir, 'patch'), patch);
  assert.equal((await run('git', ['apply', '-R', join(dir, 'patch')], { cwd: zombieDir })).code, 0);
  const fakeBin = join(dir, 'fake-tirion');
  await writeFile(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${join(process.cwd(), 'test/helpers/fake-tirion.mjs')}" "$@"\n`);
  await chmod(fakeBin, 0o755);
  const result = runExorcist ? await exorcise({ branchDir, zombieDir, sha: walkingSha, patch, testCmd: ['node', '--test'], testFileCmd: 'node --test {files}', attempt: 1, evidenceDir: join(dir, 'evidence'), tirionBin: fakeBin, feedback: `FAKE_TIRION_MODE=${mode}` }) : null;
  return { dir, repoDir, branchDir, zombieDir, patch, result, walkingSha, fakeBin };
}

const testCmd = ['node', '--test'];

test('judge rejects vacuous tests and syntax errors', async (t) => {
  for (const [name, content, reason] of [
    ['vacuous', "import test from 'node:test'; import assert from 'node:assert/strict'; test('nothing', () => assert.ok(true));\n", 'failsOnZombie'],
    ['syntax', "import test from 'node:test'; test('broken', () => {\n", 'passesOnHead3x'],
  ]) {
    const { branchDir, zombieDir } = await setup(t, 'kill', false);
    await writeFile(join(branchDir, `test/${name}.test.mjs`), content);
    const verdict = await judge({ branchDir, zombieDir, testCmd, timeoutMs: 3000 });
    assert.equal(verdict.checks[reason], false, JSON.stringify(verdict));
    assert.equal(await readFile(join(zombieDir, `test/${name}.test.mjs`)).then(() => true, () => false), false);
  }
});

test('judge requires new tests and rejects non-test and modified files', async (t) => {
  const { branchDir, zombieDir } = await setup(t, 'kill', false);
  await writeFile(join(branchDir, 'src/new.js'), 'export {};\n');
  const verdict = await judge({ branchDir, zombieDir, testCmd });
  assert.equal(verdict.pass, false);
  assert.equal(verdict.checks.onlyTestFiles, false);
  assert.equal(verdict.checks.hasNewTests, false);
});

test('judge rejects modified existing tests and source-to-test renames', async (t) => {
  const modified = await setup(t, 'kill', false);
  const existing = join(modified.branchDir, 'test/math.test.mjs');
  await writeFile(existing, `${await readFile(existing, 'utf8')}\n// changed\n`);
  assert.equal((await judge({ branchDir: modified.branchDir, zombieDir: modified.zombieDir, testCmd })).checks.onlyTestFiles, false);
  const renamed = await setup(t, 'kill', false);
  assert.equal((await run('git', ['mv', 'src/math.mjs', 'test/renamed.test.mjs'], { cwd: renamed.branchDir })).code, 0);
  const verdict = await judge({ branchDir: renamed.branchDir, zombieDir: renamed.zombieDir, testCmd });
  assert.equal(verdict.checks.onlyTestFiles, false);
});

test('judge restricts new tests to configured test dir', async (t) => {
  const { branchDir, zombieDir } = await setup(t, 'kill', false);
  await writeFile(join(branchDir, 'test/outside.test.mjs'), "import test from 'node:test'; test('outside', () => {});\\n");
  const verdict = await judge({ branchDir, zombieDir, testCmd, testDir: 'test/integration' });
  assert.equal(verdict.checks.hasNewTests, false);
});

test('judge copies only new test files and removes copies for safe reruns', async (t) => {
  const { branchDir, zombieDir } = await setup(t);
  const file = join(branchDir, 'test/lower.test.mjs');
  await writeFile(join(zombieDir, 'test/lower.test.mjs'), 'left by an interrupted judge');
  await writeFile(file, "import test from 'node:test'; import assert from 'node:assert/strict'; import { clamp } from '../src/math.mjs'; test('lower', () => assert.equal(clamp(-2, 0, 10), 0));\n");
  const verdict = await judge({ branchDir, zombieDir, testCmd, timeoutMs: 5000 });
  assert.equal(verdict.pass, true, JSON.stringify(verdict));
  assert.equal(await readFile(join(zombieDir, 'test/lower.test.mjs')).then(() => true, () => false), false);
});

test('exorcise accepts the flat Tirion result-json contract', async (t) => {
  const fixture = JSON.parse(await readFile(join(process.cwd(), 'test/fixtures/tirion-result.json'), 'utf8'));
  assert.equal(fixture.exit_code, 0);
  assert.equal(fixture.exit_classification, 'success');
  assert.equal(fixture.final_text, 'Added `test/integration/x.js` …');
  assert.equal(Object.hasOwn(fixture, 'result'), false);
  const { result } = await setup(t);
  assert.equal(result.ok, true);
  assert.match(result.final_text, /Added test\/exorcist\.test\.mjs/);
  assert.deepEqual(result.testFiles, ['test/exorcist.test.mjs']);
  const weak = await setup(t, 'weak');
  assert.equal(weak.result.ok, false);
  assert.equal(weak.result.usageLimit, false);
});

test('possible equivalence only saves a call for unchanged successful mutants and retains at_large', async (t) => {
  for (const [mode, kind, expectedCalls, reason] of [
    ['equivalent', 'mutant', 1, 'possible_equivalent'],
    ['equivalent', 'commit', 2, 'exorcist_failed'],
    ['equivalent-failure', 'mutant', 2, 'exorcist_failed'],
    ['equivalent-tool-failure', 'mutant', 2, 'exorcist_failed'],
    ['equivalent-unclear', 'mutant', 2, 'exorcist_failed'],
    ['equivalent-edit', 'mutant', 2, 'exorcist_failed'],
    ['equivalent-test', 'mutant', 2, 'judge_failed'],
    ['equivalent-limit', 'mutant', 1, 'usage_limit'],
  ]) {
    await t.test(`${kind}: ${mode}`, async (t) => {
      const { dir, repoDir, zombieDir, walkingSha, fakeBin } = await setup(t, 'kill', false);
      const stateDir = join(dir, 'state');
      const ledgerPath = join(stateDir, 'ledger.json');
      const ledger = await openLedger(ledgerPath);
      const sha = kind === 'mutant' ? 'fixture-mutant' : walkingSha;
      const patchPath = join(dir, 'mutant.patch');
      await writeFile(patchPath, (await run('git', ['diff', 'HEAD'], { cwd: zombieDir })).stdout);
      await ledger.set(sha, { state: 'examined', kind, patch: patchPath });
      let calls = 0;
      let budget = 2;
      const deps = { repoDir, stateDir, ledger, testCmd, testFileCmd: 'node --test {files}', classify: async () => true,
        consumeTirionCall: async () => { if (!budget) return false; budget--; calls++; return true; },
        exorcist: (args) => exorcise({ ...args, evidenceDir: join(dir, 'evidence'), tirionBin: fakeBin, feedback: `FAKE_TIRION_MODE=${mode}` }),
        dryRun: false, coroner: async () => 'cause: fixture stop; decision: skip',
      };
      if (mode === 'equivalent-test') {
        // Deliberately fail HEAD: the marker must not bypass the Judge or its retry.
        deps.exorcist = async (args) => {
          const result = await exorcise({ ...args, evidenceDir: join(dir, 'evidence'), tirionBin: fakeBin, feedback: 'FAKE_TIRION_MODE=equivalent-test' });
          await writeFile(join(args.branchDir, 'test/exorcist.test.mjs'), "import test from 'node:test'; test('fails', () => { throw new Error('fixture'); });\n");
          return result;
        };
      }
      const result = await runZombie(sha, deps);
      const expected = expectedCalls;
      assert.equal(calls, expected);
      assert.equal(budget, 2 - expected);
      if (mode === 'equivalent-limit') {
        assert.equal(result.stopTirion, 'usage_limit');
        assert.equal(ledger.get(sha).state, 'examined');
      } else {
        assert.equal(result.state, 'at_large');
        assert.equal(result.reason, reason);
        const retained = await openLedger(ledgerPath);
        assert.equal(retained.get(sha).state, 'at_large');
        await runZombie(sha, deps);
        assert.equal(calls, expected);
      }
    });
  }
});

test('try-zombie kills and leaves walking tests without retaining copied files', async (t) => {
  const { branchDir, zombieDir } = await setup(t, 'kill', false);
  const script = join(process.cwd(), 'scripts/try-zombie.mjs');
  const invoke = async (...args) => run(process.execPath, [script, ...args], {
    cwd: branchDir,
    env: { GRAVEYARD_ZOMBIE_DIR: zombieDir, GRAVEYARD_TEST_FILE_CMD: 'node --test {files}' },
  });
  for (const [name, content, expected] of [
    ['killing.test.mjs', "import test from 'node:test'; import assert from 'node:assert/strict'; import { clamp } from '../src/math.mjs'; test('lower clamp', () => assert.equal(clamp(-2, 0, 10), 0));\n", /ZOMBIE: KILLED/],
  ]) {
    const relativePath = `test/${name}`;
    await writeFile(join(branchDir, relativePath), content);
    const result = await invoke();
    assert.match(result.stdout, expected);
    assert.equal(await readFile(join(zombieDir, relativePath)).then(() => true, () => false), false);
  }
  for (const [name, content, expected] of [
    ['walking.test.mjs', "import test from 'node:test'; import assert from 'node:assert/strict'; import { clamp } from '../src/math.mjs'; test('upper clamp', () => assert.equal(clamp(12, 0, 10), 10));\n", /ZOMBIE: STILL WALKING/],
  ]) {
    await writeFile(join(branchDir, `test/${name}`), content);
    const result = await invoke();
    assert.match(result.stdout, expected);
  }
  await writeFile(join(branchDir, 'test/broken.test.mjs'), "import test from 'node:does-not-exist';\n");
  const broken = await invoke();
  assert.match(broken.stdout, /ZOMBIE: BROKEN TEST/);
  const nestedPath = 'test/nested/leftover.test.mjs';
  await (await import('node:fs/promises')).mkdir(join(zombieDir, 'test/nested'), { recursive: true });
  await writeFile(join(zombieDir, nestedPath), 'stale untracked copy');
  await (await import('node:fs/promises')).mkdir(join(branchDir, 'test/nested'), { recursive: true });
  await writeFile(join(branchDir, nestedPath), "import test from 'node:test'; test('ok', () => {});\n");
  const recovered = await invoke();
  assert.match(recovered.stdout, /ZOMBIE: STILL WALKING/);
  await assert.rejects(readFile(join(zombieDir, nestedPath)));
  const freshPath = 'test/new/deep/fresh.test.mjs';
  await (await import('node:fs/promises')).mkdir(join(branchDir, 'test/new/deep'), { recursive: true });
  await writeFile(join(branchDir, freshPath), "import test from 'node:test'; test('ok', () => {});\n");
  await invoke(freshPath);
  await assert.rejects((await import('node:fs/promises')).readdir(join(zombieDir, 'test/new/deep')));
  const bannedPath = 'test/banned.test.mjs';
  await writeFile(join(branchDir, bannedPath), "import { readFile } from 'node:fs';\n");
  const banned = await invoke();
  assert.equal(banned.code, 2);
  assert.match(banned.stderr, /banned API/);
  const outside = join((await setup(t, 'kill', false)).dir, 'outside');
  await (await import('node:fs/promises')).mkdir(outside, { recursive: true });
  const escapedPath = 'test/link/escape.test.mjs';
  await (await import('node:fs/promises')).mkdir(join(branchDir, 'test/link'), { recursive: true });
  await (await import('node:fs/promises')).mkdir(join(zombieDir, 'test'), { recursive: true });
  await (await import('node:fs/promises')).symlink(outside, join(zombieDir, 'test/link'));
  await writeFile(join(branchDir, escapedPath), "import test from 'node:test'; test('ok', () => {});\n");
  const escaped = await invoke();
  assert.equal(escaped.code, 2);
  assert.match(escaped.stderr, /banned API/);
  assert.equal((await (await import('node:fs/promises')).readdir(outside)).length, 0);
  const injection = await invoke('test/bad.test.mjs');
  assert.equal(injection.code, 2);
  const extraArgument = await invoke('test/killing.test.mjs');
  assert.equal(extraArgument.code, 2);
  const empty = await setup(t, 'kill', false);
  const noTests = await run(process.execPath, [script], { cwd: empty.branchDir, env: { GRAVEYARD_ZOMBIE_DIR: empty.zombieDir, GRAVEYARD_TEST_FILE_CMD: 'node --test {files}' } });
  assert.equal(noTests.code, 2);
});

test('isTestFile recognizes test directories and filename suffixes only', () => {
  for (const path of ['test/a.mjs', 'tests/a.js', '__tests__/x.ts', 'src/a.test.mjs', 'src/a.spec.ts']) assert.equal(isTestFile(path), true);
  for (const path of ['src/test.mjs', 'src/a.mjs']) assert.equal(isTestFile(path), false);
});

test('hook enforces safe shell commands, permits reads, and allows re-editing only untracked tests', async (t) => {
  const { repoDir } = await setup(t);
  const hook = join(process.cwd(), 'hooks/block-non-test-edits.mjs');
  const check = (tool_name, tool_input) => runWithInput(process.execPath, [hook], JSON.stringify({ tool_name, cwd: repoDir, tool_input }), { cwd: repoDir });
  for (const command of ['sed -i src/a.js', 'sed -n 1,10p;1e touch src/a.js', 'sed -n -e1e src/a.js', 'sed -n --expression=1e src/a.js', 'sed -n 1p -f script.sed src/a.js', 'cat > src/x.js', 'rm test/x.test.js', 'node --test; touch src/a.js', 'node other.mjs', 'rg --pre touch src/a.js', 'rg --pre=touch src/a.js', 'find . -exec touch src/a.js \\;', 'find . -execdir touch src/a.js \\;', 'find . -ok touch src/a.js \\;', 'find . -delete', 'find . -fprint-out', 'find . -fls out', 'git diff --output=src/x.js', 'git diff --output src/x.js', 'git diff --ext-diff']) {
    for (const tool of ['Bash', 'shell', 'exec_command']) assert.equal((await check(tool, { command })).code, 2, command);
  }
  const tryZombie = `node ${join(process.cwd(), 'scripts/try-zombie.mjs')}`;
  for (const command of ['node --test test/x.test.js', 'npx tap --no-coverage test/x.js', 'sed -n 1,10p src/a.js', 'rg -n TODO src', 'find . -name x.js', 'git diff --stat', tryZombie]) {
    for (const tool of ['Bash', 'shell', 'exec_command']) assert.equal((await check(tool, { command })).code, 0, command);
  }
  const tryZombieWithArg = `${tryZombie} test/x.test.js`;
  for (const tool of ['Bash', 'shell', 'exec_command']) assert.equal((await check(tool, { command: tryZombieWithArg })).code, 2, tryZombieWithArg);
  for (const tool of ['read_slice', 'read', 'grep', 'glob', 'list', 'ls', 'view', 'task_output', 'read_tool_output']) {
    assert.equal((await check(tool, { path: 'classes/range.js' })).code, 0, tool);
  }
  for (const path of ['../outside/test/x.js', 'test/math.test.mjs', 'src/a.js']) assert.equal((await check('Write', { path })).code, 2);
  assert.equal((await check('Write', { edits: [{ path: 'test/x.test.js' }] })).code, 0);
  await writeFile(join(repoDir, 'test/x.test.js'), 'test file');
  assert.equal((await check('Edit', { path: 'test/x.test.js' })).code, 0);
  assert.equal((await check('apply_patch', { patch: '*** Begin Patch\\n*** Update File: test/math.test.mjs\\n*** End Patch', path: 'test/math.test.mjs' })).code, 2);
  assert.equal((await check('mystery_writer', { path: 'test/new.js' })).code, 2);
});
