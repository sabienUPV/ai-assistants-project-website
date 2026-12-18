import * as h from './helpers.mjs';
const { test, assert, spawnSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, randomUUID, PassThrough, Writable, os, path, Ajv, mergeProjectManifest, owner, parseManifest, parseArgs, runInteractive, main, root, cli, syntheticManifest, run, git, sync, put, configure, commit, fixture, withFixture, publish, schemaValidators, configureFeature, addInfrastructureExample, setupShowcase, setupReadme, waitForPrompt } = h;

test('init bootstraps the project manifest and skips disabled feature defaults', () => withFixture(f => {
  configureFeature(f);
  put(f.project, 'project.manifest.json', JSON.stringify({
    projectPaths: ['custom.txt'], projectPrefixes: ['custom/'],
    bootstrapFiles: [{ path: 'private/feature-default.ts', content: 'optional\n' }, { path: 'custom/default.txt', content: 'custom\n' }],
  }));
  const result = sync(f.project, 'init');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(f.project, 'private', 'feature-default.ts')), false);
  assert.equal(readFileSync(path.join(f.project, 'custom', 'default.txt'), 'utf8'), 'custom\n');
  rmSync(path.join(f.project, 'project.manifest.json'));
  assert.equal(sync(f.project, 'init').status, 0);
  assert.equal(readFileSync(path.join(f.project, 'project.manifest.json'), 'utf8'),
    readFileSync(path.join(f.project, 'project.manifest.example.json'), 'utf8'));
}));

test('init materializes enabled infrastructure examples without editing site config, including no-examples', () => withFixture(f => {
  addInfrastructureExample(f);
  const configPath = path.join(f.project, 'site.config.ts');
  const config = readFileSync(configPath, 'utf8');
  const result = sync(f.project, 'init', '--features', 'all', '--no-examples');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(path.join(f.project, '.github/workflows/astro.yml'), 'utf8'), 'generic workflow\n');
  assert.equal(readFileSync(configPath, 'utf8'), config);
  assert.equal(existsSync(path.join(f.project, '.github/workflow-templates/astro.yml')), true);
  assert.equal(readFileSync(path.join(f.project, 'packages/web/src/content/example-ai-solutions/github-pages.csv'), 'utf8'), 'id,name\n');
  assert.equal(existsSync(path.join(f.project, 'packages/web/src/content/example-ai-solutions/github-pages.example.csv')), true);
}));

test('init prunes disabled infrastructure examples selected by --features, --without-features, and defaults', () => withFixture(f => {
  addInfrastructureExample(f);
  put(f.project, '.github/workflows/astro.yml', 'existing workflow\n');
  let result = sync(f.project, 'init', '--features', 'none');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(f.project, '.github/workflows/astro.yml')), false);
  assert.equal(existsSync(path.join(f.project, '.github/workflow-templates/astro.yml')), true);

  put(f.project, '.github/workflows/astro.yml', 'existing workflow\n');
  result = sync(f.project, 'init', '--without-features', 'githubPages');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(f.project, '.github/workflows/astro.yml')), false);

  const manifestPath = path.join(f.project, 'template.manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.features.githubPages.default = false;
  put(f.project, manifestPath.slice(f.project.length + 1), JSON.stringify(manifest));
  put(f.project, '.github/workflows/astro.yml', 'existing workflow\n');
  result = sync(f.project, 'init');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(f.project, '.github/workflows/astro.yml')), false);
}));

test('init explicitly enables an infrastructure feature disabled by default', () => withFixture(f => {
  addInfrastructureExample(f, false);
  const defaultResult = sync(f.project, 'init');
  assert.equal(defaultResult.status, 0, defaultResult.stderr);
  assert.equal(existsSync(path.join(f.project, '.github/workflows/astro.yml')), false);
  const result = sync(f.project, 'init', '--features', 'githubPages');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(path.join(f.project, '.github/workflows/astro.yml'), 'utf8'), 'generic workflow\n');
}));

for (const [spec, enabled] of [
  ['none', []],
  ['all', ['courses', 'glossary', 'aiSolutions', 'easyRead', 'arasaac', 'analytics']],
  ['courses,glossary', ['courses', 'glossary']],
]) {
  test(`init selects features: ${spec}`, () => withFixture(f => {
    setupShowcase(f);
    rmSync(path.join(f.project, 'packages/core/src/site.config.ts'));
    const result = sync(f.project, 'init', '--features', spec);
    assert.equal(result.status, 0, result.stderr);
    const config = readFileSync(path.join(f.project, 'packages/core/src/site.config.ts'), 'utf8');
    assert.match(config, /\/\/ Keep this comment\./);
    for (const name of ['courses', 'glossary', 'aiSolutions', 'easyRead', 'arasaac', 'analytics']) {
      assert.match(config, new RegExp(`\\b${name}: ${enabled.includes(name)}\\b`));
    }
    for (const [feature, name] of [
      ['courses', 'packages/admin/src/content/en/example-courses/example.mdoc'],
      ['glossary', 'packages/web/src/pages/[locale]/glossary.astro'],
      ['aiSolutions', 'packages/web/src/pages/[locale]/ai-solutions/index.astro'],
      ['aiSolutions', 'packages/web/src/content/example-ai-solutions/ai-solutions_en.csv'],
    ]) assert.equal(existsSync(path.join(f.project, name)), enabled.includes(feature), name);
    for (const locale of ['es', 'fr']) {
      assert.equal(existsSync(path.join(f.project, `packages/admin/src/content/${locale}/example-courses/example.mdoc`)), enabled.includes('courses'));
      assert.equal(existsSync(path.join(f.project, `packages/admin/src/content/${locale}/example-posts/example.mdoc`)), true);
    }
    assert.equal(readFileSync(path.join(f.project, 'packages/web/src/content/site.glossary.csv'), 'utf8'),
      enabled.includes('glossary') ? 'id,term_en\nexample,Example\n' : 'id,term_en\n');
  }));
}

test('init rejects unknown features without modifying the configuration', () => withFixture(f => {
  setupShowcase(f);
  const name = path.join(f.project, 'packages/core/src/site.config.ts');
  const before = readFileSync(name, 'utf8');
  const result = sync(f.project, 'init', '--features', 'courses,unknown');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown feature.*unknown/i);
  const excluded = sync(f.project, 'init', '--without-features', 'unknown');
  assert.notEqual(excluded.status, 0);
  assert.match(excluded.stderr, /unknown feature in --features\/--without-features: unknown/i);
  assert.match(sync(f.project, 'init', '--without', 'courses').stderr, /Invalid option: --without/);
  assert.equal(readFileSync(name, 'utf8'), before);
}));

test('init writes missing defaulted features into an inline features object', () => withFixture(f => {
  setupShowcase(f);
  put(f.project, 'packages/core/src/config-helper.ts',
    'export const define = input => ({ features: { courses: false, glossary: false, aiSolutions: false, easyRead: false, arasaac: false, analytics: false, ...input.features } });\n');
  put(f.project, 'packages/core/src/site.config.ts',
    "import { define } from './config-helper.js';\nexport const siteConfig = define({features: {courses: true}});\n");
  const result = sync(f.project, 'init', '--features', 'glossary');
  assert.equal(result.status, 0, result.stderr);
  const config = readFileSync(path.join(f.project, 'packages/core/src/site.config.ts'), 'utf8');
  assert.match(config, /courses: false,/);
  assert.match(config, /glossary: true,/);
}));

test('init preserves project-owned files within disabled feature directories', () => withFixture(f => {
  setupShowcase(f);
  const projectFile = 'packages/admin/src/content/fr/example-courses/custom.mdoc';
  const project = JSON.parse(readFileSync(path.join(f.project, 'project.manifest.json'), 'utf8'));
  project.projectPaths.push(projectFile);
  put(f.project, 'project.manifest.json', JSON.stringify(project));
  put(f.project, projectFile, 'project content\n');
  const result = sync(f.project, 'init', '--features', 'none');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(path.join(f.project, projectFile), 'utf8'), 'project content\n');
}));

test('init without examples keeps project extensions and removes only showcase content', () => withFixture(f => {
  const samples = setupShowcase(f);
  const projectFile = 'packages/admin/src/content/fr/example-posts/custom.mdoc';
  const project = JSON.parse(readFileSync(path.join(f.project, 'project.manifest.json'), 'utf8'));
  project.projectPaths.push(projectFile);
  put(f.project, 'project.manifest.json', JSON.stringify(project));
  put(f.project, projectFile, 'project content\n');
  const result = sync(f.project, 'init', '--no-examples');
  assert.equal(result.status, 0, result.stderr);
  for (const name of samples.slice(0, 4)) assert.equal(existsSync(path.join(f.project, name)), false, name);
  for (const name of samples.slice(4)) assert.equal(existsSync(path.join(f.project, name)), true, name);
  for (const locale of ['es', 'fr']) for (const kind of ['courses', 'posts']) {
    assert.equal(existsSync(path.join(f.project, `packages/admin/src/content/${locale}/example-${kind}/example.mdoc`)), false);
  }
  assert.equal(readFileSync(path.join(f.project, projectFile), 'utf8'), 'project content\n');
  for (const { source } of JSON.parse(readFileSync(path.join(f.project, 'template.manifest.json'))).examples) {
    assert.equal(existsSync(path.join(f.project, source)), true, source);
  }
  assert.equal(readFileSync(path.join(f.project, 'packages/web/src/content/site.glossary.csv'), 'utf8'), 'id,term_en\nexample,Example\n');
}));

test('init uses explicit remote and bootstraps only missing examples', () => withFixture(f => {
  git(f.project, 'remote', 'remove', 'template');
  rmSync(path.join(f.project, 'site.config.example.ts'));
  let r = sync(f.project, 'init');
  assert.notEqual(r.status, 0);
  assert.equal(existsSync(path.join(f.project, 'site.config.example.ts')), false);
  r = sync(f.project, 'init', '--url', f.bare);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(path.join(f.project, 'site.config.example.ts'), 'utf8'), 'template project settings\n');
  put(f.project, 'site.config.example.ts', 'edited\n');
  assert.equal(sync(f.project, 'init').status, 0);
  assert.equal(readFileSync(path.join(f.project, 'site.config.example.ts'), 'utf8'), 'edited\n');
  assert.notEqual(sync(f.project, 'init', '--url', 'different').status, 0);
}));

test('init falls back to manifest URL only when the template remote is missing', () => withFixture(f => {
  const manifest = JSON.parse(readFileSync(path.join(f.project, 'template.manifest.json'), 'utf8'));
  manifest.templateUrl = 'https://example.com/other/template.git';
  put(f.project, 'template.manifest.json', JSON.stringify(manifest));
  assert.equal(sync(f.project, 'init').status, 0);
  assert.equal(git(f.project, 'remote', 'get-url', 'template').stdout.trim(), f.bare);
  git(f.project, 'remote', 'remove', 'template');
  manifest.templateUrl = f.bare;
  put(f.project, 'template.manifest.json', JSON.stringify(manifest));
  const result = sync(f.project, 'init');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.project, 'remote', 'get-url', 'template').stdout.trim(), f.bare);
}));

for (const source of ['--url', 'environment']) {
  test(`init rejects an origin matching the ${source} URL before modifying the checkout`, () => withFixture(f => {
    const url = 'https://github.com/example/template.git';
    git(f.project, 'remote', 'remove', 'template');
    git(f.project, 'remote', 'set-url', 'origin', 'git@github.com:example/template.git');
    const args = [cli, 'init', ...(source === '--url' ? ['--url', url] : [])];
    const result = spawnSync(process.execPath, args, {
      cwd: f.project, encoding: 'utf8',
      env: { ...process.env, TEMPLATE_REMOTE_URL: source === 'environment' ? url : '' },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /git remote rename origin template/);
    assert.match(result.stderr, /gh repo create/);
    assert.notEqual(run(f.project, 'git', ['remote', 'get-url', 'template'], false).status, 0);
  }));
}

test('init blocks implicit pruning in initialized non-TTY projects but permits explicit selections', () => withFixture(f => {
  addInfrastructureExample(f, false);
  put(f.project, 'project.manifest.json', JSON.stringify({ projectPaths: [], projectPrefixes: [], bootstrapFiles: [] }));
  put(f.project, '.github/workflows/astro.yml', 'project workflow\n');
  const csv = 'packages/web/src/content/example-ai-solutions/github-pages.csv';
  put(f.project, csv, 'id,name\n1,project\n');
  let result = sync(f.project, 'init');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Remove \.github\/workflows\/astro\.yml/);
  assert.match(result.stderr, /Reset packages\/web\/src\/content\/example-ai-solutions\/github-pages\.csv/);
  assert.match(result.stderr, /Non-interactive.*implicit pruning/);
  assert.equal(readFileSync(path.join(f.project, '.github/workflows/astro.yml'), 'utf8'), 'project workflow\n');
  assert.equal(readFileSync(path.join(f.project, csv), 'utf8'), 'id,name\n1,project\n');
  const manifestPath = path.join(f.project, 'template.manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.features.other = { inSiteConfig: false };
  put(f.project, 'template.manifest.json', JSON.stringify(manifest));
  result = sync(f.project, 'init', '--without-features', 'other');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /implicit pruning/);
  result = sync(f.project, 'init', '--without-features', 'githubPages');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(f.project, '.github/workflows/astro.yml')), false);
  assert.equal(readFileSync(path.join(f.project, csv), 'utf8'), 'id,name\n');
}));

test('implicit feature pruning preserves modified template files and fails closed without a comparison ref', () => withFixture(f => {
  configureFeature(f);
  put(f.project, 'project.manifest.json', JSON.stringify({ projectPaths: [], projectPrefixes: [], bootstrapFiles: [] }));
  put(f.project, 'feature.txt', 'modified feature\n');
  let result = sync(f.project, 'init');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Remove feature\.txt/);
  assert.match(result.stderr, /Remove feature\/nested\.txt/);
  assert.equal(readFileSync(path.join(f.project, 'feature.txt'), 'utf8'), 'modified feature\n');
  put(f.project, 'feature.txt', 'feature base\n');
  git(f.project, 'update-ref', '-d', 'refs/remotes/template/main');
  result = sync(f.project, 'init');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /implicit pruning/);
  assert.equal(readFileSync(path.join(f.project, 'feature.txt'), 'utf8'), 'feature base\n');
}));

for (const [answer, accepted] of [['\n', false], ['n\n', false], ['y\n', true]]) {
  test(`TTY init pruning confirmation ${JSON.stringify(answer)} ${accepted ? 'accepts' : 'declines'}`, async () => withFixture(async f => {
    addInfrastructureExample(f, false);
    put(f.project, 'project.manifest.json', JSON.stringify({ projectPaths: [], projectPrefixes: [], bootstrapFiles: [] }));
    put(f.project, '.github/workflows/astro.yml', 'project workflow\n');
    const input = new PassThrough();
    input.isTTY = true;
    let text = '';
    const output = new Writable({ write(chunk, encoding, callback) { text += chunk.toString(); callback(); } });
    output.isTTY = true;
    try {
      const operation = main(['init'], f.project, { input, output });
      await waitForPrompt(() => text, 'Proceed with pruning?', operation);
      input.write(answer);
      if (accepted) await operation;
      else await assert.rejects(operation, /cancelled.*no files were removed or reset/i);
      assert.match(text, /Remove \.github\/workflows\/astro\.yml/);
      assert.match(text, /Proceed with pruning\? \(y\/N\)/);
      assert.equal(existsSync(path.join(f.project, '.github/workflows/astro.yml')), !accepted);
    } finally {
      input.end();
    }

  }));
}

test('TTY init lists explicitly removed showcase files and preserves them on decline', async () => withFixture(async f => {
  const [sample] = setupShowcase(f);
  const input = new PassThrough();
  input.isTTY = true;
  let text = '';
  const output = new Writable({ write(chunk, encoding, callback) { text += chunk.toString(); callback(); } });
  output.isTTY = true;
  try {
    const operation = main(['init', '--no-examples'], f.project, { input, output });
    await waitForPrompt(() => text, 'Proceed with pruning?', operation);
    input.write('\n');
    await assert.rejects(operation, /cancelled/i);
    assert.ok(text.includes(`Remove ${sample}`), text);
    assert.equal(existsSync(path.join(f.project, sample)), true);
  } finally {
    input.end();
  }
}));
