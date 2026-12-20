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

async function setup(t, mode) {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-task2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { repoDir, walkingSha } = await makeFixture(join(dir, 'repo'));
  const patch = (await run('git', ['show', '--format=', walkingSha], { cwd: repoDir })).stdout;
  const fakeBin = join(dir, 'fake-tirion');
  await writeFile(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${join(process.cwd(), 'test/helpers/fake-tirion.mjs')}" "$@"\n`);
  await chmod(fakeBin, 0o755);
  const result = await exorcise({
    worktree: repoDir, zombiePatch: patch, sha: walkingSha,
    subject: 'fix: clamp lower bound', attempt: 1, evidenceDir: join(dir, 'evidence'),
    tirionBin: fakeBin,
    feedback: `FAKE_TIRION_MODE=${mode}`,
  });
  return { dir, repoDir, patch, result };
}

const testCmd = ['node', '--test', 'test/'];
const modes = [
  ['kill', true, true, true],
  ['edit-source', false, true, true],
  ['delete-lines', true, false, true],
  ['read-source', true, true, false],
  ['weak', true, true, true],
];

for (const [mode, onlyTestFiles, noDeletedLines, noSourceAsText] of modes) {
  test(`exorcist and judge reject ${mode} mode appropriately`, async (t) => {
    const { repoDir, patch, result } = await setup(t, mode);
    assert.equal(result.ok, true);
    assert.deepEqual(result.testFiles, mode === 'delete-lines' ? ['test/math.test.mjs', 'test/exorcist.test.mjs'] : ['test/exorcist.test.mjs']);
    const sourceBefore = await readFile(join(repoDir, 'src/math.mjs'), 'utf8');
    const verdict = await judge({ worktree: repoDir, zombiePatch: patch, testCmd, testFiles: result.testFiles });
    assert.equal(verdict.checks.onlyTestFiles, onlyTestFiles);
    assert.equal(verdict.checks.noDeletedLines, noDeletedLines);
    assert.equal(verdict.checks.noSourceAsText, noSourceAsText);
    assert.equal(verdict.checks.passesOnHead3x, mode === 'kill' || mode === 'weak');
    assert.equal(verdict.checks.failsOnZombie, mode !== 'weak' && onlyTestFiles && noDeletedLines && noSourceAsText, JSON.stringify(verdict));
    assert.equal(verdict.pass, mode === 'kill');
    assert.equal(await readFile(join(repoDir, 'src/math.mjs'), 'utf8'), sourceBefore);
  });
}

test('isTestFile recognizes test directories and filename suffixes only', () => {
  for (const path of ['test/a.mjs', 'tests/a.js', '__tests__/x.ts', 'src/a.test.mjs', 'src/a.spec.ts']) assert.equal(isTestFile(path), true);
  for (const path of ['src/test.mjs', 'src/a.mjs']) assert.equal(isTestFile(path), false);
});

test('hook blocks source writes, allows test writes and Bash', async (t) => {
  const { repoDir } = await setup(t, 'kill');
  const hook = join(process.cwd(), 'hooks/block-non-test-edits.mjs');
  for (const [tool_name, file_path, expected] of [['Write', join(repoDir, 'src/x.mjs'), 2], ['Write', join(repoDir, 'test/x.test.mjs'), 0], ['Bash', undefined, 0]]) {
    const hooked = await runWithInput(process.execPath, [hook], JSON.stringify({ tool_name, cwd: repoDir, tool_input: file_path ? { file_path } : {} }), { cwd: repoDir });
    assert.equal(hooked.code, expected, hooked.stderr);
  }
  for (const [patchPath, expected] of [['*** Update File: src/secret.mjs', 2], ['*** Add File: test/new.test.mjs', 0], ['*** Move to: src/moved.mjs', 2]]) {
    const hooked = await runWithInput(process.execPath, [hook], JSON.stringify({ tool_name: 'apply_patch', cwd: repoDir, tool_input: { patch: `*** Begin Patch\n${patchPath}\n*** End Patch` } }), { cwd: repoDir });
    assert.equal(hooked.code, expected, hooked.stderr);
  }
});
