import * as h from './helpers.mjs';
const { test, assert, spawnSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, randomUUID, PassThrough, Writable, os, path, Ajv, mergeProjectManifest, owner, parseManifest, parseArgs, runInteractive, main, root, cli, syntheticManifest, run, git, sync, put, configure, commit, fixture, withFixture, publish, schemaValidators, configureFeature, setupShowcase, setupReadme } = h;

test('repository manifests satisfy ownership invariants', () => {
  const templateOnly = parseManifest(readFileSync(path.join(root, 'template.manifest.json'), 'utf8'));
  assert.deepEqual(templateOnly.features.githubPages, { inSiteConfig: false, default: false });
  const manifest = mergeProjectManifest(templateOnly, readFileSync(path.join(root, 'project.manifest.json'), 'utf8'));
  assert.equal(owner(manifest, 'scripts/template-sync-tests/push.test.mjs'), 'template');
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

test('project manifest ownership overrides every template rule without changing template-internal precedence', () => {
  const template = {
    ...syntheticManifest,
    templatePaths: ['scripts/template-sync.mjs', 'template.manifest.json', 'nested/exact.txt', 'both.txt'],
    projectPaths: ['both.txt'],
    templatePrefixes: ['nested/deeper/'],
    examples: [{ source: 'source', example: 'nested/example.txt' }],
  };
  const project = {
    projectPaths: ['scripts/template-sync.mjs', 'template.manifest.json'],
    projectPrefixes: ['nested/'],
    bootstrapFiles: [],
  };
  const combined = mergeProjectManifest(template, JSON.stringify(project));
  for (const name of [...project.projectPaths, 'nested/exact.txt', 'nested/deeper/file.txt', 'nested/example.txt']) {
    assert.equal(owner(combined, name), 'project', name);
  }
  assert.equal(owner(combined, 'both.txt'), 'template');
  assert.equal(owner(template, 'nested/example.txt'), 'template');
});

test('both manifests validate optional check-skipping whitelists', () => {
  const { validateTemplate, validateProject } = schemaValidators();
  const project = { projectPaths: [], projectPrefixes: [], bootstrapFiles: [] };
  for (const [field, valid, invalid] of [
    ['skipChecksPaths', ['README.md', 'docs/file.md'], [['../escape'], ['a/*'], ['README.md', 'README.md'], 'README.md']],
    ['skipChecksPrefixes', ['.vscode/', 'docs/*/'], [['../escape/'], ['docs/**/'], ['docs/','docs/'], 'docs/']],
  ]) {
    const templateValue = { ...syntheticManifest, [field]: valid };
    const projectValue = { ...project, [field]: valid };
    assert.equal(validateTemplate(templateValue), true, JSON.stringify(validateTemplate.errors));
    assert.equal(validateProject(projectValue), true, JSON.stringify(validateProject.errors));
    assert.deepEqual(parseManifest(JSON.stringify(templateValue))[field], valid);
    assert.deepEqual(mergeProjectManifest(syntheticManifest, JSON.stringify(projectValue))[field], valid);
    for (const value of invalid) {
      assert.equal(validateTemplate({ ...syntheticManifest, [field]: value }), false);
      assert.equal(validateProject({ ...project, [field]: value }), false);
      assert.throws(() => parseManifest(JSON.stringify({ ...syntheticManifest, [field]: value })), /invalid/i);
      assert.throws(() => mergeProjectManifest(syntheticManifest, JSON.stringify({ ...project, [field]: value })), /invalid/i);
    }
  }
});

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

test('templateUrl is optional and validates Git URL forms in schema and parser', () => {
  const { validateTemplate } = schemaValidators();
  for (const templateUrl of ['https://github.com/example/template.git', 'git@github.com:example/template.git', '/tmp/template.git']) {
    const value = { ...syntheticManifest, templateUrl };
    assert.equal(validateTemplate(value), true, JSON.stringify(validateTemplate.errors));
    assert.equal(parseManifest(JSON.stringify(value)).templateUrl, templateUrl);
  }
  for (const templateUrl of ['', '-bad', 'not-a-url', 'https://', 'https://[bad', '   ', null, 42]) {
    const value = { ...syntheticManifest, templateUrl };
    assert.equal(validateTemplate(value), false, String(templateUrl));
    assert.throws(() => parseManifest(JSON.stringify(value)), /invalid/i);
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
