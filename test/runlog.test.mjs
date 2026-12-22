import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRunLog } from '../src/runlog.mjs';

test('run log appends timestamped JSON events without rewriting prior lines', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-runlog-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'night.log');
  const log = await openRunLog(path);
  await log('dug', { sha: 'one' });
  await log('buried', { sha: 'two' });
  const lines = (await readFile(path, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines.map(({ event, sha }) => [event, sha]), [['dug', 'one'], ['buried', 'two']]);
  assert.ok(lines.every(({ ts }) => !Number.isNaN(Date.parse(ts))));
});

 test('workflow judges and records fixture zombies with scripted dependencies', async (t) => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { makeFixture } = await import('../fixtures/make-fixture.mjs');
  const { runZombie } = await import('../src/workflow.mjs');
  const { openLedger } = await import('../src/ledger.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-workflow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = await makeFixture(join(dir, 'repo'));
  const ledger = await openLedger(join(dir, 'ledger.json'));
  const deps = { repoDir: fixture.repoDir, stateDir: join(dir, '.work'), ledger, dryRun: true,
    testCmd: 'node --test "test/**/*.test.mjs"', testFileCmd: 'node --test {files}', buildCmd: '',
    classify: async () => true, runLog: async () => {},
    exorcist: async () => ({ ok: false, testFiles: [] }) };
  const result = await runZombie(fixture.protectedSha, deps);
  assert.equal(result.state, 'skipped');
  assert.equal(result.reason, 'not_walking');
  await assert.doesNotReject(() => readFile(ledger.get(fixture.protectedSha).patch));
 });

test('workflow only publishes judge-approved fixture tests and persists the PR through merge', async (t) => {
  const { makeFixture } = await import('../fixtures/make-fixture.mjs');
  const { runZombie } = await import('../src/workflow.mjs');
  const { openLedger } = await import('../src/ledger.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-publish-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'work'); const stateFile = join(dir, 'gh-state.json');
  const oldState = process.env.GRAVEYARD_GH_STATE; const oldPush = process.env.GRAVEYARD_GIT_PUSH_CMD;
  process.env.GRAVEYARD_GH_STATE = stateFile;
  process.env.GRAVEYARD_GIT_PUSH_CMD = `"${process.execPath}" "${join(process.cwd(), 'scripts/fakes/git-push.mjs')}"`;
  t.after(() => { if (oldState === undefined) delete process.env.GRAVEYARD_GH_STATE; else process.env.GRAVEYARD_GH_STATE = oldState; if (oldPush === undefined) delete process.env.GRAVEYARD_GIT_PUSH_CMD; else process.env.GRAVEYARD_GIT_PUSH_CMD = oldPush; });
  const ledger = await openLedger(join(stateDir, 'ledger.json'));
  let gateCalls = 0;
  const result = await runZombie(fixture.walkingSha, { repoDir: fixture.repoDir, stateDir, ledger, commit: { sha: fixture.walkingSha, subject: 'fix: clamp lower bound' }, testCmd: 'node --test "test/**/*.test.mjs"', testFileCmd: 'node --test {files}', classify: async () => true, runLog: async () => {}, ghRepo: 'fixture/repo', ghBin: join(process.cwd(), 'scripts/fakes/gh.mjs'), waitGate: async () => (++gateCalls === 1 ? { status: 'ERROR', conditions: [{ metricKey: 'coverage', status: 'ERROR' }] } : { status: 'OK', conditions: [] }), exorcist: async ({ branchDir, attempt }) => { const testPath = `test/killing-${attempt}.test.mjs`; await writeFile(join(branchDir, testPath), "import test from 'node:test'; import assert from 'node:assert/strict'; import { clamp } from '../src/math.mjs'; test('lower clamp', () => assert.equal(clamp(-2, 0, 10), 0));"); return { ok: true, testFiles: [testPath] }; } });
  assert.equal(result.state, 'buried');
  assert.equal(gateCalls, 2);
  assert.equal(ledger.get(fixture.walkingSha).pr.number, 1);
});
