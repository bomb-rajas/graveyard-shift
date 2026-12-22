import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFixture } from '../fixtures/make-fixture.mjs';
import { refill } from '../src/refill.mjs';
import { night, parseArgs } from '../src/cli.mjs';

test('missing Stryker report includes the last Stryker output', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-refill-failure-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { repoDir } = await makeFixture(join(dir, 'repo'));
  const fake = join(dir, 'failing-stryker.mjs');
  await writeFile(fake, "console.log('stdout cause'); console.error('stderr cause'); process.exitCode = 1;\n");
  const old = process.env.GRAVEYARD_STRYKER_CMD;
  process.env.GRAVEYARD_STRYKER_CMD = fake;
  t.after(() => { if (old === undefined) delete process.env.GRAVEYARD_STRYKER_CMD; else process.env.GRAVEYARD_STRYKER_CMD = old; });
  await assert.rejects(refill({ repoDir, stateDir: join(dir, 'state'), testCmd: 'true', mutate: ['src/**/*.mjs'] }), /stdout cause[\s\S]*stderr cause/);
});

test('max-zombies 0 skips fix commits and proceeds directly to refill', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-zero-zombies-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { repoDir } = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  const oldCwd = process.cwd();
  const oldStryker = process.env.GRAVEYARD_STRYKER_CMD;
  process.env.GRAVEYARD_STRYKER_CMD = join(oldCwd, 'test/helpers/fake-stryker.mjs');
  t.after(() => { process.chdir(oldCwd); if (oldStryker === undefined) delete process.env.GRAVEYARD_STRYKER_CMD; else process.env.GRAVEYARD_STRYKER_CMD = oldStryker; });
  process.chdir(dir);
  const options = parseArgs(['--repo', repoDir, '--test-cmd', 'node --test "test/**/*.test.mjs"', '--test-file-cmd', 'node --test {files}', '--dry-run', '--refill', '--mutate', 'src/**/*.mjs', '--state-dir', stateDir, '--max-zombies', '0']);
  await night(options);
  const files = (await (await import('node:fs/promises')).readdir(join(dir, 'runs'))).filter((file) => file.endsWith('.log'));
  const logs = await readFile(join(dir, 'runs', files[0]), 'utf8');
  assert.equal(options.maxZombies, 0);
  assert.match(logs, /refill_done/);
  assert.match(logs, /zombie_start/);
  assert.match(logs, /subject":"mutant:/);
  assert.doesNotMatch(logs, /"reason":"max_zombies"/);
});
