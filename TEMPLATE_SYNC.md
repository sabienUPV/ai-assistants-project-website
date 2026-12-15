# Template synchronization

**Not ready for production use.** The current manifest and CLI need follow-up before
syncing this repository:

- `packages/core/src/site.markdoc-tags.example.ts` is missing and its creation was
  denied. Do not retry creating it without authorization. Push requires this and
  every other configured example to be tracked and sanitized.
- The new `packages/web/src/components/site/site.home.example.astro` and
  `site.llms.example.ts` are currently classified as project-owned, and their
  corresponding source/example pairs are not bootstrapped. Protect the rest of
  `components/site/`, but explicitly make these blueprints template-owned and add
  both pairs to `examples` before using the CLI.
- Audit and protect remaining project-specific tracked files before pushing:
  `AGENTS.md` contains project identity, and
  `packages/core/src/utils/llm-translator/processors/process-markdoc.ts` contains
  a project URL. Both currently default to template-owned. Classifying paths does
  not detect other embedded project data.
- `compose.yaml`, `pptx.Dockerfile` and `python/` are project-owned. The compose
  configuration refers to the other two, so a template deployment cannot assume
  the converter profile is usable: migrate all three together or remove that
  profile on the template side, then validate the resulting deployment.
- The CLI requires a manifest at both `template/main` and the merge base for pull,
  and at `template/main` for push. Existing template histories without a manifest
  must first be migrated manually; the CLI cannot bootstrap that history itself.

The fixture tests do not establish that the real template builds or is safe to
publish. Do not run `init` here while example creation is denied: it attempts to
create missing examples.

## Ownership

`template.manifest.json` uses repository-relative Git paths with `/` separators.
Precedence is: explicit `templatePaths` and `templatePrefixes`; then
`projectPrefixes`; then listed example paths; then `projectPaths`; then basenames
starting with a `projectBasenamePrefixes` value (unless they contain `.example.`);
finally `defaultOwner` (`template`). Thus a project directory wins over an example
unless the example is explicitly listed in `templatePaths`.

The manifest protects the root `package.json` **and** `package-lock.json`: both can
contain the project name. Dependency and script changes from the template are
therefore not synchronized automatically. Manually reconcile root package scripts,
dependencies and lockfile, then run `npm ci`; workspace package manifests remain
template-owned. The manifest also protects project content, assets, public files,
legal pages, home components, Python, WordPress, deployment configuration and the
theme. EU logos and the ARASAAC logo are explicitly template-owned because shared
components import them. Default ownership of all other paths is template: review
new paths and all template-owned content for project-specific data before sharing.

The current and upstream manifests must both classify a path as template-owned.
Pull additionally consults the merge-base manifest. Ownership changes are
conservative: any project classification keeps that path untouched. The manifest
itself is template-owned.

## Commands

Run from the repository root with Node.js 24, Git, and npm:

```text
node scripts/template-sync.mjs init [--url URL]
node scripts/template-sync.mjs pull --branch NAME
node scripts/template-sync.mjs push --branch NAME --worktree PATH
node --test scripts/template-sync.test.mjs
```

`init` uses the existing `template` remote, or creates it from `--url` or
`TEMPLATE_REMOTE_URL`; it never guesses a URL or overwrites a different remote.
For each configured pair it copies the existing file to the missing one, never
replacing an existing file. If both are missing it stops. When a project source
is copied to an example, sanitize and review that example before committing or
sharing it. It also creates a missing project-owned
`packages/web/src/content/ai-solutions/ai-translated-locales.ts` with an empty
locale list, so shared imports do not require project CSV data. Review this default.

`pull` requires a clean worktree, including untracked files, an attached branch,
and no merge/rebase/cherry-pick/revert in progress. It fetches `template/main`
and compares its merge base with both HEAD and the fetched tree. Only files
unchanged locally are added, updated or deleted. Identical concurrent changes
are accepted; **any** other concurrent change to the same file, including
modify/delete, is rejected before branch creation. This conservative comparison
does not automatically merge non-overlapping edits. On success a new local
branch is created and the changes are staged; review and commit them yourself.
There must be a common Git ancestor.

`push` requires the same clean source state and a new local and remote branch
name. It creates a separate worktree at the **nonexistent path outside the source
repository** supplied by `--worktree`, based on `template/main`. Template-owned
tracked files from the source HEAD are copied there, including deletions. Project
paths remain as they were on `template/main`; they are not copied from the source.
Every configured example must be tracked and must not exactly match any tracked
project-owned blob. This simple check cannot detect partial copies, sensitive
strings, renamed content, or other leaks: inspect the entire outgoing diff.

The worktree bootstraps missing project extension files from examples and creates
the empty AI locale module, without staging those project-owned files. It runs
`npm ci`, `npm run check`, `npm run web:build`, and `npm run admin:build`.
These execute dependency lifecycle scripts and repository code; use only a
trusted template. On success the CLI commits the staged template changes and
pushes the new branch to `template` using a create-only lease. It does not open a
pull request. Fetch and push URLs must be identical and singular. The worktree
and branch remain for review; remove the worktree explicitly with
`git worktree remove PATH` after you are finished.

The clean-worktree check excludes ignored files. Git's patch application rejects
file collisions, but ignored build outputs and concurrent filesystem changes
should still be reviewed. A failed operation may leave a newly created branch,
worktree or staged changes; inspect `git status` and `git worktree list` before
manual cleanup. Fetch updates `refs/remotes/template/main`. No automatic reset,
overwrite of an existing branch, force-update of an existing remote branch, or
deletion of user work is intended. Templates and project histories must be
trusted: Git hooks, npm lifecycle scripts and build commands execute locally.
Paths involving symlinks, submodules or unusual file modes cannot be synchronized.

## Optional npm scripts

The root `package.json` is project-owned and is not changed by this implementation.
After reviewing it, add the following under `scripts` if desired:

```json
{
  "template:init": "node scripts/template-sync.mjs init",
  "template:pull": "node scripts/template-sync.mjs pull",
  "template:push": "node scripts/template-sync.mjs push",
  "template:test": "node --test scripts/template-sync.test.mjs"
}
```

Pass options after npm's separator, for example
`npm run template:pull -- --branch sync-template`.
