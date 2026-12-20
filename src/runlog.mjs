import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export const redactSecrets = (value) => String(value)
  .replace(/(ghp_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|gho_[A-Za-z0-9_]+|x-access-token:[^\s@]+@)/g, '[REDACTED]')
  .replace(/((?:SONAR_TOKEN|GEMINI_API_KEY|GROQ_API_KEY|GH_TOKEN)[=:\s]+)[^\s,]+/gi, '$1[REDACTED]')
  .replace(/((?:"?(?:SONAR_TOKEN|GEMINI_API_KEY|GROQ_API_KEY|GH_TOKEN)"?)\s*:\s*")[^"]+/gi, '$1[REDACTED]');
const safeFields = (fields) => JSON.parse(redactSecrets(JSON.stringify(fields)));

export async function openRunLog(path) {
  await mkdir(dirname(path), { recursive: true });
  return async (event, fields = {}) => {
    const record = { ts: new Date().toISOString(), event, ...safeFields(fields) };
    await appendFile(path, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  };
}

export function teeRunLog(path, stream = process.stdout) {
  return async (event, fields = {}) => {
    const record = { ts: new Date().toISOString(), event, ...safeFields(fields) };
    const line = JSON.stringify(record);
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${line}\n`, 'utf8');
    stream.write(`${line}\n`);
    return record;
  };
}

export async function readRunLog(path) {
  const { readFile } = await import('node:fs/promises');
  try { return (await readFile(path, 'utf8')).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

export const appendRunLog = (path, event, fields) => openRunLog(path).then((log) => log(event, fields));
