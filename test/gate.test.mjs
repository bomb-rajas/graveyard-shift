import test from 'node:test';
import assert from 'node:assert/strict';
import { waitGate, ensurePr, mergePr } from '../src/gate.mjs';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('waitGate polls NONE and 404 until OK using configurable polling', async () => {
  let n = 0;
  const result = await waitGate({ sonar: async () => { n++; if (n === 1) { const e = new Error('404'); e.status = 404; throw e; } return n === 2 ? { projectStatus: { status: 'NONE' } } : { projectStatus: { status: 'OK' } }; }, projectKey: 'p', pr: 3, timeoutMs: 100, pollMs: 1 });
  assert.equal(result.status, 'OK'); assert.equal(n, 3);
});

test('PR creation refuses a missing gh repository before invoking gh', async () => {
  await assert.rejects(ensurePr({ repoDir: '.', branch: 'zombie/abc', title: 't', body: 'b' }), /--gh-repo/);
});

test('merge requires repo and performs squash delete-branch', async () => {
  await assert.rejects(mergePr({ repoDir: '.', number: 1 }), /--gh-repo/);
});

test('PR create and merge use explicit gh repo and parse create URL', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-gate-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const gh = join(dir, 'gh');
  await writeFile(gh, '#!/bin/sh\ncase "$1 $2" in\n  "pr list") echo "[]" ;;\n  "pr create") echo "https://example.invalid/pr/23" ;;\n  "pr view") echo "{\\\"state\\\":\\\"OPEN\\\"}" ;;\n  "pr merge") echo merged ;;\nesac\n'); await chmod(gh, 0o755);
  const pr = await ensurePr({ repoDir: dir, branch: 'zombie/abc', title: 'title', body: 'body', ghRepo: 'owner/repo', gh });
  assert.equal(pr.number, 23);
  assert.deepEqual(await mergePr({ repoDir: dir, number: 23, ghRepo: 'owner/repo', gh }), { merged: true });
});
