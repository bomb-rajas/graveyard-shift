import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleStepFailure, parseCoronerDecision } from '../src/coroner.mjs';

test('Coroner strictly parses a decision and retries unparseable answers while retries remain', () => {
  assert.deepEqual(parseCoronerDecision('cause: transient spawn issue; decision: retry', true), { cause: 'transient spawn issue', decision: 'retry' });
  assert.deepEqual(parseCoronerDecision('maybe retry later', true), { cause: 'unparseable_coroner_response', decision: 'retry' });
  assert.equal(parseCoronerDecision('maybe retry later', false).decision, 'skip');
});

test('Coroner appends an autopsy and a run-log event on failure', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'graveyard-autopsy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events = [];
  const decision = await handleStepFailure({ error: new Error('boom'), sha: 'sha1', step: 'judge', attempt: 1, retriesRemain: true, stateDir: dir, runLog: async (...args) => events.push(args), decide: async () => 'cause: test crash; decision: retry' });
  const records = (await readFile(join(dir, 'autopsies.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(decision.decision, 'retry');
  assert.equal(records[0].error, 'boom');
  assert.deepEqual(events[0].slice(0, 1), ['autopsy']);
});
