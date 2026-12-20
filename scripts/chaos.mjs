#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { makeFixture } from '../fixtures/make-fixture.mjs';

const count = Number(process.env.CHAOS_N || 100);
const root = await mkdtemp(join(tmpdir(), 'graveyard-chaos-'));
const fixture = await makeFixture(join(root, 'repo'));
const stateDir = join(root, 'work');
const cliArgs = [resolve('src/cli.mjs'), 'night', '--repo', fixture.repoDir, '--test-cmd', 'node --test test/', '--test-file-cmd', 'node --test {files}', '--state-dir', stateDir, '--tag', 'chaos', '--dry-run'];
const runCli = (kill) => new Promise((resolveCode) => {
  const child = spawn(process.execPath, cliArgs, { stdio: 'ignore', env: { ...process.env, GRAVEYARD_SCRIPTED_MODEL: '1' } });
  child.once('exit', (code) => resolveCode(code ?? 1));
  if (kill) setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 50 + Math.floor(Math.random() * 2951));
});
for (let i = 0; i < count; i += 1) {
  await rm(stateDir, { recursive: true, force: true });
  await runCli(true);
  const result = await runCli(false);
  if (result !== 0) { console.error(`chaos iteration ${i + 1} failed`); process.exitCode = 1; break; }
}
await rm(root, { recursive: true, force: true });
if (!process.exitCode) console.log(`chaos: ${count} randomized SIGKILL/restart cycles completed`);
