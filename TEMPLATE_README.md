# SABIEN Astro template

A reusable, multilingual website and content-management monorepo. Astro generates
the public static site, with Svelte 5 islands for interactive features, Markdoc
for structured content, and Keystatic for editorial workflows. Interface
translations use CSV files, and a local LLM translation pipeline helps translate
content; review generated translations before publishing.

## Monorepo

- `packages/core`: shared locales, site configuration, schemas, Markdoc tags,
  and translation tooling.
- `packages/web`: the public Astro website and Svelte components.
- `packages/admin`: the Keystatic CMS, editorial Markdoc content, and images.

## Start a project

Install Node.js 24, npm, and Git. Create an empty project repository first, then
replace `YOUR_PROJECT_URL` below with its clone URL:

```sh
git clone https://github.com/sabienUPV/sabien-astro-template.git my-project
cd my-project
git remote rename origin template
git remote add origin YOUR_PROJECT_URL
npm install
npm run template:init -- --features courses,glossary --no-examples
```

Choose `all`, `none`, or a comma-separated feature list instead of
`courses,glossary`. Initialization removes disabled template-owned feature files
and showcase content and can reset the project glossary; review its changes.
Configure the project, replace the root README with your own, review and commit
the changes, then push your branch to `origin`. To develop locally:

```sh
npm run web:dev
npm run admin:dev
npm run check
```

To initialize or synchronize the template with guided prompts, run
`npm run template`. The wizard offers `init`, `pull`, and `push`; `pull` and
`push` can also be run directly without `--branch`, which generates a dated
`template-pull-YYYY-MM-DD` or `template-push-YYYY-MM-DD` branch name and adds a
numeric suffix when needed.

## Project conventions

`defaultOwner: "project"` protects unlisted paths. Register shared files in
`template.manifest.json`; keep project configuration and extensions in `site.*`
files or `components/site/`, using the corresponding `.example` files as
sanitized blueprints. Keep project-specific npm scripts in the root
`package.json`, and their implementations in `scripts/site/` or
`packages/web/scripts/site/`.

The template's root README is synchronized to `TEMPLATE_README.md` in projects,
leaving each project's `README.md` independent. See
[TEMPLATE_SYNC.md](TEMPLATE_SYNC.md) for ownership, feature selection, and
step-by-step pull and push workflows.
