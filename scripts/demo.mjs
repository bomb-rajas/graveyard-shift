#!/usr/bin/env node
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { makeFixture } from '../fixtures/make-fixture.mjs';

const root = resolve('.demo');
const repoDir = join(root, 'repo');
if (process.argv.includes('--reset')) await rm(root, { recursive: true, force: true });
await mkdir(root, { recursive: true });
let fixture;
try {
  const head = await (await import('../src/exec.mjs')).run('git', ['-C', repoDir, 'rev-parse', 'HEAD']);
  if (head.code !== 0) throw new Error('no fixture');
  fixture = { repoDir };
} catch { fixture = await makeFixture(repoDir); }
const tirionWrapper = join(root, 'bin-tirion');
await writeFile(tirionWrapper, `#!/bin/sh\nexec "${process.execPath}" "${join(process.cwd(), 'test/helpers/fake-tirion.mjs')}" "$@"\n`);
await chmod(tirionWrapper, 0o755);
const ghBin = join(process.cwd(), 'scripts/fakes/gh.mjs');
const pushCmd = `"${process.execPath}" "${join(process.cwd(), 'scripts/fakes/git-push.mjs')}"`;
await chmod(ghBin, 0o755);
const args = [join(process.cwd(), 'src/cli.mjs'), 'night', '--repo', repoDir, '--test-cmd', 'node --test "test/**/*.test.mjs"', '--test-file-cmd', 'node --test {files}', '--state-dir', join(root, 'work'), '--tag', 'demo', '--gh-repo', 'fixture/graveyard', '--sonar-project', 'fixture'];
const child = spawn(process.execPath, args, { cwd: process.cwd(), env: { ...process.env, GRAVEYARD_SCRIPTED_MODEL: '1', GRAVEYARD_FAKE_SONAR: '1', GRAVEYARD_TIRION_BIN: tirionWrapper, GRAVEYARD_GH_BIN: ghBin, GRAVEYARD_GH_STATE: join(root, 'gh-state.json'), GRAVEYARD_GIT_PUSH_CMD: pushCmd }, stdio: 'inherit' });
const code = await new Promise((resolveCode) => child.once('exit', (value) => resolveCode(value ?? 1)));
if (code !== 0) process.exitCode = code;
else {
  try { const log = await readFile(join(root, 'work', 'ledger.json'), 'utf8'); console.log(`demo complete: ${fixture.repoDir}; ledger entries=${Object.keys(JSON.parse(log)).length}`); }
  catch { console.log(`demo complete: ${fixture.repoDir}`); }
  const reportDirs = (await (await import('node:fs/promises')).readdir(join(process.cwd(), 'runs'), { withFileTypes: true })).filter((entry) => entry.isDirectory() && entry.name.startsWith('demo-')).sort((a, b) => b.name.localeCompare(a.name));
  if (reportDirs[0]) console.log(`report: ${join(process.cwd(), 'runs', reportDirs[0].name, 'report.html')}`);
}
