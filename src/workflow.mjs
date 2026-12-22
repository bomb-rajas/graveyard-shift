import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  AgentWorkflowRunner, FileOmegaDurableTaskJournalStore, OmegaRuntime, ProviderRegistry,
  ToolRegistry, defineWorkflow, runAgent, tool, toolStep,
} from '@future-agi/omega-core';
import { liveOrScripted } from '@future-agi/omega-core/testing';
import { run } from './exec.mjs';
import { digZombie, prepareWorktree } from './gravedigger.mjs';
import { examine } from './examiner.mjs';
import { exorcise } from './exorcist.mjs';
import { judge } from './judge.mjs';
import { inspectChanges } from './worktree-status.mjs';
import { handleStepFailure } from './coroner.mjs';
import { redactSecrets } from './runlog.mjs';

const TERMINAL = new Set(['buried', 'at_large', 'skipped']);
const workflowRegistries = new WeakMap();
const branchName = (sha) => `zombie/${sha}`;
const quoteShell = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const commandResult = (result, label) => {
  if (result.spawnError || result.timedOut || result.code !== 0) throw new Error(`${label}: ${result.spawnError ?? (result.timedOut ? 'timeout' : result.stderr || `exit ${result.code}`)}`);
  return result;
};

// true releases the Tirion call; 'cap' or false means the budget is spent; 'hours' means the next slot is past the deadline.
const takeTirionSlot = (deps, sha) => (deps.consumeTirionCall ? deps.consumeTirionCall(sha) : true);

async function stopForSlot(deps, sha, slot) {
  // Interrupted: nothing was released and no budget stop is recorded, so the zombie stays resumable.
  if (slot === 'interrupted') { deps._stopTirion = 'interrupted'; return { skip: true, reason: 'interrupted' }; }
  if (slot === 'hours') { deps._stopTirion = 'hours'; return { skip: true, reason: 'hours' }; }
  await deps.runLog?.('tirion_budget_spent', { sha });
  deps._stopTirion = 'tirion_budget_spent';
  return { skip: true, reason: 'tirion_budget_spent' };
}

async function writeSpend(path, spend) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, JSON.stringify(spend));
  await rename(`${path}.tmp`, path);
}

async function modelBudgetAvailable(deps) {
  if (deps.maxModelUsd === undefined) return true;
  if (!Number.isFinite(Number(deps.maxModelUsd))) throw new Error('maxModelUsd must be a finite number');
  const path = join(deps.stateDir, 'spend.json');
  let spend = { usd: 0, calls: 0 };
  try { spend = JSON.parse(await readFile(path, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (Number(spend.usd ?? 0) + 0.001 > Number(deps.maxModelUsd)) {
    if (!spend.exhaustedLogged) { await deps.runLog?.('budget_exhausted', { budgetUsd: Number(deps.maxModelUsd), spentUsd: Number(spend.usd ?? 0) }); spend.exhaustedLogged = true; await writeSpend(path, spend); }
    return false;
  }
  spend.usd = Number(spend.usd ?? 0) + 0.001;
  spend.calls = Number(spend.calls ?? 0) + 1;
  await writeSpend(path, spend);
  return true;
}

async function scriptedOrLive(deps, fallback = false) {
  if (deps.model) return deps.model;
  const provider = process.env.GRAVEYARD_SCRIPTED_MODEL ? liveOrScripted({ scripted: { id: 'graveyard-scripted', turns: [() => ({ content: 'yes' }), () => ({ content: 'cause: scripted failure; decision: retry' })] }, maxCalls: 100 }) : undefined;
  if (provider) return provider;
  const modelName = fallback ? (process.env.GRAVEYARD_FALLBACK_MODEL || 'groq:openai/gpt-oss-20b') : (process.env.GRAVEYARD_MODEL || 'google:gemini-3.5-flash-lite');
  const { createLiveModel } = await import('@future-agi/omega-core/testing');
  return createLiveModel(modelName);
}

export async function coronerDecision(deps, failure) {
  if (!await modelBudgetAvailable(deps)) return 'cause: model budget exhausted; decision: retry';
  const prompt = `Coroner: respond exactly with one line: cause: <short cause>; decision: retry|fallback_model|skip.\nStep: ${failure.step}\nAttempt: ${failure.attempt}\nError: ${redactSecrets(failure.error)}`;
  try {
    const model = await scriptedOrLive(deps);
    const response = await runAgent({ name: 'Graveyard Coroner', instructions: 'Return exactly one line in the requested format.', model: model.id }, prompt, { providers: [model] });
    return response.content;
  } catch {
    if (!await modelBudgetAvailable(deps)) return 'cause: model budget exhausted; decision: retry';
    try {
      const model = await scriptedOrLive(deps, true);
      const response = await runAgent({ name: 'Graveyard Coroner fallback', instructions: 'Return exactly one line in the requested format.', model: model.id }, prompt, { providers: [model] });
      return response.content;
    } catch { return ''; }
  }
}

async function classifyCommit(deps, commit) {
  if (deps.classify) return Boolean(await deps.classify(commit));
  if (!await modelBudgetAvailable(deps)) return true;
  const patch = await run('git', ['show', '--format=', '--no-ext-diff', commit.sha], { cwd: deps.repoDir, maxBytes: 100000 });
  const prompt = `Is this commit a behaviour fix (not docs/typo/perf/refactor)? answer yes or no\n\nCommit subject: ${commit.subject}\n\nSource patch:\n${patch.stdout.slice(0, 6000)}`;
  try {
    const model = await scriptedOrLive(deps);
    const response = await runAgent({ name: 'Gravedigger classifier', instructions: 'Answer only yes or no.', model: model.id }, prompt, { providers: [model] });
    return /^\s*yes\b/i.test(response.content ?? '');
  } catch (firstError) {
    if (!await modelBudgetAvailable(deps)) return true;
    try {
      const model = await scriptedOrLive(deps, true);
      const response = await runAgent({ name: 'Gravedigger classifier fallback', instructions: 'Answer only yes or no.', model: model.id }, prompt, { providers: [model] });
      return /^\s*yes\b/i.test(response.content ?? '');
    } catch (secondError) {
      await deps.runLog?.('classify_error', { sha: commit.sha, error: `${firstError.message}; ${secondError.message}` });
      return true;
    }
  }
}

function resultTool(name, handler, deps, { idempotent = false } = {}) {
  return tool({ name, description: `Graveyard ${name} workflow operation`, inputSchema: { sha: 'string' }, ...(idempotent ? { annotations: { idempotent: true } } : {}), execute: async ({ sha }) => {
    let failures = 0;
    while (true) {
      const current = deps.ledger?.get(sha);
      if (deps._stopTirion) return { skip: true, reason: deps._stopTirion };
      if (['skipped','at_large','buried'].includes(current?.state)) return { skip: true, reason: current.reason ?? current.state };
      try {
        const output = await handler({ sha });
        await deps.runLog?.('step_done', { sha, step: name });
        return output;
      } catch (error) {
        failures += 1;
        const decision = await handleStepFailure({ error, sha, step: name, attempt: failures, retriesRemain: failures <= 4, stateDir: deps.stateDir, runLog: deps.runLog, decide: deps.coroner ?? ((failure) => coronerDecision(deps, failure)) });
        if (decision.decision === 'skip' || failures > 4) {
          await deps.ledger?.set(sha, { state: 'skipped', reason: `coroner:${decision.cause}` });
          return { skip: true, reason: `coroner:${decision.cause}` };
        }
      }
    }
  } });
}

async function materializeZombie(deps, sha) {
  const entry = deps.ledger?.get(sha);
  if (entry?.kind !== 'mutant') return digZombie(deps.repoDir, sha, join(deps.stateDir, sha, 'dug'));
  const worktree = resolve(join(deps.stateDir, sha, 'dug'));
  await mkdir(dirname(worktree), { recursive: true });
  await run('git', ['worktree', 'remove', '--force', worktree], { cwd: deps.repoDir });
  await (await import('node:fs/promises')).rm(worktree, { recursive: true, force: true });
  await run('git', ['worktree', 'prune'], { cwd: deps.repoDir });
  const added = await run('git', ['worktree', 'add', '--detach', worktree, 'HEAD'], { cwd: deps.repoDir });
  if (added.code !== 0) throw new Error(`mutant worktree: ${added.stderr}`);
  await prepareWorktree(deps.repoDir, worktree);
  const applied = await run('git', ['apply', entry.patch], { cwd: worktree });
  if (applied.code !== 0) throw new Error(`mutant patch does not apply: ${applied.stderr}`);
  return { status: 'dug', worktree, patch: await readFile(entry.patch) };
}

export function zombieWorkflow(deps) {
  const handlers = {
    classify: async ({ sha }) => {
      if (deps.ledger?.get(sha)?.kind === 'mutant') return { sha, subject: deps.ledger.get(sha).subject };
      if (['dug', 'examined', 'exorcising', 'judged'].includes(deps.ledger?.get(sha)?.state)) return { sha, subject: deps.ledger.get(sha).subject ?? '' };
      const commit = deps.commit ?? { sha, subject: deps.subject ?? '' };
      const yes = await classifyCommit(deps, commit);
      if (!yes) { await deps.ledger?.set(sha, { state: 'skipped', reason: 'not_behaviour_fix' }); return { skip: true, reason: 'not_behaviour_fix' }; }
      return { sha, subject: commit.subject };
    },
    dig: async ({ sha }) => {
      if (deps.dryRun && deps.ledger?.get(sha)?.state === 'skipped') return deps.ledger.get(sha);
      const current = deps.ledger?.get(sha);
      if (['exorcising', 'judged'].includes(current?.state)) return { worktree: current.worktree };
      const dug = await materializeZombie(deps, sha);
      if (dug.status !== 'dug') { await deps.ledger?.set(sha, { state: 'skipped', reason: dug.reason }); return { skip: true, reason: dug.reason }; }
      const prior = deps.ledger?.get(sha);
      let metadata = {};
      if (deps.repoDir && prior?.kind !== 'mutant') {
        const shown = await run('git', ['-C', deps.repoDir, 'show', '-s', '--format=%s%n%aI', sha]);
        if (shown.code === 0) { const [subject, authorDate] = shown.stdout.trimEnd().split('\n'); metadata = { subject, author_date: authorDate, fix_date: authorDate }; }
      }
      await deps.ledger?.set(sha, { state: 'dug', worktree: dug.worktree, ...metadata, patch: prior?.kind === 'mutant' ? prior.patch : join(deps.stateDir, sha, 'dug', `${sha}.patch`) });
      return { worktree: dug.worktree };
    },
    examine: async ({ sha }) => {
      const entry = deps.ledger?.get(sha);
      if (entry?.state === 'skipped') return { skip: true, reason: entry.reason };
      if (['exorcising', 'judged'].includes(entry?.state)) return { worktree: entry.worktree };
      // A signal kills the examine command, so its non-zero exit says nothing about the zombie: record nothing and keep it dug.
      const interrupted = () => {
        if (!deps.signal?.aborted) return false;
        deps._stopTirion = 'interrupted';
        return true;
      };
      if (interrupted()) return { skip: true, reason: 'interrupted' };
      let dug;
      try { dug = await materializeZombie(deps, sha); } catch (error) {
        // A signal kills the worktree rebuild's git command: that failure is the interruption, not a step failure for the Coroner.
        if (interrupted()) return { skip: true, reason: 'interrupted' };
        throw error;
      }
      if (interrupted()) return { skip: true, reason: 'interrupted' };
      const result = await examine(dug.worktree, deps.testCmd, { buildCmd: deps.buildCmd, timeoutMs: deps.timeoutMs });
      if (interrupted()) return { skip: true, reason: 'interrupted' };
      await deps.ledger?.set(sha, { state: result.walking ? 'examined' : 'skipped', walking: result.walking, ...(result.walking ? {} : { reason: 'not_walking' }) });
      return result.walking ? { worktree: dug.worktree } : { skip: true, reason: 'not_walking' };
    },
    exorcise: async ({ sha }) => {
      const entry = deps.ledger?.get(sha);
      if (entry?.state === 'skipped') return { skip: true, reason: entry.reason };
      if (entry?.state === 'exorcising' && entry.testFiles?.length) return { skip: true, reason: 'exorcised' };
      if (entry?.state !== 'examined' && entry?.state !== 'exorcising') return { skip: true, reason: 'not_walking' };
      if (deps.dryRun) return { skip: true, reason: 'dry_run' };
      const slot = await takeTirionSlot(deps, sha);
      if (slot !== true) return stopForSlot(deps, sha, slot);
      const dug = await materializeZombie(deps, sha);
      const branchDir = join(deps.stateDir, sha, 'branch');
      await mkdir(dirname(branchDir), { recursive: true });
      let hasBranchWorktree = true;
      try { await access(join(branchDir, '.git')); } catch { hasBranchWorktree = false; }
      if (!hasBranchWorktree) {
        const existing = await run('git', ['worktree', 'add', '-B', branchName(sha), branchDir, 'HEAD'], { cwd: deps.repoDir, timeoutMs: 120000, env: { GIT_TERMINAL_PROMPT: '0' } });
        if (existing.code !== 0) throw new Error(`branch worktree: ${existing.stderr}`);
      }
      await prepareWorktree(deps.repoDir, branchDir);
      const previous = deps.ledger?.get(sha);
      await deps.ledger?.set(sha, { state: 'exorcising', attempt: 1, branchDir, testFiles: [] });
      let result;
      for (let attempt = 1; attempt <= 2; attempt++) {
        if (attempt > 1) {
          const next = await takeTirionSlot(deps, sha);
          if (next !== true) { if (previous) await deps.ledger?.set(sha, { ...previous, state: previous.state }); return stopForSlot(deps, sha, next); }
        }
        result = deps.exorcist ? await deps.exorcist({ branchDir, zombieDir: dug.worktree, sha, patch: dug.patch, testCmd: deps.testCmd, testFileCmd: deps.testFileCmd, testDir: deps.testDir ?? 'test', attempt, feedback: deps.feedback?.[sha], profileArgs: deps.profileArgs }) : await exorcise({ branchDir, zombieDir: dug.worktree, sha, patch: dug.patch, testCmd: deps.testCmd, testFileCmd: deps.testFileCmd, testDir: deps.testDir ?? 'test', attempt, feedback: deps.feedback?.[sha], subject: deps.commit?.subject, evidenceDir: join(deps.stateDir, sha, 'evidence'), sessionStorePath: join(deps.stateDir, sha, 'sessions.json'), tirionBin: deps.tirionBin, profileArgs: deps.profileArgs, timeoutSec: deps.timeoutSec });
        if (result.interrupted) { deps._stopTirion = 'interrupted'; if (previous) await deps.ledger?.set(sha, { ...previous, state: previous.state }); return { skip: true, reason: 'interrupted' }; }
        await deps.ledger?.set(sha, { state: 'exorcising', attempt, branchDir, testFiles: result.testFiles ?? [] });
        if (result.ok) break;
        if (entry.kind === 'mutant' && result.possiblyEquivalent && !result.usageLimit && !result.testFiles?.length) {
          const changes = await inspectChanges(branchDir);
          if (changes.ok && changes.entries.length === 0) {
            await deps.ledger?.set(sha, { state: 'at_large', reason: 'possible_equivalent' });
            return { skip: true, reason: 'possible_equivalent' };
          }
        }
        await deps.runLog?.('exorcise_failed', { sha, attempt, tirion: String(result.final_text ?? result.errorText ?? '').slice(0, 500), judge: result.reason ?? 'exorcist_failed' });
        if (result.usageLimit) { if (previous) await deps.ledger?.set(sha, { ...previous, state: previous.state }); await deps.runLog?.('usage_limit', { sha: String(sha) }); deps._stopTirion = 'usage_limit'; return { skip: true, reason: 'usage_limit' }; }
        deps.feedback ??= {}; deps.feedback[sha] = result.errorText || `Tirion attempt ${attempt} failed; judge requires a killing test.`;
      }
      if (!result?.ok) { const reason = 'exorcist_failed'; await deps.ledger?.set(sha, { state: 'at_large', reason }); return { skip: true, reason }; }
      return { branchDir, testFiles: result.testFiles, ok: true };
    },
    judge: async ({ sha }) => {
      const entry = deps.ledger?.get(sha);
      if (entry?.state === 'skipped' || entry?.state === 'at_large') return { skip: true, reason: entry.reason };
      if (entry?.state !== 'exorcising' || !entry.testFiles?.length) return { skip: true, reason: 'exorcise_failed' };
      if (deps.dryRun) return { skip: true, reason: 'dry_run' };
      const dug = await materializeZombie(deps, sha);
      const branchDir = entry?.branchDir ?? join(deps.stateDir, sha, 'branch');
      let verdict = await judge({ branchDir, zombieDir: dug.worktree, testCmd: deps.testCmd, testFileCmd: deps.testFileCmd, testDir: deps.testDir ?? 'test', buildCmd: deps.buildCmd, timeoutMs: deps.timeoutMs });
      if (!verdict.pass) await deps.runLog?.('exorcise_failed', { sha, attempt: entry.attempt ?? 1, tirion: '', judge: verdict.reason ?? JSON.stringify(verdict.checks) });
      let approvedFiles = entry.testFiles;
      for (let attempt = 2; !verdict.pass && attempt <= 2; attempt++) {
        const slot = await takeTirionSlot(deps, sha);
        if (slot !== true) return stopForSlot(deps, sha, slot);
        const retry = deps.exorcist ? await deps.exorcist({ branchDir, zombieDir: dug.worktree, sha, patch: dug.patch, testCmd: deps.testCmd, testFileCmd: deps.testFileCmd, testDir: deps.testDir ?? 'test', attempt, feedback: JSON.stringify(verdict.checks), profileArgs: deps.profileArgs }) : await exorcise({ branchDir, zombieDir: dug.worktree, sha, patch: dug.patch, testCmd: deps.testCmd, testFileCmd: deps.testFileCmd, testDir: deps.testDir ?? 'test', attempt, feedback: JSON.stringify(verdict.checks), subject: deps.commit?.subject, evidenceDir: join(deps.stateDir, sha, 'evidence'), sessionStorePath: join(deps.stateDir, sha, 'sessions.json'), tirionBin: deps.tirionBin, profileArgs: deps.profileArgs, timeoutSec: deps.timeoutSec });
        if (retry.interrupted) { deps._stopTirion = 'interrupted'; return { skip: true, reason: 'interrupted' }; }
        approvedFiles = retry.testFiles ?? [];
        if (!retry.ok) {
          await deps.runLog?.('exorcise_failed', { sha, attempt, tirion: String(retry.final_text ?? retry.errorText ?? '').slice(0, 500), judge: retry.reason ?? JSON.stringify(verdict.checks) });
          continue;
        }
        verdict = await judge({ branchDir, zombieDir: dug.worktree, testCmd: deps.testCmd, testFileCmd: deps.testFileCmd, testDir: deps.testDir ?? 'test', buildCmd: deps.buildCmd, timeoutMs: deps.timeoutMs });
        if (!verdict.pass) await deps.runLog?.('exorcise_failed', { sha, attempt, tirion: String(retry.final_text ?? retry.errorText ?? '').slice(0, 500), judge: verdict.reason ?? JSON.stringify(verdict.checks) });
      }
      if (!verdict.pass) { await deps.ledger?.set(sha, { state: 'at_large', reason: 'judge_failed', verdict }); return { ...verdict, pass: false, judgeFailed: true }; }
      await deps.ledger?.set(sha, { state: 'judged', verdict, testFiles: approvedFiles });
      return { ...verdict, testFiles: approvedFiles };
    },
    push: async ({ sha }) => {
      if (deps.dryRun) return { skip: true, reason: 'dry_run' };
      const entry = deps.ledger?.get(sha);
      if (entry?.state !== 'judged' || !entry.verdict?.pass) return { skip: true, reason: 'judge_failed' };
      const branchDir = entry.branchDir ?? join(deps.stateDir, sha, 'branch');
      const files = entry.testFiles ?? [];
      commandResult(await run('git', ['add', '--', ...files], { cwd: branchDir, timeoutMs: 120000 }), 'git add');
      const staged = await run('git', ['diff', '--cached', '--name-only'], { cwd: branchDir, timeoutMs: 120000 });
      if (staged.stdout.trim()) commandResult(await run('git', ['commit', '-m', `test: bury zombie ${sha.slice(0, 7)}`], { cwd: branchDir, timeoutMs: 120000 }), 'git commit');
      const local = await run('git', ['rev-parse', 'HEAD'], { cwd: branchDir, timeoutMs: 120000 });
      const remote = await run('git', ['ls-remote', '--heads', 'origin', branchName(sha)], { cwd: branchDir, timeoutMs: 120000 });
      const remoteSha = remote.stdout.trim().split(/\s+/)[0];
      if (remote.code === 0 && remoteSha === local.stdout.trim()) return { pushed: true, existing: true };
      if (process.env.GRAVEYARD_GIT_PUSH_CMD) {
        commandResult(await run('sh', ['-c', `${process.env.GRAVEYARD_GIT_PUSH_CMD} ${quoteShell(branchName(sha))} ${quoteShell(sha)}`], { cwd: branchDir }), 'git push');
      } else commandResult(await run('git', ['push', '-u', 'origin', branchName(sha), ...(remoteSha ? ['--force-with-lease'] : [])], { cwd: branchDir, timeoutMs: 120000, env: { GIT_TERMINAL_PROMPT: '0' } }), 'git push');
      return { pushed: true };
    },
    open_pr: async ({ sha }) => {
      if (deps.dryRun) return { skip: true, reason: 'dry_run' };
      if (deps.ledger?.get(sha)?.state !== 'judged') return { skip: true, reason: 'judge_failed' };
      if (!deps.ghRepo) throw new Error('--gh-repo is required');
      const existing = await run(deps.ghBin ?? 'gh', ['pr', 'list', '--head', branchName(sha), '--state', 'all', '--repo', deps.ghRepo, '--json', 'number,url,state'], { cwd: deps.repoDir, timeoutMs: 120000 });
      if (existing.code !== 0) throw new Error(`gh pr list: ${existing.stderr}`);
      const prs = JSON.parse(existing.stdout || '[]');
      if (prs.length) { const pr = { number: prs[0].number, url: prs[0].url }; await deps.ledger?.set(sha, { pr }); return { pr }; }
      const created = commandResult(await run(deps.ghBin ?? 'gh', ['pr', 'create', '--title', `test: bury zombie ${sha.slice(0, 7)}`, '--body', `Graveyard Shift zombie ${sha}`, '--base', 'main', '--head', branchName(sha), '--repo', deps.ghRepo], { cwd: deps.repoDir, timeoutMs: 120000 }), 'gh pr create');
      const url = created.stdout.trim().split(/\s+/).at(-1); const number = Number(url?.match(/\/(\d+)$/)?.[1]);
      if (!number) throw new Error('could not parse PR number from gh pr create output');
      const pr = { number, url }; await deps.ledger?.set(sha, { pr }); return { pr };
    },
    wait_gate: async ({ sha }) => {
      if (deps.dryRun) return { skip: true, reason: 'dry_run' };
      if (!deps.waitGate) throw new Error('waitGate dependency is required');
      const result = await deps.waitGate(sha, deps.ledger?.get(sha)?.pr);
      if (result.status === 'TIMEOUT') { await deps.ledger?.set(sha, { state: 'at_large', reason: 'gate_timeout' }); return result; }
      if (result.status === 'ERROR') {
        const entry = deps.ledger?.get(sha);
        if (entry?.gateFixAttempted) { await deps.ledger?.set(sha, { state: 'at_large', reason: 'gate_error' }); return result; }
        const slot = await takeTirionSlot(deps, sha);
        if (slot === 'interrupted') { deps._stopTirion = 'interrupted'; return result; }
        if (slot === 'hours') { deps._stopTirion = 'hours'; return result; }
        await deps.ledger?.set(sha, { state: 'examined', gateFixAttempted: true });
        if (slot !== true) { await deps.ledger?.set(sha, { state: 'at_large', reason: 'gate_error' }); return result; }
        const dug = await materializeZombie(deps, sha);
        const branchDir = entry.branchDir ?? join(deps.stateDir, sha, 'branch');
        const feedback = `Sonar gate failed: ${JSON.stringify(result.conditions)}`;
        const retry = deps.exorcist ? await deps.exorcist({ branchDir, zombieDir: dug.worktree, sha, patch: dug.patch, testCmd: deps.testCmd, testFileCmd: deps.testFileCmd, testDir: deps.testDir ?? 'test', attempt: 3, feedback }) : await exorcise({ branchDir, zombieDir: dug.worktree, sha, patch: dug.patch, testCmd: deps.testCmd, testFileCmd: deps.testFileCmd, testDir: deps.testDir ?? 'test', attempt: 3, feedback, subject: deps.commit?.subject, evidenceDir: join(deps.stateDir, sha, 'evidence'), sessionStorePath: join(deps.stateDir, sha, 'sessions.json'), tirionBin: deps.tirionBin, profileArgs: deps.profileArgs, timeoutSec: deps.timeoutSec });
        if (retry.interrupted) { deps._stopTirion = 'interrupted'; await deps.ledger?.set(sha, { state: entry.state, gateFixAttempted: false }); return result; }
        const verdict = retry.ok ? await judge({ branchDir, zombieDir: dug.worktree, testCmd: deps.testCmd, testFileCmd: deps.testFileCmd, testDir: deps.testDir ?? 'test', buildCmd: deps.buildCmd, timeoutMs: deps.timeoutMs }) : { pass: false };
        if (!verdict.pass) await deps.runLog?.('exorcise_failed', { sha, attempt: 3, tirion: String(retry.final_text ?? retry.errorText ?? '').slice(0, 500), judge: verdict.reason ?? JSON.stringify(verdict.checks ?? { pass: false }) });
        if (!verdict.pass) { await deps.ledger?.set(sha, { state: 'at_large', reason: 'gate_error' }); return result; }
        await deps.ledger?.set(sha, { state: 'judged', verdict, testFiles: retry.testFiles });
        await handlers.push({ sha }); await handlers.open_pr({ sha });
        const second = await deps.waitGate(sha, deps.ledger?.get(sha)?.pr);
        if (second.status !== 'OK') { await deps.ledger?.set(sha, { state: 'at_large', reason: second.status === 'TIMEOUT' ? 'gate_timeout' : 'gate_error' }); return second; }
        await deps.ledger?.set(sha, { gateStatus: 'OK' }); return second;
      }
      if (result.status === 'OK') await deps.ledger?.set(sha, { gateStatus: 'OK' });
      return result;
    },
    merge: async ({ sha }) => {
      if (deps.dryRun) return { skip: true, reason: 'dry_run' };
      const entry = deps.ledger?.get(sha);
      if (entry?.state === 'buried') return { merged: true, existing: true };
      if (entry?.gateStatus !== 'OK') return { skip: true, reason: 'gate_not_ok' };
      const number = entry?.pr?.number; if (!number) throw new Error('PR number missing from ledger');
      const view = await run(deps.ghBin ?? 'gh', ['pr', 'view', String(number), '--repo', deps.ghRepo, '--json', 'state'], { cwd: deps.repoDir, timeoutMs: 120000 });
      if (JSON.parse(view.stdout || '{}').state === 'MERGED') { await deps.ledger?.set(sha, { state: 'buried' }); return { merged: true, existing: true }; }
      commandResult(await run(deps.ghBin ?? 'gh', ['pr', 'merge', String(number), '--repo', deps.ghRepo, '--squash', '--delete-branch'], { cwd: deps.repoDir, timeoutMs: 120000 }), 'gh pr merge');
      await deps.ledger?.set(sha, { state: 'buried' });
      return { merged: true };
    },
  };
  const toolNames = ['classify', 'dig', 'examine', 'exorcise', 'judge', 'push', 'open_pr', 'wait_gate', 'merge'];
  const tools = new ToolRegistry();
  for (const name of toolNames) tools.register(resultTool(name, handlers[name], deps, { idempotent: true }));
  const workflow = defineWorkflow({ id: 'graveyard-zombie', name: 'Graveyard Shift zombie', steps: [
    ...toolNames.map((name) => toolStep(name, name, { arguments: { sha: '{{input.sha}}' } })),
  ] }).workflow;
  workflowRegistries.set(workflow, tools);
  return workflow;
}

export function checkpointSaver(dir) {
  return async (event) => {
    if (event.kind !== 'workflow.checkpointed') return;
    await mkdir(dir, { recursive: true });
    const path = join(dir, 'checkpoint.json');
    await writeFile(`${path}.tmp`, JSON.stringify({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint }));
    await rename(`${path}.tmp`, path);
    const { appendFile } = await import('node:fs/promises');
    await appendFile(join(dir, 'checkpoints.jsonl'), `${JSON.stringify({ phase: event.checkpoint.phase, superstep: event.checkpoint.superstep, next: event.checkpoint.nextNodeIds })}\n`);
  };
}

export async function runZombie(sha, deps) {
  const ledgerEntry = deps.ledger?.get(sha);
  if (ledgerEntry && TERMINAL.has(ledgerEntry.state)) return { state: ledgerEntry.state, reason: ledgerEntry.reason };
  const dir = join(deps.stateDir, sha);
  const path = join(dir, 'checkpoint.json');
  let saved;
  try { saved = JSON.parse(await readFile(path, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  // A 'dug' zombie has no examine result yet, so a checkpoint saved after an interrupted examine must not skip it.
  if (saved && ((saved.checkpoint?.phase === 'finished' && !TERMINAL.has(ledgerEntry?.state)) || ledgerEntry?.state === 'dug')) {
    await rm(path, { force: true }); await rm(join(dir, 'journal.json'), { force: true }); saved = undefined;
  }
  const providers = deps.model ? new ProviderRegistry().register(deps.model) : new ProviderRegistry();
  const workflow = zombieWorkflow(deps);
  const tools = workflowRegistries.get(workflow);
  const runtime = new OmegaRuntime({ tools, providers });
  const runner = new AgentWorkflowRunner({ runtime, onEvent: checkpointSaver(dir), journal: { store: new FileOmegaDurableTaskJournalStore(join(dir, 'journal.json')), runId: `zombie-${sha}` } });
  const result = saved ? await runner.resume(workflow, { input: { sha } }, { checkpoint: saved.checkpoint }) : await runner.run(workflow, { input: { sha } });
  if (result.status === 'failed' && !deps._retried) {
    const { rm } = await import('node:fs/promises');
    await rm(path, { force: true }); await rm(join(dir, 'journal.json'), { force: true });
    await deps.runLog?.('workflow_retry', { sha, status: result.status, error: result.error });
    return runZombie(sha, { ...deps, _retried: true });
  }
  const after = deps.ledger?.get(sha);
  return { ...result, state: after?.state, reason: after?.reason, stopTirion: deps._stopTirion };
}

function buildWorkflow(deps) {
  const registry = new ToolRegistry();
  const handlers = createHandlers(deps);
  for (const [name, fn] of Object.entries(handlers)) registry.register(resultTool(name, fn, { idempotent: ['push', 'open_pr', 'merge'].includes(name) }));
  const workflow = defineWorkflow({ id: 'graveyard-zombie', name: 'Graveyard Shift zombie', steps: Object.keys(handlers).map((name) => toolStep(name, name, { arguments: { sha: '{{input.sha}}' } })) }).workflow;
  const providerRegistry = new ProviderRegistry();
  if (deps.model) providerRegistry.register(deps.model);
  const runtime = new OmegaRuntime({ tools: registry, providers: providerRegistry });
  const runner = (sha, saved) => {
    const agentRunner = new AgentWorkflowRunner({ runtime, onEvent: checkpointSaver(join(deps.stateDir, sha)), journal: { store: new FileOmegaDurableTaskJournalStore(join(deps.stateDir, sha, 'journal.json')), runId: `zombie-${sha}` } });
    return saved ? agentRunner.resume(workflow, { input: { sha } }, { checkpoint: saved.checkpoint }) : agentRunner.run(workflow, { input: { sha } });
  };
  return { runner };
}

function createHandlers(deps) {
  // Reuse the public workflow factory's handlers through its durable execution path.
  return deps.handlers ?? {};
}

export async function runWorkflow(sha, deps) { return runZombie(sha, deps); }
export const readCheckpoint = async (path) => JSON.parse(await readFile(path, 'utf8'));
export const resolveStatePath = (stateDir, sha, file) => resolve(stateDir, sha, file);
