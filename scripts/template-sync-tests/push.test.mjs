import * as h from './helpers.mjs';
const { test, assert, spawnSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, randomUUID, PassThrough, Writable, os, path, Ajv, mergeProjectManifest, owner, parseManifest, parseArgs, runInteractive, main, root, cli, syntheticManifest, run, git, sync, put, configure, commit, fixture, withFixture, publish, schemaValidators, configureFeature, setupShowcase, setupReadme, waitForPrompt, printPushRecovery } = h;

test('push derives messages only from unique non-merge commits touching enabled template files', () => withFixture(f => {
  configureFeature(f);
  git(f.project, 'switch', '-c', 'topic');
  put(f.project, 'shared.txt', 'first\n');
  commit(f.project, 'improve shared file');
  put(f.project, 'added.txt', 'second\n');
  commit(f.project, 'improve shared file');
  git(f.project, 'switch', 'main');
  put(f.project, 'private/data.txt', 'project only\n');
  commit(f.project, 'private project subject');
  put(f.project, 'feature.txt', 'disabled feature edit\n');
  commit(f.project, 'disabled feature subject');
  git(f.project, 'merge', '--no-ff', 'topic', '-m', 'Merge topic');
  put(f.project, 'new.txt', 'third\n');
  commit(f.project, 'add shared file');
  const worktree = path.join(f.dir, 'review');
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'descriptive', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  const message = git(worktree, 'log', '-1', '--format=%B').stdout;
  assert.equal((message.match(/improve shared file/g) ?? []).length, 1);
  assert.match(message, /add shared file/);
  assert.doesNotMatch(message, /private project subject|disabled feature subject|Merge topic/);
}));

for (const option of ['-m', '--message']) {
  test(`push accepts ${option} for an explicit commit message`, () => withFixture(f => {
    put(f.project, 'shared.txt', 'improved\n');
    commit(f.project, 'original subject');
    const worktree = path.join(f.dir, 'review');
    const result = sync(f.project, 'push', '--no-publish', '--branch', 'explicit', '--worktree', worktree, option, 'Explicit template message');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(git(worktree, 'log', '-1', '--format=%s').stdout.trim(), 'Explicit template message');
  }));
}

test('push falls back when no local commits touched template files', () => withFixture(f => {
  put(f.project, 'private/data.txt', 'local project data\n');
  commit(f.project, 'project only');
  put(f.upstream, 'shared.txt', 'upstream change\n');
  commit(f.upstream, 'upstream');
  publish(f);
  const worktree = path.join(f.dir, 'review');
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'fallback', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(worktree, 'log', '-1', '--format=%s').stdout.trim(), 'Sync template changes');
}));

test('push never deletes disabled feature files or copies project manifest rules', () => withFixture(f => {
  configureFeature(f);
  const upstreamProject = JSON.stringify({ projectPaths: ['upstream-only.txt'], projectPrefixes: [], bootstrapFiles: [] });
  put(f.upstream, 'project.manifest.json', upstreamProject);
  commit(f.upstream, 'add upstream project manifest');
  publish(f);
  git(f.project, 'pull', '--ff-only', 'template', 'main');
  rmSync(path.join(f.project, 'feature.txt'));
  rmSync(path.join(f.project, 'feature', 'nested.txt'));
  put(f.project, 'project.manifest.json', JSON.stringify({ projectPaths: ['protected.txt'], projectPrefixes: [], bootstrapFiles: [] }));
  put(f.project, 'shared.txt', 'improvement\n');
  commit(f.project, 'project changes');
  const worktree = path.join(f.dir, 'review');
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'feature-push', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(worktree, 'show', 'HEAD:feature.txt').stdout, 'feature base\n');
  assert.equal(git(worktree, 'show', 'HEAD:feature/nested.txt').stdout, 'nested\n');
  assert.equal(git(worktree, 'show', 'HEAD:project.manifest.json').stdout, upstreamProject);
}));

test('push does not require missing examples belonging to a disabled feature', () => withFixture(f => {
  configureFeature(f);
  const m = JSON.parse(readFileSync(path.join(f.upstream, 'template.manifest.json')));
  m.examples.push({ source: 'private/feature-source.ts', example: 'feature/example.ts' });
  put(f.upstream, 'template.manifest.json', JSON.stringify(m));
  put(f.upstream, 'feature/example.ts', 'optional example\n');
  commit(f.upstream, 'add feature example');
  publish(f);
  git(f.project, 'pull', '--ff-only', 'template', 'main');
  rmSync(path.join(f.project, 'feature', 'example.ts'));
  put(f.project, 'shared.txt', 'improvement\n');
  commit(f.project, 'omit disabled example');
  const worktree = path.join(f.dir, 'review');
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'disabled-example', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(worktree, 'show', 'HEAD:feature/example.ts').stdout, 'optional example\n');
}));

test('push rejects a project manifest example containing identical project rules', () => withFixture(f => {
  configureFeature(f);
  const rules = JSON.stringify({ projectPaths: ['private-project.txt'], projectPrefixes: [], bootstrapFiles: [] });
  put(f.project, 'project.manifest.json', rules);
  put(f.project, 'project.manifest.example.json', rules);
  put(f.project, 'shared.txt', 'improvement\n');
  commit(f.project, 'unsanitized project example');
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'bad-project-example', '--worktree', path.join(f.dir, 'review'));
  assert.match(result.stderr, /sanitize/);
}));

test('push propagates edits and deletions when a feature is enabled', () => withFixture(f => {
  configureFeature(f, true);
  put(f.project, 'feature.txt', 'improved feature\n');
  rmSync(path.join(f.project, 'feature', 'nested.txt'));
  commit(f.project, 'improve optional feature');
  const worktree = path.join(f.dir, 'review');
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'enabled-push', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(worktree, 'show', 'HEAD:feature.txt').stdout, 'improved feature\n');
  assert.notEqual(run(worktree, 'git', ['cat-file', '-e', 'HEAD:feature/nested.txt'], false).status, 0);
}));

test('push refuses to publish a missing tracked mapped README', () => withFixture(f => {
  setupReadme(f);
  put(f.project, 'shared.txt', 'improvement\n');
  commit(f.project, 'project work');
  const worktree = path.join(f.dir, 'review');
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'missing-readme', '--worktree', worktree);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing tracked template README: TEMPLATE_README\.md/);
  assert.equal(existsSync(worktree), false);
}));

test('push removes an existing mapped README duplicate from the template', () => withFixture(f => {
  setupReadme(f);
  put(f.upstream, 'TEMPLATE_README.md', 'old duplicate\n');
  commit(f.upstream, 'duplicate');
  publish(f);
  assert.equal(sync(f.project, 'init').status, 0);
  commit(f.project, 'initialize mapped readme');
  const worktree = path.join(f.dir, 'review');
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'remove-duplicate', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(worktree, 'show', 'HEAD:README.md').stdout, 'template base\n');
  assert.notEqual(run(worktree, 'git', ['cat-file', '-e', 'HEAD:TEMPLATE_README.md'], false).status, 0);
}));

test('push, sync-base and pull advance the merge base without false conflicts', () => withFixture(f => {
  put(f.project, 'shared.txt', 'project improvement\n');
  put(f.project, 'private/data.txt', 'private project data\n');
  commit(f.project, 'improve shared file');
  let result = sync(f.project, 'push', '--no-merge-template', '--branch', 'round-trip');
  assert.equal(result.status, 0, result.stderr);
  git(f.upstream, 'fetch', f.bare, 'round-trip');
  git(f.upstream, 'merge', '--ff-only', 'FETCH_HEAD');
  publish(f);
  result = sync(f.project, 'sync-base');
  assert.equal(result.status, 0, result.stderr);
  const base = git(f.project, 'rev-parse', 'template/main').stdout.trim();
  assert.equal(git(f.project, 'rev-parse', 'HEAD^2').stdout.trim(), base);
  assert.equal(readFileSync(path.join(f.project, 'private/data.txt'), 'utf8'), 'private project data\n');
  assert.equal(git(f.project, 'status', '--porcelain').stdout, '');
  const head = git(f.project, 'rev-parse', 'HEAD').stdout.trim();
  result = sync(f.project, 'sync-base');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.project, 'rev-parse', 'HEAD').stdout.trim(), head);
  put(f.upstream, 'shared.txt', 'subsequent upstream edit\n');
  put(f.upstream, 'private/data.txt', 'upstream private data\n');
  commit(f.upstream, 'subsequent template edit');
  publish(f);
  result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'round-trip-pull');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.project, 'diff', '--cached', '--name-only').stdout.trim(), 'shared.txt');
  assert.equal(git(f.project, 'rev-parse', 'MERGE_HEAD').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
  assert.equal(readFileSync(path.join(f.project, 'shared.txt'), 'utf8'), 'subsequent upstream edit\n');
  assert.equal(readFileSync(path.join(f.project, 'private/data.txt'), 'utf8'), 'private project data\n');
  commit(f.project, 'pull subsequent template edit');
  assert.equal(git(f.project, 'merge-base', 'HEAD', 'template/main').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
}));

for (const defaultOwner of ['template', 'project']) {
test(`push validates and commits template-owned changes for review with --no-publish (${defaultOwner})`, () => withFixture(f => {
  put(f.project, 'private/data.txt', 'secret project\n');
  put(f.project, 'site.config.ts', 'secret settings\n');
  put(f.project, 'shared.txt', 'improvement\n');
  put(f.project, 'added.txt', 'addition\n');
  put(f.project, 'unlisted/new.txt', 'unlisted project\n');
  rmSync(path.join(f.project, 'removed.txt'));
  commit(f.project, 'project work');
  const worktree = path.join(f.dir, 'review');
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'template-improvement', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`git -C "${worktree}" push --force-with-lease=refs/heads/template-improvement: template HEAD:refs/heads/template-improvement`));
  assert.equal(git(worktree, 'show', 'HEAD:shared.txt').stdout, 'improvement\n');
  assert.equal(git(worktree, 'show', 'HEAD:added.txt').stdout, 'addition\n');
  assert.equal(run(worktree, 'git', ['cat-file', '-e', 'HEAD:unlisted/new.txt'], false).status === 0, defaultOwner === 'template');
  assert.equal(git(worktree, 'show', 'HEAD:private/data.txt').stdout, 'template private\n');
  assert.notEqual(run(worktree, 'git', ['cat-file', '-e', 'HEAD:removed.txt'], false).status, 0);
  assert.match(git(worktree, 'log', '-1', '--format=%B').stdout, /^project work\s*$/);
  assert.equal(run(f.dir, 'git', [`--git-dir=${f.bare}`, 'show', 'refs/heads/template-improvement:shared.txt'], false).status, 128);
  assert.equal(git(f.project, 'branch', '--show-current').stdout.trim(), 'main');
}, defaultOwner));
}

test('push can publish a branch without merging template main', () => withFixture(f => {
  put(f.project, 'shared.txt', 'published improvement\n');
  commit(f.project, 'project work');
  const projectOriginHead = git(f.dir, `--git-dir=${f.projectRemote}`, 'rev-parse', 'refs/heads/main').stdout.trim();
  const worktree = path.join(f.dir, 'published-review');
  const result = sync(f.project, 'push', '--no-merge-template', '--branch', 'published-improvement', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.dir, `--git-dir=${f.bare}`, 'show', 'refs/heads/published-improvement:shared.txt').stdout, 'published improvement\n');
  assert.equal(git(f.templateCheckout, 'show', 'main:shared.txt').stdout, 'base\n');
  assert.equal(git(f.dir, `--git-dir=${f.projectRemote}`, 'rev-parse', 'refs/heads/main').stdout.trim(), projectOriginHead);
  assert.match(result.stdout, /Pushed published-improvement/);
  assert.equal(existsSync(worktree), false);
}));

test('push rejects a template checkout main that is ahead of origin before creating a worktree', () => withFixture(f => {
  put(f.templateCheckout, 'shared.txt', 'unpushed template change\n');
  commit(f.templateCheckout, 'unpushed template change');
  const worktree = path.join(f.dir, 'should-not-exist');
  const result = sync(f.project, 'push', '--branch', 'rejected-ahead', '--worktree', worktree, '--no-push-origin');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /main is ahead of origin\/main/);
  assert.equal(existsSync(worktree), false);
  assert.equal(git(f.project, 'branch', '--list', 'rejected-ahead').stdout.trim(), '');
}));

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
}));

test('push honors explicit template directory and can skip project origin push', () => withFixture(f => {
  const alternate = path.join(f.dir, 'alternate-template');
  git(f.dir, 'clone', f.bare, alternate);
  configure(alternate);
  put(f.project, 'shared.txt', 'explicit checkout improvement\n');
  commit(f.project, 'explicit checkout improvement');
  const result = sync(f.project, 'push', '--branch', 'explicit-template-dir', '--template-dir', alternate, '--no-push-origin');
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

  put(f.upstream, 'shared.txt', 'new template main\n');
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
}));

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
