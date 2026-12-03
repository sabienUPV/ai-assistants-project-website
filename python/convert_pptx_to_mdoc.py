import argparse
import getpass
import hashlib
import os
import glob
import queue
import re
import sys
import shutil
import threading
from pathlib import Path
from urllib.parse import unquote
from urllib.request import urlopen
from dotenv import load_dotenv
from openai import APIError, OpenAI
from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE_TYPE

# --- Configuration ---
INPUT_DIR = "input"
LOCAL_IMG_DIR = os.path.join(INPUT_DIR, "extracted_images")

# Astro project relative paths
ASSETS_DIR = "../packages/admin/src/assets/images/courses"
CONTENT_DIR = "../packages/admin/src/content/en/courses"

LLMS_SCHEMA_URL = "https://ai4pid.eu/llms.txt"
LLMS_SCHEMA_FALLBACK = "[MANUALLY PASTE THE CONTENT OF YOUR llms.txt HERE]"
_llms_schema_context = None
_llms_schema_error = None

LOGO_Y_THRESHOLD_TITLE = 0.15  # Upper 15% of the slide to filter out header logos in title slide (first slide)
LOGO_Y_THRESHOLD_CONTENT = 0.05  # Upper 5% of the slide to filter out header logos in content slides (subsequent slides)

# Configurable keywords to identify and skip redundant slides (case-insensitive)
SKIP_SLIDE_KEYWORDS = [
    "BY-NC-SA",
    "EACEA",
    "Consortium"
]


def build_parser():
    parser = argparse.ArgumentParser(
        description="Extract PowerPoint slides and convert them to Markdoc."
    )
    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument("--api", action="store_true", help="Generate Markdoc using the LLM API.")
    mode_group.add_argument("--manual", action="store_true", help="Print prompts and read responses from stdin.")
    mode_group.add_argument("--clean-images-only", action="store_true", help="Check an existing unit for unused images without converting a PPTX.")
    parser.add_argument("--api-key", help="Override LLM_API_KEY.")
    parser.add_argument("--base-url", help="Override LLM_BASE_URL.")
    parser.add_argument("--model", help="Override LLM_MODEL.")
    parser.add_argument("-f", "--file", help="Process one .pptx file instead of scanning input/.")
    parser.add_argument("-y", "--no-prompt", action="store_true", help="Disable mode, configuration and deletion prompts; do not delete images unless --prune-images is set.")
    parser.add_argument("--unit", help="Unit number for cleanup-only mode, e.g. 8.2 or 8-2.")
    parser.add_argument("--prune-images", action="store_true", help="Delete detected unused images without confirmation.")
    parser.add_argument("--dry-run", action="store_true", help="Print prompts or report unused images without writing or deleting files.")
    return parser


def resolve_config(args):
    script_dir = Path(__file__).resolve().parent
    for env_path in (script_dir / ".env", script_dir.parent / ".env"):
        if env_path.is_file():
            load_dotenv(env_path)
            break

    return {
        "api_key": args.api_key or os.getenv("LLM_API_KEY"),
        "base_url": args.base_url or os.getenv("LLM_BASE_URL"),
        "model": args.model or os.getenv("LLM_MODEL"),
    }


def read_stderr_input(prompt):
    print(prompt, end="", file=sys.stderr, flush=True)
    return sys.stdin.readline().strip()


def interactive_menu():
    print("\nChoose an execution mode:", file=sys.stderr)
    print("  1. API Mode (Automated)", file=sys.stderr)
    print("  2. Manual Mode (Copy prompt and paste response)", file=sys.stderr)
    while True:
        choice = read_stderr_input("Select 1 or 2: ")
        if choice == "1":
            return "api"
        if choice == "2":
            return "manual"
        print("Please enter 1 or 2.", file=sys.stderr)


def mask_api_key(api_key):
    if len(api_key) <= 4:
        return "*" * len(api_key)
    return f"{api_key[:3]}****{api_key[-4:]}"


def configure_api(args, config):
    interactive = sys.stdin.isatty() and not args.no_prompt
    complete_config = all(config.values())
    edit_requested = False

    if interactive and complete_config:
        print("\nResolved LLM configuration:", file=sys.stderr)
        print(f"  API key: {mask_api_key(config['api_key'])}", file=sys.stderr)
        print(f"  Base URL: {config['base_url']}", file=sys.stderr)
        print(f"  Model: {config['model']}", file=sys.stderr)
        choice = read_stderr_input(
            "Use this configuration? [Y/n] (or 'e' to edit/override manually): "
        ).lower()
        if choice in ("", "y", "yes"):
            return config
        if choice not in ("e", "edit", "n", "no"):
            print("Using the resolved configuration.", file=sys.stderr)
            return config
        edit_requested = True

    if not interactive:
        missing = [name for name in ("api_key", "model") if not config[name]]
        if missing:
            raise ValueError(
                "Missing required API configuration: "
                + ", ".join(missing)
                + ". Set the corresponding LLM_* variable or pass a CLI override."
            )
        return config

    if (not config["api_key"] or edit_requested) and args.api_key is None:
        current = "configured; press Enter to keep it" if config["api_key"] else "required"
        entered = getpass.getpass(f"LLM API key ({current}): ")
        if entered:
            config["api_key"] = entered

    if (not config["base_url"] or edit_requested) and args.base_url is None:
        entered = read_stderr_input(
            f"LLM base URL [{config['base_url'] or 'OpenAI default'}]: "
        )
        if entered:
            config["base_url"] = entered

    if (not config["model"] or edit_requested) and args.model is None:
        entered = read_stderr_input(f"LLM model [{config['model'] or 'required'}]: ")
        if entered:
            config["model"] = entered

    missing = [name for name in ("api_key", "model") if not config[name]]
    if missing:
        raise ValueError("Missing required API configuration: " + ", ".join(missing) + ".")
    return config


def get_llms_schema_context(allow_fallback=False):
    global _llms_schema_context, _llms_schema_error
    if _llms_schema_context is None and _llms_schema_error is None:
        try:
            with urlopen(LLMS_SCHEMA_URL, timeout=10) as response:
                content = response.read().decode("utf-8").strip()
            if not content:
                raise ValueError("The llms.txt response was empty")
            _llms_schema_context = (content, True)
        except Exception as error:
            _llms_schema_error = str(error)

    if _llms_schema_error is not None:
        if not allow_fallback:
            raise ValueError(
                f"Could not retrieve llms.txt from {LLMS_SCHEMA_URL} ({_llms_schema_error}). "
                "Aborting --api run so the manual placeholder is not sent to the LLM."
            )
        if _llms_schema_context is None:
            print(
                f"⚠️ Could not retrieve llms.txt ({_llms_schema_error}); using the manual placeholder.",
                file=sys.stderr,
            )
            _llms_schema_context = (LLMS_SCHEMA_FALLBACK, False)

    return _llms_schema_context


def call_llm_api(prompt_text, config):
    client_options = {"api_key": config["api_key"]}
    if config["base_url"]:
        client_options["base_url"] = config["base_url"]
    client = OpenAI(**client_options)
    print(f"🤖 Sending slides to {config['model']}...", file=sys.stderr)
    results = queue.SimpleQueue()

    def request():
        try:
            response = client.chat.completions.create(
                model=config["model"],
                messages=[{"role": "user", "content": prompt_text}],
                temperature=0.1,
            )
        except BaseException as error:
            # Propagate worker failures, including interrupts, on the main thread.
            results.put((False, error))
        else:
            results.put((True, response))

    worker = threading.Thread(target=request, daemon=True)
    worker.start()
    while worker.is_alive():
        worker.join(timeout=0.2)

    succeeded, response = results.get_nowait()
    if not succeeded:
        raise response

    content = response.choices[0].message.content
    if not content:
        raise ValueError("The LLM API returned an empty response.")

    content = content.strip()
    content = re.sub(
        r"\A(?:\s*<think>.*?</think>\s*)+",
        "",
        content,
        flags=re.IGNORECASE | re.DOTALL,
    )
    content = re.sub(r"\A```(?:markdoc|markdown)?[ \t]*\r?\n", "", content, flags=re.IGNORECASE)
    content = re.sub(r"\r?\n?```[ \t]*\Z", "", content)
    return content.strip()


def sanitize_markdoc_tags(mdoc_text):
    """Escape unescaped double quotes inside top-level Markdoc string attributes."""
    def sanitize_tag(match):
        tag = match.group(0)
        body_start = tag.find(" ") + 1
        body_end = tag.rfind("%}")
        body = tag[body_start:body_end]
        result = []
        index = 0
        nesting = 0

        while index < len(body):
            attribute = re.match(r"[A-Za-z_][\w-]*\s*[:=]\s*\"", body[index:])
            if attribute and nesting == 0:
                opening_quote = index + attribute.end() - 1
                closing_quote = None
                for candidate in range(opening_quote + 1, len(body)):
                    if body[candidate] != '"' or _is_escaped(body, candidate):
                        continue
                    remainder = body[candidate + 1:]
                    if (
                        re.match(r"\s*[A-Za-z_][\w-]*\s*[:=]", remainder)
                        or not remainder.strip()
                    ):
                        closing_quote = candidate
                        break

                if closing_quote is not None:
                    result.append(body[index:opening_quote + 1])
                    for quote_index in range(opening_quote + 1, closing_quote):
                        char = body[quote_index]
                        if char == '"' and not _is_escaped(body, quote_index):
                            result.append("\\")
                        result.append(char)
                    result.append('"')
                    index = closing_quote + 1
                    continue

            char = body[index]
            result.append(char)
            if char in "[{(":
                nesting += 1
            elif char in "]})":
                nesting = max(0, nesting - 1)
            elif char == '"' and nesting > 0:
                next_quote = index + 1
                while next_quote < len(body):
                    if body[next_quote] == '"' and not _is_escaped(body, next_quote):
                        break
                    next_quote += 1
                if next_quote < len(body):
                    result.extend(body[index + 1:next_quote + 1])
                    index = next_quote
            index += 1

        return tag[:body_start] + "".join(result) + tag[body_end:]

    return re.sub(r"\{%.*?%\}", sanitize_tag, mdoc_text, flags=re.DOTALL)


def _is_escaped(text, index):
    backslashes = 0
    index -= 1
    while index >= 0 and text[index] == "\\":
        backslashes += 1
        index -= 1
    return backslashes % 2 == 1


def clean_unused_images(unit_folder, dry_run=False, prune_images=False, no_prompt=False):
    mdoc_path = Path(CONTENT_DIR) / f"{unit_folder}.mdoc"
    if not mdoc_path.is_file():
        raise ValueError(f"Markdoc file not found: {mdoc_path}")

    content_root = Path(CONTENT_DIR).parent.parent
    contents = []
    for path in content_root.rglob("*.mdoc"):
        content = unquote(path.read_text(encoding="utf-8")).casefold().replace("\\", "/")
        is_unit = path.parent.name == "courses" and path.name.casefold() == f"{unit_folder.casefold()}.mdoc"
        contents.append((is_unit, content))
    image_extensions = {
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".tif", ".tiff",
        ".emf", ".wmf", ".x-emf", ".x-wmf", ".avif", ".ico",
    }
    unused = []
    for root in (Path(ASSETS_DIR) / unit_folder, Path(LOCAL_IMG_DIR) / unit_folder):
        if root.is_symlink():
            raise ValueError(f"Refusing to clean a symlinked image directory: {root}")
        if root.is_dir():
            for path in sorted(root.rglob("*")):
                relative_path = path.relative_to(root).as_posix().casefold()
                unit_reference = re.compile(
                    rf"(?<![\w.-]){re.escape(unit_folder.casefold())}/{re.escape(relative_path)}"
                )
                if (path.is_file() and not path.is_symlink()
                        and path.suffix.lower() in image_extensions
                        and not any(
                            (is_unit and path.name.casefold() in content)
                            or unit_reference.search(content)
                            for is_unit, content in contents
                        )):
                    unused.append(path)

    if unused:
        print("Unused image files:", file=sys.stderr)
        for path in unused:
            print(f"  {path}", file=sys.stderr)
        delete = not dry_run and prune_images
        if not dry_run and not prune_images and not no_prompt and sys.stdin.isatty():
            delete = read_stderr_input("Delete these unused images? [y/N]: ").lower() in ("y", "yes")
        if delete:
            for path in unused:
                path.unlink()
                print(f"Deleted: {path}", file=sys.stderr)
        else:
            print("Unused images were not deleted.", file=sys.stderr)
    else:
        print(f"No unused images found for unit {unit_folder}.", file=sys.stderr)

    return bool(re.search(r"\{%\s*arasaac\b", mdoc_path.read_text(encoding="utf-8")))


def remind_arasaac():
    print(
        "ARASAAC tags detected. Run `npm run web:sync-arasaac` from the repository root "
        "to fetch pictograms (runs sync-arasaac.mjs).",
        file=sys.stderr,
    )


def postprocess_and_save(llm_output, unit_str, title_str, unit_folder, output_img_dir,
                         extracted_images=None, prune_images=False, no_prompt=False):
    # --- POST-PROCESSING ---

    # 1. Resolve extracted image paths in Markdown and Markdoc attributes.
    astro_asset_path = f"@admin-assets/images/courses/{unit_folder}"
    extracted_image = r"slide_\d+_[^\"'\s]+\.(?:png|jpe?g|gif|webp|svg)"
    image_names = set(extracted_images if extracted_images is not None else os.listdir(output_img_dir))

    def resolve_markdown_image(match):
        alt, destination = match.groups()
        enclosed = destination.startswith("<") and destination.endswith(">")
        image_path = destination[1:-1] if enclosed else destination
        decoded_destination = unquote(image_path)
        if decoded_destination in image_names or re.fullmatch(extracted_image, decoded_destination, re.IGNORECASE):
            resolved_path = f"{astro_asset_path}/{image_path}"
            return f"![{alt}]({'<' + resolved_path + '>' if enclosed else resolved_path})"
        if (not destination or "." not in destination) and re.fullmatch(
            r"[^/\\]+\.(?:png|jpe?g|gif|webp|svg)", alt, re.IGNORECASE
        ):
            return f"![{alt}]({astro_asset_path}/{alt})"
        return match.group(0)

    processed_mdoc = re.sub(
        r'!\[((?:\\.|[^\]\\])*)\]\((<[^>\n]*>|(?:[^()]|\([^()]*\))*)\)',
        resolve_markdown_image,
        llm_output,
    )
    processed_mdoc = re.sub(
        rf'(\bimage\s*[:=]\s*")({extracted_image})(")',
        rf'\1{astro_asset_path}/\2\3',
        processed_mdoc,
        flags=re.IGNORECASE,
    )
    processed_mdoc = sanitize_markdoc_tags(processed_mdoc)

    # 2. Remove Redundant Slide Titles
    # The LLM may have repeated the slide title at the top of the slide content.
    def clean_slide(match):
        full_slide = match.group(0)
        title = match.group(1).replace(r'\"', '"').strip()

        # Regex to match either titles (e.g., ### Title) or emphasized/bolded titles (e.g., **Title**) at the start of the slide content, allowing for optional whitespace and newlines
        # Regex explanation:
        # - (%}}\s*) : Captures the closing slide tag and any whitespace after it
        # - (?:#|\*)* : Non-capturing group to match any number of '#' or '* characters (for titles, emphasized or bolded text)
        # - \s*{re.escape(title)}\s* : Matches the slide title with optional whitespace around it
        # - (?:\*)* : Optionally matches closing '*' characters (any number of them, for both '*' and '**') in case the title was bolded or emphasized
        # - \n+ : Matches one or more newlines after the title
        pattern = rf'(%}}\s*)(?:#|\*)*\s*{re.escape(title)}\s*(?:\*)*\s*\n+'
        cleaned_content = re.sub(pattern, r'\1', full_slide, flags=re.IGNORECASE)
        return cleaned_content

    # Capture the entire slide block and its title for processing
    # Regex explanation:
    # - {%\s*slide\s+title="([^"]+)"[^%]*%} : Matches the opening slide tag and captures the title
    # - .*? : Non-greedy match for any content inside the slide
    # - {%\s*/slide\s*%} : Matches the closing slide tag
    slide_pattern = r'{%\s*slide\s+title="((?:\\.|[^"\\])*)"[^%]*%}.*?{%\s*/slide\s*%}'
    processed_mdoc = re.sub(slide_pattern, clean_slide, processed_mdoc, flags=re.DOTALL)

    # 3. Append Frontmatter
    frontmatter = f"---\nunit: '{unit_str}'\ntitle: '{title_str}'\n---\n\n"
    final_mdoc = re.sub(r"\u00a0|&nbsp;", " ", frontmatter + processed_mdoc, flags=re.IGNORECASE)

    # 3. Save the final .mdoc file
    os.makedirs(CONTENT_DIR, exist_ok=True)
    mdoc_file_path = os.path.join(CONTENT_DIR, f"{unit_folder}.mdoc")
    with open(mdoc_file_path, "w", encoding="utf-8") as f:
        f.write(final_mdoc)
    print(f"✔️ Saved final Markdoc to: {mdoc_file_path}", file=sys.stderr)

    # 4. Copy images to the Astro assets directory
    final_img_dir = os.path.join(ASSETS_DIR, unit_folder)
    os.makedirs(final_img_dir, exist_ok=True)

    copied_count = 0
    for img_file in sorted(extracted_images if extracted_images is not None else os.listdir(output_img_dir)):
        src_path = os.path.join(output_img_dir, img_file)
        dest_path = os.path.join(final_img_dir, img_file)
        shutil.copy2(src_path, dest_path)
        copied_count += 1

    print(f"✔️ Copied {copied_count} images to: {final_img_dir}", file=sys.stderr)
    print(f"🎉 Unit {unit_str} fully processed and integrated!", file=sys.stderr)
    return clean_unused_images(unit_folder, prune_images=prune_images, no_prompt=no_prompt)


def extract_rich_text(shape):
    """
    Extracts text from a shape while preserving line breaks and 
    translating native PowerPoint bold formatting to Markdown.
    Merges consecutive bold runs to prevent fragmentation (e.g. **w** **o** **rd**).
    """
    if not getattr(shape, "has_text_frame", False) or not shape.has_text_frame:
        return ""
        
    paragraphs_text = []
    for p in shape.text_frame.paragraphs:
        p_text = ""
        merged_runs = []
        
        # 1. Merge consecutive runs with the same bold formatting
        for run in p.runs:
            if not run.text:
                continue
            
            is_bold = bool(run.font.bold)
            
            if merged_runs and merged_runs[-1]['bold'] == is_bold:
                merged_runs[-1]['text'] += run.text
            else:
                merged_runs.append({'text': run.text, 'bold': is_bold})
                
        # 2. Apply markdown formatting to the merged runs
        for item in merged_runs:
            text = item['text'].translate(str.maketrans("\u00a0\u202f\u2007", "   "))
            if item['bold'] and text.strip():
                # Extract surrounding whitespace to place the markdown tags tightly around the word
                stripped = text.strip()
                left_space = text[:len(text)-len(text.lstrip())]
                right_space = text[len(text.rstrip()):]
                p_text += f"{left_space}**{stripped}**{right_space}"
            else:
                p_text += text
                
        cleaned_p_text = re.sub(r" +", " ", p_text).strip()
        if cleaned_p_text:
            # If the paragraph has a level > 0, it was likely a sub-list in PPT.
            # We add a hyphen to help the LLM identify it as a bullet point.
            if p.level > 0:
                cleaned_p_text = f"- {cleaned_p_text}"
            paragraphs_text.append(cleaned_p_text)
            
    return " \\n ".join(paragraphs_text)


def extract_pptx_data(mode, dry_run, config, selected_file=None, prune_images=False, no_prompt=False):
    """
    Extract slide text and images, then route generated prompts through the chosen mode.
    """
    # Find all .pptx files, ignoring Microsoft Office temporary lock files (~$)
    if selected_file:
        candidate = Path(selected_file)
        if not candidate.is_file():
            candidate = Path(INPUT_DIR) / selected_file
        if not candidate.is_file() or candidate.suffix.lower() != ".pptx":
            print(f"❌ Input file not found or is not a .pptx file: {selected_file}", file=sys.stderr)
            return 1
        pptx_files = [str(candidate)]
    else:
        pptx_files = [
            f for f in glob.glob(os.path.join(INPUT_DIR, "*.pptx"))
            if not os.path.basename(f).startswith("~$")
        ]

    if not pptx_files:
        print(f"⚠️ No valid .pptx files found in '{INPUT_DIR}'.", file=sys.stderr)
        return 0

    # Regex to enforce patterns like: "8 - Name.pptx", "8.2 - Name.pptx", "8.2.1 - Name.pptx", etc.
    filename_pattern = re.compile(r'^(?P<unit>\d+(?:\.\d+)*)\s*-\s*(?P<title>.+)\.pptx$')

    arasaac_found = False
    for pptx_path in pptx_files:
        filename = os.path.basename(pptx_path)
        
        match = filename_pattern.match(filename)
        if not match:
            print(f"⚠️ SKIPPED: '{filename}' does not match the 'Unit - Title.pptx' format (e.g. '8.2 - Social participation.pptx')", file=sys.stderr)
            continue
            
        unit_str = match.group('unit')      # e.g., "8.2"
        title_str = match.group('title')    # e.g., "Social participation and AI"
        unit_folder = unit_str.replace('.', '-') # e.g., "8-2"
        
        print(f"\n{'='*60}", file=sys.stderr)
        print(f"🚀 Processing: Unit {unit_str} - {title_str}", file=sys.stderr)
        print(f"{'='*60}", file=sys.stderr)
        
        # Local temp directory for images before post-processing
        output_img_dir = os.path.join(LOCAL_IMG_DIR, unit_folder)
        if not dry_run:
            os.makedirs(output_img_dir, exist_ok=True)
        extracted_images = set()
        
        spatial_data_output = []
        slide_elements = []
        corner_hash_slides = {}

        try:
            prs = Presentation(pptx_path)
            slide_width = prs.slide_width
            slide_height = prs.slide_height

            for i, slide in enumerate(prs.slides):
                # Determine logo filter threshold based on slide index
                logo_threshold = LOGO_Y_THRESHOLD_TITLE if i == 0 else LOGO_Y_THRESHOLD_CONTENT
                
                # --- 1. PRE-SCAN: Check for skip keywords ---
                def get_full_slide_text(shape):
                    """Recursively aggregates all text from a shape and its grouped children."""
                    text = ""
                    if getattr(shape, 'shape_type', None) == MSO_SHAPE_TYPE.GROUP:
                        for sub_shape in shape.shapes:
                            text += get_full_slide_text(sub_shape)
                        return text
                    
                    if getattr(shape, "has_text_frame", False) and shape.has_text_frame:
                        text += " ".join([p.text.strip() for p in shape.text_frame.paragraphs]) + " "
                    return text

                full_slide_text = ""
                for shape in slide.shapes:
                    full_slide_text += get_full_slide_text(shape)
                
                skip_slide_checks = [(kw, kw.lower() in full_slide_text.lower()) for kw in SKIP_SLIDE_KEYWORDS]
                
                skip_slide = any(x[1] for x in skip_slide_checks)
                if skip_slide:
                    matched_keywords = [x[0] for x in skip_slide_checks if x[1]]
                    print(f"⏭️ Skipping slide {i+1} (Matched keywords: {matched_keywords})", file=sys.stderr)
                # --------------------------------------------

                if not skip_slide:
                    print(f"⚙️ Parsing Slide {i+1}...", file=sys.stderr)
                elements = []
                
                # --- 2. EXTRACTION: Process shapes and physical images ---
                def process_shape(shape):
                    """
                    Recursively processes shapes, extracting rich text, native pictures, 
                    and hidden blipFill image blobs.
                    """
                    # Handle grouped shapes by entering them recursively
                    if getattr(shape, 'shape_type', None) == MSO_SHAPE_TYPE.GROUP:
                        for sub_shape in shape.shapes:
                            process_shape(sub_shape)
                        return

                    # Ignore elements missing dimensional data
                    if not all(hasattr(shape, attr) for attr in ['top', 'left', 'width', 'height']):
                        return
                        
                    # Calculate center relative coordinates (0.0 to 1.0) for accurate alignment
                    center_x = (shape.left + (shape.width / 2)) / slide_width
                    center_y = (shape.top + (shape.height / 2)) / slide_height
                    top_y = shape.top / slide_height  # Kept strictly for the top-logo filter
                    right_x = (shape.left + shape.width) / slide_width
                    width = shape.width / slide_width
                    height = shape.height / slide_height
                    
                    shape_type = getattr(shape, 'shape_type', None)
                    name = getattr(shape, 'name', 'Element').replace(" ", "_")
                    descr_values = shape._element.xpath(".//p:cNvPr/@descr")
                    descr = descr_values[0] if descr_values else ""
                    
                    text_content = extract_rich_text(shape)
                    
                    filtered_corner = not text_content and (
                        top_y < logo_threshold or (
                            not descr.strip() and top_y < 0.12 and right_x > 0.80
                            and width < 0.18 and height < 0.18
                        )
                    )

                    descr_lines = descr.splitlines()
                    if descr_lines and re.fullmatch(r"\d+", descr_lines[0].strip()):
                        if filtered_corner:
                            return
                        arasaac_id = descr_lines[0].strip()
                        arasaac_alt = " ".join(
                            line.strip() for line in descr_lines[1:] if line.strip()
                        )
                        if len(descr_lines) == 1:
                            arasaac_alt = name
                        elements.append({
                            "type": "Arasaac",
                            "content": f'[ID: {arasaac_id}, Alt: "{arasaac_alt}"]',
                            "x": center_x,
                            "y": center_y,
                            "width": shape.width / slide_width,
                            "height": shape.height / slide_height,
                        })
                        return
                        
                    if text_content:
                        elements.append({
                            "type": "Text", 
                            "content": text_content, 
                            "x": center_x, 
                            "y": center_y,
                            "width": shape.width / slide_width,
                            "height": shape.height / slide_height,
                        })
                    else:
                        blob = None
                        ext = "png"
                        
                        # 2A. Standard rasterized image (<p:pic>)
                        if shape_type == MSO_SHAPE_TYPE.PICTURE or hasattr(shape, "image"):
                            blob = shape.image.blob
                            ext = getattr(shape.image, "ext", "png")
                            
                        # 2B. Vector shape with a hidden image fill (Picture Fill) OR horizontal separator line
                        elif shape_type in [MSO_SHAPE_TYPE.FREEFORM, MSO_SHAPE_TYPE.AUTO_SHAPE, MSO_SHAPE_TYPE.LINE]:
                            if hasattr(shape, "fill") and getattr(shape.fill, "type", None) == 6:
                                try:
                                    # Navigate XML tree to find the relation ID (rId)
                                    blips = shape._element.xpath('.//a:blip')
                                    if blips:
                                        rId = blips[0].get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed')
                                        if rId:
                                            # Extract raw physical file via SlidePart relationships
                                            rel = shape.part.rels[rId]
                                            image_part = rel.target_part
                                            blob = image_part.blob
                                            
                                            # Attempt to extract actual extension from content type
                                            c_type = getattr(image_part, "content_type", "")
                                            ext = c_type.split('/')[-1] if '/' in c_type else "png"
                                except Exception as e:
                                    print(f"⚠️ Could not extract physical image from {name}: {e}", file=sys.stderr)
                            else:
                                if filtered_corner:
                                    return
                                # Check if it's a horizontal line
                                rel_width = shape.width / slide_width
                                rel_height = shape.height / slide_height

                                # A horizontal line is usually wide (> 15% of slide) and thin (< 2% height)
                                if rel_width > 0.15 and rel_height < 0.02:
                                    elements.append({
                                        "type": "Separator", 
                                        "content": "---", 
                                        "x": center_x, 
                                        "y": center_y
                                    })
                                elif (
                                    shape_type in [MSO_SHAPE_TYPE.FREEFORM, MSO_SHAPE_TYPE.AUTO_SHAPE]
                                    and hasattr(shape, "line")
                                    and getattr(getattr(shape.line, "fill", None), "type", None) == 1
                                    and rel_width > 0.15
                                    and rel_height > 0.15
                                ):
                                    elements.append({
                                        "type": "CardFrame",
                                        "content": f"[{name}]",
                                        "x": center_x,
                                        "y": center_y,
                                        "width": rel_width,
                                        "height": rel_height,
                                    })
                                else:
                                    # Pure vector path without image fill, and not a horizontal line. We just include a placeholder with the type of element for the LLM to handle.
                                    elements.append({"type": "Vector", "content": f"[{name}]", "x": center_x, "y": center_y})
                        
                        # Buffer images until repeated header assets have been identified.
                        if blob:
                            image_name = f"slide_{i+1}_{name}.{ext}"
                            image_hash = hashlib.sha256(blob).hexdigest()
                            if right_x >= 0.72 and top_y <= 0.18 and width <= 0.25 and height <= 0.25:
                                corner_hash_slides.setdefault(image_hash, set()).add(i)
                                
                            # Prepare clean Markdown image syntax for LLM context (paths resolved in post-processing)
                            image_alt = " ".join(
                                line.strip() for line in descr.splitlines() if line.strip()
                            )
                            image_alt = image_alt.replace("\\", "\\\\").replace("[", "\\[").replace("]", "\\]")
                            image_destination = f"<{image_name}>" if any(c in image_name for c in "() ") else image_name
                            elements.append({
                                "type": "Image", 
                                "content": f"![{image_alt}]({image_destination})",
                                "x": center_x, 
                                "y": center_y,
                                "width": shape.width / slide_width,
                                "height": shape.height / slide_height,
                                "top_y": top_y,
                                "right_x": right_x,
                                "descr": descr,
                                "hash": image_hash,
                                "blob": blob,
                                "name": image_name,
                                "filtered_corner": filtered_corner,
                            })

                for shape in slide.shapes:
                    process_shape(shape)

                slide_elements.append((i, skip_slide, elements))

            repeated_corner_hashes = {
                image_hash for image_hash, slides in corner_hash_slides.items() if len(slides) >= 2
            }
            for i, skip_slide, elements in slide_elements:
                if skip_slide:
                    continue
                elements = [
                    el for el in elements
                    if el["type"] != "Image"
                    or (not el["filtered_corner"] and el["hash"] not in repeated_corner_hashes)
                ]
                for el in elements:
                    if el["type"] == "Image" and not dry_run:
                        with open(os.path.join(output_img_dir, el["name"]), "wb") as f:
                            f.write(el["blob"])
                        extracted_images.add(el["name"])
                spatial_data_output.append(f"\n--- SLIDE {i + 1} ---")
                # Sort spatially by center point: top-to-bottom (Y), then left-to-right (X)
                elements.sort(key=lambda e: (round(e["y"], 2), e["x"]))

                for el in elements:
                    if el["type"] in ("Text", "Image", "CardFrame", "Arasaac"):
                        hint = ""
                        if el["type"] == "Image":
                            for text in elements:
                                if (
                                    text["type"] == "Text"
                                    and re.search(r"_{3,}", text["content"])
                                    and abs(text["x"] - el["x"]) <= el["width"] / 2
                                    and abs(text["y"] - el["y"]) <= el["height"] / 2
                                ):
                                    hint = " [Possible answer box: contains text with underscores]"
                                    break
                        spatial_data_output.append(
                            f"[X:{el['x']:.2f}, Y:{el['y']:.2f}, "
                            f"W:{el['width']:.2f}, H:{el['height']:.2f}] "
                            f"{el['type']}: {el['content']}{hint}"
                        )
                    else:
                        spatial_data_output.append(
                            f"[X:{el['x']:.2f}, Y:{el['y']:.2f}] "
                            f"{el['type']}: {el['content']}"
                        )

        except Exception as e:
            print(f"❌ Error processing {filename}: {e}", file=sys.stderr)
            continue
            
        # --- GENERATE PROMPT (stdout) ---
        schema_content, schema_found = get_llms_schema_context(
            allow_fallback=(mode == "manual" or dry_run)
        )

        prompt_text = f"""System Role:
You are an expert frontend developer and content architect. Your task is to convert a spatial coordinate map extracted from PowerPoint slides into a structured Markdoc (.mdoc) file for an e-training platform.

Context & Schema:
Below is the schema and custom tags you must use. 

<schema>
{schema_content}
</schema>

Spatial Mapping Rules:
You will receive raw data representing elements on slides. Each element has an [X, Y] coordinate representing its geometric center (0.0 to 1.0). 
* X=0.0 is the far left, X=1.0 is the far right. 
* Y=0.0 is the top, Y=1.0 is the bottom.

You must apply these logical rules to build the Markdoc layout:
If the fetched schema or its examples conflict with Rules 9, 10, or 12, follow those rules for activity, textInput, and flashcard. In particular, never put contextForAI on textInput, even if an older example does so.

1. Attribute Quote Safety: If a slide title or any attribute value contains a double quote (`"`), escape each inner quote as `\\\"` and keep the opening and closing attribute quotes unescaped. For example: `title="GAME: \\\"We're meeting for drinks at 7 pm\\\""`.
2. Slideshow Wrapping: Wrap the output in a single {{% slideshow %}} component. By default, wrap each `--- SLIDE X ---` in a {{% slide title="[Extracted Title]" %}} tag. Quiz merging described in Rule 11 is the exception to the one-slide-to-one-Markdoc-slide rule. The title is usually the text element with the lowest Y value.
3. Column Layouts (The X Axis): When an illustration lies on one side (X <= 0.35 or X >= 0.65) alongside body text on the opposite side, use a two-column {{% columns %}} layout. Preserve left-to-right visual order: the left-hand element is in the first {{% column %}}, the right-hand element in the second. Use the element bounds and slide context, not only center points, to identify side-by-side content; a text block can extend lower and have a larger center Y than its illustration. Close columns before full-width activities as required by Rule 9.
4. Paragraph Splitting (The Y Axis): A text block may contain multiple paragraphs separated by ` \\n `. Keep body text and a neighboring side illustration together in columns even if their center Y values differ. If multiple images are stacked vertically on one side and a single multi-paragraph text block is on the other, split the text by `\\n` and pair paragraphs with their corresponding images based on vertical position in separate {{% columns %}} blocks, preserving left-to-right order.
5. Verbatim Easy Read Paragraph Spacing - CRITICAL: NEVER rewrite, paraphrase, summarize, add, or omit any words from the source text, except for option prefixes and supportive feedback as described in Rule 11, and splitting and adapting blank-containing prompts as described in Rule 12. Separate every standalone sentence, paragraph, and lead-in with a blank line (`\\n\\n`) so Markdoc renders distinct `<p>` blocks for Easy Read accessibility. For mid-sentence line wraps where ` \\n ` splits an incomplete sentence across lines (for example, `"Say what you **need,** the **place** and \\n the **time**"`), join the lines into one continuous sentence with a single space. Keep bullet lists (`- ...`) grouped together, with blank lines before and after each list.
6. Rich Text Preservation: Preserve Markdown bold (`**text**`) and bullets (`- text`) from the extracted text exactly in the final output.
7. Images and ARASAAC: Render regular illustrations using the supplied Markdown image syntax, preserving the filename in the destination. Use the supplied `descr` as alt text when present; when absent, leave alt text empty. Never invent, guess, or infer image alt text from slide text or context when no `descr` is provided. Do not alter filenames. For each `Arasaac: [ID: ..., Alt: "..."]` element, render a `{{% arasaac %}}` tag instead of Markdown image syntax, using the required `#<ID>` shortcut (equivalent to `id="<ID>"`) and required `alt` attribute. Add `size` in pixels only when the visual layout calls for a non-default size; otherwise use the schema default. Preserve the pictogram's spatial position in layouts such as `{{% columns %}}` and follow the quiz rules for question and answer illustrations. Never put an ARASAAC tag inside `{{% textInput %}}` or an invented non-card wrapper, and do not wrap it in a flashcard unless the slide genuinely contains a set of physical classroom game cards. Answer placeholders are the exception described in Rule 12.
8. Title Deduplication: Once a text block is used as the slide's `title` attribute, do not repeat it inside the slide body (for example, do not write `### Title` or `**Title**` at the top).
9. Full-Width Interactive Components: Place each `{{% activity %}}` at the slide root, outside columns, with its immediate action prompts and `{{% textInput %}}` blocks inside it. Close any context or illustration columns before the activity. Standalone textInput blocks must also be full-width and outside columns. Follow Rule 11 for quizzes.
10. Semantic Flashcard Conversion: Use `{{% flashcard %}}` strictly and exclusively for sets of printable, cuttable physical classroom game cards that learners with intellectual disabilities hold up or select, such as 2–4 parallel cards representing actions, feelings, needs, or scenarios. Do not use flashcards merely because a title contains "card" (for example, "My reflection card") or a frame is visible. Never wrap slide instructions, tips, callouts, or answer placeholders in flashcards.
11. Semantic Quiz Merging: Merge both evaluation quizzes (`Question N` / `True or False N` followed by `Answer N` slides) and sequential multiple-choice game or reflection slides (`Title 1/N` through `Title N/N`, with a situation and labeled options such as A) through D)), even without Answer slides or when instructions say there are no wrong answers. Merge the sequential questions into a single `{{% quiz %}}` block directly inside `{{% slideshow %}}` (DO NOT wrap `{{% quiz %}}` inside a `{{% slide %}}` tag, because each `{{% question %}}` renders its own slide). The quiz cover defaults to false; omit `cover=true` when the slideshow already has an opening title slide. Map each question's main illustration, excluding header logos, to its `image` attribute. For evaluation quizzes, set `isCorrect` from the Answer slide and place extra feedback from that slide in the correct answer's `explanation`. For open-ended, no-wrong-answer games, use clean option text (strip A), B), etc. prefixes where appropriate), set `isCorrect=true` on every option, and give every option a brief supportive `explanation` in the slide's language acknowledging the learner's choice. Never attach an image from an `Answer N` slide to only one answer choice, because that reveals the correct answer before the learner clicks. Only set `answers[].image` when every option has a corresponding choice pictogram, such as using the shared True and False icons from the instructions slide for every option with that text; otherwise omit `answers[].image` for all options. This is the exception to Rule 2's one-to-one slide mapping.
12. Written Answers and Reflection: Replace underscore blanks or drawn lines/boxes intended for learners to write in with full-width, self-closing `{{% textInput label="..." /%}}` blocks, not inline inputs. Put the exercise's visible prompts and all its inputs in one `{{% activity contextForAI="..." %}}` at the slide root, outside columns. Do not render corresponding placeholders as images, separators, or flashcards. Use one input per distinct question or blank. Split a sentence with multiple blanks into separate clear clause prompts, one idea per line, each followed by its own input. Preserve the original meaning and words where possible while adapting punctuation for readability. Set each label to a concise accessible name in the slide's language identifying that answer; set the activity's contextForAI to helpful English guidance tailored to the exercise that evaluates all fields together and accepts personal answers without inventing a single correct answer. For example:

{{% activity contextForAI="Consider the learner's chosen activity and personal reason together. Accept their own answer." %}}
AI could help me with:

{{% textInput label="AI could help me with" /%}}

Because:

{{% textInput label="Because" /%}}
{{% /activity %}}

Use the slide text, coordinates and dimensions to decide whether an Image, CardFrame, Vector or Separator is an answer area. A "Possible answer box" hint only indicates an image overlapping underscore text; it is not proof. A plain empty box near a request to write can also be an answer area. Preserve genuine illustrations and decorative cards, and do not create inputs on slides that do not ask learners to write. This rule takes precedence over Rules 7 and 10 for answer placeholders.

Input Data:
Process the following slides and generate the clean Markdoc code. Do not include explanations, just output the .mdoc code.

<input>
{chr(10).join(spatial_data_output)}
</input>
"""

        print("\n" + "="*60, file=sys.stderr)
        print("✅ Parsing complete! Generated prompt for LLM.", file=sys.stderr)
        if mode == "manual" or dry_run:
            print("Copy the text below (stdout) and paste it into your LLM.", file=sys.stderr)
        if schema_found:
            print("The schema was successfully retrieved from " + LLMS_SCHEMA_URL, file=sys.stderr)
        else:
            print("⚠️ The schema could not be retrieved; You need to manually paste it into the prompt BEFORE submitting it to the LLM.", file=sys.stderr)
        print("="*60 + "\n", file=sys.stderr)
        
        if mode == "manual" or dry_run:
            print(prompt_text)
            sys.stdout.flush()

        if dry_run:
            if (Path(CONTENT_DIR) / f"{unit_folder}.mdoc").is_file():
                arasaac_found |= clean_unused_images(unit_folder, dry_run=True)
            else:
                print(f"No existing Markdoc for unit {unit_folder}; skipping image cleanup check.", file=sys.stderr)
            continue

        if mode == "api":
            try:
                llm_output = call_llm_api(prompt_text, config)
            except APIError as e:
                print(f"❌ LLM API request failed for {filename}: {e}", file=sys.stderr)
                continue
            except ValueError as e:
                print(f"❌ LLM response failed for {filename}: {e}", file=sys.stderr)
                continue
        else:
            # --- WAIT FOR USER INPUT ---
            print("\n" + "="*60, file=sys.stderr)
            print("📥 Paste the LLM's Markdoc response here.", file=sys.stderr)
            print("Press Enter, then either Ctrl+D (Linux/macOS) or Ctrl+Z then Enter again (Windows) when finished.", file=sys.stderr)
            print("="*60, file=sys.stderr)

            # Read input, remove leftover Windows EOF characters (Ctrl+Z), and strip whitespace
            llm_output = sys.stdin.read().replace('\x1a', '').strip()
        
        if not llm_output:
            print("⚠️ No output provided. Skipping post-processing for this file.", file=sys.stderr)
            continue
            
        print("\n🔄 Starting post-processing...", file=sys.stderr)
        arasaac_found |= postprocess_and_save(
            llm_output, unit_str, title_str, unit_folder, output_img_dir,
            extracted_images, prune_images, no_prompt,
        )

    if arasaac_found:
        remind_arasaac()
    return 0

def main():
    try:
        parser = build_parser()
        cli_args = parser.parse_args()
        if cli_args.clean_images_only:
            if not cli_args.unit or not re.fullmatch(r"\d+(?:[.-]\d+)*", cli_args.unit):
                parser.error("--clean-images-only requires --unit with a unit number, e.g. 8.2 or 8-2.")
            if cli_args.file:
                parser.error("--file cannot be used with --clean-images-only; select a unit with --unit.")
            has_arasaac = clean_unused_images(
                cli_args.unit.replace(".", "-"), cli_args.dry_run,
                cli_args.prune_images, cli_args.no_prompt,
            )
            if has_arasaac:
                remind_arasaac()
            return 0
        if cli_args.unit:
            parser.error("--unit is only used with --clean-images-only.")
        resolved_config = resolve_config(cli_args)

        if cli_args.api:
            selected_mode = "api"
        elif cli_args.manual or cli_args.dry_run:
            selected_mode = "manual"
        elif cli_args.no_prompt:
            print("--no-prompt requires an explicit --api or --manual mode.", file=sys.stderr)
            return 1
        elif sys.stdin.isatty():
            selected_mode = interactive_menu()
        else:
            parser.error("Choose --api or --manual when stdin is not interactive.")

        if selected_mode == "api" and not cli_args.dry_run:
            resolved_config = configure_api(cli_args, resolved_config)
        exit_code = extract_pptx_data(
            selected_mode,
            cli_args.dry_run,
            resolved_config,
            cli_args.file,
            cli_args.prune_images,
            cli_args.no_prompt,
        )
    except KeyboardInterrupt:
        print("\n⚠️ Extraction cancelled by user.", file=sys.stderr)
        exit_code = 130
    except (ValueError, OSError, APIError) as error:
        print(f"❌ {error}", file=sys.stderr)
        exit_code = 1
    return exit_code


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\n⚠️ Extraction cancelled by user.", file=sys.stderr)
        sys.exit(130)