import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

test('small chaos scenario exits successfully', { timeout: 60000 }, async () => {
  const child = spawn(process.execPath, ['scripts/chaos.mjs'], { env: { ...process.env, CHAOS_N: '5' }, stdio: 'pipe' });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(code, 0, stderr);
  assert.match(stdout, /chaos: 5 randomized SIGKILL\/restart cycles completed/);
});
