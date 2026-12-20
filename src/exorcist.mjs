import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './exec.mjs';
import { isTestFile } from './paths.mjs';

function statusPaths(output) {
  return output.split(/\r?\n/).filter(Boolean).map((line) => line.slice(3).split(' -> ').at(-1));
}

export async function exorcise({ worktree, zombiePatch, sha, subject, attempt, feedback, tirionBin = 'tirion', profileArgs = [], evidenceDir, timeoutSec = 900 }) {
  await mkdir(evidenceDir, { recursive: true });
  const before = await run('git', ['status', '--porcelain'], { cwd: worktree });
  const beforePaths = new Set(statusPaths(before.stdout));
  const hookPath = fileURLToPath(new URL('../hooks/block-non-test-edits.mjs', import.meta.url));
  const templatePath = fileURLToPath(new URL('../hooks/exorcist-hooks.json', import.meta.url));
  const config = JSON.parse(await readFile(templatePath, 'utf8'));
  config.hooks.PreToolUse[0].hooks[0].command = `node ${hookPath}`;
  const hooksFile = join(resolve(evidenceDir), `${sha}-attempt${attempt}-hooks.json`);
  await writeFile(hooksFile, JSON.stringify(config), 'utf8');
  const prompt = [
    `Zombie commit: ${sha}`,
    `Commit subject: ${subject}`,
    `Attempt: ${attempt}`,
    'Write exactly one new test file that passes on HEAD and fails if the zombie patch below is applied.',
    'Never edit non-test files, never read source files as text from the test, and use the existing test framework and style.',
    feedback ? `Feedback from the previous failed judge/gate: ${feedback}` : '',
    'Zombie patch:', zombiePatch,
  ].filter(Boolean).join('\n\n');
  const result = await run(tirionBin, ['-C', worktree, '--prompt', prompt, '--format', 'result-json', '--access', 'auto', '--hooks-config', `@${hooksFile}`, '--timeout', String(timeoutSec), ...profileArgs], {
    cwd: worktree,
    timeoutMs: timeoutSec * 1000,
  });
  const jsonPath = join(resolve(evidenceDir), `${sha}-attempt${attempt}.json`);
  await writeFile(jsonPath, result.stdout, 'utf8');
  const after = await run('git', ['status', '--porcelain'], { cwd: worktree });
  const testFiles = statusPaths(after.stdout).filter((path) => isTestFile(path) && !beforePaths.has(path));
  let tirionJson;
  try { tirionJson = JSON.parse(result.stdout); } catch { tirionJson = null; }
  return { ok: result.code === 0 && testFiles.length > 0, testFiles, tirionJson, jsonPath };
}
