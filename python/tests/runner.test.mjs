import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../runner.mjs', import.meta.url));
const mockConverter = `
const fs = require('node:fs');
fs.writeFileSync(process.env.PPTX_MOCK_STARTED, JSON.stringify({
  args: process.argv.slice(1),
  unbuffered: process.env.PYTHONUNBUFFERED,
}));
console.log('Mock converter started');
process.on('SIGINT', () => {
  fs.appendFileSync(process.env.PPTX_MOCK_STARTED, '\\\\nSIGINT');
  process.exit(0);
});
setInterval(() => {}, 1000);
`;

function setup(t, { python = process.execPath, venv = false } = {}) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'pptx-runner-'));
  const converterPath = path.join(cwd, 'python', 'convert_pptx_to_mdoc.py');
  const marker = path.join(cwd, 'mock-started.json');
  mkdirSync(path.dirname(converterPath), { recursive: true });
  writeFileSync(converterPath, mockConverter);

  let configuredPython = python;
  if (venv) {
    const relativePython = process.platform === 'win32'
      ? path.join('python', '.venv', 'Scripts', 'python.exe')
      : path.join('python', '.venv', 'bin', 'python');
    configuredPython = path.join(cwd, relativePython);
    mkdirSync(path.dirname(configuredPython), { recursive: true });
    copyFileSync(process.execPath, configuredPython);
    if (process.platform !== 'win32') chmodSync(configuredPython, 0o755);
  }

  const env = {
    ...process.env,
    PPTX_MOCK_STARTED: marker,
  };
  if (python) env.PPTX_PYTHON = python;
  else delete env.PPTX_PYTHON;

  const run = (...args) => spawnSync(process.execPath, [runner, ...args], {
    cwd,
    encoding: 'utf8',
    env,
    timeout: 20000,
  });
  t.after(() => {
    const pidPath = path.join(cwd, '.pptx-converter', 'converter.pid');
    if (readPidIfPresent(pidPath)) run('stop');
    rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, env, marker, run, configuredPython };
}

function readPidIfPresent(pidPath) {
  try {
    return Number(readFileSync(pidPath, 'utf8').trim());
  } catch {
    return null;
  }
}

async function waitForFile(file) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  throw new Error(`Timed out waiting for ${file}`);
}

test('start launches the converter with forwarded arguments and records its PID', async t => {
  const { cwd, marker, run } = setup(t);
  const started = run('start', '--', '--api', '-y');
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stdout, /Python: .*node/i);
  assert.match(started.stdout, /npm run pptx:status/);

  const { args, unbuffered } = JSON.parse(await waitForFile(marker));
  assert.deepEqual(args, [path.join(cwd, 'python', 'convert_pptx_to_mdoc.py'), '--api', '-y']);
  assert.equal(unbuffered, '1');
  const pidPath = path.join(path.dirname(marker), '.pptx-converter', 'converter.pid');
  assert.ok(readPidIfPresent(pidPath) > 1);
});

test('start rejects duplicate runs rather than launching a second converter', async t => {
  const { run } = setup(t);
  const started = run('start');
  assert.equal(started.status, 0, started.stderr);
  const duplicate = run('start');
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /already running/);
});

test('status reports a live process and its latest log lines', async t => {
  const { marker, run } = setup(t);
  assert.equal(run('start').status, 0);
  await waitForFile(marker);

  const result = run('status');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PPTX converter is running/);
  assert.match(result.stdout, /Mock converter started/);
});

test('stop terminates the process and removes its PID file', async t => {
  const { cwd, marker, run } = setup(t);
  assert.equal(run('start').status, 0);
  await waitForFile(marker);

  const result = run('stop');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PPTX converter stopped/);
  assert.equal(readPidIfPresent(path.join(cwd, '.pptx-converter', 'converter.pid')), null);
});

test('status removes a stale PID file', t => {
  const { cwd, run } = setup(t);
  const directory = path.join(cwd, '.pptx-converter');
  mkdirSync(directory, { recursive: true });
  const pidPath = path.join(directory, 'converter.pid');
  writeFileSync(pidPath, '99999999\n');

  const result = run('status');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PPTX converter is not running/);
  assert.equal(readPidIfPresent(pidPath), null);
});

test('start prefers the project Python virtual environment when configured', async t => {
  const { marker, run, configuredPython } = setup(t, { python: null, venv: true });
  const result = run('start');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(configuredPython.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const { args } = JSON.parse(await waitForFile(marker));
  assert.deepEqual(args, [path.join(path.dirname(marker), 'python', 'convert_pptx_to_mdoc.py')]);
});
