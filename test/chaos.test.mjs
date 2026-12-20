import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

test('targeted publish chaos scenarios recover cleanly', { timeout: 120000 }, async () => {
  const child = spawn(process.execPath, ['scripts/chaos.mjs'], { env: { ...process.env, CHAOS_N: '0' }, stdio: 'pipe' });
  let stdout = ''; let stderr = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(code, 0, stderr);
  assert.match(stdout, /chaos: [0-9]+ kills, buried=[0-9]+, dup_branches=0, dup_prs=0, dup_merges=0/);
});
