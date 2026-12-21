import * as h from './helpers.mjs';
const { test, assert, spawnSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, randomUUID, PassThrough, Writable, os, path, Ajv, mergeProjectManifest, owner, parseManifest, parseArgs, runInteractive, main, root, cli, syntheticManifest, run, git, sync, put, configure, commit, fixture, withFixture, publish, schemaValidators, configureFeature, setupShowcase, setupReadme, waitForPrompt, printPushRecovery } = h;

test('push honors explicit template directory and can skip project origin push', () => withFixture(f => {
  const alternate = path.join(f.dir, 'alternate-template');
  git(f.dir, 'clone', f.bare, alternate);
  configure(alternate);
  put(f.project, 'shared.txt', 'explicit checkout improvement\n');
  commit(f.project, 'explicit checkout improvement');
  const result = sync(f.project, 'push', '--branch', 'explicit-template-dir', '--template-dir', alternate, '--no-push-origin',
    '--message', 'Template checkout improvement');
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(git(alternate, 'show', 'main:shared.txt').stdout, 'explicit checkout improvement\n');
  assert.notEqual(git(f.dir, `--git-dir=${f.projectRemote}`, 'rev-parse', 'refs/heads/main').stdout.trim(),
    git(f.project, 'rev-parse', 'HEAD').stdout.trim());
  assert.equal(git(f.project, 'rev-parse', 'HEAD^2').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
}));

test('push rejects a mismatched template checkout before creating a worktree', () => withFixture(f => {
  git(f.templateCheckout, 'remote', 'set-url', 'origin', f.projectRemote);
  put(f.project, 'shared.txt', 'improvement\n');
  commit(f.project, 'improvement');
  const worktree = path.join(f.dir, 'must-not-exist');
  const result = sync(f.project, 'push', '--branch', 'mismatched-checkout', '--worktree', worktree);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /origin does not match the project's template remote/i);
  assert.equal(existsSync(worktree), false);
  assert.equal(run(f.dir, 'git', [`--git-dir=${f.bare}`, 'show-ref', '--verify', 'refs/heads/mismatched-checkout'], false).status !== 0, true);
}));

test('push rejects dirty and behind template checkouts before creating a worktree', () => withFixture(async f => {
  put(f.project, 'shared.txt', 'project improvement\n');
  commit(f.project, 'project improvement');
  put(f.templateCheckout, 'untracked.txt', 'dirty\n');
  let result = sync(f.project, 'push', '--branch', 'dirty-template', '--worktree', path.join(f.dir, 'dirty-worktree'));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /clean/i);
  rmSync(path.join(f.templateCheckout, 'untracked.txt'));

  put(f.upstream, 'private/data.txt', 'new template main\n');
  commit(f.upstream, 'advance template main');
  publish(f);
  result = sync(f.project, 'push', '--branch', 'behind-template', '--worktree', path.join(f.dir, 'behind-worktree'));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /behind origin\/main/i);
  assert.equal(existsSync(path.join(f.dir, 'behind-worktree')), false);
}));

test('push reports exact recovery after template main races after publication', () => withFixture(f => {
  const templatePath = f.templateCheckout.replace(/\\/g, '/');
  const pkg = JSON.parse(readFileSync(path.join(f.upstream, 'package.json'), 'utf8'));
  pkg.scripts.check = `git -C "${templatePath}" commit --allow-empty -m race`;
  put(f.upstream, 'package.json', JSON.stringify(pkg));
  commit(f.upstream, 'install racing check');
  publish(f);
  git(f.templateCheckout, 'pull', '--ff-only', 'origin', 'main');

  put(f.project, 'shared.txt', 'race-test improvement\n');
  commit(f.project, 'race-test improvement');
  const branch = 'template-push-race';
  const worktree = path.join(f.dir, 'race-worktree');
  const result = sync(f.project, 'push', '--branch', branch, '--worktree', worktree, '--no-push-origin');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /merge --ff-only origin\/template-push-race/);
  assert.match(result.stderr, /npm run template:sync-base/);
  assert.match(result.stderr, /do not force-push or rebase/i);
  assert.equal(run(f.dir, 'git', [`--git-dir=${f.bare}`, 'show-ref', '--verify', `refs/heads/${branch}`], false).status, 0);
}, { realNpm: true }));

test('TTY push confirms the matching checkout and publication with Y/n prompts', async () => withFixture(async f => {
  put(f.project, 'shared.txt', 'tty push improvement\n');
  commit(f.project, 'tty push improvement');
  const input = new PassThrough();
  input.isTTY = true;
  let promptText = '';
  const output = new Writable({
    write(chunk, encoding, callback) {
      promptText += chunk.toString();
      callback();
    },
  });
  output.isTTY = true;
  try {
    const operation = main(['push', '--branch', 'tty-confirmed', '--no-push-origin'], f.project, { input, output });
    await waitForPrompt(() => promptText, 'Use template checkout at', operation);
    input.write('y\n');
    await waitForPrompt(() => promptText, 'Publish tty-confirmed to template?', operation);
    input.write('y\n');
    await operation;
    assert.match(promptText, /Use template checkout at .+\? \(Y\/n\)/);
    assert.match(promptText, /Publish tty-confirmed to template\? \(Y\/n\)/);
    assert.equal(git(f.templateCheckout, 'show', 'main:shared.txt').stdout, 'tty push improvement\n');
  } finally {
    input.end();
  }
}));

test('TTY push can fall back to publish-only when the sibling checkout is missing', async () => withFixture(async f => {
  rmSync(f.templateCheckout, { recursive: true, force: true });
  git(f.project, 'remote', 'remove', 'origin');
  put(f.project, 'shared.txt', 'fallback push improvement\n');
  commit(f.project, 'fallback push improvement');
  const input = new PassThrough();
  input.isTTY = true;
  let promptText = '';
  const output = new Writable({
    write(chunk, encoding, callback) {
      promptText += chunk.toString();
      callback();
    },
  });
  output.isTTY = true;
  try {
    const operation = main(['push', '--branch', 'fallback-publish-only'], f.project, { input, output });
    await waitForPrompt(() => promptText, 'Template checkout path', operation);
    input.write('\n');
    await waitForPrompt(() => promptText, 'Publish fallback-publish-only to template?', operation);
    input.write('y\n');
    await operation;
    assert.match(promptText, /Template checkout path \(empty publishes branch for a PR only\)/);
    assert.equal(git(f.dir, `--git-dir=${f.bare}`, 'show', 'refs/heads/fallback-publish-only:shared.txt').stdout,
      'fallback push improvement\n');
    assert.notEqual(git(f.dir, `--git-dir=${f.bare}`, 'show', 'refs/heads/main:shared.txt').stdout,
      'fallback push improvement\n');
  } finally {
    input.end();
  }
}));

test('push recovery omits template merge and deletion already completed before failure', () => {
  let recoveryText = '';
  const originalError = console.error;
  console.error = message => { recoveryText += message; };
  try {
    printPushRecovery('C:\\template', 'published-branch', 'main', {
      templateFetched: true,
      templateMainCheckedOut: true,
      templateMainUpdated: true,
      templateBranchMerged: true,
      templateMainPushed: true,
      templateBranchDeleted: true,
      syncBaseRecorded: false,
      localPushBranchDeleted: false,
      projectPushRequired: false,
      worktree: 'C:\\project\\worktree',
      worktreeRemoved: false,
      worktreeKept: false,
    });
  } finally {
    console.error = originalError;
  }
  assert.match(recoveryText, /npm run template:sync-base/);
  assert.doesNotMatch(recoveryText, /fetch origin|switch main|merge --ff-only|push origin --delete/);
  const cleanupIndex = recoveryText.indexOf('git worktree remove --force "C:\\project\\worktree"');
  const branchDeleteIndex = recoveryText.indexOf('git branch -D published-branch');
  assert.ok(cleanupIndex >= 0);
  assert.ok(branchDeleteIndex > cleanupIndex);
});
