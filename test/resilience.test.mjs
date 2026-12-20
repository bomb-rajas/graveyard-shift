import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFixture } from '../fixtures/make-fixture.mjs';
import { openLedger } from '../src/ledger.mjs';
import { coronerDecision, runZombie, switchBackProfile } from '../src/workflow.mjs';

 test('model budget persists exhaustion and logs it only once while classification defaults to behaviour fix', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-budget-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state'); const ledger = await openLedger(join(stateDir, 'ledger.json'));
  const events = [];
  const deps = { repoDir: fixture.repoDir, stateDir, ledger, commit: { sha: fixture.walkingSha, subject: 'fix: clamp lower bound' }, testCmd: 'node --test test/', testFileCmd: 'node --test {files}', dryRun: true, maxModelUsd: 0, runLog: async (event) => events.push(event) };
  await runZombie(fixture.walkingSha, deps);
  await runZombie(fixture.protectedSha, { ...deps, commit: { sha: fixture.protectedSha, subject: 'fix: protected' } });
  const spend = JSON.parse(await readFile(join(stateDir, 'spend.json'), 'utf8'));
  assert.equal(spend.exhaustedLogged, true);
  assert.equal(events.filter((event) => event === 'budget_exhausted').length, 1);
  assert.equal(ledger.get(fixture.walkingSha).state, 'examined');
  assert.match(await coronerDecision({ stateDir, maxModelUsd: 0, runLog: async (event) => events.push(event) }, { step: 'judge', attempt: 1, error: 'failed' }), /decision: retry/);
  assert.equal(events.filter((event) => event === 'budget_exhausted').length, 1);
});

test('usage-limit profile state is shared with the zombie workflow retries', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-profile-share-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = await makeFixture(join(dir, 'repo'));
  const profileState = { profileArgs: [], profileSwitchedAt: 0, now: Date.now };
  const seen = [];
  const stateDir = join(dir, 'state');
  const ledger = await openLedger(join(stateDir, 'ledger.json'));
  let attempt = 0;
  await runZombie(fixture.walkingSha, { repoDir: fixture.repoDir, stateDir, ledger, profileState, testCmd: 'node --test test/', testFileCmd: 'node --test {files}', classify: async () => true, runLog: async () => {}, exorcist: async ({ profileArgs }) => {
    seen.push([...profileArgs]);
    attempt += 1;
    return { ok: false, usageLimit: attempt === 1, errorText: 'retry' };
  } });
  assert.deepEqual(seen[0], []);
  assert.deepEqual(seen[1], ['--build-provider-profile', 'claude-plan', '--build-base-model', 'sonnet']);
  assert.deepEqual(profileState.profileArgs, seen[1]);
});

test('usage-limit profile switches back after the injectable 60 minute clock expires', async () => {
  let now = 1000;
  const events = [];
  const deps = { profileArgs: ['--build-provider-profile', 'claude-plan', '--build-base-model', 'sonnet'], defaultProfileArgs: ['--build-provider-profile', 'default'], profileSwitchedAt: now, now: () => now, runLog: async (event, data) => events.push({ event, data }) };
  assert.equal(await switchBackProfile(deps, 'sha', 'exorcise'), false);
  now += 60 * 60 * 1000;
  assert.equal(await switchBackProfile(deps, 'sha', 'exorcise'), true);
  assert.deepEqual(deps.profileArgs, ['--build-provider-profile', 'default']);
  assert.deepEqual(events[0], { event: 'profile_switch', data: { sha: 'sha', step: 'exorcise', from: 'claude-plan', to: 'default', reason: 'usage_limit_reset' } });
});
