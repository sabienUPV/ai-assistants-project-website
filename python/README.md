# Python Migration Tools (PPTX to Markdoc)

CLI utilities to extract slide text, layout coordinates, and media from PowerPoint/Canva `.pptx` presentations and convert them into Markdoc (`.mdoc`) learning units for **AI-ASSISTANTS 4PID**.

- **Generated Markdoc:** `packages/admin/src/content/en/courses/<unit>.mdoc`
- **Extracted Assets:** `packages/admin/src/assets/images/courses/<unit>/`
- **Local Staging:** `python/input/extracted_images/<unit>/`

---

## 1. Setup & Configuration

### Virtual Environment

Activate the virtual environment inside `python/` before running the script directly:

```powershell
# Windows (PowerShell)
.venv\Scripts\Activate.ps1
```

```bash
# macOS / Linux
source .venv/bin/activate
```

> **Note:** On Windows, `.\test.ps1` automatically creates `.venv` and installs the existing requirements before running tests if the environment does not exist yet.

### LLM API Configuration

For `--api` mode, configure credentials via environment variables (in `python/.env` or the repository root `.env`) or pass CLI overrides:

- `LLM_API_KEY` (`--api-key`)
- `LLM_BASE_URL` (`--base-url`, optional; defaults to the OpenAI SDK base URL)
- `LLM_MODEL` (`--model`)

---

## 2. Preparing Source `.pptx` Files

Place source presentations in `python/input/` (or pass a specific file path with `-f`). Source slides should follow these conventions for accurate extraction:

### File Naming
- Presentations must follow the `<unit> - <Title>.pptx` pattern (e.g., `8.2 - Social participation.pptx`, `8 - Introduction.pptx`).
- Dots in the unit number map to hyphens in output paths (`8.2` becomes `8-2.mdoc` and `8-2/`).
- Temporary Microsoft Office lock files (`~$*.pptx`) are ignored automatically.

### Image Alt Text & ARASAAC Pictograms
- **Regular illustrations:** PowerPoint shape descriptions (`Alt Text` / `descr`) populate the Markdown image `alt` text. When absent, `alt` is left empty (`""`) and the model is strictly instructed not to guess or infer it.
- **Asset paths:** Image filenames (`slide_<N>_<ShapeName>.<ext>`) remain separate from `alt` text and are resolved to `@admin-assets/images/courses/<unit>/...` during post-processing.
- **ARASAAC pictograms:** Descriptions beginning with a numeric ARASAAC ID on the first line are represented as `{% arasaac %}` tags instead of being saved as duplicate local image files (subsequent lines in the description provide the `alt` text, falling back to the shape name).

### Written Exercises & Answer Placeholders
- The spatial prompt includes image and text bounds (`X`, `Y`, `W`, `H`) and flags images containing the center of underscore text (`___`) as possible answer boxes.
- The model uses the exercise context to distinguish placeholders (boxes, frames, lines, underscore blanks) from genuine illustrations and converts written answers into full-width `{% textInput label="..." /%}` blocks inside an `{% activity contextForAI="..." %}` at the slide root.
- Each `textInput` receives an exercise-specific accessible `label` in the slide's language, while `activity` holds English AI feedback guidance (`contextForAI`) for all answers together. When translating units later, the Markdoc translation CLI translates the accessible `label` but leaves the English AI guidance unchanged.

### Automatic Slide & Logo Filtering
- **Skipped slides:** Slides containing `BY-NC-SA`, `EACEA`, or `Consortium` (case-insensitive) are skipped automatically.
- **Header logos:** Text-free visual elements in the top 15% of slide 1 or the top 5% of subsequent slides are filtered out. Uncaptioned small artifacts in the extreme top-right margin are also excluded. Binary images appearing in the upper-right header zone on at least two different slides are identified by SHA-256 and excluded everywhere in the presentation before images are written; other illustrations are retained.
- **Text spacing:** Non-breaking and fixed-width spaces in extracted text are normalized to ordinary spaces. Remaining non-breaking spaces and `&nbsp;` entities in the model output are replaced before saving.
- **Quiz merging:** The prompt merges evaluation question/answer pairs and sequential multiple-choice games into a quiz. For games with no wrong answers, each option is marked correct with supportive feedback, even when there are no separate answer slides. Review the generated quiz against the source slides.

---

## 3. Usage

Run commands from the `python/` directory using the PowerShell wrapper (`.\convert_pptx_to_mdoc.ps1`) or Python directly (`python convert_pptx_to_mdoc.py`).

### Unattended Background Runs

The root-level runners support unattended API or manual runs. Always specify `--api` or `--manual` and `-y` (equivalent to `--no-prompt`) so the converter does not wait for interactive input.

**Native Python runner** — use this on servers with Python 3 and the `python/requirements.txt` dependencies installed. The runner checks `PPTX_PYTHON`, `python/.venv`, `.venv`, then `python3`/`python`:

```sh
npm run pptx:bg -- --api -y
npm run pptx:status
npm run pptx:logs
npm run pptx:stop
```

Pass normal converter options after `--`, such as `npm run pptx:bg -- --api -y -f "python/input/8.2 - Social participation.pptx"`. Set `PPTX_PYTHON` to select a specific interpreter.

**Docker Compose runner** — use this when Python is not installed on the server or container isolation is preferred. Set `PPTX_ARGS="--api -y"` in the environment or repository-root `.env` for background execution, or pass arguments directly to a one-shot run:

```sh
npm run pptx:docker:build
PPTX_ARGS="--api -y" npm run pptx:docker:bg
npm run pptx:docker:logs
npm run pptx:docker:stop
npm run pptx:docker:run -- --api -y
```

On Linux, set `HOST_UID` and `HOST_GID` to the host user's numeric IDs before running Compose so generated files are owned by that user. Whenever generated Markdoc contains `{% arasaac %}` tags, run `npm run web:sync-arasaac` from the repository root afterward.

### Preview Prompts (`--dry-run`)

Print prompts without choosing a mode, calling the API, writing files, staging images, or deleting existing assets:

```powershell
.\convert_pptx_to_mdoc.ps1 --dry-run
```

### Convert a Single File (`-f`)

```powershell
.\convert_pptx_to_mdoc.ps1 -f "input/8.2 - Social participation.pptx" --api
```

### Automated API Mode (`--api`)

```powershell
.\convert_pptx_to_mdoc.ps1 --api
# Non-interactive batch run (requires explicit --api or --manual):
.\convert_pptx_to_mdoc.ps1 --api -y
```

- Transient connection, timeout, HTTP 429, and HTTP 5xx failures are retried with exponential backoff and longer waits (under two hours of scheduled waits). Exhausted retries stop the batch with an error.
- Press `Ctrl+C` or send `SIGTERM` to stop after saving current progress. A second signal exits immediately. An in-flight API request may still complete on the server.
- Progress is saved after each extracted slide and after the complete presentation response. The whole presentation is still sent in one request so quiz merging across slides remains intact; an interrupted in-flight request must be repeated.
- Re-run the same command to resume. Checkpoints live at `python/input/extracted_images/<unit>/.pptx-conversion-checkpoint.json` and are removed after the entire batch succeeds. Already completed units are skipped on resume only if their published output and images still match.
- Resume requires unchanged input, converter code, mode, model, endpoint, output locations, and cleanup settings. A saved response also requires an unchanged schema and prompt. If these change, or a checkpoint is invalid, review and remove that unit's checkpoint to restart it. API keys are not stored in checkpoints.
- Images are copied before the final Markdoc is atomically replaced, so an interrupted or failed conversion does not publish an incomplete document.

### Manual Copy-Paste Mode (`--manual`)

Prints each spatial prompt to `stdout` and reads the LLM's Markdoc response from `stdin`:

```powershell
.\convert_pptx_to_mdoc.ps1 --manual
```

After pasting the response, press `Enter`, then `Ctrl+D` (macOS/Linux) or `Ctrl+Z` followed by `Enter` (Windows).
The same checkpoint and resume behavior applies to manual responses.

### Unused Image Cleanup (`--clean-images-only`)

Check or prune unused images for an existing unit without a `.pptx` file or LLM (`8.2` and `8-2` both select `8-2.mdoc`):

```powershell
.\convert_pptx_to_mdoc.ps1 --clean-images-only --unit 8.2 --dry-run
.\convert_pptx_to_mdoc.ps1 --clean-images-only --unit 8.2 --prune-images
```

### ARASAAC Repair Mode (`--replace-arasaac`)

Replace images in an existing `.mdoc` with `{% arasaac %}` tags without a `.pptx` file or LLM, for example when a shape had missing or malformed ARASAAC alt text. Select the file with either `--unit` (English unit) or `-f` (any `.mdoc`, including other locales), and preview with `--dry-run` first:

```bash
npm run pptx:convert -- --unit 8.2 --dry-run --replace-arasaac "slide_2_Picture_3.png=12345:House"
npm run pptx:convert -- -f ../packages/admin/src/content/es/courses/8-2.mdoc --replace-arasaac-file mapping.json
```

`--replace-arasaac` takes an image filename or path, a numeric ARASAAC ID, and non-empty alt text, and can be repeated. The JSON file can be used instead or as well, with each image mapped only once:

```json
{
  "slide_2_Picture_3.png": { "id": "12345", "alt": "House" }
}
```

- Only images forming their own block are replaced, including inside tags such as `{% question %}` and `{% answer %}`.
- Inline or paragraph images, tag attributes, frontmatter, code, comments, and `imageContainer` contents are skipped and reported with their line number for manual review. Mappings that match nothing are also reported.
- When something is replaced in a course unit, unused images are checked as in `--clean-images-only`.

### CLI Options Reference

| Flag | Description |
| :--- | :--- |
| `--api` | Generate Markdoc automatically using the configured LLM API. |
| `--manual` | Print prompts to `stdout` and read Markdoc responses from `stdin`. |
| `--clean-images-only` | Check an existing unit for unused images without converting a PPTX. |
| `--replace-arasaac <image=id:alt>` | Replace an image in an existing `.mdoc` with an ARASAAC tag (repeatable). |
| `--replace-arasaac-file <path>` | Read the replacement mappings from a JSON file. |
| `-f`, `--file <path>` | Process one `.pptx` file instead of scanning `python/input/`, or select the `.mdoc` file to repair. |
| `--unit <unit>` | Unit number for `--clean-images-only` or ARASAAC repair (e.g., `8.2` or `8-2`). |
| `--dry-run` | Print prompts or report unused images without writing or deleting files. |
| `-y`, `--no-prompt` | Disable mode, configuration, and deletion prompts (does not authorize deletion unless `--prune-images` is set). |
| `--prune-images` | Delete detected unused images without confirmation (`--dry-run` always takes precedence). |
| `--api-key`, `--base-url`, `--model` | Override `.env` LLM settings for the current run. |

---

## 4. Post-Processing & Review

- **Sync ARASAAC pictograms:** Whenever the resulting Markdoc contains `{% arasaac %}` tags, run `npm run web:sync-arasaac` from the repository root to execute `packages/web/scripts/sync-arasaac.mjs` and fetch the pictograms.
- **Schema resolution (`llms.txt`):** The `llms.txt` schema (`[https://ai4pid.eu/llms.txt](https://ai4pid.eu/llms.txt)`) is fetched once per process and reused for all files. If retrieval fails in `--manual` or `--dry-run` mode, the manual placeholder is reused until the next run; in `--api` mode, retrieval failure aborts the run rather than sending the placeholder to the LLM. The script's conversion rules take precedence over outdated fetched schema examples for activities, text inputs, and flashcards.
- **Image staging & cleanup:** Extracted images are staged in `python/input/extracted_images/<unit>/` on each conversion and retained for recovery after a failed conversion or for later cleanup, though only images extracted in the current run are copied to `packages/admin/src/assets/images/courses/<unit>/` (dry runs do not write to staging). After saving a unit, unused images in both folders are checked against filenames in the unit's localized course Markdoc files and explicit `<unit>/<filename>` references in other Markdoc files (matching filenames in unrelated units alone do not keep an image).
- **Manual review:** Always review generated Markdoc files, especially the classification of answer boxes vs. illustrations and any remaining blank lines affecting Easy Read paragraph spacing.

---

## 5. Testing

Run the unit test suite (`python/tests/test_convert_pptx_to_mdoc.py`):

```powershell
# Windows (creates .venv and installs requirements automatically if needed)
.\test.ps1
```

```bash
# macOS / Linux (with .venv activated)
python -m unittest discover -s tests
```