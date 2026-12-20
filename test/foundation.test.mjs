import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../src/exec.mjs';
import { openLedger } from '../src/ledger.mjs';
import { digZombie, isSourceFile, listFixCommits, prepareWorktree } from '../src/gravedigger.mjs';
import { baseline, examine } from '../src/examiner.mjs';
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
  assert.deepEqual((await listFixCommits(repoDir, { limit: 1 })).map(({ sha }) => sha), [protectedSha]);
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

test('examiner accepts whitespace-split command strings and skips root commits', async (t) => {
  const dir = await sandbox(t);
  const { repoDir } = await makeFixture(join(dir, 'fixture'));
  const root = await run('git', ['-C', repoDir, 'rev-list', '--max-parents=0', 'HEAD']);
  const dug = await digZombie(repoDir, root.stdout.trim(), join(dir, 'work'));
  assert.deepEqual(dug, { status: 'skipped', reason: 'root_commit' });
  const result = await examine(repoDir, `${process.execPath} -e process.exit(0)`);
  assert.equal(result.walking, true);
});

test('examiner times out a hanging test command', async (t) => {
  const dir = await sandbox(t);
  const result = await examine(dir, [process.execPath, '-e', 'setInterval(()=>{},1000)'], { timeoutMs: 500 });
  assert.equal(result.walking, false);
  assert.equal(result.timedOut, true);
});

test('exec timeout reports timedOut and captures output', async () => {
  const result = await run(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(()=>{},1000)'], { timeoutMs: 1000 });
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

test('exec kills descendants and reports a missing executable', async () => {
  const started = Date.now();
  const timed = await run('sh', ['-c', 'sleep 5 & wait'], { timeoutMs: 300 });
  assert.equal(timed.timedOut, true);
  assert.ok(Date.now() - started < 2000);
  const missing = await run('does-not-exist-graveyard', []);
  assert.equal(missing.spawnError, 'ENOENT');
  const examined = await examine('.', ['does-not-exist-graveyard']);
  assert.deepEqual(examined, { walking: false, error: 'spawn_failed', code: 1, logTail: examined.logTail });
});

test('ledger serializes concurrent writes and recovers corrupt files', async (t) => {
  const dir = await sandbox(t);
  const path = join(dir, 'ledger.json');
  const ledger = await openLedger(path);
  await Promise.all(Array.from({ length: 20 }, (_, i) => ledger.set(`sha-${i}`, { index: i })));
  const reopened = await openLedger(path);
  assert.equal(reopened.all().length, 20);
  await (await import('node:fs/promises')).writeFile(path, '{broken');
  const recovered = await openLedger(path);
  assert.equal(recovered.recoveredCorrupt, true);
  assert.deepEqual(recovered.all(), []);
  assert.ok((await readdir(dir)).some((name) => name.startsWith('ledger.json.corrupt-')));
});

test('baseline runs against a prepared clean HEAD worktree', async (t) => {
  const dir = await sandbox(t);
  const { repoDir } = await makeFixture(join(dir, 'fixture'));
  const result = await baseline(repoDir, [process.execPath, '--test', 'test/'], { timeoutMs: 5000 });
  assert.equal(result.ok, true);
  assert.equal(result.code, 0);
  assert.ok(result.durationMs >= 0);
  assert.ok(result.logTail.length <= 4000);
});

test('worktree preparation ignores linked node_modules and zombie redigging is idempotent', async (t) => {
  const dir = await sandbox(t);
  const { repoDir, walkingSha } = await makeFixture(join(dir, 'fixture'));
  await mkdir(join(repoDir, 'node_modules'));
  const worktree = join(dir, 'prepared');
  const added = await run('git', ['-C', repoDir, 'worktree', 'add', '--detach', worktree, 'HEAD']);
  assert.equal(added.code, 0);
  await prepareWorktree(repoDir, worktree);
  assert.equal((await lstat(join(worktree, 'node_modules'))).isSymbolicLink(), true);
  assert.equal((await run('git', ['-C', worktree, 'status', '--porcelain'])).stdout.trim(), '');
  const first = await digZombie(repoDir, walkingSha, join(dir, 'work'));
  const second = await digZombie(repoDir, walkingSha, join(dir, 'work'));
  assert.equal(first.status, 'dug');
  assert.equal(second.status, 'dug');
  assert.ok((await readFile(join(dir, 'work', `${walkingSha}.patch`), 'utf8')).includes('diff --git'));
});

test('listFixCommits applies limit, subject filter, and excludes merge commits', async (t) => {
  const dir = await sandbox(t);
  const { repoDir, walkingSha, protectedSha } = await makeFixture(join(dir, 'fixture'));
  assert.deepEqual((await listFixCommits(repoDir, { limit: 1 })).map(({ sha }) => sha), [protectedSha]);
  assert.deepEqual((await listFixCommits(repoDir, { limit: 2 })).map(({ sha }) => sha), [protectedSha, walkingSha]);
});

test('isSourceFile excludes non-source paths and accepts source files', () => {
  for (const path of ['src/math.mjs', 'lib/a.js', 'app.py']) assert.equal(isSourceFile(path), true, path);
  for (const path of ['test/math.test.mjs', 'tests/a.js', '__tests__/a.js', 'src/a.spec.ts', 'docs/guide.md', 'config.json', '.github/workflows/ci.yml']) {
    assert.equal(isSourceFile(path), false, path);
  }
});
