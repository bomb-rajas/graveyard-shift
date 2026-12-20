import { cp, mkdir, readFile, realpath, rm, rmdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { run } from '../src/exec.mjs';
import { containsBannedSource, loadFailure } from '../src/judge.mjs';
import { isTestFile } from '../src/paths.mjs';

const relativePath = process.argv[2];
const zombieDir = process.env.GRAVEYARD_ZOMBIE_DIR;
const testFileCmd = process.env.GRAVEYARD_TEST_FILE_CMD;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

if (!relativePath || process.argv.length !== 3 || !/^[A-Za-z0-9._/-]+$/.test(relativePath) || isAbsolute(relativePath) || relativePath.includes('\\') || relativePath.split('/').includes('..') || posix.normalize(relativePath) !== relativePath || relativePath === '.' || !isTestFile(relativePath)) fail('Expected one relative test-file path using only letters, numbers, dots, underscores, slashes, and hyphens.');
if (!zombieDir || !testFileCmd) fail('GRAVEYARD_ZOMBIE_DIR and GRAVEYARD_TEST_FILE_CMD are required.');
const validatedPath = relativePath;

const branchDir = process.cwd();
const source = resolve(branchDir, validatedPath);
if (!source.startsWith(`${resolve(branchDir)}/`)) fail('Test path must stay inside the branch worktree.');
const tracked = await run('git', ['ls-files', '--error-unmatch', '--', validatedPath], { cwd: branchDir });
if (tracked.code === 0) fail('Refusing to copy a test tracked at HEAD.');
if (tracked.code !== 1) fail(`Could not check whether the test is tracked: ${tracked.stderr}`);
try {
  if (!(await stat(source)).isFile()) fail('Test path is not a file.');
} catch { fail('Test file does not exist in the branch worktree.'); }

const zombieRoot = resolve(zombieDir);
const destination = resolve(zombieRoot, validatedPath);
if (!destination.startsWith(`${zombieRoot}${sep}`)) fail('Test path must stay inside the zombie worktree.');
let copied = false;
const createdDirs = [];
try {
  let existing = false;
  try { await stat(destination); existing = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing) {
    const zombieTracked = await run('git', ['ls-files', '--error-unmatch', '--', validatedPath], { cwd: zombieRoot });
    if (zombieTracked.code === 0) fail('Refusing to overwrite a tracked file in the zombie worktree.');
    if (zombieTracked.code !== 1) fail(`Could not check whether the zombie file is tracked: ${zombieTracked.stderr}`);
    await rm(destination, { force: true });
  }
  const text = await readFile(source, 'utf8');
  if (containsBannedSource(text)) fail('Refusing test: source-as-text or a banned API token was found.');
  const parent = dirname(destination);
  let directory = parent;
  while (directory !== zombieRoot && directory.startsWith(`${zombieRoot}${sep}`)) {
    try { await stat(directory); break; } catch (error) { if (error.code !== 'ENOENT') throw error; createdDirs.push(directory); directory = dirname(directory); }
  }
  await mkdir(parent, { recursive: true });
  const realRoot = await realpath(zombieRoot);
  const realParent = await realpath(parent);
  const parentRelative = relative(realRoot, realParent);
  if (parentRelative === '..' || parentRelative.startsWith(`..${sep}`) || isAbsolute(parentRelative)) fail('Test path must stay inside the zombie worktree.');
  await cp(source, destination);
  copied = true;
  const command = testFileCmd.replaceAll('{files}', '"$1"');
  const result = await run('sh', ['-c', command, 'sh', validatedPath], { cwd: zombieRoot, timeoutMs: 120000, env: { NODE_TEST_CONTEXT: undefined } });
  const output = `${result.stdout}${result.stderr}`.trimEnd();
  const loadReason = `${result.stdout}${result.stderr}`;
  const label = result.code !== 0 && !result.timedOut && !result.spawnError && !loadFailure.test(loadReason)
    ? 'ZOMBIE: KILLED (test failed with the bug back in)'
    : loadFailure.test(loadReason) ? `ZOMBIE: BROKEN TEST (${loadReason.match(loadFailure)?.[0]})` : 'ZOMBIE: STILL WALKING (test passed with the bug back in) — make the test assert the exact behaviour the patch changes';
  process.stdout.write(`${label}\n`);
  if (output) process.stdout.write(`${output.split('\n').slice(-40).join('\n')}\n`);
} finally {
  if (copied) await rm(destination, { force: true });
  for (const directory of createdDirs) { try { await rmdir(directory); } catch (error) { if (!['ENOTEMPTY', 'ENOENT'].includes(error.code)) throw error; } }
}
