import * as h from './helpers.mjs';
const { test, assert, Writable, root, runTransientStep, runTransientTask } = h;

const ansiPattern = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-_])|\x9B[0-?]*[ -/]*[@-~]/g;
const stripAnsi = text => text.replace(ansiPattern, '');

function capture(tty = false, columns) {
  const chunks = [];
  const stream = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  stream.isTTY = tty;
  stream.columns = columns;
  return {
    stream,
    chunks,
    text: () => chunks.join(''),
  };
}

function splitFrames(text) {
  return [...text.matchAll(/\x1B\[\?2026h([\s\S]*?)\x1B\[\?2026l/g)].map(match => match[1]);
}

function step(source, { tty = true, columns, noColor = true, label = 'mock validation' } = {}) {
  const output = capture(tty, columns);
  const errorOutput = capture(tty, columns);
  const env = { ...process.env };
  if (noColor) env.NO_COLOR = '1';
  else delete env.NO_COLOR;
  const operation = runTransientStep(label, process.execPath, ['-e', source], {
    cwd: root,
    output: output.stream,
    errorOutput: errorOutput.stream,
    env,
  });
  return { operation, output, errorOutput };
}

test('transient preview strips ANSI and treats carriage returns as line overwrites', async () => {
  const { operation, output } = step(
    "process.stdout.write('\\x1b[31mobsolete\\x1b[0m\\roverwritten\\n'); setTimeout(() => {}, 120);",
  );
  await operation;
  const previewFrames = splitFrames(output.text())
    .map(stripAnsi)
    .filter(frame => frame.includes('Running mock validation...'));
  assert.ok(previewFrames.length > 0);
  const lastPreview = previewFrames.at(-1);
  assert.match(lastPreview, /overwritten/);
  assert.doesNotMatch(lastPreview, /obsolete|31m/);
});

test('transient preview keeps only the last five output lines per frame', async () => {
  const { operation, output } = step(
    "for (let i = 1; i <= 6; i++) process.stdout.write(`line-${i}\\n`); setTimeout(() => {}, 120);",
  );
  await operation;
  const previewFrames = splitFrames(output.text())
    .map(stripAnsi)
    .filter(frame => frame.includes('Running mock validation...'));
  assert.ok(previewFrames.length > 0);
  for (const frame of previewFrames) {
    const previewRows = frame.split('\n').filter(line => line.startsWith('  '));
    assert.ok(previewRows.length <= 5, `expected <= 5 preview rows, got ${previewRows.length}: ${previewRows.join(' | ')}`);
  }
  const lastPreview = previewFrames.at(-1);
  assert.doesNotMatch(lastPreview, /line-1/);
  for (let i = 2; i <= 6; i++) assert.match(lastPreview, new RegExp(`line-${i}`));
});

test('transient preview shows a live partial or carriage-return line without a trailing newline', async () => {
  const { operation, output } = step(
    "process.stdout.write('step 1\\rstep 2'); setTimeout(() => {}, 120);",
  );
  await operation;
  const previewFrames = splitFrames(output.text())
    .map(stripAnsi)
    .filter(frame => frame.includes('Running mock validation...'));
  assert.ok(previewFrames.some(frame => frame.includes('  step 2') && !frame.includes('step 1')));
});

test('transient preview keeps stdout and stderr partial lines separate', async () => {
  const { operation, output } = step(
    "process.stdout.write('out-part'); setTimeout(() => { process.stderr.write('err-part'); setTimeout(() => {}, 120); }, 80);",
  );
  await operation;
  const previewFrames = splitFrames(output.text())
    .map(stripAnsi)
    .filter(frame => frame.includes('Running mock validation...'));
  const lastPreview = previewFrames.at(-1);
  assert.match(lastPreview, /^  out-part$/m);
  assert.match(lastPreview, /^  err-part$/m);
  assert.doesNotMatch(lastPreview, /out-parterr-part|err-partout-part/);
});

test('transient preview decodes UTF-8 multibyte characters split across chunks', async () => {
  const { operation, output } = step(
    "const bytes = Buffer.from('café\\n', 'utf8'); process.stdout.write(bytes.subarray(0, 4)); setTimeout(() => { process.stdout.write(bytes.subarray(4)); setTimeout(() => {}, 120); }, 80);",
  );
  await operation;
  const previewFrames = splitFrames(output.text())
    .map(stripAnsi)
    .filter(frame => frame.includes('Running mock validation...'));
  assert.ok(previewFrames.some(frame => frame.includes('café')));
  assert.ok(previewFrames.every(frame => !frame.includes('\uFFFD')));
});

test('transient preview truncates headers and preview lines to the terminal width', async () => {
  const { operation, output } = step(
    "process.stdout.write('12345678901234567890\\n'); setTimeout(() => {}, 120);",
    { columns: 16, label: 'a-very-long-validation-step-label' },
  );
  await operation;
  const previewFrames = splitFrames(output.text())
    .map(frame => stripAnsi(frame).replace(/^\r+/, ''))
    .filter(frame => frame.includes('Running '));
  assert.ok(previewFrames.length > 0);
  const lastPreview = previewFrames.at(-1);
  const rows = lastPreview.split('\n').filter(Boolean);
  assert.ok(rows[0].length <= 16, `header exceeded width: ${rows[0]}`);
  const previewRows = rows.filter(line => line.startsWith('  '));
  assert.ok(previewRows.length > 0);
  assert.ok(previewRows.every(line => line.length <= 14), previewRows.join('\n'));
});

test('TTY transient output uses single-write synchronized frames with balanced cursor toggling and clean exit', async () => {
  const { operation, output } = step("process.stdout.write('preview\\n'); setTimeout(() => {}, 120);");
  await operation;
  const raw = output.text();
  assert.ok(output.chunks.length > 0);
  assert.ok(
    output.chunks.every(chunk => chunk.startsWith('\x1B[?2026h') && chunk.endsWith('\x1B[?2026l')),
    'expected every TTY write chunk to be wrapped in synchronized output sequences',
  );
  assert.equal((raw.match(/\x1B\[\?25l/g) || []).length, 1);
  assert.equal((raw.match(/\x1B\[\?25h/g) || []).length, 1);
  assert.match(raw, /\x1B\[K/);
  assert.doesNotMatch(raw, /\x1B\[2m/);
  const finalFrame = output.chunks.at(-1);
  assert.match(finalFrame, /\x1B\[\?25h\x1B\[0m✓ mock validation \(\d+\.\d+s\)\x1B\[K\n/);
  assert.doesNotMatch(finalFrame, /(\x1B\[K\n){2,}\x1B\[0J/);
});

test('TTY transient preview dims output when NO_COLOR is unset', async () => {
  const { operation, output } = step("process.stdout.write('preview\\n'); setTimeout(() => {}, 120);", {
    noColor: false,
  });
  await operation;
  assert.match(output.text(), /\x1B\[2mpreview\x1B\[0m/);
});

test('non-TTY transient output contains no ANSI or cursor-control sequences', async () => {
  const { operation, output } = step("process.stdout.write('preview\\n');", { tty: false });
  await operation;
  assert.match(output.text(), /Running mock validation\.\.\./);
  assert.match(output.text(), /✓ mock validation \(\d+\.\d+s\)/);
  assert.doesNotMatch(output.text(), /\x1B/);
});

test('failed transient steps print all captured stdout and stderr before rejecting', async () => {
  const stdout = 'stdout-diagnostic-'.repeat(300);
  const stderr = 'stderr-diagnostic-'.repeat(300);
  const source = `process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = 7;`;
  const { operation, output, errorOutput } = step(source, { tty: false });
  await assert.rejects(operation, /mock validation failed: Process exited with 7/);
  assert.ok(output.text().includes(stdout));
  assert.ok(errorOutput.text().includes(stderr));
  assert.match(output.text(), /✗ mock validation \(\d+\.\d+s\)/);
});

test('runTransientTask renders synchronized TTY timer and restores cursor on error', async () => {
  const output = capture(true, 80);
  const result = await runTransientTask('Removing worktree', async () => {
    await new Promise(resolve => setTimeout(resolve, 30));
    return 'done';
  }, { output: output.stream, successLabel: 'Removed worktree' });
  assert.equal(result, 'done');
  assert.ok(output.chunks.every(chunk => chunk.startsWith('\x1B[?2026h') && chunk.endsWith('\x1B[?2026l')));
  assert.equal((output.text().match(/\x1B\[\?25l/g) || []).length, 1);
  assert.equal((output.text().match(/\x1B\[\?25h/g) || []).length, 1);
  assert.match(output.text(), /✓ Removed worktree \(\d+\.\d+s\)/);

  const failingOutput = capture(true, 80);
  await assert.rejects(
    runTransientTask('Removing worktree', async () => {
      throw new Error('boom');
    }, { output: failingOutput.stream }),
    /boom/,
  );
  assert.equal((failingOutput.text().match(/\x1B\[\?25l/g) || []).length, 1);
  assert.equal((failingOutput.text().match(/\x1B\[\?25h/g) || []).length, 1);
  assert.match(failingOutput.text(), /✗ Removing worktree \(\d+\.\d+s\)/);
});
