import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { owner } from './template-sync.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cli = path.join(root, 'scripts', 'template-sync.mjs');
const manifest = JSON.parse(readFileSync(path.join(root, 'template.manifest.json'), 'utf8'));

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

function fixture() {
  const dir = path.join(root, 'scripts', `.template-sync-test-${randomUUID()}`);
  const upstream = path.join(dir, 'upstream');
  const bare = path.join(dir, 'remote.git');
  const project = path.join(dir, 'project');
  mkdirSync(upstream, { recursive: true });
  git(upstream, 'init', '-b', 'main');
  configure(upstream);
  const m = {
    version: 1, defaultOwner: 'template', templatePaths: [], templatePrefixes: [],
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
function withFixture(fn) {
  const f = fixture();
  try { fn(f); } finally { rmSync(f.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}
function publish(f) {
  git(f.upstream, 'push', f.bare, 'main');
}

test('ownership precedence protects project paths and permits shared assets and examples', () => {
  for (const p of [
    'package.json', 'package-lock.json', 'packages/core/src/site.config.ts',
    'packages/core/src/arasaac-markdoc-tags.ts', 'AGENTS.md', 'packages/web/src/styles/_theme.scss',
    'packages/web/src/components/site/home/Contact.astro', 'packages/web/src/components/site/X.astro',
    'packages/web/src/pages/[locale]/ai-solutions/index.astro', 'packages/web/src/assets/images/partners/x.png',
    'packages/web/scripts/import-content-from-excel-to-csv.js', 'python/a', 'wordpress/a', 'pptx.Dockerfile',
    '.github/workflows/astro.yml',
  ]) assert.equal(owner(manifest, p), 'project', p);
  for (const p of [
    'packages/core/src/site.config.example.ts', 'packages/web/src/styles/_theme.example.scss',
    'packages/web/src/assets/images/eu/logo.png', 'packages/web/src/assets/images/logo_ARASAAC.png',
    'packages/web/src/components/shared/Card.astro', 'packages/core/src/site.markdoc-tags.example.ts',
    'packages/web/src/components/site/site.home.example.astro',
    'packages/web/src/components/site/site.llms.example.ts',
  ]) assert.equal(owner(manifest, p), 'template', p);
  assert.equal(owner(manifest, 'python/site.foo.example.ts'), 'project');
});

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

test('pull stages upstream additions and deletions but preserves project files', () => withFixture(f => {
  put(f.project, 'private/data.txt', 'my project\n');
  put(f.project, 'site.config.ts', 'my settings\n');
  commit(f.project, 'project changes');
  put(f.upstream, 'shared.txt', 'upstream\n');
  put(f.upstream, 'private/data.txt', 'other project\n');
  put(f.upstream, 'new.txt', 'new\n');
  rmSync(path.join(f.upstream, 'removed.txt'));
  commit(f.upstream, 'template changes');
  publish(f);
  const result = sync(f.project, 'pull', '--branch', 'sync-test');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(path.join(f.project, 'shared.txt'), 'utf8'), 'upstream\n');
  assert.equal(readFileSync(path.join(f.project, 'private/data.txt'), 'utf8'), 'my project\n');
  assert.equal(readFileSync(path.join(f.project, 'site.config.ts'), 'utf8'), 'my settings\n');
  assert.equal(existsSync(path.join(f.project, 'removed.txt')), false);
  assert.match(git(f.project, 'diff', '--cached', '--name-status').stdout, /D\s+removed\.txt/);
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

test('push validates and commits template-owned changes for review without publishing by default', () => withFixture(f => {
  put(f.project, 'private/data.txt', 'secret project\n');
  put(f.project, 'site.config.ts', 'secret settings\n');
  put(f.project, 'shared.txt', 'improvement\n');
  put(f.project, 'added.txt', 'addition\n');
  rmSync(path.join(f.project, 'removed.txt'));
  commit(f.project, 'project work');
  const worktree = path.join(f.dir, 'review');
  const result = sync(f.project, 'push', '--branch', 'template-improvement', '--worktree', worktree);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`git -C "${worktree}" push --force-with-lease=refs/heads/template-improvement: template HEAD:refs/heads/template-improvement`));
  assert.equal(git(worktree, 'show', 'HEAD:shared.txt').stdout, 'improvement\n');
  assert.equal(git(worktree, 'show', 'HEAD:private/data.txt').stdout, 'template private\n');
  assert.notEqual(run(worktree, 'git', ['cat-file', '-e', 'HEAD:removed.txt'], false).status, 0);
  assert.match(git(worktree, 'log', '-1', '--format=%B').stdout, /^Sync template changes\s*$/);
  assert.equal(run(f.dir, 'git', [`--git-dir=${f.bare}`, 'show', 'refs/heads/template-improvement:shared.txt'], false).status, 128);
  assert.equal(git(f.project, 'branch', '--show-current').stdout.trim(), 'main');
}));

test('push publishes only when --publish is passed', () => withFixture(f => {
  put(f.project, 'shared.txt', 'published improvement\n');
  commit(f.project, 'project work');
  const worktree = path.join(f.dir, 'published-review');
  const result = sync(f.project, 'push', '--branch', 'published-improvement', '--worktree', worktree, '--publish');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.dir, `--git-dir=${f.bare}`, 'show', 'refs/heads/published-improvement:shared.txt').stdout, 'published improvement\n');
  assert.match(result.stdout, /Pushed published-improvement/);
}));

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
