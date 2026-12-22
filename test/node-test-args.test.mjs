import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const TEST_DIR_TOKENS = new Set(['test', 'test/', './test', './test/']);

// Known limit: an argument array spread over several lines is not detected.
export function hasBareTestDirArg(source) {
  for (const line of source.split('\n')) {
    if (!line.includes('--test')) continue;
    let inArgs = false;
    for (const token of line.split(/[\s'"`,\[\]]+/)) {
      if (token === '--test') {
        inArgs = true;
      } else if (inArgs && !token.startsWith('-')) {
        if (TEST_DIR_TOKENS.has(token)) return true;
        inArgs = false;
      }
    }
  }
  return false;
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

test('detector accepts ./test/ and quoted flags before the directory', () => {
  assert.equal(hasBareTestDirArg('node --test ' + './test/'), true);
  assert.equal(hasBareTestDirArg("['--test', './test/']"), true);
  assert.equal(hasBareTestDirArg("['node', '--test', '--test-reporter=dot', 'test/']"), true);
});

test('detector ignores a long repeated flag run without a directory', () => {
  let source = '';
  for (let i = 0; i < 20000; i++) source += "['--test',";
  assert.equal(hasBareTestDirArg(source), false);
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
