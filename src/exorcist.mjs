import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './exec.mjs';
import { isTestFile } from './paths.mjs';
import { inspectChanges } from './worktree-status.mjs';

export async function exorcise({ branchDir, zombieDir, sha, patch, testCmd, attempt, feedback, subject = '', tirionBin = 'tirion', profileArgs = [], evidenceDir, timeoutSec = 900 }) {
  await mkdir(evidenceDir, { recursive: true });
  await run('git', ['reset', '--hard'], { cwd: branchDir });
  await run('git', ['clean', '-fdx', '-e', 'node_modules'], { cwd: branchDir });
  const hookPath = fileURLToPath(new URL('../hooks/block-non-test-edits.mjs', import.meta.url));
  const templatePath = fileURLToPath(new URL('../hooks/exorcist-hooks.json', import.meta.url));
  const config = JSON.parse(await readFile(templatePath, 'utf8'));
  config.hooks.PreToolUse[0].hooks[0].command = `node "${hookPath}"`;
  const hooksFile = join(resolve(evidenceDir), `${sha}-attempt${attempt}-hooks.json`);
  await writeFile(hooksFile, JSON.stringify(config), 'utf8');
  const prompt = [
    `Zombie commit: ${sha}`, `Commit subject: ${subject}`, `Attempt: ${attempt}`,
    `Test command: ${testCmd?.join(' ') ?? ''}`,
    'Only create new test files under the repo test dir; never edit or delete existing files.',
    'Do not read source as text; tests must import the library normally.',
    'Write a test that passes on HEAD and fails if the zombie patch below is applied.',
    feedback ? `Feedback: ${feedback}` : '', 'Zombie patch:', patch,
  ].filter(Boolean).join('\n\n');
  const result = await run(tirionBin, ['-C', branchDir, '--prompt', prompt, '--format', 'result-json', '--access', 'workspace', '--hooks-config', `@${hooksFile}`, '--timeout', String(timeoutSec), ...profileArgs], {
    cwd: branchDir, timeoutMs: timeoutSec * 1000 + 30000,
  });
  const jsonPath = join(resolve(evidenceDir), `${sha}-attempt${attempt}.json`);
  await writeFile(jsonPath, result.stdout, 'utf8');
  const status = await inspectChanges(branchDir);
  const testFiles = status.entries.filter(({ code, path }) => ['??', 'A '].includes(code) && isTestFile(path)).map(({ path }) => path);
  let tirionJson;
  try { tirionJson = JSON.parse(result.stdout); } catch { tirionJson = null; }
  const cleanChanges = status.ok && status.noDeletedLines && status.entries.every(({ code, path }) => ['??', 'A '].includes(code) && isTestFile(path));
  return { ok: result.code === 0 && tirionJson?.result?.status === 'success' && testFiles.length > 0 && cleanChanges, testFiles, tirionJson, jsonPath };
}
