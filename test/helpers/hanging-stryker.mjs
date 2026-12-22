import { appendFile, readFile } from 'node:fs/promises';

// Fake Stryker for signal tests. Each start appends its pid to GRAVEYARD_START_LOG. The first start
// exits like an out-of-memory crash when GRAVEYARD_CRASH_FIRST=1; every other start never finishes.
const log = process.env.GRAVEYARD_START_LOG;
const LF = String.fromCharCode(10);
await appendFile(log, `${process.pid}${LF}`);
const starts = (await readFile(log, 'utf8')).split(LF).filter(Boolean).length;
if (process.env.GRAVEYARD_CRASH_FIRST === '1' && starts === 1) {
  console.error('FATAL ERROR: JavaScript heap out of memory');
  process.exit(1);
}
setInterval(() => {}, 1000);
