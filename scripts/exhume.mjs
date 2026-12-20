import { exhume } from '../src/exhume.mjs';

const [sha, ...args] = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 1) {
  const flag = args[i];
  if (!['--repo', '--test-file-cmd', '--receipts', '--test-dir'].includes(flag) || !args[i + 1]) {
    console.error('Usage: node scripts/exhume.mjs <sha> --repo <dir> --test-file-cmd "<cmd {files}>" [--receipts runs] [--test-dir test]');
    process.exit(2);
  }
  options[{ '--repo': 'repoDir', '--test-file-cmd': 'testFileCmd', '--receipts': 'receiptsDir', '--test-dir': 'testDir' }[flag]] = args[++i];
}
if (!sha || !options.repoDir || !options.testFileCmd) {
  console.error('Usage: node scripts/exhume.mjs <sha> --repo <dir> --test-file-cmd "<cmd {files}>" [--receipts runs] [--test-dir test]');
  process.exit(2);
}
try {
  const result = await exhume({ sha, ...options });
  console.log(`☠ ${result.sha.slice(0, 7)} — ${result.subject}\nPR: ${result.prUrl ?? 'n/a'} · Sonar: ${result.sonarUrl ?? 'n/a'}`);
  const tail = (log) => log.split(/\r?\n/).slice(-20).join('\n');
  console.log(`\nON THE ZOMBIE (fix reverted):\n${tail(result.red.log)}\n\nON TODAY'S CODE:\n${tail(result.green.log)}\n\n${result.verdict}`);
  process.exitCode = result.verdict === 'REPLAYED' ? 0 : 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
