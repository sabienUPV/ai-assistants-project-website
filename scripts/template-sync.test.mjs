import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { mergeProjectManifest, owner, parseManifest, runInteractive } from './template-sync.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cli = path.join(root, 'scripts', 'template-sync.mjs');
const syntheticManifest = {
  version: 1, defaultOwner: 'project', siteConfigPath: 'site.config.ts',
  templatePaths: [], templatePrefixes: [], projectPaths: [], projectPrefixes: [],
  projectBasenamePrefixes: ['site.'], bootstrapFiles: [], examples: [], features: {},
};

function run(cwd, command, args, success = true) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  if (success) assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}\n${result.error ?? ''}`);
  return result;
}
const git = (cwd, ...args) => run(cwd, 'git', args);
const sync = (cwd, ...args) => run(cwd, process.execPath, [cli, ...args], false);
function put(cwd, name, data) {
  const target = path.join(cwd, name);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, data);
}
function configure(cwd) {
  git(cwd, 'config', 'user.email', 'test@example.com');
  git(cwd, 'config', 'user.name', 'Fixture');
  git(cwd, 'config', 'core.autocrlf', 'false');
}
function commit(cwd, message) {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-m', message);
}

function fixture(dir, defaultOwner = 'template') {
  const upstream = path.join(dir, 'upstream');
  const bare = path.join(dir, 'remote.git');
  const project = path.join(dir, 'project');
  mkdirSync(upstream, { recursive: true });
  git(upstream, 'init', '-b', 'main');
  configure(upstream);
  const m = {
    version: 1, defaultOwner, templatePaths: ['template.manifest.json', 'shared.txt', 'removed.txt', 'new.txt', 'added.txt'], templatePrefixes: [],
    projectPaths: ['package.json', 'package-lock.json'], projectPrefixes: ['private/'],
    projectBasenamePrefixes: ['site.'],
    bootstrapFiles: [{ path: 'private/default.ts', content: 'export const value = [];\n' }],
    examples: [{ source: 'site.config.ts', example: 'site.config.example.ts' }],
  };
  put(upstream, 'template.manifest.json', JSON.stringify(m));
  put(upstream, 'site.config.ts', 'template project settings\n');
  put(upstream, 'site.config.example.ts', 'sanitized example\n');
  put(upstream, 'shared.txt', 'base\n');
  put(upstream, 'removed.txt', 'delete me\n');
  put(upstream, 'private/data.txt', 'template private\n');
  put(upstream, '.gitignore', 'ignored.txt\nnode_modules/\n');
  const pkg = {
    name: 'template', version: '1.0.0',
    scripts: { check: 'node -e ""', 'web:build': 'node -e ""', 'admin:build': 'node -e ""' },
  };
  put(upstream, 'package.json', JSON.stringify(pkg));
  put(upstream, 'package-lock.json', JSON.stringify({
    name: 'template', version: '1.0.0', lockfileVersion: 3,
    packages: { '': { name: 'template', version: '1.0.0' } },
  }));
  commit(upstream, 'initial');
  git(dir, 'clone', '--bare', upstream, bare);
  git(dir, 'clone', bare, project);
  configure(project);
  git(project, 'remote', 'add', 'template', bare);
  return { dir, upstream, bare, project };
}
async function withFixture(fn, defaultOwner) {
  const dir = path.join(root, 'scripts', `.template-sync-test-${randomUUID()}`);
  try {
    await fn(fixture(dir, defaultOwner));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
}
function publish(f) {
  git(f.upstream, 'push', f.bare, 'main');
}

test('repository manifests satisfy ownership invariants', () => {
  const templateOnly = parseManifest(readFileSync(path.join(root, 'template.manifest.json'), 'utf8'));
  assert.deepEqual(templateOnly.features.githubPages, { inSiteConfig: false, default: false });
  const manifest = mergeProjectManifest(templateOnly, readFileSync(path.join(root, 'project.manifest.json'), 'utf8'));
  for (const entry of templateOnly.bootstrapFiles) assert.equal(owner(templateOnly, entry.path), 'project', entry.path);
  for (const entry of manifest.bootstrapFiles) assert.equal(owner(manifest, entry.path), 'project', entry.path);
  for (const name of manifest.templatePaths) assert(!manifest.projectPaths.includes(name), name);
  for (const { source, example } of manifest.examples) {
    assert.equal(owner(manifest, source), 'project', source);
    assert.equal(owner(manifest, example), 'template', example);
  }
  const features = Object.entries(manifest.features ?? {});
  for (const [feature, rules] of features) {
    for (const name of [...(rules.paths ?? []), ...(rules.prefixes ?? [])]) {
      for (const [otherFeature, other] of features) {
        if (feature === otherFeature) continue;
        assert(!(other.paths ?? []).includes(name) &&
          !(other.prefixes ?? []).some(prefix => name.startsWith(prefix)) &&
          !(name.endsWith('/') && [...(other.paths ?? []), ...(other.prefixes ?? [])].some(item => item.startsWith(name))),
        `${name} belongs to both ${feature} and ${otherFeature}`);
      }
    }
  }
});

for (const defaultOwner of ['template', 'project']) {
  test(`ownership precedence and fallback with defaultOwner ${defaultOwner}`, () => {
    const rules = {
      ...syntheticManifest, defaultOwner,
      templatePaths: ['shared/private/exact-template', 'both-exact'],
      projectPaths: ['shared/exact-project', 'both-exact'],
      templatePrefixes: ['shared/', 'shared/private/showcase/', 'tie/'],
      projectPrefixes: ['shared/private/', 'tie/', 'scripts/site/', 'packages/web/scripts/site/'],
      examples: [{ source: 'source', example: 'shared/private/site.example.ts' }],
    };
    for (const [name, expected] of [
      ['project.manifest.json', 'project'],
      ['shared/private/site.example.ts', 'template'],
      ['shared/private/exact-template', 'template'],
      ['both-exact', 'template'],
      ['shared/exact-project', 'project'],
      ['shared/file', 'template'],
      ['shared/private/file', 'project'],
      ['shared/private/showcase/file', 'template'],
      ['tie/file', 'project'],
      ['elsewhere/site.settings.ts', 'project'],
      ['elsewhere/site.unregistered.example.ts', 'project'],
      ['shared/site.settings.ts', 'template'],
      ['python/a', defaultOwner],
      ['wordpress/a', defaultOwner],
      ['Dockerfile', defaultOwner],
      ['scripts/site/custom.js', 'project'],
      ['packages/web/scripts/site/custom.js', 'project'],
    ]) assert.equal(owner(rules, name), expected, name);
  });
}

function schemaValidators() {
  const ajv = new Ajv({ allErrors: true });
  const projectSchema = JSON.parse(readFileSync(path.join(root, 'scripts', 'schemas', 'project-manifest.schema.json')));
  const templateSchema = JSON.parse(readFileSync(path.join(root, 'scripts', 'schemas', 'template-manifest.schema.json')));
  ajv.addSchema(projectSchema, 'project-manifest.schema.json');
  const validateTemplate = ajv.compile(templateSchema);
  const validateProject = ajv.compile(projectSchema);
  return { validateTemplate, validateProject };
}

test('repository manifests conform to their schemas', () => {
  const { validateTemplate, validateProject } = schemaValidators();
  const template = JSON.parse(readFileSync(path.join(root, 'template.manifest.json')));
  assert.equal(validateTemplate(template), true, JSON.stringify(validateTemplate.errors));
  for (const filename of ['project.manifest.json', 'project.manifest.example.json']) {
    assert.equal(validateProject(JSON.parse(readFileSync(path.join(root, filename)))), true, JSON.stringify(validateProject.errors));
  }
});

test('manifest schemas and parsers accept valid and reject malformed rules', () => {
  const { validateTemplate, validateProject } = schemaValidators();
  const template = syntheticManifest;
  const project = { projectPaths: [], projectPrefixes: [], bootstrapFiles: [] };
  for (const defaultOwner of ['template', 'project']) {
    const value = { ...template, defaultOwner };
    assert.equal(validateTemplate(value), true, JSON.stringify(validateTemplate.errors));
    assert.equal(parseManifest(JSON.stringify(value)).defaultOwner, defaultOwner);
  }
  assert.equal(validateTemplate({
    ...template,
    examples: [{ source: 'source.txt', example: 'source.example.txt', feature: 'optional' }],
    features: { optional: { inSiteConfig: false, default: false } },
  }), true);
  assert.equal(validateTemplate({ ...template, examples: [{ source: 'source.txt', example: 'source.example.txt', feature: '' }] }), false);
  for (const allowIdentical of [true, false, 'true', null, 0]) {
    const value = { ...template, examples: [{ source: 'source.txt', example: 'source.example.txt', allowIdentical }] };
    const valid = typeof allowIdentical === 'boolean';
    assert.equal(validateTemplate(value), valid);
    if (valid) assert.equal(parseManifest(JSON.stringify(value)).examples[0].allowIdentical, allowIdentical);
    else assert.throws(() => parseManifest(JSON.stringify(value)), /invalid/i);
  }
  assert.equal(validateTemplate({ ...template, features: { optional: { inSiteConfig: 'false' } } }), false);
  assert.equal(validateTemplate({ ...template, features: { optional: { default: 'true' } } }), false);
  assert.equal(validateTemplate({ ...template, defaultOwner: 'other' }), false);
  assert.throws(() => parseManifest(JSON.stringify({ ...template, defaultOwner: 'other' })), /invalid/i);
  assert.equal(validateProject({ projectPaths: [], projectPrefixes: ['bad'], bootstrapFiles: [] }), false);
  assert.equal(validateTemplate({ ...template, unexpected: true }), false);
  for (const templateReadme of ['', '../escape', 'dir/file', 'README.md', 'readme.md']) {
    assert.equal(validateTemplate({ ...template, templateReadme }), false);
    assert.throws(() => parseManifest(JSON.stringify({ ...template, templateReadme })), /invalid/i);
  }
  assert.equal(validateTemplate({ ...template, templateReadme: 'TEMPLATE_README.md' }), true);
  assert.throws(() => parseManifest(JSON.stringify({ ...template, $schema: 3 })), /invalid/i);
  assert.throws(() => mergeProjectManifest(template, JSON.stringify({ projectPaths: [], projectPrefixes: ['bad'], bootstrapFiles: [] })), /invalid/i);
  for (const bootstrapFiles of [[], [{ path: 'private/default.txt', content: 'default\n' }]]) {
    const value = { ...template, bootstrapFiles };
    const projectValue = { ...project, bootstrapFiles };
    assert.equal(validateTemplate(value), true, JSON.stringify(validateTemplate.errors));
    assert.deepEqual(parseManifest(JSON.stringify(value)).bootstrapFiles, bootstrapFiles);
    assert.equal(validateProject(projectValue), true, JSON.stringify(validateProject.errors));
    assert.deepEqual(mergeProjectManifest(template, JSON.stringify(projectValue)).bootstrapFiles, bootstrapFiles);
  }
  for (const entry of [{ path: '../escape', content: '' }, { path: 'private/file' }, { path: 'private/file', content: 3 }, { path: 'private/file', content: '', extra: true }]) {
    const value = { ...template, bootstrapFiles: [entry] };
    const projectValue = { ...project, bootstrapFiles: [entry] };
    assert.equal(validateTemplate(value), false);
    assert.throws(() => parseManifest(JSON.stringify(value)), /invalid/i);
    assert.equal(validateProject(projectValue), false);
    assert.throws(() => mergeProjectManifest(template, JSON.stringify(projectValue)), /invalid/i);
  }
});

test('wildcards are whole prefix segments only in both schemas and parsers', () => {
  const { validateTemplate, validateProject } = schemaValidators();
  for (const prefix of ['content/*/examples/', '*/nested/*/']) {
    const value = { ...syntheticManifest, templatePrefixes: [prefix], projectPrefixes: [prefix], features: { optional: { prefixes: [prefix] } } };
    const project = { projectPaths: [], projectPrefixes: [prefix], bootstrapFiles: [] };
    assert.equal(validateTemplate(value), true, JSON.stringify(validateTemplate.errors));
    assert.doesNotThrow(() => parseManifest(JSON.stringify(value)));
    assert.equal(validateProject(project), true, JSON.stringify(validateProject.errors));
    assert.doesNotThrow(() => mergeProjectManifest(value, JSON.stringify(project)));
  }
  for (const prefix of ['content/en*/', 'content/**/', 'content//examples/', 'content/*']) {
    const value = { ...syntheticManifest, templatePrefixes: [prefix] };
    const project = { projectPaths: [], projectPrefixes: [prefix], bootstrapFiles: [] };
    assert.equal(validateTemplate(value), false, prefix);
    assert.throws(() => parseManifest(JSON.stringify(value)), /invalid/i);
    assert.equal(validateProject(project), false, prefix);
    assert.throws(() => mergeProjectManifest(syntheticManifest, JSON.stringify(project)), /invalid/i);
  }
  for (const value of [
    { ...syntheticManifest, templatePaths: ['content/*/file'] },
    { ...syntheticManifest, features: { optional: { paths: ['content/*/file'] } } },
    { ...syntheticManifest, bootstrapFiles: [{ path: 'content/*/file', content: '' }] },
  ]) {
    assert.equal(validateTemplate(value), false);
    assert.throws(() => parseManifest(JSON.stringify(value)), /invalid/i);
  }
});

test('wildcard ownership prefers depth and literal segments, then project ties', () => {
  const rules = {
    ...syntheticManifest,
    templatePrefixes: ['content/*/examples/', 'tie/*/examples/', 'depth/*/examples/'],
    projectPrefixes: ['content/en/examples/', 'content/*/', 'tie/*/examples/', 'depth/en/'],
  };
  for (const [name, expected] of [
    ['content/en/examples/file', 'project'],
    ['content/es/examples/file', 'template'],
    ['content/es/other/file', 'project'],
    ['content/a/b/examples/file', 'project'],
    ['tie/fr/examples/file', 'project'],
    ['depth/en/examples/file', 'template'],
  ]) assert.equal(owner(rules, name), expected, name);
  const reverse = { ...rules, templatePrefixes: ['content/en/examples/'], projectPrefixes: ['content/*/examples/'] };
  assert.equal(owner(reverse, 'content/en/examples/file'), 'template');
});

function configureFeature(f, enabled = false) {
  const m = JSON.parse(readFileSync(path.join(f.upstream, 'template.manifest.json')));
  m.siteConfigPath = 'config.ts';
  m.projectPaths.push('config.ts', 'project.manifest.json');
  m.features = { optional: { paths: ['feature.txt', 'private/feature-default.ts'], prefixes: ['feature/'] } };
  m.examples.push({ source: 'project.manifest.json', example: 'project.manifest.example.json' });
  put(f.upstream, 'template.manifest.json', JSON.stringify(m));
  put(f.upstream, 'project.manifest.example.json', JSON.stringify({
    $schema: './scripts/schemas/project-manifest.schema.json',
    projectPaths: [], projectPrefixes: [], bootstrapFiles: [],
  }));
  put(f.upstream, 'config-helper.ts', 'export const flag = ' + enabled + ';\n');
  put(f.upstream, 'config.ts', "import { flag } from './config-helper.js';\nexport const siteConfig = { features: { optional: flag } };\n");
  put(f.upstream, 'feature.txt', 'feature base\n');
  put(f.upstream, 'feature/nested.txt', 'nested\n');
  commit(f.upstream, 'add optional feature');
  publish(f);
  git(f.project, 'pull', '--ff-only', 'template', 'main');
}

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

function setupShowcase(f) {
  const m = {
    ...syntheticManifest,
    siteConfigPath: 'packages/core/src/site.config.ts',
    templatePrefixes: [
      'packages/admin/src/content/*/example-courses/',
      'packages/admin/src/content/*/example-posts/',
      'packages/admin/src/assets/images/example-showcase/',
      'packages/web/src/content/example-ai-solutions/',
      'packages/web/src/pages/[locale]/ai-solutions/',
    ],
    templatePaths: ['packages/web/src/pages/[locale]/glossary.astro'],
    examples: [
      { source: 'packages/core/src/site.config.ts', example: 'packages/core/src/site.config.example.ts' },
      { source: 'packages/web/src/content/site.glossary.csv', example: 'packages/web/src/content/site.glossary.example.csv', feature: 'glossary' },
      { source: 'project.manifest.json', example: 'project.manifest.example.json' },
    ],
    features: {
      courses: { prefixes: ['packages/admin/src/content/*/example-courses/'] },
      glossary: { paths: ['packages/web/src/pages/[locale]/glossary.astro'] },
      aiSolutions: { prefixes: ['packages/web/src/pages/[locale]/ai-solutions/', 'packages/web/src/content/example-ai-solutions/'] },
      easyRead: {}, arasaac: {}, analytics: {},
    },
  };
  put(f.project, 'template.manifest.json', JSON.stringify(m));
  put(f.project, 'project.manifest.json', JSON.stringify({ projectPaths: [], projectPrefixes: [], bootstrapFiles: [] }));
  for (const { source, example } of m.examples) {
    if (source !== 'project.manifest.json') put(f.project, source, 'project content\n');
    put(f.project, example, 'example content\n');
  }
  const config = `export const siteConfig = {
  features: {
    courses: true, // Keep this comment.
    glossary: true,
    aiSolutions: true,
    easyRead: true,
    arasaac: false,
    analytics: false,
  },
};
`;
  put(f.project, m.siteConfigPath, config);
  put(f.project, 'packages/core/src/site.config.example.ts', config);
  put(f.project, 'packages/web/src/content/site.glossary.csv', 'id,term_en\nexample,Example\n');
  const samples = [
    'packages/admin/src/content/en/example-courses/example.mdoc',
    'packages/admin/src/content/en/example-posts/example.mdoc',
    'packages/admin/src/assets/images/example-showcase/example.png',
    'packages/web/src/content/example-ai-solutions/ai-solutions_en.csv',
    'packages/web/src/pages/[locale]/ai-solutions/index.astro',
    'packages/web/src/pages/[locale]/glossary.astro',
  ];
  for (const sample of samples) put(f.project, sample, 'sample\n');
  for (const locale of ['es', 'fr']) {
    for (const kind of ['courses', 'posts']) put(f.project, `packages/admin/src/content/${locale}/example-${kind}/example.mdoc`, 'sample\n');
  }
  return samples;
}

function addInfrastructureExample(f, featureDefault = true) {
  const manifestPath = path.join(f.project, 'template.manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.features = { githubPages: { inSiteConfig: false, default: featureDefault } };
  manifest.examples.push({
    source: '.github/workflows/astro.yml',
    example: '.github/workflow-templates/astro.yml',
    feature: 'githubPages',
  });
  manifest.examples.push({
    source: 'packages/web/src/content/example-ai-solutions/github-pages.csv',
    example: 'packages/web/src/content/example-ai-solutions/github-pages.example.csv',
    feature: 'githubPages',
  });
  put(f.project, 'template.manifest.json', JSON.stringify(manifest));
  put(f.project, '.github/workflow-templates/astro.yml', 'generic workflow\n');
  put(f.project, 'packages/web/src/content/example-ai-solutions/github-pages.example.csv', 'id,name\n');
}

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

test('push derives messages only from unique non-merge commits touching enabled template files', () => withFixture(f => {
  git(f.project, 'switch', '-c', 'topic');
  put(f.project, 'shared.txt', 'first\n');
  commit(f.project, 'improve shared file');
  put(f.project, 'added.txt', 'second\n');
  commit(f.project, 'improve shared file');
  git(f.project, 'switch', 'main');
  put(f.project, 'private/data.txt', 'project only\n');
  commit(f.project, 'private project subject');
  git(f.project, 'merge', '--no-ff', 'topic', '-m', 'Merge topic');
  put(f.project, 'new.txt', 'third\n');
  commit(f.project, 'add shared file');
  const worktree = path.join(f.dir, 'review');
  const result = sync(f.project, 'push', '--branch', 'descriptive', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  const message = git(worktree, 'log', '-1', '--format=%B').stdout;
  assert.equal((message.match(/improve shared file/g) ?? []).length, 1);
  assert.match(message, /add shared file/);
  assert.doesNotMatch(message, /private project subject|Merge topic/);
}));

for (const option of ['-m', '--message']) {
  test(`push accepts ${option} for an explicit commit message`, () => withFixture(f => {
    put(f.project, 'shared.txt', 'improved\n');
    commit(f.project, 'original subject');
    const worktree = path.join(f.dir, 'review');
    const result = sync(f.project, 'push', '--branch', 'explicit', '--worktree', worktree, option, 'Explicit template message');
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
  const result = sync(f.project, 'push', '--branch', 'fallback', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(worktree, 'log', '-1', '--format=%s').stdout.trim(), 'Sync template changes');
}));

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
  const result = sync(f.project, 'pull', '--branch', 'prune-wildcard');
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
  const result = sync(f.project, 'pull', '--branch', 'disabled-feature-example');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(f.project, 'feature-scoped/example.txt')), false);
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

test('pull removes disabled unchanged files and restores them when enabled without upstream changes', () => withFixture(f => {
  configureFeature(f);
  let result = sync(f.project, 'pull', '--branch', 'disabled');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(f.project, 'feature.txt')), false);
  assert.equal(existsSync(path.join(f.project, 'feature', 'nested.txt')), false);
  commit(f.project, 'disable feature');
  put(f.project, 'config-helper.ts', 'export const flag = true;\n');
  commit(f.project, 'enable feature');
  result = sync(f.project, 'pull', '--branch', 'enabled');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(path.join(f.project, 'feature.txt'), 'utf8'), 'feature base\n');
  assert.equal(readFileSync(path.join(f.project, 'feature', 'nested.txt'), 'utf8'), 'nested\n');
}));

test('pull rejects removal of locally modified disabled files', () => withFixture(f => {
  configureFeature(f);
  put(f.project, 'feature.txt', 'local edit\n');
  commit(f.project, 'edit optional file');
  const result = sync(f.project, 'pull', '--branch', 'disabled-conflict');
  assert.match(result.stderr, /conflicts[\s\S]*feature\.txt/i);
  assert.equal(git(f.project, 'branch', '--show-current').stdout.trim(), 'main');
}));

test('pull skips upstream additions and updates for a disabled feature', () => withFixture(f => {
  configureFeature(f);
  put(f.upstream, 'feature.txt', 'updated upstream\n');
  put(f.upstream, 'feature/new.txt', 'new upstream\n');
  commit(f.upstream, 'update optional feature');
  publish(f);
  const result = sync(f.project, 'pull', '--branch', 'disabled-upstream');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(f.project, 'feature.txt')), false);
  assert.equal(existsSync(path.join(f.project, 'feature', 'new.txt')), false);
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
  const result = sync(f.project, 'push', '--branch', 'feature-push', '--worktree', worktree);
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
  const result = sync(f.project, 'push', '--branch', 'disabled-example', '--worktree', worktree);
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
  const result = sync(f.project, 'push', '--branch', 'bad-project-example', '--worktree', path.join(f.dir, 'review'));
  assert.match(result.stderr, /sanitize/);
}));

test('push propagates edits and deletions when a feature is enabled', () => withFixture(f => {
  configureFeature(f, true);
  put(f.project, 'feature.txt', 'improved feature\n');
  rmSync(path.join(f.project, 'feature', 'nested.txt'));
  commit(f.project, 'improve optional feature');
  const worktree = path.join(f.dir, 'review');
  const result = sync(f.project, 'push', '--branch', 'enabled-push', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(worktree, 'show', 'HEAD:feature.txt').stdout, 'improved feature\n');
  assert.notEqual(run(worktree, 'git', ['cat-file', '-e', 'HEAD:feature/nested.txt'], false).status, 0);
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
  const result = sync(f.project, 'pull', '--branch', 'ownership');
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(path.join(f.project, 'project.manifest.json'), 'utf8'), /protected\.txt/);
  assert.equal(readFileSync(path.join(f.project, 'protected.txt'), 'utf8'), 'project content\n');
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

function setupReadme(f) {
  const m = JSON.parse(readFileSync(path.join(f.upstream, 'template.manifest.json')));
  m.templateReadme = 'TEMPLATE_README.md';
  put(f.upstream, 'template.manifest.json', JSON.stringify(m));
  put(f.upstream, 'README.md', 'template base\n');
  commit(f.upstream, 'add template README mapping');
  publish(f);
  git(f.project, 'pull', '--ff-only', 'template', 'main');
}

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
    result = sync(f.project, 'pull', '--branch', 'readme-pull');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(path.join(f.project, 'README.md'), 'utf8'), 'project readme\n');
    assert.equal(readFileSync(path.join(f.project, 'TEMPLATE_README.md'), 'utf8'), 'upstream readme\n');
    commit(f.project, 'pull template readme');
    put(f.project, 'TEMPLATE_README.md', 'improved template readme\n');
    commit(f.project, 'improve template readme');
    const worktree = path.join(f.dir, 'review');
    result = sync(f.project, 'push', '--branch', 'readme-push', '--worktree', worktree);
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
  const result = sync(f.project, 'pull', '--branch', 'readme-conflict');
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
  const result = sync(f.project, 'pull', '--branch', 'adopt-readme');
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
  const result = sync(f.project, 'pull', '--branch', 'readme-delete');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(f.project, 'TEMPLATE_README.md')), false);
  assert.equal(readFileSync(path.join(f.project, 'README.md'), 'utf8'), 'project readme\n');
}));

test('push refuses to publish a missing tracked mapped README', () => withFixture(f => {
  setupReadme(f);
  put(f.project, 'shared.txt', 'improvement\n');
  commit(f.project, 'project work');
  const worktree = path.join(f.dir, 'review');
  const result = sync(f.project, 'push', '--branch', 'missing-readme', '--worktree', worktree);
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
  const result = sync(f.project, 'push', '--branch', 'remove-duplicate', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(worktree, 'show', 'HEAD:README.md').stdout, 'template base\n');
  assert.notEqual(run(worktree, 'git', ['cat-file', '-e', 'HEAD:TEMPLATE_README.md'], false).status, 0);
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
  const result = sync(f.project, 'pull', '--branch', 'sync-test');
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

test('push, sync-base and pull advance the merge base without false conflicts', () => withFixture(f => {
  put(f.project, 'shared.txt', 'project improvement\n');
  put(f.project, 'private/data.txt', 'private project data\n');
  commit(f.project, 'improve shared file');
  let result = sync(f.project, 'push', '--branch', 'round-trip', '--publish');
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
  result = sync(f.project, 'pull', '--branch', 'round-trip-pull');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.project, 'diff', '--cached', '--name-only').stdout.trim(), 'shared.txt');
  assert.equal(git(f.project, 'rev-parse', 'MERGE_HEAD').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
  assert.equal(readFileSync(path.join(f.project, 'shared.txt'), 'utf8'), 'subsequent upstream edit\n');
  assert.equal(readFileSync(path.join(f.project, 'private/data.txt'), 'utf8'), 'private project data\n');
  commit(f.project, 'pull subsequent template edit');
  assert.equal(git(f.project, 'merge-base', 'HEAD', 'template/main').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
}));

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
  const result = sync(f.project, 'pull', '--branch', 'conflict');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /conflicts[\s\S]*removed\.txt[\s\S]*shared\.txt/i);
  assert.equal(git(f.project, 'branch', '--show-current').stdout.trim(), 'main');
  assert.equal(readFileSync(path.join(f.project, 'shared.txt'), 'utf8'), 'local\n');
}));

test('pull records an empty filtered merge without including project-only upstream changes', () => withFixture(f => {
  put(f.upstream, 'private/data.txt', 'upstream project data\n');
  commit(f.upstream, 'upstream project-only change');
  publish(f);
  const result = sync(f.project, 'pull', '--branch', 'empty-filtered');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.project, 'diff', '--cached', '--name-only').stdout, '');
  assert.equal(readFileSync(path.join(f.project, 'private/data.txt'), 'utf8'), 'template private\n');
  git(f.project, 'commit', '-m', 'record template history');
  assert.equal(git(f.project, 'rev-parse', 'HEAD^2').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
}));

for (const defaultOwner of ['template', 'project']) {
test(`push validates and commits template-owned changes for review without publishing by default (${defaultOwner})`, () => withFixture(f => {
  put(f.project, 'private/data.txt', 'secret project\n');
  put(f.project, 'site.config.ts', 'secret settings\n');
  put(f.project, 'shared.txt', 'improvement\n');
  put(f.project, 'added.txt', 'addition\n');
  put(f.project, 'unlisted/new.txt', 'unlisted project\n');
  rmSync(path.join(f.project, 'removed.txt'));
  commit(f.project, 'project work');
  const worktree = path.join(f.dir, 'review');
  const result = sync(f.project, 'push', '--branch', 'template-improvement', '--worktree', worktree);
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

test('push publishes only when --publish is passed', () => withFixture(f => {
  put(f.project, 'shared.txt', 'published improvement\n');
  commit(f.project, 'project work');
  const worktree = path.join(f.dir, 'published-review');
  const result = sync(f.project, 'push', '--branch', 'published-improvement', '--worktree', worktree, '--publish');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.dir, `--git-dir=${f.bare}`, 'show', 'refs/heads/published-improvement:shared.txt').stdout, 'published improvement\n');
  assert.match(result.stdout, /Pushed published-improvement/);
  assert.equal(existsSync(worktree), false);
}));

for (const [label, args, retained] of [
  ['publishes and cleans up', ['--publish'], false],
  ['publishes and keeps the worktree', ['--publish', '--keep-worktree'], true],
  ['retains the worktree without publishing', [], true],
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
      if (args.includes('--publish')) {
        assert.equal(git(f.dir, `--git-dir=${f.bare}`, 'show', 'refs/heads/automatic-path:shared.txt').stdout, 'improved\n');
        assert.match(result.stdout, /npm run template:sync-base/);
      }
    } finally {
      if (worktree && existsSync(worktree)) rmSync(worktree, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }));
}

test('dirty worktrees, branch collisions and unsanitized examples are rejected', () => withFixture(f => {
  put(f.project, 'untracked.txt', 'do not touch\n');
  assert.match(sync(f.project, 'pull', '--branch', 'sync').stderr, /clean/);
  rmSync(path.join(f.project, 'untracked.txt'));
  git(f.project, 'branch', 'sync');
  assert.match(sync(f.project, 'pull', '--branch', 'sync').stderr, /already exists/);
  put(f.project, 'site.config.example.ts', readFileSync(path.join(f.project, 'site.config.ts')));
  commit(f.project, 'unsanitized');
  const result = sync(f.project, 'push', '--branch', 'bad', '--worktree', path.join(f.dir, 'review'));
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
    const result = sync(f.project, 'push', '--branch', 'identical-example', '--worktree', worktree);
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

test('pull chooses a date-based branch by default and increments local collisions', () => withFixture(f => {
  const base = `template-pull-${new Date().toISOString().slice(0, 10)}`;
  let result = sync(f.project, 'pull');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.project, 'branch', '--show-current').stdout.trim(), base);
}));

test('pull skips occupied default names but keeps explicit branch collisions strict', () => withFixture(f => {
  const base = `template-pull-${new Date().toISOString().slice(0, 10)}`;
  git(f.project, 'branch', base);
  git(f.project, 'branch', `${base}-2`);
  const result = sync(f.project, 'pull');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.project, 'branch', '--show-current').stdout.trim(), `${base}-3`);
  assert.match(sync(f.project, 'pull', '--branch', base).stderr, /Branch already exists/);
}));

test('push defaults to a date-based branch and increments for local and remote collisions', () => withFixture(f => {
  const base = `template-push-${new Date().toISOString().slice(0, 10)}`;
  put(f.project, 'shared.txt', 'first improvement\n');
  commit(f.project, 'first template improvement');
  const firstWorktree = path.join(f.dir, 'first-review');
  let result = sync(f.project, 'push', '--worktree', firstWorktree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(firstWorktree, 'branch', '--show-current').stdout.trim(), base);

  git(f.project, 'push', 'template', `HEAD:refs/heads/${base}-2`);
  put(f.project, 'shared.txt', 'second improvement\n');
  commit(f.project, 'second template improvement');
  const nextWorktree = path.join(f.dir, 'next-review');
  result = sync(f.project, 'push', '--worktree', nextWorktree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(nextWorktree, 'branch', '--show-current').stdout.trim(), `${base}-3`);
  assert.match(sync(f.project, 'push', '--branch', `${base}-2`).stderr, /Remote branch already exists/);
}));

test('interactive wizard runs init with the default answers on simulated streams', async () => withFixture(async f => {
  let promptOutput = '';
  const input = new PassThrough();
  const output = new Writable({
    write(chunk, encoding, callback) {
      promptOutput += chunk.toString();
      callback();
    },
  });
  const wizard = runInteractive(f.project, input, output);
  for (const answer of ['\n', '\n', '\n', '\n', '\n']) {
    input.write(answer);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await wizard;
  input.end();
  assert.match(promptOutput, /1\. init[\s\S]*2\. pull[\s\S]*3\. push/);
  assert.match(promptOutput, /Available features:/);
  assert.match(promptOutput, /Features to disable/);
  assert.match(promptOutput, /Remove showcase examples\? \(Y\/n\)/);
  assert.equal(existsSync(path.join(f.project, 'private', 'default.ts')), true);
}));

test('interactive wizard passes a push message and offers sync-base', async () => withFixture(async f => {
  put(f.project, 'shared.txt', 'improved\n');
  commit(f.project, 'original subject');
  let promptOutput = '';
  const input = new PassThrough();
  const output = new Writable({
    write(chunk, encoding, callback) {
      promptOutput += chunk.toString();
      callback();
    },
  });
  try {
    const wizard = runInteractive(f.project, input, output);
    for (const answer of ['3\n', 'wizard-push\n', 'Wizard commit message\n', 'n\n']) {
      input.write(answer);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await wizard;
    assert.match(promptOutput, /4\. sync-base/);
    assert.match(promptOutput, /Commit message/);
    assert.equal(git(f.project, 'log', '-1', '--format=%s', 'wizard-push').stdout.trim(), 'Wizard commit message');
  } finally {
    input.end();
    const worktreeList = git(f.project, 'worktree', 'list', '--porcelain').stdout;
    const worktree = /^worktree (.+tpl-push-[a-f0-9]+)$/m.exec(worktreeList)?.[1].trim();
    if (worktree && existsSync(worktree)) rmSync(worktree, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    git(f.project, 'worktree', 'prune');
  }
}));

test('interactive wizard runs sync-base without prompting for a branch', async () => withFixture(async f => {
  let promptOutput = '';
  const input = new PassThrough();
  const output = new Writable({
    write(chunk, encoding, callback) {
      promptOutput += chunk.toString();
      callback();
    },
  });
  const wizard = runInteractive(f.project, input, output);
  input.write('4\n');
  await wizard;
  input.end();
  assert.doesNotMatch(promptOutput, /Branch name/);
}));

test('no-argument invocation in a non-TTY environment reports usage', () => withFixture(f => {
  const result = sync(f.project);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /template-sync: Usage:/);
}));
