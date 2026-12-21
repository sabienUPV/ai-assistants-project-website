# Template synchronization

## Quick start (daily use)

```sh
npm run template:push
npm run template:push -- -m "Describe the improvement"
npm run template:pull
npm run template
```

`template:push` validates and publishes template changes, merges the exact
published branch into the matching sibling template checkout, records the new
merge base, and pushes the project branch to `origin`. `template:pull` applies,
commits, and pushes incoming template updates. Both commands confirm before
applying/publishing in a terminal; `-y` skips those confirmations, not safety
checks. See the options below to opt out of individual steps.

## Ownership

`template.manifest.json` contains template-owned rules, feature paths and core
bootstrap defaults. `project.manifest.json` contains this site's additional
`projectPaths`, `projectPrefixes`, `bootstrapFiles`, and optional check-skipping
whitelists; it is not synchronized to the template unless explicitly included.
The sanitized `project.manifest.example.json` is template-owned
and initializes a missing project manifest. Both manifests use repository-relative
Git paths with `/` separators. Their `$schema` properties point to the documented
JSON Schemas in `scripts/schemas/`, providing editor completion and validation.
Keep schema definitions and runtime validation aligned when changing the format.

Ownership is resolved in this order:

1. Any `projectPaths` or `projectPrefixes` in `project.manifest.json` wins over
   every ownership rule in `template.manifest.json`, including exact paths and
   registered examples. `project.manifest.json` itself is always project-owned.
2. Among rules in `template.manifest.json`, registered example paths are
   template-owned, including inside project directories.
3. Its exact `templatePaths`, then exact `projectPaths`, precede directory rules.
4. Its matching `templatePrefixes` or `projectPrefixes` with the most directory
   segments wins. At equal depth, the prefix with more literal segments wins;
   project ownership wins ties.
5. A basename starting with a `projectBasenamePrefixes` value is project-owned.
6. Otherwise, `defaultOwner` determines ownership.

The `templateReadme` mapping described below is handled separately from ownership.
Only registered examples or explicit template rules override `site.*` ownership
within the template manifest, never project-manifest rules;
an unregistered `.example.` filename has no special status. Basename rules apply
only when no directory prefix matches, so explicitly protect project extensions
inside template directories with exact paths or more specific project prefixes.
An `examples[]` entry may set `feature` to a key in `features`; initialization
then creates its source only while that feature is enabled, and disabled-feature
pulls skip both paths in the pair.
Set `examples[].allowIdentical` to `true` for ready-to-use examples allowed to
match project-owned content. It defaults to `false`, so push otherwise rejects
such matches as potentially unsanitized.
`defaultOwner` accepts `project` (fail-closed: unlisted paths are protected) or
`template` (unlisted paths are shared). This repository uses `project`; review
and explicitly list new shared root files and directories in the template manifest.

Directory prefixes in either manifest and feature `prefixes` may use `*` as a
whole segment to match exactly one non-empty directory name, for example
`packages/admin/src/content/*/example-courses/`. Partial wildcards and `**` are
not supported. Exact paths, examples and bootstrap paths cannot contain `*`.
Initialization expands wildcard prefixes over existing directories when pruning.

The manifest protects the root `package.json` **and** `package-lock.json`: both can
contain the project name. Dependency and script changes from the template are
therefore not synchronized automatically. Manually reconcile root package scripts,
dependencies and lockfile, then run `npm ci`; workspace package manifests remain
template-owned. The manifest also protects project content, assets, public files,
home components, Python, WordPress, deployment configuration and the
theme. The imprint and privacy pages are template-owned and obtain their disclosures
from site configuration and translations; review those translations for each project.
The filterable AI-solutions directory is template-owned. EU logos and the ARASAAC logo
are explicitly template-owned. The quiz itself
is shared; `QuizCover.astro` is a project-owned extension initialized from the
neutral `QuizCover.example.astro`. Root `scripts/site/` and
`packages/web/scripts/site/` are reserved for project-owned scripts, even though
their parent directories are template-owned. Put project-specific npm scripts
in the root `package.json`. Review all template-owned content
for project-specific data before sharing.

## Template README mapping

The optional `templateReadme` manifest property names a root-level project file
such as `TEMPLATE_README.md`. On `init`, if that file is missing and `README.md`
exists, it is copied from `README.md` without overwriting an existing file.
On `pull`, upstream `README.md` is compared with the merge-base `README.md` and
the project's mapped file using the same conservative conflict rules as other
shared files; the project's own `README.md` is untouched. On `push`, the
tracked mapped file becomes the template's `README.md`, and any tracked copy of
the mapped filename is removed from the template worktree. Commit the mapped
file before pulling or pushing. A pull that first introduces the mapping creates
the mapped file from upstream if the project does not already have it. If
mappings differ between current and upstream manifests, reconcile them before
synchronizing.

## Step-by-Step Workflows

### Start a project

Use a fresh clone, not the shared template checkout used for `template:push`.
Cloning preserves the common Git history needed for `pull` and `sync-base`;
GitHub's "Use this template" creates unrelated history.

```sh
git clone https://github.com/sabienUPV/sabien-astro-template.git my-project
cd my-project
git remote rename origin template
```

Create a new **empty** GitHub repository (no README, `.gitignore`, or license)
and set `origin`, either with the GitHub CLI:

```sh
gh repo create <owner>/<new-project> --private --source=. --remote=origin --push
```

Use `--public` instead if desired. Alternatively, create the empty repository
on GitHub, then run:

```sh
git remote add origin <new-repo-url>
git push -u origin main
```

Install dependencies and initialize the new project:

```sh
npm ci
npm run template:init -- --features courses,glossary --no-examples
```

Choose the features you need; `all` may require additional service settings.
Review initialization's deletions and any reset of disabled feature data,
configure your site,
replace the root README with the project README, and commit before pushing:

```sh
git status
git add -A
git commit -m "Initialize project"
git push -u origin main
```

### Pull template updates

Commit or otherwise resolve all changes, including untracked files, first.
By default, the command stages updates on a temporary branch, commits them
(including `template/main` as a merge parent), fast-forwards them onto the
starting branch, deletes the temporary branch, and pushes the starting branch
to `origin`:

```sh
npm run template:pull
```

In a terminal, confirm the update and the push when prompted; non-TTY runs
proceed without waiting for input. Use `-y`/`--yes` to skip confirmations.
`--no-apply` leaves staged changes and the in-progress `ours` merge on the
`template-pull-*` branch for manual review. `--no-push-origin` applies and
commits locally but skips the project push. `--branch NAME` chooses the
temporary branch name. If `template/main` is already an ancestor, pull exits
without creating a branch. Resolve any reported conflict manually before
retrying; no branch is created on a detected conflict.

### Push template improvements

Commit your project changes first and inspect template examples for project data.
The default flow validates template changes in a temporary worktree, publishes
the exact branch with a create-only lease, merges it into the matching sibling
template checkout, pushes template `main`, deletes the remote branch, records
the new merge base, deletes the local push branch, and pushes the project's
starting branch to `origin`:

```sh
npm run template:push
```

Use `-m "Describe the improvement"` (or `--message "..."`) to set the template
commit message. Otherwise, the command derives it from subjects of project
commits since the merge base that touched enabled template-owned or explicitly
included paths. If no such subjects exist, it uses `Sync template changes`. The interactive wizard
also offers an optional commit message.

For the full flow, the project `origin` must have a tracked upstream and not be
behind it. A sibling template checkout is derived from the `template` remote's
repository name and must have a matching `origin`, a clean worktree, and a
`main` that is not behind or diverged from `origin/main`. In a terminal, confirm
the sibling checkout before use; non-TTY runs use a matching checkout
automatically. Use `--template-dir PATH` to select another matching checkout.

Without `--branch`, push uses `template-push-YYYY-MM-DD` with the current UTC
date, adding `-2`, `-3`, ... until neither a local nor remote `template` branch
has that name. An explicit `--branch improve-template` remains supported and
fails if the local or remote branch already exists. The temporary worktree is
removed after successful publication. To retain it for inspection, add
`--keep-worktree`.

```sh
npm run template:push -- --keep-worktree
```

Use `--no-merge-template` to publish the branch for a pull request without
merging locally, synchronizing the merge base, or pushing the project branch.
It prints exact merge/deletion instructions and the `template:sync-base`
reminder. Use `--no-publish` to validate and commit locally without publishing;
the worktree is retained and the command prints the exact push command.

```sh
npm run template:push -- --no-merge-template
npm run template:push -- --no-publish
```

`sync-base` fetches `template/main` and records it as a merge parent only after
checking enabled template-owned files, including the mapped template README.
Removed showcase files are allowed when upstream has not changed them since the
merge base. It requires a clean worktree and does not copy files. If other files
differ, reconcile them first (pull any unpulled
upstream changes); it never silently discards them. If `template/main` is
already an ancestor, the command does nothing. The wizard also offers
`sync-base`.

The localized `example-courses` and `example-posts` directories and
`images/example-showcase` assets and `example-ai-solutions` data are template-owned despite their project-owned
parent directories. The example collection extension loads only these showcase
directories; the active AI4PID extension continues to load its own content.
All seven default locales have examples; missing localized content falls back to English.

The current and upstream manifests must both classify a path as template-owned.
Pull additionally consults the merge-base manifest. Ownership changes are
conservative: any project classification keeps that path untouched. The manifest
itself is template-owned unless the project manifest protects it. Feature paths
are an exception to the merge-base ownership check during migration: both current
manifests must classify them as template-owned, and normal content conflict checks
still apply.

### PowerShell 7 (Windows) Copy-Paste Recipes

These are manual fallback and recovery recipes for PowerShell 7 (`pwsh`), run
from the child project root. Prefer the default end-to-end CLI workflows above.

#### Push template changes and merge into `sabien-astro-template/main`

Commit your changes on the project's `main` branch first, then run:

```powershell
& {
  $ErrorActionPreference = "Stop"
  $PSNativeCommandUseErrorActionPreference = $true

  $projectDir = (Get-Location).Path
  $templatePath = Join-Path $projectDir "..\sabien-astro-template"
  if (-not (Test-Path -LiteralPath $templatePath -PathType Container)) { throw "Template checkout not found: $templatePath" }
  $templateDir = (Resolve-Path -LiteralPath $templatePath).Path

  if ((git branch --show-current).Trim() -ne "main") { throw "Run this recipe from the project's main branch" }
  if ((git remote) -notcontains "template") { throw "The template remote is not configured" }
  if (git -C $templateDir status --porcelain) { throw "The template checkout has uncommitted changes" }
  git fetch origin
  if ([int](git rev-list --count main..origin/main) -gt 0) { throw "Local main is behind origin/main; update it first" }

  # 1. Validate and commit template-owned changes locally for manual publication
  $worktree = Join-Path $projectDir "..\template-push-worktree"
  npm run template:push -- --no-publish --branch template-push-manual --worktree $worktree
  git -C $worktree push --force-with-lease=refs/heads/template-push-manual: template HEAD:refs/heads/template-push-manual

  # 2. Merge the exact published branch into template main and delete it
  try {
    Set-Location $templateDir
    git fetch origin --prune
    git switch main
    git merge --ff-only origin/main
    git merge --ff-only origin/template-push-manual
    git push origin main
    git push origin --delete template-push-manual
  } finally {
    Set-Location $projectDir
  }

  # 3. Return to the project repository and record the new merge base
  npm run template:sync-base
  git push origin main
  git worktree remove --force $worktree
  git worktree prune
  git branch -D template-push-manual
  git status -sb
}
```

If `git worktree remove --force $worktree` hits Windows `MAX_PATH` inside
`node_modules`, remove the directory with `cmd /c "rmdir /s /q \\?\$worktree"`
and then run `git worktree prune`.

#### Pull upstream template updates and review

```powershell
& {
  $ErrorActionPreference = "Stop"
  $PSNativeCommandUseErrorActionPreference = $true

  npm run template:pull -- --no-apply --no-push-origin
  git diff --cached --stat
  git status -s
}
```

Review the staged changes on the generated `template-pull-*` branch and commit
them; this records `template/main` as a parent even when the staged diff is
empty. Use `git merge --abort` to cancel the in-progress merge. Then merge the
branch into `main` and remove it:

```powershell
& {
  $ErrorActionPreference = "Stop"
  $PSNativeCommandUseErrorActionPreference = $true

  $pullBranch = (git branch --show-current).Trim()
  if ($pullBranch -notlike "template-pull-*") { throw "Expected a template-pull-* branch, got '$pullBranch'" }

  git commit -m "Update template"
  git switch main
  git merge --no-ff $pullBranch -m "Merge $pullBranch"
  git branch -d $pullBranch
  git push
}
```

#### Clean up orphaned push worktrees and branches

If `template:push` fails after creating its temporary worktree (for example during
validation, `npm ci`, typechecking, or build), or if you used `--keep-worktree`,
remove the orphaned `tpl-push-*` worktree before deleting its local branch:

```powershell
& {
  $ErrorActionPreference = "Stop"
  $PSNativeCommandUseErrorActionPreference = $true

  # 1. Remove orphaned tpl-push-* worktree directories (\\?\ bypasses Windows MAX_PATH in node_modules)
  git worktree list --porcelain | ForEach-Object {
    if ($_ -match '^worktree (.+)$') {
      $wtPath = $Matches[1] -replace '/', '\'
      if ((Split-Path $wtPath -Leaf) -like 'tpl-push-*' -and (Test-Path $wtPath)) {
        cmd /c "rmdir /s /q `"\\?\$wtPath`""
      }
    }
  }

  # 2. Prune stale worktree metadata and delete local template-push-* branches
  git worktree prune
  git branch --format="%(refname:short)" --list "template-push-*" | Where-Object { $_ } | ForEach-Object { git branch -D $_ }
}
```

## Optional features

The template manifest's `features` map names exclusive paths and directory prefixes
for boolean flags in `siteConfig.features`; empty entries indicate that the
feature's implementation is shared and cannot safely be omitted. By default,
feature flags come from `siteConfig.features`; set `inSiteConfig: false` for an
infrastructure feature that is selected independently, and optionally set its
`default` value (defaults to `true`). Such features do not require reading or
writing `site.config.ts`. Site settings are loaded from `siteConfigPath` with
Node 24's TypeScript support. If that file is absent, as in minimal fixtures,
site-config feature filtering is not applied; invalid configuration or import
errors stop the operation.

On `init`, disabled feature paths are excluded from example and default-file
bootstrapping and existing template-owned feature files are removed. A disabled
feature-scoped example also prunes its initialized source; CSV sources retain
their header row. Project-owned files inside feature directories are preserved.
On `pull`, disabled template-owned files and feature-scoped example pairs are not added; previously
tracked files are removed only if unchanged from the merge base. Local changes
conflict rather than being discarded. When enabled, missing feature files are
restored from the template even if upstream has not changed since the merge base.
On `push`, disabled feature paths are ignored entirely, including deletions;
enabled paths follow the normal synchronization rules. Feature rules never
override current project ownership.

`githubPages` is an infrastructure feature (`inSiteConfig: false`) disabled by
default. Opt in during initialization with `--features githubPages` (or include
it in a comma-separated selection) or `--features all`. Its workflow example at
`.github/workflow-templates/astro.yml` initializes `.github/workflows/astro.yml`.
Infrastructure feature selections apply only to that initialization; subsequent
pulls, pushes, and sync-base do not filter infrastructure features. The manifest
default still controls infrastructure bootstrapping in the push worktree, so a
default-disabled workflow is not created there.

ARASAAC's optional renderer, logo and sync script can be omitted. Its Markdoc
tag definition remains shared because the project extension is loaded by Astro's
Markdoc configuration outside Vite's glob transform. EU funding is modeled by
the optional `euProject` configuration, not a boolean feature: EU logos and
their project-specific extraction script are not tied to another feature.
When adding feature paths, audit imports, content, and bootstrap dependencies
in both workspaces and verify builds with the feature disabled. Remove or migrate
project content that uses disabled Markdoc tags: for example, this site's courses
contain ARASAAC tags and cannot be built with ARASAAC disabled.

## Commands

Run from the repository root with Node.js 24, Git, and npm:

```text
node scripts/template-sync.mjs init [--url URL] [--features all|none|KEYS] [--without-features KEYS] [--no-examples]
node scripts/template-sync.mjs pull [-y|--yes] [--branch NAME] [--no-apply] [--no-push-origin]
node scripts/template-sync.mjs push [-y|--yes] [-m|--message TEXT] [--include PATHS] [--skip-checks|--no-skip-checks] [--template-dir PATH] [--branch NAME] [--worktree PATH] [--no-publish] [--no-merge-template] [--no-push-origin] [--keep-worktree]
node scripts/template-sync.mjs sync-base
node scripts/template-sync.mjs [--interactive]
node --test scripts/template-sync-tests/*.test.mjs
```

Running `npm run template` (or invoking the CLI without arguments in a
terminal) starts the interactive wizard. It guides you through `init`, `pull`,
`push`, or `sync-base`, lists the available feature keys for initialization,
prompts for an optional push commit message, and uses the same date-based
default branch selection as the direct commands. In a
non-interactive environment, invoke an explicit command instead.

The optional `templateUrl` in `template.manifest.json` supplies the Git URL for
a missing `template` remote. `pull`, `push`, and `sync-base` add that remote
automatically after checking for a clean worktree; existing remotes are never
changed. If `templateUrl` is absent, use `git remote add template <url>`.
They refuse to auto-add a remote when any `origin` URL matches `templateUrl`,
because that checkout is the template itself.

`init` uses the existing `template` remote, or creates it from `--url`,
`TEMPLATE_REMOTE_URL`, or `templateUrl` (in that order). Explicit URLs must
match an existing remote; the manifest fallback does not override one. It
refuses to run when `origin` matches the target template repository.
Pass `--features all`, `--features none`, or a comma-separated list such as
`--features courses,glossary` to set every feature explicitly. The config must
contain a literal `features` object with boolean literal properties for
site-config features. `--without-features feature[,feature...]` disables only the named
features; it can be combined with `--features`. Infrastructure features with
`inSiteConfig: false` are selected without modifying `site.config.ts`.
Without these options, site-config values are retained and infrastructure
features use their manifest `default`. Pass `--no-examples` to remove the
template-owned example courses, posts, showcase images and AI-solutions dataset.
It does not remove enabled feature-scoped examples; disabled features are still
pruned. Project extension files remain in place. If `project.manifest.json`
already exists, initialization lists files it would remove or reset and asks
for confirmation in a terminal (default No). In non-TTY runs, it rejects any
pruning caused by an implicitly disabled feature if it affects an example source
or a template file that differs from `template/main` (or cannot be compared).
Unchanged template-owned files can still be pruned implicitly. Explicitly select
the feature with `--features` or `--without-features` after reviewing the files.
`--features` explicitly selects all features, `--without-features` selects only
the named features, and `--no-examples` explicitly selects showcase removal.
Initialization may create missing bootstrap files or update feature settings
before this check; review the working tree even if pruning is cancelled.
`all` also enables services such as analytics: configure their required
project settings before building or publishing.
For each configured pair it copies the existing file to the missing one, never
replacing an existing file. If both are missing it stops. When a project source
is copied to an example, sanitize and review that example before committing or
sharing it. The project manifest can add further defaults. Review these defaults.

`pull` requires a clean worktree, including untracked files, an attached branch,
and no merge/rebase/cherry-pick/revert in progress. It fetches `template/main`
and compares its merge base with both HEAD and the fetched tree. Only files
unchanged locally are added, updated or deleted. Identical concurrent changes
are accepted; **any** other concurrent change to the same file, including
modify/delete, is rejected before branch creation. This conservative comparison
does not automatically merge non-overlapping edits. On success a new local
branch is created and the changes are staged. By default, the CLI commits the
updates, fast-forwards them onto the starting branch, deletes the temporary
branch, and pushes to `origin`. Before creating the branch, it verifies the
starting branch tracks an upstream and is not behind after `git fetch origin`.
`--no-apply` leaves the staged branch for review; `--no-push-origin` skips the
push after local application. `-y`/`--yes` skips the terminal confirmation,
while non-TTY runs proceed automatically. If the upstream is already an
ancestor, the command prints an up-to-date message and exits without a branch.
There must be a common Git ancestor. The temporary branch's `ours` merge records
`template/main` as a parent even when the filtered diff is empty.

`sync-base` requires the same clean, attached source state. It fetches
`template/main`, checks enabled template-owned tracked files in both trees,
and compares the mapped README against upstream `README.md`. Differences,
including additions, deletions and file modes, stop the command before the
merge. Disabled features and project-owned files are ignored. Showcase files
removed locally by `--no-examples` are also ignored if unchanged upstream since
the merge base; new or changed upstream showcase files still block the merge.
Registered examples are always checked unless their feature is disabled. When
the checks pass, it records an `ours` merge commit without changing project files. If
`template/main` is already an ancestor, it is a no-op.

`push` requires the same clean source state and an unused local and remote
branch name. If omitted, `--branch` defaults to `template-push-YYYY-MM-DD`
using the current UTC date, and auto-increments a numeric suffix until both the
local branch and remote `template` branch are free. An explicitly supplied
branch name is never changed; collisions fail. `pull` similarly defaults to
`template-pull-YYYY-MM-DD` and auto-increments when the local name is occupied.
After fetching, push checks upstream changes to enabled template-owned files
and explicitly included paths against HEAD. If any differ, it lists them and
asks you to run `npm run template:pull` first; unrelated project-owned upstream
changes are ignored. A common Git ancestor is required. If `template/main` is
not an ancestor but all eligible files already match and nothing remains to
push, it offers to run `sync-base` instead (default Yes, automatic with `-y`
or non-TTY input). Declining leaves history unchanged and prints the manual
`npm run template:sync-base` command.
It creates a separate worktree based on `template/main`, using a short
temporary path by default. An optional `--worktree PATH` must name a
**nonexistent path outside the source repository**. Template-owned
tracked files from the source HEAD are copied there, including deletions. Project
paths remain as they were on `template/main`; they are not copied from the source.
Use `--include path[,path...]` (repeatable) to include specific tracked
project-owned or template-owned files, including additions, edits and deletions,
for this push only. Paths must be concrete repository-relative files. With a
README mapping, include the mapped project filename, not `README.md`. Included
paths do not change ownership, and `sync-base` still checks template-owned files
only. Review included files carefully for project-specific or sensitive data.
Every enabled template-owned or explicitly included example must be tracked and
must not exactly match another tracked project-owned blob. This simple check
cannot detect partial copies, sensitive strings, renamed content, or other leaks:
inspect the entire outgoing diff.

The worktree bootstraps missing project extension files from examples and creates
the empty AI locale module, without staging those project-owned files. Normally it runs
`npm ci`, `npm run check`, `npm run web:build`, and `npm run admin:build`.
Both manifests may add `skipChecksPaths` and `skipChecksPrefixes` arrays using
the same path and prefix syntax as ownership rules; their entries are combined
additively. If every pushed path is whitelisted, these commands are skipped
automatically. Both sides of a mapped README must be whitelisted. The template
defaults allow `.vscode/`, `README.md`, `TEMPLATE_README.md`, and
`TEMPLATE_SYNC.md`; other files, including manifests and scripts, require checks
unless separately whitelisted. `--skip-checks` explicitly skips all four commands;
`--no-skip-checks` forces them even for whitelisted paths. The flags conflict.
These execute dependency lifecycle scripts and repository code; use only a
trusted template. On success the CLI commits the staged template changes and
uses the supplied `-m`/`--message` or derives a message from relevant project
commit subjects touching eligible or explicitly included files since the merge
base (falling back to `Sync template changes`).
By default the branch is published to `template` with a create-only lease after
all validation succeeds. The exact branch is then merged into `main` in the
verified template checkout with fast-forward-only merges, pushed to its `origin`,
and deleted remotely. The CLI runs the shared `sync-base` checks, deletes only
the local push branch created in this run, and pushes the project's starting
branch to `origin`. Before creating the worktree, it checks that the project
origin is configured, tracks an upstream, and is not behind; it also validates
the template checkout URL, clean state, and `main` relationship with
`origin/main`. If a post-publish operation fails, the error includes exact
recovery commands for the published branch. No force-push or rebase is used.

`--no-merge-template` publishes the branch but skips template merging,
`sync-base`, and the project push; it prints exact PR/merge instructions and a
`template:sync-base` reminder. `--no-publish` commits locally, retains the
worktree, and prints the exact `git -C <worktree> push ...` command without
publishing. `--no-push-origin` skips only the project's final push in the full
flow. `--template-dir PATH` selects a matching local template checkout.
`--keep-worktree` retains the temporary worktree after publication. `-y`/
`--yes` skips confirmations but never bypasses safety checks. Fetch and push
URLs must be identical and singular.

The clean-worktree check excludes ignored files. Git's patch application rejects
file collisions, but ignored build outputs and concurrent filesystem changes
should still be reviewed.

A failed `template:push` (or one run with `--keep-worktree`) leaves behind its
temporary worktree directory and local `template-push-*` branch for inspection.
Git refuses to delete a branch (`cannot delete branch ... used by worktree`) while
its worktree is still registered, so clean them up in this order:

1. Inspect active worktrees and local push branches:

   ```sh
   git worktree list
   git branch --list "template-push-*"
   ```

2. Remove the worktree directory and prune Git's worktree metadata. On macOS/Linux
   (or before `npm ci` runs), `git worktree remove` suffices:

   ```sh
   git worktree remove --force /path/to/tpl-push-<id>
   git worktree prune
   ```

   On Windows, if `npm ci` has already populated `node_modules` inside the worktree,
   `git worktree remove` can fail with `Filename too long` due to `MAX_PATH` limits;
   remove the directory via `\\?\` first:

   ```powershell
   cmd /c "rmdir /s /q `"\\?\C:\Users\<user>\AppData\Local\Temp\tpl-push-<id>`""
   git worktree prune
   ```

3. Delete the local push branch (use `-D` because its history is rooted at
   `template/main` rather than the project branch):

   ```sh
   git branch -D template-push-YYYY-MM-DD
   ```

Fetch updates `refs/remotes/template/main`. No automatic reset, overwrite of an
existing branch, force-update of an existing remote branch, or deletion of user
work is intended. Templates and project histories must be trusted: Git hooks, npm
lifecycle scripts and build commands execute locally. Paths involving symlinks,
submodules or unusual file modes cannot be synchronized.

## npm scripts

The root `package.json` is project-owned and provides `template` (interactive
wizard), `template:init`, `template:pull`, `template:push`, `template:sync-base`,
and `template:test`.
The commands forward arguments after npm's `--` separator:

```text
npm run template
npm run template:init -- --url URL
npm run template:init -- --features courses,glossary --no-examples
npm run template:pull
npm run template:pull -- --branch NAME
npm run template:pull -- --no-apply
npm run template:pull -- --no-push-origin
npm run template:pull -- -y
npm run template:push
npm run template:push -- -m "Describe the improvement"
npm run template:push -- --template-dir PATH
npm run template:push -- --no-merge-template
npm run template:push -- --no-publish
npm run template:push -- --no-push-origin
npm run template:push -- --keep-worktree
npm run template:push -- -y
npm run template:push -- --branch NAME --worktree PATH
npm run template:sync-base
npm run template:test
```
