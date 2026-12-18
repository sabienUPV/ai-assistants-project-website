import * as h from './helpers.mjs';
const { test, assert, spawnSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, randomUUID, PassThrough, Writable, os, path, Ajv, mergeProjectManifest, owner, parseManifest, parseArgs, runInteractive, main, root, cli, syntheticManifest, run, git, sync, put, configure, commit, fixture, withFixture, publish, schemaValidators, configureFeature, addInfrastructureExample, setupShowcase, setupReadme, waitForPrompt } = h;

test('sync-base verifies infrastructure examples while preserving the project workflow', () => withFixture(f => {
  addInfrastructureExample({ ...f, project: f.upstream }, false);
  commit(f.upstream, 'add infrastructure example');
  publish(f);
  git(f.project, 'pull', '--ff-only', 'template', 'main');
  put(f.project, '.github/workflows/astro.yml', 'project workflow\n');
  commit(f.project, 'customize workflow');
  put(f.upstream, '.github/workflow-templates/astro.yml', 'updated workflow example\n');
  commit(f.upstream, 'update infrastructure example');
  publish(f);

  let result = sync(f.project, 'sync-base');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /\.github\/workflow-templates\/astro\.yml/);
  put(f.project, '.github/workflow-templates/astro.yml', 'updated workflow example\n');
  commit(f.project, 'reconcile infrastructure example');
  result = sync(f.project, 'sync-base');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.project, 'rev-parse', 'HEAD^2').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
  assert.equal(readFileSync(path.join(f.project, '.github/workflows/astro.yml'), 'utf8'), 'project workflow\n');
}, 'project'));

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
    await waitForPrompt(() => promptText, 'Apply and commit these template updates?', operation);
    input.write('n\n');
    await operation;
    assert.match(promptText, /Apply and commit these template updates\? \(Y\/n\)/);
    assert.equal(git(f.project, 'branch', '--show-current').stdout.trim(), 'declined-pull');
    assert.match(git(f.project, 'diff', '--cached', '--name-only').stdout, /shared\.txt/);
    assert.equal(run(f.project, 'git', ['rev-parse', '--verify', 'MERGE_HEAD'], false).status, 0);
  } finally {
    input.end();
  }
}));
