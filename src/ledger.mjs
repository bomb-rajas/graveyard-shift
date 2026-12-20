import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

let temporaryCounter = 0;

const states = new Set(['dug', 'examined', 'exorcising', 'judged', 'buried', 'at_large', 'skipped']);

export async function openLedger(path) {
  let entries = {};
  let recoveredCorrupt = false;
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.getPrototypeOf(parsed) !== Object.prototype) throw new SyntaxError('Ledger must contain a plain object');
    entries = parsed;
  } catch (error) {
    if (error.code === 'ENOENT') {
      // New ledger.
    } else if (error instanceof SyntaxError) {
      recoveredCorrupt = true;
      await rename(path, `${path}.corrupt-${Date.now()}`);
    } else throw error;
  }
  let writes = Promise.resolve();
  const get = (sha) => entries[sha];
  const all = () => Object.values(entries);
  const set = (sha, patch) => {
    const operation = writes.then(async () => {
      if (patch.state !== undefined && !states.has(patch.state)) throw new Error(`Invalid ledger state: ${patch.state}`);
      const previous = entries[sha] ?? {};
      const history = [...(previous.history ?? [])];
      if (patch.state !== undefined && patch.state !== previous.state) history.push({ state: patch.state, ts: new Date().toISOString() });
      const updated = { ...entries, [sha]: { ...previous, ...patch, history } };
      await mkdir(dirname(path), { recursive: true });
      const temporary = `${path}.${process.pid}.${Date.now()}.${temporaryCounter++}.tmp`;
      try {
        await writeFile(temporary, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
        await rename(temporary, path);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
      entries = updated;
      return entries[sha];
    });
    writes = operation.catch(() => {});
    return operation;
  };
  return { get, set, all, recoveredCorrupt };
}
