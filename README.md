# AI-ASSISTANTS 4PID

[AI-ASSISTANTS 4PID](https://ai4pid.eu) is a multilingual platform for
AI-assisted solutions supporting the independent living of persons with
intellectual disabilities. This repository contains the public website, its
editorial CMS, and project content and integrations.

## Monorepo

- `packages/core`: shared locales, schemas, Markdoc tags, configuration, and
  LLM translation tools.
- `packages/web`: the Astro static website and Svelte 5 interactive islands.
- `packages/admin`: the Keystatic CMS, Markdoc content, and images.
- `python`: PowerPoint-to-Markdoc migration tools.
- `wordpress`: analytics endpoint, dashboard snippets, and a local mock.

## Local development and builds

Use Node.js 24 and npm. From the repository root:

```sh
npm ci
npm run web:dev
npm run admin:dev
npm run check
npm run web:build
npm run admin:build
```

Run the two development servers in separate terminals. The workspace equivalent
of `npm run web:dev` is `npm run dev -w @sabien-astro-template/web`; the root
package does not define an `npm run dev` script.

## Content migration and project scripts

The [PPTX-to-Markdoc pipeline](python/README.md) extracts slides and images
using `python/convert_pptx_to_mdoc.py` and supports manual or LLM-assisted
conversion to course content. Configure its Python dependencies and, for API
mode, the LLM settings described in that guide. Review generated content and
images against the source before publishing.

Project-specific npm scripts live in the root `package.json`: for example,
`npm run pptx:bg -- --api -y`, `npm run pptx:status`,
`npm run content:import-excel`, and `npm run extract-and-convert-eu-logos`.
Project script implementations belong in `scripts/site/` or
`packages/web/scripts/site/` where applicable. Translation commands such as
`npm run translate:posts` use the shared local LLM tooling.

## WordPress analytics and privacy

When enabled in site configuration, the website sends page URLs to the WordPress
analytics endpoint after page load. The
[endpoint](wordpress/shortinit/api-visits.php) uses daily salted IP hashes
instead of cookies, supports local GeoIP lookup, and records visit details; the
[dashboard](wordpress/snippets/analytics-dashboard.php) displays analytics in
WordPress. A [local mock](wordpress/mock/compose.yaml) is available for
development. Review deployment settings, data retention, and privacy disclosures
for GDPR compliance; these implementation choices alone do not guarantee it.

For the reusable template, see [TEMPLATE_README.md](TEMPLATE_README.md).
For ownership and synchronization workflows, see
[TEMPLATE_SYNC.md](TEMPLATE_SYNC.md).
