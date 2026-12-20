import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { run, runWithInput } from './exec.mjs';

export function isSourceFile(path) {
  const normalized = path.replaceAll('\\', '/').replace(/^\.\//, '');
  const parts = normalized.split('/');
  const basename = parts.at(-1) ?? '';
  if (parts.some((part) => ['test', 'tests', '__tests__', 'docs', '.github'].includes(part))) return false;
  if (/\.md$/i.test(basename) || /\.json$/i.test(basename) || /\.(test|spec)\.[^.]+$/i.test(basename)) return false;
  return true;
}

async function changedFiles(repoDir, sha) {
  const result = await run('git', ['show', '--format=', '--name-only', sha], { cwd: repoDir });
  return result.code === 0 ? result.stdout.split(/\r?\n/).filter(Boolean) : [];
}

export async function listFixCommits(repoDir, { limit = 500 } = {}) {
  const result = await run('git', ['log', '--no-merges', `-n${limit}`, '--format=%H%x00%s%x00%cI%x00'], { cwd: repoDir });
  if (result.code !== 0) throw new Error(`git log failed: ${result.stderr}`);
  const commits = [];
  const blocks = result.stdout.split(/\r?\n(?=[0-9a-f]{40}\0)/);
  for (const block of blocks) {
    const match = block.match(/^([0-9a-f]{40})\0([^\0]*)\0([^\0]*)\0?/);
    if (!match || !/\bfix/i.test(match[2])) continue;
    const files = await changedFiles(repoDir, match[1]);
    const sourceFiles = files.filter(isSourceFile);
    if (sourceFiles.length) commits.push({ sha: match[1], subject: match[2], date: match[3], sourceFiles });
  }
  return commits;
}

async function removeWorktree(repoDir, worktree) {
  await run('git', ['worktree', 'remove', '--force', worktree], { cwd: repoDir });
  await rm(worktree, { recursive: true, force: true });
}

export async function digZombie(repoDir, sha, workDir) {
  await mkdir(workDir, { recursive: true });
  const worktree = resolve(workDir, sha);
  await removeWorktree(repoDir, worktree);
  const added = await run('git', ['worktree', 'add', '--detach', worktree, 'HEAD'], { cwd: repoDir });
  if (added.code !== 0) return { status: 'skipped', reason: 'worktree' };
  const files = (await changedFiles(repoDir, sha)).filter(isSourceFile);
  if (!files.length) {
    await removeWorktree(repoDir, worktree);
    return { status: 'skipped', reason: 'no_source_files' };
  }
  const shown = await run('git', ['show', '--format=', sha, '--', ...files], { cwd: repoDir });
  if (shown.code !== 0 || !shown.stdout) {
    await removeWorktree(repoDir, worktree);
    return { status: 'skipped', reason: 'no_patch' };
  }
  const patch = shown.stdout;
  await writeFile(join(workDir, `${sha}.patch`), patch, 'utf8');
  const applied = await runWithInput('git', ['apply', '-R'], patch, { cwd: worktree });
  if (applied.code !== 0) {
    await removeWorktree(repoDir, worktree);
    return { status: 'skipped', reason: 'conflict' };
  }
  return { status: 'dug', worktree, patch };
}
