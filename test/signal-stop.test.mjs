import test from 'node:test';
import assert from 'node:assert/strict';
import { access, chmod, readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { makeFixture } from '../fixtures/make-fixture.mjs';
import { night, parseArgs } from '../src/cli.mjs';
import { killAll, run } from '../src/exec.mjs';
import { openLedger } from '../src/ledger.mjs';
import { refill } from '../src/refill.mjs';
import { createTirionPacer, readBudget } from '../src/pace.mjs';
import { runZombie } from '../src/workflow.mjs';
import { ROOT, LF, TERMINAL, TEST_CMD, SURVIVOR_SOURCE, sleep, alive, startedPids, setupDir, withEnv, fakeBin, nightEvents, fixtureZombie, killing, passing, slotsOf, okGate } from './helpers/night.mjs';

const COUNTING_STRYKER = [
  "import { appendFile, mkdir, writeFile } from 'node:fs/promises';",
  "await appendFile(process.env.STRYKER_RUNS, 'run' + String.fromCharCode(10));",
  "await mkdir('reports/mutation', { recursive: true });",
  "await writeFile('reports/mutation/mutation.json', JSON.stringify({ files: {} }));",
].join(LF);

// The pacer's wait is cut short by the signal: the slot is never released.
test('an aborted pacer wait returns interrupted, leaves budget.json alone and logs no slot', async (t) => {
  const dir = await setupDir(t, 'graveyard-pace-wait-');
  const budgetPath = join(dir, 'budget.json');
  await writeFile(budgetPath, JSON.stringify({ calls: 1, lastCallAt: Date.now() }));
  const before = await readFile(budgetPath, 'utf8');
  const logs = [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 100);
  t.after(() => clearTimeout(timer));
  const pacer = createTirionPacer({ budgetPath, maxCalls: 30, paceMs: 60000, runLog: async (event, data) => logs.push({ event, ...data }), signal: controller.signal });
  const started = Date.now();
  assert.equal(await pacer('abc'), 'interrupted');
  assert.ok(Date.now() - started < 5000, 'the wait ends promptly after the signal');
  assert.equal(await readFile(budgetPath, 'utf8'), before);
  assert.equal(logs.some((entry) => entry.event === 'tirion_slot_open'), false);
  assert.equal(logs.some((entry) => entry.event === 'tirion_slot_wait'), true, 'the pacer was waiting when the abort arrived');
});

test('an aborted pacer with pacing off returns interrupted and writes nothing', async (t) => {
  const dir = await setupDir(t, 'graveyard-pace-off-');
  const budgetPath = join(dir, 'budget.json');
  const controller = new AbortController();
  controller.abort();
  const logs = [];
  const pacer = createTirionPacer({ budgetPath, maxCalls: 30, paceMs: 0, runLog: async (event, data) => logs.push({ event, ...data }), signal: controller.signal });
  assert.equal(await pacer('abc'), 'interrupted');
  await assert.rejects(readFile(budgetPath, 'utf8'), { code: 'ENOENT' });
  assert.equal(logs.some((entry) => entry.event === 'tirion_slot_open'), false);
});

test('an unaborted pacer with pacing off still releases a slot', async (t) => {
  const dir = await setupDir(t, 'graveyard-pace-free-');
  const budgetPath = join(dir, 'budget.json');
  const pacer = createTirionPacer({ budgetPath, maxCalls: 30, paceMs: 0, signal: new AbortController().signal });
  assert.equal(await pacer('abc'), true);
  assert.equal((await readBudget(budgetPath)).calls, 1);
});

// A refill whose npx download fails records nothing: the failure is a setup error.
test('a failing Stryker download records no range', { timeout: 120000 }, async (t) => {
  const dir = await setupDir(t, 'graveyard-download-');
  const { repoDir } = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  const bin = await fakeBin(dir, { npm: 'exit 0', npx: 'echo "download failed" >&2; exit 1' });
  await withEnv(t, dir, { GRAVEYARD_STRYKER_CMD: undefined, PATH: `${bin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}` });
  const error = await refill({ repoDir, stateDir, testCmd: TEST_CMD, mutate: ['src/**/*.mjs'], maxMutants: 1 }).then(() => null, (caught) => caught);
  assert.ok(error, 'refill rejects');
  assert.equal(error.setup, true);
  assert.match(error.message, /download failed/);
  await assert.rejects(readFile(join(stateDir, 'refill.json'), 'utf8'), { code: 'ENOENT' });
});

// The scratch worktree step is retried alone: Stryker runs once and the refill fails as a setup error that ends in refill_unavailable.
test('a failing scratch worktree step retries without running Stryker again', { timeout: 120000 }, async (t) => {
  const dir = await setupDir(t, 'graveyard-worktree-');
  const { repoDir } = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  const stryker = join(dir, 'counting-stryker.mjs');
  await writeFile(stryker, COUNTING_STRYKER);
  const runsLog = join(dir, 'stryker-runs.log');
  const realGit = (await run('sh', ['-c', 'command -v git'])).stdout.trim();
  const bin = await fakeBin(dir, { git: `case "$*" in *stryker-scratch*) echo "fake add failure" >&2; exit 1;; esac${LF}exec "${realGit}" "$@"` });
  await withEnv(t, dir, { GRAVEYARD_STRYKER_CMD: stryker, STRYKER_RUNS: runsLog, PATH: `${bin}:${process.env.PATH}` });
  const error = await refill({ repoDir, stateDir, testCmd: TEST_CMD, mutate: ['src/**/*.mjs'], maxMutants: 1 }).then(() => null, (caught) => caught);
  assert.ok(error, 'refill rejects');
  assert.equal(error.ranStryker, true);
  assert.equal(error.setup, true);
  assert.equal((await readFile(runsLog, 'utf8')).trim().split(LF).length, 1, 'Stryker ran once');
});

// Next slot past the deadline, then refill's setup fails: the one stop line names refill, not hours.
test('next slot past the deadline plus failing setup logs refill_unavailable in one stop line', { timeout: 180000 }, async (t) => {
  const dir = await setupDir(t, 'graveyard-stop-reason-');
  const survivor = join(dir, 'survivor-stryker.mjs');
  await writeFile(survivor, SURVIVOR_SOURCE);
  const { repoDir } = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  const failing = await fakeBin(dir, { npm: 'echo "registry down" >&2; exit 1' });
  await withEnv(t, dir, { PATH: `${failing}:${process.env.PATH}`, GRAVEYARD_STRYKER_CMD: survivor, GRAVEYARD_SCRIPTED_MODEL: '1', GRAVEYARD_FAKE_SONAR: '1', GRAVEYARD_NO_SAY: '1', GRAVEYARD_GH_BIN: join(ROOT, 'scripts/fakes/gh.mjs'), GRAVEYARD_GH_STATE: join(dir, 'gh-state.json'), GRAVEYARD_GIT_PUSH_CMD: `"${process.execPath}" "${join(ROOT, 'scripts/fakes/git-push.mjs')}"` });
  // Queue one mutant with the working fake Stryker, then make the night's Stryker setup fail.
  await refill({ repoDir, stateDir, testCmd: TEST_CMD, mutate: ['src/**/*.mjs'], ledger: await openLedger(join(stateDir, 'ledger.json')), maxMutants: 10 });
  delete process.env.GRAVEYARD_STRYKER_CMD;
  await writeFile(join(stateDir, 'budget.json'), JSON.stringify({ calls: 1, lastCallAt: Date.now() + 55 * 60000 }));
  const options = parseArgs(['--repo', repoDir, '--test-cmd', TEST_CMD, '--test-file-cmd', 'node --test {files}', '--state-dir', stateDir, '--gh-repo', 'fixture/repo', '--max-zombies', '0', '--hours', '1', '--tirion-pace-minutes', '10', '--refill', '--mutate', 'src/**/*.mjs,src/second/**/*.mjs']);
  options.setupRetryMs = 1;
  await night(options);
  const events = await nightEvents(dir);
  assert.deepEqual(events.filter((e) => e.event === 'tirion_stopped').map((e) => e.reason), ['hours']);
  assert.ok(events.some((e) => e.event === 'refill_setup_failed'));
  assert.deepEqual(events.filter((e) => e.event === 'stop').map((e) => e.reason), ['refill_unavailable']);
});


test('an interrupted gate fix leaves the zombie judged with its PR open and no gate error', { timeout: 180000 }, async (t) => {
  const { sha, ledger, events, deps } = await fixtureZombie(t);
  const result = await runZombie(sha, { ...deps, consumeTirionCall: slotsOf(true, 'interrupted'), exorcist: killing, waitGate: async () => ({ status: 'ERROR', conditions: [] }) });
  const entry = ledger.get(sha);
  assert.equal(entry.state, 'judged');
  assert.equal(entry.gateFixAttempted, undefined);
  assert.equal(entry.reason, undefined);
  assert.ok(entry.pr);
  assert.equal(result.stopTirion, 'interrupted');
  assert.equal(events.some((e) => e.event === 'tirion_budget_spent'), false);
});

// An interrupted judge retry keeps the exorcised test files and does not mark the zombie at_large.
test('an interrupted judge retry leaves the zombie exorcising with its test files', { timeout: 180000 }, async (t) => {
  const { sha, ledger, events, deps } = await fixtureZombie(t);
  await runZombie(sha, { ...deps, consumeTirionCall: slotsOf(true, 'interrupted'), exorcist: passing, waitGate: okGate });
  const entry = ledger.get(sha);
  assert.equal(entry.state, 'exorcising', JSON.stringify(events).slice(0, 1500));
  assert.equal(TERMINAL.includes(entry.state), false);
  assert.deepEqual(entry.testFiles, ['test/pace-pass.test.mjs']);
  assert.equal(events.some((e) => e.event === 'tirion_budget_spent'), false);
});

// A slot falls due while refill runs and SIGTERM arrives first: no slot opens, no Tirion starts, the zombie stays queued.
test('a signal before a due slot opens no slot, spawns no Tirion and keeps the zombie queued', { timeout: 120000 }, async (t) => {
  const dir = await setupDir(t, 'graveyard-due-signal-');
  const survivor = join(dir, 'survivor-stryker.mjs');
  await writeFile(survivor, SURVIVOR_SOURCE);
  const { repoDir } = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  const startLog = join(dir, 'starts.log');
  const tirionLog = join(dir, 'tirion-started.log');
  const tirion = join(dir, 'tirion');
  await writeFile(tirion, ['#!/bin/sh', `echo started >> "${tirionLog}"`, `exec "${process.execPath}" "${join(ROOT, 'test/helpers/fake-tirion.mjs')}" "$@"`, ''].join(LF));
  await chmod(tirion, 0o755);
  await withEnv(t, dir, { GRAVEYARD_STRYKER_CMD: survivor, GRAVEYARD_SCRIPTED_MODEL: '1', GRAVEYARD_FAKE_SONAR: '1', GRAVEYARD_NO_SAY: '1', GRAVEYARD_GH_BIN: join(ROOT, 'scripts/fakes/gh.mjs'), GRAVEYARD_GH_STATE: join(dir, 'gh-state.json'), GRAVEYARD_TIRION_BIN: tirion, GRAVEYARD_GIT_PUSH_CMD: `"${process.execPath}" "${join(ROOT, 'scripts/fakes/git-push.mjs')}"` });
  await refill({ repoDir, stateDir, testCmd: TEST_CMD, mutate: ['src/**/*.mjs'], ledger: await openLedger(join(stateDir, 'ledger.json')), maxMutants: 10 });
  const budgetPath = join(stateDir, 'budget.json');
  const PACE_MS = 10 * 60000;
  // The slot falls due 15 s after the CLI starts: lastCallAt plus the 10-minute pace.
  const dueAt = Date.now() + 15000;
  await writeFile(budgetPath, JSON.stringify({ calls: 1, lastCallAt: dueAt - PACE_MS }));
  const before = await readFile(budgetPath, 'utf8');
  const child = spawn(process.execPath, [join(ROOT, 'src/cli.mjs'), 'night', '--repo', repoDir, '--test-cmd', TEST_CMD, '--test-file-cmd', 'node --test {files}', '--state-dir', stateDir, '--gh-repo', 'fixture/repo', '--max-zombies', '0', '--hours', '1', '--tirion-pace-minutes', '10', '--refill', '--mutate', 'src/**/*.mjs,src/second/**/*.mjs'], {
    cwd: dir,
    env: { ...process.env, GRAVEYARD_STRYKER_CMD: join(ROOT, 'test/helpers/hanging-stryker.mjs'), GRAVEYARD_START_LOG: startLog, GRAVEYARD_CRASH_FIRST: '0' },
    stdio: 'ignore',
  });
  let exited = false;
  const exit = new Promise((resolve) => child.once('exit', (code) => { exited = true; resolve(code); }));
  t.after(async () => {
    for (const pid of await startedPids(startLog)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    if (!exited) child.kill('SIGKILL');
  });
  // Send SIGTERM 2.5 s before the slot falls due, once the fake Stryker is running.
  const signalAt = dueAt - 2500;
  while (!exited && (await startedPids(startLog)).length < 1 && Date.now() < signalAt) await sleep(50);
  assert.equal(exited, false, 'night exited before the signal');
  assert.ok((await startedPids(startLog)).length >= 1, `fake Stryker was not running 2.5 s before the slot fell due (${new Date(dueAt).toISOString()}), so the signal cannot be shown to beat the slot`);
  await sleep(Math.max(0, signalAt - Date.now()));
  assert.ok(child.kill('SIGTERM'));
  const code = await Promise.race([exit, sleep(15000).then(() => { throw new Error('night did not exit after the signal'); })]);
  assert.equal(code, 130);
  await sleep(1500);
  for (const pid of await startedPids(startLog)) assert.equal(alive(pid), false, `Stryker ${pid} is still running`);
  assert.equal(await readFile(budgetPath, 'utf8'), before, 'budget.json is unchanged');
  await assert.rejects(access(tirionLog), { code: 'ENOENT' }, 'no Tirion process started');
  const events = await nightEvents(dir);
  assert.equal(events.some((e) => e.event === 'tirion_slot_open'), false);
  const mutants = (await openLedger(join(stateDir, 'ledger.json'))).all().filter((entry) => entry.kind === 'mutant');
  assert.equal(mutants.length, 1);
  assert.equal(TERMINAL.includes(mutants[0].state), false, `the zombie stays queued for the next night (${mutants[0].state}: ${mutants[0].reason}) ${JSON.stringify(events).slice(0, 1200)}`);
});

// The zombie's test command hangs only in its dug worktree (under dug/); the baseline runs elsewhere and passes.
async function hangingTests(dir) {
  const script = join(dir, 'hang-in-dug.sh');
  const marker = join(dir, 'hang-marker');
  const pidFile = join(dir, 'hang-pid');
  await writeFile(script, ['#!/bin/sh', 'case "$(pwd)" in', `  */dug/*) echo $$ > "${pidFile}"; : > "${marker}"; exec sleep 600 ;;`, 'esac', 'exit 0', ''].join(LF));
  await chmod(script, 0o755);
  return { testCmd: `sh '${script}'`, marker, pidFile };
}

const exists = (path) => access(path).then(() => true, () => false);

async function waitUntil(check, message, limitMs = 120000) {
  const deadline = Date.now() + limitMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(message);
    await sleep(20);
  }
}

// Runs a zombie until its examine hangs, then aborts it the way the signal handler does: abort first, then kill the children.
async function abortHangingExamine(sha, deps, hang) {
  const controller = new AbortController();
  const pending = runZombie(sha, { ...deps, testCmd: hang.testCmd, signal: controller.signal });
  await waitUntil(() => exists(hang.marker), 'the hanging examine never started');
  controller.abort();
  await killAll(1000);
  return pending;
}

// SIGTERM during a zombie's examine: the zombie stays dug, nothing terminal is recorded and the hanging command dies.
test('SIGTERM during a zombie examine leaves it dug and kills the hanging command', { timeout: 180000 }, async (t) => {
  const dir = await setupDir(t, 'graveyard-examine-signal-');
  const { repoDir } = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  const hang = await hangingTests(dir);
  const tirion = join(dir, 'tirion');
  await writeFile(tirion, ['#!/bin/sh', 'exit 0', ''].join(LF));
  await chmod(tirion, 0o755);
  await withEnv(t, dir, { GRAVEYARD_SCRIPTED_MODEL: '1', GRAVEYARD_FAKE_SONAR: '1', GRAVEYARD_NO_SAY: '1', GRAVEYARD_GH_BIN: join(ROOT, 'scripts/fakes/gh.mjs'), GRAVEYARD_GH_STATE: join(dir, 'gh-state.json'), GRAVEYARD_TIRION_BIN: tirion, GRAVEYARD_GIT_PUSH_CMD: `"${process.execPath}" "${join(ROOT, 'scripts/fakes/git-push.mjs')}"` });
  const child = spawn(process.execPath, [join(ROOT, 'src/cli.mjs'), 'night', '--repo', repoDir, '--test-cmd', hang.testCmd, '--test-file-cmd', 'node --test {files}', '--state-dir', stateDir, '--gh-repo', 'fixture/repo'], { cwd: dir, stdio: 'ignore' });
  let exited = false;
  const exit = new Promise((resolve) => child.once('exit', (code) => { exited = true; resolve(code); }));
  t.after(async () => {
    if (!exited) child.kill('SIGKILL');
    try { const pid = Number(await readFile(hang.pidFile, 'utf8')); if (alive(pid)) process.kill(pid, 'SIGKILL'); } catch {}
  });
  await waitUntil(async () => exited || await exists(hang.marker), 'the night never reached the hanging examine');
  assert.equal(exited, false, 'night exited before the signal');
  const pid = Number(await readFile(hang.pidFile, 'utf8'));
  assert.ok(child.kill('SIGTERM'));
  const code = await Promise.race([exit, sleep(60000).then(() => { throw new Error('night did not exit after the signal'); })]);
  assert.equal(code, 130);
  await waitUntil(() => !alive(pid), `the hanging command ${pid} is still running`, 10000);
  const entries = (await openLedger(join(stateDir, 'ledger.json'))).all();
  assert.ok(entries.some((entry) => entry.state === 'dug'), JSON.stringify(entries));
  for (const entry of entries) assert.equal(TERMINAL.includes(entry.state), false, JSON.stringify(entry));
});

// The next runZombie on a zombie that an interrupted examine left dug examines it again and gets past examine.
test('the next runZombie examines a zombie that an interrupted examine left dug', { timeout: 180000 }, async (t) => {
  const { sha, ledger, deps } = await fixtureZombie(t);
  const hang = await hangingTests(await setupDir(t, 'graveyard-examine-hang-'));
  const interrupted = await abortHangingExamine(sha, deps, hang);
  assert.equal(interrupted.stopTirion, 'interrupted');
  assert.equal(ledger.get(sha).state, 'dug');
  await runZombie(sha, { ...deps, testCmd: 'true', consumeTirionCall: () => 'hours' });
  assert.equal(ledger.get(sha).state, 'examined');
});

// A checkpoint saved after the interrupted examine step, before the workflow finished, must not skip examine.
test('a checkpoint saved after an interrupted examine still leads to a new examine', { timeout: 180000 }, async (t) => {
  const { sha, ledger, deps } = await fixtureZombie(t);
  const hang = await hangingTests(await setupDir(t, 'graveyard-examine-checkpoint-'));
  const dir = join(deps.stateDir, sha);
  const checkpointPath = join(dir, 'checkpoint.json');
  const journalPath = join(dir, 'journal.json');
  const controller = new AbortController();
  // Every step reads the ledger first. The first read after the interrupted examine comes before the workflow's next checkpoint is replaced, so the file then holds the checkpoint saved after examine.
  let saved;
  const watched = { ...deps, testCmd: hang.testCmd, signal: controller.signal, ledger: { ...ledger, get: (key) => {
    if (!saved && watched._stopTirion) saved = { checkpoint: readFileSync(checkpointPath, 'utf8'), journal: readFileSync(journalPath, 'utf8') };
    return ledger.get(key);
  } } };
  const pending = runZombie(sha, watched);
  await waitUntil(() => exists(hang.marker), 'the hanging examine never started');
  controller.abort();
  await killAll(1000);
  assert.equal((await pending).stopTirion, 'interrupted');
  assert.ok(saved, 'the workflow ran past the interrupted examine');
  const checkpoint = JSON.parse(saved.checkpoint).checkpoint;
  assert.notEqual(checkpoint.phase, 'finished', 'the snapshot is mid-workflow');
  assert.ok(checkpoint.completedNodeIds.includes('examine') && !checkpoint.completedNodeIds.includes('exorcise'), JSON.stringify(checkpoint.completedNodeIds));
  assert.equal(ledger.get(sha).state, 'dug');
  await writeFile(checkpointPath, saved.checkpoint);
  await writeFile(journalPath, saved.journal);
  await runZombie(sha, { ...deps, testCmd: 'true', consumeTirionCall: () => 'hours' });
  assert.equal(ledger.get(sha).state, 'examined');
});

// Reverts the fixture's clamp fix at HEAD, so applying it to a fresh worktree is a real change.
const MUTANT_PATCH = ['--- a/src/math.mjs', '+++ b/src/math.mjs', '@@ -1,3 +1,3 @@', ' export function clamp(value, min, max) {', '-  return Math.min(max, Math.max(min, value));', '+  return Math.min(max, value);', ' }', ''].join(LF);

// A dug mutant whose patch applies on dig's rebuild. Its second git apply, examine's rebuild, hangs when hang is set and fails otherwise.
async function mutantZombie(t, { hang }) {
  const { sha, ledger, deps } = await fixtureZombie(t);
  const dir = await setupDir(t, 'graveyard-mutant-rebuild-');
  const patch = join(dir, 'mutant.patch');
  await writeFile(patch, MUTANT_PATCH);
  await ledger.set(sha, { id: sha, sha, state: 'dug', kind: 'mutant', subject: 'mutant: ArithmeticOperator in src/math.mjs:2', patch, file: 'src/math.mjs', line: 2 });
  const count = join(dir, 'apply-count');
  const marker = join(dir, 'rebuild-marker');
  const pidFile = join(dir, 'rebuild-pid');
  const realGit = (await run('sh', ['-c', 'command -v git'])).stdout.trim();
  const rebuild = hang ? `echo $$ > "${pidFile}"; : > "${marker}"; exec sleep 600` : 'echo "patch does not apply" >&2; exit 1';
  const bin = await fakeBin(dir, { git: ['case "$*" in', `  apply*) n=$(cat "${count}" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${count}"; if [ "$n" -ge 2 ]; then ${rebuild}; fi ;;`, 'esac', `exec "${realGit}" "$@"`].join(LF) });
  await withEnv(t, dir, { PATH: `${bin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}` });
  t.after(async () => {
    try { const pid = Number(await readFile(pidFile, 'utf8')); if (alive(pid)) process.kill(pid, 'SIGKILL'); } catch {}
  });
  return { sha, ledger, deps, count, marker };
}

// SIGTERM during the examine rebuild of a dug mutant: the failed rebuild is the interruption, so the zombie stays dug and the Coroner is never asked.
test('a signal during a dug mutant examine rebuild leaves it dug and never asks the Coroner', { timeout: 180000 }, async (t) => {
  const { sha, ledger, deps, count, marker } = await mutantZombie(t, { hang: true });
  const coroner = [];
  const controller = new AbortController();
  const pending = runZombie(sha, { ...deps, signal: controller.signal, coroner: async (failure) => { coroner.push(failure); return 'cause: rebuild killed; decision: skip'; }, consumeTirionCall: () => 'hours' });
  await waitUntil(() => exists(marker), 'the examine rebuild never started');
  assert.equal((await readFile(count, 'utf8')).trim(), '2', 'the rebuild running is examine\'s, after dig\'s rebuild');
  controller.abort();
  await killAll(1000);
  const result = await pending;
  assert.equal(result.stopTirion, 'interrupted');
  assert.equal(ledger.get(sha).state, 'dug', JSON.stringify(ledger.get(sha)));
  assert.equal(ledger.get(sha).reason, undefined);
  assert.deepEqual(coroner, []);
});

// Without a signal, the same failed examine rebuild is a step failure: the Coroner's skip ends the zombie skipped.
test('a failed dug mutant examine rebuild without a signal still reaches the Coroner and ends skipped', { timeout: 180000 }, async (t) => {
  const { sha, ledger, deps, count } = await mutantZombie(t, { hang: false });
  const coroner = [];
  await runZombie(sha, { ...deps, coroner: async (failure) => { coroner.push(failure); return 'cause: rebuild failed; decision: skip'; }, consumeTirionCall: () => 'hours' });
  assert.equal((await readFile(count, 'utf8')).trim(), '2', 'the failing rebuild is examine\'s, after dig\'s rebuild');
  assert.equal(coroner.length, 1);
  assert.equal(coroner[0].step, 'examine');
  assert.equal(ledger.get(sha).state, 'skipped');
  assert.equal(ledger.get(sha).reason, 'coroner:rebuild failed');
});
