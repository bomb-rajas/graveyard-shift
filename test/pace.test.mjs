import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFixture } from '../fixtures/make-fixture.mjs';
import { openLedger } from '../src/ledger.mjs';
import { createTirionPacer, oneAtATime, readBudget } from '../src/pace.mjs';
import { parseArgs } from '../src/cli.mjs';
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
