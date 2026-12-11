import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../src/utils/llm-translator/runner.mjs', import.meta.url));

async function waitFor(predicate) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(50);
  }
  throw new Error('Timed out waiting for the mock translator.');
}

test('background runner starts, guards duplicates, reports status and stops', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'translator-runner-'));
  const mock = path.join(directory, 'mock-npm.mjs');
  const log = path.join(directory, '.translator', 'translator.log');
  const pidFile = path.join(directory, '.translator', 'translator.pid');
  writeFileSync(mock, `
import { spawn } from 'node:child_process';
console.log('mock arguments: ' + JSON.stringify(process.argv.slice(2)));
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
console.log('mock descendant: ' + child.pid);
process.on('SIGINT', () => { console.log('mock interrupted'); process.exit(0); });
setInterval(() => {}, 1000);
`);
  const env = { ...process.env, npm_execpath: mock };
  const run = (...args) => spawnSync(process.execPath, [runner, ...args], {
    cwd: directory, env, encoding: 'utf8', timeout: 25000,
  });
  let follower;
  try {
    const started = run('start', '--', '-i', 'file with spaces.csv', '-l', 'es');
    assert.equal(started.status, 0, started.stderr);
    assert.match(started.stdout, /Translator started \(PID \d+\)/);
    await waitFor(() => existsSync(log) && readFileSync(log, 'utf8').includes('mock descendant:'));
    assert.match(readFileSync(log, 'utf8'), /"run","translate","--","-i","file with spaces\.csv","-l","es"/);
    const descendantPid = Number(readFileSync(log, 'utf8').match(/mock descendant: (\d+)/)[1]);

    const duplicate = run('start');
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /already running/);
    const status = run('status');
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /Translator is running/);
    assert.match(status.stdout, /mock arguments:/);

    let followed = '';
    follower = spawn(process.execPath, [runner, 'logs'], { cwd: directory, env });
    follower.stdout.on('data', data => { followed += data; });
    await waitFor(() => followed.includes('mock arguments:'));
    appendFileSync(log, 'new log line\n');
    await waitFor(() => followed.includes('new log line'));

    const stopped = run('stop');
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.match(stopped.stdout, /Translator stopped/);
    assert.equal(existsSync(pidFile), false);
    assert.throws(() => process.kill(descendantPid, 0), { code: 'ESRCH' });
    if (process.platform !== 'win32') assert.match(readFileSync(log, 'utf8'), /mock interrupted/);
    assert.match(run('status').stdout, /Translator is not running/);
  } finally {
    if (follower && follower.exitCode === null) {
      const closed = once(follower, 'close');
      follower.kill();
      await closed;
    }
    if (existsSync(pidFile)) {
      const cleanup = run('stop');
      if (cleanup.status !== 0) throw new Error(`Failed to stop mock translator: ${cleanup.stderr}`);
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('status removes a stale PID and shows the last 15 log lines', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'translator-runner-stale-'));
  const state = path.join(directory, '.translator');
  try {
    mkdirSync(state);
    writeFileSync(path.join(state, 'translator.pid'), '2147483647\n');
    writeFileSync(path.join(state, 'translator.log'), Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
    const result = spawnSync(process.execPath, [runner, 'status'], {
      cwd: directory, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Translator is not running/);
    assert.doesNotMatch(result.stdout, /line 5\n/);
    assert.match(result.stdout, /line 6\n/);
    assert.match(result.stdout, /line 20/);
    assert.equal(existsSync(path.join(state, 'translator.pid')), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
