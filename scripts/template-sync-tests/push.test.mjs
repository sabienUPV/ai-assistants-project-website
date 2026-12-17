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
