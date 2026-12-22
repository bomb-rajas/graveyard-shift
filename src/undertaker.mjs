import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run } from './exec.mjs';

const STATES = new Set(['dug', 'examined', 'exorcising', 'judged', 'buried', 'at_large', 'skipped']);
const TERMINAL = new Set(['buried', 'at_large', 'skipped']);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const short = (value) => String(value ?? '').slice(0, 7);
const date = (value) => { if (!value) return 'unknown'; const parsed = new Date(value); return Number.isNaN(parsed.getTime()) ? 'unknown' : parsed.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' IST'; };
const asDate = (value) => { const n = Date.parse(value); return Number.isFinite(n) ? n : undefined; };
const readJson = async (path, fallback) => { try { return JSON.parse(await readFile(path, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return fallback; throw error; } };
const link = (url, text, label) => url ? `<a href="${esc(url)}"${label ? ` aria-label="${esc(label)}"` : ''}>${esc(text)}</a>` : '';
const stopLabels = { hours: 'time is up', max_zombies: 'max zombies reached', 'max-zombies': 'max zombies reached', usage_limit: 'Tirion usage limit reached', tirion_budget_spent: 'Tirion call cap spent', max_tirion_calls: 'Tirion call cap spent', globs_exhausted: 'every refill range tried, at least one succeeded', refill_failures: 'every refill range tried this night failed', refill_unavailable: 'refill setup kept failing', queue_empty: 'queue ran out' };
  const stopLabel = (reason) => stopLabels[reason] ?? String(reason);
  const plural = (n, singular, pluralForm = `${singular}s`) => `${n} ${n === 1 ? singular : pluralForm}`;
const labels = { conflict: 'patch did not apply', not_behaviour_fix: 'not a behaviour fix', not_walking: 'tests did not fail before the fix', exorcist_failed: 'Tirion produced no passing verdict', judge_failed: 'Judge verdict failed', tirion_budget: 'Tirion call budget exhausted', usage_limit: 'Tirion usage limit reached' };

// Historic snapshots may store numbers as strings; reject coercions from other types.
function validateNumber(value, label, { integer = true, positive = false } = {}) {
  const number = typeof value === 'number' || typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(number) || (integer && !Number.isSafeInteger(number)) || (positive ? number <= 0 : number < 0)) throw new Error(`Invalid numeric value for ${label}`);
}

export async function writeReport({ stateDir, logPath, outDir, repoDir, ghRepo, sonarProject }) {
  const ledger = await readJson(join(stateDir, 'ledger.json'), {});
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) throw new Error('ledger must be an object');
  const entries = Object.entries(ledger).map(([id, entry]) => ({ id, ...entry }));
  for (const entry of entries) if (!STATES.has(entry.state)) throw new Error(`Unknown ledger state for ${entry.id}: ${entry.state}`);
  const events = (await readFile(logPath, 'utf8')).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  const buried = entries.filter((entry) => entry.state === 'buried'); const wanted = entries.filter((entry) => entry.state === 'at_large'); const skipped = entries.filter((entry) => entry.state === 'skipped'); const digging = entries.filter((entry) => !TERMINAL.has(entry.state));
  const examined = entries.filter((entry) => entry.walking !== undefined).length;
  const walking = entries.filter((entry) => entry.walking === true).length;
  if (buried.length + wanted.length + skipped.length + digging.length !== entries.length) throw new Error('tally does not match ledger entry count');
  for (const entry of buried) if (!(typeof entry.pr === 'object' ? entry.pr?.number : entry.pr)) throw new Error(`Buried entry ${entry.id} has no PR number`);
  const start = events[0]?.ts; const end = events.at(-1)?.ts; const elapsed = asDate(end) !== undefined && asDate(start) !== undefined ? Math.max(0, asDate(end) - asDate(start)) : undefined;
  const stopReason = [...events].reverse().find((event) => event.event === 'stop')?.reason ?? 'unknown';
  const failedRanges = events.filter((event) => event.event === 'refill_skipped').map((event) => ({ range: event.range, error: event.error }));
  const budget = await readJson(join(stateDir, 'budget.json'), {}); const spend = await readJson(join(stateDir, 'spend.json'), undefined);
  const cap = events.find((event) => event.event === 'start' || event.event === 'zombie_start')?.maxTirionCalls ?? events.find((event) => event.event === 'start' || event.event === 'zombie_start')?.tirionCallCap;
  const startEvent = events.find((event) => event.event === 'start' || event.event === 'zombie_start');
  const capValue = cap ?? startEvent?.options?.maxTirionCalls;
  for (const [value, label, options] of [[budget?.calls, 'budget.calls'], [spend?.calls, 'spend.calls'], [spend?.usd, 'spend.usd', { integer: false }], [capValue, 'call cap']]) {
    if (value != null) validateNumber(value, label, options);
  }
  for (const entry of entries) {
    if (entry.pr) validateNumber(typeof entry.pr === 'object' ? entry.pr.number : entry.pr, `PR number for ${entry.id}`, { positive: true });
    else if (entry.pr != null) validateNumber(entry.pr, `PR number for ${entry.id}`, { positive: true });
    if (entry.state === 'at_large' && entry.attempt != null) validateNumber(entry.attempt, `attempt for ${entry.id}`);
  }
  for (const event of events) if (event.event === 'autopsy' && event.attempt != null) validateNumber(event.attempt, 'autopsy attempt');
  const info = new Map();
  for (const entry of entries) {
    let subject = entry.subject; let authorDate = entry.author_date ?? entry.fix_date; let authorMs = asDate(authorDate);
    if ((!subject || subject === entry.id || !authorDate) && repoDir && entry.kind !== 'mutant') {
      const result = await run('git', ['-C', repoDir, 'show', '-s', '--format=%s%n%aI', entry.id]);
      if (result.code === 0) { const lines = result.stdout.trimEnd().split('\n'); subject ||= lines[0]; authorDate ||= lines[1]; authorMs = asDate(authorDate); }
    }
    info.set(entry.id, { subject: subject && subject !== entry.id ? subject : 'subject unavailable', authorDate: date(authorDate), authorMs });
  }
  const subject = (entry) => info.get(entry.id)?.subject ?? 'subject unavailable';
  const posters = wanted.map((entry) => {
    const ev = [...events].reverse().find((event) => event.event === 'exorcise_failed' && event.sha === entry.id);
    const checks = entry.verdict?.checks ?? ev?.checks;
    const reason = entry.reason ?? (checks ? JSON.stringify(checks) : ev?.judge) ?? 'unknown';
    return `<article class="poster"><strong>WANTED</strong><h3>${esc(short(entry.id))} · ${esc(subject(entry))}</h3><p>Attempts used: ${esc(Math.min(2, Number(entry.attempt) || 0))}/2</p><blockquote>${esc(labels[reason] ?? reason)}</blockquote></article>`;
  }).join('') || '<p>None.</p>';
  const stones = buried.map((entry) => {
    const author = info.get(entry.id); const buriedTs = [...(entry.history ?? [])].reverse().find((item) => item.state === 'buried')?.ts;
    const days = entry.kind === 'mutant' || author?.authorMs === undefined || asDate(buriedTs) === undefined ? 'unknown' : `${Math.max(0, Math.floor((asDate(buriedTs) - author.authorMs) / 86400000))} days`;
    const prNumber = typeof entry.pr === 'object' ? entry.pr.number : entry.pr;
    const receipt = `receipts/${entry.id}.json`; const footer = `https://github.com/${ghRepo}/blob/HEAD/src/undertaker.mjs`;
    const testLinks = (entry.testFiles ?? []).map((file) => `<span>${esc(file)}</span>`).join(', ');
    return `<article class="stone"><h3>${esc(short(entry.id))} · ${esc(subject(entry).slice(0, 60))}</h3><p>${esc(entry.epitaph ?? '')}</p><p>fixed ${esc(date(entry.fix_date ?? entry.author_date))} · re-buried ${esc(date(buriedTs))}</p><p>Unprotected for ${esc(days)}</p><p>${testLinks}</p><p>${link(ghRepo ? `https://github.com/${ghRepo}/pull/${prNumber}` : '', `PR #${prNumber}`, `PR #${prNumber}`)} ${link(sonarProject ? `https://sonarcloud.io/summary/new_code?id=${encodeURIComponent(sonarProject)}&pullRequest=${prNumber}` : '', 'SonarQube', `SonarQube for PR #${prNumber}`)} ${link(receipt, 'Receipt', `Receipt for ${short(entry.id)}`)} ${link(footer, `npm run exhume ${short(entry.id)}`, `Exhume ${short(entry.id)}`)}</p></article>`;
  }).join('') || '<p>Nothing buried this shift.</p>';
  const reasonCounts = skipped.reduce((all, entry) => { const reason = entry.reason ?? 'unknown'; all[reason] = (all[reason] ?? 0) + 1; return all; }, {});
  const countRows = Object.entries(reasonCounts).map(([reason, count]) => `<li>${esc(labels[reason] ? `${reason}: ${labels[reason]}` : reason)} — ${count}</li>`).join('');
  const skippedRows = skipped.map((entry) => `<tr><td>${esc(short(entry.id))}</td><td>${esc(subject(entry))}</td><td>${esc(labels[entry.reason] ?? entry.reason ?? 'unknown')}</td></tr>`).join('');
  const autopsies = events.filter((event) => event.event === 'autopsy');
  const autopsyRows = autopsies.map((event) => `<tr><td>${esc(date(event.ts))}</td><td>${esc(event.step)}</td><td>${esc(short(event.sha))}</td><td>${esc(event.cause ?? event.error ?? 'unknown')}</td><td>${esc(event.decision ?? 'unknown')}</td><td>${esc(event.attempt ?? '?')}/4</td></tr>`).join('');
  const needs = [...wanted.map((entry) => `<li><a href="https://github.com/${esc(ghRepo ?? 'unknown')}/commit/${esc(entry.id)}">${esc(short(entry.id))} · ${esc(subject(entry))}</a> — at large</li>`), ...entries.filter((entry) => entry.pr && entry.state !== 'buried').map((entry) => { const number = typeof entry.pr === 'object' ? entry.pr.number : entry.pr; return `<li>Review and merge PR #${esc(number)}: ${link(ghRepo ? `https://github.com/${ghRepo}/pull/${number}` : '', 'view PR')}</li>`; })].join('') || '<li>Nothing needs attention.</li>';
  const runId = logPath.split('/').pop().replace(/\.log$/, '');
  const reasonMismatch = spend?.calls !== undefined && spend.calls !== budget?.calls ? ` · mismatch: spend.json says ${spend.calls}` : '';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Graveyard Shift: Morning Report</title><style>:root{color-scheme:dark}body{margin:0;background:#0d1117;color:#e6edf3;font:16px/1.5 system-ui,sans-serif;padding:2rem}main{max-width:1100px;margin:auto}h1{color:#7ee787}h2{border-bottom:1px solid #30363d;padding-bottom:.3em}.banner{background:#f0b429;color:#171717;padding:1rem}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:1rem}.stone{border:1px solid #7ee787;border-radius:48% 48% 6px 6px;padding:2rem 1rem 1rem;text-align:center}.poster{background:#f3e3c3;color:#222;padding:1rem}.poster strong{color:#8b1111}table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{border:1px solid #30363d;padding:.5rem;text-align:left}a{color:#58a6ff}</style></head><body><main><header><h1>The Graveyard Shift: Morning Report</h1><p>Target: ${esc(repoDir ? `${ghRepo ?? ''} ${repoDir}`.trim() : ghRepo ?? 'unknown')} · Run id: ${esc(runId)}<br>Shift: ${esc(date(start))} – ${esc(date(end))} · ${elapsed === undefined ? 'unknown' : `${Math.floor(elapsed / 60000)} min`}</p></header>${!['hours','queue_empty','max_zombies','max-zombies','globs_exhausted'].includes(stopReason) ? `<p class="banner">Shift stopped: ${esc(stopLabel(stopReason))}</p>` : ''}
<section aria-labelledby="tally"><h2 id="tally">The tally</h2><div class="grid"><p>⚰ Buried: ${buried.length}</p><p>⚰ At large: ${wanted.length}</p><p>⚰ Turned away: ${skipped.length}</p><p>⚰ Still digging: ${digging.length}</p></div><p>${walking} of ${examined} examined were walking</p></section>
<section aria-labelledby="graveyard"><h2 id="graveyard">The graveyard</h2><div class="grid">${stones}</div></section><section aria-labelledby="at-large"><h2 id="at-large">At large</h2><div class="grid">${posters}</div></section>
<section aria-labelledby="turned-away"><h2 id="turned-away">Turned away at the gate</h2><ul>${countRows}</ul><details><summary>Show ${skipped.length} turned-away entries</summary><table><thead><tr><th>ID</th><th>Subject</th><th>Reason</th></tr></thead><tbody>${skippedRows}</tbody></table></details></section>
<section aria-labelledby="autopsy"><h2 id="autopsy">Autopsies</h2>${autopsies.length ? `<table><thead><tr><th>Time</th><th>Step</th><th>Zombie</th><th>Cause</th><th>Decision</th><th>Attempt</th></tr></thead><tbody>${autopsyRows}</tbody></table>` : '<p>No deaths overnight.</p>'}</section>
<section aria-labelledby="broke"><h2 id="broke">What broke overnight</h2><p>Profile switches: ${switchEvents(events)}.</p><p>Refill failures: ${events.filter((e) => e.event === 'refill_failed').length ? events.filter((e) => e.event === 'refill_failed').map((e) => esc(e.error ?? 'unknown')).join('; ') : 'no <code>refill_failed</code> events in the log'}.</p><p>Usage-limit sleeps, timeouts, restarts and resumes: see raw log.</p><p>Stop reason: ${esc(stopLabel(stopReason))}.</p></section><section aria-labelledby="skipped"><h2 id="skipped">Skipped ranges</h2>${failedRanges.length ? `<ul>${failedRanges.map((item) => `<li>${esc(item.range)} — ${esc(item.error ?? 'unknown')}</li>`).join('')}</ul>` : '<p>No refill ranges skipped.</p>'}</section><section aria-labelledby="needs"><h2 id="needs">What needs you</h2><ul>${needs}</ul></section><section aria-labelledby="spend"><h2 id="spend">Spend</h2><p>budget.json calls: ${esc(budget?.calls ?? 'unknown')} of ${esc(capValue ?? 'no cap known')}${esc(reasonMismatch)} · Omega model spend from spend.json snapshot: ${esc(spend?.usd === undefined ? 'unknown' : `$${spend.usd}`)} (${esc(spend?.calls ?? 'unknown')} calls)</p></section>
<footer>Generated from ${esc(stateDir)}. No numbers were typed by hand. Log: <a href="${esc(logPath)}">raw log</a> · Ledger: <a href="${esc(join(stateDir, 'ledger.json'))}">ledger</a></footer></main></body></html>`;
  const only = buried.length === 1 ? 'The only headstone is' : 'The longest-unprotected headstone is';
  const obituary = `The shift is over. We examined ${examined} entries; ${walking} of ${examined} examined were walking. ${plural(buried.length, 'was buried', 'were buried')}, ${wanted.length} remain at large, ${skipped.length} were turned away, and ${digging.length} are still being dug. ${buried.length ? `${only} ${short(buried[0].id)}: ${subject(buried[0])}.` : 'No headstones were added overnight.'} ${wanted.length ? `${wanted.length} wanted fixes remain at large.` : 'No wanted posters were raised.'} What needs you: ${wanted.length ? wanted.map((entry) => `${short(entry.id)} ${subject(entry)}`).join('; ') : 'nothing urgent'}. The shift ended with reason: ${stopLabel(stopReason)}. Generated from the ledger; counts are calculated, not narrated.`;
  await mkdir(join(outDir, 'receipts'), { recursive: true });
  for (const entry of buried) { const prNumber = typeof entry.pr === 'object' ? entry.pr.number : entry.pr; const receipt = { id: entry.id, subject: subject(entry), kind: entry.kind, testFiles: entry.testFiles ?? [], prUrl: ghRepo ? `https://github.com/${ghRepo}/pull/${prNumber}` : undefined, sonarUrl: sonarProject ? `https://sonarcloud.io/summary/new_code?id=${encodeURIComponent(sonarProject)}&pullRequest=${prNumber}` : undefined, patchPath: entry.patch, buriedTs: [...(entry.history ?? [])].reverse().find((item) => item.state === 'buried')?.ts }; await writeFile(join(outDir, 'receipts', `${entry.id}.json`), `${JSON.stringify(receipt, null, 2)}\n`); }
  await writeFile(join(outDir, 'report.html'), html); await writeFile(join(outDir, 'obituary.txt'), `${obituary}\n`);
  if (!process.env.GRAVEYARD_NO_SAY) { const available = await run('sh', ['-c', 'command -v say']); if (available.code === 0) await run('say', ['-o', join(outDir, 'obituary.aiff'), '-f', join(outDir, 'obituary.txt')]); }
  return { reportPath: join(outDir, 'report.html'), obituaryPath: join(outDir, 'obituary.txt') };
}
function switchEvents(events) { const switches = events.filter((event) => event.event === 'profile_switch'); return switches.length ? switches.map((event) => `${esc(event.from)} → ${esc(event.to)} (${esc(event.reason)})`).join('; ') : 'no <code>profile_switch</code> events in the log'; }
