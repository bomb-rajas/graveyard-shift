import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { run, runWithInput } from './exec.mjs';
import { digZombie } from './gravedigger.mjs';

function safeTestPath(file, testDir) {
  if (typeof file !== 'string' || !file || isAbsolute(file)) return false;
  const parts = file.replaceAll('\\', '/').split('/');
  if (parts.includes('..')) return false;
  const root = resolve(testDir);
  const target = resolve(file);
  const rel = relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function git(repoDir, args, options = {}) {
  const result = await run('git', ['-C', repoDir, ...args], options);
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result;
}

export async function exhume({ sha, receiptsDir = 'runs', repoDir, testFileCmd, testDir = 'test' }) {
  if (typeof sha !== 'string' || sha.length < 7 || !/^[0-9a-f]+$/i.test(sha)) throw new Error('sha must be at least 7 hexadecimal characters');
  if (!repoDir || !testFileCmd) throw new Error('repoDir and testFileCmd are required');
  const receiptsRoot = resolve(receiptsDir);
  const runDirs = await readdir(receiptsRoot, { withFileTypes: true });
  const matches = [];
  const directFiles = runDirs.filter((entry) => entry.isFile() && entry.name.endsWith('.json'));
  for (const entry of directFiles) {
    const path = join(receiptsRoot, entry.name);
    const receipt = JSON.parse(await readFile(path, 'utf8'));
    if (typeof receipt.id === 'string' && receipt.id.startsWith(sha)) matches.push({ receipt, path });
  }
  for (const entry of runDirs) {
    if (!entry.isDirectory()) continue;
    const receiptDir = join(receiptsRoot, entry.name, 'receipts');
    let files;
    try { files = await readdir(receiptDir); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      const path = join(receiptDir, name);
      const receipt = JSON.parse(await readFile(path, 'utf8'));
      if (typeof receipt.id === 'string' && receipt.id.startsWith(sha)) matches.push({ receipt, path });
    }
  }
  matches.sort((a, b) => String(b.receipt.buriedTs ?? '').localeCompare(String(a.receipt.buriedTs ?? '')));
  const receipt = matches[0]?.receipt;
  if (!receipt) throw new Error(`no receipt found for ${sha}`);
  if (!Array.isArray(receipt.testFiles) || receipt.testFiles.some((file) => !safeTestPath(file, testDir))) throw new Error('receipt contains an unsafe testFiles path');
  const root = resolve(repoDir);
  const tempParent = join(root, '.git');
  const tempDir = await mkdtemp(join(tempParent, 'exhume-')).catch(() => mkdtemp(join(tmpdir(), 'graveyard-exhume-')));
  const worktrees = [join(tempDir, 'zombie'), join(tempDir, 'today')];
  const cleanup = async () => {
    for (const worktree of new Set(worktrees)) {
      await run('git', ['-C', repoDir, 'worktree', 'remove', '--force', worktree]);
      await rm(worktree, { recursive: true, force: true });
    }
    await rm(tempDir, { recursive: true, force: true });
  };
  try {
    if (receipt.kind === 'mutant') {
      for (const worktree of worktrees) await git(repoDir, ['worktree', 'add', '--detach', worktree, 'HEAD']);
      const patch = await readFile(isAbsolute(receipt.patchPath) ? receipt.patchPath : resolve(receipt.patchPath));
      const applied = await runWithInput('git', ['-C', worktrees[0], 'apply'], patch, { cwd: worktrees[0] });
      if (applied.code !== 0) throw new Error(`receipt patch failed: ${applied.stderr}`);
    } else {
      const dug = await digZombie(repoDir, receipt.id, tempDir);
      if (dug.status !== 'dug') throw new Error(`could not replay fix receipt: ${dug.reason}`);
      worktrees[0] = dug.worktree;
      await git(repoDir, ['worktree', 'add', '--detach', worktrees[1], 'HEAD']);
    }
    for (const worktree of worktrees) {
      for (const file of receipt.testFiles) {
        const target = join(worktree, file);
        let contents;
        try { contents = (await git(repoDir, ['show', `HEAD:${file}`])).stdout; }
        catch { contents = await readFile(join(root, file), 'utf8'); }
        const { mkdir } = await import('node:fs/promises');
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, contents);
      }
    }
    const execute = async (worktree) => {
      const command = testFileCmd.replaceAll('{files}', receipt.testFiles.map((file) => join(worktree, file)).join(' '));
      const result = await run('sh', ['-c', command], { cwd: worktree, maxBytes: Infinity });
      return { code: result.code, log: `${result.stdout}${result.stderr}` };
    };
    const [red, green] = await Promise.all([execute(worktrees[0]), execute(worktrees[1])]);
    return { sha: receipt.id, subject: receipt.subject, red, green, verdict: red.code !== 0 && green.code === 0 ? 'REPLAYED' : 'MISMATCH', prUrl: receipt.prUrl, sonarUrl: receipt.sonarUrl };
  } finally { await cleanup(); }
}
