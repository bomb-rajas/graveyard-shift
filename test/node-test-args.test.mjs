import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const SHELL_DIR_RE = /\bnode\s+--test\b[^'"`\n]*?\s(['"]?)test\/?\1(?=\s|['"`]|$)/;
const ARRAY_DIR_RE = /\[[^\]\n]*?(['"])--test\1[^\]\n]*?(['"])test\/?\2\s*(?:,|\])/;

export function hasBareTestDirArg(source) {
  return SHELL_DIR_RE.test(source) || ARRAY_DIR_RE.test(source);
}

test('detector catches bare directory arguments in shell-string and array forms', () => {
  assert.equal(hasBareTestDirArg('node --test ' + 'test/'), true);
  assert.equal(hasBareTestDirArg('node --test ' + 'test'), true);
  assert.equal(hasBareTestDirArg('node --test --experimental-test-coverage ' + 'test/'), true);
  assert.equal(hasBareTestDirArg("['node', '--test', '" + "test/']"), true);
  assert.equal(hasBareTestDirArg("[process.execPath, '--test', '" + "test']"), true);

  assert.equal(hasBareTestDirArg('node --test "test/**/*.test.mjs"'), false);
  assert.equal(hasBareTestDirArg('node --test test/x.test.js'), false);
  assert.equal(hasBareTestDirArg('node --test {files}'), false);
  assert.equal(hasBareTestDirArg("['node', '--test', 'test/**/*.test.mjs']"), false);
});

test('no project file passes a bare test directory to node --test', async () => {
  const files = ['package.json'];
  for (const entry of await readdir('scripts')) {
    if (entry.endsWith('.mjs')) files.push(join('scripts', entry));
  }
  for (const entry of await readdir('test')) {
    if (entry.endsWith('.test.mjs') && entry !== 'node-test-args.test.mjs') {
      files.push(join('test', entry));
    }
  }

  for (const file of files) {
    const content = await readFile(file, 'utf8');
    assert.equal(hasBareTestDirArg(content), false, `${file} passes a bare directory to node --test`);
  }
});
