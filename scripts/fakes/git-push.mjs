#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const [branch, sha] = process.argv.slice(2);
const statePath = process.env.GRAVEYARD_GH_STATE || '.demo/gh-state.json';
if (process.env.CHAOS_SLOW === '1') {
  await writeFile(process.env.GRAVEYARD_CHAOS_MARKER || '.demo/chaos-marker', `start push\n`, { flag: 'a' });
  await new Promise((resolve) => setTimeout(resolve, 400));
}
let state;
try { state = JSON.parse(await readFile(statePath, 'utf8')); } catch (error) { if (error.code === 'ENOENT') state = { pushes: [], prs: [], merges: [] }; else throw error; }
if (!state.pushes.some((item) => item.branch === branch)) state.pushes.push({ branch, sha });
await mkdir(dirname(statePath), { recursive: true });
await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
