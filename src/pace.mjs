import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const MAX_SLEEP_MS = 30000;

export async function readBudget(path) {
  let text;
  try { text = await readFile(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return { calls: 0 }; throw error; }
  return JSON.parse(text);
}

async function writeBudget(path, budget) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, JSON.stringify(budget));
  await rename(`${path}.tmp`, path);
}

// Returns a guard that refuses (false) while a previous call is still running.
export function oneAtATime(task) {
  let inFlight = false;
  return async (...args) => {
    if (inFlight) return false;
    inFlight = true;
    try { return await task(...args); } finally { inFlight = false; }
  };
}

// Each call returns true (released), 'cap' (budget spent) or 'hours' (next slot is past the deadline).
export function createTirionPacer({ budgetPath, maxCalls, paceMs = 0, deadline = Infinity, now = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), cpuWork = async () => false, runLog = async () => {} }) {
  return async function consumeTirionCall(sha) {
    const budget = await readBudget(budgetPath);
    const calls = Number(budget.calls ?? 0);
    if (calls >= maxCalls) return 'cap';
    const last = Number(budget.lastCallAt);
    const dueAt = paceMs > 0 && calls > 0 && Number.isFinite(last) ? last + paceMs : now();
    const release = async () => {
      if (now() > deadline) return 'hours';
      await writeBudget(budgetPath, { calls: calls + 1, lastCallAt: now() });
      if (paceMs > 0) await runLog('tirion_slot_open', { sha, calls: calls + 1, max: maxCalls });
      return true;
    };
    if (now() >= dueAt) return release();
    if (dueAt > deadline) return 'hours';
    await runLog('tirion_slot_wait', { sha, next_at: new Date(dueAt).toISOString(), wait_s: Math.ceil((dueAt - now()) / 1000) });
    while (now() < dueAt) {
      if (await cpuWork()) continue;
      await sleep(Math.min(MAX_SLEEP_MS, dueAt - now()));
    }
    return release();
  };
}
