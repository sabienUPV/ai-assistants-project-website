import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import os from 'node:os';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import Ajv from 'ajv';
import { fileURLToPath } from 'node:url';
import { mergeProjectManifest, owner, parseManifest, parseArgs, runInteractive, main, printPushRecovery, runTransientStep, runTransientTask } from '../template-sync.mjs';

export { test, assert, spawnSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, randomUUID, PassThrough, Writable, os, path, Ajv, mergeProjectManifest, owner, parseManifest, parseArgs, runInteractive, main, printPushRecovery, runTransientStep, runTransientTask };
export const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
export const cli = path.join(root, 'scripts', 'template-sync.mjs');
export const syntheticManifest = {
  version: 1, defaultOwner: 'project', siteConfigPath: 'site.config.ts',
  templatePaths: [], templatePrefixes: [], projectPaths: [], projectPrefixes: [],
  projectBasenamePrefixes: ['site.'], bootstrapFiles: [], examples: [], features: {},
};

export function run(cwd, command, args, success = true) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  if (success) assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}\n${result.error ?? ''}`);
  return result;
}
export const git = (cwd, ...args) => run(cwd, 'git', args);
export const sync = (cwd, ...args) => run(cwd, process.execPath, [cli, ...args], false);
export async function waitForPrompt(getText, expected, operation, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  const rejection = operation.then(() => new Promise(() => {}), error => Promise.reject(error));
  try {
    while (!getText().includes(expected)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for prompt: ${expected}`);
      await Promise.race([
        new Promise(resolve => setTimeout(resolve, Math.min(10, remaining))),
        rejection,
      ]);
    }
  } finally {
    rejection.catch(() => {});
  }
}
export function put(cwd, name, data) {
  const target = path.join(cwd, name);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, data);
}
export function configure(cwd) {
  const configPath = path.join(cwd, '.git', 'config');
  if (existsSync(configPath)) {
    appendFileSync(configPath, '\n[user]\n\temail = test@example.com\n\tname = Fixture\n[core]\n\tautocrlf = false\n');
    return;
  }
  git(cwd, 'config', 'user.email', 'test@example.com');
  git(cwd, 'config', 'user.name', 'Fixture');
  git(cwd, 'config', 'core.autocrlf', 'false');
}
export function commit(cwd, message) {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-m', message);
}

function buildRawFixture(dir, defaultOwner = 'template') {
  const upstream = path.join(dir, 'upstream');
  const bare = path.join(dir, 'remote.git');
  const projectRemote = path.join(dir, 'project-origin.git');
  const project = path.join(dir, 'project');
  const templateCheckout = path.join(dir, 'remote');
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
  git(project, 'remote', 'rename', 'origin', 'template');
  git(dir, 'clone', '--bare', project, projectRemote);
  git(project, 'remote', 'add', 'origin', projectRemote);
  git(project, 'fetch', 'origin');
  git(project, 'branch', '--set-upstream-to=origin/main', 'main');
  git(dir, 'clone', bare, templateCheckout);
  configure(templateCheckout);
  return { dir, upstream, bare, projectRemote, project, templateCheckout };
}
const tempDirsToClean = new Set();
let cleanupRegistered = false;
function trackTempDir(dir) {
  tempDirsToClean.add(dir);
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  process.once('exit', () => {
    for (const target of tempDirsToClean) {
      try { rmSync(target, { recursive: true, force: true }); } catch {}
    }
  });
}
let npmShimDir;
function ensureNpmShim() {
  if (npmShimDir && existsSync(npmShimDir)) return npmShimDir;
  npmShimDir = path.join(os.tmpdir(), `tpl-sync-npm-shim-${process.pid}-${randomUUID().slice(0, 8)}`);
  trackTempDir(npmShimDir);
  mkdirSync(npmShimDir, { recursive: true });
  if (process.platform === 'win32') {
    writeFileSync(path.join(npmShimDir, 'npm.cmd'), '@echo off\r\nexit /b 0\r\n');
  } else {
    writeFileSync(path.join(npmShimDir, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  return npmShimDir;
}
function replacePathInsensitive(text, from, to) {
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(escaped, process.platform === 'win32' ? 'gi' : 'g'), () => to);
}
function rewriteGitConfigUrls(configPath, fromDir, toDir) {
  if (!existsSync(configPath)) return;
  let text = readFileSync(configPath, 'utf8');
  text = replacePathInsensitive(text, fromDir.replace(/\\/g, '\\\\'), toDir.replace(/\\/g, '\\\\'));
  text = replacePathInsensitive(text, fromDir.replace(/\\/g, '/'), toDir.replace(/\\/g, '/'));
  text = replacePathInsensitive(text, fromDir, toDir);
  writeFileSync(configPath, text);
}
const fixtureCaches = new Map();
function getFixtureCache(defaultOwner) {
  let cacheDir = fixtureCaches.get(defaultOwner);
  if (cacheDir && existsSync(cacheDir)) return cacheDir;
  cacheDir = path.join(os.tmpdir(), `tpl-sync-base-${process.pid}-${defaultOwner}-${randomUUID().slice(0, 8)}`);
  trackTempDir(cacheDir);
  buildRawFixture(cacheDir, defaultOwner);
  fixtureCaches.set(defaultOwner, cacheDir);
  return cacheDir;
}
export function fixture(dir, defaultOwner = 'template') {
  const cacheDir = getFixtureCache(defaultOwner);
  cpSync(cacheDir, dir, { recursive: true });
  for (const configRel of [
    ['remote.git', 'config'],
    ['project-origin.git', 'config'],
    ['project', '.git', 'config'],
    ['remote', '.git', 'config'],
  ]) {
    rewriteGitConfigUrls(path.join(dir, ...configRel), cacheDir, dir);
  }
  return {
    dir,
    upstream: path.join(dir, 'upstream'),
    bare: path.join(dir, 'remote.git'),
    projectRemote: path.join(dir, 'project-origin.git'),
    project: path.join(dir, 'project'),
    templateCheckout: path.join(dir, 'remote'),
  };
}
const retryableRmErrors = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY']);
async function removeFixture(dir) {
  for (let attempt = 1; ; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!retryableRmErrors.has(error?.code) || attempt >= 12) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, attempt * 150)));
    }
  }
}
export async function withFixture(fn, options = {}) {
  const opts = typeof options === 'string' ? { defaultOwner: options } : options;
  const { defaultOwner, realNpm = false } = opts;
  const dir = path.join(root, 'scripts', `.template-sync-test-${randomUUID()}`);
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH';
  const previousPath = process.env[pathKey];
  if (!realNpm) {
    process.env[pathKey] = previousPath ? `${ensureNpmShim()}${path.delimiter}${previousPath}` : ensureNpmShim();
  }
  try {
    await fn(fixture(dir, defaultOwner));
  } finally {
    if (!realNpm) {
      if (previousPath === undefined) delete process.env[pathKey];
      else process.env[pathKey] = previousPath;
    }
    await removeFixture(dir);
  }
}
export function publish(f) {
  git(f.upstream, 'push', f.bare, 'main');
}

export function schemaValidators() {
  const ajv = new Ajv({ allErrors: true });
  const projectSchema = JSON.parse(readFileSync(path.join(root, 'scripts', 'schemas', 'project-manifest.schema.json')));
  const templateSchema = JSON.parse(readFileSync(path.join(root, 'scripts', 'schemas', 'template-manifest.schema.json')));
  ajv.addSchema(projectSchema, 'project-manifest.schema.json');
  const validateTemplate = ajv.compile(templateSchema);
  const validateProject = ajv.compile(projectSchema);
  return { validateTemplate, validateProject };
}

export function configureFeature(f, enabled = false) {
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

export function addInfrastructureExample(f, featureDefault = true) {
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

export function setupShowcase(f) {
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

export function setupReadme(f) {
  const m = JSON.parse(readFileSync(path.join(f.upstream, 'template.manifest.json')));
  m.templateReadme = 'TEMPLATE_README.md';
  put(f.upstream, 'template.manifest.json', JSON.stringify(m));
  put(f.upstream, 'README.md', 'template base\n');
  commit(f.upstream, 'add template README mapping');
  publish(f);
  git(f.project, 'pull', '--ff-only', 'template', 'main');
}
