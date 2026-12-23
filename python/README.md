# Python Migration Tools (PPTX to Markdoc)

CLI utilities to extract slide text, layout coordinates, and media from PowerPoint/Canva `.pptx` presentations and convert them into Markdoc (`.mdoc`) learning units for **AI-ASSISTANTS 4PID**.

- **Generated Markdoc:** `packages/admin/src/content/en/courses/<unit>.mdoc`
- **Extracted Assets:** `packages/admin/src/assets/images/courses/<unit>/`
- **Local Staging:** `python/input/extracted_images/<unit>/`

---

## 1. Setup & Configuration

### Virtual Environment

Run all `npm` commands from the repository root. Node.js, npm, and Python 3 with `venv` are required.

```sh
npm run pptx:setup
```

This creates `python/.venv` and installs `python/requirements.txt`. `pptx:convert` and `pptx:test` do the same automatically when the environment is missing or the requirements change, so manual activation is not needed. Do not install the requirements into system Python.

### LLM API Configuration

For `--api` mode, copy `python/.env.example` to `python/.env` and set the values, or pass CLI overrides:

- `LLM_API_KEY` (`--api-key`, required)
- `LLM_BASE_URL` (`--base-url`, optional; defaults to the OpenAI SDK base URL)
- `LLM_MODEL` (`--model`, required)

Only one file is loaded: `python/.env` if it exists, otherwise the repository root `.env`. CLI options override environment variables, which override the file. In an interactive terminal, API mode asks you to confirm or edit the resolved values (the key is masked) and prompts for missing ones; `-y` disables this.

---

## 2. Preparing Source `.pptx` Files

Place source presentations in `python/input/`, or select one with `-f`.

### File Naming
- Use the `<unit> - <Title>.pptx` pattern (e.g., `8.2 - Social participation.pptx`, `8 - Introduction.pptx`).
- For other names, `--api` mode (not `--dry-run`) asks the LLM to infer the unit and title from the filename and first non-skipped slide. Otherwise, or if inference is invalid, the file is skipped with a warning.
- Dots in the unit number map to hyphens in output paths (`8.2` becomes `8-2.mdoc` and `8-2/`). Files that resolve to the same unit are all skipped.
- Temporary Microsoft Office lock files (`~$*.pptx`) are ignored when scanning `python/input/`.

### Image Alt Text & ARASAAC Pictograms
- **Regular illustrations:** PowerPoint shape descriptions (`Alt Text` / `descr`) populate the Markdown image `alt` text. When absent, `alt` is left empty and the model is instructed not to guess it.
- **Asset paths:** Image files are named `slide_<N>_<ShapeName>.<ext>` and resolved to `@admin-assets/images/courses/<unit>/...` during post-processing.
- **ARASAAC pictograms:** A shape whose description has only a numeric ARASAAC ID on its first line is sent to the model as a pictogram for an `{% arasaac %}` tag, without saving a local image or applying logo filtering. The following lines provide the `alt` text; a description containing just the ID falls back to the shape name. Run `npm run web:sync-arasaac` after writing or modifying these tags.
- **Malformed IDs:** A first line such as `12345/House`, `12345: House`, or `12345 - House` (3+ digits, separator, label) is not converted. It prints a warning with the slide and shape (except on skipped slides); put only the ID on line 1.

### Written Exercises & Answer Placeholders
- The spatial prompt includes element bounds and flags images overlapping the center of underscore text (`___`) as possible answer boxes.
- The model is asked to distinguish answer areas from genuine illustrations. Tag syntax and attributes come from [`llms.txt`](https://ai4pid.eu/llms.txt).

### Automatic Slide & Logo Filtering
- **Skipped slides:** Slides containing `BY-NC-SA`, `EACEA`, or `Consortium` (case-insensitive) are skipped.
- **Header logos:** Text-free visual elements starting in the top 15% of slide 1 or the top 5% of later slides are filtered out, as are small uncaptioned artifacts near the top-right corner. Images repeated in the upper-right header zone on at least two slides (matched by SHA-256) are excluded from the whole presentation.
- **Text spacing:** Non-breaking and fixed-width spaces are normalized; remaining non-breaking spaces and `&nbsp;` entities in the model output are replaced before saving.
- **Quiz merging:** The prompt merges question/answer slide pairs and `1/N`–`N/N` game or reflection sequences into quizzes. Review them against the source slides.

---

## 3. Usage

Run from the repository root and pass converter options after `--`:

```sh
npm run pptx:convert                # all of python/input/; asks for API or manual mode
npm run pptx:convert -- --api -y    # unattended API batch
```

`-y` (`--no-prompt`) requires an explicit `--api` or `--manual`, except with `--dry-run`, cleanup, or repair. Without an interactive terminal, conversion also needs a mode or `--dry-run`.

### Preview Prompts (`--dry-run`)

Print prompts without choosing a mode, calling the LLM, writing or staging files, or deleting assets (`llms.txt` is still fetched):

```sh
npm run pptx:convert -- --dry-run
```

### Convert a Single File (`-f`)

```sh
npm run pptx:convert -- -f "8.2 - Social participation.pptx" --api
```

A bare filename is looked up in `python/input/`. For conversion, other relative paths are resolved from `python/` with `pptx:convert` (e.g., `input/<name>.pptx`), but from the repository root with the background and Docker runners.

### Automated API Mode (`--api`)

- Connection, timeout, HTTP 429, and HTTP 5xx failures are retried with increasing delays (under two hours of scheduled waits). Exhausted retries stop the batch.
- Press `Ctrl+C` or send `SIGTERM` to stop after saving progress; a second signal exits immediately. An in-flight request may still complete on the server.
- Progress is saved after each extracted slide and after the presentation's LLM response. Each presentation is sent in one request so quizzes can merge across slides; an interrupted request is repeated.
- Re-run the same command to resume. Checkpoints are `python/input/extracted_images/<unit>/.pptx-conversion-checkpoint.json` and are removed after the whole batch succeeds. Completed units are skipped only if their published Markdoc and images are unchanged.
- Resuming requires the same input, unit/title, converter code, mode, model, endpoint, output locations, `--context` text, `--refine` draft, `--prune-images`, and `-y` settings; a saved response also requires the same prompt and schema. On a mismatch or invalid checkpoint, review and remove that checkpoint to restart. API keys are not stored in it.
- Images are copied before the Markdoc is atomically replaced, so a failed conversion does not publish an incomplete document. Replaced files keep their permissions; newly created ones get the default permissions allowed by your umask (`0o666 & ~umask`).

### Manual Copy-Paste Mode (`--manual`)

Prints each prompt to `stdout` and reads the LLM's Markdoc response from `stdin`:

```sh
npm run pptx:convert -- --manual
```

After pasting, press `Enter`, then `Ctrl+D` (macOS/Linux) or `Ctrl+Z` followed by `Enter` (Windows). Checkpoint and resume behavior also applies.

### Exit & Skip Behavior

- `0`: success, including when no `.pptx` files are found or some are skipped (name, unit conflict, or inference). Check the warnings.
- `1`: an error, such as a missing file or configuration, a bad checkpoint, or an API failure. It stops the batch.
- `2`: invalid command-line arguments.
- `130` / `143`: stopped by `SIGINT` / `SIGTERM`.

### Unattended Background Runs

Use `--api -y`: background processes have no input for manual mode.

**Native runner.** Run `npm run pptx:setup` first; unlike `pptx:convert`, the runner does not create or update the environment.

```sh
npm run pptx:bg -- --api -y
npm run pptx:status    # state and last 15 log lines
npm run pptx:logs      # follow the log (Ctrl+C stops following only)
npm run pptx:stop
```

One background converter can run at a time. Its PID and appended log are in `.pptx-converter/`. The interpreter is `PPTX_PYTHON` if set, then `python/.venv`, the root `.venv`, or one on `PATH`. On Windows, `pptx:stop` force-kills the process.

**Docker Compose runner** (no Python needed on the host). The repository is mounted into the container. For background runs, set `PPTX_ARGS` in the shell or root `.env`:

```sh
npm run pptx:docker:build
PPTX_ARGS="--api -y" npm run pptx:docker:bg
npm run pptx:docker:logs
npm run pptx:docker:stop
npm run pptx:docker:run -- --api -y    # one-shot, in the foreground
```

On Linux, set `HOST_UID` and `HOST_GID` (default `1000`) to your numeric IDs so generated files belong to you.

The runner has its own tests: `npm run pptx:runner:test`.

### Manual Guidance (`--context`)

Add domain knowledge the slides do not express. A value is inline text, unless it starts with `@`, which reads a UTF-8 file (relative paths are also resolved from where you ran `npm`):

```sh
npm run pptx:convert -- -f "10.5 - Reliability Game.pptx" --api --context "The story cards of the reliability game are an OrderGame."
npm run pptx:convert -- -f "10.5 - Reliability Game.pptx" --api --context "@notes.txt"
```

The guidance is added to the prompt in its own `<extra_context>` section, while tag syntax still comes from `llms.txt`. The option can be repeated and applies to every file in the run.

### Refine an Existing Unit (`--refine`)

Revise a unit's `.mdoc` without converting it from scratch. Select the source presentation with `-f`; its unit selects the English `<unit>.mdoc`, which must exist:

```sh
npm run pptx:convert -- -f "10.5 - Reliability Game.pptx" --refine --dry-run --context "@notes.txt"
npm run pptx:convert -- -f "10.5 - Reliability Game.pptx" --refine --api --context "@notes.txt"
```

- The prompt contains both the slide extraction (the source for wording) and the existing draft, with instructions to keep correct sections unchanged.
- The existing frontmatter is kept; edit it by hand if needed.
- `--dry-run` prints the prompt without calling the LLM or writing anything.
- The file is not overwritten if it changes while the run is in progress. The model returns the whole document, so review the diff before committing.

### Unused Image Cleanup (`--clean-images-only`)

Check or prune an existing unit's images without a `.pptx` file or LLM (`8.2` and `8-2` both select `8-2.mdoc`):

```sh
npm run pptx:convert -- --clean-images-only --unit 8.2 --dry-run
npm run pptx:convert -- --clean-images-only --unit 8.2 --prune-images
```

Both the published assets and staging folders are checked. An image is kept if any locale's copy of the unit mentions its filename, or any Markdoc file references `<unit>/<filename>`. Without `--prune-images`, an interactive terminal asks before deleting; `-y` or a non-interactive run keeps the files.

### ARASAAC Repair Mode (`--replace-arasaac`)

Replace images in an existing `.mdoc` with `{% arasaac %}` tags without a `.pptx` file or LLM, e.g. when a shape had missing or malformed ARASAAC alt text. Select the file with exactly one of `--unit` (English) or `-f` (any `.mdoc`, including other locales), and preview with `--dry-run` first:

```sh
npm run pptx:convert -- --unit 8.2 --dry-run --replace-arasaac "slide_2_Picture_3.png=12345:House"
npm run pptx:convert -- -f packages/admin/src/content/es/courses/8-2.mdoc --replace-arasaac-file mapping.json
```

`--replace-arasaac` takes an image filename or path, a numeric ARASAAC ID, and non-empty alt text, and can be repeated. A JSON file can be used instead or as well, with each image mapped only once:

```json
{
  "slide_2_Picture_3.png": { "id": "12345", "alt": "House" }
}
```

- Only images forming their own block are replaced, including inside wrapper tags.
- Inline or paragraph images, tag attributes, frontmatter, code, comments, and `imageContainer` contents are skipped and reported by line for manual review. Unmatched mappings are also reported.
- When something is replaced in a course unit, unused images are checked as above.
- After writing or modifying `{% arasaac %}` tags, run `npm run web:sync-arasaac`.

### CLI Options Reference

| Flag | Description |
| :--- | :--- |
| `--api` | Generate Markdoc using the configured LLM API. |
| `--manual` | Print prompts to `stdout` and read Markdoc responses from `stdin`. |
| `--clean-images-only` | Check an existing unit for unused images without converting a PPTX. |
| `--replace-arasaac <IMAGE=ID:ALT>` | Replace an image in an existing `.mdoc` with an ARASAAC tag (repeatable). |
| `--replace-arasaac-file <JSON>` | Read replacement mappings from a JSON file. |
| `-f`, `--file <path>` | Convert one `.pptx` file, or select the `.mdoc` file to repair. |
| `--context <TEXT\|@FILE>` | Add manual guidance to the prompt (repeatable). |
| `--refine` | Revise the existing `.mdoc` using its source `.pptx` (requires `-f`). |
| `--unit <unit>` | Unit for cleanup or ARASAAC repair (e.g., `8.2` or `8-2`). |
| `--dry-run` | Preview prompts, replacements, or unused images without writing or deleting. |
| `-y`, `--no-prompt` | Disable mode, configuration, and deletion prompts (does not authorize deletion). |
| `--prune-images` | Delete unused images without confirmation (`--dry-run` takes precedence). |
| `--api-key`, `--base-url`, `--model` | Override LLM settings for this run. |

`--api`, `--manual`, and `--clean-images-only` are mutually exclusive, and none can be combined with the repair options. `--context` and `--refine` cannot be used with cleanup or repair.

---

## 4. Post-Processing & Review

- **Sync ARASAAC pictograms:** After writing or modifying `{% arasaac %}` tags, whether by conversion, repair, or hand, run `npm run web:sync-arasaac` to fetch the pictograms.
- **Schema (`llms.txt`):** [`https://ai4pid.eu/llms.txt`](https://ai4pid.eu/llms.txt) is fetched once per run and defines all tag syntax. If retrieval fails, `--manual` and `--dry-run` insert a placeholder that you must replace with the schema before using the prompt; `--api` aborts.
- **Unicode escapes:** Literal `\uXXXX` sequences in LLM output are decoded before saving (quotes inside tag strings stay escaped).
- **Image staging & cleanup:** Images are staged in `python/input/extracted_images/<unit>/` and kept for recovery or later cleanup; only those from the current run are copied to the assets folder. After saving a unit, unused images are checked as in `--clean-images-only`.
- **Manual review:** Check the generated Markdoc, especially answer boxes vs. illustrations, quizzes, and blank lines affecting Easy Read paragraph spacing.

---

## 5. Testing

Run the converter's unit tests (`python/tests/test_convert_pptx_to_mdoc.py`) and the background runner's tests:

```sh
npm run pptx:test
npm run pptx:runner:test
```
