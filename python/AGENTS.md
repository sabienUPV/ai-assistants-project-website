# Python converter conventions

- Use `npm run pptx:convert`, `npm run pptx:test`, and `npm run pptx:setup`, backed by `python/run.mjs` and `python/.venv`. For background runs use `python/runner.mjs` via `pptx:bg`, `pptx:status`, `pptx:logs`, and `pptx:stop`. Never use bare `python3` or install packages into system Python.
- `convert_pptx_to_mdoc.py` defers Markdoc tag syntax, attributes, defaults, and examples to `llms.txt`. Fix schema issues at the source of truth instead of adding overrides or duplicated rules to its prompt.
- Any shape whose alt text (`descr`) starts with a numeric ARASAAC ID on line 1 is always emitted as an `Arasaac` element, bypassing top-logo and corner filtering.
- `--replace-arasaac "IMAGE=ID:Alt text"` (repeatable) and/or `--replace-arasaac-file mapping.json` repair an existing `.mdoc` without an LLM. Select it with exactly one of `--unit 8.2` or `-f path/to/unit.mdoc`; `--api`, `--manual`, and `--clean-images-only` are rejected.
  - `IMAGE` is a filename or trailing path (`slide_2_Picture_3.png`, `8-2/slide_2_Picture_3.png`, or the `@admin-assets/...` path). The JSON form is `{"IMAGE": {"id": "12345", "alt": "Alt text"}}`. IDs must be numeric and alt text non-empty.
  - Only images forming their own block are replaced, including inside wrappers such as `question` and `answer`. Inline or paragraph images, tag attributes, frontmatter, code or comments, and `imageContainer` contents are reported by line for manual review.
  - `--unit` targets the English file; repair other locales individually with `-f`. Images still referenced by any locale are not considered unused.
  - Use `--dry-run` first. Unused-image cleanup follows `--prune-images`, the interactive prompt, and `-y`; run `npm run web:sync-arasaac` after writing tags.
  - Example: `npm run pptx:convert -- --unit 8.2 --dry-run --replace-arasaac "slide_2_Picture_3.png=12345:House"`.
- `--context "TEXT"` or `--context "@file"` (repeatable) adds manual guidance in a delimited prompt section; only a leading `@` reads a file. It is part of the checkpoint fingerprint.
- `--refine -f source.pptx` revises the existing English `<unit>.mdoc` from both the PPTX extraction and the draft, keeping its frontmatter. Preview with `--dry-run`, then review the diff.
- Neither prompt section may state tag syntax or attributes; those stay in `llms.txt`.

# ARASAAC indexer and matcher

Standalone, deterministic tool in `python/arasaac/` (perceptual hashes + SQLite; no ML, embeddings, or LLM calls). It runs in its own `python/.venv-arasaac` with `requirements-arasaac.txt` (Pillow only). Keep it separate from the converter's requirements, and keep its tests in `python/arasaac/tests/` so `pptx:test` never imports them.

- License: ARASAAC pictograms (author Sergio Palao, https://arasaac.org, property of the Government of Aragon) are `CC BY-NC-SA`: non-commercial use only, with attribution and share-alike. Never commit the database or downloaded images.
- Commands (from the repository root): `npm run arasaac:setup`, `arasaac:index`, `arasaac:match`, `arasaac:check`, `arasaac:review`, `arasaac:review:demo`, `arasaac:test`. Pass options after `--`; relative paths are resolved from where npm was invoked.
- Tests must stay offline (mocked `urlopen`, synthetic images).

## Indexing

- Smoke test first: `npm run arasaac:index -- --limit 20`. `--limit` caps image downloads; catalog metadata is always stored in full.
- Options: `--db PATH` (default `python/.cache/arasaac-index.sqlite`), `--langs en,es` (default: `de,en,es,fr,hr,it,pt`), `--concurrency N` (default 4, max 8), `--delay SECONDS` (default 0.1 between request starts), `--batch-size N`, `--force`.
- Incremental updates: run the same command again. Catalogs are requested conditionally (`304 Not Modified`), and only images that are new, unfinished, or have a different `lastUpdated` are fetched. IDs removed from all stored catalogs are dropped. `--force` re-fetches everything.
- Pictograms whose image returns HTTP `404` are cached in `missing_pictograms` and only retried when their `lastUpdated` changes or `--force` is passed.
- Ctrl+C or `SIGTERM` saves completed work (exit code 130 or 143); re-run to resume (a `--force` run starts over).
- Only the metadata API and the static `{id}_300.png` CDN files are requested; images are processed in memory. Keep the rate limits polite.
- Changing normalization or hashing in `fingerprint.py` requires bumping `SCHEMA_VERSION` in `db.py` and rebuilding the index.

## Checking specific images

Verify images against their expected IDs before indexing the full catalog:

```bash
npm run arasaac:check -- path/to/2239_bee.png path/to/folder
npm run arasaac:check -- path/to/bee.png --id 2239 --output python/.cache/arasaac-report-check.json
```

- The expected ID is the leading number of the file name (`2239.png`, `2239_bee.png`, `2239-bee.png`, `2239 bee.png`). `--id` overrides it and requires a single file. Directories are scanned recursively.
- References are read from the index first (`--db`, read-only, never created). IDs not in it are fetched with a single CDN `{id}_300.png` request per run and kept in memory; the metadata API is never called.
- IDs cached as HTTP `404` report an error. `--fetch` ignores the index and always uses the CDN; `--offline` never contacts it (the two are exclusive).
- The readable report goes to standard output and the summary to standard error; `--output FILE.json` also writes JSON. Any per-image error gives exit code 1.
- Verdicts and thresholds follow the matcher, but this is a 1-to-1 check: there is **no `min_margin` or collision check** against other pictograms, so `confident` does not prove the ID is the best match.

## Matching

```bash
npm run arasaac:match -- --unit 8.2 \
  --output python/.cache/arasaac-report.json \
  --mapping-output python/.cache/arasaac-mapping.json
```

- Inputs are image files, directories (recursive), or `--unit` (extracted and course images). Without `--output` the report goes to standard output; use `npm run --silent` when piping it.
- Statuses: `exact` (same bytes), `confident`, `ambiguous`, `no_match`. `id` on an ambiguous result is only the best candidate; check `candidates`.
- Thresholds: `--candidate-hamming` (10), `--confident-hamming` (6), `--confident-mae` (6), `--no-match-mae` (20), `--min-margin` (4). Prefer `ambiguous` over a wrong ID when tuning; the defaults are not yet calibrated against real course images.
- Matching is grayscale: color, skin, and hair variants can be indistinguishable. Review results flagged `has_skin`/`has_hair` and any result from a partial index.
- The matcher opens the database read-only and never edits `.mdoc` files or deletes images. The mapping contains only exact or confident matches with an English alt. Keep generated reports and custom `--db` files under `python/`, preferably in `python/.cache/`: the ignore rules are in the project-owned `python/.gitignore`, so files written elsewhere are not ignored. Reports outside `python/.cache/` must be named `*arasaac-report*.json` or `*arasaac-mapping*.json`.
- After review, preview the repair with `npm run pptx:convert -- --unit 8.2 --dry-run --replace-arasaac-file python/.cache/arasaac-mapping.json`.
- Each result also has `signals` (which checks passed; `null` means not applicable) and a plain-English `explanation` of its status.

## Reviewing matches visually

```bash
npm run arasaac:review -- --report python/.cache/arasaac-report.json
```

- Try the UI without an index: `npm run arasaac:review:demo` builds a synthetic offline demo in `python/.cache/review-demo/` (`--dir`) and reviews it. Saved decisions are kept between runs; `--reset` regenerates it and discards them. `--port` picks the port and `--no-serve` only prepares the files.
- Flags: `--report` (required), `--db` (read-only, never created), `--decisions` (default `<report>-decisions.json`), `--mapping-output` (default `<report>-reviewed-mapping.json`), `--local-arasaac-dir` (default `packages/web/public/arasaac`, flat `{id}.png` files written by `web:sync-arasaac`), `--port` (default 8765; 0 picks a free one), `--offline` (disable CDN previews for the session). `arasaac:review:demo` passes `--offline` by default, so its fake IDs never hit the CDN.
- Zero-dependency stdlib server bound to `127.0.0.1` only; open the printed URL and stop it with Ctrl+C. `POST` requests require the per-process token embedded in the page, so reload the page after a restart.
- The browser loads CDN previews for pictograms that are not synced locally; untick `Allow CDN previews` or pass `--offline` to prevent it. `--offline` also disables the checkbox (keeping the saved preference) and blocks the CDN in the page's `Content-Security-Policy`.
- Decisions are saved atomically on every action and reloaded on restart. A decision becomes pending again if its image file changes.
- `Export mapping JSON` writes only approved entries with an ID and alt text. An image whose mapping key is shared by rejected or differing copies is omitted with a warning. No `.mdoc` file is modified: apply the export manually with `npm run pptx:convert -- --unit 8.2 --dry-run --replace-arasaac-file python/.cache/arasaac-report-reviewed-mapping.json`.
