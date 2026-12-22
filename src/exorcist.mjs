import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileSubagentSessionStore, LocalSandbox, SubagentSupervisor, createShellSubagentProfile } from '@future-agi/omega-core';
import { run } from './exec.mjs';
import { isTestFile } from './paths.mjs';
import { inspectChanges } from './worktree-status.mjs';

let activeTirionController;
// Set by the signal handler: a Tirion call that has not started yet is not spawned.
let stopping = false;
export function cancelRunningTirion() { stopping = true; activeTirionController?.abort(new Error('interrupted')); }

export async function exorcise({ branchDir, zombieDir, sha, patch, testCmd, testFileCmd, attempt, feedback, subject = '', tirionBin = 'tirion', profileArgs = [], evidenceDir, sessionStorePath, timeoutSec = 900, testDir = 'test' }) {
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
    `Test command: ${Array.isArray(testCmd) ? testCmd.join(' ') : testCmd ?? ''}`,
    `Single-file test command: ${testFileCmd ?? '(not configured)'}`,
    `Create exactly one new test file under ${testDir}/; never edit or delete existing files.`,
    `Before you finish, run \`node ${fileURLToPath(new URL('../scripts/try-zombie.mjs', import.meta.url))}\` (no arguments) and iterate until it prints ZOMBIE: KILLED, while the test still passes on HEAD with the test command.`,
    'Do not read source as text; tests must import the library normally.',
    'Write a test that passes on HEAD and fails if the zombie patch below is applied.',
    'If you find no behavior difference and write no test, leave all files unchanged and respond with exactly POSSIBLY EQUIVALENT as your entire final response. This reports uncertainty, not proof of equivalence; only synthetic mutants may stop without a retry.',
    feedback ? `Feedback: ${feedback}` : '', 'Zombie patch:', patch,
  ].filter(Boolean).join('\n\n');
  const allowedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|HOME|USER|SHELL|TMPDIR|LANG|TIRION_.*|OPENAI_.*|ANTHROPIC_.*|GRAVEYARD_ZOMBIE_DIR|GRAVEYARD_TEST_FILE_CMD)$/.test(key)));
  allowedEnv.GRAVEYARD_ZOMBIE_DIR = resolve(zombieDir);
  allowedEnv.GRAVEYARD_TEST_FILE_CMD = Array.isArray(testFileCmd) ? testFileCmd.join(' ') : String(testFileCmd ?? '');
  const profile = createShellSubagentProfile({ id: `graveyard-tirion-${sha}-${attempt}`, name: 'Graveyard Tirion exorcist', command: tirionBin, args: ['-C', branchDir, '--prompt', prompt, '--format', 'result-json', '--access', 'workspace', '--hooks-config', `@${hooksFile}`, '--timeout', String(timeoutSec), ...profileArgs], timeoutMs: timeoutSec * 1000, env: allowedEnv });
  const supervisor = new SubagentSupervisor({ store: new FileSubagentSessionStore(sessionStorePath ?? join(resolve(evidenceDir), 'sessions.json')) });
  let result;
  const controller = new AbortController();
  activeTirionController = controller;
  try {
    if (stopping) return { ok: false, interrupted: true, testFiles: [], errorText: 'interrupted' };
    const session = await supervisor.start({ task: prompt, profile, sandbox: new LocalSandbox({ mode: 'local', root: branchDir, inheritEnv: true }), parent: { agentId: 'graveyard-exorcist' }, signal: controller.signal });
    result = await supervisor.wait(session.id);
  } finally { if (activeTirionController === controller) activeTirionController = undefined; supervisor.dispose(); }
  const sessionResult = result.result ?? {};
  const normalized = { code: sessionResult.exitCode ?? 1, stdout: sessionResult.stdout ?? '', stderr: sessionResult.stderr ?? '', timedOut: sessionResult.timedOut, spawnError: result.status === 'failed' && !result.result ? (result.error ?? 'SUBAGENT_FAILED') : undefined };
  const jsonPath = join(resolve(evidenceDir), `${sha}-attempt${attempt}.json`);
  await writeFile(jsonPath, normalized.stdout, 'utf8');
  const status = await inspectChanges(branchDir);
  const testFiles = status.entries.filter(({ code, path }) => ['??', 'A '].includes(code) && isTestFile(path)).map(({ path }) => path);
  let tirionJson;
  try { tirionJson = JSON.parse(normalized.stdout); } catch { tirionJson = null; }
  const cleanChanges = status.ok && status.noDeletedLines && status.entries.every(({ code, path }) => ['??', 'A '].includes(code) && isTestFile(path));
  const finalText = tirionJson?.final_text ?? '';
  const feedbackText = `${normalized.stderr} ${finalText}`;
  const usageLimit = /usage.?limit|quota exceeded|rate.?limit/i.test(feedbackText);
  const possiblyEquivalent = normalized.code === 0 && !normalized.timedOut && !normalized.spawnError && tirionJson?.exit_code === 0 && tirionJson?.exit_classification === 'success' && !usageLimit && finalText === 'POSSIBLY EQUIVALENT' && status.ok && status.entries.length === 0;
  return { possiblyEquivalent, ok: normalized.code === 0 && !normalized.timedOut && !normalized.spawnError && tirionJson?.exit_code === 0 && tirionJson?.exit_classification === 'success' && testFiles.length > 0 && cleanChanges, usageLimit, errorText: feedbackText.slice(-2000), final_text: finalText, testFiles, tirionJson, jsonPath };
}
