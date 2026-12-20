import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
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
import { handleStepFailure } from './coroner.mjs';

const TERMINAL = new Set(['buried', 'at_large', 'skipped']);
const workflowRegistries = new WeakMap();
const branchName = (sha) => `zombie/${sha}`;
const quoteShell = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const commandResult = (result, label) => {
  if (result.spawnError || result.timedOut || result.code !== 0) throw new Error(`${label}: ${result.spawnError ?? (result.timedOut ? 'timeout' : result.stderr || `exit ${result.code}`)}`);
  return result;
};

async function scriptedOrLive(deps, fallback = false) {
  if (deps.model) return deps.model;
  const provider = process.env.GRAVEYARD_SCRIPTED_MODEL ? liveOrScripted({ scripted: { id: 'graveyard-scripted', turns: [() => ({ content: 'yes' }), () => ({ content: 'cause: scripted failure; decision: retry' })] }, maxCalls: 100 }) : undefined;
  if (provider) return provider;
  const modelName = fallback ? (process.env.GRAVEYARD_FALLBACK_MODEL || 'groq:openai/gpt-oss-20b') : (process.env.GRAVEYARD_MODEL || 'google:gemini-3.5-flash-lite');
  const { createLiveModel } = await import('@future-agi/omega-core/testing');
  return createLiveModel(modelName);
}

async function coronerDecision(deps, failure) {
  const prompt = `Coroner: respond exactly with one line: cause: <short cause>; decision: retry|fallback_model|skip.\nStep: ${failure.step}\nAttempt: ${failure.attempt}\nError: ${failure.error}`;
  try {
    const model = await scriptedOrLive(deps);
    const response = await runAgent({ name: 'Graveyard Coroner', instructions: 'Return exactly one line in the requested format.', model: model.id }, prompt, { providers: [model] });
    return response.content;
  } catch {
    try {
      const model = await scriptedOrLive(deps, true);
      const response = await runAgent({ name: 'Graveyard Coroner fallback', instructions: 'Return exactly one line in the requested format.', model: model.id }, prompt, { providers: [model] });
      return response.content;
    } catch { return ''; }
  }
}

async function classifyCommit(deps, commit) {
  if (deps.classify) return Boolean(await deps.classify(commit));
  const patch = await run('git', ['show', '--format=', '--no-ext-diff', commit.sha], { cwd: deps.repoDir, maxBytes: 100000 });
  const prompt = `Is this commit a behaviour fix (not docs/typo/perf/refactor)? answer yes or no\n\nCommit subject: ${commit.subject}\n\nSource patch:\n${patch.stdout.slice(0, 6000)}`;
  try {
    const model = await scriptedOrLive(deps);
    const response = await runAgent({ name: 'Gravedigger classifier', instructions: 'Answer only yes or no.', model: model.id }, prompt, { providers: [model] });
    return /^\s*yes\b/i.test(response.content ?? '');
  } catch (firstError) {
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
      if (current?.state === 'skipped') return { skip: true, reason: current.reason };
      try {
        const output = await handler({ sha });
        await deps.runLog?.('step_done', { sha, step: name });
        return output;
      } catch (error) {
        if (name === 'exorcise' && !deps.profileArgs?.length && /usage.?limit|quota exceeded|rate.?limit/i.test(error.message ?? String(error))) {
          deps.profileArgs = ['--build-provider-profile', 'claude-plan', '--build-base-model', 'sonnet'];
          await deps.runLog?.('profile_switch', { sha, step: name, to: 'claude-plan', reason: 'tirion_usage_limit' });
          continue;
        }
        failures += 1;
        const decision = await handleStepFailure({ error, sha, step: name, attempt: failures, retriesRemain: failures <= 4, stateDir: deps.stateDir, runLog: deps.runLog, decide: deps.coroner ?? ((failure) => coronerDecision(deps, failure)) });
        if (decision.decision === 'fallback_model') {
          deps.profileArgs = ['--build-provider-profile', 'claude-plan', '--build-base-model', 'sonnet'];
          await deps.runLog?.('profile_switch', { sha, step: name, to: 'claude-plan', reason: decision.cause });
        }
        if (decision.decision === 'skip' || failures > 4) {
          await deps.ledger?.set(sha, { state: 'skipped', reason: `coroner:${decision.cause}` });
          return { skip: true, reason: `coroner:${decision.cause}` };
        }
      }
    }
  } });
}

export function zombieWorkflow(deps) {
  const handlers = {
    classify: async ({ sha }) => {
      const commit = deps.commit ?? { sha, subject: deps.subject ?? '' };
      const yes = await classifyCommit(deps, commit);
      if (!yes) { await deps.ledger?.set(sha, { state: 'skipped', reason: 'not_behaviour_fix' }); return { skip: true, reason: 'not_behaviour_fix' }; }
      return { sha, subject: commit.subject };
    },
    dig: async ({ sha }) => {
      if (deps.dryRun && deps.ledger?.get(sha)?.state === 'skipped') return deps.ledger.get(sha);
      const dug = await digZombie(deps.repoDir, sha, join(deps.stateDir, '..', 'dug'));
      if (dug.status !== 'dug') { await deps.ledger?.set(sha, { state: 'skipped', reason: dug.reason }); return { skip: true, reason: dug.reason }; }
      await deps.ledger?.set(sha, { state: 'dug', worktree: dug.worktree, patch: `${deps.stateDir}/${sha}.patch` });
      return { worktree: dug.worktree };
    },
    examine: async ({ sha }) => {
      const entry = deps.ledger?.get(sha);
      if (entry?.state === 'skipped') return { skip: true, reason: entry.reason };
      const dug = await digZombie(deps.repoDir, sha, join(deps.stateDir, '..', 'dug'));
      const result = await examine(dug.worktree, deps.testCmd, { buildCmd: deps.buildCmd, timeoutMs: deps.timeoutMs });
      await deps.ledger?.set(sha, { state: result.walking ? 'examined' : 'skipped', walking: result.walking, ...(result.walking ? {} : { reason: 'not_walking' }) });
      return result.walking ? { worktree: dug.worktree } : { skip: true, reason: 'not_walking' };
    },
    exorcise: async ({ sha }) => {
      const entry = deps.ledger?.get(sha);
      if (entry?.state === 'skipped') return { skip: true, reason: entry.reason };
      if (deps.dryRun) return { skip: true, reason: 'dry_run' };
      const dug = await digZombie(deps.repoDir, sha, join(deps.stateDir, '..', 'dug'));
      const branchDir = join(deps.stateDir, sha, 'branch');
      await mkdir(dirname(branchDir), { recursive: true });
      const existing = await run('git', ['worktree', 'add', '-B', branchName(sha), branchDir, 'HEAD'], { cwd: deps.repoDir });
      if (existing.code !== 0) throw new Error(`branch worktree: ${existing.stderr}`);
      await prepareWorktree(deps.repoDir, branchDir);
      await deps.ledger?.set(sha, { state: 'exorcising', attempt: 1, branchDir });
      const result = await exorcise({ branchDir, zombieDir: dug.worktree, sha, patch: dug.patch, testCmd: deps.testCmd, attempt: 1, feedback: deps.feedback?.[sha], subject: deps.commit?.subject, evidenceDir: join(deps.stateDir, sha, 'evidence'), sessionStorePath: join(deps.stateDir, sha, 'sessions.json'), tirionBin: deps.tirionBin, profileArgs: deps.profileArgs, timeoutSec: deps.timeoutSec });
      return { branchDir, testFiles: result.testFiles, ok: result.ok };
    },
    judge: async ({ sha }) => {
      const entry = deps.ledger?.get(sha);
      if (entry?.state === 'skipped') return { skip: true, reason: entry.reason };
      if (deps.dryRun) return { skip: true, reason: 'dry_run' };
      const dug = await digZombie(deps.repoDir, sha, join(deps.stateDir, '..', 'dug'));
      const branchDir = entry?.branchDir ?? join(deps.stateDir, sha, 'branch');
      const verdict = await judge({ branchDir, zombieDir: dug.worktree, testCmd: deps.testCmd, testFileCmd: deps.testFileCmd, buildCmd: deps.buildCmd, timeoutMs: deps.timeoutMs });
      await deps.ledger?.set(sha, { state: 'judged', verdict });
      return verdict;
    },
    push: async ({ sha }) => {
      if (deps.dryRun) return { skip: true, reason: 'dry_run' };
      const branchDir = deps.ledger?.get(sha)?.branchDir ?? join(deps.stateDir, sha, 'branch');
      const remote = await run('git', ['ls-remote', '--heads', 'origin', branchName(sha)], { cwd: branchDir });
      if (remote.code === 0 && remote.stdout.trim()) return { pushed: true, existing: true };
      if (process.env.GRAVEYARD_GIT_PUSH_CMD) {
        commandResult(await run('sh', ['-c', `${process.env.GRAVEYARD_GIT_PUSH_CMD} ${quoteShell(branchName(sha))} ${quoteShell(sha)}`], { cwd: branchDir }), 'git push');
      } else commandResult(await run('git', ['push', '-u', 'origin', branchName(sha)], { cwd: branchDir }), 'git push');
      return { pushed: true };
    },
    open_pr: async ({ sha }) => {
      if (deps.dryRun) return { skip: true, reason: 'dry_run' };
      const existing = await run(deps.ghBin ?? 'gh', ['pr', 'list', '--head', branchName(sha), '--state', 'all', '--json', 'number,url,state'], { cwd: deps.repoDir });
      if (existing.code !== 0) throw new Error(`gh pr list: ${existing.stderr}`);
      const prs = JSON.parse(existing.stdout || '[]');
      if (prs.length) { deps.prs ??= {}; deps.prs[sha] = prs[0]; return { pr: prs[0] }; }
      commandResult(await run(deps.ghBin ?? 'gh', ['pr', 'create', '--title', `test: protect ${sha}`, '--body', `Graveyard Shift zombie ${sha}`, '--head', branchName(sha)], { cwd: deps.repoDir }), 'gh pr create');
      const viewed = await run(deps.ghBin ?? 'gh', ['pr', 'view', '--json', 'number,url'], { cwd: deps.repoDir });
      if (viewed.code !== 0) throw new Error(`gh pr view: ${viewed.stderr}`);
      const pr = JSON.parse(viewed.stdout || '{}');
      deps.prs ??= {}; deps.prs[sha] = pr;
      return { pr };
    },
    wait_gate: async ({ sha }) => {
      if (deps.dryRun) return { skip: true, reason: 'dry_run' };
      if (!deps.waitGate) throw new Error('waitGate dependency is required');
      const result = await deps.waitGate(sha, deps.prs?.[sha]);
      if (result.status === 'TIMEOUT') { await deps.ledger?.set(sha, { state: 'at_large', reason: 'gate_timeout' }); return result; }
      if (result.status === 'ERROR') { deps.feedback ??= {}; deps.feedback[sha] = JSON.stringify(result.conditions); return result; }
      return result;
    },
    merge: async ({ sha }) => {
      if (deps.dryRun) return { skip: true, reason: 'dry_run' };
      const found = await run(deps.ghBin ?? 'gh', ['pr', 'list', '--head', branchName(sha), '--state', 'all', '--json', 'number'], { cwd: deps.repoDir });
      const prs = JSON.parse(found.stdout || '[]');
      if (!prs.length) throw new Error('PR not found for merge');
      const view = await run(deps.ghBin ?? 'gh', ['pr', 'view', String(prs[0].number), '--json', 'state'], { cwd: deps.repoDir });
      if (JSON.parse(view.stdout || '{}').state === 'MERGED') { await deps.ledger?.set(sha, { state: 'buried' }); return { merged: true, existing: true }; }
      commandResult(await run(deps.ghBin ?? 'gh', ['pr', 'merge', String(prs[0].number), '--squash'], { cwd: deps.repoDir }), 'gh pr merge');
      await deps.ledger?.set(sha, { state: 'buried' });
      return { merged: true };
    },
  };
  const toolNames = ['classify', 'dig', 'examine', 'exorcise', 'judge', 'push', 'open_pr', 'wait_gate', 'merge'];
  const tools = new ToolRegistry();
  for (const name of toolNames) tools.register(resultTool(name, handlers[name], deps, { idempotent: ['push', 'open_pr', 'merge'].includes(name) }));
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
  const providers = deps.model ? new ProviderRegistry().register(deps.model) : new ProviderRegistry();
  const workflow = zombieWorkflow(deps);
  const tools = workflowRegistries.get(workflow);
  const runtime = new OmegaRuntime({ tools, providers });
  const runner = new AgentWorkflowRunner({ runtime, onEvent: checkpointSaver(dir), journal: { store: new FileOmegaDurableTaskJournalStore(join(dir, 'journal.json')), runId: `zombie-${sha}` } });
  const result = saved ? await runner.resume(workflow, { input: { sha } }, { checkpoint: saved.checkpoint }) : await runner.run(workflow, { input: { sha } });
  const after = deps.ledger?.get(sha);
  return { ...result, state: after?.state, reason: after?.reason };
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
