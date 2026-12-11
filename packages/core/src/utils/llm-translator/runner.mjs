#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const directory = path.resolve('.translator');
const pidFile = path.join(directory, 'translator.pid');
const logFile = path.join(directory, 'translator.log');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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

function npmCommand(args) {
  if (process.env.npm_execpath) {
    return [process.execPath, [process.env.npm_execpath, 'run', 'translate', '--', ...args]];
  }
  if (process.platform === 'win32') {
    throw new Error('On Windows, start the runner through npm run translate:bg.');
  }
  return ['npm', ['run', 'translate', '--', ...args]];
}

async function start(args) {
  if (args[0] === '--') args.shift();
  mkdirSync(directory, { recursive: true });
  const [command, commandArgs] = npmCommand(args);

  for (;;) {
    try {
      writeFileSync(pidFile, `${process.pid}\n`, { flag: 'wx' });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = activePid();
      if (pid !== null) throw new Error(`A translator process is already running (PID ${pid}).`);
    }
  }

  let child;
  try {
    const outFd = openSync(logFile, 'a');
    let errFd;
    try {
      errFd = openSync(logFile, 'a');
      child = spawn(command, commandArgs, {
        detached: true,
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
  console.log(`Translator started (PID ${child.pid}). Log: ${logFile}`);
  console.log('Use npm run translate:status, npm run translate:logs, or npm run translate:stop.');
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
  console.log(pid === null ? 'Translator is not running.' : `Translator is running (PID ${pid}).`);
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
    console.log('Translator is not running.');
    return;
  }
  if (process.platform === 'win32') {
    console.warn('Windows cannot deliver a graceful SIGINT to a detached process tree; stopping it forcibly.');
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
      console.warn('Translator did not exit within 15 seconds; sending SIGTERM.');
      try {
        process.kill(-pid, 'SIGTERM');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
  }
  if (!await waitForExit(pid, 5000)) {
    throw new Error(`Translator process ${pid} is still running; PID file retained.`);
  }
  removePid(pid);
  console.log(`Translator stopped (PID ${pid}).`);
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'start') await start(args);
  else if (command === 'status' && args.length === 0) status();
  else if (command === 'logs' && args.length === 0) await logs();
  else if (command === 'stop' && args.length === 0) await stop();
  else throw new Error('Usage: runner.mjs start [-- <translator-args...>] | status | logs | stop');
} catch (error) {
  console.error(`Translator runner: ${error.message}`);
  process.exitCode = 1;
}
