import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
    testCmd: 'node --test test/', testFileCmd: 'node --test {files}', buildCmd: '',
    classify: async () => true, runLog: async () => {},
    exorcist: async () => ({ ok: false, testFiles: [] }) };
  const result = await runZombie(fixture.protectedSha, deps);
  assert.equal(result.state, 'skipped');
  assert.equal(result.reason, 'not_walking');
 });
