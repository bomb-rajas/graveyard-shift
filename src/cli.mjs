#!/usr/bin/env node
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { killAll, run } from './exec.mjs';
import { listFixCommits } from './gravedigger.mjs';
import { openLedger } from './ledger.mjs';
import { baseline } from './examiner.mjs';
import { openRunLog, teeRunLog } from './runlog.mjs';
import { runZombie } from './workflow.mjs';
import { recordFailedRange, refill } from './refill.mjs';
import { cancelRunningTirion } from './exorcist.mjs';
import { waitGate as pollGate } from './gate.mjs';
import { writeReport } from './undertaker.mjs';
import { createTirionPacer, oneAtATime, readBudget } from './pace.mjs';

const VALUE_FLAGS = new Set(['--repo','--test-cmd','--test-file-cmd','--build-cmd','--gh-repo','--sonar-project','--tag','--state-dir','--max-zombies','--max-tirion-calls','--hours','--max-model-usd','--mutate','--test-dir','--tirion-pace-minutes']);
const LINE_RANGE = /^(.+):(\d+)-(\d+)$/;
const RANGE_LINES = 100;
const SETUP_TRIES = 5;
// Aborted by the signal handler so the night loop and refill start nothing new and record nothing.
const interruption = new AbortController();
// A `path:start-end` entry longer than RANGE_LINES becomes consecutive ranges of at most RANGE_LINES lines.
export function splitRanges(globs) {
  return globs.flatMap((glob) => {
    const match = LINE_RANGE.exec(glob);
    if (!match) return [glob];
    const [, file, startText, endText] = match;
    const start = Number(startText);
    const end = Number(endText);
    if (end - start + 1 <= RANGE_LINES) return [glob];
    const ranges = [];
    for (let from = start; from <= end; from += RANGE_LINES) ranges.push(`${file}:${from}-${Math.min(end, from + RANGE_LINES - 1)}`);
    return ranges;
  });
}

export function parseArgs(argv) {
  const options = { stateDir: '.work', testDir: 'test', maxTirionCalls: 30, maxModelUsd: 1, tag: 'night' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--dry-run') { options.dryRun = true; continue; }
    if (key === '--refill') { options.refill = true; continue; }
    if (!VALUE_FLAGS.has(key)) throw new Error(`unknown option: ${key}`);
    if (argv[i + 1] === undefined) throw new Error(`missing value for ${key}`);
    const normalized = key.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    options[normalized] = argv[++i];
  }
  if (options.maxZombies !== undefined) options.maxZombies = Number(options.maxZombies);
  if (options.maxTirionCalls !== undefined) options.maxTirionCalls = Number(options.maxTirionCalls);
  if (options.hours !== undefined) options.hours = Number(options.hours);
  const rawPace = options.tirionPaceMinutes;
  options.tirionPaceMinutes = rawPace === undefined ? (options.hours !== undefined && options.maxTirionCalls > 0 ? options.hours * 60 / options.maxTirionCalls : 0) : Number(rawPace);
  if (!Number.isFinite(options.tirionPaceMinutes) || options.tirionPaceMinutes < 0 || (rawPace !== undefined && String(rawPace).trim() === '')) throw new Error('--tirion-pace-minutes must be a non-negative number');
  if (!options.repo || !options.testCmd || !options.testFileCmd) throw new Error('required: --repo, --test-cmd and --test-file-cmd');
  if (options.maxModelUsd !== undefined) {
    options.maxModelUsd = Number(options.maxModelUsd);
    if (!Number.isFinite(options.maxModelUsd)) throw new Error('--max-model-usd must be a finite number');
  }
  if (options.mutate !== undefined) options.mutate = splitRanges(String(options.mutate).split(',').map((glob) => glob.trim()).filter(Boolean));
  if (options.refill && !options.mutate?.length) throw new Error('--mutate is required with --refill');
  return options;
}

const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
async function preflight(options, log) {
  const repoDir = resolve(options.repo);
  const clean = await run('git', ['status', '--porcelain'], { cwd: repoDir });
  if (clean.code !== 0 || clean.stdout.trim()) throw new Error('repo must be a clean git checkout');
  const test = await run('sh', ['-c', options.testCmd], { cwd: repoDir, timeoutMs: 300000 });
  if (test.code !== 0 || test.timedOut) throw new Error(`test command failed on HEAD: ${(test.stdout + test.stderr).slice(-1000)}`);
  if (!options.dryRun) {
    if (!options.ghRepo) throw new Error('--gh-repo is required for a live night');
    const offlineDemo = process.env.GRAVEYARD_SCRIPTED_MODEL === '1';
    if (!offlineDemo && !process.env.GEMINI_API_KEY && !process.env.GROQ_API_KEY) throw new Error('set GEMINI_API_KEY or GROQ_API_KEY before a live night');
    if (!offlineDemo && !process.env.SONAR_TOKEN) throw new Error('set SONAR_TOKEN before a live night');
    const gh = await run(process.env.GRAVEYARD_GH_BIN || 'gh', ['auth', 'status'], { cwd: repoDir });
    if (gh.code !== 0) throw new Error(`gh auth status failed: ${gh.stderr}`);
    const tirion = await run('sh', ['-c', `command -v ${quote(process.env.GRAVEYARD_TIRION_BIN || 'tirion')}`], { cwd: repoDir });
    if (tirion.code !== 0) throw new Error('tirion is not on PATH');
  }
  return repoDir;
}

export async function night(options) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, '').replace('T', '-');
  const path = join('runs', `${options.tag}-${stamp}.log`);
  const log = teeRunLog(path);
  let repoDir;
  try { repoDir = await preflight(options, log); }
  catch (error) { await log('preflight_failed', { error: error.message }); throw error; }
  const stateDir = resolve(options.stateDir);
  await mkdir(stateDir, { recursive: true });
  const ledger = await openLedger(join(stateDir, 'ledger.json'));
  const base = await baseline(repoDir, options.testCmd, { buildCmd: options.buildCmd ?? '' });
  if (!base.ok) { await log('preflight_failed', { error: 'HEAD baseline tests failed', baseline: base }); throw new Error('HEAD baseline tests failed'); }
  const processed = new Set();
  const queueEntries = async () => {
    const commits = (options.maxZombies === 0 ? [] : await listFixCommits(repoDir)).filter(({ sha }) => !processed.has(sha) && !['buried','at_large','skipped'].includes(ledger.get(sha)?.state));
    const mutants = ledger.all().filter((entry) => entry.kind === 'mutant' && !processed.has(entry.id) && !['buried','at_large','skipped'].includes(entry.state));
    return [...commits, ...mutants.filter((entry) => !commits.some((commit) => commit.sha === entry.id)).map((entry) => ({ ...entry, sha: entry.id }))];
  };
  let queue = await queueEntries();
  const started = Date.now();
  let calls = 0;
  const budgetPath = join(stateDir, 'budget.json');
  let tirionCalls;
  try { tirionCalls = Number((await readBudget(budgetPath)).calls ?? 0); if (!Number.isFinite(tirionCalls)) throw new Error('calls is not a number'); }
  catch (error) { throw new Error(`cannot read ${budgetPath}: ${error.message}`); }
  let queueIndex = 0;
  let tirionStopped = false;
  let tirionReason;
  let zombiesCapped = false;
  let rangesTried = 0;
  let rangesFailed = 0;
  let endReason;
  let refillIndex = 0;
  let refillUnavailable = false;
  const refillPath = join(stateDir, 'refill.json');
  let refillState = {};
  try { refillState = JSON.parse(await readFile(refillPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error(`cannot read ${refillPath}: ${error.message}`); }
  refillIndex = Number(refillState.nextGlob ?? 0);
  const failedBefore = new Set((Array.isArray(refillState.failed) ? refillState.failed : []).map((item) => item.range));
  const paceMs = options.dryRun ? 0 : options.tirionPaceMinutes * 60000;
  const deadlinePassed = () => Boolean(options.hours) && Date.now() - started >= options.hours * 3600000;
  const stopTirion = async (reason) => {
    if (tirionStopped) return;
    tirionStopped = true;
    tirionReason = reason;
    await log('tirion_stopped', { reason });
  };
  const aborted = () => interruption.signal.aborted;
  const msUntilDeadline = () => (options.hours ? options.hours * 3600000 - (Date.now() - started) : Infinity);
  const setupRetryMs = options.setupRetryMs ?? 60000;
  const sleepUnlessStopped = (ms) => new Promise((resolve) => {
    const finish = () => { clearTimeout(timer); interruption.signal.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, ms);
    interruption.signal.addEventListener('abort', finish, { once: true });
  });
  // Setup errors (npm view, clone, worktree) say nothing about the range: retry them, then stop refilling.
  const refillSetup = async (attempt) => {
    for (let tries = 1; ; tries += 1) {
      if (deadlinePassed()) return { status: 'hours' };
      try {
        const remaining = options.hours ? Math.max(0, msUntilDeadline()) : 90 * 60 * 1000;
        const result = await refill({ repoDir, stateDir, testCmd: options.testCmd, buildCmd: options.buildCmd ?? '', mutate: options.mutate ?? [], maxMutants: options.maxZombies > 0 ? options.maxZombies : 40, timeoutMs: Math.min(remaining, 90 * 60 * 1000), ledger, globIndex: refillIndex, signal: interruption.signal });
        return { result };
      } catch (error) {
        if (aborted()) return { status: 'interrupted' };
        if (!error.setup) return { error };
        // The scratch worktree step is retried inside refill; a failure that reaches here must not rerun Stryker.
        if (error.ranStryker) { await log('refill_unavailable', { error: error.message }); return { status: 'unavailable' }; }
        await log('refill_setup_failed', { attempt, try: tries, error: error.message });
        if (tries >= SETUP_TRIES) { await log('refill_unavailable', { error: error.message }); return { status: 'unavailable' }; }
        await sleepUnlessStopped(Math.min(setupRetryMs, Math.max(0, msUntilDeadline())));
        if (aborted()) return { status: 'interrupted' };
      }
    }
  };
  // 'ok', 'failed' (recorded in refill.json and skipped), 'hours' (cut short by the deadline: not recorded, not retried),
  // 'interrupted' (a signal arrived: nothing recorded) or 'unavailable' (setup kept failing).
  const runRefillRange = async () => {
    if (deadlinePassed()) return 'hours';
    if (aborted()) return 'interrupted';
    const range = options.mutate[refillIndex];
    let failure;
    for (let attempt = 1; attempt <= 2; attempt++) {
      await log('refill_start', { attempt });
      const outcome = await refillSetup(attempt);
      if (outcome.status) return outcome.status;
      if (outcome.result) {
        refillIndex = outcome.result.nextGlobIndex;
        await log('refill_done', { glob: options.mutate[refillIndex - 1], survivors: outcome.result.survivors, queued: outcome.result.queued });
        rangesTried += 1;
        return 'ok';
      }
      failure = outcome.error;
      await log('refill_failed', { attempt, error: failure.message });
      if (failure.timedOut && deadlinePassed()) return 'hours';
    }
    rangesTried += 1;
    rangesFailed += 1;
    refillIndex += 1;
    await recordFailedRange({ stateDir, range, error: failure.message, nextGlob: refillIndex });
    await log('refill_skipped', { range, error: failure.message });
    return 'failed';
  };
  const refillStep = async () => {
    const status = await runRefillRange();
    if (status === 'unavailable') refillUnavailable = true;
    return status;
  };
  const refillWhileWaiting = oneAtATime(async () => {
    if (!options.refill || refillUnavailable || refillIndex >= (options.mutate?.length ?? 0)) return false;
    return ['ok', 'failed'].includes(await refillStep());
  });
  const tirionPacer = createTirionPacer({ budgetPath, maxCalls: options.maxTirionCalls, paceMs, deadline: options.hours ? started + options.hours * 3600000 : Infinity, cpuWork: refillWhileWaiting, runLog: log, signal: interruption.signal });
  const consumeSlot = async (sha) => {
    const slot = await tirionPacer(sha);
    if (slot === true) tirionCalls = Number((await readBudget(budgetPath)).calls);
    return slot;
  };
  while (true) {
    if (aborted()) break;
    if (deadlinePassed()) { endReason = 'hours'; break; }
    if (tirionStopped) { queue = []; queueIndex = 0; }
    if (queueIndex >= queue.length && !tirionStopped) { queue = await queueEntries(); queueIndex = 0; }
    if (queueIndex >= queue.length) {
      if (!options.refill || refillUnavailable) {
        // Tirion's 'hours' is only true when the deadline ended the night; if refill then failed, refill's reason is the true one.
        endReason = refillUnavailable && (!tirionStopped || tirionReason === 'hours') ? 'refill_unavailable' : tirionStopped ? tirionReason : zombiesCapped ? 'max_zombies' : 'queue_empty';
        break;
      }
      if (refillIndex >= (options.mutate?.length ?? 0)) {
        const allFailedBefore = options.mutate.every((range) => failedBefore.has(range));
        endReason = rangesTried === 0 ? (allFailedBefore ? 'refill_failures' : 'globs_exhausted') : rangesFailed > 0 && rangesFailed === rangesTried ? 'refill_failures' : 'globs_exhausted';
        break;
      }
      await refillStep();
      continue;
    }
    const commit = queue[queueIndex++];
    processed.add(commit.sha);
    const fixCommit = commit.kind !== 'mutant';
    if (fixCommit && options.maxZombies !== undefined && calls >= options.maxZombies) {
      if (!zombiesCapped) await log('tirion_stopped', { reason: 'max_zombies' });
      zombiesCapped = true;
      continue;
    }
    if (tirionCalls >= options.maxTirionCalls) { await stopTirion('tirion_budget_spent'); continue; }
    if (fixCommit) calls += 1;
    await log('zombie_start', { sha: commit.sha, subject: commit.subject });
    const result = await runZombie(commit.sha, { repoDir, stateDir, ledger, commit, testCmd: options.testCmd, testFileCmd: options.testFileCmd, testDir: options.testDir, buildCmd: options.buildCmd ?? '', dryRun: Boolean(options.dryRun), maxModelUsd: options.maxModelUsd, runLog: log, ghRepo: options.ghRepo, sonarProject: options.sonarProject, ghBin: process.env.GRAVEYARD_GH_BIN, tirionBin: process.env.GRAVEYARD_TIRION_BIN, maxTirionCalls: options.maxTirionCalls, consumeTirionCall: consumeSlot, signal: interruption.signal, waitGate: async (_sha, pr) => {
      if (process.env.GRAVEYARD_FAKE_SONAR === '1') return { status: 'OK', conditions: [] };
      const projectKey = options.sonarProject;
      if (!projectKey) throw new Error('--sonar-project is required for live publish');
      return pollGate({ projectKey, pr: pr?.number, timeoutMs: 900000, pollMs: 15000, sonar: async (query) => {
        const response = await fetch(`https://sonarcloud.io/${query}`, { headers: { authorization: `Basic ${Buffer.from(`${process.env.SONAR_TOKEN}:`).toString('base64')}` }, signal: AbortSignal.timeout(30000) });
        if (response.status === 404) { const error = new Error('Sonar API 404'); error.status = 404; throw error; }
        if (!response.ok) throw new Error(`Sonar API ${response.status}: ${(await response.text()).slice(0, 1000)}`);
        return response.json();
      } });
    } });
    await log('zombie_done', { sha: commit.sha, state: result.state, reason: result.reason ?? null });
    if (result.stopTirion) { await stopTirion(result.stopTirion); continue; }
    if (tirionCalls >= options.maxTirionCalls) { await stopTirion('tirion_budget_spent'); continue; }
    if (result.judgeFailed) continue;
  }
  if (aborted()) return { path, queue: queue.length, interrupted: true };
  await log('stop', { reason: endReason, ...(rangesFailed > 0 ? { failed_ranges: rangesFailed } : {}) });
  const outDir = join('runs', `${options.tag}-${stamp}`);
  try { await writeReport({ stateDir, logPath: path, outDir, repoDir, ghRepo: options.ghRepo, sonarProject: options.sonarProject }); }
  catch (error) { await log('report_failed', { error: error.message }); }
  return { path, outDir, queue: queue.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let interrupted = false;
  const onSignal = async (signal) => { if (interrupted) return; interrupted = true; interruption.abort(); cancelRunningTirion(); await killAll(5000); const log = teeRunLog(join('runs', `night-interrupted-${Date.now()}.log`)); await log('interrupted', { signal }); process.exit(130); };
  process.once('SIGINT', () => onSignal('SIGINT')); process.once('SIGTERM', () => onSignal('SIGTERM'));
  try {
    const [command, ...args] = process.argv.slice(2);
    if (command === 'report') {
      const reportOptions = { stateDir: '.work' };
      const flags = new Set(['--state-dir', '--log', '--out', '--repo', '--gh-repo', '--sonar-project']);
      for (let i = 0; i < args.length; i += 1) {
        const key = args[i];
        if (!flags.has(key) || args[i + 1] === undefined) throw new Error(`invalid report option: ${key}`);
        const option = key === '--log' ? 'logPath' : key === '--out' ? 'outDir' : key === '--repo' ? 'repoDir' : key.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
        reportOptions[option] = args[++i];
      }
      if (!reportOptions.logPath || !reportOptions.outDir) throw new Error('usage: graveyard report --state-dir <dir> --log <path> --out <dir> [--repo <dir>] [--gh-repo o/r] [--sonar-project key]');
      console.log((await writeReport(reportOptions)).reportPath);
    } else if (command === 'night') await night(parseArgs(args));
    else throw new Error('usage: graveyard night|report [options]');

  } catch (error) { console.error(`graveyard: ${error.message}`); process.exitCode = 1; }
}
