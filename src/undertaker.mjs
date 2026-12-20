import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run } from './exec.mjs';

const STATES = new Set(['dug', 'examined', 'exorcising', 'judged', 'buried', 'at_large', 'skipped']);
const TERMINAL = new Set(['buried', 'at_large', 'skipped']);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const short = (value) => String(value ?? '').slice(0, 7);
const date = (value) => {
  if (!value) return 'unknown';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? 'unknown' : parsed.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' IST';
};
const asDate = (value) => { const n = Date.parse(value); return Number.isFinite(n) ? n : undefined; };
const readJson = async (path, fallback) => { try { return JSON.parse(await readFile(path, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return fallback; throw error; } };
const link = (url, text) => url ? `<a href="${esc(url)}">${esc(text)}</a>` : '';

export async function writeReport({ stateDir, logPath, outDir, repoDir, ghRepo, sonarProject }) {
  const ledger = await readJson(join(stateDir, 'ledger.json'), {});
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) throw new Error('ledger must be an object');
  const entries = Object.entries(ledger).map(([id, entry]) => ({ id, ...entry }));
  for (const entry of entries) if (!STATES.has(entry.state)) throw new Error(`Unknown ledger state for ${entry.id}: ${entry.state}`);
  const events = (await readFile(logPath, 'utf8')).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  const buried = entries.filter((entry) => entry.state === 'buried');
  const wanted = entries.filter((entry) => entry.state === 'at_large');
  const skipped = entries.filter((entry) => entry.state === 'skipped');
  const digging = entries.filter((entry) => !TERMINAL.has(entry.state));
  const examinedIds = new Set(entries.filter((entry) => entry.state === 'examined' || (entry.history ?? []).some((item) => item.state === 'examined')).map((entry) => entry.id));
  for (const event of events) if (event.event === 'step_done' && event.step === 'examine' && event.sha) examinedIds.add(event.sha);
  const examined = examinedIds.size;
  const walking = entries.filter((entry) => entry.walking === true).length;
  if (buried.length + wanted.length + skipped.length + digging.length !== entries.length) throw new Error('tally does not match ledger entry count');
  for (const entry of buried) if (!(typeof entry.pr === 'object' ? entry.pr?.number : entry.pr)) throw new Error(`Buried entry ${entry.id} has no PR number`);

  const start = events[0]?.ts;
  const end = events.at(-1)?.ts;
  const elapsed = asDate(end) !== undefined && asDate(start) !== undefined ? Math.max(0, asDate(end) - asDate(start)) : undefined;
  const stop = [...events].reverse().find((event) => event.event === 'stop');
  const stopReason = stop?.reason ?? 'unknown';
  const authorInfo = new Map();
  for (const entry of buried) {
    let info = { authorDate: 'unknown', subject: entry.subject ?? entry.id };
    if (repoDir && entry.kind !== 'mutant') {
      const result = await run('git', ['-C', repoDir, 'show', '-s', '--format=%aI%x09%s', entry.id]);
      if (result.code === 0) {
        const [authorDate, ...subject] = result.stdout.trim().split('\t');
        info = { authorDate: date(authorDate), authorMs: asDate(authorDate), subject: subject.join('\t') || info.subject };
      }
    }
    authorInfo.set(entry.id, info);
  }
  const autopsies = events.filter((event) => event.event === 'autopsy');
  const switches = events.filter((event) => event.event === 'profile_switch');
  const refillFailures = events.filter((event) => event.event === 'refill_failed');
  const prEntries = entries.filter((entry) => entry.pr);
  const posters = wanted.map((entry) => {
    const logFailure = [...events].reverse().find((event) => event.event === 'exorcise_failed' && event.sha === entry.id);
    return `<article class="poster"><strong>WANTED</strong><h3>${esc(short(entry.id))}</h3><p>${esc(entry.subject ?? entry.id)}</p><p>Attempts used: ${esc(Math.min(2, Number(entry.attempt) || 0))}/2</p><blockquote>${esc(entry.reason ?? logFailure?.judge ?? 'unknown')}</blockquote></article>`;
  }).join('') || '<p>None.</p>';
  const stones = buried.map((entry) => {
    const author = authorInfo.get(entry.id);
    const buriedTs = [...(entry.history ?? [])].reverse().find((item) => item.state === 'buried')?.ts;
    const buriedDate = date(buriedTs);
    const days = entry.kind === 'mutant' || author?.authorMs === undefined || asDate(buriedTs) === undefined ? 'unknown' : `${Math.max(0, Math.floor((asDate(buriedTs) - author.authorMs) / 86400000))} days`;
    const prNumber = typeof entry.pr === 'object' ? entry.pr.number : entry.pr;
    const prUrl = ghRepo ? `https://github.com/${ghRepo}/pull/${prNumber}` : '';
    const sonarUrl = sonarProject ? `https://sonarcloud.io/summary/new_code?id=${encodeURIComponent(sonarProject)}&pullRequest=${prNumber}` : '';
    const receiptPath = `receipts/${entry.id}.json`;
    return `<article class="stone"><h3>${esc((author?.subject ?? entry.subject ?? entry.id).slice(0, 60))}</h3><p>fixed ${esc(author?.authorDate ?? 'unknown')} · re-buried ${esc(buriedDate)}</p><p>Unprotected for ${esc(days)}</p><p>${link(prUrl, 'PR')} ${link(sonarUrl, 'SonarQube')} ${link(receiptPath, 'Receipt')}</p></article>`;
  }).join('') || '<p>Nothing buried this shift.</p>';
  const skippedRows = skipped.map((entry) => `<tr><td>${esc(short(entry.id))}</td><td>${esc(entry.subject ?? entry.id)}</td><td>${esc(entry.reason ?? 'unknown')}</td></tr>`).join('');
  const reasonCounts = Object.groupBy ? Object.groupBy(skipped, (entry) => entry.reason ?? 'unknown') : skipped.reduce((all, entry) => { const reason = entry.reason ?? 'unknown'; (all[reason] ??= []).push(entry); return all; }, {});
  const countRows = Object.entries(reasonCounts).map(([reason, values]) => `<li>${esc(reason)}: ${values.length}</li>`).join('');
  const autopsyRows = autopsies.map((event) => `<tr><td>${esc(date(event.ts))}</td><td>${esc(event.step)}</td><td>${esc(short(event.sha))}</td><td>${esc(event.cause ?? event.error ?? 'unknown')}</td><td>${esc(event.decision ?? 'unknown')}</td><td>${esc(event.attempt ?? '?')}/4</td></tr>`).join('');
  const needs = [...wanted.map((entry) => `<li>${esc(entry.subject ?? entry.id)} — at large</li>`), ...prEntries.filter((entry) => entry.state !== 'buried').map((entry) => { const number = typeof entry.pr === 'object' ? entry.pr.number : entry.pr; return `<li>${esc(entry.subject ?? entry.id)} — PR #${esc(number)} opened, not buried ${link(ghRepo ? `https://github.com/${ghRepo}/pull/${number}` : '', 'view PR')}</li>`; })].join('') || '<li>Nothing needs attention.</li>';
  const calls = await readJson(join(stateDir, 'budget.json'), {});
  const spend = await readJson(join(stateDir, 'spend.json'), undefined);
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Graveyard Shift: Morning Report</title><style>
:root{color-scheme:dark}body{margin:0;background:#0d1117;color:#e6edf3;font:16px/1.5 system-ui,sans-serif;padding:2rem}main{max-width:1100px;margin:auto}h1{color:#7ee787}h2{border-bottom:1px solid #30363d;padding-bottom:.3em}.banner{background:#f0b429;color:#171717;padding:1rem}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:1rem}.stone{border:1px solid #7ee787;border-radius:48% 48% 6px 6px;padding:2rem 1rem 1rem;text-align:center}.poster{background:#f3e3c3;color:#222;padding:1rem}.poster strong{color:#8b1111}.skipped{color:#8b949e}.autopsies{color:#ff7b72}table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{border:1px solid #30363d;padding:.5rem;text-align:left}a{color:#58a6ff}@media print{body{background:white;color:#111}.stone,.poster{break-inside:avoid}}@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
</style><main><h1>The Graveyard Shift: Morning Report</h1><p>Target: ${esc(repoDir ?? 'unknown')} · Run id: ${esc(logPath.split('/').pop())}<br>Shift: ${esc(date(start))} – ${esc(date(end))} · ${elapsed === undefined ? 'unknown' : (elapsed / 3600000).toFixed(2)} hours</p>${!['hours','queue_empty','max_zombies','max-zombies'].includes(stopReason) ? `<p class="banner">Shift stopped: ${esc(stopReason)}</p>` : ''}
<h2>Tally</h2><p>Buried: ${buried.length} · At large: ${wanted.length} · Turned away: ${skipped.length} · Still digging: ${digging.length}</p><p>${examined} entries examined, ${walking} were walking</p>
<h2>Graveyard</h2><div class="grid">${stones}</div>
<h2>WANTED</h2><div class="grid">${posters}</div>
<h2>Turned away</h2><table><thead><tr><th scope="col">ID</th><th scope="col">Subject</th><th scope="col">Reason</th></tr></thead><tbody>${skippedRows}</tbody></table><ul>${countRows}</ul>
<h2>Autopsies</h2><table class="autopsies"><thead><tr><th scope="col">Time</th><th scope="col">Step</th><th scope="col">Zombie</th><th scope="col">Cause</th><th scope="col">Decision</th><th scope="col">Attempt</th></tr></thead><tbody>${autopsyRows}</tbody></table>${autopsies.length ? '' : '<p>No deaths overnight.</p>'}
<h2>What broke overnight</h2><p>Profile switches: ${switches.length ? switches.map((event) => `${esc(event.from)} → ${esc(event.to)} (${esc(event.reason)})`).join('; ') : 'none'}.</p><p>Refill failures: ${refillFailures.length ? refillFailures.map((event) => esc(event.error ?? 'unknown')).join('; ') : 'none'}.</p><p>Stop reason: ${esc(stopReason)}.</p>
<h2>What needs you</h2><ul>${needs}</ul>
<h2>Spend</h2><p>Tirion calls: ${esc(calls.calls ?? 0)} · Model spend: ${esc(spend?.usd === undefined ? 'unknown' : `$${spend.usd}`)}</p>
<footer>Generated by the Undertaker from ${esc(stateDir)}. No numbers were typed by hand.</footer></main></html>`;
  const longest = buried.map((entry) => ({ entry, info: authorInfo.get(entry.id), ts: [...(entry.history ?? [])].reverse().find((item) => item.state === 'buried')?.ts })).sort((a, b) => { const duration = (item) => item.info?.authorMs === undefined || asDate(item.ts) === undefined ? -1 : asDate(item.ts) - item.info.authorMs; return duration(b) - duration(a); })[0];
  const obituary = `The shift is over. We examined ${examined} entries; ${walking} were walking. ${buried.length} were buried, ${wanted.length} remain at large, ${skipped.length} were turned away, and ${digging.length} are still being dug. ${longest ? `The longest-unprotected headstone is ${(longest.info?.subject ?? longest.entry.subject ?? longest.entry.id).slice(0, 60)}.` : 'No headstones were added overnight.'} ${wanted[0] ? `Wanted: ${wanted[0].subject ?? wanted[0].id}; the Judge recorded: ${wanted[0].reason ?? 'unknown'}.` : 'No wanted posters were raised.'} ${needs.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 300)} The shift ended with reason: ${stopReason}. Generated from the ledger; counts are calculated, not narrated.`;
  if (/NaN|undefined|Infinity/.test(html + obituary)) throw new Error('report contains an invalid number or value');
  await mkdir(join(outDir, 'receipts'), { recursive: true });
  for (const entry of buried) {
    const prNumber = typeof entry.pr === 'object' ? entry.pr.number : entry.pr;
    const receipt = { id: entry.id, subject: authorInfo.get(entry.id)?.subject ?? entry.subject ?? entry.id, kind: entry.kind, testFiles: entry.testFiles ?? [], prUrl: ghRepo ? `https://github.com/${ghRepo}/pull/${prNumber}` : undefined, sonarUrl: sonarProject ? `https://sonarcloud.io/summary/new_code?id=${encodeURIComponent(sonarProject)}&pullRequest=${prNumber}` : undefined, patchPath: entry.patch, buriedTs: [...(entry.history ?? [])].reverse().find((item) => item.state === 'buried')?.ts };
    await writeFile(join(outDir, 'receipts', `${entry.id}.json`), `${JSON.stringify(receipt, null, 2)}\n`);
  }
  await writeFile(join(outDir, 'report.html'), html);
  await writeFile(join(outDir, 'obituary.txt'), obituary);
  const obituaryPath = join(outDir, 'obituary.txt');
  await writeFile(obituaryPath, obituary);
  if (!process.env.GRAVEYARD_NO_SAY) {
    const available = await run('sh', ['-c', 'command -v say']);
    if (available.code === 0) await run('say', ['-o', join(outDir, 'obituary.aiff'), '-f', obituaryPath]);
  }
  return { reportPath: join(outDir, 'report.html'), obituaryPath };
}
