import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { run } from '../src/exec.mjs';

export async function makeFixture(dir) {
  await mkdir(dir, { recursive: true });
  const git = async (...args) => {
    const result = await run('git', ['-C', dir, ...args], { env: { ...process.env, GIT_CEILING_DIRECTORIES: resolve(dirname(dir)) } });
    if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  const commit = async (message, date) => {
    const result = await run('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-am', message], {
      env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_CEILING_DIRECTORIES: resolve(dirname(dir)) },
    });
    if (result.code !== 0) throw new Error(`git commit failed: ${result.stderr}`);
    return git('rev-parse', 'HEAD');
  };
  await git('init', '-q');
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'test'), { recursive: true });
  await writeFile(join(dir, 'src/math.mjs'), 'export function clamp(value, min, max) {\n  return Math.min(max, value);\n}\n\nexport function average(values) {\n  return values.reduce((sum, value) => sum + value, 0) / values.length;\n}\n');
  await writeFile(join(dir, 'test/math.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { clamp, average } from '../src/math.mjs';\ntest('clamp upper bound', () => assert.equal(clamp(12, 0, 10), 10));\ntest('average numbers', () => assert.equal(average([2, 4]), 3));\n");
  await writeFile(join(dir, 'README.md'), 'Fixture repository.\n');
  await git('add', '.');
  const baseCommit = await run('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'chore: fixture baseline'], { env: { GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z', GIT_CEILING_DIRECTORIES: resolve(dirname(dir)) } });
  if (baseCommit.code !== 0) throw new Error(baseCommit.stderr);

  await writeFile(join(dir, 'src/math.mjs'), 'export function clamp(value, min, max) {\n  return Math.min(max, Math.max(min, value));\n}\n\nexport function average(values) {\n  return values.reduce((sum, value) => sum + value, 0) / values.length;\n}\n');
  await git('add', 'src/math.mjs');
  const walkingSha = await commit('fix: clamp lower bound', '2020-01-02T00:00:00Z');

  await writeFile(join(dir, 'src/math.mjs'), 'export function clamp(value, min, max) {\n  return Math.min(max, Math.max(min, value));\n}\n\nexport function average(values) {\n  if (values.length === 0) return 0;\n  return values.reduce((sum, value) => sum + value, 0) / values.length;\n}\n');
  await writeFile(join(dir, 'test/math.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { clamp, average } from '../src/math.mjs';\ntest('clamp upper bound', () => assert.equal(clamp(12, 0, 10), 10));\ntest('average numbers', () => assert.equal(average([2, 4]), 3));\ntest('average empty list', () => assert.equal(average([]), 0));\n");
  await git('add', '.');
  const protectedSha = await commit('fix: define empty average', '2020-01-03T00:00:00Z');

  await writeFile(join(dir, 'README.md'), 'Fixture repository; typo fixed.\n');
  await git('add', 'README.md');
  const result = await run('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fix: typo in docs'], { env: { GIT_AUTHOR_DATE: '2020-01-04T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-04T00:00:00Z', GIT_CEILING_DIRECTORIES: resolve(dirname(dir)) } });
  if (result.code !== 0) throw new Error(result.stderr);
  const docsSha = await git('rev-parse', 'HEAD');
  return { repoDir: dir, walkingSha, protectedSha, docsSha };
}
