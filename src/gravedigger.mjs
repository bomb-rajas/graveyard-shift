import { appendFile, lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { run, runWithInput } from './exec.mjs';
import { isTestFile } from './paths.mjs';

export function isSourceFile(path) {
  const normalized = path.replaceAll('\\', '/').replace(/^\.\//, '');
  const parts = normalized.split('/');
  const basename = parts.at(-1) ?? '';
  if (parts.some((part) => ['docs', '.github'].includes(part))) return false;
  if (/\.md$/i.test(basename) || /\.json$/i.test(basename) || isTestFile(path)) return false;
  return true;
}

async function changedFiles(repoDir, sha) {
  const result = await run('git', ['--literal-pathspecs', '-c', 'core.quotepath=off', 'diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--no-renames', sha], { cwd: repoDir });
  return result.code === 0 ? result.stdout.split('\0').filter(Boolean) : [];
}

export async function listFixCommits(repoDir, { limit = 500 } = {}) {
  if (limit <= 0) return [];
  const result = await run('git', ['log', '--no-merges', '--grep=fix', '-i', '--format=%H%x00%s%x00%cI%x00'], { cwd: repoDir, maxBytes: Infinity });
  if (result.code !== 0) throw new Error(`git log failed: ${result.stderr}`);
  const commits = [];
  const blocks = result.stdout.split(/\r?\n(?=[0-9a-f]{40}\0)/);
  for (const block of blocks) {
    const match = block.match(/^([0-9a-f]{40})\0([^\0]*)\0([^\0]*)\0?/);
    if (!match || !/\bfix/i.test(match[2])) continue;
    const files = await changedFiles(repoDir, match[1]);
    const sourceFiles = files.filter(isSourceFile);
    if (sourceFiles.length) commits.push({ sha: match[1], subject: match[2], date: match[3], sourceFiles });
    if (commits.length >= limit) break;
  }
  return commits;
}

async function removeWorktree(repoDir, worktree) {
  await run('git', ['worktree', 'remove', '--force', worktree], { cwd: repoDir });
  await rm(worktree, { recursive: true, force: true });
}

export async function prepareWorktree(repoDir, worktree) {
  try { await lstat(join(repoDir, 'node_modules')); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const modules = join(worktree, 'node_modules');
  let hasModules = true;
  try { await lstat(modules); } catch (error) { if (error.code === 'ENOENT') hasModules = false; else throw error; }
  if (!hasModules) await symlink(resolve(repoDir, 'node_modules'), modules, process.platform === 'win32' ? 'junction' : 'dir');
  const excludeResult = await run('git', ['-C', worktree, 'rev-parse', '--git-path', 'info/exclude']);
  if (excludeResult.code === 0) {
    // shortcut: this edits the shared exclude file for linked worktrees.
    const excludePath = resolve(worktree, excludeResult.stdout.trim());
    await mkdir(join(excludePath, '..'), { recursive: true });
    let content = '';
    try { content = await readFile(excludePath, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!content.split(/\r?\n/).includes('node_modules')) {
      await appendFile(excludePath, `${content.endsWith('\n') || !content ? '' : '\n'}node_modules\n`, 'utf8');
    }
  }
}

export async function digZombie(repoDir, sha, workDir) {
  await mkdir(workDir, { recursive: true });
  const worktree = resolve(workDir, sha);
  await removeWorktree(repoDir, worktree);
  const added = await run('git', ['worktree', 'add', '--detach', worktree, 'HEAD'], { cwd: repoDir });
  if (added.code !== 0) return { status: 'skipped', reason: 'worktree' };
  await prepareWorktree(repoDir, worktree);
  const parent = await run('git', ['rev-list', '--parents', '-n', '1', sha], { cwd: repoDir });
  if (parent.code !== 0 || parent.stdout.trim().split(/\s+/).length < 2) {
    await removeWorktree(repoDir, worktree);
    return { status: 'skipped', reason: 'root_commit' };
  }
  const files = (await changedFiles(repoDir, sha)).filter(isSourceFile);
  if (!files.length) {
    await removeWorktree(repoDir, worktree);
    return { status: 'skipped', reason: 'no_source_files' };
  }
  const shown = await run('git', ['--literal-pathspecs', '-c', 'core.quotepath=off', 'diff-tree', '-p', '--no-ext-diff', '--no-textconv', '--binary', '--no-renames', `${sha}^`, sha, '--', ...files], { cwd: repoDir, encoding: 'buffer', maxBytes: Infinity });
  if (shown.code !== 0 || !shown.stdout.length) {
    await removeWorktree(repoDir, worktree);
    return { status: 'skipped', reason: 'no_patch' };
  }
  const patch = shown.stdout;
  await writeFile(join(workDir, `${sha}.patch`), patch);
  const applied = await runWithInput('git', ['apply', '-R'], patch, { cwd: worktree });
  if (applied.code !== 0) {
    await removeWorktree(repoDir, worktree);
    return { status: 'skipped', reason: 'conflict' };
  }
  return { status: 'dug', worktree, patch };
}
