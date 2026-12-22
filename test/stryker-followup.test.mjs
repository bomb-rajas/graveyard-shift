import test from 'node:test';
import assert from 'node:assert/strict';
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFixture } from '../fixtures/make-fixture.mjs';
import { openLedger } from '../src/ledger.mjs';
import { refill } from '../src/refill.mjs';
import { night, parseArgs } from '../src/cli.mjs';

const ROOT = process.cwd();
const LF = String.fromCharCode(10);
const TEST_CMD = `node --test 'test/**/*.test.mjs'`;
const TERMINAL = ['buried', 'at_large', 'skipped'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SURVIVOR_SOURCE = [
  "import { mkdir, writeFile } from 'node:fs/promises';",
  'const config = (await import(`file://${process.argv.at(-1)}`)).default;',
  "const survivor = !config.mutate[0].startsWith('src/second/');",
  "const files = survivor ? { 'src/math.mjs': { mutants: [{ id: 1, mutatorName: 'ArithmeticOperator', location: { start: { line: 2, column: 10 }, end: { line: 2, column: 46 } }, replacement: 'Math.min(max, value)', status: 'Survived' }] } } : {};",
  "await mkdir('reports/mutation', { recursive: true });",
  "await writeFile('reports/mutation/mutation.json', JSON.stringify({ files }));",
].join(LF);

async function setupDir(t, name) {
  const dir = await mkdtemp(join(tmpdir(), name));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// Sets env values (undefined deletes), changes into dir for runs/ output, and restores both afterwards.
async function withEnv(t, dir, values) {
  const saved = {};
  for (const key of Object.keys(values)) saved[key] = process.env[key];
  t.after(() => {
    process.chdir(ROOT);
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
  for (const [key, value] of Object.entries(values)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  process.chdir(dir);
}

async function nightEvents(dir) {
  const names = (await readdir(join(dir, 'runs'))).filter((name) => name.startsWith('night-') && !name.startsWith('night-interrupted-') && name.endsWith('.log')).sort();
  const name = names.at(-1);
  if (!name) return [];
  const text = await readFile(join(dir, 'runs', name), 'utf8');
  return text.trim().split(LF).map((line) => JSON.parse(line));
}

async function startedPids(path) {
  try { return (await readFile(path, 'utf8')).split(LF).filter(Boolean).map(Number); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };

// A live (non-dry) night whose only zombie is a queued mutant, and whose Tirion slot is past the deadline.
async function hoursNight(t, extra) {
  const dir = await setupDir(t, 'graveyard-hours-');
  const survivor = join(dir, 'survivor-stryker.mjs');
  await writeFile(survivor, SURVIVOR_SOURCE);
  const { repoDir } = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  const tirion = join(dir, 'tirion');
  await writeFile(tirion, ['#!/bin/sh', `exec "${process.execPath}" "${join(ROOT, 'test/helpers/fake-tirion.mjs')}" "$@"`, ''].join(LF));
  await chmod(tirion, 0o755);
  await withEnv(t, dir, {
    GRAVEYARD_STRYKER_CMD: survivor, GRAVEYARD_SCRIPTED_MODEL: '1', GRAVEYARD_FAKE_SONAR: '1', GRAVEYARD_NO_SAY: '1',
    GRAVEYARD_GH_BIN: join(ROOT, 'scripts/fakes/gh.mjs'), GRAVEYARD_GH_STATE: join(dir, 'gh-state.json'),
    GRAVEYARD_GIT_PUSH_CMD: `"${process.execPath}" "${join(ROOT, 'scripts/fakes/git-push.mjs')}"`, GRAVEYARD_TIRION_BIN: tirion,
  });
  const queued = await openLedger(join(stateDir, 'ledger.json'));
  await refill({ repoDir, stateDir, testCmd: TEST_CMD, mutate: ['src/**/*.mjs'], ledger: queued, maxMutants: 10 });
  await writeFile(join(stateDir, 'budget.json'), JSON.stringify({ calls: 1, lastCallAt: Date.now() + 55 * 60000 }));
  const args = ['--repo', repoDir, '--test-cmd', TEST_CMD, '--test-file-cmd', 'node --test {files}', '--state-dir', stateDir, '--gh-repo', 'fixture/repo', '--max-zombies', '0', '--hours', '1', '--tirion-pace-minutes', '10', ...extra];
  await night(parseArgs(args));
  return { events: await nightEvents(dir), ledger: await openLedger(join(stateDir, 'ledger.json')) };
}

test('an hours slot keeps refilling the other ranges and leaves the mutant queued', { timeout: 180000 }, async (t) => {
  const { events, ledger } = await hoursNight(t, ['--refill', '--mutate', 'src/**/*.mjs,src/second/**/*.mjs']);
  assert.ok(events.some((e) => e.event === 'refill_done' && e.glob === 'src/second/**/*.mjs'), 'refill continues after an hours stop');
  assert.deepEqual(events.filter((e) => e.event === 'tirion_stopped').map((e) => e.reason), ['hours']);
  assert.deepEqual(events.filter((e) => e.event === 'stop').map((e) => e.reason), ['globs_exhausted']);
  const mutants = ledger.all().filter((entry) => entry.kind === 'mutant');
  assert.equal(mutants.length, 1);
  assert.equal(TERMINAL.includes(mutants[0].state), false, 'the mutant stays queued for the next night');
});

test('an hours slot without refill ends the night with hours and one stop line', { timeout: 180000 }, async (t) => {
  const { events, ledger } = await hoursNight(t, []);
  assert.deepEqual(events.filter((e) => e.event === 'tirion_stopped').map((e) => e.reason), ['hours']);
  assert.deepEqual(events.filter((e) => e.event === 'stop').map((e) => e.reason), ['hours']);
  assert.equal(TERMINAL.includes(ledger.all().find((entry) => entry.kind === 'mutant').state), false);
});

// A dry-run night with refill on, a Stryker that hangs, and a signal sent once startsBeforeSignal attempts have started.
async function signalNight(t, { crashFirst, startsBeforeSignal, signal }) {
  const dir = await setupDir(t, 'graveyard-signal-');
  const { repoDir } = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  const startLog = join(dir, 'starts.log');
  const child = spawn(process.execPath, [join(ROOT, 'src/cli.mjs'), 'night', '--repo', repoDir, '--test-cmd', TEST_CMD, '--test-file-cmd', 'node --test {files}', '--state-dir', stateDir, '--dry-run', '--refill', '--mutate', 'src/**/*.mjs,src/second/**/*.mjs', '--max-zombies', '0'], {
    cwd: dir,
    env: { ...process.env, GRAVEYARD_STRYKER_CMD: join(ROOT, 'test/helpers/hanging-stryker.mjs'), GRAVEYARD_START_LOG: startLog, GRAVEYARD_CRASH_FIRST: crashFirst ? '1' : '0' },
    stdio: 'ignore',
  });
  let exited = false;
  const exit = new Promise((resolve) => child.once('exit', (code) => { exited = true; resolve(code); }));
  t.after(async () => {
    for (const pid of await startedPids(startLog)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    if (!exited) child.kill('SIGKILL');
  });
  const until = Date.now() + 60000;
  while (!exited && (await startedPids(startLog)).length < startsBeforeSignal && Date.now() < until) await sleep(50);
  assert.equal(exited, false, 'night exited before the signal');
  assert.equal((await startedPids(startLog)).length, startsBeforeSignal, 'Stryker attempts started before the signal');
  assert.ok(child.kill(signal));
  const code = await Promise.race([exit, sleep(15000).then(() => { throw new Error('night did not exit after the signal'); })]);
  assert.equal(code, 130);
  await sleep(1500);
  const pids = await startedPids(startLog);
  assert.equal(pids.length, startsBeforeSignal, 'no Stryker attempt starts after the signal');
  for (const pid of pids) assert.equal(alive(pid), false, `Stryker ${pid} is still running`);
  await assert.rejects(access(join(stateDir, 'refill.json')), { code: 'ENOENT' });
  const events = await nightEvents(dir);
  assert.equal(events.filter((e) => e.event === 'refill_skipped' || e.event === 'refill_done').length, 0);
  assert.equal(events.filter((e) => e.event === 'stop').length, 0, 'an interrupted night writes no stop line');
  return events;
}

test('SIGINT during refill attempt 1 starts no second attempt and records no range', { timeout: 60000 }, async (t) => {
  const events = await signalNight(t, { crashFirst: false, startsBeforeSignal: 1, signal: 'SIGINT' });
  assert.equal(events.filter((e) => e.event === 'refill_start' && e.attempt === 2).length, 0);
});

test('SIGTERM during refill attempt 2 starts no new range and logs no failure for the killed run', { timeout: 60000 }, async (t) => {
  const events = await signalNight(t, { crashFirst: true, startsBeforeSignal: 2, signal: 'SIGTERM' });
  assert.equal(events.filter((e) => e.event === 'refill_failed').length, 1, 'only the real crash of attempt 1 is logged');
});

test('a setup error that keeps failing is retried five times, records no range, and stops refilling', { timeout: 60000 }, async (t) => {
  const dir = await setupDir(t, 'graveyard-setup-');
  const { repoDir } = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  const npm = join(dir, 'npm');
  await writeFile(npm, ['#!/bin/sh', 'echo registry down >&2', 'exit 1', ''].join(LF));
  await chmod(npm, 0o755);
  await withEnv(t, dir, { GRAVEYARD_STRYKER_CMD: undefined, PATH: `${dir}:${process.env.PATH}` });
  const options = parseArgs(['--repo', repoDir, '--test-cmd', TEST_CMD, '--test-file-cmd', 'node --test {files}', '--state-dir', stateDir, '--dry-run', '--refill', '--mutate', 'src/**/*.mjs,src/second/**/*.mjs', '--max-zombies', '0']);
  options.setupRetryMs = 0;
  await night(options);
  const events = await nightEvents(dir);
  assert.equal(events.filter((e) => e.event === 'refill_setup_failed').length, 5);
  const unavailable = events.find((e) => e.event === 'refill_unavailable');
  assert.ok(unavailable, 'refill_unavailable is logged');
  assert.match(unavailable.error, /StrykerJS v10 unavailable/);
  assert.equal(events.filter((e) => e.event === 'refill_skipped').length, 0);
  assert.deepEqual(events.filter((e) => e.event === 'stop').map((e) => e.reason), ['refill_unavailable']);
  await assert.rejects(access(join(stateDir, 'refill.json')), { code: 'ENOENT' });
});

test('a restart where every range already failed tonight tries none and says refill_failures', async (t) => {
  const dir = await setupDir(t, 'graveyard-restart-');
  const { repoDir } = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'refill.json'), JSON.stringify({ nextGlob: 2, failed: [{ range: 'src/**/*.mjs', error: 'old' }, { range: 'src/second/**/*.mjs', error: 'old' }] }));
  await withEnv(t, dir, {});
  await night(parseArgs(['--repo', repoDir, '--test-cmd', TEST_CMD, '--test-file-cmd', 'node --test {files}', '--state-dir', stateDir, '--dry-run', '--refill', '--mutate', 'src/**/*.mjs,src/second/**/*.mjs', '--max-zombies', '0']));
  const events = await nightEvents(dir);
  assert.equal(events.filter((e) => e.event === 'refill_start').length, 0);
  assert.deepEqual(events.filter((e) => e.event === 'stop').map((e) => e.reason), ['refill_failures']);
});

test('a refill.json that is not valid JSON stops the night before any zombie, naming the file, and is not overwritten', async (t) => {
  const dir = await setupDir(t, 'graveyard-corrupt-refill-');
  const { repoDir } = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { recursive: true });
  const refillPath = join(stateDir, 'refill.json');
  await writeFile(refillPath, '{"nextGlob": 1,');
  await withEnv(t, dir, {});
  const options = parseArgs(['--repo', repoDir, '--test-cmd', TEST_CMD, '--test-file-cmd', 'node --test {files}', '--state-dir', stateDir, '--dry-run', '--refill', '--mutate', 'src/**/*.mjs', '--max-zombies', '0']);
  await assert.rejects(night(options), (error) => error.message.includes(refillPath));
  assert.equal(await readFile(refillPath, 'utf8'), '{"nextGlob": 1,');
});
