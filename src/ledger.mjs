import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const states = new Set(['dug', 'examined', 'exorcising', 'judged', 'buried', 'at_large', 'skipped']);

export async function openLedger(path) {
  let entries = {};
  try {
    entries = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const get = (sha) => entries[sha];
  const all = () => Object.values(entries);
  const set = async (sha, patch) => {
    if (patch.state !== undefined && !states.has(patch.state)) throw new Error(`Invalid ledger state: ${patch.state}`);
    const previous = entries[sha] ?? {};
    const history = [...(previous.history ?? [])];
    if (patch.state !== undefined && patch.state !== previous.state) history.push({ state: patch.state, ts: new Date().toISOString() });
    entries = { ...entries, [sha]: { ...previous, ...patch, history } };
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
    await rename(temporary, path);
    return entries[sha];
  };
  return { get, set, all };
}
