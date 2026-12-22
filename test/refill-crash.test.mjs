import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFixture } from '../fixtures/make-fixture.mjs';
import { night, parseArgs, splitRanges } from '../src/cli.mjs';
import { run } from '../src/exec.mjs';
import { writeReport } from '../src/undertaker.mjs';

const ENV_KEYS = ['GRAVEYARD_STRYKER_CMD', 'GRAVEYARD_CRASH_MATCH', 'GRAVEYARD_HANG_MATCH', 'GRAVEYARD_WORKER_PIDS', 'GRAVEYARD_NO_SAY'];
const TEST_CMD = 'node --test "test/**/*.test.mjs"';
const THREE = 'src/math.mjs:1-100,src/math.mjs:101-200,src/math.mjs:201-300';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function workerPids(dir) {
  const text = await readFile(join(dir, 'worker-pids.txt'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map(Number);
}

async function assertWorkersGone(dir) {
  const pids = await workerPids(dir);
  assert.ok(pids.length > 0, 'the crashing range must have started a grandchild');
  for (let i = 0; i < 30 && pids.some(alive); i += 1) await pause(100);
  assert.deepEqual(pids.filter(alive), []);
}

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-crash-'));
  const oldCwd = process.cwd();
  const old = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  t.after(async () => {
    for (const pid of await workerPids(dir)) { try { process.kill(-pid, 'SIGKILL'); } catch {} try { process.kill(pid, 'SIGKILL'); } catch {} }
    process.chdir(oldCwd);
    for (const key of ENV_KEYS) { if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key]; }
    await rm(dir, { recursive: true, force: true });
  });
  const { repoDir } = await makeFixture(join(dir, 'repo'));
  process.env.GRAVEYARD_STRYKER_CMD = join(oldCwd, 'test/helpers/crashing-stryker.mjs');
  process.env.GRAVEYARD_WORKER_PIDS = join(dir, 'worker-pids.txt');
  process.env.GRAVEYARD_NO_SAY = '1';
  process.env.GRAVEYARD_CRASH_MATCH = '';
  process.env.GRAVEYARD_HANG_MATCH = '';
  process.chdir(dir);
  return { dir, repoDir, stateDir: join(dir, 'state') };
}

function nightOptions({ repoDir, stateDir, tag, mutate, extra = [] }) {
  return parseArgs(['--repo', repoDir, '--test-cmd', TEST_CMD, '--test-file-cmd', 'node --test {files}', '--dry-run', '--refill', '--mutate', mutate, '--state-dir', stateDir, '--tag', tag, ...extra]);
}

async function events(dir, tag) {
  const file = (await readdir(join(dir, 'runs'))).find((name) => name.startsWith(`${tag}-`) && name.endsWith('.log'));
  return (await readFile(join(dir, 'runs', file), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

const stops = (list) => list.filter((event) => event.event === 'stop');

async function readState(stateDir) {
  try { return JSON.parse(await readFile(join(stateDir, 'refill.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}

test('splitRanges cuts entries longer than 100 lines and leaves others alone', () => {
  assert.deepEqual(splitRanges(['a.js:150-350']), ['a.js:150-249', 'a.js:250-349', 'a.js:350-350']);
  assert.deepEqual(splitRanges(['a.js:1-100']), ['a.js:1-100']);
  assert.deepEqual(splitRanges(['a.js:1-101']), ['a.js:1-100', 'a.js:101-101']);
  assert.deepEqual(splitRanges(['a.js']), ['a.js']);
});

test('run() without killGroupOnExit waits for output and returns the exit code', async () => {
  const result = await run(process.execPath, ['-e', "console.log('plain')"]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout.trim(), 'plain');
});

test('killGroupOnExit returns once the child exits and kills a grandchild that holds stdout', async () => {
  const script = "const { spawn } = require('node:child_process'); const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' }); worker.unref(); console.log(worker.pid);";
  const started = Date.now();
  const result = await run(process.execPath, ['-e', script], { killGroupOnExit: true, timeoutMs: 20000 });
  assert.ok(Date.now() - started < 10000, 'run() must not wait for the grandchild');
  assert.equal(result.code, 0);
  assert.equal(result.timedOut, false);
  const pid = Number(result.stdout.trim());
  for (let i = 0; i < 30 && alive(pid); i += 1) await pause(100);
  assert.equal(alive(pid), false);
});

test('killGroupOnExit ignores EPERM when the group holds only exited processes', async (t) => {
  const realKill = process.kill;
  const refused = [];
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid < 0 && signal === 'SIGKILL') {
      refused.push(pid);
      const error = new Error('kill EPERM');
      error.code = 'EPERM';
      throw error;
    }
    return realKill.call(process, pid, signal);
  });
  const result = await run(process.execPath, ['-e', 'process.exit(0)'], { killGroupOnExit: true, timeoutMs: 20000 });
  assert.equal(result.code, 0);
  assert.equal(refused.length, 1);
});

test('a crashing refill range is skipped, the others run, and its grandchild dies', async (t) => {
  const { dir, repoDir, stateDir } = await setup(t);
  process.env.GRAVEYARD_CRASH_MATCH = ':1-100';
  await night(nightOptions({ repoDir, stateDir, tag: 'skip', mutate: THREE, extra: ['--max-zombies', '0'] }));
  const log = await events(dir, 'skip');
  const skipped = log.find((event) => event.event === 'refill_skipped');
  assert.equal(skipped.range, 'src/math.mjs:1-100');
  assert.match(skipped.error, /heap out of memory|did not produce a readable mutation report/);
  assert.equal(log.filter((event) => event.event === 'refill_done').length, 2);
  assert.ok(log.some((event) => event.event === 'refill_done' && event.queued === 1));
  assert.match(JSON.stringify(log), /"subject":"mutant:/);
  assert.equal(stops(log).length, 1);
  assert.equal(stops(log)[0].reason, 'globs_exhausted');
  assert.equal(stops(log)[0].failed_ranges, 1);
  const state = await readState(stateDir);
  assert.deepEqual(state.failed.map((item) => item.range), ['src/math.mjs:1-100']);
  assert.equal(state.nextGlob, 3);
  await assertWorkersGone(dir);
});

test('when every refill range crashes the night ends with refill_failures', async (t) => {
  const { dir, repoDir, stateDir } = await setup(t);
  process.env.GRAVEYARD_CRASH_MATCH = 'src/math.mjs';
  await night(nightOptions({ repoDir, stateDir, tag: 'allfail', mutate: 'src/math.mjs:1-100,src/math.mjs:101-200', extra: ['--max-zombies', '0'] }));
  const log = await events(dir, 'allfail');
  assert.equal(log.filter((event) => event.event === 'refill_skipped').length, 2);
  assert.equal(stops(log).length, 1);
  assert.equal(stops(log)[0].reason, 'refill_failures');
  assert.equal(stops(log)[0].failed_ranges, 2);
  await assertWorkersGone(dir);
});

test('a restarted night does not run a range that already failed', async (t) => {
  const { dir, repoDir, stateDir } = await setup(t);
  process.env.GRAVEYARD_CRASH_MATCH = ':1-100';
  await night(nightOptions({ repoDir, stateDir, tag: 'first', mutate: THREE, extra: ['--max-zombies', '0'] }));
  const before = await workerPids(dir);
  await night(nightOptions({ repoDir, stateDir, tag: 'second', mutate: THREE, extra: ['--max-zombies', '0'] }));
  const second = await events(dir, 'second');
  assert.equal(second.filter((event) => event.event === 'refill_start').length, 0);
  assert.equal((await workerPids(dir)).length, before.length);
});

test('a range cut short by the deadline is not recorded and the next night runs it', async (t) => {
  const { dir, repoDir, stateDir } = await setup(t);
  process.env.GRAVEYARD_HANG_MATCH = ':1-100';
  await night(nightOptions({ repoDir, stateDir, tag: 'cut', mutate: 'src/math.mjs:1-100,src/math.mjs:101-200', extra: ['--max-zombies', '0', '--hours', '0.0005'] }));
  const cut = await events(dir, 'cut');
  assert.equal(stops(cut)[0].reason, 'hours');
  assert.equal(cut.some((event) => event.event === 'refill_skipped'), false);
  const state = await readState(stateDir);
  assert.equal(state.failed?.length ?? 0, 0);
  assert.equal(state.nextGlob ?? 0, 0);
  process.env.GRAVEYARD_HANG_MATCH = '';
  await night(nightOptions({ repoDir, stateDir, tag: 'next', mutate: 'src/math.mjs:1-100,src/math.mjs:101-200', extra: ['--max-zombies', '0'] }));
  const next = await events(dir, 'next');
  assert.ok(next.some((event) => event.event === 'refill_done' && event.glob === 'src/math.mjs:1-100'));
  assert.equal(stops(next).length, 1);
  assert.equal(stops(next)[0].reason, 'globs_exhausted');
});

test('a call cap with refill still going logs tirion_stopped once and stop once', async (t) => {
  const { dir, repoDir, stateDir } = await setup(t);
  await night(nightOptions({ repoDir, stateDir, tag: 'cap', mutate: 'src/math.mjs', extra: ['--max-tirion-calls', '0'] }));
  const log = await events(dir, 'cap');
  const stopped = log.filter((event) => event.event === 'tirion_stopped');
  assert.equal(stopped.length, 1);
  assert.equal(stopped[0].reason, 'tirion_budget_spent');
  assert.equal(stops(log).length, 1);
  assert.equal(stops(log)[0].reason, 'globs_exhausted');
});

test('the morning report names old and new stop reasons and lists skipped ranges', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'undertaker-crash-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const outDir = join(root, 'out');
  const logPath = join(root, 'night.log');
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'ledger.json'), '{}');
  await writeFile(join(stateDir, 'refill.json'), JSON.stringify({ nextGlob: 2, failed: [{ range: 'classes/semver.js:150-249', error: 'heap out of memory' }] }));
  const lines = [{ event: 'zombie_start' }, { event: 'refill_skipped', range: 'classes/semver.js:150-249', error: 'heap out of memory' }, { event: 'stop', reason: 'max_tirion_calls', failed_ranges: 1 }];
  await writeFile(logPath, lines.map((event) => JSON.stringify({ ts: '2026-01-01T00:00:00Z', ...event })).join('\n') + '\n');
  process.env.GRAVEYARD_NO_SAY = '1';
  const result = await writeReport({ stateDir, logPath, outDir });
  const html = await readFile(result.reportPath, 'utf8');
  assert.match(html, /Tirion call cap spent/);
  assert.match(html, /classes\/semver\.js:150-249/);
});

test('the morning report lists only tonight\'s skipped ranges and names refill_unavailable', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'undertaker-tonight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'ledger.json'), '{}');
  await writeFile(join(stateDir, 'refill.json'), JSON.stringify({ nextGlob: 2, failed: [{ range: 'old/range.js:1-100', error: 'last week' }] }));
  const logPath = join(root, 'night.log');
  const lines = [{ event: 'refill_skipped', range: 'new/range.js:1-100', error: 'tonight' }, { event: 'stop', reason: 'refill_unavailable' }];
  await writeFile(logPath, lines.map((event) => JSON.stringify({ ts: '2026-01-01T00:00:00Z', ...event })).join('\n') + '\n');
  process.env.GRAVEYARD_NO_SAY = '1';
  const result = await writeReport({ stateDir, logPath, outDir: join(root, 'out') });
  const html = await readFile(result.reportPath, 'utf8');
  assert.match(html, /new\/range\.js:1-100/);
  assert.doesNotMatch(html, /old\/range\.js/);
  assert.match(html, /refill setup kept failing/);
});
