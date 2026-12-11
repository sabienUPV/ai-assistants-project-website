#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const directory = path.resolve('.pptx-converter');
const pidFile = path.join(directory, 'converter.pid');
const logFile = path.join(directory, 'converter.log');
const converterFile = path.join('python', 'convert_pptx_to_mdoc.py');
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function isAlive(pid, group = false) {
  try {
    process.kill(group && process.platform !== 'win32' ? -pid : pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

function readPid() {
  let contents;
  try {
    contents = readFileSync(pidFile, 'utf8').trim();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const pid = Number(contents);
  if (!/^[0-9]+$/.test(contents) || !Number.isSafeInteger(pid) || pid <= 1) {
    throw new Error(`Invalid PID in ${pidFile}; inspect and remove it manually.`);
  }
  return pid;
}

function removePid(pid) {
  if (readPid() === pid) unlinkSync(pidFile);
}

function activePid() {
  const pid = readPid();
  if (pid === null) return null;
  if (isAlive(pid) || (process.platform !== 'win32' && isAlive(pid, true))) return pid;
  removePid(pid);
  return null;
}

function findPython() {
  if (process.env.PPTX_PYTHON) return process.env.PPTX_PYTHON;

  const virtualEnvironments = process.platform === 'win32'
    ? [
        path.join('python', '.venv', 'Scripts', 'python.exe'),
        path.join('.venv', 'Scripts', 'python.exe'),
      ]
    : [
        path.join('python', '.venv', 'bin', 'python'),
        path.join('.venv', 'bin', 'python'),
      ];
  for (const candidate of virtualEnvironments) {
    if (existsSync(candidate)) return path.resolve(candidate);
  }

  const commands = process.platform === 'win32' ? ['python'] : ['python3', 'python'];
  for (const command of commands) {
    const result = spawnSync(command, ['--version'], { stdio: 'ignore' });
    if (!result.error && result.status === 0) return command;
  }
  throw new Error('No Python interpreter found. Set PPTX_PYTHON or install Python 3 on PATH.');
}

async function start(args) {
  if (args[0] === '--') args.shift();
  mkdirSync(directory, { recursive: true });

  for (;;) {
    try {
      writeFileSync(pidFile, `${process.pid}\n`, { flag: 'wx' });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = activePid();
      if (pid !== null) {
        throw new Error(`A PPTX converter process is already running (PID ${pid}).`);
      }
    }
  }

  let child;
  try {
    const python = findPython();
    const outFd = openSync(logFile, 'a');
    let errFd;
    try {
      errFd = openSync(logFile, 'a');
      child = spawn(python, [converterFile, ...args], {
        cwd: process.cwd(),
        detached: true,
        env: { ...process.env, PYTHONUNBUFFERED: '1' },
        stdio: ['ignore', outFd, errFd],
      });
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
    } finally {
      closeSync(outFd);
      if (errFd !== undefined) closeSync(errFd);
    }
    writeFileSync(pidFile, `${child.pid}\n`);
    child.unref();
    console.log(`PPTX converter started (PID ${child.pid}).`);
    console.log(`Python: ${python}`);
    console.log(`Log: ${logFile}`);
    console.log('Use npm run pptx:status, npm run pptx:logs, or npm run pptx:stop.');
  } catch (error) {
    if (child?.pid) {
      try {
        process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGTERM');
      } catch (killError) {
        if (killError.code !== 'ESRCH') throw killError;
      }
    }
    removePid(process.pid);
    throw error;
  }
}

function lastLines(file, count) {
  const fd = openSync(file, 'r');
  try {
    let position = statSync(file).size;
    const chunks = [];
    let newlines = 0;
    while (position > 0 && newlines <= count) {
      const length = Math.min(8192, position);
      position -= length;
      const chunk = Buffer.alloc(length);
      const bytesRead = readSync(fd, chunk, 0, length, position);
      const data = chunk.subarray(0, bytesRead);
      chunks.unshift(data);
      for (const byte of data) if (byte === 10) newlines++;
    }
    const lines = Buffer.concat(chunks).toString('utf8').split('\n');
    if (lines.at(-1) === '') lines.pop();
    return lines.slice(-count).join('\n');
  } finally {
    closeSync(fd);
  }
}

function status() {
  const pid = activePid();
  console.log(pid === null ? 'PPTX converter is not running.' : `PPTX converter is running (PID ${pid}).`);
  if (existsSync(logFile)) {
    const tail = lastLines(logFile, 15);
    if (tail) console.log(`Last log lines:\n${tail}`);
  }
}

async function logs() {
  if (!existsSync(logFile)) throw new Error(`Log file does not exist: ${logFile}`);
  let position = 0;
  let decoder = new StringDecoder('utf8');
  for (;;) {
    const fd = openSync(logFile, 'r');
    try {
      const size = statSync(logFile).size;
      if (size < position) {
        position = 0;
        decoder = new StringDecoder('utf8');
      }
      const buffer = Buffer.alloc(65536);
      while (position < size) {
        const bytesRead = readSync(fd, buffer, 0, Math.min(buffer.length, size - position), position);
        if (!bytesRead) break;
        position += bytesRead;
        process.stdout.write(decoder.write(buffer.subarray(0, bytesRead)));
      }
    } finally {
      closeSync(fd);
    }
    await sleep(500);
  }
}

async function waitForExit(pid, timeout) {
  const deadline = Date.now() + timeout;
  while (isAlive(pid, process.platform !== 'win32')) {
    if (Date.now() >= deadline) return false;
    await sleep(200);
  }
  return true;
}

async function stop() {
  const pid = activePid();
  if (pid === null) {
    console.log('PPTX converter is not running.');
    return;
  }

  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8' });
    if (result.error) throw result.error;
    if (result.status !== 0 && isAlive(pid)) {
      throw new Error(`Could not stop PID ${pid}: ${result.stderr.trim()}`);
    }
  } else {
    try {
      process.kill(-pid, 'SIGINT');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
    if (!await waitForExit(pid, 15000)) {
      console.warn('PPTX converter did not exit within 15 seconds; sending SIGTERM.');
      try {
        process.kill(-pid, 'SIGTERM');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
  }

  if (!await waitForExit(pid, 5000)) {
    throw new Error(`PPTX converter process ${pid} is still running; PID file retained.`);
  }
  removePid(pid);
  console.log(`PPTX converter stopped (PID ${pid}).`);
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'start') await start(args);
  else if (command === 'status' && args.length === 0) status();
  else if (command === 'logs' && args.length === 0) await logs();
  else if (command === 'stop' && args.length === 0) await stop();
  else throw new Error('Usage: runner.mjs start [-- <converter-args...>] | status | logs | stop');
} catch (error) {
  console.error(`PPTX runner: ${error.message}`);
  process.exitCode = 1;
}
