import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const hasConcurrency = args.some(arg => arg === '--test-concurrency' || arg.startsWith('--test-concurrency='));

const valueFlags = new Set([
  '--test-concurrency',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-shard',
  '--test-timeout',
]);
let hasTestFile = false;
let expectValue = false;
for (const arg of args) {
  if (expectValue) {
    expectValue = false;
    continue;
  }
  if (valueFlags.has(arg)) {
    expectValue = true;
    continue;
  }
  if (!arg.startsWith('-')) {
    hasTestFile = true;
    break;
  }
}

const cores = availableParallelism();
const defaultConcurrency = process.platform === 'win32'
  ? Math.max(1, Math.min(4, cores - 1))
  : Math.max(1, cores - 1);

const testArgs = ['--test'];
if (!hasConcurrency) testArgs.push(`--test-concurrency=${defaultConcurrency}`);
testArgs.push(...args);
if (!hasTestFile) {
  const files = readdirSync(dir)
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
    .map(name => path.join(dir, name));
  testArgs.push(...files);
}

const result = spawnSync(process.execPath, testArgs, { stdio: 'inherit' });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
