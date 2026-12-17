import * as h from './helpers.mjs';
const { test, assert, spawnSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, randomUUID, PassThrough, Writable, os, path, Ajv, mergeProjectManifest, owner, parseManifest, parseArgs, runInteractive, main, root, cli, syntheticManifest, run, git, sync, put, configure, commit, fixture, withFixture, publish, schemaValidators, configureFeature, setupShowcase, setupReadme } = h;

test('pull filters wildcard feature paths for all locales', () => withFixture(f => {
  const m = JSON.parse(readFileSync(path.join(f.upstream, 'template.manifest.json')));
  m.siteConfigPath = 'config.ts';
  m.templatePrefixes = ['content/*/examples/'];
  m.projectPrefixes.push('content/');
  m.features = { optional: { prefixes: ['content/*/examples/'] } };
  put(f.upstream, 'template.manifest.json', JSON.stringify(m));
  put(f.upstream, 'config.ts', 'export const siteConfig = { features: { optional: true } };\n');
  for (const locale of ['en', 'fr']) put(f.upstream, `content/${locale}/examples/sample.txt`, 'sample\n');
  commit(f.upstream, 'add wildcard feature');
  publish(f);
  git(f.project, 'pull', '--ff-only', 'template', 'main');
  put(f.project, 'config.ts', 'export const siteConfig = { features: { optional: false } };\n');
  commit(f.project, 'disable wildcard feature');
  put(f.upstream, 'shared.txt', 'advance after disabling feature\n');
  commit(f.upstream, 'advance after disabling feature');
  publish(f);
  const result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'prune-wildcard');
  assert.equal(result.status, 0, result.stderr);
  for (const locale of ['en', 'fr']) {
    assert.equal(existsSync(path.join(f.project, `content/${locale}/examples/sample.txt`)), false);
  }
}));

test('pull skips feature-scoped example updates when the feature is disabled', () => withFixture(f => {
  configureFeature(f, false);
  const manifestPath = path.join(f.upstream, 'template.manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.examples.push({
    source: 'feature-scoped/output.txt',
    example: 'feature-scoped/example.txt',
    feature: 'optional',
  });
  put(f.upstream, 'template.manifest.json', JSON.stringify(manifest));
  put(f.upstream, 'feature-scoped/output.txt', 'initialized source\n');
  put(f.upstream, 'feature-scoped/example.txt', 'example v1\n');
  commit(f.upstream, 'add feature-scoped example');
  publish(f);
  git(f.project, 'pull', '--ff-only', 'template', 'main');

  put(f.upstream, 'feature-scoped/example.txt', 'example v2\n');
  commit(f.upstream, 'update feature-scoped example');
  publish(f);
  const result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'disabled-feature-example');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(f.project, 'feature-scoped/example.txt')), false);
}));

test('pull removes disabled unchanged files and restores them after upstream advances', () => withFixture(f => {
  configureFeature(f);
  put(f.upstream, 'shared.txt', 'advance before disabling feature\n');
  commit(f.upstream, 'advance before disabling feature');
  publish(f);
  let result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'disabled');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(f.project, 'feature.txt')), false);
  assert.equal(existsSync(path.join(f.project, 'feature', 'nested.txt')), false);
  commit(f.project, 'disable feature');
  put(f.project, 'config-helper.ts', 'export const flag = true;\n');
  commit(f.project, 'enable feature');
  put(f.upstream, 'shared.txt', 'advance after enabling feature\n');
  commit(f.upstream, 'advance after enabling feature');
  publish(f);
  result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'enabled');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(path.join(f.project, 'feature.txt'), 'utf8'), 'feature base\n');
  assert.equal(readFileSync(path.join(f.project, 'feature', 'nested.txt'), 'utf8'), 'nested\n');
}));

test('pull rejects removal of locally modified disabled files', () => withFixture(f => {
  configureFeature(f);
  put(f.project, 'feature.txt', 'local edit\n');
  commit(f.project, 'edit optional file');
  put(f.upstream, 'shared.txt', 'trigger feature check\n');
  commit(f.upstream, 'trigger feature check');
  publish(f);
  const result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'disabled-conflict');
  assert.match(result.stderr, /conflicts[\s\S]*feature\.txt/i);
  assert.equal(git(f.project, 'branch', '--show-current').stdout.trim(), 'main');
}));

test('pull skips upstream additions and updates for a disabled feature', () => withFixture(f => {
  configureFeature(f);
  put(f.upstream, 'feature.txt', 'updated upstream\n');
  put(f.upstream, 'feature/new.txt', 'new upstream\n');
  commit(f.upstream, 'update optional feature');
  publish(f);
  const result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'disabled-upstream');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(f.project, 'feature.txt')), false);
  assert.equal(existsSync(path.join(f.project, 'feature', 'new.txt')), false);
}));

test('pull preserves project manifest ownership and project-specific exclusions', () => withFixture(f => {
  put(f.upstream, 'project.manifest.json', JSON.stringify({ projectPaths: ['other.txt'], projectPrefixes: [], bootstrapFiles: [] }));
  put(f.upstream, 'protected.txt', 'upstream base\n');
  commit(f.upstream, 'add project manifest');
  publish(f);
  git(f.project, 'pull', '--ff-only', 'template', 'main');
  put(f.project, 'project.manifest.json', JSON.stringify({ projectPaths: ['protected.txt'], projectPrefixes: [], bootstrapFiles: [] }));
  put(f.project, 'protected.txt', 'project content\n');
  commit(f.project, 'customize ownership');
  put(f.upstream, 'project.manifest.json', JSON.stringify({ projectPaths: ['different.txt'], projectPrefixes: [], bootstrapFiles: [] }));
  put(f.upstream, 'protected.txt', 'upstream content\n');
  commit(f.upstream, 'change upstream project');
  publish(f);
  const result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'ownership');
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(path.join(f.project, 'project.manifest.json'), 'utf8'), /protected\.txt/);
  assert.equal(readFileSync(path.join(f.project, 'protected.txt'), 'utf8'), 'project content\n');
}));

for (const defaultOwner of ['template', 'project']) {
  test(`mapped README initializes, pulls and pushes without changing project README (${defaultOwner})`, () => withFixture(f => {
    setupReadme(f);
    let result = sync(f.project, 'init');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(path.join(f.project, 'TEMPLATE_README.md'), 'utf8'), 'template base\n');
    put(f.project, 'README.md', 'project readme\n');
    assert.equal(sync(f.project, 'init').status, 0);
    assert.equal(readFileSync(path.join(f.project, 'TEMPLATE_README.md'), 'utf8'), 'template base\n');
    commit(f.project, 'initialize project readmes');
    put(f.upstream, 'README.md', 'upstream readme\n');
    commit(f.upstream, 'update template readme');
    publish(f);
    result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'readme-pull');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(path.join(f.project, 'README.md'), 'utf8'), 'project readme\n');
    assert.equal(readFileSync(path.join(f.project, 'TEMPLATE_README.md'), 'utf8'), 'upstream readme\n');
    commit(f.project, 'pull template readme');
    put(f.project, 'TEMPLATE_README.md', 'improved template readme\n');
    commit(f.project, 'improve template readme');
    const worktree = path.join(f.dir, 'review');
    result = sync(f.project, 'push', '--no-publish', '--branch', 'readme-push', '--worktree', worktree);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(git(worktree, 'show', 'HEAD:README.md').stdout, 'improved template readme\n');
    assert.notEqual(run(worktree, 'git', ['cat-file', '-e', 'HEAD:TEMPLATE_README.md'], false).status, 0);
  }, defaultOwner));
}

test('mapped README rejects divergent edits before creating a pull branch', () => withFixture(f => {
  setupReadme(f);
  assert.equal(sync(f.project, 'init').status, 0);
  put(f.project, 'TEMPLATE_README.md', 'local readme\n');
  commit(f.project, 'local readme');
  put(f.upstream, 'README.md', 'upstream readme\n');
  commit(f.upstream, 'upstream readme');
  publish(f);
  const result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'readme-conflict');
  assert.match(result.stderr, /conflicts[\s\S]*TEMPLATE_README\.md/i);
  assert.equal(git(f.project, 'branch', '--show-current').stdout.trim(), 'main');
}));

test('pull adopts a newly configured README mapping without replacing the project README', () => withFixture(f => {
  put(f.upstream, 'README.md', 'original template readme\n');
  commit(f.upstream, 'add original readme');
  publish(f);
  git(f.project, 'pull', '--ff-only', 'template', 'main');
  put(f.project, 'README.md', 'project readme\n');
  commit(f.project, 'customize project readme');
  const m = JSON.parse(readFileSync(path.join(f.upstream, 'template.manifest.json')));
  m.templateReadme = 'TEMPLATE_README.md';
  put(f.upstream, 'template.manifest.json', JSON.stringify(m));
  put(f.upstream, 'README.md', 'new template readme\n');
  commit(f.upstream, 'introduce readme mapping');
  publish(f);
  const result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'adopt-readme');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(path.join(f.project, 'README.md'), 'utf8'), 'project readme\n');
  assert.equal(readFileSync(path.join(f.project, 'TEMPLATE_README.md'), 'utf8'), 'new template readme\n');
}));

test('mapped README pull propagates an upstream deletion without touching the project README', () => withFixture(f => {
  setupReadme(f);
  assert.equal(sync(f.project, 'init').status, 0);
  put(f.project, 'README.md', 'project readme\n');
  commit(f.project, 'initialize project readmes');
  rmSync(path.join(f.upstream, 'README.md'));
  commit(f.upstream, 'remove template readme');
  publish(f);
  const result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'readme-delete');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(f.project, 'TEMPLATE_README.md')), false);
  assert.equal(readFileSync(path.join(f.project, 'README.md'), 'utf8'), 'project readme\n');
}));

for (const defaultOwner of ['template', 'project']) {
test(`pull stages upstream additions and deletions but preserves project files (${defaultOwner})`, () => withFixture(f => {
  put(f.project, 'private/data.txt', 'my project\n');
  put(f.project, 'site.config.ts', 'my settings\n');
  commit(f.project, 'project changes');
  put(f.upstream, 'shared.txt', 'upstream\n');
  put(f.upstream, 'private/data.txt', 'other project\n');
  put(f.upstream, 'new.txt', 'new\n');
  put(f.upstream, 'private/new.txt', 'other project\n');
  put(f.upstream, 'unlisted/new.txt', 'unlisted upstream\n');
  rmSync(path.join(f.upstream, 'removed.txt'));
  commit(f.upstream, 'template changes');
  publish(f);
  const result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'sync-test');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.project, 'rev-parse', 'MERGE_HEAD').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
  assert.equal(readFileSync(path.join(f.project, 'shared.txt'), 'utf8'), 'upstream\n');
  assert.equal(readFileSync(path.join(f.project, 'private/data.txt'), 'utf8'), 'my project\n');
  assert.equal(readFileSync(path.join(f.project, 'site.config.ts'), 'utf8'), 'my settings\n');
  assert.equal(existsSync(path.join(f.project, 'private/new.txt')), false);
  assert.equal(readFileSync(path.join(f.project, 'new.txt'), 'utf8'), 'new\n');
  assert.equal(existsSync(path.join(f.project, 'unlisted/new.txt')), defaultOwner === 'template');
  assert.equal(existsSync(path.join(f.project, 'removed.txt')), false);
  assert.match(git(f.project, 'diff', '--cached', '--name-status').stdout, /D\s+removed\.txt/);
  commit(f.project, 'pull template');
  assert.equal(git(f.project, 'merge-base', 'HEAD', 'template/main').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
}, defaultOwner));
}

test('sync-base rejects unpulled additions, deletions and edits without creating a merge', () => withFixture(f => {
  put(f.upstream, 'shared.txt', 'upstream edit\n');
  put(f.upstream, 'new.txt', 'upstream addition\n');
  rmSync(path.join(f.upstream, 'removed.txt'));
  commit(f.upstream, 'unpulled upstream changes');
  publish(f);
  const head = git(f.project, 'rev-parse', 'HEAD').stdout.trim();
  let result = sync(f.project, 'sync-base');
  assert.notEqual(result.status, 0);
  for (const name of ['shared.txt', 'new.txt', 'removed.txt']) assert.ok(result.stderr.includes(name), result.stderr);
  assert.equal(git(f.project, 'rev-parse', 'HEAD').stdout.trim(), head);
  assert.notEqual(run(f.project, 'git', ['rev-parse', '--verify', 'MERGE_HEAD'], false).status, 0);
  put(f.project, 'untracked.txt', 'dirty\n');
  result = sync(f.project, 'sync-base');
  assert.match(result.stderr, /clean/);
}));

test('sync-base checks mapped README and ignores disabled feature changes', () => withFixture(f => {
  configureFeature(f);
  setupReadme(f);
  assert.equal(sync(f.project, 'init').status, 0);
  commit(f.project, 'initialize');
  put(f.upstream, 'feature.txt', 'disabled upstream change\n');
  put(f.upstream, 'README.md', 'changed template readme\n');
  commit(f.upstream, 'update disabled feature and readme');
  publish(f);
  let result = sync(f.project, 'sync-base');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /TEMPLATE_README\.md/);
  assert.doesNotMatch(result.stderr, /feature\.txt/);
  put(f.project, 'TEMPLATE_README.md', 'changed template readme\n');
  commit(f.project, 'update mapped readme');
  result = sync(f.project, 'sync-base');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.project, 'rev-parse', 'HEAD^2').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
}));

test('sync-base permits unchanged removed showcase files but rejects unpulled or registered examples', () => withFixture(f => {
  const showcase = 'packages/admin/src/content/en/example-posts/sample.mdoc';
  const added = 'packages/admin/src/content/fr/example-posts/new.mdoc';
  const registered = 'packages/admin/src/content/en/example-posts/registered.example.mdoc';
  const excluded = 'packages/admin/src/content/en/example-posts/project.mdoc';
  const manifest = JSON.parse(readFileSync(path.join(f.upstream, 'template.manifest.json'), 'utf8'));
  manifest.templatePrefixes.push('packages/admin/src/content/*/example-posts/');
  manifest.features = { optional: { inSiteConfig: false, default: true } };
  manifest.examples.push({ source: 'site.registered.mdoc', example: registered, feature: 'optional' });
  put(f.upstream, 'template.manifest.json', JSON.stringify(manifest));
  put(f.upstream, showcase, 'original showcase\n');
  put(f.upstream, registered, 'registered example\n');
  put(f.upstream, excluded, 'template project example\n');
  commit(f.upstream, 'add showcase');
  publish(f);
  git(f.project, 'pull', '--ff-only', 'template', 'main');
  put(f.project, 'project.manifest.json', JSON.stringify({ projectPaths: [excluded], projectPrefixes: [], bootstrapFiles: [] }));
  assert.equal(sync(f.project, 'init', '--no-examples').status, 0);
  assert.equal(existsSync(path.join(f.project, showcase)), false);
  assert.equal(existsSync(path.join(f.project, registered)), true);
  assert.equal(existsSync(path.join(f.project, excluded)), true);
  commit(f.project, 'remove showcase');

  put(f.upstream, showcase, 'changed upstream\n');
  put(f.upstream, added, 'new upstream example\n');
  commit(f.upstream, 'change showcase');
  publish(f);
  let result = sync(f.project, 'sync-base');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /sample\.mdoc/);
  assert.match(result.stderr, /new\.mdoc/);

  put(f.upstream, showcase, 'original showcase\n');
  rmSync(path.join(f.upstream, added));
  put(f.upstream, excluded, 'different project example\n');
  commit(f.upstream, 'restore showcase and update excluded project content');
  publish(f);
  rmSync(path.join(f.project, registered));
  commit(f.project, 'remove registered example');
  result = sync(f.project, 'sync-base');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /registered\.example\.mdoc/);

  put(f.project, registered, 'registered example\n');
  commit(f.project, 'restore registered example');
  result = sync(f.project, 'sync-base');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(f.project, showcase)), false);
  assert.equal(git(f.project, 'rev-parse', 'HEAD^2').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
}));

test('pull detects divergent edits and deletes before creating a branch', () => withFixture(f => {
  put(f.project, 'shared.txt', 'local\n');
  rmSync(path.join(f.project, 'removed.txt'));
  commit(f.project, 'local changes');
  put(f.upstream, 'shared.txt', 'upstream\n');
  put(f.upstream, 'removed.txt', 'upstream edit\n');
  commit(f.upstream, 'upstream changes');
  publish(f);
  const result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'conflict');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /conflicts[\s\S]*removed\.txt[\s\S]*shared\.txt/i);
  assert.equal(git(f.project, 'branch', '--show-current').stdout.trim(), 'main');
  assert.equal(readFileSync(path.join(f.project, 'shared.txt'), 'utf8'), 'local\n');
}));

test('pull records an empty filtered merge without including project-only upstream changes', () => withFixture(f => {
  put(f.upstream, 'private/data.txt', 'upstream project data\n');
  commit(f.upstream, 'upstream project-only change');
  publish(f);
  const result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'empty-filtered');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.project, 'diff', '--cached', '--name-only').stdout, '');
  assert.equal(readFileSync(path.join(f.project, 'private/data.txt'), 'utf8'), 'template private\n');
  git(f.project, 'commit', '-m', 'record template history');
  assert.equal(git(f.project, 'rev-parse', 'HEAD^2').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
}));

test('pull chooses a date-based branch by default and increments local collisions', () => withFixture(f => {
  const base = `template-pull-${new Date().toISOString().slice(0, 10)}`;
  put(f.upstream, 'shared.txt', 'upstream update\n');
  commit(f.upstream, 'upstream update');
  publish(f);
  let result = sync(f.project, 'pull', '--no-apply', '--no-push-origin');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.project, 'branch', '--show-current').stdout.trim(), base);
}));

test('pull skips occupied default names but keeps explicit branch collisions strict', () => withFixture(f => {
  const base = `template-pull-${new Date().toISOString().slice(0, 10)}`;
  git(f.project, 'branch', base);
  git(f.project, 'branch', `${base}-2`);
  put(f.upstream, 'shared.txt', 'upstream update\n');
  commit(f.upstream, 'upstream update');
  publish(f);
  const result = sync(f.project, 'pull', '--no-apply', '--no-push-origin');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.project, 'branch', '--show-current').stdout.trim(), `${base}-3`);
  git(f.project, 'merge', '--abort');
  git(f.project, 'switch', 'main');
  assert.match(sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', base).stderr, /Branch already exists/);
}));

test('bare pull applies, commits, deletes the temporary branch, and pushes project origin', () => withFixture(f => {
  const branch = 'template-pull-default';
  put(f.upstream, 'shared.txt', 'default pull update\n');
  commit(f.upstream, 'default pull update');
  publish(f);
  const result = sync(f.project, 'pull', '--branch', branch);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(readFileSync(path.join(f.project, 'shared.txt'), 'utf8'), 'default pull update\n');
  assert.equal(git(f.project, 'rev-parse', 'HEAD^2').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
  assert.equal(git(f.project, 'branch', '--list', branch).stdout.trim(), '');
  assert.equal(git(f.dir, `--git-dir=${f.projectRemote}`, 'rev-parse', 'refs/heads/main').stdout.trim(),
    git(f.project, 'rev-parse', 'HEAD').stdout.trim());
}));

test('bare pull commits an empty filtered merge and advances template history', () => withFixture(f => {
  put(f.upstream, 'private/data.txt', 'upstream project-only content\n');
  commit(f.upstream, 'project-only template history');
  publish(f);
  const result = sync(f.project, 'pull', '--branch', 'empty-default-pull');
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(readFileSync(path.join(f.project, 'private/data.txt'), 'utf8'), 'template private\n');
  assert.equal(git(f.project, 'rev-parse', 'HEAD^2').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
  assert.equal(git(f.project, 'branch', '--list', 'empty-default-pull').stdout.trim(), '');
  assert.equal(git(f.dir, `--git-dir=${f.projectRemote}`, 'rev-parse', 'refs/heads/main').stdout.trim(),
    git(f.project, 'rev-parse', 'HEAD').stdout.trim());
}));

test('bare pull is a no-op when template main is already an ancestor', () => withFixture(f => {
  const head = git(f.project, 'rev-parse', 'HEAD').stdout.trim();
  const result = sync(f.project, 'pull', '--branch', 'must-not-be-created');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Already up to date with template\/main\./);
  assert.equal(git(f.project, 'rev-parse', 'HEAD').stdout.trim(), head);
  assert.equal(git(f.project, 'branch', '--list', 'must-not-be-created').stdout.trim(), '');
}));

test('pull --no-push-origin applies locally without updating project remote', () => withFixture(f => {
  put(f.upstream, 'shared.txt', 'local-only pull\n');
  commit(f.upstream, 'local-only pull');
  publish(f);
  const previousRemoteHead = git(f.dir, `--git-dir=${f.projectRemote}`, 'rev-parse', 'refs/heads/main').stdout.trim();
  const result = sync(f.project, 'pull', '--branch', 'no-origin-pull', '--no-push-origin');
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.notEqual(git(f.project, 'rev-parse', 'HEAD').stdout.trim(), previousRemoteHead);
  assert.equal(git(f.dir, `--git-dir=${f.projectRemote}`, 'rev-parse', 'refs/heads/main').stdout.trim(), previousRemoteHead);
  assert.equal(git(f.project, 'branch', '--list', 'no-origin-pull').stdout.trim(), '');
}));

test('TTY pull decline leaves template changes staged on its temporary branch', async () => withFixture(async f => {
  put(f.upstream, 'shared.txt', 'declined update\n');
  commit(f.upstream, 'declined update');
  publish(f);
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
    const operation = main(['pull', '--branch', 'declined-pull'], f.project, { input, output });
    while (!promptText.includes('Apply and commit these template updates?')) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    input.write('n\n');
    await operation;
    assert.match(promptText, /Apply and commit these template updates\? \(Y\/n\)/);
    assert.equal(git(f.project, 'branch', '--show-current').stdout.trim(), 'declined-pull');
    assert.match(git(f.project, 'diff', '--cached', '--name-only').stdout, /shared\.txt/);
    assert.notEqual(run(f.project, 'git', ['rev-parse', '--verify', 'MERGE_HEAD'], false).status, 128);
  } finally {
    input.end();
  }
}));
