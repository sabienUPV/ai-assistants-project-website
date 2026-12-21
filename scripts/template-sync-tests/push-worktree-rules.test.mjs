import * as h from './helpers.mjs';
const { test, assert, spawnSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, randomUUID, PassThrough, Writable, os, path, Ajv, mergeProjectManifest, owner, parseManifest, parseArgs, runInteractive, main, root, cli, syntheticManifest, run, git, sync, put, configure, commit, fixture, withFixture, publish, schemaValidators, configureFeature, setupShowcase, setupReadme, waitForPrompt, printPushRecovery } = h;

for (const [label, args, retained] of [
  ['publishes and cleans up', ['--no-merge-template'], false],
  ['publishes and keeps the worktree', ['--no-merge-template', '--keep-worktree'], true],
  ['retains the worktree with --no-publish', ['--no-publish'], true],
]) {
  test(`push with a default temporary path ${label}`, () => withFixture(f => {
    put(f.project, 'shared.txt', 'improved\n');
    commit(f.project, 'project work');
    const result = sync(f.project, 'push', '--branch', 'automatic-path', ...args);
    const created = /^Worktree created at (.+)\.$/m.exec(result.stdout);
    const worktree = created?.[1];
    try {
      assert.equal(result.status, 0, result.stderr);
      assert.ok(worktree, result.stdout);
      assert.equal(path.dirname(worktree), path.resolve(os.tmpdir()));
      assert.match(path.basename(worktree), /^tpl-push-[a-f0-9]{8}$/);
      assert.equal(existsSync(worktree), retained);
      if (retained) assert.ok(result.stdout.includes(`Worktree retained at ${worktree} for review`));
      else assert.doesNotMatch(git(f.project, 'worktree', 'list', '--porcelain').stdout, /tpl-push-/);
      if (args.includes('--no-merge-template')) {
        assert.equal(git(f.dir, `--git-dir=${f.bare}`, 'show', 'refs/heads/automatic-path:shared.txt').stdout, 'improved\n');
        assert.match(result.stdout, /npm run template:sync-base/);
      }
    } finally {
      if (worktree && existsSync(worktree)) rmSync(worktree, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
      git(f.project, 'worktree', 'prune');
    }
  }));
}

test('dirty worktrees, branch collisions and unsanitized examples are rejected', () => withFixture(f => {
  put(f.project, 'untracked.txt', 'do not touch\n');
  assert.match(sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'sync').stderr, /clean/);
  rmSync(path.join(f.project, 'untracked.txt'));
  git(f.project, 'branch', 'sync');
  put(f.upstream, 'shared.txt', 'advance before branch collision\n');
  commit(f.upstream, 'advance before branch collision');
  publish(f);
  assert.match(sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'sync').stderr, /already exists/);
  put(f.project, 'shared.txt', 'advance before branch collision\n');
  put(f.project, 'site.config.example.ts', readFileSync(path.join(f.project, 'site.config.ts')));
  commit(f.project, 'unsanitized');
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'bad', '--worktree', path.join(f.dir, 'review'));
  assert.match(result.stderr, /sanitize/);
  assert.equal(existsSync(path.join(f.dir, 'review')), false);
}));

for (const allowIdentical of [undefined, false, true]) {
  test(`push ${allowIdentical === true ? 'allows' : 'rejects'} identical example with allowIdentical ${allowIdentical}`, () => withFixture(f => {
    const manifest = JSON.parse(readFileSync(path.join(f.project, 'template.manifest.json'), 'utf8'));
    if (allowIdentical !== undefined) manifest.examples[0].allowIdentical = allowIdentical;
    put(f.project, 'template.manifest.json', JSON.stringify(manifest));
    put(f.project, 'site.config.example.ts', readFileSync(path.join(f.project, 'site.config.ts')));
    commit(f.project, 'identical example');
    const worktree = path.join(f.dir, 'review');
    const result = sync(f.project, 'push', '--no-publish', '--branch', 'identical-example', '--worktree', worktree);
    if (allowIdentical) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(git(worktree, 'show', 'HEAD:site.config.example.ts').stdout, 'template project settings\n');
    } else {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Example site\.config\.example\.ts matches project-owned content; sanitize before pushing/);
      assert.equal(existsSync(worktree), false);
    }
  }));
}

test('push defaults to a date-based branch and increments for local and remote collisions', () => withFixture(f => {
  const base = `template-push-${new Date().toISOString().slice(0, 10)}`;
  put(f.project, 'shared.txt', 'first improvement\n');
  commit(f.project, 'first template improvement');
  const firstWorktree = path.join(f.dir, 'first-review');
  let result = sync(f.project, 'push', '--no-publish', '--worktree', firstWorktree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(firstWorktree, 'branch', '--show-current').stdout.trim(), base);

  git(f.project, 'push', 'template', `HEAD:refs/heads/${base}-2`);
  put(f.project, 'shared.txt', 'second improvement\n');
  commit(f.project, 'second template improvement');
  const nextWorktree = path.join(f.dir, 'next-review');
  result = sync(f.project, 'push', '--no-publish', '--worktree', nextWorktree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(nextWorktree, 'branch', '--show-current').stdout.trim(), `${base}-3`);
  assert.match(sync(f.project, 'push', '--no-publish', '--branch', `${base}-2`).stderr, /Remote branch already exists/);
}));

test('bare push publishes, merges the exact branch, syncs base, deletes it, and pushes project origin', () => withFixture(f => {
  const branch = 'template-push-default';
  put(f.project, 'shared.txt', 'default workflow improvement\n');
  commit(f.project, 'default workflow improvement');
  const result = sync(f.project, 'push', '--branch', branch);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(git(f.templateCheckout, 'show', 'main:shared.txt').stdout, 'default workflow improvement\n');
  assert.equal(run(f.dir, 'git', [`--git-dir=${f.bare}`, 'show-ref', '--verify', `refs/heads/${branch}`], false).status !== 0, true);
  assert.equal(run(f.dir, 'git', [`--git-dir=${f.projectRemote}`, 'rev-parse', 'refs/heads/main'], false).stdout.trim(),
    git(f.project, 'rev-parse', 'HEAD').stdout.trim());
  assert.equal(git(f.project, 'rev-parse', 'HEAD^2').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
  assert.equal(git(f.project, 'branch', '--list', branch).stdout.trim(), '');
  assert.match(result.stdout, /Published and merged template-push-default into template main/);
}, { realNpm: true }));
