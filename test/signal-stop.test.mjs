import test from 'node:test';
import assert from 'node:assert/strict';
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFixture } from '../fixtures/make-fixture.mjs';
import { night, parseArgs } from '../src/cli.mjs';
import { run } from '../src/exec.mjs';
import { openLedger } from '../src/ledger.mjs';
import { refill } from '../src/refill.mjs';
import { createTirionPacer, readBudget } from '../src/pace.mjs';
import { runZombie } from '../src/workflow.mjs';

const ROOT = process.cwd();
const LF = String.fromCharCode(10);
const TERMINAL = ['buried', 'at_large', 'skipped'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
async function startedPids(path) {
  try { return (await readFile(path, 'utf8')).split(LF).filter(Boolean).map(Number); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
const TEST_CMD = `node --test 'test/**/*.test.mjs'`;
const SURVIVOR_SOURCE = [
  "import { mkdir, writeFile } from 'node:fs/promises';",
  'const config = (await import(`file://${process.argv.at(-1)}`)).default;',
  "const survivor = !config.mutate[0].startsWith('src/second/');",
  "const files = survivor ? { 'src/math.mjs': { mutants: [{ id: 1, mutatorName: 'ArithmeticOperator', location: { start: { line: 2, column: 10 }, end: { line: 2, column: 46 } }, replacement: 'Math.min(max, value)', status: 'Survived' }] } } : {};",
  "await mkdir('reports/mutation', { recursive: true });",
  "await writeFile('reports/mutation/mutation.json', JSON.stringify({ files }));",
].join(LF);
const COUNTING_STRYKER = [
  "import { appendFile, mkdir, writeFile } from 'node:fs/promises';",
  "await appendFile(process.env.STRYKER_RUNS, 'run' + String.fromCharCode(10));",
  "await mkdir('reports/mutation', { recursive: true });",
  "await writeFile('reports/mutation/mutation.json', JSON.stringify({ files: {} }));",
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

// A directory of fake commands (shell scripts) to put first on PATH.
async function fakeBin(dir, commands) {
  const bin = join(dir, 'fake-bin');
  await mkdir(bin, { recursive: true });
  for (const [name, body] of Object.entries(commands)) {
    const path = join(bin, name);
    await writeFile(path, `#!/bin/sh${LF}${body}${LF}`);
    await chmod(path, 0o755);
  }
  return bin;
}

async function nightEvents(dir) {
  const names = (await readdir(join(dir, 'runs'))).filter((name) => name.startsWith('night-') && !name.startsWith('night-interrupted-') && name.endsWith('.log')).sort();
  const name = names.at(-1);
  if (!name) return [];
  const text = await readFile(join(dir, 'runs', name), 'utf8');
  return text.trim().split(LF).map((line) => JSON.parse(line));
}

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

// Fixture-backed workflow runs, as in test/pace.test.mjs: a slot of 'interrupted' must leave the zombie resumable.
async function fixtureZombie(t) {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-workflow-slot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  const ledger = await openLedger(join(stateDir, 'ledger.json'));
  const events = [];
  const oldGh = process.env.GRAVEYARD_GH_STATE; const oldPush = process.env.GRAVEYARD_GIT_PUSH_CMD;
  process.env.GRAVEYARD_GH_STATE = join(dir, 'gh-state.json');
  process.env.GRAVEYARD_GIT_PUSH_CMD = `"${process.execPath}" "${join(ROOT, 'scripts/fakes/git-push.mjs')}"`;
  t.after(() => {
    if (oldGh === undefined) delete process.env.GRAVEYARD_GH_STATE; else process.env.GRAVEYARD_GH_STATE = oldGh;
    if (oldPush === undefined) delete process.env.GRAVEYARD_GIT_PUSH_CMD; else process.env.GRAVEYARD_GIT_PUSH_CMD = oldPush;
  });
  const deps = {
    repoDir: fixture.repoDir, stateDir, ledger, commit: { sha: fixture.walkingSha, subject: 'fix: clamp lower bound' },
    testCmd: 'node --test "test/**/*.test.mjs"', testFileCmd: 'node --test {files}', classify: async () => true,
    dryRun: false, ghRepo: 'fixture/repo', ghBin: join(ROOT, 'scripts/fakes/gh.mjs'),
    runLog: async (event, data) => events.push({ event, data }),
  };
  return { sha: fixture.walkingSha, ledger, events, deps };
}
const KILL = "import test from 'node:test'; import assert from 'node:assert/strict'; import { clamp } from '../src/math.mjs'; test('lower clamp', () => assert.equal(clamp(-2, 0, 10), 0));\n";
const killing = async ({ branchDir }) => {
  await writeFile(join(branchDir, 'test/pace-kill.test.mjs'), KILL);
  return { ok: true, testFiles: ['test/pace-kill.test.mjs'] };
};
const passing = async ({ branchDir }) => {
  await writeFile(join(branchDir, 'test/pace-pass.test.mjs'), "import test from 'node:test'; test('passes', () => {});\n");
  return { ok: true, testFiles: ['test/pace-pass.test.mjs'] };
};
const slotsOf = (...slots) => async () => slots.shift();
const okGate = async () => ({ status: 'OK', conditions: [] });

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
  await writeFile(budgetPath, JSON.stringify({ calls: 1, lastCallAt: Date.now() }));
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
  const until = Date.now() + 60000;
  while (!exited && (await startedPids(startLog)).length < 1 && Date.now() < until) await sleep(50);
  assert.equal((await startedPids(startLog)).length, 1, 'refill is running while the slot is pending');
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
