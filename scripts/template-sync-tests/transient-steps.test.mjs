import * as h from './helpers.mjs';
const { test, assert, Writable, root, runTransientStep } = h;

function capture(tty = false, columns) {
  let text = '';
  const stream = new Writable({
    write(chunk, encoding, callback) {
      text += chunk.toString();
      callback();
    },
  });
  stream.isTTY = tty;
  stream.columns = columns;
  return { stream, text: () => text };
}

function step(source, { tty = true, columns, env = {} } = {}) {
  const output = capture(tty, columns);
  const errorOutput = capture(tty, columns);
  const operation = runTransientStep('mock validation', process.execPath, ['-e', source], {
    cwd: root,
    output: output.stream,
    errorOutput: errorOutput.stream,
    env: { ...process.env, NO_COLOR: '1', ...env },
  });
  return { operation, output, errorOutput };
}

test('transient preview strips ANSI and treats carriage returns as line overwrites', async () => {
  const { operation, output } = step(
    "process.stdout.write('\\x1b[31mobsolete\\x1b[0m\\roverwritten\\n'); setTimeout(() => {}, 300);",
  );
  await operation;
  const plain = output.text().replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
  assert.match(plain, /overwritten/);
  assert.doesNotMatch(plain, /obsolete|31m/);
});

test('transient preview keeps only the last five output lines', async () => {
  const { operation, output } = step(
    "for (let i = 1; i <= 6; i++) process.stdout.write(`line-${i}\\n`); setTimeout(() => {}, 300);",
  );
  await operation;
  const plain = output.text().replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
  assert.doesNotMatch(plain, /line-1/);
  for (let i = 2; i <= 6; i++) assert.match(plain, new RegExp(`line-${i}`));
});

test('transient preview truncates lines to the available terminal width', async () => {
  const { operation, output } = step(
    "process.stdout.write('12345678901234567890\\n'); setTimeout(() => {}, 300);",
    { columns: 16 },
  );
  await operation;
  const plain = output.text().replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
  const previewRows = plain.split('\n').filter(line => line.startsWith('  '));
  assert.ok(previewRows.length > 0);
  assert.ok(previewRows.every(line => line.length <= 14), previewRows.join('\n'));
});

test('TTY transient output rewrites and clears its preview block', async () => {
  const { operation, output } = step("process.stdout.write('preview\\n'); setTimeout(() => {}, 300);");
  await operation;
  assert.match(output.text(), /\x1B\[\d+A\r\x1B\[0J/);
  assert.match(output.text(), /✓ mock validation \(\d+\.\d+s\)/);
  assert.match(output.text(), /\x1B\[0m/);
  assert.doesNotMatch(output.text(), /\x1B\[2m/);
});

test('TTY transient preview dims output when NO_COLOR is unset', async () => {
  const { operation, output } = step("process.stdout.write('preview\\n'); setTimeout(() => {}, 300);", {
    env: { NO_COLOR: undefined },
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
