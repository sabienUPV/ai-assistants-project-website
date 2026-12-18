import * as h from './helpers.mjs';
const { test, assert, spawnSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, randomUUID, PassThrough, Writable, os, path, Ajv, mergeProjectManifest, owner, parseManifest, parseArgs, runInteractive, main, root, cli, syntheticManifest, run, git, sync, put, configure, commit, fixture, withFixture, publish, schemaValidators, configureFeature, setupShowcase, setupReadme, waitForPrompt } = h;

test('interactive wizard runs init with the default answers on simulated streams', async () => withFixture(async f => {
  let promptOutput = '';
  const input = new PassThrough();
  const output = new Writable({
    write(chunk, encoding, callback) {
      promptOutput += chunk.toString();
      callback();
    },
  });
  const wizard = runInteractive(f.project, input, output);
  for (const prompt of [
    'Choose an action (1/2/3/4)',
    'Template remote URL (optional)',
    'Features (all, none, comma-separated keys; Enter keeps current settings):',
    'Features to disable (comma-separated keys; Enter keeps defaults):',
    'Remove showcase examples? (Y/n):',
  ]) {
    await waitForPrompt(() => promptOutput, prompt, wizard);
    input.write('\n');
  }
  await wizard;
  input.end();
  assert.match(promptOutput, /1\. init[\s\S]*2\. pull[\s\S]*3\. push/);
  assert.match(promptOutput, /Available features:/);
  assert.match(promptOutput, /Features to disable/);
  assert.match(promptOutput, /Remove showcase examples\? \(Y\/n\)/);
  assert.equal(existsSync(path.join(f.project, 'private', 'default.ts')), true);
}));

test('interactive init offers the manifest URL when the remote is missing', async () => withFixture(async f => {
  const manifest = JSON.parse(readFileSync(path.join(f.project, 'template.manifest.json'), 'utf8'));
  manifest.templateUrl = f.bare;
  put(f.project, 'template.manifest.json', JSON.stringify(manifest));
  git(f.project, 'remote', 'remove', 'template');
  let text = '';
  const input = new PassThrough();
  const output = new Writable({ write(chunk, encoding, callback) { text += chunk.toString(); callback(); } });
  try {
    const operation = runInteractive(f.project, input, output);
    for (const prompt of [
      'Choose an action (1/2/3/4)', `Template remote URL (optional) [${f.bare}]`,
      'Features (all, none, comma-separated keys; Enter keeps current settings):',
      'Features to disable (comma-separated keys; Enter keeps defaults):', 'Remove showcase examples? (Y/n):',
    ]) {
      await waitForPrompt(() => text, prompt, operation);
      input.write('\n');
    }
    await operation;
    assert.equal(git(f.project, 'remote', 'get-url', 'template').stdout.trim(), f.bare);
  } finally {
    input.end();
  }
}));

test('interactive wizard passes a push message and offers sync-base', async () => withFixture(async f => {
  put(f.project, 'shared.txt', 'improved\n');
  commit(f.project, 'original subject');
  let promptOutput = '';
  const input = new PassThrough();
  const output = new Writable({
    write(chunk, encoding, callback) {
      promptOutput += chunk.toString();
      callback();
    },
  });
  try {
    const wizard = runInteractive(f.project, input, output);
    for (const [prompt, answer] of [
      ['Choose an action (1/2/3/4)', '3\n'],
      ['Branch name', 'wizard-push\n'],
      ['Commit message (Enter generates one):', 'Wizard commit message\n'],
      ['Publish, merge into template main, sync-base, and push project origin? (Y/n):', 'n\n'],
      ['Publish branch for a PR without merging locally? (Y/n):', 'y\n'],
    ]) {
      await waitForPrompt(() => promptOutput, prompt, wizard);
      input.write(answer);
    }
    await wizard;
    assert.match(promptOutput, /4\. sync-base/);
    assert.match(promptOutput, /Commit message/);
    assert.equal(git(f.project, 'log', '-1', '--format=%s', 'wizard-push').stdout.trim(), 'Wizard commit message');
  } finally {
    input.end();
    const worktreeList = git(f.project, 'worktree', 'list', '--porcelain').stdout;
    const worktree = /^worktree (.+tpl-push-[a-f0-9]+)$/m.exec(worktreeList)?.[1].trim();
    if (worktree && existsSync(worktree)) rmSync(worktree, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    git(f.project, 'worktree', 'prune');
  }
}));

test('interactive wizard runs sync-base without prompting for a branch', async () => withFixture(async f => {
  put(f.upstream, 'private/data.txt', 'upstream project-only update\n');
  commit(f.upstream, 'advance template history');
  publish(f);
  let promptOutput = '';
  const input = new PassThrough();
  const output = new Writable({
    write(chunk, encoding, callback) {
      promptOutput += chunk.toString();
      callback();
    },
  });
  try {
    const wizard = runInteractive(f.project, input, output);
    await waitForPrompt(() => promptOutput, 'Choose an action (1/2/3/4)', wizard);
    input.write('4\n');
    await wizard;
    assert.doesNotMatch(promptOutput, /Branch name/);
    assert.equal(git(f.project, 'rev-parse', 'HEAD^2').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
  } finally {
    input.end();
  }
}));

test('no-argument invocation in a non-TTY environment reports usage', () => {
  const result = sync(os.tmpdir());
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /template-sync: Usage:/);
});

test('parseArgs accepts dash-leading messages and rejects invalid, empty, duplicate, missing, and contradictory options', () => {
  assert.deepEqual(parseArgs(['push', '-m', '- fix']), {
    command: 'push', options: { '--message': '- fix' },
  });
  for (const args of [
    ['push', '-m', ''],
    ['push', '--message', '   '],
    ['push', '-m', '--no-publish'],
    ['push', '-m', '--branch'],
    ['push', '-m', '--not-an-option'],
    ['push', '-m', 'one', '--message', 'two'],
    ['push', '--message'],
    ['push', '--publish'],
    ['push', '--template-dir', 'template', '--no-publish'],
    ['push', '--template-dir', 'template', '--no-merge-template'],
    ['push', '--no-publish', '--no-merge-template'],
    ['pull', '--template-dir', 'template'],
    ['init', '--no-merge-template'],
    ['push', '--no-apply'],
    ['init', '--no-apply'],
    ['init', '--no-push-origin'],
    ['sync-base', '--yes'],
    ['init', '-y'],
  ]) assert.throws(() => parseArgs(args), /invalid option|cannot be combined|usage:/i, args.join(' '));
});

test('prompt wait rejects immediately when the interactive operation fails early', async () => {
  const failure = new Error('wizard failed early');
  await assert.rejects(waitForPrompt(() => '', 'missing prompt', Promise.reject(failure)), error => error === failure);
});

test('CLI reports invalid message and contradictory option combinations', () => {
  const emptyMessage = sync(os.tmpdir(), 'push', '-m', '');
  assert.notEqual(emptyMessage.status, 0);
  assert.match(emptyMessage.stderr, /Invalid option: -m/);
  const conflict = sync(os.tmpdir(), 'push', '--template-dir', path.join(os.tmpdir(), 'unused-template'), '--no-merge-template');
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /cannot be combined/i);
});

test('-y skips prompts but does not bypass clean-worktree safety checks', () => withFixture(f => {
  put(f.project, 'untracked.txt', 'keep this file\n');
  for (const command of [
    ['push', '-y', '--no-publish'],
    ['pull', '--yes', '--no-apply'],
  ]) {
    const result = sync(f.project, ...command);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Worktree must be clean/);
  }
}));
