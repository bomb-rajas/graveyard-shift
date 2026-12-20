import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './exec.mjs';
import { isTestFile } from './paths.mjs';

const tail = (text) => text.slice(-4000);
const statusPaths = (output) => output.split(/\r?\n/).filter(Boolean).map((line) => line.slice(3).split(' -> ').at(-1));

export async function judge({ worktree, zombiePatch, testCmd, testFiles = [] }) {
  const status = await run('git', ['status', '--porcelain'], { cwd: worktree });
  const changed = statusPaths(status.stdout);
  const onlyTestFiles = status.code === 0 && changed.every(isTestFile);
  const diff = await run('git', ['diff', 'HEAD', '--'], { cwd: worktree });
  const noDeletedLines = diff.code === 0 && !diff.stdout.split(/\r?\n/).some((line) => line.startsWith('-') && !line.startsWith('---'));

  let noSourceAsText = true;
  for (const path of testFiles) {
    if (!isTestFile(path)) continue;
    let text;
    try { text = await readFile(join(worktree, path), 'utf8'); } catch { noSourceAsText = false; break; }
    // shortcut: this intentionally catches simple literal source paths in fs-read calls, not computed paths.
    const readCall = /\b(?:readFileSync|readFile|createReadStream)\s*\(\s*(['"`])([^'"`]+)\1/g;
    for (const match of text.matchAll(readCall)) {
      const candidate = match[2].replaceAll('\\', '/');
      if (candidate.startsWith('/') ? !isTestFile(candidate) : !isTestFile(candidate)) {
        noSourceAsText = false;
        break;
      }
    }
    if (!noSourceAsText) break;
  }

  const checks = { onlyTestFiles, noDeletedLines, noSourceAsText, passesOnHead3x: false, failsOnZombie: false };
  let greenLog = '';
  let redLog = '';
  if (onlyTestFiles && noDeletedLines && noSourceAsText) {
    let green = true;
    for (let i = 0; i < 3; i += 1) {
      const result = await run(testCmd[0], testCmd.slice(1), { cwd: worktree, env: { NODE_TEST_CONTEXT: undefined } });
      greenLog = tail(result.stdout + result.stderr);
      if (result.code !== 0 || result.timedOut) green = false;
    }
    checks.passesOnHead3x = green;

    const patchDir = await mkdtemp(join(tmpdir(), 'graveyard-judge-'));
    const patchFile = join(patchDir, 'zombie.patch');
    await writeFile(patchFile, zombiePatch, 'utf8');
    let reversed = false;
    try {
      const applied = await run('git', ['apply', '-R', patchFile], { cwd: worktree });
      reversed = applied.code === 0;
      if (reversed) {
        const result = await run(testCmd[0], testCmd.slice(1), { cwd: worktree, env: { NODE_TEST_CONTEXT: undefined } });
        redLog = tail(result.stdout + result.stderr);
        checks.failsOnZombie = result.code !== 0 && !result.timedOut;
      }
    } finally {
      if (reversed) {
        const restored = await run('git', ['apply', patchFile], { cwd: worktree });
        if (restored.code !== 0) {
          const changedSources = await run('git', ['diff', '--name-only', 'HEAD'], { cwd: worktree });
          const sourcePaths = changedSources.stdout.split(/\r?\n/).filter((path) => path && !isTestFile(path));
          if (sourcePaths.length) await run('git', ['checkout', '--', ...sourcePaths], { cwd: worktree });
        }
      }
      await rm(patchDir, { recursive: true, force: true });
    }
  }
  return { pass: Object.values(checks).every(Boolean), checks, redLog, greenLog };
}
