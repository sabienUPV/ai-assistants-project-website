# Python tools

Activate the virtual environment:

```powershell
# Windows:
.venv\Scripts\Activate.ps1
```
```shell
# macOS/Linux:
source .venv/bin/activate
```

Run the conversion script from this directory. Use `--dry-run` to print prompts
without choosing a mode, calling the API, writing files, or deleting images:

```powershell
.\convert_pptx_to_mdoc.ps1 --dry-run
```

After saving a unit, the converter lists unused images in both
`packages/admin/src/assets/images/courses/<unit>` and
`python/input/extracted_images/<unit>`. It checks filenames in the unit's
localized course Markdoc files and explicit references to the unit's image
folder in other Markdoc files. Matching filenames in unrelated units alone do
not keep an image.
It asks before deleting; in a non-interactive session it leaves the files
untouched unless `--prune-images` is specified. `-y` / `--no-prompt` disables
mode, configuration, and deletion prompts but does not authorize deletion.
Select `--api` or `--manual` when using it. Manual mode still reads the Markdoc
response from standard input.

To check an existing unit without a PPTX or LLM, select its unit number
(`8.2` and `8-2` both select `8-2.mdoc`):

```powershell
.\convert_pptx_to_mdoc.ps1 --clean-images-only --unit 8.2 --dry-run
.\convert_pptx_to_mdoc.ps1 --clean-images-only --unit 8.2 --prune-images
```

`--prune-images` can also be used during conversion. `--dry-run` always takes
precedence over deletion and checks an existing unit's Markdoc if available.
Extracted images are staged again on each conversion. The staging folder is
retained for recovery after a failed conversion or for later cleanup, but only
images extracted in the current run are copied to the Astro assets folder.
Dry runs do not write to staging.

If the resulting Markdoc contains `arasaac` tags, run
`npm run web:sync-arasaac` from the repository root to execute
`packages/web/scripts/sync-arasaac.mjs` and fetch the pictograms.

The `llms.txt` schema is fetched once per process and reused for all files.
If retrieval fails in manual or dry-run mode, the manual placeholder is reused
until the next run. In API mode, retrieval failure aborts the run rather than
sending the placeholder to the LLM.
Press Ctrl+C to stop the batch, including while waiting for an LLM response.
The in-flight request may still complete on the server.

The spatial prompt includes image and text bounds and flags images containing
the center of underscore text as possible answer boxes. PowerPoint shape
descriptions provide regular image alt text; when absent, alt text is empty
and the model is instructed not to guess it. Image filenames remain separate
from alt text and are resolved to Astro asset paths. Descriptions beginning
with a numeric ARASAAC ID are represented as pictograms and are not saved as
duplicate local images. The model must use the exercise context to distinguish placeholders
from illustrations and convert written answers to full-width `textInput` blocks
inside an `activity`. Each input has
an exercise-specific accessible label; the activity holds English AI feedback
guidance for all answers together. Review generated Markdoc,
especially the classification of boxes and any remaining blank lines.
The conversion rules take precedence over outdated fetched schema examples for
activities, text inputs, and flashcards.
The Markdoc translation CLI translates the accessible label but leaves the
English AI guidance unchanged.

Run the unit tests on Windows with `.\test.ps1`. The runner creates a virtual
environment if needed and installs the existing requirements before testing.