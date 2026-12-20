import { run } from './exec.mjs';

export async function inspectChanges(cwd) {
  const status = await run('git', ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignored'], { cwd });
  const entries = [];
  for (const record of status.stdout.split('\0').filter(Boolean)) {
    const code = record.slice(0, 2);
    const path = record.slice(3);
    if (path === 'node_modules' || path.startsWith('node_modules/')) continue;
    entries.push({ code, path });
  }
  const diff = await run('git', ['diff', '--numstat', 'HEAD'], { cwd });
  const deleted = diff.stdout.split(/\r?\n/).filter(Boolean).some((line) => {
    const [added, removed] = line.split('\t');
    return removed !== '0' && removed !== '-';
  });
  return { ok: status.code === 0 && diff.code === 0, entries, noDeletedLines: !deleted };
}
