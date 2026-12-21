#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { createInterface } from 'node:readline/promises';
import { StringDecoder } from 'node:string_decoder';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const manifestName = 'template.manifest.json';
const projectManifestName = 'project.manifest.json';

/**
 * Git & Tree Helpers
 * Run local commands and inspect Git state without a shell. Git failures are
 * surfaced to callers; helpers that probe optional state use gitTry instead.
 */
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

/**
 * Ownership Resolution
 * Project-manifest rules take precedence; within the template manifest, exact
 * rules and examples precede directory prefixes, with project winning ties.
 */
function matchesPrefix(prefix, name) {
  const parts = prefix.slice(0, -1).split('/');
  const nameParts = name.split('/');
  return nameParts.length > parts.length && parts.every((part, index) =>
    part === '*' ? Boolean(nameParts[index]) : part === nameParts[index]);
}

function prefixSpecificity(prefix) {
  const parts = prefix.slice(0, -1).split('/');
  return [parts.length, parts.filter(part => part !== '*').length];
}

export function owner(manifest, name) {
  if ((manifest.projectOverrides?.projectPaths ?? []).includes(name) ||
      (manifest.projectOverrides?.projectPrefixes ?? []).some(prefix => matchesPrefix(prefix, name))) return 'project';
  if (name === projectManifestName) return 'project';
  if (manifest.examples.some(item => item.example === name)) return 'template';
  if (manifest.templatePaths.includes(name)) return 'template';
  if (manifest.projectPaths.includes(name)) return 'project';
  let best = [0, 0];
  let prefixOwner;
  for (const [ownership, prefixes] of [['template', manifest.templatePrefixes], ['project', manifest.projectPrefixes]]) {
    for (const prefix of prefixes) {
      if (!matchesPrefix(prefix, name)) continue;
      const score = prefixSpecificity(prefix);
      if (score[0] > best[0] || (score[0] === best[0] && score[1] >= best[1])) {
        best = score;
        prefixOwner = ownership;
      }
    }
  }
  if (prefixOwner) return prefixOwner;
  const base = name.split('/').at(-1);
  if (manifest.projectBasenamePrefixes.some(prefix => base.startsWith(prefix))) return 'project';
  return manifest.defaultOwner;
}

/**
 * Manifest Validation
 * Validate paths and the two manifest formats before using their rules. Paths
 * must be repository-relative Git paths; bootstrap entries contain text only.
 */
const validRelativePath = candidatePath => typeof candidatePath === 'string' && candidatePath.length > 0 && !candidatePath.startsWith('/') &&
  !candidatePath.includes('\\') && !candidatePath.split('/').some(part => part === '..' || part === '.');
const validPath = candidatePath => validRelativePath(candidatePath) && !candidatePath.includes('*');
const validPrefix = candidatePrefix => validRelativePath(candidatePrefix) && candidatePrefix.endsWith('/') &&
  candidatePrefix.slice(0, -1).split('/').every(part => part.length > 0 && (!part.includes('*') || part === '*'));
const validOptionalList = (value, validate) => value === undefined ||
  Array.isArray(value) && value.every(validate) && new Set(value).size === value.length;
const validBootstrap = entry => entry && Object.keys(entry).every(key => ['path', 'content'].includes(key)) &&
  validPath(entry.path) && typeof entry.content === 'string';
const remoteUrlPattern = /^(?!-)(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:[^\s/@]+@)?(?:\[(?=[0-9A-Fa-f:.]*:)[0-9A-Fa-f:.]+\]|[^\s/\[\]:]+)(?::[0-9]+)?(?:\/[^\s]*)?|(?:[^\s@/:]+@)?[^\s/:]+:(?!\/\/)[^\s]+|\/[^\s]*|[A-Za-z]:[\\/][^\s]*)$/;

function validRemoteUrl(value) {
  if (typeof value !== 'string' || !remoteUrlPattern.test(value)) return false;
  try {
    normalizedRemoteUrl(value);
    return true;
  } catch {
    return false;
  }
}

export function parseManifest(data) {
  const manifest = JSON.parse(data);
  const keys = ['$schema', 'version', 'defaultOwner', 'siteConfigPath', 'templateUrl', 'templateReadme', 'templatePaths', 'templatePrefixes',
    'projectPaths', 'projectPrefixes', 'projectBasenamePrefixes', 'examples', 'bootstrapFiles', 'features',
    'skipChecksPaths', 'skipChecksPrefixes'];
  if (manifest.version !== 1 || !['template', 'project'].includes(manifest.defaultOwner) ||
      Object.keys(manifest).some(key => !keys.includes(key)) || (manifest.$schema !== undefined && typeof manifest.$schema !== 'string') ||
      !['templatePaths', 'templatePrefixes', 'projectPaths', 'projectPrefixes', 'projectBasenamePrefixes', 'examples', 'bootstrapFiles'].every(key => Array.isArray(manifest[key]))) {
    throw new Error('Unsupported or invalid template manifest');
  }
  if ((manifest.templateUrl !== undefined && !validRemoteUrl(manifest.templateUrl)) ||
      (manifest.siteConfigPath !== undefined && !validPath(manifest.siteConfigPath)) ||
      (manifest.templateReadme !== undefined && (!validPath(manifest.templateReadme) || manifest.templateReadme.includes('/') || manifest.templateReadme.toLowerCase() === 'readme.md')) ||
      !manifest.templatePaths.every(validPath) || !manifest.templatePrefixes.every(validPrefix) ||
      !manifest.projectPaths.every(validPath) || !manifest.projectPrefixes.every(validPrefix) ||
      !validOptionalList(manifest.skipChecksPaths, validPath) || !validOptionalList(manifest.skipChecksPrefixes, validPrefix) ||
      !manifest.projectBasenamePrefixes.every(prefix => typeof prefix === 'string' && prefix.length > 0 && !prefix.includes('/') && !prefix.includes('\\')) ||
      !manifest.examples.every(entry => entry && Object.keys(entry).every(key => ['source', 'example', 'feature', 'allowIdentical'].includes(key)) &&
        validPath(entry.source) && validPath(entry.example) && entry.source !== entry.example &&
        (entry.feature === undefined || typeof entry.feature === 'string' && entry.feature.length > 0) &&
        (entry.allowIdentical === undefined || typeof entry.allowIdentical === 'boolean')) ||
      !manifest.bootstrapFiles.every(validBootstrap) ||
      (manifest.features !== undefined && (!manifest.features || typeof manifest.features !== 'object' || Array.isArray(manifest.features) ||
        !Object.values(manifest.features).every(featureRules => featureRules && typeof featureRules === 'object' && !Array.isArray(featureRules) &&
          Object.keys(featureRules).every(key => ['paths', 'prefixes', 'inSiteConfig', 'default'].includes(key)) &&
          (featureRules.inSiteConfig === undefined || typeof featureRules.inSiteConfig === 'boolean') &&
          (featureRules.default === undefined || typeof featureRules.default === 'boolean') &&
          (featureRules.paths === undefined || Array.isArray(featureRules.paths) && featureRules.paths.every(validPath)) &&
          (featureRules.prefixes === undefined || Array.isArray(featureRules.prefixes) && featureRules.prefixes.every(validPrefix)))))) {
    throw new Error('Invalid paths in template manifest');
  }
  return manifest;
}

export function mergeProjectManifest(manifest, data) {
  if (data === undefined) return manifest;
  const project = JSON.parse(data);
  if (!project || typeof project !== 'object' || Array.isArray(project) ||
      Object.keys(project).some(key => !['$schema', 'projectPaths', 'projectPrefixes', 'bootstrapFiles', 'skipChecksPaths', 'skipChecksPrefixes'].includes(key)) ||
      (project.$schema !== undefined && typeof project.$schema !== 'string') ||
      !Array.isArray(project.projectPaths) || !project.projectPaths.every(validPath) ||
      !Array.isArray(project.projectPrefixes) || !project.projectPrefixes.every(validPrefix) ||
      !validOptionalList(project.skipChecksPaths, validPath) || !validOptionalList(project.skipChecksPrefixes, validPrefix) ||
      !Array.isArray(project.bootstrapFiles) || !project.bootstrapFiles.every(validBootstrap)) {
    throw new Error('Invalid project manifest');
  }
  return {
    ...manifest,
    projectOverrides: { projectPaths: project.projectPaths, projectPrefixes: project.projectPrefixes },
    skipChecksPaths: [...(manifest.skipChecksPaths ?? []), ...(project.skipChecksPaths ?? [])],
    skipChecksPrefixes: [...(manifest.skipChecksPrefixes ?? []), ...(project.skipChecksPrefixes ?? [])],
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
    ((rules.paths ?? []).includes(name) || (rules.prefixes ?? []).some(prefix => matchesPrefix(prefix, name)) ||
      manifest.examples.some(item => item.feature === feature && (item.source === name || item.example === name)))));
}

async function loadFeatures(cwd, manifest, includeInfrastructureDefaults = false) {
  const siteFeatures = Object.keys(manifest.features ?? {}).filter(name => manifest.features[name].inSiteConfig !== false);
  const infrastructureFeatures = Object.fromEntries(Object.entries(manifest.features ?? {})
    .filter(([, rules]) => includeInfrastructureDefaults && rules.inSiteConfig === false)
    .map(([name, rules]) => [name, rules.default ?? true]));
  if (!siteFeatures.length) return Object.keys(infrastructureFeatures).length ? infrastructureFeatures : undefined;
  if (!manifest.siteConfigPath) return Object.keys(infrastructureFeatures).length ? infrastructureFeatures : undefined;
  const config = safePath(cwd, manifest.siteConfigPath);
  if (!existsSync(config)) return Object.keys(infrastructureFeatures).length ? infrastructureFeatures : undefined;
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
    const url = pathToFileURL(config);
    url.searchParams.set('load', randomUUID());
    const { siteConfig } = await import(url.href);
    if (!siteConfig?.features || typeof siteConfig.features !== 'object' || Array.isArray(siteConfig.features) ||
        Object.values(siteConfig.features).some(value => typeof value !== 'boolean')) {
      throw new Error(`Invalid siteConfig.features in ${manifest.siteConfigPath}`);
    }
    const configuredFeatures = Object.fromEntries(Object.entries(siteConfig.features)
      .filter(([name]) => manifest.features?.[name]?.inSiteConfig !== false));
    return { ...configuredFeatures, ...infrastructureFeatures };
  } finally {
    hooks.deregister();
  }
}

/**
 * Git & Tree Helpers
 * Read immutable Git trees and validate repository state used by synchronization.
 * Returned maps are keyed by repository-relative paths and contain blob metadata.
 */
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

function same(leftEntry, rightEntry) {
  return (!leftEntry && !rightEntry) || Boolean(leftEntry && rightEntry &&
    leftEntry.mode === rightEntry.mode && leftEntry.hash === rightEntry.hash && leftEntry.type === rightEntry.type);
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

function validBranch(cwd, branch) {
  if (!branch || branch.startsWith('-') || gitTry(cwd, 'check-ref-format', '--branch', branch).status !== 0) {
    throw new Error('Provide a valid --branch');
  }
}

function localBranchExists(cwd, branch) {
  return gitTry(cwd, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`).status === 0;
}

function remoteBranchExists(cwd, branch) {
  return Boolean(run('git', ['ls-remote', '--heads', 'template', `refs/heads/${branch}`], { cwd, quiet: true }).toString().trim());
}

function branchExists(cwd, branch, command) {
  return localBranchExists(cwd, branch) || (command === 'push' && remoteBranchExists(cwd, branch));
}

function defaultBranchBase(command, now = new Date()) {
  return `template-${command}-${now.toISOString().slice(0, 10)}`;
}

function resolveDefaultBranch(cwd, command, now = new Date()) {
  const base = defaultBranchBase(command, now);
  let suffix = 1;
  let candidate = base;
  while (branchExists(cwd, candidate, command)) {
    suffix++;
    candidate = `${base}-${suffix}`;
  }
  return candidate;
}

function safeBranch(cwd, branch) {
  validBranch(cwd, branch);
  if (localBranchExists(cwd, branch)) throw new Error(`Branch already exists: ${branch}`);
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

function formatTemplateRepoSetupHint(url) {
  return `This checkout's origin matches the template repository. Neither automatically adding a template remote nor running init is allowed here.
Do not modify the shared template checkout used for template:push; use a fresh clone for a new project.
Preserve the common Git history (merge-base):
1. Clone into a new folder (unless already in a dedicated clone):
   git clone ${url} <new-project>
   cd <new-project>
2. Rename the template remote:
   git remote rename origin template
3. Create an empty GitHub repository (no README, .gitignore, or license) and set origin:
   gh repo create <owner>/<new-project> --private --source=. --remote=origin --push
   Use --public instead of --private if desired. Or, after creating the empty repository manually:
   git remote add origin <new-repo-url>
   git push -u origin main
4. Initialize the project:
   npm run template:init
   Optionally add -- --features ... and/or -- --no-examples.`;
}

function originMatches(cwd, url) {
  const origin = gitTry(cwd, 'remote', 'get-url', '--all', 'origin');
  if (origin.status !== 0) return false;
  let expected;
  try {
    expected = normalizedRemoteUrl(url);
  } catch {
    return false;
  }
  return origin.stdout.split(/\r?\n/).filter(Boolean).some(value => {
    try {
      return normalizedRemoteUrl(value) === expected;
    } catch {
      return false;
    }
  });
}

const missingTemplateRemote = 'No template remote; run git remote add template <url>. Use init only to set up a brand-new project from the template.';

function ensureTemplateRemote(cwd, manifest) {
  if (gitTry(cwd, 'remote', 'get-url', 'template').status === 0) return;
  if (!manifest.templateUrl) throw new Error(missingTemplateRemote);
  if (originMatches(cwd, manifest.templateUrl)) throw new Error(formatTemplateRepoSetupHint(manifest.templateUrl));
  git(cwd, 'remote', 'add', 'template', manifest.templateUrl);
  console.log(`Added template remote: ${manifest.templateUrl}`);
}

function fetchTemplate(cwd) {
  if (gitTry(cwd, 'remote', 'get-url', 'template').status !== 0) throw new Error(missingTemplateRemote);
  run('git', ['fetch', '--no-tags', 'template', '+refs/heads/main:refs/remotes/template/main'], { cwd });
}

function assertRegular(name, entry) {
  if (entry && (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode))) {
    throw new Error(`Unsupported symlink, submodule or file mode: ${name}`);
  }
}

/**
 * Three-Way Diff & Conflict Detection
 * Compare the merge-base, local and incoming trees. Pulls reject overlapping
 * edits; pushes copy only paths owned by the template in every relevant manifest.
 */
function prepareChanges(cwd, baseTree, currentTree, incomingTree, manifests, mode, features, mappedReadme, adoptReadme = false) {
  const names = new Set([...baseTree.keys(), ...currentTree.keys(), ...incomingTree.keys()]);
  const changes = new Map();
  const conflicts = [];
  for (const name of [...names].sort()) {
    if (mappedReadme && (name === 'README.md' || name === mappedReadme)) continue;
    const featurePath = manifests.some(manifest => Object.entries(manifest.features ?? {}).some(([feature, rules]) =>
      (rules.paths ?? []).includes(name) || (rules.prefixes ?? []).some(prefix => matchesPrefix(prefix, name)) ||
      manifest.examples.some(item => item.feature === feature && item.example === name)));
    const currentOwners = mode === 'pull' ? manifests.slice(0, 2) : manifests;
    if (!currentOwners.every(manifest => owner(manifest, name) === 'template') ||
        (!featurePath && !manifests.every(manifest => owner(manifest, name) === 'template'))) continue;
    const baseEntry = baseTree.get(name);
    const currentEntry = currentTree.get(name);
    const incomingEntry = incomingTree.get(name);
    assertRegular(name, baseEntry); assertRegular(name, currentEntry); assertRegular(name, incomingEntry);
    if (featureDisabled(manifests, features, name)) {
      if (mode === 'push' || !currentEntry) continue;
      if (!same(baseEntry, currentEntry)) { conflicts.push(name); continue; }
      changes.set(name, undefined);
      continue;
    }
    if (mode === 'pull') {
      if (featurePath && !currentEntry && incomingEntry) { changes.set(name, incomingEntry); continue; }
      if (same(baseEntry, incomingEntry) || same(currentEntry, incomingEntry)) continue;
      if (!same(baseEntry, currentEntry)) { conflicts.push(name); continue; }
    } else if (same(currentEntry, incomingEntry)) continue;
    changes.set(name, incomingEntry);
  }
  if (mappedReadme) {
    const baseReadme = baseTree.get('README.md');
    const currentReadme = currentTree.get(mode === 'pull' ? mappedReadme : 'README.md');
    const incomingReadme = incomingTree.get(mode === 'pull' ? 'README.md' : mappedReadme);
    assertRegular('README.md', baseReadme);
    assertRegular(mode === 'pull' ? mappedReadme : 'README.md', currentReadme);
    assertRegular(mode === 'pull' ? 'README.md' : mappedReadme, incomingReadme);
    if (mode === 'pull') {
      if (adoptReadme && !currentReadme && incomingReadme) {
        changes.set(mappedReadme, incomingReadme);
      } else if (!same(baseReadme, incomingReadme) && !same(currentReadme, incomingReadme)) {
        if (!same(baseReadme, currentReadme)) conflicts.push(mappedReadme);
        else changes.set(mappedReadme, incomingReadme);
      }
    } else {
      if (!incomingReadme) throw new Error(`Missing tracked template README: ${mappedReadme}; run init and commit it`);
      if (!same(currentReadme, incomingReadme)) changes.set('README.md', incomingReadme);
      const duplicate = currentTree.get(mappedReadme);
      assertRegular(mappedReadme, duplicate);
      if (duplicate) changes.set(mappedReadme, undefined);
    }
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

/**
 * Bootstrap & Examples
 * Copy a missing side of each configured project/example pair and create
 * project-owned defaults. Existing files are never overwritten.
 */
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

function selectFeatures(cwd, manifest, features, spec, without) {
  const definitions = manifest.features ?? {};
  const known = Object.keys(definitions);
  const siteFeatures = known.filter(name => definitions[name].inSiteConfig !== false);
  const requested = spec === undefined ? undefined : spec === 'all' ? known : spec === 'none' ? [] : spec.split(',');
  const excluded = without ? without.split(',') : [];
  const invalid = [...(requested ?? []), ...excluded].filter(name => !name || !known.includes(name));
  if (invalid.length) {
    throw new Error(`Unknown feature in --features/--without-features: ${invalid.join(', ')}`);
  }
  if (features && Object.keys(features).some(name => !Object.hasOwn(definitions, name))) {
    throw new Error('siteConfig.features and template manifest features do not match');
  }
  const selected = { ...(features ?? {}) };
  for (const name of known) {
    if (definitions[name].inSiteConfig === false) selected[name] = definitions[name].default ?? true;
    else if (!Object.hasOwn(selected, name)) selected[name] = definitions[name].default ?? true;
    if (requested) selected[name] = requested.includes(name);
  }
  for (const name of excluded) selected[name] = false;

  if (!siteFeatures.length) return selected;
  if (!requested && excluded.every(name => definitions[name].inSiteConfig === false)) return selected;
  if (!features || !manifest.siteConfigPath || !existsSync(safePath(cwd, manifest.siteConfigPath))) {
    if (requested?.some(name => siteFeatures.includes(name)) || excluded.some(name => siteFeatures.includes(name))) {
      throw new Error('--features/--without-features requires siteConfig.features');
    }
    return selected;
  }
  const target = safePath(cwd, manifest.siteConfigPath);
  const text = readFileSync(target, 'utf8');
  const matches = [...text.matchAll(/\bfeatures\s*:\s*\{([^{}]*)\}/g)];
  if (matches.length !== 1) throw new Error('Expected one literal features object in site config');
  const match = matches[0];
  const body = match[1];
  const start = match.index + match[0].indexOf('{') + 1;
  const trivia = /(?:\s|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)*/y;
  const property = /([A-Za-z_$][\w$]*)\s*:\s*(true|false)\b/y;
  const changes = [];
  const seen = new Set();
  let pos = 0, lastValueEnd = 0, lastComma = true;
  while (pos < body.length) {
    trivia.lastIndex = pos;
    trivia.exec(body);
    pos = trivia.lastIndex;
    if (pos === body.length) break;
    property.lastIndex = pos;
    const item = property.exec(body);
    if (!item || !Object.hasOwn(definitions, item[1]) || seen.has(item[1])) {
      throw new Error('Feature selection requires unique boolean literal properties in siteConfig.features');
    }
    seen.add(item[1]);
    lastValueEnd = property.lastIndex;
    const valueStart = lastValueEnd - item[2].length;
    if (definitions[item[1]].inSiteConfig !== false) {
      let value = item[2];
      if (requested) value = String(requested.includes(item[1]));
      if (excluded.includes(item[1])) value = 'false';
      if (value !== item[2]) changes.push({ start: start + valueStart, end: start + lastValueEnd, value });
    }
    trivia.lastIndex = lastValueEnd;
    trivia.exec(body);
    pos = trivia.lastIndex;
    lastComma = body[pos] === ',';
    if (lastComma) pos++;
    else if (pos !== body.length) throw new Error('Invalid features object in site config');
  }
  const missing = siteFeatures.filter(name => !seen.has(name));
  if (missing.length) {
    const needsComma = seen.size && !lastComma;
    if (needsComma && lastValueEnd !== body.length) {
      changes.push({ start: start + lastValueEnd, end: start + lastValueEnd, value: ',' });
    }
    const closingIndent = /(?:^|\n)([ \t]*)$/.exec(text.slice(0, start + body.length))?.[1] ?? '';
    changes.push({ start: start + body.length, end: start + body.length,
      value: `${needsComma && lastValueEnd === body.length ? ',' : ''}\n${missing.map(name => `${closingIndent}  ${name}: ${selected[name]},`).join('\n')}\n${closingIndent}` });
  }
  let updated = text;
  for (const change of changes.sort((left, right) => right.start - left.start)) {
    updated = updated.slice(0, change.start) + change.value + updated.slice(change.end);
  }
  if (updated !== text) writeFileSync(target, updated);
  return selected;
}

const showcaseDirectories = [
  'packages/admin/src/content/*/example-courses/',
  'packages/admin/src/content/*/example-posts/',
  'packages/admin/src/assets/images/example-showcase/',
  'packages/web/src/content/example-ai-solutions/',
];

/**
 * Bootstrap & Examples
 * Remove only template-owned showcase and disabled-feature content selected
 * during initialization; project extensions inside those trees are preserved.
 */
function removeTemplateContent(cwd, manifest, name, preserve = [], plan, explicit) {
  const normalized = name.replace(/\/$/, '');
  if (preserve.includes(normalized)) return;
  const target = safePath(cwd, normalized);
  if (!existsSync(target)) return;
  const stat = lstatSync(target);
  if (stat.isDirectory()) {
    for (const entry of readdirSync(target)) removeTemplateContent(cwd, manifest, `${normalized}/${entry}`, preserve, plan, explicit);
    if (!plan && !readdirSync(target).length) rmdirSync(target);
  } else if (stat.isFile() && owner(manifest, normalized) === 'template') {
    if (plan) {
      const previous = plan.get(normalized);
      if (!previous || previous.action !== 'remove') {
        plan.set(normalized, { action: 'remove', explicit: explicit && (previous?.explicit ?? true) });
      }
    } else {
      unlinkSync(target);
      console.log(`Removed ${normalized}.`);
    }
  } else if (!stat.isFile()) {
    throw new Error(`Unsupported file in feature path: ${normalized}`);
  }
}

function expandPrefix(cwd, prefix) {
  let paths = [''];
  for (const part of prefix.replace(/\/$/, '').split('/')) {
    paths = paths.flatMap(parent => {
      if (part !== '*') return [parent ? `${parent}/${part}` : part];
      const dir = parent ? safePath(cwd, parent) : cwd;
      if (!existsSync(dir)) return [];
      if (!lstatSync(dir).isDirectory()) throw new Error(`Unsupported directory in feature prefix: ${parent}`);
      return readdirSync(dir).filter(entry => lstatSync(safePath(cwd, parent ? `${parent}/${entry}` : entry)).isDirectory())
        .map(entry => parent ? `${parent}/${entry}` : entry);
    });
  }
  return paths;
}

function pruneInitContent(cwd, manifest, features, noExamples, plan, options = {}) {
  for (const [feature, rules] of Object.entries(manifest.features ?? {})) {
    if (features?.[feature] !== false) continue;
    const explicit = options['--features'] !== undefined ||
      (options['--without-features'] ?? '').split(',').map(name => name.trim()).includes(feature);
    for (const name of rules.paths ?? []) removeTemplateContent(cwd, manifest, name, [], plan, explicit);
    for (const prefix of rules.prefixes ?? []) {
      for (const name of expandPrefix(cwd, prefix)) removeTemplateContent(cwd, manifest, name, [], plan, explicit);
    }
    for (const item of manifest.examples.filter(example => example.feature === feature)) {
      const source = safePath(cwd, item.source);
      if (!existsSync(source) || plan?.get(item.source)?.action === 'remove') continue;
      if (!lstatSync(source).isFile()) throw new Error(`Unsupported feature example source: ${item.source}`);
      if (item.source.endsWith('.csv')) {
        const header = readFileSync(source, 'utf8').split(/\r?\n/, 1)[0];
        if (plan) {
          if (readFileSync(source, 'utf8') !== `${header}\n` && !plan.has(item.source)) {
            plan.set(item.source, { action: 'reset', explicit });
          }
        } else {
          writeFileSync(source, `${header}\n`);
          console.log(`Reset ${item.source} to its header.`);
        }
      } else {
        if (plan) {
          if (!plan.has(item.source)) plan.set(item.source, { action: 'remove', explicit });
        } else {
          unlinkSync(source);
          console.log(`Removed ${item.source}.`);
        }
      }
    }
  }
  if (noExamples) {
    const preserve = manifest.examples
      .filter(item => item.feature && features?.[item.feature] !== false)
      .flatMap(item => [item.source, item.example]);
    for (const prefix of showcaseDirectories) {
      for (const name of expandPrefix(cwd, prefix)) removeTemplateContent(cwd, manifest, name, preserve, plan, true);
    }
  }
}

function implicitPruningIsUnsafe(cwd, manifest, features, plan) {
  const sourcePaths = new Set(manifest.examples.filter(item => item.feature && features?.[item.feature] === false)
    .map(item => item.source));
  const ref = gitTry(cwd, 'rev-parse', '--verify', 'refs/remotes/template/main');
  const upstream = ref.status === 0 ? tree(cwd, ref.stdout.trim()) : new Map();
  return [...plan].some(([name, item]) => {
    if (item.explicit) return false;
    if (sourcePaths.has(name)) return true;
    const entry = upstream.get(name);
    return !entry || entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) ||
      !readFileSync(safePath(cwd, name)).equals(git(cwd, 'cat-file', 'blob', entry.hash));
  });
}

/**
 * CLI & Interactive Wizard
 * Parse the supported command options and provide a guided alternative using
 * only Node's built-in readline API. Wizard defaults mirror non-interactive use.
 */
const usage = 'Usage: init [--url URL] [--features all|none|KEYS] [--without-features KEYS] [--no-examples] | pull [-y|--yes] [--branch NAME] [--no-apply] [--no-push-origin] | push [-y|--yes] [-m|--message TEXT] [--include PATHS] [--skip-checks|--no-skip-checks] [--template-dir PATH] [--branch NAME] [--worktree PATH] [--no-publish] [--no-merge-template] [--no-push-origin] [--keep-worktree] | sync-base';

export function parseArgs(args) {
  const command = args.shift();
  const options = {};
  const knownOptions = new Set([
    '-m', '-y', '--url', '--branch', '--worktree', '--template-dir', '--features',
    '--without-features', '--message', '--no-examples', '--yes', '--no-apply',
    '--no-publish', '--no-merge-template', '--no-push-origin', '--keep-worktree', '--include', '--skip-checks', '--no-skip-checks',
  ]);
  while (args.length) {
    const argument = args.shift();
    const key = argument === '-m' ? '--message' : argument === '-y' ? '--yes' : argument;
    if (['--no-examples', '--yes', '--no-apply', '--no-publish', '--no-merge-template', '--no-push-origin', '--keep-worktree', '--skip-checks', '--no-skip-checks'].includes(key)) {
      if (options[key]) throw new Error(`Invalid option: ${key}`);
      options[key] = true;
      continue;
    }
    if (!['--url', '--branch', '--worktree', '--template-dir', '--features', '--without-features', '--message', '--include'].includes(key) ||
        !args.length || (key !== '--message' && args[0].startsWith('-')) ||
        (key === '--message' && (knownOptions.has(args[0]) || args[0].startsWith('--'))) ||
        (key !== '--include' && options[key] !== undefined) || !args[0].trim()) {
      throw new Error(`Invalid option: ${argument}`);
    }
    const value = args.shift();
    if (key === '--include') {
      const paths = value.split(',').map(name => name.trim());
      if (paths.some(name => !validPath(name) || name.split('/').some(part => !part || part.toLowerCase() === '.git') ||
          /^[A-Za-z]:/.test(name) || /[\x00-\x1f\x7f]/.test(name))) {
        throw new Error(`Invalid --include path: ${value}`);
      }
      options[key] = [...new Set([...(options[key] ?? []), ...paths])];
    } else options[key] = value;
  }
  const allowed = {
    init: ['--url', '--features', '--without-features', '--no-examples'],
    pull: ['--branch', '--yes', '--no-apply', '--no-push-origin'],
    push: ['--branch', '--worktree', '--template-dir', '--message', '--yes', '--no-publish', '--no-merge-template', '--no-push-origin', '--keep-worktree', '--include', '--skip-checks', '--no-skip-checks'],
    'sync-base': [],
  };
  if (!allowed[command] || Object.keys(options).some(option => !allowed[command].includes(option))) throw new Error(usage);
  if (options['--template-dir'] !== undefined && (options['--no-publish'] || options['--no-merge-template'])) {
    throw new Error('--template-dir cannot be combined with --no-publish or --no-merge-template');
  }
  if (options['--no-publish'] && options['--no-merge-template']) {
    throw new Error('--no-publish cannot be combined with --no-merge-template');
  }
  if (options['--skip-checks'] && options['--no-skip-checks']) {
    throw new Error('--skip-checks cannot be combined with --no-skip-checks');
  }
  return { command, options };
}

function templateCommitMessage(cwd, remoteRef, manifests, features, mappedReadme, includePaths) {
  const base = gitTry(cwd, 'merge-base', 'HEAD', remoteRef);
  if (base.status !== 0) {
    if (base.status === 1) return 'Sync template changes';
    throw new Error(`Cannot determine merge-base: ${base.error?.message || base.stderr.trim()}`);
  }
  const commits = git(cwd, 'rev-list', '--first-parent', `${base.stdout.trim()}..HEAD`).toString().trim().split('\n').filter(Boolean);
  const relevantCommits = [];
  for (const commit of commits) {
    const parent = gitTry(cwd, 'rev-parse', '--verify', `${commit}^1`);
    if (parent.status !== 0) break;
    const baseAncestor = gitTry(cwd, 'merge-base', '--is-ancestor', base.stdout.trim(), parent.stdout.trim());
    if (baseAncestor.status === 1) break;
    if (baseAncestor.status !== 0) {
      throw new Error(`Cannot determine commit history: ${baseAncestor.error?.message || baseAncestor.stderr.trim()}`);
    }
    relevantCommits.push(commit);
  }
  relevantCommits.reverse();
  const subjects = new Set();
  const firstCommit = relevantCommits[0];
  if (!firstCommit) return 'Sync template changes';
  const firstParent = git(cwd, 'rev-parse', '--verify', `${firstCommit}^1`).toString().trim();
  const subjectCommits = git(cwd, 'rev-list', '--reverse', '--no-merges', `${firstParent}..HEAD`).toString().trim().split('\n').filter(Boolean);
  for (const commit of subjectCommits) {
    const names = git(cwd, 'diff-tree', '--root', '-m', '--first-parent', '--no-commit-id', '--no-renames', '--name-only', '-r', '-z', commit).toString().split('\0').filter(Boolean);
    if (names.some(name => includePaths.has(name) || (name === mappedReadme || (!mappedReadme || name !== 'README.md') &&
        manifests.every(manifest => owner(manifest, name) === 'template')) &&
        !featureDisabled(manifests, features, name))) {
      subjects.add(git(cwd, 'show', '-s', '--format=%s', commit).toString().trim());
    }
  }
  if (!subjects.size) return 'Sync template changes';
  return subjects.size === 1 ? [...subjects][0] : `Sync template changes\n\n${[...subjects].map(subject => `- ${subject}`).join('\n')}`;
}

function addIncludedChanges(base, source, destination, changes, includePaths, mappedReadme) {
  for (const name of includePaths) {
    if (mappedReadme && name === 'README.md') {
      throw new Error(`Cannot include README.md while it is mapped from ${mappedReadme}`);
    }
    if (name === mappedReadme) continue;
    const previous = base.get(name), current = source.get(name), upstream = destination.get(name);
    if (!previous && !current && !upstream) throw new Error(`Unsupported --include path (not a tracked file): ${name}`);
    assertRegular(name, previous); assertRegular(name, current); assertRegular(name, upstream);
    if (!same(current, upstream)) changes.set(name, current);
  }
}

function checkPushUpstream(base, source, destination, manifests, features, mappedReadme, includePaths) {
  const differences = [];
  for (const upstreamName of new Set([...base.keys(), ...destination.keys()])) {
    const name = mappedReadme && upstreamName === 'README.md' ? mappedReadme : upstreamName;
    if (mappedReadme && upstreamName === mappedReadme) continue;
    const included = includePaths.has(name);
    if (!included && !(upstreamName === 'README.md' && mappedReadme) &&
        (!manifests.every(manifest => owner(manifest, name) === 'template') || featureDisabled(manifests, features, name))) continue;
    const previous = base.get(upstreamName), upstream = destination.get(upstreamName), current = source.get(name);
    assertRegular(upstreamName, previous); assertRegular(upstreamName, upstream); assertRegular(name, current);
    if (!same(previous, upstream) && !same(current, upstream)) differences.push(name);
  }
  if (differences.length) {
    throw new Error(`Unpulled template/main changes differ from HEAD:\n${[...new Set(differences)].sort().join('\n')}\nRun npm run template:pull first.`);
  }
}

function canSkipPushChecks(changes, manifest, mappedReadme) {
  const paths = manifest.skipChecksPaths ?? [];
  const prefixes = manifest.skipChecksPrefixes ?? [];
  const allowed = name => paths.includes(name) || prefixes.some(prefix => matchesPrefix(prefix, name));
  return changes.size > 0 && [...changes.keys()].every(name =>
    allowed(name) && (!(mappedReadme && (name === 'README.md' || name === mappedReadme)) ||
      allowed(name === 'README.md' ? mappedReadme : 'README.md')));
}

function verifySyncBase(baseTree, currentTree, upstreamTree, manifests, features, mappedReadme) {
  const differences = [];
  for (const name of new Set([...currentTree.keys(), ...upstreamTree.keys()])) {
    if (mappedReadme && (name === 'README.md' || name === mappedReadme)) continue;
    if (!manifests.every(manifest => owner(manifest, name) === 'template') || featureDisabled(manifests, features, name)) continue;
    const current = currentTree.get(name), upstream = upstreamTree.get(name);
    assertRegular(name, current); assertRegular(name, upstream);
    const base = baseTree.get(name);
    const showcase = showcaseDirectories.some(prefix => matchesPrefix(prefix, name));
    const registeredExample = manifests.some(manifest => manifest.examples.some(item => item.example === name));
    if (!current && base && showcase && !registeredExample && same(base, upstream)) continue;
    if (!same(current, upstream)) differences.push(name);
  }
  if (mappedReadme) {
    const current = currentTree.get(mappedReadme), upstream = upstreamTree.get('README.md');
    assertRegular(mappedReadme, current); assertRegular('README.md', upstream);
    if (!same(current, upstream)) differences.push(mappedReadme);
  }
  if (differences.length) throw new Error(`Template files differ from template/main; reconcile or pull before sync-base:\n${differences.sort().join('\n')}`);
}

function checkExamples(cwd, sourceTree, manifest, manifests, features, includePaths) {
  const projectEntry = sourceTree.get(projectManifestName);
  const project = projectEntry ? JSON.parse(readFileSync(safePath(cwd, projectManifestName), 'utf8')) : undefined;
  const emptyProject = project && !project.projectPaths.length && !project.projectPrefixes.length && !project.bootstrapFiles.length &&
    !(project.skipChecksPaths ?? []).length && !(project.skipChecksPrefixes ?? []).length;
  const projectEntries = [...sourceTree]
    .filter(([name]) => !(name === projectManifestName && emptyProject) && owner(manifest, name) === 'project');
  for (const { source, example, allowIdentical } of manifest.examples) {
    if (featureDisabled(manifests, features, source) || featureDisabled(manifests, features, example)) continue;
    if (!includePaths.has(example) && !manifests.every(item => owner(item, example) === 'template')) continue;
    const entry = sourceTree.get(example);
    if (!entry) throw new Error(`Missing tracked example ${example}; run init, sanitize and commit it`);
    if (allowIdentical !== true && projectEntries.some(([name, projectEntry]) => name !== example && projectEntry.hash === entry.hash)) {
      throw new Error(`Example ${example} matches project-owned content; sanitize before pushing`);
    }
  }
}

function promptWithDefault(readline, label, defaultValue = '') {
  const suffix = defaultValue ? ` [${defaultValue}]` : '';
  return readline.question(`${label}${suffix}: `).then(answer => answer.trim() || defaultValue);
}

async function promptYesNo(readline, label, defaultValue) {
  const defaultLabel = defaultValue ? 'Y/n' : 'y/N';
  while (true) {
    const answer = (await readline.question(`${label} (${defaultLabel}): `)).trim().toLowerCase();
    if (!answer) return defaultValue;
    if (['y', 'yes'].includes(answer)) return true;
    if (['n', 'no'].includes(answer)) return false;
  }
}

function interactiveStreams(input, output) {
  return Boolean(input?.isTTY && output?.isTTY);
}

async function askOne(input, output, label, defaultValue = '') {
  const readline = createInterface({ input, output });
  try {
    return await promptWithDefault(readline, label, defaultValue);
  } finally {
    readline.close();
  }
}

async function confirm(input, output, label, defaultValue = true, yes = false) {
  if (yes || !interactiveStreams(input, output)) return true;
  const readline = createInterface({ input, output });
  try {
    return await promptYesNo(readline, label, defaultValue);
  } finally {
    readline.close();
  }
}

function normalizedRemoteUrl(url) {
  let value = url.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  if (/^(?:[A-Za-z]:[\\/]|[\\/]{2}|\/)/.test(value)) value = pathToFileURL(path.resolve(value)).href;
  const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(value);
  if (scp && !value.includes('://')) value = `https://${scp[1]}/${scp[2]}`;
  try {
    const parsed = new URL(value);
    const pathname = parsed.pathname.replace(/\/+$/, '').replace(/\.git$/i, '');
    return `${parsed.host.toLowerCase()}${pathname}`.toLowerCase();
  } catch {
    throw new Error(`Invalid Git remote URL: ${url}`);
  }
}

function templateRepoName(url) {
  let value = url.trim().replace(/\/+$/, '');
  if (/^(?:[A-Za-z]:[\\/]|[\\/]{2}|\/)/.test(value)) value = path.basename(value.replace(/\.git$/i, ''));
  else {
    const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(value);
    if (scp && !value.includes('://')) value = `https://${scp[1]}/${scp[2]}`;
    try {
      value = path.posix.basename(new URL(value).pathname.replace(/\/+$/, '').replace(/\.git$/i, ''));
    } catch {
      throw new Error(`Cannot derive template repository name from URL: ${url}`);
    }
  }
  const name = value;
  if (!name || name === '.' || name === '..') throw new Error(`Cannot derive template repository name from URL: ${url}`);
  return name;
}

function remoteUrl(cwd, remoteName) {
  const result = gitTry(cwd, 'remote', 'get-url', remoteName);
  if (result.status !== 0) throw new Error(`Missing ${remoteName} remote`);
  return result.stdout.trim();
}

function validateTemplateCheckout(directory, expectedUrl) {
  if (!existsSync(directory) || !lstatSync(directory).isDirectory()) {
    throw new Error(`Template checkout does not exist: ${directory}`);
  }
  const checkout = gitTry(directory, 'rev-parse', '--show-toplevel');
  if (checkout.status !== 0) throw new Error(`Not a Git checkout: ${directory}`);
  const checkoutPath = path.resolve(checkout.stdout.trim());
  const directoryPath = path.resolve(directory);
  if ((process.platform === 'win32'
    ? checkoutPath.toLowerCase() !== directoryPath.toLowerCase()
    : checkoutPath !== directoryPath)) {
    throw new Error(`Not a Git checkout: ${directory}`);
  }
  const originResult = gitTry(directory, 'remote', 'get-url', '--all', 'origin');
  if (originResult.status !== 0) throw new Error(`Missing origin remote in template checkout: ${directory}`);
  const actualUrls = originResult.stdout.trim().split(/\r?\n/).filter(Boolean);
  if (actualUrls.length !== 1 || normalizedRemoteUrl(actualUrls[0]) !== normalizedRemoteUrl(expectedUrl)) {
    throw new Error(`Template checkout origin does not match the project's template remote.\nExpected: ${expectedUrl}\nActual: ${actualUrls.join(', ') || '(none)'}`);
  }
  return directory;
}

async function resolveTemplateCheckout(root, options, streams) {
  const expectedUrl = remoteUrl(root, 'template');
  if (options['--template-dir'] !== undefined) {
    const directory = path.resolve(root, options['--template-dir']);
    return validateTemplateCheckout(directory, expectedUrl);
  }
  const sibling = path.resolve(root, '..', templateRepoName(expectedUrl));
  if (existsSync(sibling)) {
    validateTemplateCheckout(sibling, expectedUrl);
    if (interactiveStreams(streams.input, streams.output) && !options['--yes']) {
      const readline = createInterface({ input: streams.input, output: streams.output });
      let accepted;
      try {
        accepted = await promptYesNo(readline, `Use template checkout at ${sibling}?`, true);
      } finally {
        readline.close();
      }
      if (!accepted) {
        const publishOnly = await confirm(streams.input, streams.output, 'Publish branch for a PR without merging locally?', true, false);
        if (publishOnly) return null;
        throw new Error('Template push cancelled.');
      }
    }
    return sibling;
  }
  if (!interactiveStreams(streams.input, streams.output)) {
    throw new Error(`Template checkout not found at ${sibling}; pass --template-dir <path> or use --no-merge-template.`);
  }
  while (true) {
    const entered = await askOne(streams.input, streams.output,
      'Template checkout path (empty publishes branch for a PR only)', '');
    if (!entered) return null;
    const directory = path.resolve(root, entered);
    try {
      return validateTemplateCheckout(directory, expectedUrl);
    } catch (error) {
      streams.output.write(`${error.message}\n`);
    }
  }
}

function preflightTemplateCheckout(directory) {
  trackedClean(directory);
  git(directory, 'fetch', 'origin', '--prune');
  if (gitTry(directory, 'show-ref', '--verify', '--quiet', 'refs/remotes/origin/main').status !== 0) {
    throw new Error('Template checkout has no origin/main');
  }
  if (localBranchExists(directory, 'main')) {
    const counts = git(directory, 'rev-list', '--left-right', '--count', 'main...origin/main').toString().trim().split(/\s+/).map(Number);
    if (counts[1] > 0 && counts[0] > 0) throw new Error('Template checkout main has diverged from origin/main; reconcile it first');
    if (counts[1] > 0) throw new Error('Template checkout main is behind origin/main; update it first');
    if (counts[0] > 0) throw new Error('Template checkout main is ahead of origin/main; publish or reconcile it first');
  }
}

function currentBranch(cwd) {
  const result = gitTry(cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD');
  if (result.status !== 0) throw new Error('Detached HEAD is not supported');
  return result.stdout.trim();
}

function preflightOriginPush(cwd, branch) {
  remoteUrl(cwd, 'origin');
  const upstream = gitTry(cwd, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', `${branch}@{upstream}`);
  if (upstream.status !== 0) throw new Error(`Branch ${branch} must track an upstream before pushing to origin`);
  git(cwd, 'fetch', 'origin');
  const counts = git(cwd, 'rev-list', '--left-right', '--count', `HEAD...${upstream.stdout.trim()}`).toString().trim().split(/\s+/).map(Number);
  if (counts[1] > 0) throw new Error(`Branch ${branch} is behind its upstream; update it before pushing to origin`);
}

async function deleteWorktree(root, worktree) {
  await rm(worktree, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  git(root, 'worktree', 'prune');
}

export function printPushRecovery(templateDir, branch, projectBranch, completed = {}) {
  const commands = [];
  if (!completed.templateBranchDeleted) {
    if (!completed.templateFetched) commands.push(`git -C "${templateDir}" fetch origin --prune`);
    if (!completed.templateMainCheckedOut) commands.push(`git -C "${templateDir}" switch main`);
    if (!completed.templateMainUpdated) commands.push(`git -C "${templateDir}" merge --ff-only origin/main`);
    if (!completed.templateBranchMerged) commands.push(`git -C "${templateDir}" merge --ff-only origin/${branch}`);
    if (!completed.templateMainPushed) commands.push(`git -C "${templateDir}" push origin main`);
    commands.push(`git -C "${templateDir}" push origin --delete ${branch}`);
  }
  if (!completed.syncBaseRecorded) commands.push('npm run template:sync-base');
  if (completed.templateBranchDeleted && completed.worktree && !completed.worktreeRemoved && !completed.worktreeKept) {
    commands.push(`git worktree remove --force "${completed.worktree}"`);
    commands.push(`If Git cannot remove the worktree (for example, due to Windows MAX_PATH), remove or detach "${completed.worktree}" manually, then run git worktree prune.`);
  }
  if (!completed.localPushBranchDeleted) commands.push(`git branch -D ${branch}`);
  if (completed.projectPushRequired !== false && !completed.projectBranchPushed) commands.push(`git push origin ${projectBranch}`);
  if (commands.length) {
    console.error(`Template branch ${branch} was published, but a later step failed. Complete only the remaining recovery steps; do not force-push or rebase:\n${commands.join('\n')}`);
  }
}

const ansiSequence = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-_])|\x9B[0-?]*[ -/]*[@-~]/g;

const synchronizedFrame = frame => `\x1B[?2026h${frame}\x1B[?2026l`;

function truncateColumns(text, columns) {
  return [...text].slice(0, columns).join('');
}

export async function runTransientTask(label, operation, {
  output = process.stdout,
  successLabel = label,
} = {}) {
  const start = Date.now();
  const tty = Boolean(output.isTTY && process.env.TERM !== 'dumb');
  let interval;
  let rendered = false;
  let cleaned = false;
  let previousFrame = '';
  const elapsed = () => `${((Date.now() - start) / 1000).toFixed(1)}s`;
  const paint = starting => {
    if (!tty || cleaned) return;
    const text = truncateColumns(`${label}... (${Math.floor((Date.now() - start) / 1000)}s)`, output.columns || 80);
    if (rendered && text === previousFrame) return;
    previousFrame = text;
    rendered = true;
    output.write(synchronizedFrame(`${starting ? '\x1B[?25l' : '\r'}${text}\x1B[K`));
  };
  const cleanup = result => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(interval);
    if (tty) {
      const clear = rendered ? '\r\x1B[K' : '';
      output.write(synchronizedFrame(`${clear}\x1B[?25h\x1B[0m${result}\n`));
    } else {
      output.write(`${result}\n`);
    }
  };

  if (tty) {
    paint(true);
    interval = setInterval(() => paint(false), 200);
    interval.unref?.();
  } else {
    output.write(`${label}...\n`);
  }

  try {
    const result = await operation();
    cleanup(`✓ ${successLabel} (${elapsed()})`);
    return result;
  } catch (error) {
    cleanup(`✗ ${label} (${elapsed()})`);
    throw error;
  }
}

export async function runTransientStep(label, command, args, {
  cwd,
  output = process.stdout,
  errorOutput = process.stderr,
  env = process.env,
} = {}) {
  const start = Date.now();
  const tty = Boolean(output.isTTY && process.env.TERM !== 'dumb');
  const colorPreview = tty && env.NO_COLOR === undefined;
  const captured = { stdout: [], stderr: [] };
  const preview = [];
  const streams = {
    stdout: { decoder: new StringDecoder('utf8'), currentLine: '', pendingCarriageReturn: false },
    stderr: { decoder: new StringDecoder('utf8'), currentLine: '', pendingCarriageReturn: false },
  };
  let renderedRows = 0;
  let previousFrame = '';
  let lastPaintAt = 0;
  let lastElapsedSecond = -1;
  let repaintTimer;
  let elapsedTimer;
  let child;
  let interrupted;
  const interruptHandlers = {};
  let cleaned = false;

  const elapsed = () => `${((Date.now() - start) / 1000).toFixed(1)}s`;
  const addPreviewLine = line => {
    const clean = line.replace(ansiSequence, '').trimEnd();
    if (!clean.trim()) return;
    preview.push(clean);
    if (preview.length > 5) preview.shift();
  };
  const visiblePreview = () => {
    const partials = Object.values(streams)
      .map(state => state.currentLine.replace(ansiSequence, '').trimEnd())
      .filter(line => line.trim());
    return [...preview, ...partials].slice(-5);
  };
  const removeInterruptHandlers = () => {
    for (const [signal, handler] of Object.entries(interruptHandlers)) {
      if (handler) process.removeListener(signal, handler);
    }
  };
  const cleanup = result => {
    if (cleaned) return;
    cleaned = true;
    clearTimeout(repaintTimer);
    clearInterval(elapsedTimer);
    removeInterruptHandlers();
    if (tty) {
      const rows = renderedRows ? `\x1B[${renderedRows}A\r` : '';
      const clearTail = renderedRows > 1 ? '\x1B[0J' : '';
      output.write(synchronizedFrame(`${rows}\x1B[?25h\x1B[0m${result}\x1B[K\n${clearTail}`));
    } else if (result) {
      output.write(`${result}\n`);
    }
    renderedRows = 0;
  };
  const paint = starting => {
    if (!tty) return;
    const header = truncateColumns(`Running ${label}... (${Math.floor((Date.now() - start) / 1000)}s)`, output.columns || 80);
    const width = Math.max(0, (output.columns || 80) - 4);
    const lines = visiblePreview().map(line => {
      const text = [...line.replace(ansiSequence, '').replace(/\t/g, '    ')].slice(0, width).join('');
      return `  ${colorPreview ? `\x1B[2m${text}\x1B[0m` : text}`;
    });
    const frameText = [header, ...lines].join('\n');
    if (!starting && frameText === previousFrame) return;
    previousFrame = frameText;
    const rows = renderedRows ? `\x1B[${renderedRows}A\r` : '';
    const body = [header, ...lines].map(line => `${line}\x1B[K\n`).join('');
    const erase = 1 + lines.length < renderedRows ? '\x1B[0J' : '';
    output.write(synchronizedFrame(`${starting ? '\x1B[?25l' : rows}${body}${erase}`));
    renderedRows = 1 + lines.length;
    lastPaintAt = Date.now();
  };
  const schedulePaint = () => {
    if (!tty || cleaned || interrupted || repaintTimer) return;
    const delay = Math.max(0, 50 - (Date.now() - lastPaintAt));
    if (delay === 0) {
      paint(false);
      return;
    }
    repaintTimer = setTimeout(() => {
      repaintTimer = undefined;
      paint(false);
    }, delay);
    repaintTimer.unref?.();
  };
  const consume = (stream, text) => {
    const state = streams[stream];
    for (const character of text) {
      if (character === '\n') {
        addPreviewLine(state.currentLine);
        state.currentLine = '';
        state.pendingCarriageReturn = false;
      } else {
        if (state.pendingCarriageReturn) state.currentLine = '';
        state.pendingCarriageReturn = character === '\r';
        if (character !== '\r') state.currentLine += character;
      }
    }
    schedulePaint();
  };

  if (tty) {
    paint(true);
    elapsedTimer = setInterval(() => {
      const second = Math.floor((Date.now() - start) / 1000);
      if (second !== lastElapsedSecond) {
        lastElapsedSecond = second;
        paint(false);
      }
    }, 200);
    elapsedTimer.unref?.();
  } else {
    output.write(`Running ${label}...\n`);
  }

  try {
    const result = await new Promise((resolve, reject) => {
      child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      child.stdout.on('data', chunk => {
        captured.stdout.push(Buffer.from(chunk));
        consume('stdout', streams.stdout.decoder.write(chunk));
      });
      child.stderr.on('data', chunk => {
        captured.stderr.push(Buffer.from(chunk));
        consume('stderr', streams.stderr.decoder.write(chunk));
      });
      child.once('error', reject);
      child.once('close', (code, signal) => {
        consume('stdout', streams.stdout.decoder.end());
        consume('stderr', streams.stderr.decoder.end());
        paint(false);
        resolve({ code, signal });
      });
      for (const signal of ['SIGINT', 'SIGTERM']) {
        interruptHandlers[signal] = () => {
          if (interrupted) return;
          interrupted = signal;
          child.kill(signal);
        };
        process.once(signal, interruptHandlers[signal]);
      }
    });
    for (const state of Object.values(streams)) {
      if (state.currentLine) addPreviewLine(state.currentLine);
    }
    if (interrupted) throw new Error(`Interrupted by ${interrupted}`);
    if (result.code !== 0) throw new Error(`Process exited with ${result.code ?? result.signal}`);
  } catch (error) {
    cleanup(interrupted
      ? `✗ ${label} (cancelled after ${elapsed()})`
      : `✗ ${label} (${elapsed()})`);
    if (!interrupted) {
      const stdout = Buffer.concat(captured.stdout).toString();
      const stderr = Buffer.concat(captured.stderr).toString();
      if (stdout) output.write(stdout);
      if (stderr) errorOutput.write(stderr);
    }
    throw new Error(`${label} failed: ${error.message}`, { cause: error });
  }
  cleanup(`✓ ${label} (${elapsed()})`);
}

async function recordSyncBase(root) {
  const manifest = manifestInWorktree(root);
  const features = await loadFeatures(root, manifest);
  fetchTemplate(root);
  const remoteRef = 'refs/remotes/template/main';
  const upstreamManifest = manifestAt(root, remoteRef);
  const manifests = [manifest, upstreamManifest];
  if (manifest.templateReadme && upstreamManifest.templateReadme && manifest.templateReadme !== upstreamManifest.templateReadme) {
    throw new Error('Template README mappings differ; reconcile manifests manually');
  }
  const mappedReadme = manifest.templateReadme ?? upstreamManifest.templateReadme;
  const ancestor = gitTry(root, 'merge-base', '--is-ancestor', remoteRef, 'HEAD');
  if (ancestor.status === 0) {
    console.log('template/main is already an ancestor of HEAD.');
    return;
  }
  if (ancestor.status !== 1) throw new Error(`Cannot check template ancestry: ${ancestor.error?.message || ancestor.stderr.trim()}`);
  const mergeBase = gitTry(root, 'merge-base', 'HEAD', remoteRef);
  if (mergeBase.status !== 0) throw new Error('No common ancestor with template/main; reconcile histories manually');
  verifySyncBase(tree(root, mergeBase.stdout.trim()), tree(root, 'HEAD'), tree(root, remoteRef), manifests, features, mappedReadme);
  git(root, 'merge', '--no-ff', '-s', 'ours', remoteRef, '--no-edit');
  console.log('Recorded template/main as a merge parent.');
}

/**
 * Interactive Wizard
 * Collect synchronization options from TTY-style streams and invoke the same
 * command path as the CLI. The caller owns stream selection and TTY gating.
 */
export async function runInteractive(cwd = process.cwd(), input = process.stdin, output = process.stdout) {
  const readline = createInterface({ input, output });
  try {
    output.write('Template synchronization\n  1. init\n  2. pull\n  3. push\n  4. sync-base\n');
    let action = await promptWithDefault(readline, 'Choose an action (1/2/3/4)', '1');
    const actions = { '1': 'init', '2': 'pull', '3': 'push', '4': 'sync-base', init: 'init', pull: 'pull', push: 'push', 'sync-base': 'sync-base' };
    while (!actions[action.toLowerCase()]) {
      action = await promptWithDefault(readline, 'Choose an action (1/2/3/4)', '1');
    }
    const command = actions[action.toLowerCase()];
    const argumentsList = [command];

    if (command === 'init') {
      const manifest = manifestInWorktree(cwd);
      const currentRemote = gitTry(cwd, 'remote', 'get-url', 'template');
      const remoteDefault = currentRemote.status === 0 ? currentRemote.stdout.trim() : process.env.TEMPLATE_REMOTE_URL ?? manifest.templateUrl ?? '';
      const remoteUrl = await promptWithDefault(readline, 'Template remote URL (optional)', remoteDefault);
      if (remoteUrl) argumentsList.push('--url', remoteUrl);

      const featureKeys = Object.keys(manifest.features ?? {});
      output.write(`Available features: ${featureKeys.join(', ') || '(none)'}\n`);
      const featureSpec = await promptWithDefault(readline, 'Features (all, none, comma-separated keys; Enter keeps current settings)', '');
      if (featureSpec && featureSpec.toLowerCase() !== 'keep') {
        argumentsList.push('--features', featureSpec.split(',').map(key => key.trim()).join(','));
      }
      const withoutSpec = await promptWithDefault(readline, 'Features to disable (comma-separated keys; Enter keeps defaults)', '');
      if (withoutSpec) argumentsList.push('--without-features', withoutSpec.split(',').map(key => key.trim()).join(','));
      if (await promptYesNo(readline, 'Remove showcase examples?', true)) argumentsList.push('--no-examples');
    } else if (command === 'pull') {
      const defaultBranch = resolveDefaultBranch(cwd, command);
      const branch = await promptWithDefault(readline, 'Branch name', defaultBranch);
      argumentsList.push('--branch', branch);
      if (await promptYesNo(readline, 'Apply and commit template updates?', true)) {
        argumentsList.push('--yes');
        if (!await promptYesNo(readline, 'Push project updates to origin?', true)) argumentsList.push('--no-push-origin');
      } else {
        argumentsList.push('--no-apply', '--yes');
      }
    } else if (command === 'push') {
      trackedClean(cwd);
      ensureTemplateRemote(cwd, manifestInWorktree(cwd));
      const defaultBranch = resolveDefaultBranch(cwd, command);
      const branch = await promptWithDefault(readline, 'Branch name', defaultBranch);
      argumentsList.push('--branch', branch);
      const message = await promptWithDefault(readline, 'Commit message (Enter generates one)', '');
      if (message) argumentsList.push('--message', message);
      if (await promptYesNo(readline, 'Publish, merge into template main, sync-base, and push project origin?', true)) {
        argumentsList.push('--yes');
      } else if (await promptYesNo(readline, 'Publish branch for a PR without merging locally?', true)) {
        argumentsList.push('--no-merge-template', '--yes');
      } else {
        argumentsList.push('--no-publish', '--yes');
      }
    }
    readline.close();
    return await main(argumentsList, cwd, { input, output });
  } finally {
    readline.close();
  }
}

/**
 * Command Execution
 * Run initialization, staged pull synchronization or validated push publication
 * from a repository root. Pull/push branch names are resolved before mutation.
 * @param {string[]} argv CLI tokens (excluding the executable and script path).
 * @param {string} cwd Working directory, which must be the repository root.
 */
export async function main(argv = process.argv.slice(2), cwd = process.cwd(), streams = { input: process.stdin, output: process.stdout }) {
  if (argv.length === 0 || (argv.length === 1 && argv[0] === '--interactive')) {
    if (!interactiveStreams(streams.input, streams.output)) throw new Error(usage);
    return runInteractive(cwd, streams.input, streams.output);
  }
  const { command, options } = parseArgs([...argv]);
  const root = git(cwd, 'rev-parse', '--show-toplevel').toString().trim();
  if (path.resolve(cwd) !== path.resolve(root)) throw new Error('Run from the repository root');
  let manifest = manifestInWorktree(root);
  if (command === 'init') {
    const initialized = existsSync(safePath(root, projectManifestName));
    const existingRemote = gitTry(root, 'remote', 'get-url', 'template');
    const suppliedUrl = options['--url'] || process.env.TEMPLATE_REMOTE_URL;
    const targetUrl = suppliedUrl || manifest.templateUrl || (existingRemote.status === 0 ? existingRemote.stdout.trim() : undefined);
    if (targetUrl && originMatches(root, targetUrl)) throw new Error(formatTemplateRepoSetupHint(targetUrl));
    if (!suppliedUrl && existingRemote.status === 0 && originMatches(root, existingRemote.stdout.trim())) {
      throw new Error(formatTemplateRepoSetupHint(existingRemote.stdout.trim()));
    }
    remote(root, suppliedUrl || (existingRemote.status === 0 ? undefined : manifest.templateUrl));
    if (manifest.templateReadme) {
      const source = safePath(root, 'README.md'), target = safePath(root, manifest.templateReadme);
      if (existsSync(source) && !existsSync(target)) {
        if (!lstatSync(source).isFile()) throw new Error(`Not a regular file: ${source}`);
        writeFileSync(target, readFileSync(source), { flag: 'wx' });
        console.log(`Created ${manifest.templateReadme} from README.md.`);
      }
    }
    const configExample = manifest.examples.find(item => item.source === manifest.siteConfigPath);
    if (configExample && !existsSync(safePath(root, configExample.source))) {
      bootstrap(root, { ...manifest, examples: [configExample], bootstrapFiles: [] });
    }
    let features = await loadFeatures(root, manifest, true);
    if (options['--features'] !== undefined || options['--without-features'] !== undefined) {
      features = selectFeatures(root, manifest, features, options['--features'], options['--without-features']);
    }
    bootstrap(root, manifest, false, features);
    manifest = manifestInWorktree(root);
    bootstrap(root, { ...manifest, examples: [] }, false, features);
    const plan = new Map();
    pruneInitContent(root, manifest, features, options['--no-examples'], plan, options);
    if (initialized && plan.size) {
      const files = [...plan].sort(([left], [right]) => left.localeCompare(right))
        .map(([name, item]) => `  ${item.action === 'reset' ? 'Reset' : 'Remove'} ${name}`).join('\n');
      if (interactiveStreams(streams.input, streams.output)) {
        streams.output.write(`Initialization would modify these files:\n${files}\n`);
        if (!await confirm(streams.input, streams.output, 'Proceed with pruning?', false)) {
          throw new Error('Initialization cancelled; no files were removed or reset.');
        }
      } else if (implicitPruningIsUnsafe(root, manifest, features, plan)) {
        throw new Error(`Initialization would modify these files:\n${files}\nNon-interactive initialization refuses implicit pruning. Explicitly select features with --features or --without-features after reviewing these files.`);
      }
    }
    pruneInitContent(root, manifest, features, options['--no-examples']);
    return;
  }
  trackedClean(root);
  ensureTemplateRemote(root, manifest);
  const startingBranch = currentBranch(root);
  const features = await loadFeatures(root, manifest);
  let branch;
  if (command === 'pull' && options['--branch'] !== undefined) validBranch(root, options['--branch']);
  if (command === 'push') {
    branch = options['--branch'] ?? resolveDefaultBranch(root, command);
    safeBranch(root, branch);
  }
  if (command === 'push' && options['--branch'] !== undefined && remoteBranchExists(root, branch)) {
    throw new Error(`Remote branch already exists: ${branch}`);
  }
  if (command === 'sync-base') {
    await recordSyncBase(root);
    return;
  }
  fetchTemplate(root);
  const remoteRef = 'refs/remotes/template/main';
  const upstreamManifest = manifestAt(root, remoteRef);
  const manifests = [manifest, upstreamManifest];
  if (manifest.templateReadme && upstreamManifest.templateReadme && manifest.templateReadme !== upstreamManifest.templateReadme) {
    throw new Error('Template README mappings differ; reconcile manifests manually');
  }
  const mappedReadme = manifest.templateReadme ?? upstreamManifest.templateReadme;
  if (command === 'pull') {
    const ancestor = gitTry(root, 'merge-base', '--is-ancestor', remoteRef, 'HEAD');
    if (ancestor.status === 0) {
      console.log('Already up to date with template/main.');
      return;
    }
    if (ancestor.status !== 1) throw new Error(`Cannot check template ancestry: ${ancestor.error?.message || ancestor.stderr.trim()}`);
    branch = options['--branch'] ?? resolveDefaultBranch(root, command);
    safeBranch(root, branch);
    const mergeBase = gitTry(root, 'merge-base', 'HEAD', remoteRef);
    if (mergeBase.status !== 0) throw new Error('No common ancestor with template/main; reconcile histories manually');
    const baseRef = mergeBase.stdout.trim();
    const baseManifest = manifestAt(root, baseRef);
    const adoptReadme = !manifest.templateReadme && !baseManifest.templateReadme && Boolean(upstreamManifest.templateReadme);
    const changes = prepareChanges(root, tree(root, baseRef), tree(root, 'HEAD'), tree(root, remoteRef), [...manifests, baseManifest], 'pull', features, mappedReadme, adoptReadme);
    if (!options['--no-apply'] && !options['--no-push-origin']) preflightOriginPush(root, startingBranch);
    git(root, 'switch', '-c', branch);
    if (baseRef !== git(root, 'rev-parse', remoteRef).toString().trim()) {
      git(root, 'merge', '--no-commit', '--no-ff', '-s', 'ours', remoteRef);
    }
    applyChanges(root, changes);
    console.log(`Created ${branch}; ${changes.size} template changes staged.`);
    if (options['--no-apply']) {
      console.log('Review the staged changes and commit when ready.');
      return;
    }
    run('git', ['diff', '--cached', '--stat'], { cwd: root });
    if (!await confirm(streams.input, streams.output, 'Apply and commit these template updates?', true, options['--yes'])) {
      console.log(`Changes remain staged on ${branch} for review.`);
      return;
    }
    git(root, 'commit', '-m', 'Sync template updates');
    git(root, 'switch', startingBranch);
    git(root, 'merge', '--ff-only', branch);
    git(root, 'branch', '-d', branch);
    if (!options['--no-push-origin']) git(root, 'push', 'origin', startingBranch);
    console.log(`Applied template updates to ${startingBranch}${options['--no-push-origin'] ? '.' : ' and pushed to origin.'}`);
    return;
  }
  const source = tree(root, 'HEAD'), destination = tree(root, remoteRef);
  const includePaths = new Set(options['--include'] ?? []);
  const ancestor = gitTry(root, 'merge-base', '--is-ancestor', remoteRef, 'HEAD');
  if (ancestor.status !== 0 && ancestor.status !== 1) {
    throw new Error(`Cannot check template ancestry: ${ancestor.error?.message || ancestor.stderr.trim()}`);
  }
  let base = destination;
  if (ancestor.status === 1) {
    const mergeBase = gitTry(root, 'merge-base', 'HEAD', remoteRef);
    if (mergeBase.status !== 0) throw new Error('No common ancestor with template/main; reconcile histories manually');
    base = tree(root, mergeBase.stdout.trim());
  }
  const changes = prepareChanges(root, destination, destination, source, manifests, 'push', features, mappedReadme);
  addIncludedChanges(base, source, destination, changes, includePaths, mappedReadme);
  if (ancestor.status === 0 && !changes.size) throw new Error('No template changes to push');
  if (ancestor.status === 1) {
    if (!changes.size) {
      verifySyncBase(base, source, destination, manifests, features, mappedReadme);
      if (!await confirm(streams.input, streams.output, 'Nothing to push. Record template/main as a merge parent?', true, options['--yes'])) {
        throw new Error('Push cancelled; run npm run template:sync-base when ready.');
      }
      await recordSyncBase(root);
      return;
    }
    checkPushUpstream(base, source, destination, manifests, features, mappedReadme, includePaths);
  }
  const mergeTemplate = !options['--no-merge-template'] && !options['--no-publish'];
  const pushOrigin = mergeTemplate && !options['--no-push-origin'];
  let templateDir;
  let publishOnly = !mergeTemplate;
  if (mergeTemplate) {
    templateDir = await resolveTemplateCheckout(root, options, streams);
    if (!templateDir) publishOnly = true;
    if (pushOrigin && !publishOnly) preflightOriginPush(root, startingBranch);
    if (templateDir) preflightTemplateCheckout(templateDir);
  }
  const target = options['--worktree'] ?? path.join(os.tmpdir(), `tpl-push-${randomUUID().slice(0, 8)}`);
  const worktree = path.resolve(root, target);
  if (worktree === root || worktree.startsWith(root + path.sep) || existsSync(worktree)) throw new Error('Worktree must be a nonexistent path outside the source repository');
  const fetchUrls = git(root, 'remote', 'get-url', '--all', 'template').toString().trim().split('\n');
  const pushUrls = git(root, 'remote', 'get-url', '--push', '--all', 'template').toString().trim().split('\n');
  if (fetchUrls.length !== 1 || pushUrls.length !== 1 || fetchUrls[0] !== pushUrls[0]) throw new Error('Template remote must have one identical fetch and push URL');
  checkExamples(root, source, manifest, manifests, features, includePaths);
  const commitMessage = options['--message'] ?? templateCommitMessage(root, remoteRef, manifests, features, mappedReadme, includePaths);
  run('git', ['worktree', 'add', '-b', branch, worktree, remoteRef], { cwd: root });
  console.log(`Worktree created at ${worktree}.`);
  applyChanges(worktree, changes);
  const worktreeManifest = manifestInWorktree(worktree);
  const worktreeExamples = worktreeManifest.examples.filter(({ example }) => existsSync(safePath(worktree, example)));
  bootstrap(worktree, { ...worktreeManifest, examples: worktreeExamples }, true, await loadFeatures(worktree, worktreeManifest, true));
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const npmInvocation = args => process.platform === 'win32'
    ? [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', ['npm', ...args].join(' ')]]
    : [npm, args];
  const autoSkip = !options['--no-skip-checks'] && canSkipPushChecks(changes, manifest, mappedReadme);
  if (options['--skip-checks'] || autoSkip) {
    console.log(options['--skip-checks']
      ? 'Skipping npm ci, check, web:build and admin:build (--skip-checks).'
      : 'Skipping npm ci, check, web:build and admin:build: all pushed paths are whitelisted; use --no-skip-checks to run them.');
  } else {
    for (const args of [['ci'], ['run', 'check'], ['run', 'web:build'], ['run', 'admin:build']]) {
      const [command, commandArgs] = npmInvocation(args);
      const env = args[0] === 'ci' && process.stdout.isTTY && process.env.TERM !== 'dumb'
        ? { ...process.env, npm_config_loglevel: 'info' }
        : process.env;
      await runTransientStep(`npm ${args.join(' ')}`, command, commandArgs, { cwd: worktree, env });
    }
  }
  const after = git(worktree, 'diff', '--name-only', '-z').toString().split('\0').filter(Boolean);
  const staged = git(worktree, 'diff', '--cached', '--name-only', '-z').toString().split('\0').filter(Boolean);
  if (after.length || staged.some(name => !changes.has(name) ||
      !includePaths.has(name) && !(mappedReadme && (name === 'README.md' || name === mappedReadme)) &&
      !manifests.every(manifest => owner(manifest, name) === 'template'))) throw new Error('Validation modified tracked files or staged unexpected paths; inspect worktree');
  if (!staged.length) throw new Error('No template changes to push');
  git(worktree, 'commit', '-m', commitMessage);
  const pushCommand = `git -C "${worktree}" push --force-with-lease=refs/heads/${branch}: template HEAD:refs/heads/${branch}`;
  if (!options['--no-publish'] &&
      !await confirm(streams.input, streams.output, `Publish ${branch} to template?`, true, options['--yes'])) {
    console.log(`Committed ${branch}.\nWorktree retained at ${worktree} for review.\nPublish after review with:\n${pushCommand}`);
    return;
  }
  if (!options['--no-publish']) {
    run('git', ['push', '--force-with-lease=refs/heads/' + branch + ':', 'template', `HEAD:refs/heads/${branch}`], { cwd: worktree });
    if (publishOnly) {
      console.log(`Pushed ${branch} for review.\nIn the template checkout, merge this exact branch into main:\ngit fetch origin\ngit switch main\ngit merge --ff-only origin/${branch}\ngit push origin main\ngit push origin --delete ${branch}\nThen in this project:\nnpm run template:sync-base`);
      if (!options['--keep-worktree']) {
        await runTransientTask('Removing worktree', () => deleteWorktree(root, worktree), {
          successLabel: 'Removed worktree',
        });
        console.log(`Removed worktree at ${worktree}.`);
      } else {
        console.log(`Worktree retained at ${worktree} for review.`);
      }
      return;
    }
    const recovery = { projectPushRequired: pushOrigin, worktree, worktreeRemoved: false, worktreeKept: false };
    try {
      git(templateDir, 'fetch', 'origin', '--prune');
      recovery.templateFetched = true;
      if (localBranchExists(templateDir, 'main')) git(templateDir, 'switch', 'main');
      else git(templateDir, 'switch', '--track', '-c', 'main', 'origin/main');
      recovery.templateMainCheckedOut = true;
      git(templateDir, 'merge', '--ff-only', 'origin/main');
      recovery.templateMainUpdated = true;
      git(templateDir, 'merge', '--ff-only', `origin/${branch}`);
      recovery.templateBranchMerged = true;
      git(templateDir, 'push', 'origin', 'main');
      recovery.templateMainPushed = true;
      git(templateDir, 'push', 'origin', '--delete', branch);
      recovery.templateBranchDeleted = true;
      await recordSyncBase(root);
      recovery.syncBaseRecorded = true;
      if (options['--keep-worktree']) {
        git(worktree, 'switch', '--detach');
        recovery.worktreeKept = true;
      } else {
        await runTransientTask('Removing worktree', () => deleteWorktree(root, worktree), {
          successLabel: 'Removed worktree',
        });
        recovery.worktreeRemoved = true;
      }
      git(root, 'branch', '-D', branch);
      recovery.localPushBranchDeleted = true;
      if (pushOrigin) git(root, 'push', 'origin', startingBranch);
      if (pushOrigin) recovery.projectBranchPushed = true;
      if (options['--keep-worktree']) {
        console.log(`Worktree retained at ${worktree} for review.`);
      } else console.log(`Removed worktree at ${worktree}.`);
      console.log(`Published and merged ${branch} into template main; synchronized project branch ${startingBranch}${pushOrigin ? ' to origin' : ''}.`);
    } catch (error) {
      printPushRecovery(templateDir, branch, startingBranch, recovery);
      throw error;
    }
  } else {
    console.log(`Committed ${branch}.\nWorktree retained at ${worktree} for review.\nPublish after review with:\n${pushCommand}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`template-sync: ${error.message}`); process.exitCode = 1; });
}
