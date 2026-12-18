import * as h from './helpers.mjs';
const { test, assert, spawnSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, randomUUID, PassThrough, Writable, os, path, Ajv, mergeProjectManifest, owner, parseManifest, parseArgs, runInteractive, main, root, cli, syntheticManifest, run, git, sync, put, configure, commit, fixture, withFixture, publish, schemaValidators, configureFeature, addInfrastructureExample, setupShowcase, setupReadme, waitForPrompt } = h;

for (const command of ['pull', 'push', 'sync-base']) {
  test(`${command} configures a missing template remote from the manifest`, () => withFixture(f => {
    const manifest = JSON.parse(readFileSync(path.join(f.project, 'template.manifest.json'), 'utf8'));
    manifest.templateUrl = f.bare;
    put(f.project, 'template.manifest.json', JSON.stringify(manifest));
    if (command === 'push') put(f.project, 'shared.txt', 'improvement\n');
    commit(f.project, 'configure template URL');
    git(f.project, 'remote', 'remove', 'template');
    const args = command === 'push' ? ['--template-dir', f.templateCheckout, '--no-push-origin'] :
      command === 'pull' ? ['--no-apply'] : [];
    const result = sync(f.project, command, ...args);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /Added template remote:/);
    assert.equal(git(f.project, 'remote', 'get-url', 'template').stdout.trim(), f.bare);
    if (command === 'push') assert.equal(git(f.templateCheckout, 'show', 'main:shared.txt').stdout, 'improvement\n');
  }));

  test(`${command} reports manual remote setup when no URL is configured`, () => withFixture(f => {
    git(f.project, 'remote', 'remove', 'template');
    const result = sync(f.project, command);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /git remote add template <url>/);
    assert.match(result.stderr, /init only.*brand-new project/i);
    assert.doesNotMatch(result.stderr, /run init first/i);
  }));

  test(`${command} preserves an existing remote even when manifest URL differs`, () => withFixture(f => {
    const manifest = JSON.parse(readFileSync(path.join(f.project, 'template.manifest.json'), 'utf8'));
    manifest.templateUrl = 'https://example.com/different.git';
    put(f.project, 'template.manifest.json', JSON.stringify(manifest));
    if (command === 'push') put(f.project, 'shared.txt', 'improvement\n');
    commit(f.project, 'different manifest URL');
    const args = command === 'push' ? ['--no-publish'] : command === 'pull' ? ['--no-apply'] : [];
    const result = sync(f.project, command, ...args);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.doesNotMatch(result.stdout, /Added template remote:/);
    assert.equal(git(f.project, 'remote', 'get-url', 'template').stdout.trim(), f.bare);
  }));
}

for (const command of ['pull', 'push', 'sync-base', 'init']) {
  test(`${command} refuses to initialize or auto-add a template checkout`, () => withFixture(f => {
    const manifest = JSON.parse(readFileSync(path.join(f.project, 'template.manifest.json'), 'utf8'));
    manifest.templateUrl = 'https://github.com/example/template.git';
    put(f.project, 'template.manifest.json', JSON.stringify(manifest));
    commit(f.project, 'set template URL');
    git(f.project, 'remote', 'remove', 'template');
    git(f.project, 'remote', 'set-url', 'origin', 'not-a-parseable-url');
    git(f.project, 'remote', 'set-url', '--add', 'origin', 'git@github.com:example/template.git');
    const result = sync(f.project, command);
    assert.notEqual(result.status, 0);
    for (const expected of ['origin matches the template', 'shared template checkout', 'git clone https://github.com/example/template.git',
      'git remote rename origin template', 'gh repo create', 'git remote add origin', 'git push -u origin main', 'npm run template:init']) {
      assert.ok(result.stderr.includes(expected), `${expected}: ${result.stderr}`);
    }
    assert.notEqual(run(f.project, 'git', ['remote', 'get-url', 'template'], false).status, 0);
  }));
}

test('pull accepts an existing infrastructure example and preserves the project workflow', () => withFixture(f => {
  addInfrastructureExample(f, false);
  const manifest = JSON.parse(readFileSync(path.join(f.project, 'template.manifest.json'), 'utf8'));
  manifest.siteConfigPath = 'config.ts';
  manifest.projectPaths.push('config.ts');
  manifest.features.optional = {};
  put(f.project, 'template.manifest.json', JSON.stringify(manifest));
  put(f.project, 'config.ts', 'export const siteConfig = { features: { optional: false, githubPages: false } };\n');
  put(f.project, '.github/workflows/astro.yml', 'project workflow\n');
  commit(f.project, 'add project workflow and example');
  addInfrastructureExample({ ...f, project: f.upstream }, false);
  put(f.upstream, 'template.manifest.json', JSON.stringify(manifest));
  put(f.upstream, '.github/workflows/astro.yml', 'upstream workflow\n');
  commit(f.upstream, 'add infrastructure example');
  publish(f);

  const result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'infrastructure-existing');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(path.join(f.project, '.github/workflow-templates/astro.yml'), 'utf8'), 'generic workflow\n');
  assert.equal(readFileSync(path.join(f.project, '.github/workflows/astro.yml'), 'utf8'), 'project workflow\n');
}, 'project'));

test('pull adds a new infrastructure example without creating a project workflow', () => withFixture(f => {
  addInfrastructureExample({ ...f, project: f.upstream }, false);
  rmSync(path.join(f.upstream, '.github/workflow-templates/astro.yml'));
  commit(f.upstream, 'register infrastructure example');
  publish(f);
  git(f.project, 'pull', '--ff-only', 'template', 'main');
  put(f.upstream, '.github/workflow-templates/astro.yml', 'generic workflow\n');
  put(f.upstream, '.github/workflows/astro.yml', 'upstream workflow\n');
  commit(f.upstream, 'add infrastructure example');
  publish(f);

  const result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'infrastructure-new');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(path.join(f.project, '.github/workflow-templates/astro.yml'), 'utf8'), 'generic workflow\n');
  assert.equal(existsSync(path.join(f.project, '.github/workflows/astro.yml')), false);
}, 'project'));

test('pull restores a missing infrastructure example unchanged upstream without touching the workflow', () => withFixture(f => {
  addInfrastructureExample({ ...f, project: f.upstream }, false);
  commit(f.upstream, 'add infrastructure example');
  publish(f);
  git(f.project, 'pull', '--ff-only', 'template', 'main');
  rmSync(path.join(f.project, '.github/workflow-templates/astro.yml'));
  put(f.project, '.github/workflows/astro.yml', 'project workflow\n');
  commit(f.project, 'remove example and customize workflow');
  put(f.upstream, 'shared.txt', 'advance upstream\n');
  commit(f.upstream, 'advance upstream');
  publish(f);

  const result = sync(f.project, 'pull', '--no-apply', '--no-push-origin', '--branch', 'infrastructure-missing');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(path.join(f.project, '.github/workflow-templates/astro.yml'), 'utf8'), 'generic workflow\n');
  assert.equal(readFileSync(path.join(f.project, '.github/workflows/astro.yml'), 'utf8'), 'project workflow\n');
}, 'project'));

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
