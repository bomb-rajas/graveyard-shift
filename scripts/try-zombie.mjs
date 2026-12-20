import { cp, mkdir, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { run } from '../src/exec.mjs';
import { isTestFile } from '../src/paths.mjs';

const relativePath = process.argv[2];
const zombieDir = process.env.GRAVEYARD_ZOMBIE_DIR;
const testFileCmd = process.env.GRAVEYARD_TEST_FILE_CMD;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

if (!relativePath || process.argv.length !== 3 || isAbsolute(relativePath) || relativePath.includes('\\') || relativePath.split('/').includes('..') || posix.normalize(relativePath) !== relativePath || relativePath === '.' || !isTestFile(relativePath)) fail('Expected one relative test-file path.');
if (!zombieDir || !testFileCmd) fail('GRAVEYARD_ZOMBIE_DIR and GRAVEYARD_TEST_FILE_CMD are required.');

const branchDir = process.cwd();
const source = resolve(branchDir, relativePath);
if (!source.startsWith(`${resolve(branchDir)}/`)) fail('Test path must stay inside the branch worktree.');
const tracked = await run('git', ['ls-files', '--error-unmatch', '--', relativePath], { cwd: branchDir });
if (tracked.code === 0) fail('Refusing to copy a test tracked at HEAD.');
if (tracked.code !== 1) fail(`Could not check whether the test is tracked: ${tracked.stderr}`);
try {
  if (!(await stat(source)).isFile()) fail('Test path is not a file.');
} catch { fail('Test file does not exist in the branch worktree.'); }

const destination = join(resolve(zombieDir), relativePath);
let copied = false;
const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
try {
  try { await stat(destination); fail('Refusing to overwrite a file in the zombie worktree.'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await mkdir(dirname(destination), { recursive: true });
  await cp(source, destination);
  copied = true;
  const command = testFileCmd.replaceAll('{files}', quote(relativePath));
  const result = await run('sh', ['-c', command], { cwd: resolve(zombieDir), timeoutMs: 120000, env: { NODE_TEST_CONTEXT: undefined } });
  const output = `${result.stdout}${result.stderr}`.trimEnd();
  process.stdout.write(`${result.code !== 0 && !result.timedOut && !result.spawnError ? 'ZOMBIE: KILLED (test failed with the bug back in)' : 'ZOMBIE: STILL WALKING (test passed with the bug back in) — make the test assert the exact behaviour the patch changes'}\n`);
  if (output) process.stdout.write(`${output.split('\n').slice(-40).join('\n')}\n`);
} finally {
  if (copied) await rm(destination, { force: true });
}
