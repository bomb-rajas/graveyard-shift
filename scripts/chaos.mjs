#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, readFile, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { makeFixture } from '../fixtures/make-fixture.mjs';

const count = process.env.CHAOS_N === undefined ? 100 : Number(process.env.CHAOS_N);
const root = await mkdtemp(join(tmpdir(), 'graveyard-chaos-'));
let kills = 0; let buried = 0; let dupBranches = 0; let dupPrs = 0; let dupMerges = 0; let unfinished = false;
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const waitForExit = (child) => child.exitCode !== null ? Promise.resolve(child.exitCode) : child.signalCode !== null ? Promise.resolve(null) : new Promise((resolveExit) => child.once('exit', resolveExit));
try {
  for (let i = 0; i < count + 3; i++) {
    const iteration = join(root, String(i)); const fixture = await makeFixture(join(iteration, 'repo'));
    const stateDir = join(iteration, 'work'); const ghState = join(iteration, 'gh-state.json'); const marker = join(iteration, 'marker');
    const wrapper = join(iteration, 'tirion'); await mkdir(iteration, { recursive: true });
    await writeFile(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${resolve('test/helpers/fake-tirion.mjs')}" "$@"\n`); await chmod(wrapper, 0o755);
    const args = [resolve('src/cli.mjs'), 'night', '--repo', fixture.repoDir, '--test-cmd', 'node --test "test/**/*.test.mjs"', '--test-file-cmd', 'node --test {files}', '--state-dir', stateDir, '--tag', 'chaos', '--gh-repo', 'fixture/graveyard', '--sonar-project', 'fixture', '--max-tirion-calls', '10'];
    const env = { ...process.env, GRAVEYARD_SCRIPTED_MODEL: '1', GRAVEYARD_FAKE_SONAR: '1', GRAVEYARD_TIRION_BIN: wrapper, GRAVEYARD_GH_BIN: resolve('scripts/fakes/gh.mjs'), GRAVEYARD_GH_STATE: ghState, GRAVEYARD_CHAOS_MARKER: marker, GRAVEYARD_GIT_PUSH_CMD: `"${process.execPath}" "${resolve('scripts/fakes/git-push.mjs')}"`, ...(i >= count ? { CHAOS_SLOW: '1' } : {}) };
    const childArgs = [process.execPath, ...args];
    const first = spawn(childArgs[0], childArgs.slice(1), { env, stdio: 'ignore' });
    if (i >= count) {
      const target = ['push', 'pr_create', 'pr_merge'][i - count];
      for (let tries = 0; tries < 500; tries++) { try { if ((await readFile(marker, 'utf8')).includes(`start ${target}`)) break; } catch {} await sleep(10); }
      if (first.exitCode === null) { first.kill('SIGKILL'); kills++; }
    } else {
      await sleep(50 + Math.floor(Math.random() * 2951));
      if (first.exitCode === null) { first.kill('SIGKILL'); kills++; }
    }
    await waitForExit(first);
    const resumed = spawn(childArgs[0], childArgs.slice(1), { env, stdio: 'ignore' });
    const code = await waitForExit(resumed);
    if (code !== 0) { console.error(`chaos iteration ${i + 1} failed`); process.exitCode = 1; break; }
    let ledger = {}; try { ledger = JSON.parse(await readFile(join(stateDir, 'ledger.json'), 'utf8')); } catch {}
    for (const entry of Object.values(ledger)) { if (entry.state === 'buried') buried++; else if (!['skipped', 'at_large'].includes(entry.state)) unfinished = true; }
    let gh = {}; try { gh = JSON.parse(await readFile(ghState, 'utf8')); } catch {}
    dupBranches += Math.max(0, (gh.pushes ?? []).length - new Set((gh.pushes ?? []).map((x) => x.branch)).size);
    dupPrs += Math.max(0, (gh.prs ?? []).length - new Set((gh.prs ?? []).map((x) => x.branch)).size);
    dupMerges += Math.max(0, (gh.merges ?? []).length - new Set(gh.merges ?? []).size);
  }
} finally { await rm(root, { recursive: true, force: true }); }
console.log(`chaos: ${kills} kills, buried=${buried}, dup_branches=${dupBranches}, dup_prs=${dupPrs}, dup_merges=${dupMerges}`);
if (dupBranches || dupPrs || dupMerges || unfinished) process.exitCode = 1;
