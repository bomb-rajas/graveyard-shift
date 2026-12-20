import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../src/exec.mjs';
import { openLedger } from '../src/ledger.mjs';
import { digZombie, isSourceFile, listFixCommits } from '../src/gravedigger.mjs';
import { examine } from '../src/examiner.mjs';
import { makeFixture } from '../fixtures/make-fixture.mjs';

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('fixture walking fix is dug and the reverse patch leaves tests passing', async (t) => {
  const dir = await sandbox(t);
  const { repoDir, walkingSha } = await makeFixture(join(dir, 'fixture'));
  const dug = await digZombie(repoDir, walkingSha, join(dir, 'work'));
  assert.equal(dug.status, 'dug');
  const result = await examine(dug.worktree, ['node', '--test', 'test/']);
  assert.equal(result.walking, true);
  assert.equal(result.code, 0);
  assert.ok(result.logTail.length <= 4000);
});

test('protected fix is dug but existing tests fail against its reverse patch', async (t) => {
  const dir = await sandbox(t);
  const { repoDir, protectedSha } = await makeFixture(join(dir, 'fixture'));
  const dug = await digZombie(repoDir, protectedSha, join(dir, 'work'));
  assert.equal(dug.status, 'dug');
  const result = await examine(dug.worktree, ['node', '--test', 'test/']);
  assert.equal(result.walking, false);
  assert.notEqual(result.code, 0);
});

test('only source-touching fix commits are listed, excluding docs-only changes', async (t) => {
  const dir = await sandbox(t);
  const { repoDir, walkingSha, protectedSha, docsSha } = await makeFixture(join(dir, 'fixture'));
  const commits = await listFixCommits(repoDir);
  const shas = commits.map(({ sha }) => sha);
  assert.ok(shas.includes(walkingSha));
  assert.ok(shas.includes(protectedSha));
  assert.ok(!shas.includes(docsSha));
});

test('reverse patch conflict returns skipped and removes its worktree', async (t) => {
  const dir = await sandbox(t);
  const { repoDir, walkingSha } = await makeFixture(join(dir, 'fixture'));
  const rewrite = await run('git', ['-C', repoDir, 'show', '-s', '--format=%s', 'HEAD']);
  assert.equal(rewrite.code, 0);
  await run('git', ['-C', repoDir, 'config', 'user.name', 'Fixture']);
  await run('git', ['-C', repoDir, 'config', 'user.email', 'fixture@example.test']);
  const source = await readFile(join(repoDir, 'src/math.mjs'), 'utf8');
  await (await import('node:fs/promises')).writeFile(join(repoDir, 'src/math.mjs'), source.replace('return Math.min(max, Math.max(min, value));', 'return value;'));
  await run('git', ['-C', repoDir, 'add', 'src/math.mjs']);
  await run('git', ['-C', repoDir, 'commit', '-m', 'fix: rewrite clamp implementation']);
  const work = join(dir, 'work');
  const result = await digZombie(repoDir, walkingSha, work);
  assert.deepEqual(result, { status: 'skipped', reason: 'conflict' });
  await assert.rejects(readFile(join(work, walkingSha, 'src/math.mjs')));
});

test('examiner times out a hanging test command', async (t) => {
  const dir = await sandbox(t);
  const result = await examine(dir, [process.execPath, '-e', 'setInterval(()=>{},1000)'], { timeoutMs: 500 });
  assert.equal(result.walking, false);
  assert.equal(result.timedOut, true);
});

test('exec timeout reports timedOut and captures output', async () => {
  const result = await run(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(()=>{},1000)'], { timeoutMs: 500 });
  assert.equal(result.timedOut, true);
  assert.equal(result.stdout, 'ready');
});

test('ledger persists merged updates, history transitions, and rejects invalid states', async (t) => {
  const dir = await sandbox(t);
  const path = join(dir, 'ledger.json');
  const ledger = await openLedger(path);
  await ledger.set('abc', { state: 'dug', subject: 'fix: sample' });
  await ledger.set('abc', { state: 'examined' });
  await ledger.set('abc', { note: 'kept' });
  const reopened = await openLedger(path);
  assert.equal(reopened.get('abc').note, 'kept');
  assert.equal(reopened.get('abc').subject, 'fix: sample');
  assert.deepEqual(reopened.get('abc').history.map((entry) => entry.state), ['dug', 'examined']);
  assert.equal(reopened.all().length, 1);
  await assert.rejects(reopened.set('abc', { state: 'haunted' }), /state/i);
});

test('isSourceFile excludes non-source paths and accepts source files', () => {
  for (const path of ['src/math.mjs', 'lib/a.js', 'app.py']) assert.equal(isSourceFile(path), true, path);
  for (const path of ['test/math.test.mjs', 'tests/a.js', '__tests__/a.js', 'src/a.spec.ts', 'docs/guide.md', 'config.json', '.github/workflows/ci.yml']) {
    assert.equal(isSourceFile(path), false, path);
  }
});
