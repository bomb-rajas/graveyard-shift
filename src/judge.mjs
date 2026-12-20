import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { run } from './exec.mjs';
import { isTestFile } from './paths.mjs';
import { inspectChanges } from './worktree-status.mjs';

const tail = (text) => text.slice(-4000);
export const loadFailure = /SyntaxError|Cannot find module|ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_BUILTIN_MODULE/;
export const bannedSourcePattern = /readFile|readFileSync|createReadStream|child_process|execSync|spawnSync|\.toString\s*\(|with\s*\{\s*type\b/;
export function containsBannedSource(text) { return bannedSourcePattern.test(text); }

export async function judge({ branchDir, zombieDir, testCmd, testFileCmd, buildCmd = '', ignoredBuildPaths = [], timeoutMs = 120000, testDir = 'test' }) {
  const status = await inspectChanges(branchDir);
  const underTestDir = (path) => {
    const normalized = posix.normalize(path);
    const root = posix.normalize(testDir).replace(/\/$/, '');
    return normalized.startsWith(`${root}/`) && isTestFile(normalized);
  };
  const newTests = status.entries.filter(({ code, path }) => ['??', 'A '].includes(code) && underTestDir(path)).map(({ path }) => posix.normalize(path));
  const onlyTestFiles = status.ok && status.entries.every(({ code, path }) => ['??', 'A '].includes(code) && underTestDir(path));
  const noDeletedLines = status.ok && status.noDeletedLines;
  const hasNewTests = newTests.length > 0;
  let noSourceAsText = true;
  for (const path of newTests) {
    let text;
    try { text = await readFile(join(branchDir, path), 'utf8'); } catch { noSourceAsText = false; break; }
    // shortcut: token ban, upgrade to node --permission if it misses cheats.
    if (containsBannedSource(text)) { noSourceAsText = false; break; }
  }
  const checks = { hasNewTests, onlyTestFiles, noDeletedLines, noSourceAsText, passesOnHead3x: false, failsOnZombie: false };
  let greenLog = '';
  let redLog = '';
  let timedOut = false;
  const copied = [];
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  const fullCommand = Array.isArray(testCmd) ? testCmd.map(quote).join(' ') : String(testCmd);
  const filesCommand = testFileCmd ? String(testFileCmd).replaceAll('{files}', newTests.map(quote).join(' ')) : `${fullCommand} ${newTests.map(quote).join(' ')}`;
  const runTests = async (cwd, command) => {
    if (buildCmd) {
      const build = await run('sh', ['-c', Array.isArray(buildCmd) ? buildCmd.map(quote).join(' ') : String(buildCmd)], { cwd, timeoutMs, env: { NODE_TEST_CONTEXT: undefined } });
      if (build.code !== 0 || build.timedOut || build.spawnError) return build;
    }
    return run('sh', ['-c', command], { cwd, timeoutMs, env: { NODE_TEST_CONTEXT: undefined } });
  };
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
        const result = await runTests(branchDir, filesCommand);
        greenLog = tail(result.stdout + result.stderr);
        if (result.code !== 0 || result.timedOut) green = false;
        if (result.timedOut) timedOut = true;
      }
      checks.passesOnHead3x = green;
      const result = await runTests(zombieDir, filesCommand);
      redLog = tail(result.stdout + result.stderr);
      checks.failsOnZombie = result.code !== 0 && !result.timedOut && !loadFailure.test(redLog);
      if (result.timedOut) timedOut = true;
    }
  } finally {
    for (const path of copied) await rm(path, { force: true });
  }
  return { pass: Object.values(checks).every(Boolean), checks, redLog, greenLog, ...(timedOut ? { reason: 'timeout' } : {}) };
}
