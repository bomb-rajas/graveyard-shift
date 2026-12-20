import { relative, resolve, sep } from 'node:path';
import { isTestFile } from '../src/paths.mjs';

let input = '';
for await (const chunk of process.stdin) input += chunk;
let event;
try {
  event = JSON.parse(input);
} catch {
  process.stderr.write('Invalid PreToolUse hook input.');
  process.exit(2);
}

const cwd = resolve(event.cwd ?? process.cwd());
const toolInput = event.tool_input ?? {};
const paths = new Set();
for (const key of ['file_path', 'path']) {
  if (typeof toolInput[key] === 'string') paths.add(toolInput[key]);
}
const patchPath = /^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm;
function collectStrings(value) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(patchPath)) paths.add((match[1] ?? match[2]).trim());
  } else if (value && typeof value === 'object') {
    for (const nested of Object.values(value)) collectStrings(nested);
  }
}
collectStrings(toolInput);
for (const candidate of paths) {
  const absolute = resolve(cwd, candidate);
  const rel = relative(cwd, absolute).split(sep).join('/');
  if (!isTestFile(rel)) {
    process.stderr.write(`Blocked non-test edit: ${rel}`);
    process.exit(2);
  }
}
process.exit(0);
