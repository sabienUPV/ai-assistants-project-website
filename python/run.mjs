import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const pythonDir = dirname(fileURLToPath(import.meta.url));

// Each profile has an isolated virtual environment and requirements file.
const profiles = {
  pptx: { venv: '.venv', requirements: 'requirements.txt' },
  arasaac: { venv: '.venv-arasaac', requirements: 'requirements-arasaac.txt' },
};
// Python arguments per command; `setup` only prepares the environment.
const commands = {
  convert: { profile: 'pptx', argv: ['convert_pptx_to_mdoc.py'] },
  test: { profile: 'pptx', argv: ['-m', 'unittest', 'discover', '-s', 'tests', '-v'] },
  setup: { profile: 'pptx' },
  'arasaac-index': { profile: 'arasaac', argv: ['-m', 'arasaac.index_arasaac'] },
  'arasaac-match': { profile: 'arasaac', argv: ['-m', 'arasaac.match_arasaac'] },
  'arasaac-check': { profile: 'arasaac', argv: ['-m', 'arasaac.check_arasaac'] },
  'arasaac-review': { profile: 'arasaac', argv: ['-m', 'arasaac.review_arasaac'] },
  'arasaac-review-demo': { profile: 'arasaac', argv: ['-m', 'arasaac.demo_review'] },
  'arasaac-test': { profile: 'arasaac', argv: ['-m', 'unittest', 'discover', '-s', 'arasaac/tests', '-t', '.', '-v'] },
  'arasaac-setup': { profile: 'arasaac' },
};

const [command, ...args] = process.argv.slice(2);
const selected = Object.hasOwn(commands, command) ? commands[command] : undefined;

if (!selected || (!selected.argv && args.length)) {
  console.error(`Usage: node python/run.mjs <${Object.keys(commands).join('|')}> [args...]`);
  process.exit(2);
}

const profile = profiles[selected.profile];
const venv = join(pythonDir, profile.venv);
const python = process.platform === 'win32'
  ? join(venv, 'Scripts', 'python.exe')
  : join(venv, 'bin', 'python');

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

// Stay alive and forward signals so Python can save its progress before exiting.
function runForwardingSignals(executable, argv) {
  const child = spawn(executable, argv, {
    cwd: pythonDir,
    stdio: 'inherit',
    shell: false,
    // Relative CLI paths refer to the invocation directory, not to python/.
    env: { ...process.env, INIT_CWD: process.env.INIT_CWD || process.cwd() },
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    // Windows already delivers Ctrl+C to the child, and kill() would terminate it abruptly.
    process.on(signal, () => {
      if (process.platform !== 'win32') child.kill(signal);
    });
  }
  child.on('error', (error) => {
    console.error(`Could not run ${executable}: ${error.message}`);
    process.exit(1);
  });
  child.on('exit', (status) => process.exit(status ?? 1));
}

const created = !existsSync(venv);
if (created) {
  const executable = process.platform === 'win32' ? 'python' : 'python3';
  run(executable, ['-m', 'venv', profile.venv]);
}

const requirements = readFileSync(join(pythonDir, profile.requirements));
const hash = createHash('sha256').update(requirements).digest('hex');
const stamp = join(venv, '.requirements.sha256');
let installedHash;
try {
  installedHash = readFileSync(stamp, 'utf8').trim();
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
if (created || installedHash !== hash) {
  run(python, ['-m', 'pip', 'install', '-q', '-r', profile.requirements]);
  writeFileSync(stamp, `${hash}\n`);
}

if (selected.argv) {
  const execute = selected.profile === 'arasaac' ? runForwardingSignals : run;
  execute(python, [...selected.argv, ...args]);
}
