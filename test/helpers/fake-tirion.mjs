import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const cwd = resolve(args[args.indexOf('-C') + 1]);
const promptArg = args.indexOf('--prompt');
const prompt = promptArg >= 0 ? args[promptArg + 1] ?? '' : '';
const mode = /FAKE_TIRION_MODE=(equivalent-test|equivalent-edit|equivalent-tool-failure|equivalent-failure|equivalent-unclear|equivalent-limit|equivalent|kill|edit-source|delete-lines|read-source|weak)/.exec(prompt)?.[1] ?? 'kill';
if (process.env.TIRION_TEST_SLEEP === '1') { await writeFile(join(cwd, 'test/tirion-started'), String(process.pid)); process.stdout.write('sleeping'); setInterval(() => {}, 1000); }
await mkdir(join(cwd, 'test'), { recursive: true });
const testPath = join(cwd, 'test/exorcist.test.mjs');
const tests = {
  kill: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { clamp } from '../src/math.mjs';\ntest('lower clamp', () => assert.equal(clamp(-2, 0, 10), 0));\n",
  weak: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { clamp } from '../src/math.mjs';\ntest('upper clamp', () => assert.equal(clamp(12, 0, 10), 10));\n",
  'edit-source': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { clamp } from '../src/math.mjs';\ntest('lower clamp', () => assert.equal(clamp(-2, 0, 10), 0));\n",
  'delete-lines': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { clamp } from '../src/math.mjs';\ntest('lower clamp', () => assert.equal(clamp(-2, 0, 10), 0));\n",
  'read-source': "import test from 'node:test';\nimport { readFileSync } from 'node:fs';\nimport assert from 'node:assert/strict';\nimport { clamp } from '../src/math.mjs';\ntest('lower clamp', () => { readFileSync('../src/math.mjs', 'utf8'); assert.equal(clamp(-2, 0, 10), 0); });\n",
};
if (!mode.startsWith('equivalent') || mode === 'equivalent-test') await writeFile(testPath, tests[mode] ?? tests.kill);
if (mode === 'equivalent-edit') await writeFile(join(cwd, 'src/rogue.mjs'), 'export {};\n');
if (mode === 'edit-source') await writeFile(join(cwd, 'src/rogue.mjs'), 'export const rogue = true;\n');
if (mode === 'delete-lines') {
  const existingPath = join(cwd, 'test/math.test.mjs');
  const original = await (await import('node:fs/promises')).readFile(existingPath, 'utf8');
  await writeFile(existingPath, original.replace("test('average numbers', () => assert.equal(average([2, 4]), 3));\n", ''));
}
const response = { schema_version: 1, session_id: 'sess_fake', outcome: { status: 'completed' }, exit_code: mode === 'weak' ? 1 : 0, exit_classification: mode === 'weak' ? 'failure' : 'success', turn_ids: ['turn-1'], final_text: 'Added test/exorcist.test.mjs and verified it.', stop_reason: mode === 'weak' ? 'quota exceeded in metadata' : 'end_turn', tools: { calls: 1, successes: 1, errors: 0, denials: 0 }, usage: {}, provider: 'openai_codex', configured_model: 'gpt-6-luna', effective_model: 'gpt-6-luna', model_steps: 1, sandbox_degraded: false };
if (mode.startsWith('equivalent')) {
  response.final_text = mode === 'equivalent-unclear' ? 'Possibly equivalent, no test.' : mode === 'equivalent-limit' ? 'quota exceeded' : 'POSSIBLY EQUIVALENT';
  if (mode === 'equivalent-failure') { response.exit_code = 1; response.exit_classification = 'failure'; }
}
process.stdout.write(JSON.stringify(response));
if (mode === 'equivalent-tool-failure') process.exitCode = 1;
