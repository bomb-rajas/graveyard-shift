import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const configPath = process.argv.at(-1);
const config = (await import(`file://${resolve(configPath)}`)).default;
const cwd = process.cwd();
const report = joinPath(cwd, 'reports/mutation/mutation.json');
await mkdir(dirname(report), { recursive: true });
await writeFile(report, JSON.stringify({ files: {
  'src/math.mjs': { mutants: [
    { id: 1, mutatorName: 'BooleanLiteral', location: { start: { line: 2, column: 10 }, end: { line: 2, column: 46 } }, replacement: 'Math.min(max, value)', status: 'Survived' },
    { id: 2, mutatorName: 'BooleanLiteral', location: { start: { line: 6, column: 35 }, end: { line: 6, column: 36 } }, replacement: '1', status: 'NoCoverage' },
    { id: 3, mutatorName: 'BooleanLiteral', location: { start: { line: 2, column: 10 } }, replacement: 'Math.max(max, value)', status: 'Killed' },
  ] },
} }));
function joinPath(...parts) { return parts.join('/'); }
void config;
