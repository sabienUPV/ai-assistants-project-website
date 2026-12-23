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
