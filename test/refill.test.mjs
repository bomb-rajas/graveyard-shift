import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFixture } from '../fixtures/make-fixture.mjs';
import { openLedger } from '../src/ledger.mjs';
import { refill } from '../src/refill.mjs';
import { runZombie } from '../src/workflow.mjs';

test('refill queues surviving fixture mutants once and mutant workflow buries with fakes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-refill-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { repoDir } = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  const ledger = await openLedger(join(stateDir, 'ledger.json'));
  const old = process.env.GRAVEYARD_STRYKER_CMD;
  process.env.GRAVEYARD_STRYKER_CMD = join(process.cwd(), 'test/helpers/fake-stryker.mjs');
  t.after(() => { if (old === undefined) delete process.env.GRAVEYARD_STRYKER_CMD; else process.env.GRAVEYARD_STRYKER_CMD = old; });
  const first = await refill({ repoDir, stateDir, testCmd: 'node --test test/', mutate: ['src/**/*.mjs'], ledger, maxMutants: 10 });
  assert.equal(first.survivors, 2);
  assert.equal(first.queued, 2);
  assert.equal(ledger.all().filter((entry) => entry.kind === 'mutant').length, 2);
  const mutant = ledger.all().find((entry) => entry.kind === 'mutant');
  assert.match(await readFile(mutant.patch, 'utf8'), /^diff --git/m);
  const again = await refill({ repoDir, stateDir, testCmd: 'node --test test/', mutate: ['src/**/*.mjs'], ledger, maxMutants: 10 });
  assert.equal(again.queued, 0);
  const branchDir = join(stateDir, mutant.id, 'branch');
  const oldGh = process.env.GRAVEYARD_GH_STATE; const oldPush = process.env.GRAVEYARD_GIT_PUSH_CMD;
  process.env.GRAVEYARD_GH_STATE = join(dir, 'gh-state.json');
  process.env.GRAVEYARD_GIT_PUSH_CMD = `\"${process.execPath}\" \"${join(process.cwd(), 'scripts/fakes/git-push.mjs')}\"`;
  t.after(() => { if (oldGh === undefined) delete process.env.GRAVEYARD_GH_STATE; else process.env.GRAVEYARD_GH_STATE = oldGh; if (oldPush === undefined) delete process.env.GRAVEYARD_GIT_PUSH_CMD; else process.env.GRAVEYARD_GIT_PUSH_CMD = oldPush; });
  const result = await runZombie(mutant.id, { repoDir, stateDir, ledger, testCmd: 'node --test test/', testFileCmd: 'node --test {files}', classify: async () => { throw new Error('mutant must bypass classify'); }, dryRun: false, ghRepo: 'fixture/repo', ghBin: join(process.cwd(), 'scripts/fakes/gh.mjs'), exorcist: async ({ branchDir: branch }) => {
    await import('node:fs/promises').then(({ writeFile }) => writeFile(join(branch, 'test/mutant-kill.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { clamp } from '../src/math.mjs'; test('kills mutant', () => assert.equal(clamp(-2, 0, 10), 0));\n"));
    return { ok: true, testFiles: ['test/mutant-kill.test.mjs'] };
  }, waitGate: async () => ({ status: 'OK', conditions: [] }), runLog: async () => {} });
  assert.equal(result.state, 'buried');
  assert.ok(await readFile(join(branchDir, 'test/mutant-kill.test.mjs'), 'utf8'));
});
