import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './exec.mjs';
import { prepareWorktree } from './gravedigger.mjs';

function shellCommand(command) {
  return Array.isArray(command) ? command.map((part) => `'${String(part).replaceAll("'", "'\\''")}'`).join(' ') : String(command ?? '');
}

export async function examine(worktree, testCmd, { buildCmd = '', timeoutMs = 120000 } = {}) {
  if (buildCmd) {
    const build = await run('sh', ['-c', shellCommand(buildCmd)], { cwd: worktree, timeoutMs, env: { NODE_TEST_CONTEXT: undefined } });
    if (build.code !== 0 || build.timedOut || build.spawnError) return { walking: false, code: build.code, ...(build.timedOut ? { timedOut: true } : {}), ...(build.spawnError ? { error: 'spawn_failed' } : {}), logTail: (build.stdout + build.stderr).slice(-4000) };
  }
  const result = await run('sh', ['-c', shellCommand(testCmd)], { cwd: worktree, timeoutMs, env: { NODE_TEST_CONTEXT: undefined } });
  const log = result.stdout + result.stderr;
  return {
    walking: result.code === 0 && !result.timedOut && !result.spawnError,
    ...(result.spawnError || result.code === 127 ? { error: 'spawn_failed' } : {}),
    code: result.spawnError || result.code === 127 ? 1 : result.code,
    ...(result.timedOut ? { timedOut: true } : {}),
    logTail: log.slice(-4000),
  };
}

export async function baseline(repoDir, testCmd, { buildCmd = '', timeoutMs = 120000 } = {}) {
  const workDir = await mkdtemp(join(tmpdir(), 'graveyard-baseline-'));
  const worktree = join(workDir, 'head');
  const started = Date.now();
  try {
    const added = await run('git', ['worktree', 'add', '--detach', worktree, 'HEAD'], { cwd: repoDir });
    if (added.code !== 0) return { ok: false, code: added.code, logTail: added.stderr.slice(-4000), durationMs: Date.now() - started };
    await prepareWorktree(repoDir, worktree);
    const result = await examine(worktree, testCmd, { buildCmd, timeoutMs });
    return { ok: result.walking, code: result.code, ...(result.timedOut ? { timedOut: true } : {}), ...(result.error ? { error: result.error } : {}), logTail: result.logTail, durationMs: Date.now() - started };
  } finally {
    await run('git', ['worktree', 'remove', '--force', worktree], { cwd: repoDir });
    await rm(workDir, { recursive: true, force: true });
  }
}
