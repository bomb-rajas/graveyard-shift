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
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const paths = await setup(t, {
    [sha]: { state: 'buried', subject: 'repair cache deletion', pr: 3, walking: true, fix_date: '2026-01-01T00:00:00Z', history: [{ state: 'buried', ts: '2026-01-02T00:00:00Z' }], testFiles: ['test/a.test.mjs'] },
    wanted: { state: 'at_large', subject: 'wanted fix', attempt: 2, reason: 'judge_failed', verdict: { pass: false, checks: { red: false } } },
    skipped: { state: 'skipped', subject: 'skip me', reason: 'not_walking', walking: false },
    digging: { state: 'dug' },
  });
  const result = await writeReport({ ...paths, ghRepo: 'owner/repo', sonarProject: 'key' });
  const html = await readFile(result.reportPath, 'utf8');
  assert.match(html, /Buried: 1/); assert.match(html, /At large: 1/); assert.match(html, /Turned away: 1/); assert.match(html, /Still digging: 1/);
  assert.match(html, /1 of 2 examined were walking/); assert.match(html, /Judge verdict failed/); assert.match(html, /0123456 · repair cache deletion/);
  assert.doesNotMatch(html.replace(/<[^>]*>/g, ''), /[a-f0-9]{40}/); assert.match(html, /Turned away at the gate/);
  const obituary = await readFile(result.obituaryPath, 'utf8'); assert.match(obituary, /1 was buried/); assert.match(obituary, /only headstone/); assert.ok(obituary.endsWith('\n'));
  const receipt = JSON.parse(await readFile(join(paths.outDir, `receipts/${sha}.json`), 'utf8'));
  assert.equal(receipt.prUrl, 'https://github.com/owner/repo/pull/3'); assert.equal(receipt.subject, 'repair cache deletion');
  const cli = await run(process.execPath, ['src/cli.mjs', 'report', '--state-dir', paths.stateDir, '--log', paths.logPath, '--out', join(paths.outDir, 'cli')]);
  assert.equal(cli.code, 0, cli.stderr); assert.match(cli.stdout, /report\.html/);
});

test('preserves numeric-looking prose and reports missing optional snapshots honestly', async (t) => {
  process.env.GRAVEYARD_NO_SAY = '1';
  const title = "Fix #34 Don't return undefined in SemVer.toString";
  const paths = await setup(t, { fix: { state: 'buried', subject: title, pr: { number: '34' }, epitaph: 'NaN and Infinity are valid prose' }, wanted: { state: 'at_large' } });
  const result = await writeReport(paths);
  const html = await readFile(result.reportPath, 'utf8');
  assert.ok(html.includes(title.replace("'", '&#39;')));
  assert.ok((await readFile(result.obituaryPath, 'utf8')).includes(title));
  assert.equal(JSON.parse(await readFile(join(paths.outDir, 'receipts/fix.json'), 'utf8')).subject, title);
  assert.match(html, /budget.json calls: unknown of no cap known/);
  assert.match(html, /snapshot: unknown \(unknown calls\)/);
  assert.match(html, /Attempts used: 0\/2/);
});

test('accepts historic numeric strings and call cap formats', async (t) => {
  for (const cap of [{ maxTirionCalls: '30' }, { tirionCallCap: 30 }, { options: { maxTirionCalls: 30 } }]) {
    const paths = await setup(t, { fix: { state: 'buried', pr: '34' }, wanted: { state: 'at_large', attempt: '2' } });
    await writeFile(join(paths.stateDir, 'budget.json'), JSON.stringify({ calls: '2' }));
    await writeFile(join(paths.stateDir, 'spend.json'), JSON.stringify({ calls: '2', usd: '0.25' }));
    await writeFile(paths.logPath, `${JSON.stringify({ event: 'start', ...cap })}\n${JSON.stringify({ event: 'autopsy', attempt: '1' })}\n`);
    const result = await writeReport(paths);
    const html = await readFile(result.reportPath, 'utf8');
    assert.match(html, /budget.json calls: 2 of 30/);
    assert.match(html, /snapshot: \$0.25 \(2 calls\)/);
    assert.match(html, /Attempts used: 2\/2/);
  }
});

test('rejects invalid numeric inputs before creating any report files', async (t) => {
  const cases = [
    ...['NaN', 'undefined', 'Infinity', '', ' ', true, {}, [], -1, 1e309].map((value) => ['budget', value]),
    ['budget', 1.5], ['spendCalls', 'Infinity'], ['spendCalls', 1.5], ['usd', 'NaN'], ['usd', -0.1],
    ['pr', 'undefined'], ['pr', 0], ['pr', -1], ['pr', 1.5], ['prObject', {}], ['prObject', { number: 'Infinity' }],
    ['attempt', 'NaN'], ['attempt', -1], ['attempt', 1.5], ['autopsy', 'Infinity'], ['autopsy', {}],
    ['cap', 'Infinity'], ['legacyCap', -1], ['nestedCap', 'undefined'],
  ];
  for (const [field, value] of cases) {
    await t.test(`${field}: ${JSON.stringify(value)}`, async (t) => {
      const ledger = { wanted: { state: 'at_large' } };
      if (field === 'pr' || field === 'prObject') ledger.wanted.pr = value;
      if (field === 'attempt') ledger.wanted.attempt = value;
      const paths = await setup(t, ledger);
      if (field === 'budget') await writeFile(join(paths.stateDir, 'budget.json'), value === Infinity ? '{"calls":1e309}' : JSON.stringify({ calls: value }));
      if (field === 'spendCalls' || field === 'usd') await writeFile(join(paths.stateDir, 'spend.json'), JSON.stringify({ [field === 'usd' ? 'usd' : 'calls']: value }));
      if (['cap', 'legacyCap', 'nestedCap', 'autopsy'].includes(field)) {
        const event = field === 'autopsy' ? { event: 'autopsy', attempt: value } : { event: 'start', ...(field === 'nestedCap' ? { options: { maxTirionCalls: value } } : { [field === 'cap' ? 'maxTirionCalls' : 'tirionCallCap']: value }) };
        await writeFile(paths.logPath, `${JSON.stringify(event)}\n`);
      }
      await assert.rejects(writeReport(paths), /Invalid numeric value/);
      await assert.rejects(readFile(join(paths.outDir, 'report.html')), { code: 'ENOENT' });
      await assert.rejects(readFile(join(paths.outDir, 'obituary.txt')), { code: 'ENOENT' });
      await assert.rejects((await import('node:fs/promises')).stat(paths.outDir), { code: 'ENOENT' });
    });
  }
});

test('throws before writing on an unknown ledger state', async (t) => {
  const paths = await setup(t, { bad: { state: 'unknown' } });
  await assert.rejects(writeReport(paths), /Unknown ledger state/);
  await assert.rejects(readFile(join(paths.outDir, 'report.html')));
});
