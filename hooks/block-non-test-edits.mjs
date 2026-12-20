import { access, lstat, realpath } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isTestFile } from '../src/paths.mjs';

let gitBin;
for (const candidate of ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git']) {
  try { await access(candidate); gitBin = candidate; break; } catch {}
}
if (!gitBin) throw new Error('git was not found in a fixed trusted directory.');

let input = '';
for await (const chunk of process.stdin) input += chunk;
let event;
try { event = JSON.parse(input); } catch {
  process.stderr.write('Invalid PreToolUse hook input.');
  process.exit(2);
}

function block(reason) {
  process.stderr.write(reason);
  process.exit(2);
}

const cwd = resolve(event.cwd ?? process.cwd());
let realCwd;
try { realCwd = await realpath(cwd); } catch { block(`Invalid working directory: ${cwd}`); }
const toolName = String(event.tool_name ?? '');
const toolInput = event.tool_input ?? {};
const readTools = new Set(['read_slice', 'read', 'grep', 'glob', 'list', 'ls', 'view', 'task_output', 'read_tool_output']);
const shellTools = new Set(['shell', 'Bash', 'exec_command']);
const writeTools = new Set(['Write', 'Edit', 'MultiEdit', 'apply_patch', 'write_file']);
if (readTools.has(toolName) || /^(?:read|grep|glob|list|ls|view|task_output|read_tool_output)(?:_|$)/i.test(toolName)) process.exit(0);
if (shellTools.has(toolName)) {
  const command = String(toolInput.command ?? '');
  const tokens = command.trim().split(/\s+/);
  const forbiddenCharacters = new Set([';', '&', '|', '`', '$', '(', ')', '\n', '>', '<']);
  const dangerousTokens = new Set(['tee', 'rm', 'mv', 'cp']);
  const hasForbiddenCharacter = [...command].some((character) => forbiddenCharacters.has(character));
  const hasDangerousToken = tokens.some((token) => dangerousTokens.has(token) || token.startsWith('-i'));
  const [program, subcommand] = tokens;
  let allowed = false;
  if (program === 'node') allowed = tokens[1] === '--test' || (tokens.length === 3 && tokens[1] === fileURLToPath(new URL('../scripts/try-zombie.mjs', import.meta.url)) && !isAbsolute(tokens[2]) && !tokens[2].split('/').includes('..') && isTestFile(tokens[2]));
  else if (program === 'npx') allowed = tokens[1] === 'tap';
  else if (program === 'npm') allowed = tokens.length === 2 && subcommand === 'test';
  else if (program === 'git') allowed = ['status', 'diff', 'log', 'show'].includes(subcommand);
  else if (['ls', 'cat', 'grep', 'rg', 'find', 'head'].includes(program)) allowed = true;
  else if (program === 'sed') allowed = tokens[1] === '-n' && /^\d+(,\d+)?p$/.test(tokens[2] ?? '') && tokens.slice(3).every((token) => !token.startsWith('-'));
  const blockedShellFlags = tokens.some((token) => token === '--pre' || token.startsWith('--pre=') || /^-(?:exec|execdir|ok|okdir|delete|fprint.*|fls)$/.test(token) || token === '-e' || token.startsWith('-e') || token === '--expression' || token.startsWith('--expression=') || token === '--output' || token.startsWith('--output=') || token === '--ext-diff');
  const validTokens = tokens.every((token) => /^[\w./:=,+-]+$/.test(token));
  if (!allowed || !validTokens || hasForbiddenCharacter || hasDangerousToken || blockedShellFlags || (program === 'git' && ['checkout', 'reset', 'apply', 'mv', 'rm'].includes(subcommand))) block(`Blocked shell command: ${command}`);
  process.exit(0);
}

const paths = [];
function collect(value, key = '') {
  if (typeof value === 'string') {
    if (/path$/i.test(key)) paths.push(value);
    for (const match of value.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) paths.push((match[1] ?? match[2]).trim());
  } else if (Array.isArray(value)) {
    for (const item of value) collect(item, key);
  } else if (value && typeof value === 'object') {
    for (const [nestedKey, nested] of Object.entries(value)) collect(nested, nestedKey);
  }
}
collect(toolInput);
for (const candidate of new Set(paths)) {
  const absolute = resolve(cwd, candidate);
  let parent = absolute;
  const suffix = [];
  while (true) {
    try { await lstat(parent); break; } catch (error) {
      if (error.code !== 'ENOENT') block(`Cannot resolve path: ${candidate}`);
      suffix.unshift(parent.slice(dirname(parent).length + 1));
      const next = dirname(parent);
      if (next === parent) block(`Cannot resolve path: ${candidate}`);
      parent = next;
    }
  }
  let resolvedTarget;
  try { resolvedTarget = resolve(await realpath(parent), ...suffix); } catch { block(`Cannot resolve path: ${candidate}`); }
  const rel = relative(realCwd, resolvedTarget).split(sep).join('/');
  if (!writeTools.has(toolName) || rel === '..' || rel.startsWith('../') || isAbsolute(rel) || !isTestFile(rel)) block(`Blocked path outside new test files: ${candidate}`);
  try {
    execFileSync(gitBin, ['ls-files', '--error-unmatch', '--', rel], { cwd, stdio: 'ignore' });
    block(`Blocked tracked file: ${rel}`);
  } catch (error) {
    if (error.status === undefined) throw error;
  }
}
process.exit(0);
