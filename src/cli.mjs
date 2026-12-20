#!/usr/bin/env node
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { run } from './exec.mjs';
import { listFixCommits } from './gravedigger.mjs';
import { openLedger } from './ledger.mjs';
import { baseline } from './examiner.mjs';
import { openRunLog, teeRunLog } from './runlog.mjs';
import { runZombie } from './workflow.mjs';
import { waitGate as pollGate } from './gate.mjs';

const VALUE_FLAGS = new Set(['--repo','--test-cmd','--test-file-cmd','--build-cmd','--gh-repo','--sonar-project','--tag','--state-dir','--max-zombies','--max-tirion-calls','--hours','--max-model-usd']);
export function parseArgs(argv) {
  const options = { stateDir: '.work', maxTirionCalls: 30, maxModelUsd: 1, tag: 'night' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--dry-run') { options.dryRun = true; continue; }
    if (!VALUE_FLAGS.has(key)) throw new Error(`unknown option: ${key}`);
    if (argv[i + 1] === undefined) throw new Error(`missing value for ${key}`);
    const normalized = key.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    options[normalized] = argv[++i];
  }
  if (options.maxZombies !== undefined) options.maxZombies = Number(options.maxZombies);
  if (options.maxTirionCalls !== undefined) options.maxTirionCalls = Number(options.maxTirionCalls);
  if (options.hours !== undefined) options.hours = Number(options.hours);
  if (!options.repo || !options.testCmd || !options.testFileCmd) throw new Error('required: --repo, --test-cmd and --test-file-cmd');
  if (options.maxModelUsd !== undefined) options.maxModelUsd = Number(options.maxModelUsd);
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
  const queue = (await listFixCommits(repoDir)).filter(({ sha }) => !['buried','at_large','skipped'].includes(ledger.get(sha)?.state));
  const started = Date.now();
  let calls = 0;
  let tirionCalls = 0;
  for (const commit of queue) {
    if (options.hours && Date.now() - started >= options.hours * 3600000) { await log('stop', { reason: 'hours' }); break; }
    if (options.maxZombies && calls >= options.maxZombies) { await log('stop', { reason: 'max_zombies' }); break; }
    if (calls >= options.maxTirionCalls) { await log('stop', { reason: 'max_tirion_calls' }); break; }
    calls += 1;
    await log('zombie_start', { sha: commit.sha, subject: commit.subject });
    const result = await runZombie(commit.sha, { repoDir, stateDir, ledger, commit, testCmd: options.testCmd, testFileCmd: options.testFileCmd, buildCmd: options.buildCmd ?? '', dryRun: Boolean(options.dryRun), runLog: log, ghRepo: options.ghRepo, sonarProject: options.sonarProject, ghBin: process.env.GRAVEYARD_GH_BIN, tirionBin: process.env.GRAVEYARD_TIRION_BIN, maxTirionCalls: options.maxTirionCalls, consumeTirionCall: async () => { const budgetPath = join(stateDir, 'budget.json'); let budget = { calls: 0 }; try { budget = JSON.parse(await (await import('node:fs/promises')).readFile(budgetPath, 'utf8')); } catch {} if (budget.calls >= options.maxTirionCalls) return false; budget.calls += 1; await (await import('node:fs/promises')).writeFile(budgetPath, JSON.stringify(budget)); tirionCalls = budget.calls; return true; }, waitGate: async (_sha, pr) => {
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
    await log('zombie_done', { sha: commit.sha, state: result.state });
    if (tirionCalls >= options.maxTirionCalls) { await log('stop', { reason: 'max_tirion_calls' }); break; }
  }
  if (!queue.length) await log('stop', { reason: 'queue_empty' });
  return { path, queue: queue.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let interrupted = false;
  const onSignal = async () => { if (interrupted) return; interrupted = true; const log = teeRunLog(join('runs', `night-interrupted-${Date.now()}.log`)); await log('interrupted', { signal: 'SIGINT/SIGTERM' }); process.exit(130); };
  process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal);
  try {
    const [command, ...args] = process.argv.slice(2);
    if (command !== 'night') throw new Error('usage: graveyard night --repo <dir> --test-cmd <cmd> --test-file-cmd <cmd> [options]');
    await night(parseArgs(args));
  } catch (error) { console.error(`graveyard: ${error.message}`); process.exitCode = 1; }
}
