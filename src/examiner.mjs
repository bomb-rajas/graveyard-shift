import { run } from './exec.mjs';

export async function examine(worktree, testCmd, { timeoutMs = 120000 } = {}) {
  const result = await run(testCmd[0], testCmd.slice(1), { cwd: worktree, timeoutMs, env: { NODE_TEST_CONTEXT: undefined } });
  const log = result.stdout + result.stderr;
  return {
    walking: result.code === 0 && !result.timedOut,
    code: result.code,
    ...(result.timedOut ? { timedOut: true } : {}),
    logTail: log.slice(-4000),
  };
}
