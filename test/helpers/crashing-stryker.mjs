import { appendFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

// Fake Stryker for refill crash tests. A range containing GRAVEYARD_CRASH_MATCH exits with an
// out-of-memory style failure after starting a long-lived grandchild that inherits stdout.
// A range containing GRAVEYARD_HANG_MATCH never finishes. Other ranges run the normal fake.
const configPath = process.argv.at(-1);
const config = (await import(`file://${resolve(configPath)}`)).default;
const range = config.mutate[0];
const crash = process.env.GRAVEYARD_CRASH_MATCH;
const hang = process.env.GRAVEYARD_HANG_MATCH;

if (hang && range.includes(hang)) {
  setInterval(() => {}, 1000);
} else if (crash && range.includes(crash)) {
  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
  await appendFile(process.env.GRAVEYARD_WORKER_PIDS, `${worker.pid}\n`);
  console.error('FATAL ERROR: JavaScript heap out of memory');
  process.exit(1);
} else {
  await import('./fake-stryker.mjs');
}
