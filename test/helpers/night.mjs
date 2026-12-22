import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFixture } from '../../fixtures/make-fixture.mjs';
import { openLedger } from '../../src/ledger.mjs';

export const ROOT = process.cwd();
export const LF = String.fromCharCode(10);
export const TERMINAL = ['buried', 'at_large', 'skipped'];
export const TEST_CMD = `node --test 'test/**/*.test.mjs'`;
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };

export async function startedPids(path) {
  try { return (await readFile(path, 'utf8')).split(LF).filter(Boolean).map(Number); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

export const SURVIVOR_SOURCE = [
  "import { mkdir, writeFile } from 'node:fs/promises';",
  'const config = (await import(`file://${process.argv.at(-1)}`)).default;',
  "const survivor = !config.mutate[0].startsWith('src/second/');",
  "const files = survivor ? { 'src/math.mjs': { mutants: [{ id: 1, mutatorName: 'ArithmeticOperator', location: { start: { line: 2, column: 10 }, end: { line: 2, column: 46 } }, replacement: 'Math.min(max, value)', status: 'Survived' }] } } : {};",
  "await mkdir('reports/mutation', { recursive: true });",
  "await writeFile('reports/mutation/mutation.json', JSON.stringify({ files }));",
].join(LF);

export async function setupDir(t, name) {
  const dir = await mkdtemp(join(tmpdir(), name));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// Sets env values (undefined deletes), changes into dir for runs/ output, and restores both afterwards.
export async function withEnv(t, dir, values) {
  const saved = {};
  for (const key of Object.keys(values)) saved[key] = process.env[key];
  t.after(() => {
    process.chdir(ROOT);
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
  for (const [key, value] of Object.entries(values)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  process.chdir(dir);
}

// A directory of fake commands (shell scripts) to put first on PATH.
export async function fakeBin(dir, commands) {
  const bin = join(dir, 'fake-bin');
  await mkdir(bin, { recursive: true });
  for (const [name, body] of Object.entries(commands)) {
    const path = join(bin, name);
    await writeFile(path, `#!/bin/sh${LF}${body}${LF}`);
    await chmod(path, 0o755);
  }
  return bin;
}

export async function nightEvents(dir) {
  const names = (await readdir(join(dir, 'runs'))).filter((name) => name.startsWith('night-') && !name.startsWith('night-interrupted-') && name.endsWith('.log')).sort();
  const name = names.at(-1);
  if (!name) return [];
  const text = await readFile(join(dir, 'runs', name), 'utf8');
  return text.trim().split(LF).map((line) => JSON.parse(line));
}

// Fixture-backed workflow runs: the zombie's state must survive a slot that ends in 'interrupted' or 'hours'.
export async function fixtureZombie(t, prefix = 'graveyard-zombie-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = await makeFixture(join(dir, 'repo'));
  const stateDir = join(dir, 'state');
  const ledger = await openLedger(join(stateDir, 'ledger.json'));
  const events = [];
  const oldGh = process.env.GRAVEYARD_GH_STATE; const oldPush = process.env.GRAVEYARD_GIT_PUSH_CMD;
  process.env.GRAVEYARD_GH_STATE = join(dir, 'gh-state.json');
  process.env.GRAVEYARD_GIT_PUSH_CMD = `"${process.execPath}" "${join(ROOT, 'scripts/fakes/git-push.mjs')}"`;
  t.after(() => {
    if (oldGh === undefined) delete process.env.GRAVEYARD_GH_STATE; else process.env.GRAVEYARD_GH_STATE = oldGh;
    if (oldPush === undefined) delete process.env.GRAVEYARD_GIT_PUSH_CMD; else process.env.GRAVEYARD_GIT_PUSH_CMD = oldPush;
  });
  const deps = {
    repoDir: fixture.repoDir, stateDir, ledger, commit: { sha: fixture.walkingSha, subject: 'fix: clamp lower bound' },
    testCmd: 'node --test "test/**/*.test.mjs"', testFileCmd: 'node --test {files}', classify: async () => true,
    dryRun: false, ghRepo: 'fixture/repo', ghBin: join(ROOT, 'scripts/fakes/gh.mjs'),
    runLog: async (event, data) => events.push({ event, data }),
  };
  return { sha: fixture.walkingSha, ledger, events, deps };
}

export const KILL = "import test from 'node:test'; import assert from 'node:assert/strict'; import { clamp } from '../src/math.mjs'; test('lower clamp', () => assert.equal(clamp(-2, 0, 10), 0));\n";
export const killing = async ({ branchDir }) => {
  await writeFile(join(branchDir, 'test/pace-kill.test.mjs'), KILL);
  return { ok: true, testFiles: ['test/pace-kill.test.mjs'] };
};
export const passing = async ({ branchDir }) => {
  await writeFile(join(branchDir, 'test/pace-pass.test.mjs'), "import test from 'node:test'; test('passes', () => {});\n");
  return { ok: true, testFiles: ['test/pace-pass.test.mjs'] };
};
export const slotsOf = (...slots) => async () => slots.shift();
export const okGate = async () => ({ status: 'OK', conditions: [] });
