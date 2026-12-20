import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, runWithInput } from '../src/exec.mjs';
import { makeFixture } from '../fixtures/make-fixture.mjs';
import { exorcise } from '../src/exorcist.mjs';
import { judge } from '../src/judge.mjs';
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
  return { dir, repoDir, branchDir, zombieDir, patch, result };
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
});

test('try-zombie kills and leaves walking tests without retaining copied files', async (t) => {
  const { branchDir, zombieDir } = await setup(t, 'kill', false);
  const script = join(process.cwd(), 'scripts/try-zombie.mjs');
  const invoke = async (path) => run(process.execPath, [script, path], {
    cwd: branchDir,
    env: { GRAVEYARD_ZOMBIE_DIR: zombieDir, GRAVEYARD_TEST_FILE_CMD: 'node --test {files}' },
  });
  for (const [name, content, expected] of [
    ['killing.test.mjs', "import test from 'node:test'; import assert from 'node:assert/strict'; import { clamp } from '../src/math.mjs'; test('lower clamp', () => assert.equal(clamp(-2, 0, 10), 0));\n", /ZOMBIE: KILLED/],
    ['walking.test.mjs', "import test from 'node:test'; import assert from 'node:assert/strict'; import { clamp } from '../src/math.mjs'; test('upper clamp', () => assert.equal(clamp(12, 0, 10), 10));\n", /ZOMBIE: STILL WALKING/],
  ]) {
    const relativePath = `test/${name}`;
    await writeFile(join(branchDir, relativePath), content);
    const result = await invoke(relativePath);
    assert.match(result.stdout, expected);
    assert.equal(await readFile(join(zombieDir, relativePath)).then(() => true, () => false), false);
  }
});

test('isTestFile recognizes test directories and filename suffixes only', () => {
  for (const path of ['test/a.mjs', 'tests/a.js', '__tests__/x.ts', 'src/a.test.mjs', 'src/a.spec.ts']) assert.equal(isTestFile(path), true);
  for (const path of ['src/test.mjs', 'src/a.mjs']) assert.equal(isTestFile(path), false);
});

test('hook enforces safe shell commands, permits reads, and allows re-editing only untracked tests', async (t) => {
  const { repoDir } = await setup(t);
  const hook = join(process.cwd(), 'hooks/block-non-test-edits.mjs');
  const check = (tool_name, tool_input) => runWithInput(process.execPath, [hook], JSON.stringify({ tool_name, cwd: repoDir, tool_input }), { cwd: repoDir });
  for (const command of ['sed -i src/a.js', 'cat > src/x.js', 'rm test/x.test.js', 'node --test; touch src/a.js', 'node other.mjs']) {
    for (const tool of ['Bash', 'shell', 'exec_command']) assert.equal((await check(tool, { command })).code, 2);
  }
  const tryZombie = `node ${join(process.cwd(), 'scripts/try-zombie.mjs')} test/x.test.js`;
  for (const command of ['node --test test/x.test.js', 'npx tap --no-coverage test/x.js', tryZombie]) {
    for (const tool of ['Bash', 'shell', 'exec_command']) assert.equal((await check(tool, { command })).code, 0);
  }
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
