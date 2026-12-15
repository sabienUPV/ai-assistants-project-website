#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const manifestName = 'template.manifest.json';
const projectManifestName = 'project.manifest.json';

function run(command, args, { cwd, input, env, quiet = false } = {}) {
  const result = spawnSync(command, args, {
    cwd, input, env: { ...process.env, ...env }, encoding: null,
    maxBuffer: 256 * 1024 * 1024,
    shell: false,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed: ${result.error?.message || result.stderr?.toString().trim() || `exit ${result.status}`}`);
  }
  if (!quiet && result.stderr?.length) process.stderr.write(result.stderr);
  return result.stdout;
}

function git(cwd, ...args) {
  return run('git', args, { cwd, quiet: true });
}

function gitTry(cwd, ...args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8' });
}

export function owner(manifest, name) {
  if (name === projectManifestName) return 'project';
  const base = name.split('/').at(-1);
  if (manifest.templatePaths.includes(name) || manifest.templatePrefixes.some(prefix => name.startsWith(prefix))) return 'template';
  // Examples override site.* and the explicit theme/tag project paths, never project directories.
  if (manifest.projectPrefixes.some(prefix => name.startsWith(prefix))) return 'project';
  if (manifest.examples.some(item => item.example === name)) return 'template';
  if (manifest.projectPaths.includes(name)) return 'project';
  if (manifest.projectBasenamePrefixes.some(prefix => base.startsWith(prefix)) && !base.includes('.example.')) return 'project';
  return manifest.defaultOwner;
}

const validPath = p => typeof p === 'string' && p.length > 0 && !p.startsWith('/') &&
  !p.includes('\\') && !p.split('/').some(part => part === '..' || part === '.');
const validPrefix = p => validPath(p) && p.endsWith('/');
const validBootstrap = e => e && Object.keys(e).every(k => ['path', 'content'].includes(k)) &&
  validPath(e.path) && typeof e.content === 'string';

export function parseManifest(data) {
  const m = JSON.parse(data);
  const keys = ['$schema', 'version', 'defaultOwner', 'siteConfigPath', 'templatePaths', 'templatePrefixes',
    'projectPaths', 'projectPrefixes', 'projectBasenamePrefixes', 'examples', 'bootstrapFiles', 'features'];
  if (m.version !== 1 || m.defaultOwner !== 'template' ||
      Object.keys(m).some(k => !keys.includes(k)) || (m.$schema !== undefined && typeof m.$schema !== 'string') ||
      !['templatePaths', 'templatePrefixes', 'projectPaths', 'projectPrefixes', 'projectBasenamePrefixes', 'examples', 'bootstrapFiles'].every(k => Array.isArray(m[k]))) {
    throw new Error('Unsupported or invalid template manifest');
  }
  if ((m.siteConfigPath !== undefined && !validPath(m.siteConfigPath)) ||
      !m.templatePaths.every(validPath) || !m.templatePrefixes.every(validPrefix) ||
      !m.projectPaths.every(validPath) || !m.projectPrefixes.every(validPrefix) ||
      !m.projectBasenamePrefixes.every(p => typeof p === 'string' && p.length > 0 && !p.includes('/') && !p.includes('\\')) ||
      !m.examples.every(e => e && Object.keys(e).every(k => ['source', 'example'].includes(k)) && validPath(e.source) && validPath(e.example) && e.source !== e.example) ||
      !m.bootstrapFiles.every(validBootstrap) ||
      (m.features !== undefined && (!m.features || typeof m.features !== 'object' || Array.isArray(m.features) ||
        !Object.values(m.features).every(f => f && typeof f === 'object' && !Array.isArray(f) &&
          Object.keys(f).every(k => ['paths', 'prefixes'].includes(k)) &&
          (f.paths === undefined || Array.isArray(f.paths) && f.paths.every(validPath)) &&
          (f.prefixes === undefined || Array.isArray(f.prefixes) && f.prefixes.every(validPrefix)))))) {
    throw new Error('Invalid paths in template manifest');
  }
  return m;
}

export function mergeProjectManifest(manifest, data) {
  if (data === undefined) return manifest;
  const project = JSON.parse(data);
  if (!project || typeof project !== 'object' || Array.isArray(project) ||
      Object.keys(project).some(k => !['$schema', 'projectPaths', 'projectPrefixes', 'bootstrapFiles'].includes(k)) ||
      (project.$schema !== undefined && typeof project.$schema !== 'string') ||
      !Array.isArray(project.projectPaths) || !project.projectPaths.every(validPath) ||
      !Array.isArray(project.projectPrefixes) || !project.projectPrefixes.every(validPrefix) ||
      !Array.isArray(project.bootstrapFiles) || !project.bootstrapFiles.every(validBootstrap)) {
    throw new Error('Invalid project manifest');
  }
  return {
    ...manifest,
    projectPaths: [...manifest.projectPaths, ...project.projectPaths],
    projectPrefixes: [...manifest.projectPrefixes, ...project.projectPrefixes],
    bootstrapFiles: [...manifest.bootstrapFiles, ...project.bootstrapFiles],
  };
}

function manifestInWorktree(cwd) {
  const manifest = parseManifest(readFileSync(safePath(cwd, manifestName), 'utf8'));
  const projectPath = safePath(cwd, projectManifestName);
  return mergeProjectManifest(manifest, existsSync(projectPath) ? readFileSync(projectPath, 'utf8') : undefined);
}

function featureDisabled(manifests, features, name) {
  return manifests.some(manifest => Object.entries(manifest.features ?? {}).some(([feature, rules]) =>
    features?.[feature] === false &&
    ((rules.paths ?? []).includes(name) || (rules.prefixes ?? []).some(prefix => name.startsWith(prefix)))));
}

async function loadFeatures(cwd, manifest) {
  if (!manifest.siteConfigPath) return undefined;
  const config = safePath(cwd, manifest.siteConfigPath);
  if (!existsSync(config)) return undefined;
  // Node does not otherwise resolve TypeScript sources referenced with emitted .js specifiers.
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.startsWith('file:')) {
        const js = fileURLToPath(new URL(specifier, context.parentURL));
        const ts = js.slice(0, -3) + '.ts';
        if (!existsSync(js) && existsSync(ts)) return nextResolve(pathToFileURL(ts).href, context);
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const { siteConfig } = await import(pathToFileURL(config).href);
    if (!siteConfig?.features || typeof siteConfig.features !== 'object' || Array.isArray(siteConfig.features) ||
        Object.values(siteConfig.features).some(value => typeof value !== 'boolean')) {
      throw new Error(`Invalid siteConfig.features in ${manifest.siteConfigPath}`);
    }
    return siteConfig.features;
  } finally {
    hooks.deregister();
  }
}

function tree(cwd, ref) {
  const output = git(cwd, 'ls-tree', '-rz', '--full-tree', ref).toString();
  const entries = new Map();
  for (const record of output.split('\0').filter(Boolean)) {
    const match = /^(\d+) (\w+) ([a-f0-9]+)\t([\s\S]+)$/.exec(record);
    if (!match) throw new Error('Invalid git tree');
    entries.set(match[4], { mode: match[1], type: match[2], hash: match[3] });
  }
  return entries;
}

function same(a, b) {
  return (!a && !b) || Boolean(a && b && a.mode === b.mode && a.hash === b.hash && a.type === b.type);
}

function manifestAt(cwd, ref) {
  const manifest = parseManifest(git(cwd, 'show', `${ref}:${manifestName}`).toString());
  const project = gitTry(cwd, 'show', `${ref}:${projectManifestName}`);
  return mergeProjectManifest(manifest, project.status === 0 ? project.stdout : undefined);
}

function trackedClean(cwd) {
  if (git(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all').length) {
    throw new Error('Worktree must be clean, including untracked files');
  }
  if (gitTry(cwd, 'symbolic-ref', '--quiet', 'HEAD').status !== 0) throw new Error('Detached HEAD is not supported');
  for (const state of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
    const location = git(cwd, 'rev-parse', '--git-path', state).toString().trim();
    if (existsSync(path.resolve(cwd, location))) throw new Error(`Git operation in progress: ${state}`);
  }
}

function safeBranch(cwd, branch) {
  if (!branch || branch.startsWith('-') || gitTry(cwd, 'check-ref-format', '--branch', branch).status !== 0) throw new Error('Provide a valid --branch');
  if (gitTry(cwd, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`).status === 0) throw new Error(`Branch already exists: ${branch}`);
}

function remote(cwd, url) {
  const current = gitTry(cwd, 'remote', 'get-url', 'template');
  if (current.status === 0) {
    if (url && current.stdout.trim() !== url) throw new Error('Existing template remote differs from supplied URL; change it manually');
    return;
  }
  if (!url || url.startsWith('-')) throw new Error('No template remote: supply --url or TEMPLATE_REMOTE_URL');
  git(cwd, 'remote', 'add', 'template', url);
}

function fetchTemplate(cwd) {
  if (gitTry(cwd, 'remote', 'get-url', 'template').status !== 0) throw new Error('No template remote; run init first');
  run('git', ['fetch', '--no-tags', 'template', '+refs/heads/main:refs/remotes/template/main'], { cwd });
}

function assertRegular(name, entry) {
  if (entry && (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode))) {
    throw new Error(`Unsupported symlink, submodule or file mode: ${name}`);
  }
}

function prepareChanges(cwd, base, current, incoming, manifests, mode, features) {
  const names = new Set([...base.keys(), ...current.keys(), ...incoming.keys()]);
  const changes = new Map();
  const conflicts = [];
  for (const name of [...names].sort()) {
    const featurePath = manifests.some(m => Object.values(m.features ?? {}).some(r =>
      (r.paths ?? []).includes(name) || (r.prefixes ?? []).some(prefix => name.startsWith(prefix))));
    const currentOwners = mode === 'pull' ? manifests.slice(0, 2) : manifests;
    if (!currentOwners.every(m => owner(m, name) === 'template') ||
        (!featurePath && !manifests.every(m => owner(m, name) === 'template'))) continue;
    const b = base.get(name), c = current.get(name), i = incoming.get(name);
    assertRegular(name, b); assertRegular(name, c); assertRegular(name, i);
    if (featureDisabled(manifests, features, name)) {
      if (mode === 'push' || !c) continue;
      if (!same(b, c)) { conflicts.push(name); continue; }
      changes.set(name, undefined);
      continue;
    }
    if (mode === 'pull') {
      if (featurePath && !c && i) { changes.set(name, i); continue; }
      if (same(b, i) || same(c, i)) continue;
      if (!same(b, c)) { conflicts.push(name); continue; }
    } else if (same(c, i)) continue;
    changes.set(name, i);
  }
  if (conflicts.length) throw new Error(`Template conflicts (resolve manually before retrying):\n${conflicts.join('\n')}`);
  return changes;
}

// Construct a tree in an isolated index, then apply one binary patch to the real index.
function applyChanges(cwd, changes) {
  if (!changes.size) return;
  const index = path.join(cwd, `.template-sync-index-${randomUUID()}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    run('git', ['read-tree', 'HEAD'], { cwd, env, quiet: true });
    const records = [...changes].map(([name, entry]) =>
      `${entry ? `${entry.mode} ${entry.hash}` : '0 0000000000000000000000000000000000000000'}\t${name}\0`).join('');
    run('git', ['update-index', '-z', '--index-info'], { cwd, env, input: records, quiet: true });
    const newTree = run('git', ['write-tree'], { cwd, env, quiet: true }).toString().trim();
    const patch = git(cwd, 'diff', '--binary', '--full-index', '--no-ext-diff', 'HEAD', newTree, '--');
    run('git', ['apply', '--index', '--binary', '--'], { cwd, input: patch, quiet: true });
  } finally {
    // The index path is generated by this process and never aliases a user's index.
    if (existsSync(index)) unlinkSync(index);
  }
}

function safePath(cwd, name) {
  let current = cwd;
  for (const part of name.split('/')) {
    current = path.join(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error(`Symlink in bootstrap path: ${name}`);
  }
  return path.join(cwd, name);
}

function bootstrap(cwd, manifest, projectOnly = false, features) {
  for (const { source, example } of manifest.examples) {
    if (featureDisabled([manifest], features, source) || featureDisabled([manifest], features, example)) continue;
    const src = safePath(cwd, source), ex = safePath(cwd, example);
    if (existsSync(src) && existsSync(ex)) continue;
    if (!existsSync(src) && !existsSync(ex)) throw new Error(`Missing both ${source} and ${example}`);
    if (projectOnly && !existsSync(ex)) throw new Error(`Missing example ${example}`);
    const from = existsSync(src) ? src : ex, to = existsSync(src) ? ex : src;
    if (!lstatSync(from).isFile()) throw new Error(`Not a regular file: ${from}`);
    mkdirSync(path.dirname(to), { recursive: true });
    writeFileSync(to, readFileSync(from), { flag: 'wx' });
    console.log(`Created ${path.relative(cwd, to)} from ${path.relative(cwd, from)}; review before sharing.`);
  }
  for (const item of manifest.bootstrapFiles) {
    if (featureDisabled([manifest], features, item.path)) continue;
    if (owner(manifest, item.path) !== 'project') throw new Error(`Bootstrap file must be project-owned: ${item.path}`);
    const target = safePath(cwd, item.path);
    if (existsSync(target)) continue;
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, item.content, { flag: 'wx' });
    console.log(`Created ${item.path} with an empty default.`);
  }
}

function parseArgs(args) {
  const command = args.shift();
  const options = {};
  while (args.length) {
    const key = args.shift();
    if (key === '--publish') {
      if (options[key]) throw new Error(`Invalid option: ${key}`);
      options[key] = true;
      continue;
    }
    if (!['--url', '--branch', '--worktree'].includes(key) || !args.length || options[key]) throw new Error(`Invalid option: ${key}`);
    options[key] = args.shift();
  }
  const allowed = { init: ['--url'], pull: ['--branch'], push: ['--branch', '--worktree', '--publish'] };
  if (!allowed[command] || Object.keys(options).some(k => !allowed[command].includes(k))) throw new Error('Usage: init [--url URL] | pull --branch NAME | push --branch NAME --worktree PATH [--publish]');
  return { command, options };
}

function checkExamples(cwd, sourceTree, manifest, manifests, features) {
  const projectEntry = sourceTree.get(projectManifestName);
  const project = projectEntry ? JSON.parse(readFileSync(safePath(cwd, projectManifestName), 'utf8')) : undefined;
  const emptyProject = project && !project.projectPaths.length && !project.projectPrefixes.length && !project.bootstrapFiles.length;
  const projectHashes = new Set([...sourceTree]
    .filter(([p]) => !(p === projectManifestName && emptyProject) && owner(manifest, p) === 'project')
    .map(([, e]) => e.hash));
  for (const { source, example } of manifest.examples) {
    if (featureDisabled(manifests, features, source) || featureDisabled(manifests, features, example)) continue;
    const entry = sourceTree.get(example);
    if (!entry) throw new Error(`Missing tracked example ${example}; run init, sanitize and commit it`);
    if (projectHashes.has(entry.hash)) throw new Error(`Example ${example} matches project-owned content; sanitize before pushing`);
  }
}

export async function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const { command, options } = parseArgs([...argv]);
  const root = git(cwd, 'rev-parse', '--show-toplevel').toString().trim();
  if (path.resolve(cwd) !== path.resolve(root)) throw new Error('Run from the repository root');
  let manifest = manifestInWorktree(root);
  if (command === 'init') {
    remote(root, options['--url'] || process.env.TEMPLATE_REMOTE_URL);
    const configExample = manifest.examples.find(item => item.source === manifest.siteConfigPath);
    if (configExample && !existsSync(safePath(root, configExample.source))) {
      bootstrap(root, { ...manifest, examples: [configExample], bootstrapFiles: [] });
    }
    const features = await loadFeatures(root, manifest);
    bootstrap(root, manifest, false, features);
    manifest = manifestInWorktree(root);
    bootstrap(root, { ...manifest, examples: [] }, false, features);
    return;
  }
  trackedClean(root);
  const features = await loadFeatures(root, manifest);
  const branch = options['--branch'];
  safeBranch(root, branch);
  fetchTemplate(root);
  const remoteRef = 'refs/remotes/template/main';
  const upstreamManifest = manifestAt(root, remoteRef);
  const manifests = [manifest, upstreamManifest];
  if (command === 'pull') {
    const mergeBase = gitTry(root, 'merge-base', 'HEAD', remoteRef);
    if (mergeBase.status !== 0) throw new Error('No common ancestor with template/main; reconcile histories manually');
    const baseRef = mergeBase.stdout.trim();
    const baseManifest = manifestAt(root, baseRef);
    const changes = prepareChanges(root, tree(root, baseRef), tree(root, 'HEAD'), tree(root, remoteRef), [...manifests, baseManifest], 'pull', features);
    git(root, 'switch', '-c', branch);
    applyChanges(root, changes);
    console.log(`Created ${branch}; ${changes.size} template changes staged. Review and commit.`);
    return;
  }
  const target = options['--worktree'];
  if (!target) throw new Error('push requires --worktree PATH');
  const worktree = path.resolve(root, target);
  if (worktree === root || worktree.startsWith(root + path.sep) || existsSync(worktree)) throw new Error('Worktree must be a nonexistent path outside the source repository');
  const fetchUrls = git(root, 'remote', 'get-url', '--all', 'template').toString().trim().split('\n');
  const pushUrls = git(root, 'remote', 'get-url', '--push', '--all', 'template').toString().trim().split('\n');
  if (fetchUrls.length !== 1 || pushUrls.length !== 1 || fetchUrls[0] !== pushUrls[0]) throw new Error('Template remote must have one identical fetch and push URL');
  const remoteBranch = run('git', ['ls-remote', '--heads', 'template', `refs/heads/${branch}`], { cwd: root, quiet: true }).toString().trim();
  if (remoteBranch) throw new Error(`Remote branch already exists: ${branch}`);
  const source = tree(root, 'HEAD'), destination = tree(root, remoteRef);
  checkExamples(root, source, manifest, manifests, features);
  const changes = prepareChanges(root, destination, destination, source, manifests, 'push', features);
  run('git', ['worktree', 'add', '-b', branch, worktree, remoteRef], { cwd: root });
  applyChanges(worktree, changes);
  const worktreeManifest = manifestInWorktree(worktree);
  bootstrap(worktree, worktreeManifest, true, await loadFeatures(worktree, worktreeManifest));
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  // On Windows spawnSync needs cmd.exe to execute npm.cmd.
  const npmRun = args => process.platform === 'win32'
    ? run(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', ['npm', ...args].join(' ')], { cwd: worktree })
    : run(npm, args, { cwd: worktree });
  npmRun(['ci']);
  for (const script of ['check', 'web:build', 'admin:build']) npmRun(['run', script]);
  const after = git(worktree, 'diff', '--name-only', '-z').toString().split('\0').filter(Boolean);
  const staged = git(worktree, 'diff', '--cached', '--name-only', '-z').toString().split('\0').filter(Boolean);
  if (after.length || staged.some(name => !changes.has(name) || !manifests.every(m => owner(m, name) === 'template'))) throw new Error('Validation modified tracked files or staged unexpected paths; inspect worktree');
  if (!staged.length) throw new Error('No template changes to push');
  git(worktree, 'commit', '-m', 'Sync template changes');
  const pushCommand = `git -C "${worktree}" push --force-with-lease=refs/heads/${branch}: template HEAD:refs/heads/${branch}`;
  if (options['--publish']) {
    run('git', ['push', '--force-with-lease=refs/heads/' + branch + ':', 'template', `HEAD:refs/heads/${branch}`], { cwd: worktree });
    console.log(`Pushed ${branch}; worktree retained at ${worktree} for review.`);
  } else {
    console.log(`Committed ${branch}; worktree retained at ${worktree} for review.\nPublish after review with:\n${pushCommand}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`template-sync: ${error.message}`); process.exitCode = 1; });
}
