import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeReport } from '../src/undertaker.mjs';
import { run } from '../src/exec.mjs';

const setup = async (t, ledger) => {
  const root = await mkdtemp(join(tmpdir(), 'undertaker-')); t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state'); const outDir = join(root, 'out'); const logPath = join(root, 'night.log');
  await (await import('node:fs/promises')).mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'ledger.json'), JSON.stringify(ledger));
  await writeFile(logPath, `${JSON.stringify({ ts: '2026-01-01T00:00:00Z', event: 'zombie_start' })}\n${JSON.stringify({ ts: '2026-01-01T01:00:00Z', event: 'stop', reason: 'queue_empty' })}\n`);
  return { stateDir, outDir, logPath };
};

test('writes an honest escaped morning report and receipts', async (t) => {
  process.env.GRAVEYARD_NO_SAY = '1';
  const paths = await setup(t, {
    buried: { state: 'buried', subject: '<script>alert(1)</script>', pr: 3, history: [{ state: 'examined', ts: '2026-01-01T00:00:00Z' }, { state: 'buried', ts: '2026-01-02T00:00:00Z' }], testFiles: ['test/a.test.mjs'] },
    wanted: { state: 'at_large', subject: 'wanted fix', attempt: 2, reason: 'judge_failed' },
    skipped: { state: 'skipped', subject: 'skip me', reason: 'not_walking' },
    mutant: { state: 'buried', kind: 'mutant', subject: 'mutant', pr: 4, history: [{ state: 'buried', ts: '2026-01-02T00:00:00Z' }] },
  });
  const result = await writeReport({ ...paths, ghRepo: 'owner/repo', sonarProject: 'key' });
  const html = await readFile(result.reportPath, 'utf8');
  assert.match(html, /Buried: 2 · At large: 1 · Turned away: 1 · Still digging: 0/);
  assert.match(html, /WANTED/); assert.doesNotMatch(html, /<script>alert/);
  assert.equal((html.match(/class="stone"/g) ?? []).length, 2);
  assert.equal(JSON.parse(await readFile(join(paths.outDir, 'receipts/buried.json'), 'utf8')).prUrl, 'https://github.com/owner/repo/pull/3');
  assert.equal(JSON.parse(await readFile(join(paths.outDir, 'receipts/mutant.json'), 'utf8')).id, 'mutant');
  const cli = await run(process.execPath, ['src/cli.mjs', 'report', '--state-dir', paths.stateDir, '--log', paths.logPath, '--out', join(paths.outDir, 'cli')]);
  assert.equal(cli.code, 0, cli.stderr); assert.match(cli.stdout, /report\.html/);
});

test('throws before writing on an unknown ledger state', async (t) => {
  const paths = await setup(t, { bad: { state: 'unknown' } });
  await assert.rejects(writeReport(paths), /Unknown ledger state/);
  await assert.rejects(readFile(join(paths.outDir, 'report.html')));
});
