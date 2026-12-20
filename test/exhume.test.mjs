import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFixture } from '../fixtures/make-fixture.mjs';
import { exhume } from '../src/exhume.mjs';
import { run } from '../src/exec.mjs';

test('exhume replays a fix and cleans worktrees; detects a non-discriminating test', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'exhume-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const { repoDir, walkingSha } = await makeFixture(join(temp, 'repo'));
  const testFile = join(repoDir, 'test/math.test.mjs');
  await writeFile(testFile, "import test from 'node:test'; import assert from 'node:assert/strict'; import { clamp } from '../src/math.mjs'; test('lower clamp', () => assert.equal(clamp(-1, 0, 10), 0));\n");
  assert.equal((await run('git', ['-C', repoDir, 'add', 'test/math.test.mjs'])).code, 0);
  assert.equal((await run('git', ['-C', repoDir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'test replay'])).code, 0);
  const receiptDir = join(repoDir, 'runs', 'run1', 'receipts');
  await mkdir(receiptDir, { recursive: true });
  const patch = (await run('git', ['-C', repoDir, 'diff', walkingSha, `${walkingSha}^`])).stdout;
  const patchPath = join(repoDir, 'zombie.patch');
  await writeFile(patchPath, patch);
  const receipt = { id: walkingSha, subject: 'fix: clamp lower bound', kind: 'fix', testFiles: ['test/math.test.mjs'], patchPath, buriedTs: '2024-01-01' };
  await writeFile(join(receiptDir, `${walkingSha}.json`), JSON.stringify(receipt));
  const replay = await exhume({ sha: walkingSha.slice(0, 7), repoDir, receiptsDir: join(repoDir, 'runs', 'run1', 'receipts'), testFileCmd: 'node {files}' });
  assert.equal(replay.verdict, 'REPLAYED');
  assert.notEqual(replay.red.code, 0);
  assert.equal(replay.green.code, 0);
  const mismatch = await exhume({ sha: walkingSha, repoDir, receiptsDir: join(repoDir, 'runs'), testFileCmd: 'node -e "process.exit(0)" {files}' });
  assert.equal(mismatch.verdict, 'MISMATCH');
  assert.deepEqual((await run('git', ['-C', repoDir, 'worktree', 'list', '--porcelain'])).stdout.split('\n').filter((line) => line.startsWith('worktree ')).length, 1);
});

test('exhume rejects malformed sha and traversal paths', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'exhume-invalid-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const { repoDir, walkingSha } = await makeFixture(join(temp, 'repo'));
  await assert.rejects(exhume({ sha: 'bad!', repoDir, testFileCmd: 'true {files}' }), /sha/);
  const dir = join(repoDir, 'runs', 'r', 'receipts');
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await writeFile(join(repoDir, 'src/math.mjs'), '');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${walkingSha}.json`), JSON.stringify({ id: walkingSha, kind: 'fix', testFiles: ['test/../../src/math.mjs'], patchPath: 'none' }));
  await assert.rejects(exhume({ sha: walkingSha.slice(0, 7), repoDir, receiptsDir: join(repoDir, 'runs', 'r', 'receipts'), testFileCmd: 'true {files}' }), /unsafe/);
});
