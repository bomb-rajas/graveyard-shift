#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const statePath = process.env.GRAVEYARD_GH_STATE || '.demo/gh-state.json';
async function load() { try { return JSON.parse(await readFile(statePath, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return { pushes: [], prs: [], merges: [] }; throw error; } }
async function save(state) { await mkdir(dirname(statePath), { recursive: true }); await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`); }
const args = process.argv.slice(2);
const marker = process.env.GRAVEYARD_CHAOS_MARKER || '.demo/chaos-marker';
async function slow(op) { if (process.env.CHAOS_SLOW === '1') { const { appendFile } = await import('node:fs/promises'); await appendFile(marker, `start ${op}\\n`); await new Promise((resolve) => setTimeout(resolve, 400)); } }
if (args[0] === 'auth' && args[1] === 'status') process.exit(0);
if (args[0] !== 'pr') { console.error('unsupported fake gh command'); process.exit(2); }
const state = await load();
if (args[1] === 'list') {
  const branch = args[args.indexOf('--head') + 1];
  const matches = state.prs.filter((pr) => pr.branch === branch);
  process.stdout.write(`${JSON.stringify(matches.map(({ number, url, state: prState }) => ({ number, url, state: prState }))) }\n`);
} else if (args[1] === 'create') {
  await slow('pr_create');
  const branch = args[args.indexOf('--head') + 1];
  let pr = state.prs.find((item) => item.branch === branch);
  if (!pr) { pr = { number: state.prs.length + 1, branch, url: `https://example.invalid/pr/${state.prs.length + 1}`, state: 'OPEN' }; state.prs.push(pr); }
  await save(state);
  process.stdout.write(`${pr.url}\n`);
} else if (args[1] === 'view') {
  const number = Number(args[2]);
  const pr = number ? state.prs.find((item) => item.number === number) : state.prs.at(-1);
  if (!pr) process.exit(1);
  process.stdout.write(`${JSON.stringify({ number: pr.number, url: pr.url, state: pr.state })}\n`);
} else if (args[1] === 'merge') {
  await slow('pr_merge');
  const pr = state.prs.find((item) => item.number === Number(args[2]));
  if (!pr) process.exit(1);
  if (!state.merges.includes(pr.number)) state.merges.push(pr.number);
  pr.state = 'MERGED'; await save(state); process.stdout.write('merged\n');
} else process.exit(2);
