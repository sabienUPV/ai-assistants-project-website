import * as h from './helpers.mjs';
const { test, assert, spawnSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, randomUUID, PassThrough, Writable, os, path, Ajv, mergeProjectManifest, owner, parseManifest, parseArgs, runInteractive, main, root, cli, syntheticManifest, run, git, sync, put, configure, commit, fixture, withFixture, publish, schemaValidators, configureFeature, setupShowcase, setupReadme, waitForPrompt, printPushRecovery } = h;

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
  put(f.project, 'shared.txt', 'local template improvement\n');
  commit(f.project, 'local template improvement');
  const worktree = path.join(f.dir, 'should-not-exist');
  const result = sync(f.project, 'push', '--branch', 'rejected-ahead', '--worktree', worktree, '--no-push-origin');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /main is ahead of origin\/main/);
  assert.equal(existsSync(worktree), false);
  assert.equal(git(f.project, 'branch', '--list', 'rejected-ahead').stdout.trim(), '');
}));
