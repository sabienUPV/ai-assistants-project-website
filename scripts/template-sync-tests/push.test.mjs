import * as h from './helpers.mjs';
const { test, assert, spawnSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, randomUUID, PassThrough, Writable, os, path, Ajv, mergeProjectManifest, owner, parseManifest, parseArgs, runInteractive, main, root, cli, syntheticManifest, run, git, sync, put, configure, commit, fixture, withFixture, publish, schemaValidators, configureFeature, addInfrastructureExample, setupShowcase, setupReadme, waitForPrompt, printPushRecovery } = h;

test('push requires and includes a default-disabled infrastructure example without bootstrapping its workflow', () => withFixture(f => {
  addInfrastructureExample({ ...f, project: f.upstream }, false);
  rmSync(path.join(f.upstream, '.github/workflow-templates/astro.yml'));
  commit(f.upstream, 'register infrastructure example');
  publish(f);
  git(f.project, 'pull', '--ff-only', 'template', 'main');
  put(f.project, '.github/workflows/astro.yml', 'project workflow\n');
  put(f.project, 'shared.txt', 'improvement\n');
  commit(f.project, 'customize workflow');
  const worktree = path.join(f.dir, 'review');
  let result = sync(f.project, 'push', '--no-publish', '--branch', 'infrastructure-push', '--worktree', worktree);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing tracked example \.github\/workflow-templates\/astro\.yml/);
  assert.equal(existsSync(worktree), false);

  put(f.project, '.github/workflow-templates/astro.yml', 'generic workflow\n');
  commit(f.project, 'add infrastructure example');
  result = sync(f.project, 'push', '--no-publish', '--branch', 'infrastructure-push', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(worktree, 'show', 'HEAD:.github/workflow-templates/astro.yml').stdout, 'generic workflow\n');
  assert.equal(existsSync(path.join(worktree, '.github/workflows/astro.yml')), false);
  assert.equal(readFileSync(path.join(f.project, '.github/workflows/astro.yml'), 'utf8'), 'project workflow\n');
}, 'project'));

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

test('push message after repeated sync-base cycles includes only commits since the latest sync-base', () => withFixture(f => {
  put(f.project, 'shared.txt', 'first improvement\n');
  commit(f.project, 'before sync-base subject');
  let result = sync(f.project, 'push', '--no-publish', '--branch', 'first-derived-message',
    '--worktree', path.join(f.dir, 'first-derived-message'));
  assert.equal(result.status, 0, result.stderr);

  git(f.upstream, 'fetch', f.project, 'first-derived-message');
  git(f.upstream, 'merge', '--ff-only', 'FETCH_HEAD');
  publish(f);
  result = sync(f.project, 'sync-base');
  assert.equal(result.status, 0, result.stderr);

  put(f.project, 'added.txt', 'second improvement\n');
  commit(f.project, 'after sync-base subject');
  const worktree = path.join(f.dir, 'second-derived-message');
  result = sync(f.project, 'push', '--no-publish', '--branch', 'second-derived-message', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  const message = git(worktree, 'log', '-1', '--format=%B').stdout.trim();
  assert.equal(message, 'after sync-base subject');
  assert.doesNotMatch(message, /before sync-base subject/);

  git(f.upstream, 'fetch', f.project, 'second-derived-message');
  git(f.upstream, 'merge', '--ff-only', 'FETCH_HEAD');
  publish(f);
  result = sync(f.project, 'sync-base');
  assert.equal(result.status, 0, result.stderr);

  put(f.project, 'new.txt', 'third improvement\n');
  commit(f.project, 'after second sync-base subject');
  const thirdWorktree = path.join(f.dir, 'third-derived-message');
  result = sync(f.project, 'push', '--no-publish', '--branch', 'third-derived-message', '--worktree', thirdWorktree);
  assert.equal(result.status, 0, result.stderr);
  const thirdMessage = git(thirdWorktree, 'log', '-1', '--format=%B').stdout.trim();
  assert.equal(thirdMessage, 'after second sync-base subject');
  assert.doesNotMatch(thirdMessage, /before sync-base subject|after sync-base subject/);
}));

test('push message falls back when HEAD is a sync-base merge and an included project file differs', () => withFixture(f => {
  put(f.project, 'private/data.txt', 'project-only change\n');
  commit(f.project, 'project-only subject');
  put(f.upstream, 'shared.txt', 'template update\n');
  commit(f.upstream, 'template update');
  publish(f);
  put(f.project, 'shared.txt', 'template update\n');
  commit(f.project, 'apply template update');

  let result = sync(f.project, 'sync-base');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.project, 'show', '-s', '--format=%P', 'HEAD').stdout.trim().split(/\s+/).length, 2);
  assert.equal(git(f.project, 'show', 'HEAD:private/data.txt').stdout, 'project-only change\n');
  assert.equal(git(f.project, 'show', 'template/main:private/data.txt').stdout, 'template private\n');

  const worktree = path.join(f.dir, 'sync-base-merge-message');
  result = sync(f.project, 'push', '--no-publish', '--skip-checks', '--branch', 'sync-base-merge-message',
    '--worktree', worktree, '--include', 'private/data.txt');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(worktree, 'log', '-1', '--format=%B').stdout.trim(), 'Sync template changes');
}));

test('push message on a fast-forward first-parent line includes all template commits', () => withFixture(f => {
  put(f.project, 'shared.txt', 'first improvement\n');
  commit(f.project, 'first fast-forward subject');
  put(f.project, 'added.txt', 'second improvement\n');
  commit(f.project, 'second fast-forward subject');

  const worktree = path.join(f.dir, 'fast-forward-message');
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'fast-forward-message', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(worktree, 'log', '-1', '--format=%B').stdout.trim(),
    'Sync template changes\n\n- first fast-forward subject\n- second fast-forward subject');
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

test('push refuses to overwrite an unpulled template change even without local template commits', () => withFixture(f => {
  put(f.project, 'private/data.txt', 'local project data\n');
  commit(f.project, 'project only');
  put(f.upstream, 'shared.txt', 'upstream change\n');
  commit(f.upstream, 'upstream');
  publish(f);
  const worktree = path.join(f.dir, 'review');
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'fallback', '--worktree', worktree);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /shared\.txt[\s\S]*npm run template:pull/);
  assert.equal(existsSync(worktree), false);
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
