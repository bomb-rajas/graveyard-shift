import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFixture } from '../fixtures/make-fixture.mjs';
import { parseArgs } from '../src/cli.mjs';

test('CLI parses refill options and SIGINT cancels a running Tirion process', { timeout: 30000 }, async (t) => {
  const parsed = parseArgs(['--repo', '.', '--test-cmd', 'true', '--test-file-cmd', 'true', '--refill', '--mutate', 'src/**/*.mjs,test/**/*.js', '--test-dir', 'test/integration']);
  assert.deepEqual(parsed.mutate, ['src/**/*.mjs', 'test/**/*.js']);
  assert.equal(parsed.testDir, 'test/integration');
  assert.throws(() => parseArgs(['--repo', '.', '--test-cmd', 'true', '--test-file-cmd', 'true', '--max-model-usd', 'wat']), /finite number/);
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-interrupt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { repoDir, walkingSha } = await makeFixture(join(dir, 'repo'));
  void walkingSha;
  const tirion = join(dir, 'tirion');
  await writeFile(tirion, `#!/bin/sh\nexec "${process.execPath}" "${join(process.cwd(), 'test/helpers/fake-tirion.mjs')}" "$@"\n`);
  await chmod(tirion, 0o755);
  const stateDir = join(dir, 'state');
  const child = spawn(process.execPath, [join(process.cwd(), 'src/cli.mjs'), 'night', '--repo', repoDir, '--test-cmd', 'node --test test/', '--test-file-cmd', 'node --test {files}', '--state-dir', stateDir, '--gh-repo', 'fixture/repo'], { cwd: dir, env: { ...process.env, GRAVEYARD_SCRIPTED_MODEL: '1', GRAVEYARD_FAKE_SONAR: '1', GRAVEYARD_GH_BIN: join(process.cwd(), 'scripts/fakes/gh.mjs'), GRAVEYARD_GH_STATE: join(dir, 'gh.json'), GRAVEYARD_GIT_PUSH_CMD: `"${process.execPath}" "${join(process.cwd(), 'scripts/fakes/git-push.mjs')}"`, GRAVEYARD_TIRION_BIN: tirion, TIRION_TEST_SLEEP: '1' }, stdio: 'ignore' });
  const marker = join(stateDir, walkingSha, 'branch', 'test/tirion-started');
  let pid;
  const deadline = Date.now() + 15000;
  while (!pid && Date.now() < deadline) { try { pid = Number(await readFile(marker, 'utf8')); } catch { await new Promise((resolve) => setTimeout(resolve, 100)); } }
  assert.ok(pid, 'fake Tirion started');
  child.kill('SIGINT');
  const code = await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(code, 130);
  const logs = await readdir(join(dir, 'runs'));
  const interruptedLog = logs.filter((name) => name.startsWith('night-interrupted-')).sort().at(-1);
  assert.match(await readFile(join(dir, 'runs', interruptedLog), 'utf8'), /\"event\":\"interrupted\"/);
  let alive = true;
  try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; }
  assert.equal(alive, false, 'Tirion subprocess was killed');
});
