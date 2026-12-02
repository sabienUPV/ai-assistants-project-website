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
the center of underscore text as possible answer boxes. The model must use the exercise
context to distinguish placeholders from illustrations and convert written
answers to full-width `textInput` blocks. Each input has an exercise-specific
accessible label and English AI feedback guidance. Review generated Markdoc,
especially the classification of boxes and any remaining blank lines.
The Markdoc translation CLI translates the accessible label but leaves the
English AI guidance unchanged.

Run the unit tests on Windows with `.\test.ps1`. The runner creates a virtual
environment if needed and installs the existing requirements before testing.