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
without choosing a mode or writing final content:

```powershell
.\convert_pptx_to_mdoc.ps1 --dry-run
```

The `llms.txt` schema is fetched once per process and reused for all files.
If retrieval fails in manual or dry-run mode, the manual placeholder is reused
until the next run. In API mode, retrieval failure aborts the run rather than
sending the placeholder to the LLM.
Press Ctrl+C to stop the batch, including while waiting for an LLM response.
The in-flight request may still complete on the server.

The spatial prompt includes image and text bounds and flags images containing
the center of underscore text as possible answer boxes. PowerPoint shape
descriptions provide image alt text; descriptions beginning with a numeric
ARASAAC ID are represented as pictograms and are not saved as duplicate local
images. The model must use the exercise context to distinguish placeholders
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