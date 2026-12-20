import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { redactSecrets } from './runlog.mjs';

export function parseCoronerDecision(text, retriesRemain) {
  const match = /cause\s*:\s*([^\n;]+)[;\n, ]+decision\s*:\s*(retry|fallback_model|skip)\b/i.exec(String(text ?? ''));
  if (!match) return { cause: 'unparseable_coroner_response', decision: retriesRemain ? 'retry' : 'skip' };
  return { cause: match[1].trim().slice(0, 500), decision: match[2].toLowerCase() };
}

export async function recordAutopsy(path, autopsy) {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${redactSecrets(JSON.stringify({ ts: new Date().toISOString(), ...autopsy }))}\n`, 'utf8');
}

export async function handleStepFailure({ error, sha, step, attempt, retriesRemain, stateDir, runLog, decide }) {
  let response;
  try { response = await decide?.({ error: String(error?.message ?? error).slice(0, 2000), attempt, sha, step }); } catch {}
  const parsed = parseCoronerDecision(response, retriesRemain);
  const record = { sha, step, attempt, error: String(error?.message ?? error).slice(0, 2000), cause: parsed.cause, decision: parsed.decision };
  await recordAutopsy(`${stateDir}/autopsies.jsonl`, record);
  await runLog?.('autopsy', record);
  return parsed;
}
