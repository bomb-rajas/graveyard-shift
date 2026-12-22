import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { run } from './exec.mjs';
import { prepareWorktree } from './gravedigger.mjs';

const ok = (result) => !result.spawnError && !result.timedOut && result.code === 0;
// Errors before Stryker starts: they say nothing about the range, so the caller retries them instead of recording it.
const setupError = (message) => Object.assign(new Error(message), { setup: true });
const STRYKER_VERSION = process.env.GRAVEYARD_STRYKER_VERSION || '10';
// Tries for the scratch worktree step alone; Stryker is never rerun for it. Same budget as SETUP_TRIES in cli.mjs.
const WORKTREE_TRIES = 5;
const strykerEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !['SONAR_TOKEN', 'GEMINI_API_KEY', 'GROQ_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN'].includes(key))),
  NODE_OPTIONS: [process.env.NODE_OPTIONS, '--max-old-space-size=4096'].filter(Boolean).join(' '),
});
const writeProgress = async (path, progress) => {
  await writeFile(`${path}.tmp`, JSON.stringify(progress));
  await rename(`${path}.tmp`, path);
};

// A range that failed twice: move nextGlob past it and keep it in `failed` so a restart does not run it again.
export async function recordFailedRange({ stateDir, range, error, nextGlob }) {
  const path = resolve(stateDir, 'refill.json');
  let progress = {};
  try { progress = JSON.parse(await readFile(path, 'utf8')); } catch (readError) { if (readError.code !== 'ENOENT') throw readError; }
  const failed = [...(Array.isArray(progress.failed) ? progress.failed : []), { range, error }];
  await writeProgress(path, { ...progress, nextGlob, failed });
}

export async function refill({ repoDir, stateDir, testCmd, buildCmd = '', mutate = [], maxMutants = 40, timeoutMs = 300000, ledger, globIndex = 0, signal }) {
  if (!Array.isArray(mutate) || mutate.length === 0) throw new Error('refill requires at least one mutate glob');
  if (!process.env.GRAVEYARD_STRYKER_CMD) {
    const check = await run('npm', ['view', `@stryker-mutator/core@${STRYKER_VERSION}`, 'version'], { cwd: repoDir, timeoutMs: 30000 });
    if (!ok(check)) throw setupError(`StrykerJS v${STRYKER_VERSION} unavailable (npm view @stryker-mutator/core@${STRYKER_VERSION} version failed): ${check.stderr || check.spawnError || 'command failed'}`);
    // A failed download is a setup error: Stryker never ran, so the range is retried rather than recorded.
    const fetched = await run('npx', ['--yes', `@stryker-mutator/core@${STRYKER_VERSION}`, '--version'], { cwd: repoDir, timeoutMs: 120000, env: strykerEnv(), killGroupOnExit: true });
    if (!ok(fetched)) throw setupError(`StrykerJS v${STRYKER_VERSION} download failed (npx --version): ${fetched.stderr || fetched.spawnError || 'command failed'}`);
  }
  await mkdir(stateDir, { recursive: true });
  const clone = resolve(stateDir, 'stryker-clone');
  await rm(clone, { recursive: true, force: true });
  const cloned = await run('git', ['clone', '--local', resolve(repoDir), clone], { cwd: repoDir, timeoutMs: 120000 });
  if (!ok(cloned)) throw setupError(`could not clone repository for Stryker: ${cloned.stderr}`);
  try { await prepareWorktree(repoDir, clone); } catch (error) { throw Object.assign(error, { setup: true }); }
  const excludePath = join(clone, '.git/info/exclude');
  let excludes = '';
  try { excludes = await readFile(excludePath, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!excludes.split(/\r?\n/).includes('.stryker-tmp')) await appendFile(excludePath, `${excludes.endsWith('\n') || !excludes ? '' : '\n'}.stryker-tmp\n`, 'utf8');
  const incrementalFile = resolve(stateDir, 'stryker-incremental.json');
  const configPath = join(clone, '.graveyard-stryker.config.mjs');
  const progressPath = join(stateDir, 'refill.json');
  let progress = { nextGlob: globIndex };
  try { progress = JSON.parse(await readFile(progressPath, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const index = Math.max(globIndex, Number(progress.nextGlob) || 0);
  if (index >= mutate.length) return { survivors: 0, queued: 0, ids: [], nextGlobIndex: index };
  const config = { testRunner: 'command', commandRunner: { command: `${buildCmd ? `${buildCmd} && ` : ''}${testCmd}` }, reporters: ['json'], mutate: [mutate[index]], concurrency: 2, timeoutMS: 60000, incremental: true, incrementalFile, tempDirName: '.stryker-tmp', cleanTempDir: 'always' };
  await writeFile(configPath, `export default ${JSON.stringify(config, null, 2)};\n`);
  if (signal?.aborted) throw new Error('refill interrupted; nothing recorded');
  let execution;
  const stryker = { cwd: clone, timeoutMs, env: strykerEnv(), killGroupOnExit: true };
  if (process.env.GRAVEYARD_STRYKER_CMD) execution = await run(process.execPath, [process.env.GRAVEYARD_STRYKER_CMD, configPath], stryker);
  else execution = await run('npx', ['--yes', `@stryker-mutator/core@${STRYKER_VERSION}`, 'run', configPath], stryker);
  if (execution.timedOut) { const error = new Error(`StrykerJS timed out after ${timeoutMs} ms`); error.timedOut = true; throw error; }
  const reportPath = join(clone, 'reports/mutation/mutation.json');
  let report;
  try { report = JSON.parse(await readFile(reportPath, 'utf8')); }
  catch (error) {
    const output = `${execution.stdout ?? ''}\n${execution.stderr ?? ''}`.trimEnd().split(/\r?\n/).slice(-40).join('\n');
    throw new Error(`StrykerJS did not produce a readable mutation report: ${error.message}${output ? `\nLast Stryker output (40 lines):\n${output}` : ''}`);
  }
  if (!ok(execution) && !report) throw new Error(`StrykerJS failed: ${`${execution.stdout ?? ''}\n${execution.stderr ?? ''}`.trimEnd().split(/\r?\n/).slice(-40).join('\n')}`);
  const candidates = [];
  for (const [file, data] of Object.entries(report.files ?? {})) {
    for (const mutant of data.mutants ?? []) {
      if (mutant.status !== 'Survived') continue;
      candidates.push({ file: file.replaceAll('\\', '/'), mutant, location: mutant.location?.start });
    }
  }
  const groupCounts = new Map();
  for (const { file, location } of candidates) {
    const key = `${file}:${location?.line ?? 0}`;
    groupCounts.set(key, (groupCounts.get(key) ?? 0) + 1);
  }
  candidates.sort((a, b) => (groupCounts.get(`${b.file}:${b.location?.line ?? 0}`) ?? 0) - (groupCounts.get(`${a.file}:${a.location?.line ?? 0}`) ?? 0));
  const queued = [];
  const scratch = join(stateDir, 'stryker-scratch');
  // Stryker has run: only this step is retried, and exhausting it ends the refill without running Stryker again.
  for (let tries = 1; ; tries += 1) {
    if (signal?.aborted) throw new Error('refill interrupted; nothing recorded');
    await rm(scratch, { recursive: true, force: true });
    const added = await run('git', ['worktree', 'add', '--detach', scratch, 'HEAD'], { cwd: clone, timeoutMs: 120000 });
    let failure = ok(added) ? undefined : new Error(`could not prepare mutant scratch worktree: ${added.stderr}`);
    if (ok(added)) { try { await prepareWorktree(clone, scratch); } catch (error) { failure = error; } }
    if (!failure) break;
    await run('git', ['worktree', 'remove', '--force', scratch], { cwd: clone });
    if (tries >= WORKTREE_TRIES) throw Object.assign(failure, { setup: true, ranStryker: true });
  }
  try {
    for (const { file, mutant } of candidates) {
      if (queued.length >= maxMutants || signal?.aborted) break;
      const relative = file.replace(/^\.\//, '');
      const filePath = join(scratch, relative);
      let original;
      try { original = await readFile(filePath, 'utf8'); } catch { continue; }
      const start = mutant.location?.start;
      const end = mutant.location?.end;
      if (!start || !Number.isInteger(start.line) || !Number.isInteger(start.column) || typeof mutant.replacement !== 'string') continue;
      const lines = original.split(/(?<=\n)/);
      if (start.line < 1 || start.line > lines.length) continue;
      const startOffset = lines.slice(0, start.line - 1).join('').length + start.column - 1;
      const endOffset = end?.line && end?.column ? lines.slice(0, end.line - 1).join('').length + end.column - 1 : startOffset + 1;
      if (startOffset < 0 || endOffset < startOffset || endOffset > original.length) continue;
      const mutated = `${original.slice(0, startOffset)}${mutant.replacement}${original.slice(endOffset)}`;
      if (mutated === original) continue;
      const reset = await run('git', ['-C', scratch, 'checkout', '--', relative]);
      if (!ok(reset)) continue;
      await writeFile(filePath, mutated);
      const diff = await run('git', ['diff', '--no-ext-diff', '--binary', '--', relative], { cwd: scratch, maxBytes: Infinity });
      await run('git', ['-C', scratch, 'checkout', '--', relative]);
      if (!ok(diff) || !diff.stdout.trim()) continue;
      const line = start.line;
      const col = start.column;
      const id = `mut-${createHash('sha1').update(`${file}:${line}:${col}:${mutant.replacement}`).digest('hex').slice(0, 10)}`;
      if (ledger?.get(id)) continue;
      const workDir = join(stateDir, '.work', id);
      const patchPath = join(workDir, 'zombie.patch');
      await mkdir(dirname(patchPath), { recursive: true });
      await writeFile(patchPath, diff.stdout);
      const applies = await run('git', ['apply', '--check', patchPath], { cwd: scratch });
      if (!ok(applies)) { await rm(patchPath, { force: true }); continue; }
      await ledger?.set(id, { id, sha: id, state: 'dug', kind: 'mutant', subject: `mutant: ${mutant.mutatorName ?? 'unknown'} in ${file}:${line}`, patch: patchPath, file, line, col, replacement: mutant.replacement });
      queued.push(id);
    }
  } finally {
    await run('git', ['worktree', 'remove', '--force', scratch], { cwd: clone });
    await rm(scratch, { recursive: true, force: true });
  }
  const nextGlobIndex = index + 1;
  if (signal?.aborted) throw new Error('refill interrupted; nothing recorded');
  await writeProgress(progressPath, { ...progress, nextGlob: nextGlobIndex });
  return { survivors: candidates.length, queued: queued.length, ids: queued, nextGlobIndex };
}

