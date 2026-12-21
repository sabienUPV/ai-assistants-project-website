import * as h from './helpers.mjs';
const { test, assert, readFileSync, rmSync, existsSync, PassThrough, Writable, path, owner, parseManifest,
  mergeProjectManifest, parseArgs, main, git, run, sync, put, commit, withFixture, publish, setupReadme, waitForPrompt } = h;

for (const action of ['add', 'modify', 'delete']) {
  test(`push includes a project-owned file for ${action} without changing ownership or sync-base`, () => withFixture(f => {
    const projectRules = { projectPaths: ['.vscode/launch.json'], projectPrefixes: [], bootstrapFiles: [] };
    put(f.upstream, 'project.manifest.json', JSON.stringify(projectRules));
    if (action !== 'add') put(f.upstream, '.vscode/launch.json', 'original\n');
    commit(f.upstream, 'configure project ownership');
    publish(f);
    git(f.project, 'pull', '--ff-only', 'template', 'main');
    if (action === 'delete') rmSync(path.join(f.project, '.vscode/launch.json'));
    else put(f.project, '.vscode/launch.json', `${action}\n`);
    commit(f.project, `${action} launch settings`);
    const result = sync(f.project, 'push', '--no-merge-template', '--branch', `include-${action}`,
      '--include', '.vscode/launch.json', '--skip-checks');
    assert.equal(result.status, 0, result.stderr);
    const ref = `refs/heads/include-${action}`;
    const entry = run(f.dir, 'git', [`--git-dir=${f.bare}`, 'show', `${ref}:.vscode/launch.json`], false);
    if (action === 'delete') assert.notEqual(entry.status, 0);
    else assert.equal(entry.stdout, `${action}\n`);
    assert.equal(git(f.dir, `--git-dir=${f.bare}`, 'log', '-1', '--format=%s', ref).stdout.trim(), `${action} launch settings`);
    git(f.upstream, 'fetch', f.bare, `include-${action}`);
    git(f.upstream, 'merge', '--ff-only', 'FETCH_HEAD');
    publish(f);
    assert.equal(sync(f.project, 'sync-base').status, 0);
    const manifest = mergeProjectManifest(parseManifest(readFileSync(path.join(f.project, 'template.manifest.json'), 'utf8')),
      readFileSync(path.join(f.project, 'project.manifest.json'), 'utf8'));
    assert.equal(owner(manifest, '.vscode/launch.json'), 'project');
    assert.deepEqual(JSON.parse(readFileSync(path.join(f.project, 'project.manifest.json'))), projectRules);
  }));
}

test('include accepts repeated and comma-separated paths and rejects invalid or unsupported paths', () => withFixture(f => {
  assert.deepEqual(parseArgs(['push', '--include', 'one,two', '--include', 'three,one']).options['--include'], ['one', 'two', 'three']);
  for (const value of ['../escape', '/absolute', 'a/../b', 'a//b', 'a/', 'a/*', 'C:/file', '.git/config', 'a,,b', 'a\\b']) {
    assert.throws(() => parseArgs(['push', '--include', value]), /invalid --include path/i, value);
  }
  for (const value of ['private', 'not-tracked.txt']) {
    const result = sync(f.project, 'push', '--no-publish', '--branch', 'bad-include', '--include', value);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unsupported --include path/);
  }
  assert.throws(() => parseArgs(['push', '--skip-checks', '--no-skip-checks']), /cannot be combined/);
}));

for (const [label, files, flags, skip] of [
  ['additive whitelists', ['docs/guide.md', '.vscode/launch.json', '.config/settings.json'], [], true],
  ['project prefix whitelist', ['.config/settings.json'], [], true],
  ['non-whitelisted manifest', ['docs/guide.md', 'template.manifest.json'], [], false],
  ['non-whitelisted TypeScript', ['docs/guide.md', 'src/code.ts'], [], false],
  ['forced checks', ['docs/guide.md', '.vscode/launch.json'], ['--no-skip-checks'], false],
  ['explicit skip', ['src/code.ts'], ['--skip-checks'], true],
]) {
  test(`push check skipping: ${label}`, () => withFixture(f => {
    const manifest = JSON.parse(readFileSync(path.join(f.upstream, 'template.manifest.json')));
    manifest.skipChecksPrefixes = ['docs/'];
    put(f.upstream, 'template.manifest.json', JSON.stringify(manifest));
    commit(f.upstream, 'configure whitelist');
    publish(f);
    git(f.project, 'pull', '--ff-only', 'template', 'main');
    put(f.project, 'project.manifest.json', JSON.stringify({
      projectPaths: ['.vscode/launch.json'], projectPrefixes: ['.config/'], bootstrapFiles: [],
      skipChecksPaths: ['.vscode/launch.json'],
      skipChecksPrefixes: ['.config/'],
    }));
    for (const name of files) {
      if (name === 'template.manifest.json') {
        const value = JSON.parse(readFileSync(path.join(f.project, name)));
        value.skipChecksPaths = ['other.md'];
        put(f.project, name, JSON.stringify(value));
      } else put(f.project, name, `updated ${name}\n`);
    }
    commit(f.project, 'update files');
    const included = files.filter(name => name.startsWith('.vscode/') || name.startsWith('.config/'));
    const includes = included.flatMap(name => ['--include', name]);
    const result = sync(f.project, 'push', '--no-publish', '--branch', 'check-options', '--worktree', path.join(f.dir, 'review'), ...includes, ...flags);
    assert.equal(result.status, 0, result.stderr);
    if (skip) {
      assert.match(result.stdout, /Skipping npm ci/);
      assert.doesNotMatch(result.stdout, /Running npm ci/);
      if (!flags.length) assert.match(result.stdout, /whitelisted.*--no-skip-checks/);
    } else {
      for (const command of ['npm ci', 'npm run check', 'npm run web:build', 'npm run admin:build']) {
        assert.ok(result.stdout.includes(`Running ${command}`), result.stdout);
      }
    }
  }));
}

test('push does not auto-skip checks using a whitelist removed from the current manifest', () => withFixture(f => {
  const upstreamManifest = JSON.parse(readFileSync(path.join(f.upstream, 'template.manifest.json')));
  upstreamManifest.skipChecksPrefixes = ['docs/'];
  put(f.upstream, 'template.manifest.json', JSON.stringify(upstreamManifest));
  put(f.upstream, 'docs/guide.md', 'template documentation\n');
  commit(f.upstream, 'configure upstream checks whitelist');
  publish(f);
  git(f.project, 'pull', '--ff-only', 'template', 'main');

  put(f.project, 'project.manifest.json', JSON.stringify({
    projectPaths: ['template.manifest.json'], projectPrefixes: [], bootstrapFiles: [],
  }));
  const currentManifest = JSON.parse(readFileSync(path.join(f.project, 'template.manifest.json')));
  currentManifest.skipChecksPrefixes = [];
  put(f.project, 'template.manifest.json', JSON.stringify(currentManifest));
  put(f.project, 'docs/guide.md', 'updated documentation\n');
  commit(f.project, 'remove whitelist and update documentation');

  const result = sync(f.project, 'push', '--no-publish', '--branch', 'removed-whitelist',
    '--worktree', path.join(f.dir, 'removed-whitelist'));
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /Skipping npm ci/);
  for (const command of ['npm ci', 'npm run check', 'npm run web:build', 'npm run admin:build']) {
    assert.ok(result.stdout.includes(`Running ${command}`), result.stdout);
  }
}));

for (const both of [false, true]) {
  test(`mapped README check skipping requires both paths whitelisted: ${both}`, () => withFixture(f => {
    setupReadme(f);
    const manifest = JSON.parse(readFileSync(path.join(f.project, 'template.manifest.json')));
    manifest.skipChecksPaths = both ? ['README.md', 'TEMPLATE_README.md'] : ['README.md'];
    put(f.project, 'template.manifest.json', JSON.stringify(manifest));
    put(f.project, 'TEMPLATE_README.md', 'template base\n');
    commit(f.project, 'configure mapped readme');
    // Keep the manifest itself out of the push payload.
    put(f.upstream, 'template.manifest.json', JSON.stringify(manifest));
    commit(f.upstream, 'configure whitelist');
    publish(f);
    put(f.project, 'TEMPLATE_README.md', 'updated readme\n');
    commit(f.project, 'update template readme');
    const result = sync(f.project, 'push', '--no-publish', '--branch', 'readme-check', '--worktree', path.join(f.dir, 'review'));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(/Skipping npm ci/.test(result.stdout), both, result.stdout);
  }));
}

test('push blocks unpulled template-owned and explicitly included upstream changes', () => withFixture(f => {
  put(f.project, 'added.txt', 'local change\n');
  commit(f.project, 'local change');
  put(f.upstream, 'shared.txt', 'upstream shared\n');
  put(f.upstream, 'private/data.txt', 'upstream private\n');
  commit(f.upstream, 'upstream changes');
  publish(f);
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'blocked',
    '--worktree', path.join(f.dir, 'review'), '--include', 'private/data.txt');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /private\/data\.txt/);
  assert.match(result.stderr, /shared\.txt/);
  assert.match(result.stderr, /npm run template:pull/);
  assert.equal(existsSync(path.join(f.dir, 'review')), false);
}));

test('push checks included project paths before offering sync-base', () => withFixture(f => {
  put(f.upstream, 'private/data.txt', 'upstream private\n');
  commit(f.upstream, 'upstream private change');
  publish(f);
  const head = git(f.project, 'rev-parse', 'HEAD').stdout.trim();
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'included-conflict', '--include', 'private/data.txt');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /private\/data\.txt[\s\S]*npm run template:pull/);
  assert.equal(git(f.project, 'rev-parse', 'HEAD').stdout.trim(), head);
}));

test('push rejects unrelated template histories before creating a worktree', () => withFixture(f => {
  const unrelated = git(f.upstream, 'commit-tree', 'HEAD^{tree}', '-m', 'unrelated history').stdout.trim();
  git(f.upstream, 'push', '--force', f.bare, `${unrelated}:refs/heads/main`);
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'unrelated', '--worktree', path.join(f.dir, 'review'));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No common ancestor with template\/main/);
  assert.equal(existsSync(path.join(f.dir, 'review')), false);
}));

test('project-protected examples are not required or copied during an unrelated push', () => withFixture(f => {
  put(f.project, 'project.manifest.json', JSON.stringify({
    projectPaths: ['site.config.example.ts'], projectPrefixes: [], bootstrapFiles: [],
  }));
  rmSync(path.join(f.project, 'site.config.example.ts'));
  put(f.project, 'shared.txt', 'local improvement\n');
  commit(f.project, 'protect example and improve shared file');
  const worktree = path.join(f.dir, 'review');
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'protected-example', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(worktree, 'show', 'HEAD:site.config.example.ts').stdout, 'sanitized example\n');
}));

test('push bootstraps a missing project config from an existing project-owned example', () => withFixture(f => {
  rmSync(path.join(f.upstream, 'site.config.ts'));
  commit(f.upstream, 'remove template config source');
  publish(f);
  git(f.project, 'pull', '--ff-only', 'template', 'main');
  put(f.project, 'project.manifest.json', JSON.stringify({
    projectPaths: ['site.config.example.ts'], projectPrefixes: [], bootstrapFiles: [],
  }));
  put(f.project, 'shared.txt', 'local improvement\n');
  commit(f.project, 'protect example and improve shared file');

  const worktree = path.join(f.dir, 'bootstrap-example');
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'bootstrap-example', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Created site\.config\.ts from site\.config\.example\.ts/);
  assert.equal(readFileSync(path.join(worktree, 'site.config.ts'), 'utf8'), 'sanitized example\n');
}));

test('an explicitly included project-owned example is not compared against itself', () => withFixture(f => {
  put(f.project, 'project.manifest.json', JSON.stringify({
    projectPaths: ['site.config.example.ts'], projectPrefixes: [], bootstrapFiles: [],
  }));
  put(f.project, 'site.config.example.ts', 'new sanitized example\n');
  commit(f.project, 'improve protected example');
  const worktree = path.join(f.dir, 'review');
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'included-example',
    '--worktree', worktree, '--include', 'site.config.example.ts');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(worktree, 'show', 'HEAD:site.config.example.ts').stdout, 'new sanitized example\n');
}));

test('an included path deleted on both sides permits the sync-base offer', () => withFixture(f => {
  rmSync(path.join(f.project, 'private/data.txt'));
  commit(f.project, 'remove project file');
  rmSync(path.join(f.upstream, 'private/data.txt'));
  commit(f.upstream, 'remove upstream file');
  publish(f);
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'both-deleted', '--include', 'private/data.txt', '-y');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.project, 'rev-parse', 'HEAD^2').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
}));

for (const sameShared of [false, true]) {
  test(`push accepts unrelated upstream project changes${sameShared ? ' and already-present shared changes' : ''}`, () => withFixture(f => {
    put(f.upstream, 'private/data.txt', 'upstream private\n');
    if (sameShared) put(f.upstream, 'shared.txt', 'same shared\n');
    commit(f.upstream, 'upstream changes');
    publish(f);
    if (sameShared) put(f.project, 'shared.txt', 'same shared\n');
    put(f.project, 'added.txt', 'local addition\n');
    commit(f.project, 'local improvement');
    const result = sync(f.project, 'push', '--no-publish', '--branch', 'allowed', '--worktree', path.join(f.dir, 'review'));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(git(path.join(f.dir, 'review'), 'show', 'HEAD:private/data.txt').stdout, 'upstream private\n');
  }));
}

for (const answer of ['', 'y', 'n', '-y']) {
  test(`nothing to push offers default-Yes sync-base (${answer || 'Enter'})`, async () => withFixture(async f => {
    git(f.upstream, 'commit', '--allow-empty', '-m', 'advance upstream');
    publish(f);
    const before = git(f.project, 'rev-parse', 'HEAD').stdout.trim();
    const input = new PassThrough();
    input.isTTY = true;
    let text = '';
    const output = new Writable({ write(chunk, encoding, callback) { text += chunk.toString(); callback(); } });
    output.isTTY = true;
    try {
      const args = ['push', '--no-publish', '--branch', 'nothing'];
      if (answer === '-y') args.push('-y');
      const operation = main(args, f.project, { input, output });
      if (answer !== '-y') {
        await waitForPrompt(() => text, 'Record template/main as a merge parent?', operation);
        input.write(`${answer}\n`);
      }

      if (answer === 'n') {
        await assert.rejects(operation, /npm run template:sync-base/);
        assert.equal(git(f.project, 'rev-parse', 'HEAD').stdout.trim(), before);
      } else {
        await operation;
        assert.equal(git(f.project, 'rev-parse', 'HEAD^2').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
      }
      if (answer !== '-y') assert.match(text, /\(Y\/n\)/);
      else assert.doesNotMatch(text, /Record template\/main/);
    } finally {
      input.end();
    }
  }));
}

test('nothing to push accepts the sync-base offer without a TTY', () => withFixture(f => {
  git(f.upstream, 'commit', '--allow-empty', '-m', 'advance upstream');
  publish(f);
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'non-tty');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.project, 'rev-parse', 'HEAD^2').stdout.trim(), git(f.project, 'rev-parse', 'template/main').stdout.trim());
}));

test('no changes with template main already ancestral fails before creating a worktree or running checks', () => withFixture(f => {
  const worktree = path.join(f.dir, 'empty-push');
  const result = sync(f.project, 'push', '--no-publish', '--branch', 'empty-push', '--worktree', worktree);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No template changes to push/);
  assert.equal(existsSync(worktree), false);
  assert.doesNotMatch(result.stdout, /Worktree created|Running npm/);
}));
