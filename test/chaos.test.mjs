import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

async function within(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

test('targeted publish chaos scenarios recover cleanly', { timeout: 120000 }, async () => {
  const child = spawn(process.execPath, ['scripts/chaos.mjs'], { env: { ...process.env, CHAOS_N: '0' }, stdio: 'pipe' });
  let closed = false;
  const completion = new Promise((resolve) => {
    child.once('error', (error) => { closed = true; resolve({ error }); });
    // close, unlike exit, guarantees that all piped output has been read.
    child.once('close', (code, signal) => { closed = true; resolve({ code, signal }); });
  });
  let stdout = ''; let stderr = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
  try {
    const result = await within(completion, 110000, 'Chaos child did not close within 110s');
    assert.ifError(result.error);
    assert.equal(result.signal, null, `Chaos child terminated by signal: ${result.signal}\n${stderr}`);
    assert.equal(result.code, 0, stderr);
    assert.match(stdout, /chaos: [0-9]+ kills, buried=[0-9]+, dup_branches=0, dup_prs=0, dup_merges=0/);
  } finally {
    if (!closed) {
      child.kill('SIGKILL');
      await within(completion, 5000, 'Chaos child did not close after cleanup SIGKILL');
    }
  }
});
