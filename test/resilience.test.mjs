import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFixture } from '../fixtures/make-fixture.mjs';
import { openLedger } from '../src/ledger.mjs';
import { coronerDecision, runZombie } from '../src/workflow.mjs';

 test('model budget persists exhaustion and logs it only once while classification defaults to behaviour fix', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-budget-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state'); const ledger = await openLedger(join(stateDir, 'ledger.json'));
  const events = [];
  const deps = { repoDir: fixture.repoDir, stateDir, ledger, commit: { sha: fixture.walkingSha, subject: 'fix: clamp lower bound' }, testCmd: 'node --test "test/**/*.test.mjs"', testFileCmd: 'node --test {files}', dryRun: true, maxModelUsd: 0, runLog: async (event) => events.push(event) };
  await runZombie(fixture.walkingSha, deps);
  await runZombie(fixture.protectedSha, { ...deps, commit: { sha: fixture.protectedSha, subject: 'fix: protected' } });
  const spend = JSON.parse(await readFile(join(stateDir, 'spend.json'), 'utf8'));
  assert.equal(spend.exhaustedLogged, true);
  assert.equal(events.filter((event) => event === 'budget_exhausted').length, 1);
  assert.equal(ledger.get(fixture.walkingSha).state, 'examined');
  assert.match(await coronerDecision({ stateDir, maxModelUsd: 0, runLog: async (event) => events.push(event) }, { step: 'judge', attempt: 1, error: 'failed' }), /decision: retry/);
  assert.equal(events.filter((event) => event === 'budget_exhausted').length, 1);
});

test('usage limit logs and preserves ledger state without retrying Tirion', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-profile-share-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = await makeFixture(join(dir, 'repo'));
  const seen = [];
  const stateDir = join(dir, 'state');
  const ledger = await openLedger(join(stateDir, 'ledger.json'));
  const events = [];
  let stateBeforeLimit;
  await runZombie(fixture.walkingSha, { repoDir: fixture.repoDir, stateDir, ledger, testCmd: 'node --test "test/**/*.test.mjs"', testFileCmd: 'node --test {files}', classify: async () => true, runLog: async (event, data) => events.push({ event, data }), exorcist: async () => { stateBeforeLimit = ledger.get(fixture.walkingSha).state; return { ok: false, usageLimit: true, errorText: 'limit' }; } });
  assert.equal(stateBeforeLimit, 'exorcising');
  assert.equal(ledger.get(fixture.walkingSha).state, 'examined');
  assert.equal(events.filter(({ event }) => event === 'usage_limit').length, 1);
});

