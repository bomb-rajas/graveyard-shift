import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeFixture } from '../fixtures/make-fixture.mjs';
import { openLedger } from '../src/ledger.mjs';
import { createTirionPacer, oneAtATime, readBudget } from '../src/pace.mjs';
import { night, parseArgs } from '../src/cli.mjs';
import { refill } from '../src/refill.mjs';
import { runZombie } from '../src/workflow.mjs';

const MIN = 60000;

function fakeClock() {
  let t = Date.parse('2026-12-22T00:00:00Z');
  const sleeps = [];
  return {
    start: t,
    now: () => t,
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
    advance: (ms) => { t += ms; },
    sleeps,
  };
}

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-pace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { budgetPath: join(dir, 'budget.json') };
}

test('one hour and six calls release six slots ten minutes apart, then the cap', async (t) => {
  const { budgetPath } = await setup(t);
  const clock = fakeClock();
  const events = [];
  const pacer = createTirionPacer({ budgetPath, maxCalls: 6, paceMs: 10 * MIN, deadline: clock.start + 60 * MIN, now: clock.now, sleep: clock.sleep, runLog: async (event, data) => events.push({ event, data }) });
  const released = [];
  for (let i = 0; i < 6; i += 1) {
    assert.equal(await pacer(`sha${i}`), true);
    released.push(clock.now() - clock.start);
  }
  assert.deepEqual(released, [0, 10, 20, 30, 40, 50].map((m) => m * MIN));
  const sleepsBeforeCap = clock.sleeps.length;
  assert.equal(await pacer('sha6'), 'cap');
  assert.equal(clock.sleeps.length, sleepsBeforeCap);
  assert.equal(events.filter(({ event }) => event === 'tirion_slot_wait').length, 5);
  assert.equal(events.filter(({ event }) => event === 'tirion_slot_open').length, 6);
  const wait = events.find(({ event }) => event === 'tirion_slot_wait');
  assert.deepEqual(wait.data, { sha: 'sha1', next_at: new Date(clock.start + 10 * MIN).toISOString(), wait_s: 600 });
  assert.deepEqual(events.find(({ event }) => event === 'tirion_slot_open').data, { sha: 'sha0', calls: 1, max: 6 });
  assert.ok(clock.sleeps.every((ms) => ms <= 30000));
});

test('a late call is released at once and the next one waits a full pace from it', async (t) => {
  const { budgetPath } = await setup(t);
  const clock = fakeClock();
  const pacer = createTirionPacer({ budgetPath, maxCalls: 4, paceMs: 10 * MIN, now: clock.now, sleep: clock.sleep });
  assert.equal(await pacer('a'), true);
  clock.advance(25 * MIN);
  const sleepsBeforeLate = clock.sleeps.length;
  assert.equal(await pacer('b'), true);
  assert.equal(clock.sleeps.length, sleepsBeforeLate);
  assert.equal(clock.now() - clock.start, 25 * MIN);
  assert.equal(await pacer('c'), true);
  assert.equal(clock.now() - clock.start, 35 * MIN);
});

test('state written by one instance is honoured by a new instance', async (t) => {
  const { budgetPath } = await setup(t);
  const clock = fakeClock();
  const make = () => createTirionPacer({ budgetPath, maxCalls: 6, paceMs: 10 * MIN, now: clock.now, sleep: clock.sleep });
  assert.equal(await make()('first'), true);
  clock.advance(3 * MIN);
  assert.equal(await make()('second'), true);
  assert.equal(clock.now() - clock.start, 10 * MIN);
  assert.equal(await make()('third'), true);
  assert.equal(clock.now() - clock.start, 20 * MIN);
  assert.deepEqual(await readBudget(budgetPath), { calls: 3, lastCallAt: clock.now() });
});

test('an old budget.json without lastCallAt releases the next call at once', async (t) => {
  const { budgetPath } = await setup(t);
  await writeFile(budgetPath, JSON.stringify({ calls: 2 }));
  const clock = fakeClock();
  const events = [];
  const pacer = createTirionPacer({ budgetPath, maxCalls: 4, paceMs: 10 * MIN, now: clock.now, sleep: clock.sleep, runLog: async (event) => events.push(event) });
  assert.equal(await pacer('x'), true);
  assert.equal(clock.sleeps.length, 0);
  assert.equal(clock.now() - clock.start, 0);
  assert.equal((await readBudget(budgetPath)).calls, 3);
  assert.deepEqual(events, ['tirion_slot_open']);
});

test('pace 0 never sleeps or logs and still caps', async (t) => {
  const { budgetPath } = await setup(t);
  const clock = fakeClock();
  const events = [];
  const pacer = createTirionPacer({ budgetPath, maxCalls: 3, now: clock.now, sleep: async () => { throw new Error('must not sleep'); }, runLog: async (event) => events.push(event) });
  for (let i = 0; i < 3; i += 1) assert.equal(await pacer('x'), true);
  assert.equal(await pacer('x'), 'cap');
  assert.deepEqual(events, []);
  assert.equal(clock.now(), clock.start);
});

test('a slot after the deadline returns hours without waiting for it', async (t) => {
  const { budgetPath } = await setup(t);
  const clock = fakeClock();
  const pacer = createTirionPacer({ budgetPath, maxCalls: 6, paceMs: 10 * MIN, deadline: clock.start + 15 * MIN, now: clock.now, sleep: clock.sleep });
  assert.equal(await pacer('a'), true);
  assert.equal(await pacer('b'), true);
  assert.equal(clock.now() - clock.start, 10 * MIN);
  const sleeps = clock.sleeps.length;
  assert.equal(await pacer('c'), 'hours');
  assert.equal(clock.sleeps.length, sleeps);
  assert.equal((await readBudget(budgetPath)).calls, 2);
});

test('refill runs during a wait, one range at a time, before the slot opens', async (t) => {
  const { budgetPath } = await setup(t);
  const clock = fakeClock();
  let ranges = 0;
  let active = 0;
  let maxActive = 0;
  const cpuWork = oneAtATime(async () => {
    if (ranges >= 3) return false;
    active += 1;
    maxActive = Math.max(maxActive, active);
    clock.advance(2 * MIN);
    ranges += 1;
    active -= 1;
    return true;
  });
  const pacer = createTirionPacer({ budgetPath, maxCalls: 4, paceMs: 10 * MIN, now: clock.now, sleep: clock.sleep, cpuWork });
  assert.equal(await pacer('a'), true);
  assert.equal(await pacer('b'), true);
  assert.equal(ranges, 3);
  assert.equal(maxActive, 1);
  assert.equal(clock.now() - clock.start, 10 * MIN);
});

test('oneAtATime refuses a second run while the first is in flight', async () => {
  let finish;
  let runs = 0;
  const guarded = oneAtATime(() => new Promise((resolve) => { runs += 1; finish = () => resolve(true); }));
  const first = guarded();
  assert.equal(await guarded(), false);
  finish();
  assert.equal(await first, true);
  assert.equal(runs, 1);
});

test('--tirion-pace-minutes defaults from hours and rejects bad values', () => {
  const base = ['--repo', 'repo', '--test-cmd', 'npm test', '--test-file-cmd', 'npm test {files}'];
  assert.equal(parseArgs([...base, '--hours', '1', '--max-tirion-calls', '6']).tirionPaceMinutes, 10);
  assert.equal(parseArgs([...base, '--max-tirion-calls', '6']).tirionPaceMinutes, 0);
  assert.equal(parseArgs([...base, '--hours', '1', '--max-tirion-calls', '6', '--tirion-pace-minutes', '3']).tirionPaceMinutes, 3);
  assert.equal(parseArgs([...base, '--tirion-pace-minutes', '0']).tirionPaceMinutes, 0);
  for (const bad of ['-1', 'abc', '', 'NaN', 'Infinity']) {
    assert.throws(() => parseArgs([...base, '--tirion-pace-minutes', bad]), /--tirion-pace-minutes must be a non-negative number/);
  }
});

// Fixture-backed workflow runs: each call site is handed 'hours' and must stop without touching the zombie's state.
async function fixtureZombie(t) {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-pace-zombie-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  const ledger = await openLedger(join(stateDir, 'ledger.json'));
  const events = [];
  const oldGh = process.env.GRAVEYARD_GH_STATE; const oldPush = process.env.GRAVEYARD_GIT_PUSH_CMD;
  process.env.GRAVEYARD_GH_STATE = join(dir, 'gh-state.json');
  process.env.GRAVEYARD_GIT_PUSH_CMD = `"${process.execPath}" "${join(process.cwd(), 'scripts/fakes/git-push.mjs')}"`;
  t.after(() => {
    if (oldGh === undefined) delete process.env.GRAVEYARD_GH_STATE; else process.env.GRAVEYARD_GH_STATE = oldGh;
    if (oldPush === undefined) delete process.env.GRAVEYARD_GIT_PUSH_CMD; else process.env.GRAVEYARD_GIT_PUSH_CMD = oldPush;
  });
  const deps = {
    repoDir: fixture.repoDir, stateDir, ledger, commit: { sha: fixture.walkingSha, subject: 'fix: clamp lower bound' },
    testCmd: 'node --test "test/**/*.test.mjs"', testFileCmd: 'node --test {files}', classify: async () => true,
    dryRun: false, ghRepo: 'fixture/repo', ghBin: join(process.cwd(), 'scripts/fakes/gh.mjs'),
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

test('exorcise: an hours slot stops the night and leaves the zombie examined', async (t) => {
  const { sha, ledger, events, deps } = await fixtureZombie(t);
  const result = await runZombie(sha, { ...deps, consumeTirionCall: slotsOf('hours'), exorcist: killing });
  assert.equal(result.stopTirion, 'hours');
  assert.equal(ledger.get(sha).state, 'examined');
  assert.equal(ledger.get(sha).reason, undefined);
  assert.equal(events.some(({ event }) => event === 'tirion_budget_spent'), false);
});

test('judge: an hours slot for the retry stops the night and keeps the zombie exorcising', async (t) => {
  const { sha, ledger, events, deps } = await fixtureZombie(t);
  const result = await runZombie(sha, { ...deps, consumeTirionCall: slotsOf(true, 'hours'), exorcist: passing });
  assert.equal(result.stopTirion, 'hours');
  assert.equal(ledger.get(sha).state, 'exorcising');
  assert.equal(ledger.get(sha).reason, undefined);
  assert.deepEqual(ledger.get(sha).testFiles, ['test/pace-pass.test.mjs']);
  assert.equal(events.some(({ event }) => event === 'tirion_budget_spent'), false);
});

test('wait_gate: an hours slot leaves the PR open with no gate error and no gateFixAttempted', async (t) => {
  const { sha, ledger, events, deps } = await fixtureZombie(t);
  const result = await runZombie(sha, { ...deps, consumeTirionCall: slotsOf(true, 'hours'), exorcist: killing, waitGate: async () => ({ status: 'ERROR', conditions: [] }) });
  assert.equal(result.stopTirion, 'hours');
  const entry = ledger.get(sha);
  assert.equal(entry.state, 'judged');
  assert.equal(entry.gateFixAttempted, undefined);
  assert.equal(entry.reason, undefined);
  assert.ok(entry.pr);
  assert.equal(events.some(({ event }) => event === 'tirion_budget_spent'), false);
});

const okGate = async () => ({ status: 'OK', conditions: [] });
// The gate fix adds a new test file: the first night already committed pace-kill.test.mjs.
const gateFix = async ({ branchDir }) => {
  await writeFile(join(branchDir, 'test/pace-gate.test.mjs'), KILL);
  return { ok: true, testFiles: ['test/pace-gate.test.mjs'] };
};
const failing = async () => ({ ok: false, testFiles: [], errorText: 'no killing test yet' });
const exists = (path) => readFile(path).then(() => true, () => false);
// A newly opened ledger on the same state dir: what the next night sees.
const nextNight = async (deps, extra) => ({ ...deps, ledger: await openLedger(join(deps.stateDir, 'ledger.json')), ...extra });

test('exorcise: a night stopped by hours is finished by the next night, which buries the zombie', async (t) => {
  const { sha, deps } = await fixtureZombie(t);
  const first = await runZombie(sha, { ...deps, consumeTirionCall: slotsOf('hours'), exorcist: killing, waitGate: okGate });
  assert.equal(first.stopTirion, 'hours');
  const second = await runZombie(sha, await nextNight(deps, { consumeTirionCall: slotsOf(true), exorcist: killing, waitGate: okGate }));
  assert.equal(second.state, 'buried');
});

test('exorcise: a night stopped by the Tirion cap is finished by the next night', async (t) => {
  const { sha, deps } = await fixtureZombie(t);
  const first = await runZombie(sha, { ...deps, consumeTirionCall: slotsOf('cap'), exorcist: killing, waitGate: okGate });
  assert.equal(first.stopTirion, 'tirion_budget_spent');
  const second = await runZombie(sha, await nextNight(deps, { consumeTirionCall: slotsOf(true), exorcist: killing, waitGate: okGate }));
  assert.equal(second.state, 'buried');
});

test('judge: a night stopped by hours for the retry is finished by the next night', async (t) => {
  const { sha, deps } = await fixtureZombie(t);
  const first = await runZombie(sha, { ...deps, consumeTirionCall: slotsOf(true, 'hours'), exorcist: passing, waitGate: okGate });
  assert.equal(first.stopTirion, 'hours');
  const second = await runZombie(sha, await nextNight(deps, { consumeTirionCall: slotsOf(true), exorcist: killing, waitGate: okGate }));
  assert.equal(second.state, 'buried');
});

test('wait_gate: the next night keeps the PR and spends exactly one Tirion call on the gate fix', async (t) => {
  const { sha, deps } = await fixtureZombie(t);
  const first = await runZombie(sha, { ...deps, consumeTirionCall: slotsOf(true, 'hours'), exorcist: killing, waitGate: async () => ({ status: 'ERROR', conditions: [] }) });
  assert.equal(first.stopTirion, 'hours');
  const pr = deps.ledger.get(sha).pr;
  assert.ok(pr);
  let classifyCalls = 0;
  let slotCalls = 0;
  const gateResults = [{ status: 'ERROR', conditions: [] }, { status: 'OK', conditions: [] }];
  const laterDeps = await nextNight(deps, {
    classify: async () => { classifyCalls += 1; return true; },
    consumeTirionCall: async () => { slotCalls += 1; return true; },
    exorcist: gateFix,
    waitGate: async () => gateResults.shift(),
  });
  const second = await runZombie(sha, laterDeps);
  assert.equal(second.state, 'buried');
  assert.equal(classifyCalls, 0);
  assert.equal(slotCalls, 1);
  assert.deepEqual(laterDeps.ledger.get(sha).pr, pr);
});

test('exorcise: hours on attempt 2 leaves the zombie examined and the next night buries it', async (t) => {
  const { sha, deps } = await fixtureZombie(t);
  const first = await runZombie(sha, { ...deps, consumeTirionCall: slotsOf(true, 'hours'), exorcist: failing, waitGate: okGate });
  assert.equal(first.stopTirion, 'hours');
  assert.equal(deps.ledger.get(sha).state, 'examined');
  const second = await runZombie(sha, await nextNight(deps, { consumeTirionCall: slotsOf(true, true), exorcist: killing, waitGate: okGate }));
  assert.equal(second.state, 'buried');
});

test('a refill that carries the clock past the deadline returns hours and leaves budget.json unchanged', async (t) => {
  const { budgetPath } = await setup(t);
  const clock = fakeClock();
  let refills = 0;
  const cpuWork = async () => {
    if (refills > 0) return false;
    refills += 1;
    clock.advance(20 * MIN);
    return true;
  };
  const pacer = createTirionPacer({ budgetPath, maxCalls: 4, paceMs: 10 * MIN, deadline: clock.start + 15 * MIN, now: clock.now, sleep: clock.sleep, cpuWork });
  assert.equal(await pacer('a'), true);
  const before = await readBudget(budgetPath);
  assert.equal(await pacer('b'), 'hours');
  assert.equal(refills, 1);
  assert.deepEqual(await readBudget(budgetPath), before);
  assert.equal((await readBudget(budgetPath)).calls, 1);
});

test('a SIGKILL during the attempt-2 wait does not lose the zombie: the next night buries it', { timeout: 60000 }, async (t) => {
  const { sha, deps } = await fixtureZombie(t);
  const dir = dirname(deps.stateDir);
  const marker = join(dir, 'attempt2-wait');
  const childScript = join(dir, 'wait-child.mjs');
  const src = (file) => pathToFileURL(join(process.cwd(), 'src', file)).href;
  await writeFile(childScript, [
    "import { writeFile } from 'node:fs/promises';",
    `import { runZombie } from '${src('workflow.mjs')}';`,
    `import { openLedger } from '${src('ledger.mjs')}';`,
    `import { createTirionPacer } from '${src('pace.mjs')}';`,
    'const args = JSON.parse(process.argv[2]);',
    "const log = async (event) => { if (event === 'tirion_slot_wait') await writeFile(args.marker, 'waiting'); };",
    'const ledger = await openLedger(args.ledgerPath);',
    'const consumeTirionCall = createTirionPacer({ budgetPath: args.budgetPath, maxCalls: 6, paceMs: 10 * 60000, runLog: log });',
    'const exorcist = async () => ({ ok: false, testFiles: [], errorText: "attempt one failed" });',
    'await runZombie(args.sha, { ...args.deps, classify: async () => true, ledger, consumeTirionCall, exorcist, runLog: log });',
  ].join('\n'));
  const budgetPath = join(deps.stateDir, 'budget.json');
  const args = { sha, marker, budgetPath, ledgerPath: join(deps.stateDir, 'ledger.json'), deps: { repoDir: deps.repoDir, stateDir: deps.stateDir, testCmd: deps.testCmd, testFileCmd: deps.testFileCmd, commit: deps.commit, dryRun: false, ghRepo: deps.ghRepo, ghBin: deps.ghBin } };
  const child = spawn(process.execPath, [childScript, JSON.stringify(args)], { stdio: 'ignore' });
  let exited = false;
  const exit = new Promise((resolve) => child.once('exit', (code, signal) => { exited = true; resolve(signal); }));
  try {
    const until = Date.now() + 30000;
    while (!(await exists(marker)) && !exited && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(await exists(marker), 'child never reached the attempt-2 wait');
  } finally {
    child.kill('SIGKILL');
  }
  assert.equal(await exit, 'SIGKILL');
  assert.ok(await exists(join(deps.stateDir, sha, 'checkpoint.json')), 'an unfinished checkpoint must be on disk');
  const ledger = await openLedger(join(deps.stateDir, 'ledger.json'));
  assert.equal(ledger.get(sha).state, 'exorcising');
  assert.deepEqual(ledger.get(sha).testFiles, []);
  const second = await runZombie(sha, { ...deps, ledger, consumeTirionCall: async () => true, exorcist: killing, waitGate: okGate });
  assert.equal(second.state, 'buried');
});

test('a corrupt budget.json stops the night before any zombie starts, naming the file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-corrupt-budget-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { repoDir } = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { recursive: true });
  const budgetPath = join(stateDir, 'budget.json');
  await writeFile(budgetPath, '{"calls": 2,');
  const oldCwd = process.cwd();
  t.after(() => process.chdir(oldCwd));
  process.chdir(dir);
  const options = parseArgs(['--repo', repoDir, '--test-cmd', 'node --test "test/**/*.test.mjs"', '--test-file-cmd', 'node --test {files}', '--dry-run', '--state-dir', stateDir]);
  await assert.rejects(night(options), (error) => error.message.includes(budgetPath));
  const ledger = await openLedger(join(stateDir, 'ledger.json'));
  assert.deepEqual(ledger.all().filter((entry) => entry.state === 'skipped'), []);
});

test('a mutant queued during a Tirion wait still runs after a later refill fails twice', { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-wait-refill-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { repoDir } = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  const testCmd = 'node --test "test/**/*.test.mjs"';
  const fakeStryker = join(dir, 'two-glob-stryker.mjs');
  await writeFile(fakeStryker, [
    "import { mkdir, writeFile } from 'node:fs/promises';",
    'const config = (await import(`file://${process.argv.at(-1)}`)).default;',
    'const glob = config.mutate[0];',
    "if (glob.startsWith('fail/')) { console.error('stryker crashed'); process.exit(1); }",
    "const replacement = glob.startsWith('src/second/') ? 'Math.min(max, Math.max(value, value))' : 'Math.min(max, value)';",
    "await mkdir('reports/mutation', { recursive: true });",
    "await writeFile('reports/mutation/mutation.json', JSON.stringify({ files: { 'src/math.mjs': { mutants: [{ id: 1, mutatorName: 'ArithmeticOperator', location: { start: { line: 2, column: 10 }, end: { line: 2, column: 46 } }, replacement, status: 'Survived' }] } } }));",
  ].join('\n'));
  const fakeTirion = join(dir, 'tirion');
  await writeFile(fakeTirion, `#!/bin/sh\nexec "${process.execPath}" "${join(process.cwd(), 'test/helpers/fake-tirion.mjs')}" "$@"\n`);
  await chmod(fakeTirion, 0o755);
  const env = {
    GRAVEYARD_STRYKER_CMD: fakeStryker, GRAVEYARD_SCRIPTED_MODEL: '1', GRAVEYARD_FAKE_SONAR: '1',
    GRAVEYARD_GH_BIN: join(process.cwd(), 'scripts/fakes/gh.mjs'), GRAVEYARD_GH_STATE: join(dir, 'gh-state.json'),
    GRAVEYARD_GIT_PUSH_CMD: `"${process.execPath}" "${join(process.cwd(), 'scripts/fakes/git-push.mjs')}"`, GRAVEYARD_TIRION_BIN: fakeTirion,
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const oldCwd = process.cwd();
  t.after(() => {
    process.chdir(oldCwd);
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
  Object.assign(process.env, env);
  // The first mutant is queued before the night; the night's refill during its Tirion wait queues the second.
  const ledger = await openLedger(join(stateDir, 'ledger.json'));
  await refill({ repoDir, stateDir, testCmd, mutate: ['src/**/*.mjs'], ledger, maxMutants: 10 });
  assert.equal(ledger.all().filter((entry) => entry.kind === 'mutant').length, 1);
  await writeFile(join(stateDir, 'budget.json'), JSON.stringify({ calls: 1, lastCallAt: Date.now() + 4000 }));
  process.chdir(dir);
  await night(parseArgs(['--repo', repoDir, '--test-cmd', testCmd, '--test-file-cmd', 'node --test {files}', '--state-dir', stateDir, '--gh-repo', 'fixture/repo', '--refill', '--mutate', 'src/**/*.mjs,src/second/**/*.mjs,fail/**/*.mjs', '--max-zombies', '0', '--tirion-pace-minutes', '0.01']));
  const after = await openLedger(join(stateDir, 'ledger.json'));
  const mutants = after.all().filter((entry) => entry.kind === 'mutant');
  assert.equal(mutants.length, 2);
  assert.deepEqual(mutants.map((entry) => entry.state), ['buried', 'buried']);
});
