import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const pythonDir = dirname(fileURLToPath(import.meta.url));
const venv = join(pythonDir, '.venv');
const python = process.platform === 'win32'
  ? join(venv, 'Scripts', 'python.exe')
  : join(venv, 'bin', 'python');
const [command, ...args] = process.argv.slice(2);

if (!['convert', 'test', 'setup'].includes(command) || (command === 'setup' && args.length)) {
  console.error('Usage: node python/run.mjs <convert|test|setup> [args...]');
  process.exit(2);
}

function run(executable, argv) {
  const result = spawnSync(executable, argv, {
    cwd: pythonDir,
    stdio: 'inherit',
    shell: false,
  });
  if (result.error) {
    console.error(`Could not run ${executable}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const created = !existsSync(venv);
if (created) {
  const executable = process.platform === 'win32' ? 'python' : 'python3';
  run(executable, ['-m', 'venv', '.venv']);
}

const requirements = readFileSync(join(pythonDir, 'requirements.txt'));
const hash = createHash('sha256').update(requirements).digest('hex');
const stamp = join(venv, '.requirements.sha256');
let installedHash;
try {
  installedHash = readFileSync(stamp, 'utf8').trim();
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
if (created || installedHash !== hash) {
  run(python, ['-m', 'pip', 'install', '-q', '-r', 'requirements.txt']);
  writeFileSync(stamp, `${hash}\n`);
}

if (command === 'convert') {
  run(python, ['convert_pptx_to_mdoc.py', ...args]);
} else if (command === 'test') {
  run(python, ['-m', 'unittest', 'discover', '-s', 'tests', '-v', ...args]);
}
