import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { run } from './exec.mjs';
import { isTestFile } from './paths.mjs';
import { inspectChanges } from './worktree-status.mjs';

const tail = (text) => text.slice(-4000);
const loadFailure = /SyntaxError|Cannot find module|ERR_MODULE_NOT_FOUND/;

export async function judge({ branchDir, zombieDir, testCmd, timeoutMs = 120000 }) {
  const status = await inspectChanges(branchDir);
  const newTests = status.entries.filter(({ code, path }) => ['??', 'A '].includes(code) && isTestFile(path)).map(({ path }) => posix.normalize(path));
  const onlyTestFiles = status.ok && status.entries.every(({ code, path }) => ['??', 'A '].includes(code) && isTestFile(posix.normalize(path)));
  const noDeletedLines = status.ok && status.noDeletedLines;
  const hasNewTests = newTests.length > 0;
  let noSourceAsText = true;
  for (const path of newTests) {
    let text;
    try { text = await readFile(join(branchDir, path), 'utf8'); } catch { noSourceAsText = false; break; }
    // shortcut: token ban, upgrade to node --permission if it misses cheats.
    if (/readFile|readFileSync|createReadStream|child_process|execSync|spawnSync|\.toString\s*\(|with\s*\{\s*type\b/.test(text)) { noSourceAsText = false; break; }
  }
  const checks = { hasNewTests, onlyTestFiles, noDeletedLines, noSourceAsText, passesOnHead3x: false, failsOnZombie: false };
  let greenLog = '';
  let redLog = '';
  let timedOut = false;
  const copied = [];
  const baseArgs = testCmd.slice(1).filter((arg) => !isTestFile(posix.normalize(arg)));
  const runTests = async (cwd) => run(testCmd[0], [...baseArgs, ...newTests], { cwd, timeoutMs, env: { NODE_TEST_CONTEXT: undefined } });
  try {
    for (const path of newTests) {
      const destination = join(zombieDir, path);
      await rm(destination, { force: true });
      await mkdir(dirname(destination), { recursive: true });
      await cp(join(branchDir, path), destination);
      copied.push(destination);
    }
    if (hasNewTests && onlyTestFiles && noDeletedLines && noSourceAsText) {
      let green = true;
      for (let i = 0; i < 3; i += 1) {
        const result = await runTests(branchDir);
        greenLog = tail(result.stdout + result.stderr);
        if (result.code !== 0 || result.timedOut) green = false;
        if (result.timedOut) timedOut = true;
      }
      checks.passesOnHead3x = green;
      const result = await runTests(zombieDir);
      redLog = tail(result.stdout + result.stderr);
      checks.failsOnZombie = result.code !== 0 && !result.timedOut && !loadFailure.test(redLog);
      if (result.timedOut) timedOut = true;
    }
  } finally {
    for (const path of copied) await rm(path, { force: true });
  }
  return { pass: Object.values(checks).every(Boolean), checks, redLog, greenLog, ...(timedOut ? { reason: 'timeout' } : {}) };
}
