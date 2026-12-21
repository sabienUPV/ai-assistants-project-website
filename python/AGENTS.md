# Python converter conventions

- Use `npm run pptx:convert`, `npm run pptx:test`, and `npm run pptx:setup`, backed by `python/run.mjs` and `python/.venv`. For background runs use `python/runner.mjs` via `pptx:bg`, `pptx:status`, `pptx:logs`, and `pptx:stop`. Never use bare `python3` or install packages into system Python.
- `convert_pptx_to_mdoc.py` defers Markdoc tag syntax, attributes, defaults, and examples to `llms.txt`. Fix schema issues at the source of truth instead of adding overrides or duplicated rules to its prompt.
- Any shape whose alt text (`descr`) starts with a numeric ARASAAC ID on line 1 is always emitted as an `Arasaac` element, bypassing top-logo and corner filtering.
