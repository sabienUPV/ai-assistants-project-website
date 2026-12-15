#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const manifestName = 'template.manifest.json';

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
  const base = name.split('/').at(-1);
  if (manifest.templatePaths.includes(name) || manifest.templatePrefixes.some(prefix => name.startsWith(prefix))) return 'template';
  // Examples override site.* and the explicit theme/tag project paths, never project directories.
  if (manifest.projectPrefixes.some(prefix => name.startsWith(prefix))) return 'project';
  if (manifest.examples.some(item => item.example === name)) return 'template';
  if (manifest.projectPaths.includes(name)) return 'project';
  if (manifest.projectBasenamePrefixes.some(prefix => base.startsWith(prefix)) && !base.includes('.example.')) return 'project';
  return manifest.defaultOwner;
}

function parseManifest(data) {
  const m = JSON.parse(data);
  if (m.version !== 1 || m.defaultOwner !== 'template' ||
      !['templatePaths', 'templatePrefixes', 'projectPaths', 'projectPrefixes', 'projectBasenamePrefixes', 'examples', 'bootstrapFiles'].every(k => Array.isArray(m[k]))) {
    throw new Error('Unsupported or invalid template manifest');
  }
  const validPath = p => typeof p === 'string' && p.length > 0 && !p.startsWith('/') &&
    !p.includes('\\') && !p.split('/').some(part => part === '..' || part === '.');
  if (!m.templatePaths.every(validPath) || !m.templatePrefixes.every(p => validPath(p) && p.endsWith('/')) ||
      !m.projectPaths.every(validPath) || !m.projectPrefixes.every(p => validPath(p) && p.endsWith('/')) ||
      !m.projectBasenamePrefixes.every(p => typeof p === 'string' && p.length > 0 && !p.includes('/')) ||
      !m.examples.every(e => validPath(e.source) && validPath(e.example) && e.source !== e.example) ||
      !m.bootstrapFiles.every(e => validPath(e.path) && typeof e.content === 'string')) {
    throw new Error('Invalid paths in template manifest');
  }
  return m;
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
  return parseManifest(git(cwd, 'show', `${ref}:${manifestName}`).toString());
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

function prepareChanges(cwd, base, current, incoming, manifests, mode) {
  const names = new Set([...base.keys(), ...current.keys(), ...incoming.keys()]);
  const changes = new Map();
  const conflicts = [];
  for (const name of [...names].sort()) {
    if (!manifests.every(m => owner(m, name) === 'template')) continue;
    const b = base.get(name), c = current.get(name), i = incoming.get(name);
    assertRegular(name, b); assertRegular(name, c); assertRegular(name, i);
    if (mode === 'pull') {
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

function bootstrap(cwd, manifest, projectOnly = false) {
  for (const { source, example } of manifest.examples) {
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

function checkExamples(cwd, sourceTree, manifest) {
  const projectHashes = new Set([...sourceTree].filter(([p]) => owner(manifest, p) === 'project').map(([, e]) => e.hash));
  for (const { example } of manifest.examples) {
    const entry = sourceTree.get(example);
    if (!entry) throw new Error(`Missing tracked example ${example}; run init, sanitize and commit it`);
    if (projectHashes.has(entry.hash)) throw new Error(`Example ${example} matches project-owned content; sanitize before pushing`);
  }
}

export function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const { command, options } = parseArgs([...argv]);
  const root = git(cwd, 'rev-parse', '--show-toplevel').toString().trim();
  if (path.resolve(cwd) !== path.resolve(root)) throw new Error('Run from the repository root');
  const manifest = parseManifest(readFileSync(path.join(root, manifestName), 'utf8'));
  if (command === 'init') {
    remote(root, options['--url'] || process.env.TEMPLATE_REMOTE_URL);
    bootstrap(root, manifest);
    return;
  }
  trackedClean(root);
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
    const changes = prepareChanges(root, tree(root, baseRef), tree(root, 'HEAD'), tree(root, remoteRef), [...manifests, baseManifest], 'pull');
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
  checkExamples(root, source, manifest);
  const changes = prepareChanges(root, destination, destination, source, manifests, 'push');
  run('git', ['worktree', 'add', '-b', branch, worktree, remoteRef], { cwd: root });
  applyChanges(worktree, changes);
  bootstrap(worktree, manifest, true);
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
  try { main(); } catch (error) { console.error(`template-sync: ${error.message}`); process.exitCode = 1; }
}
