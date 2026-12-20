import { posix } from 'node:path';

export function isTestFile(path) {
  const normalized = posix.normalize(String(path).replaceAll('\\', '/')).replace(/^\.\//, '');
  const parts = normalized.split('/');
  const basename = parts.at(-1) ?? '';
  return parts.some((part) => ['test', 'tests', '__tests__'].includes(part))
    || /\.(?:test|spec)\.[^.]+$/i.test(basename);
}
