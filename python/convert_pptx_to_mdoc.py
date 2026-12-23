import argparse
import base64
import binascii
import getpass
import hashlib
import json
import os
import glob
import queue
import re
import signal
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import unquote
from urllib.request import urlopen
from dotenv import load_dotenv
from openai import APIConnectionError, APIError, APIStatusError, OpenAI
from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE_TYPE

# --- Configuration ---
SCRIPT_DIR = Path(__file__).resolve().parent
INPUT_DIR = str(SCRIPT_DIR / "input")
LOCAL_IMG_DIR = str(SCRIPT_DIR / "input" / "extracted_images")

ASSETS_DIR = str(SCRIPT_DIR.parent / "packages" / "admin" / "src" / "assets" / "images" / "courses")
CONTENT_DIR = str(SCRIPT_DIR.parent / "packages" / "admin" / "src" / "content" / "en" / "courses")

LLMS_SCHEMA_URL = "https://ai4pid.eu/llms.txt"
LLMS_SCHEMA_FALLBACK = "[MANUALLY PASTE THE CONTENT OF YOUR llms.txt HERE]"
_llms_schema_context = None
_llms_schema_error = None
RETRY_DELAYS = (1, 2, 4, 8, 16, 30, 60, 300, 900, 1800, 3600)
_stop_event = threading.Event()
_stop_signal = None
_waiting_for_input = False


class ConversionInterrupted(KeyboardInterrupt):
    pass


def check_interrupted():
    if _stop_event.is_set():
        raise ConversionInterrupted()


@contextmanager
def interrupt_handlers():
    global _stop_signal
    _stop_event.clear()
    _stop_signal = None

    def handle_signal(signum, _frame):
        global _stop_signal
        if _stop_event.is_set():
            os._exit(128 + signum)
        _stop_signal = signum
        _stop_event.set()
        if _waiting_for_input:
            raise ConversionInterrupted()

    previous = {}
    try:
        for signum in (signal.SIGINT, signal.SIGTERM):
            previous[signum] = signal.signal(signum, handle_signal)
        yield
    finally:
        for signum, handler in previous.items():
            signal.signal(signum, handler)
        _stop_event.clear()
        _stop_signal = None


def is_transient_error(error):
    if isinstance(error, (APIStatusError, HTTPError)):
        status = error.status_code if isinstance(error, APIStatusError) else error.code
        return status == 429 or 500 <= status < 600
    return isinstance(error, (APIConnectionError, URLError, TimeoutError, ConnectionError))


def wait_for_retry(delay):
    deadline = time.monotonic() + delay
    while True:
        check_interrupted()
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        _stop_event.wait(min(remaining, 0.2))


def retry_transient(operation):
    for attempt in range(len(RETRY_DELAYS) + 1):
        check_interrupted()
        try:
            return operation()
        except Exception as error:
            check_interrupted()
            if not is_transient_error(error) or attempt == len(RETRY_DELAYS):
                raise
            delay = RETRY_DELAYS[attempt]
            print(f"⚠️ Request failed ({error}); retrying in {delay}s.", file=sys.stderr)
            wait_for_retry(delay)


def default_file_mode():
    """Return the mode a regularly created file would get under the current umask."""
    # The umask can only be read by setting it, so restore it immediately.
    umask = os.umask(0)
    os.umask(umask)
    return 0o666 & ~umask


def atomic_write(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=f".{path.name}.",
                                         suffix=".conversion-tmp", delete=False) as handle:
            temporary = Path(handle.name)
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        # Temporary files are created as 0600: keep the permissions of a replaced file,
        # and give a new one the usual umask-aware defaults.
        mode = path.stat().st_mode & 0o7777 if path.exists() else default_file_mode()
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def file_hash(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            check_interrupted()
            digest.update(chunk)
    return digest.hexdigest()


def checkpoint_fingerprint(pptx_path, unit, title, mode, config, prune_images, no_prompt,
                           context=None, draft=None):
    settings = [
        file_hash(pptx_path), file_hash(__file__), unit, title, mode,
        config.get("base_url") if mode == "api" else None,
        config.get("model") if mode == "api" else None,
        str(Path(CONTENT_DIR).resolve()), str(Path(ASSETS_DIR).resolve()),
        prune_images, no_prompt, context, draft,
    ]
    return hashlib.sha256(json.dumps(settings).encode("utf-8")).hexdigest()


def save_checkpoint(path, checkpoint):
    content = json.dumps(checkpoint, ensure_ascii=False, sort_keys=True).encode("utf-8")
    saved = {**checkpoint, "checksum": hashlib.sha256(content).hexdigest()}
    atomic_write(path, json.dumps(saved, ensure_ascii=False).encode("utf-8"))


def load_checkpoint(path, fingerprint):
    if not path.exists():
        return {"version": 1, "fingerprint": fingerprint, "slides": []}
    try:
        checkpoint = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(checkpoint, dict):
            raise ValueError("invalid checkpoint")
        checksum = checkpoint.pop("checksum", None)
        content = json.dumps(checkpoint, ensure_ascii=False, sort_keys=True).encode("utf-8")
        if checksum != hashlib.sha256(content).hexdigest():
            raise ValueError("checksum mismatch")
        if (checkpoint.get("version") != 1
                or checkpoint.get("fingerprint") != fingerprint
                or not isinstance(checkpoint.get("slides"), list)):
            raise ValueError("input or settings do not match")
        for index, slide in enumerate(checkpoint["slides"]):
            if (not isinstance(slide, dict) or slide.get("index") != index
                    or not isinstance(slide.get("skip"), bool)
                    or not isinstance(slide.get("elements"), list)):
                raise ValueError("invalid slide progress")
        result = checkpoint.get("result")
        if result is not None and (
            not isinstance(result, dict) or not isinstance(result.get("prompt_hash"), str)
            or not isinstance(result.get("response"), str) or not result["response"].strip()
            or ("completed" in result and not isinstance(result["completed"], dict))
        ):
            raise ValueError("invalid result progress")
    except ValueError as error:
        raise ValueError(f"Invalid or mismatched checkpoint {path}; remove it to restart: {error}") from error
    print(f"Resuming {path} after {len(checkpoint['slides'])} extracted slides.", file=sys.stderr)
    return checkpoint


def encode_slide(index, skip_slide, elements):
    encoded = []
    for element in elements:
        item = dict(element)
        if "blob" in item:
            item["blob"] = base64.b64encode(item["blob"]).decode("ascii")
        encoded.append(item)
    return {"index": index, "skip": skip_slide, "elements": encoded}


def decode_slide(slide, checkpoint_path):
    elements = []
    try:
        for saved in slide["elements"]:
            if not isinstance(saved, dict) or not isinstance(saved.get("type"), str):
                raise ValueError("invalid element")
            item = dict(saved)
            if item["type"] == "Image":
                item["blob"] = base64.b64decode(item["blob"], validate=True)
                if hashlib.sha256(item["blob"]).hexdigest() != item["hash"]:
                    raise ValueError("image checksum mismatch")
            elements.append(item)
    except (KeyError, TypeError, ValueError, binascii.Error) as error:
        raise ValueError(f"Invalid checkpoint {checkpoint_path}; remove it to restart: {error}") from error
    return elements


def completed_output(unit_folder, extracted_images, has_arasaac):
    output = Path(CONTENT_DIR) / f"{unit_folder}.mdoc"
    assets = Path(ASSETS_DIR) / unit_folder
    return {
        "output_hash": file_hash(output),
        "images": {
            name: file_hash(assets / name)
            for name in sorted(extracted_images) if (assets / name).is_file()
        },
        "arasaac": has_arasaac,
    }


def validate_completed(completed, unit_folder, extracted_images, checkpoint_path):
    if (not isinstance(completed.get("output_hash"), str)
            or not isinstance(completed.get("images"), dict)
            or not isinstance(completed.get("arasaac"), bool)
            or any(name not in extracted_images or not isinstance(digest, str)
                   for name, digest in completed["images"].items())):
        raise ValueError(f"Invalid completed progress in {checkpoint_path}; remove it to restart.")
    output = Path(CONTENT_DIR) / f"{unit_folder}.mdoc"
    assets = Path(ASSETS_DIR) / unit_folder
    if (not output.is_file() or file_hash(output) != completed["output_hash"]
            or any(not (assets / name).is_file() or file_hash(assets / name) != digest
                   for name, digest in completed["images"].items())):
        raise ValueError(f"Published output changed since checkpoint {checkpoint_path}; review it and remove the checkpoint to restart.")
    return completed["arasaac"]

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
    parser.add_argument(
        "--replace-arasaac", action="append", metavar="IMAGE=ID:ALT",
        help="Without an LLM, replace an image in an existing .mdoc with an ARASAAC tag (repeatable).",
    )
    parser.add_argument(
        "--replace-arasaac-file", metavar="JSON",
        help='JSON mappings for the same repair: {"image.png": {"id": "12345", "alt": "Alt text"}}.',
    )
    parser.add_argument(
        "--context", action="append", metavar="TEXT|@FILE",
        help="Manual guidance for the LLM: inline text, or @path to read a UTF-8 file (repeatable).",
    )
    parser.add_argument(
        "--refine", action="store_true",
        help="Revise the existing .mdoc of the unit using its source .pptx (requires -f).",
    )
    parser.add_argument("--api-key", help="Override LLM_API_KEY.")
    parser.add_argument("--base-url", help="Override LLM_BASE_URL.")
    parser.add_argument("--model", help="Override LLM_MODEL.")
    parser.add_argument("-f", "--file", help="Process one .pptx file instead of scanning input/, or the .mdoc file to repair.")
    parser.add_argument("-y", "--no-prompt", action="store_true", help="Disable mode, configuration and deletion prompts; do not delete images unless --prune-images is set.")
    parser.add_argument("--unit", help="Unit number for cleanup-only or ARASAAC repair mode, e.g. 8.2 or 8-2.")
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
    return read_interruptibly(sys.stdin.readline).strip()


def read_interruptibly(reader):
    global _waiting_for_input
    _waiting_for_input = True
    try:
        check_interrupted()
        value = reader()
        check_interrupted()
        return value
    finally:
        _waiting_for_input = False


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
        entered = read_interruptibly(lambda: getpass.getpass(f"LLM API key ({current}): "))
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
        def fetch_schema():
            with urlopen(LLMS_SCHEMA_URL, timeout=10) as response:
                content = response.read().decode("utf-8").strip()
            if not content:
                raise ValueError("The llms.txt response was empty")
            return content, True

        try:
            _llms_schema_context = fetch_schema() if allow_fallback else retry_transient(fetch_schema)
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
    client_options = {"api_key": config["api_key"], "max_retries": 0, "timeout": 120.0}
    if config["base_url"]:
        client_options["base_url"] = config["base_url"]
    client = OpenAI(**client_options)
    print(f"🤖 Sending slides to {config['model']}...", file=sys.stderr)
    def perform_request():
        results = queue.SimpleQueue()

        def request():
            try:
                response = client.chat.completions.create(
                    model=config["model"],
                    messages=[{"role": "user", "content": prompt_text}],
                    temperature=0.1,
                )
            except BaseException as error:
                results.put((False, error))
            else:
                results.put((True, response))

        worker = threading.Thread(target=request, daemon=True)
        worker.start()
        while worker.is_alive():
            worker.join(timeout=0.2)
            if worker.is_alive():
                check_interrupted()

        succeeded, response = results.get_nowait()
        if not succeeded:
            raise response
        return response

    response = retry_transient(perform_request)

    if not response.choices:
        raise ValueError("The LLM API returned no choices.")
    content = response.choices[0].message.content
    if not isinstance(content, str) or not content.strip():
        raise ValueError("The LLM API returned an empty response.")

    content = content.strip()
    content = re.sub(
        r"\A(?:\s*<think>.*?</think>\s*)+",
        "",
        content,
        flags=re.IGNORECASE | re.DOTALL,
    )
    content = re.sub(r"\A```(?:markdoc|markdown|json)?[ \t]*\r?\n", "", content, flags=re.IGNORECASE)
    content = re.sub(r"\r?\n?```[ \t]*\Z", "", content)
    content = content.strip()
    if not content:
        raise ValueError("The LLM API returned an empty response.")
    return content


def decode_unicode_escapes(mdoc_text):
    """Decode literal \\uXXXX sequences without altering any other text."""
    # A decoded double quote inside a quoted tag string (including nested ones) must stay escaped.
    quoted_spans = [
        (tag.start() + string.start(), tag.start() + string.end())
        for tag in re.finditer(r"\{%.*?%\}", mdoc_text, flags=re.DOTALL)
        for string in re.finditer(r'"(?:\\.|[^"\\])*"', tag.group(0), flags=re.DOTALL)
    ]

    def decode(match):
        if _is_escaped(match.string, match.start()):
            return match.group(0)
        high, low, single = match.groups()
        if high:
            return chr(0x10000 + ((int(high, 16) - 0xD800) << 10) + int(low, 16) - 0xDC00)
        code = int(single, 16)
        if 0xD800 <= code <= 0xDFFF:
            return match.group(0)  # A lone surrogate cannot be encoded as UTF-8.
        if code == 0x22 and any(start < match.start() < end for start, end in quoted_spans):
            return '\\"'
        return chr(code)

    return re.sub(
        r"\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})|\\u([0-9a-fA-F]{4})",
        decode,
        mdoc_text,
    )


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


def clean_unused_images(unit_folder, dry_run=False, prune_images=False, no_prompt=False,
                        planned_contents=None):
    check_interrupted()
    mdoc_path = Path(CONTENT_DIR) / f"{unit_folder}.mdoc"
    if not mdoc_path.is_file():
        raise ValueError(f"Markdoc file not found: {mdoc_path}")

    content_root = Path(CONTENT_DIR).parent.parent
    contents = []
    for path in content_root.rglob("*.mdoc"):
        check_interrupted()
        content = (planned_contents or {}).get(path.resolve())
        if content is None:
            content = path.read_text(encoding="utf-8")
        content = unquote(content).casefold().replace("\\", "/")
        is_unit = path.parent.name == "courses" and path.name.casefold() == f"{unit_folder.casefold()}.mdoc"
        contents.append((is_unit, content))
    image_extensions = {
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".tif", ".tiff",
        ".emf", ".wmf", ".x-emf", ".x-wmf", ".avif", ".ico",
    }
    unused = []
    for root in (Path(ASSETS_DIR) / unit_folder, Path(LOCAL_IMG_DIR) / unit_folder):
        check_interrupted()
        if root.is_symlink():
            raise ValueError(f"Refusing to clean a symlinked image directory: {root}")
        if root.is_dir():
            for path in sorted(root.rglob("*")):
                check_interrupted()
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
                check_interrupted()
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


MARKDOWN_IMAGE = re.compile(r"!\[(?:\\.|[^\]\\\n])*\]\((<[^>\n]*>|(?:[^()\n]|\([^()\n]*\))*)\)")
MARKDOC_TAG = re.compile(r'\{%(?:"(?:\\.|[^"\\])*"|(?!%\})[^"])*%\}')


FRONTMATTER = re.compile(r"\A---[ \t]*\r?\n.*?^---[ \t]*(?:\r?\n|\Z)\s*", re.DOTALL | re.MULTILINE)


def normalize_image_key(key):
    key = unquote(key.strip()).replace("\\", "/")
    # Accept @admin-assets and repository paths by keeping the part below the courses folder.
    key = key.split("assets/images/courses/")[-1]
    while key.startswith("./"):
        key = key[2:]
    return key


def load_arasaac_mappings(specs, mapping_file=None):
    """Validate CLI and JSON mappings into {image key: (ARASAAC ID, alt text)}."""
    entries = []
    for spec in specs or []:
        match = re.fullmatch(r"(.+?)=\s*(\d+)\s*:(.*)", spec, re.DOTALL)
        if not match:
            raise ValueError(f'Invalid --replace-arasaac value {spec!r}; expected "image.png=12345:Alt text".')
        entries.append(match.groups())

    if mapping_file:
        def reject_duplicates(pairs):
            keys = [key for key, _ in pairs]
            if len(keys) != len(set(keys)):
                raise ValueError(f"Duplicate keys in {mapping_file}.")
            return dict(pairs)

        data = json.loads(
            resolve_input_path(mapping_file).read_text(encoding="utf-8-sig"),
            object_pairs_hook=reject_duplicates,
        )
        if not isinstance(data, dict):
            raise ValueError(f"{mapping_file} must contain a JSON object keyed by image filename or path.")
        for key, value in data.items():
            if (not isinstance(value, dict) or set(value) != {"id", "alt"}
                    or type(value["id"]) not in (str, int) or not isinstance(value["alt"], str)):
                raise ValueError(f'Invalid mapping for {key!r}; expected {{"id": "12345", "alt": "Alt text"}}.')
            entries.append((key, str(value["id"]), value["alt"]))

    mappings = {}
    for raw_key, arasaac_id, alt in entries:
        key = normalize_image_key(raw_key)
        alt = " ".join(alt.split())
        if not key or key.endswith("/"):
            raise ValueError(f"Invalid image filename or path: {raw_key!r}.")
        if not re.fullmatch(r"[0-9]+", arasaac_id):
            raise ValueError(f"Invalid ARASAAC ID for {raw_key!r}: {arasaac_id!r} must be numeric.")
        if not alt:
            raise ValueError(f"Missing alt text for {raw_key!r}.")
        if key in mappings:
            raise ValueError(f"Duplicate mapping for image {key!r}.")
        mappings[key] = (arasaac_id, alt)
    if not mappings:
        raise ValueError("No ARASAAC mappings were provided.")
    return mappings


def resolve_input_path(value):
    """Resolve a relative path, also against the directory where npm was invoked."""
    path = Path(value)
    if not path.is_file() and os.getenv("INIT_CWD"):
        candidate = Path(os.environ["INIT_CWD"]) / path
        if candidate.is_file():
            return candidate
    return path


def load_context(values):
    """Join --context values; only a leading "@" marks a file path."""
    parts = []
    for value in values or []:
        text = value
        if value.startswith("@"):
            path = resolve_input_path(value[1:])
            if not path.is_file():
                raise ValueError(f"Context file not found: {value[1:]!r}")
            text = path.read_text(encoding="utf-8-sig")
        if not text.strip():
            raise ValueError(f"Empty --context value: {value!r}")
        parts.append(text.strip())
    return "\n\n".join(parts) or None


def read_draft(path):
    """Read a Markdoc draft without translating its newlines."""
    with open(path, encoding="utf-8-sig", newline="") as handle:
        return handle.read()


def newline_style(text):
    return "\r\n" if "\r\n" in text else "\n"


def split_frontmatter(text):
    """Return (frontmatter block or None, body)."""
    match = FRONTMATTER.match(text)
    if not match:
        return None, text
    return match.group(0).rstrip() + newline_style(match.group(0)) * 2, text[match.end():]


def _blank(text):
    return re.sub(r"[^\r\n]", " ", text)


def replace_arasaac_images(text, mappings):
    """Return (new_text, replaced, skipped, unmatched keys) without touching the filesystem."""
    lines = text.split("\n")
    offsets = [0]
    for line in lines:
        offsets.append(offsets[-1] + len(line) + 1)

    def line_of(position):
        return text.count("\n", 0, position)

    frontmatter_end = -1
    if lines[0].lstrip("\ufeff").rstrip() == "---":
        frontmatter_end = next((i for i in range(1, len(lines)) if lines[i].rstrip() == "---"), -1)

    # Blank out code fences and comments so that their contents are never treated as markup.
    code_lines = set()
    fence = None
    masked_lines = list(lines)
    for index in range(frontmatter_end + 1, len(lines)):
        marker = re.match(r"\s*(`{3,}|~{3,})", lines[index])
        if fence or marker:
            code_lines.add(index)
            masked_lines[index] = _blank(lines[index])
            if not fence:
                fence = marker.group(1)
            elif marker and marker.group(1).startswith(fence) and not lines[index][marker.end():].strip():
                fence = None
    masked = "\n".join(masked_lines)
    for comment in re.finditer(r"<!--.*?-->", masked, re.DOTALL):
        code_lines.update(range(line_of(comment.start()), line_of(comment.end()) + 1))
    masked = re.sub(r"<!--.*?-->", lambda match: _blank(match.group(0)), masked, flags=re.DOTALL)

    tags = list(MARKDOC_TAG.finditer(masked))
    residue = MARKDOC_TAG.sub(lambda match: _blank(match.group(0)), masked).split("\n")

    def inside_tag(position):
        return any(tag.start() < position < tag.end() for tag in tags)

    def inside_image_container(position):
        depth = 0
        for tag in tags:
            if tag.start() >= position:
                break
            name = re.match(r"\{%\s*(/?)imageContainer\b", tag.group(0))
            if name and not tag.group(0).endswith("/%}"):
                # A stray closing tag must not hide a later container.
                depth = max(0, depth - 1) if name.group(1) else depth + 1
        return depth > 0

    def is_image_line(index):
        return MARKDOWN_IMAGE.fullmatch(lines[index].strip()) is not None

    def joins_paragraph(index):
        for step in (-1, 1):
            neighbor = index + step
            while 0 <= neighbor < len(lines) and is_image_line(neighbor):
                neighbor += step
            if not 0 <= neighbor < len(lines) or neighbor <= frontmatter_end:
                continue
            content = residue[neighbor].strip()
            boundary = not content or re.match(r"#{1,6}(?:\s|$)", content)
            if step == -1:
                boundary = boundary or re.fullmatch(r"([-*_])(?:\s*\1){2,}", content)
            if not boundary:
                return True
        return False

    def matching_keys(destination):
        return [
            key for key in mappings
            if destination == key or ("://" not in destination and destination.endswith(f"/{key}"))
        ]

    matched = set()
    replaced = []
    skipped = []
    new_lines = list(lines)
    image_spans = []
    for image in MARKDOWN_IMAGE.finditer(text):
        destination = re.sub(r"""\s+(?:"[^"]*"|'[^']*')\s*$""", "", image.group(1)).strip()
        if destination.startswith("<") and destination.endswith(">"):
            destination = destination[1:-1]
        destination = normalize_image_key(destination)
        keys = matching_keys(destination)
        if not keys:
            continue
        image_spans.append(image.span())
        matched.update(keys)
        index = line_of(image.start())
        if len({mappings[key] for key in keys}) > 1:
            raise ValueError(f"Line {index + 1}: conflicting mappings for one image: {', '.join(keys)}.")

        reason = None
        if index <= frontmatter_end:
            reason = "image is in the frontmatter"
        elif index in code_lines:
            reason = "image is in a code block or comment"
        elif inside_tag(image.start()):
            reason = "image is referenced in a tag attribute"
        elif lines[index].strip() != image.group(0):
            reason = "inline image shares its line with other content"
        elif inside_image_container(image.start()):
            reason = "imageContainer requires a Markdown image"
        elif joins_paragraph(index):
            reason = "image is part of a text paragraph"
        if reason:
            skipped.append((index + 1, keys[0], reason))
            continue

        arasaac_id, alt = mappings[keys[0]]
        alt = alt.replace("\\", "\\\\").replace('"', '\\"')
        tag = f'{{% arasaac id="{arasaac_id}" alt="{alt}" /%}}'
        column = image.start() - offsets[index]
        new_lines[index] = lines[index][:column] + tag + lines[index][column + len(image.group(0)):]
        replaced.append((index + 1, keys[0], tag))

    # Report references that are not Markdown images, e.g. tag attributes or links.
    remainder = text
    for start, end in image_spans:
        remainder = remainder[:start] + _blank(remainder[start:end]) + remainder[end:]
    for index, line in enumerate(remainder.split("\n")):
        decoded = unquote(line).replace("\\", "/")
        for key in mappings:
            found = re.search(rf"(?<![\w.-]){re.escape(key)}(?![\w-]|\.\w)", decoded)
            if not found:
                continue
            matched.add(key)
            if index <= frontmatter_end:
                reason = "referenced in the frontmatter"
            elif index in code_lines:
                reason = "referenced in a code block or comment"
            elif any(tag.start() < offsets[index + 1] - 1 and tag.end() > offsets[index] for tag in tags):
                reason = "referenced in a tag attribute or on a tag line"
            else:
                reason = "referenced outside a Markdown image"
            skipped.append((index + 1, key, reason))

    unmatched = [key for key in mappings if key not in matched]
    return "\n".join(new_lines), replaced, sorted(skipped), unmatched


def repair_arasaac(args):
    check_interrupted()
    mappings = load_arasaac_mappings(args.replace_arasaac, args.replace_arasaac_file)
    if args.unit:
        path = Path(CONTENT_DIR) / f"{args.unit.replace('.', '-')}.mdoc"
    else:
        path = resolve_input_path(args.file)
        if not path.is_file():
            path = Path(CONTENT_DIR) / args.file
    if not path.is_file() or path.suffix.lower() != ".mdoc":
        raise ValueError(f"Markdoc file not found or is not a .mdoc file: {path}")
    path = path.resolve()

    text = path.read_bytes().decode("utf-8")
    new_text, replaced, skipped, unmatched = replace_arasaac_images(text, mappings)
    for number, key, tag in replaced:
        action = "would replace" if args.dry_run else "replacing"
        print(f"Line {number}: {action} {key} with {tag}", file=sys.stderr)
    for number, key, reason in skipped:
        print(f"⚠️ Line {number}: skipped {key} ({reason}); review manually.", file=sys.stderr)
    for key in unmatched:
        print(f"⚠️ Mapping did not match anything in {path.name}: {key}", file=sys.stderr)

    if not replaced:
        print(f"No replacements to make in {path}.", file=sys.stderr)
        return 0

    check_interrupted()
    if args.dry_run:
        print(f"Dry run: {len(replaced)} planned replacement(s) in {path}; nothing was written.", file=sys.stderr)
    else:
        atomic_write(path, new_text.encode("utf-8"))
        print(f"✔️ Replaced {len(replaced)} image(s) in: {path}", file=sys.stderr)

    try:
        content_root = Path(CONTENT_DIR).resolve().parent.parent
        unit_folder = path.stem
        if (path.parent.name == "courses" and path.parent.parent.parent == content_root
                and re.fullmatch(r"\d+(?:-\d+)*", unit_folder)
                and (Path(CONTENT_DIR) / f"{unit_folder}.mdoc").is_file()):
            clean_unused_images(
                unit_folder, args.dry_run, args.prune_images, args.no_prompt,
                planned_contents={path: new_text},
            )
        else:
            print("Skipping image cleanup: the file is not a unit in the courses content directory.", file=sys.stderr)
    finally:
        if not args.dry_run:
            remind_arasaac()
    return 0


def postprocess_and_save(llm_output, unit_str, title_str, unit_folder, output_img_dir,
                         extracted_images=None, prune_images=False, no_prompt=False,
                         frontmatter=None, newline=None):
    # --- POST-PROCESSING ---
    # Decode first so quote sanitization and space normalization see the real characters.
    llm_output = decode_unicode_escapes(llm_output)
    if frontmatter is not None:
        # The preserved frontmatter replaces any the model returns (a leading --- may also be a separator).
        generated, body = split_frontmatter(llm_output.lstrip())
        if generated and re.search(r"(?m)^(?:unit|title):", generated):
            llm_output = body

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
    if frontmatter is None:
        yaml_title = title_str.replace("'", "''")
        frontmatter = f"---\nunit: '{unit_str}'\ntitle: '{yaml_title}'\n---\n\n"
    final_mdoc = re.sub(r"\u00a0|&nbsp;", " ", frontmatter + processed_mdoc, flags=re.IGNORECASE)
    if newline:
        final_mdoc = re.sub(r"\r?\n", newline, final_mdoc)

    # Copy assets before publishing the Markdoc that references them.
    final_img_dir = os.path.join(ASSETS_DIR, unit_folder)
    os.makedirs(final_img_dir, exist_ok=True)

    copied_count = 0
    for img_file in sorted(extracted_images if extracted_images is not None else os.listdir(output_img_dir)):
        check_interrupted()
        src_path = os.path.join(output_img_dir, img_file)
        dest_path = os.path.join(final_img_dir, img_file)
        atomic_write(dest_path, Path(src_path).read_bytes())
        copied_count += 1

    print(f"✔️ Copied {copied_count} images to: {final_img_dir}", file=sys.stderr)
    check_interrupted()
    mdoc_file_path = os.path.join(CONTENT_DIR, f"{unit_folder}.mdoc")
    atomic_write(mdoc_file_path, final_mdoc.encode("utf-8"))
    print(f"✔️ Saved final Markdoc to: {mdoc_file_path}", file=sys.stderr)
    check_interrupted()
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


def get_full_slide_text(shape):
    if getattr(shape, "shape_type", None) == MSO_SHAPE_TYPE.GROUP:
        return "".join(get_full_slide_text(child) for child in shape.shapes)
    if getattr(shape, "has_text_frame", False) and shape.has_text_frame:
        return " ".join(p.text.strip() for p in shape.text_frame.paragraphs) + " "
    return ""

def get_slide_lines(shape):
    if getattr(shape, "shape_type", None) == MSO_SHAPE_TYPE.GROUP:
        return [line for child in shape.shapes for line in get_slide_lines(child)]
    if getattr(shape, "has_text_frame", False) and shape.has_text_frame:
        return [p.text.strip() for p in shape.text_frame.paragraphs if p.text.strip()]
    return []

def infer_unit_and_title(pptx_path, config):
    filename = os.path.basename(pptx_path)
    try:
        prs = Presentation(pptx_path)
        slide_text = ""
        for slide in prs.slides:
            check_interrupted()
            flat_text = "".join(get_full_slide_text(shape) for shape in slide.shapes)
            if not any(keyword.lower() in flat_text.lower() for keyword in SKIP_SLIDE_KEYWORDS):
                lines = [line for shape in slide.shapes for line in get_slide_lines(shape)]
                slide_text = "\n".join(lines)
                break
    except Exception as error:
        raise RuntimeError(f"Error processing {filename}: {error}") from error

    prompt = (
        'Infer the unit and concise title from the filename and slide text below. '
        'Return strict JSON only: {"unit": "<dotted number or null>", '
        '"title": "<concise title or null>"}. Use JSON null for uncertain values; '
        'do not guess. For example, Topic/TA 10 plus Step/Unit 2 means unit "10.2". '
        'Prefer the filename for the unit number, and take the title from the actual '
        'unit heading in the slide text—do NOT copy generic topic, project, or series '
        'labels from the filename (such as "AI-Assistant") unless the slide text has no title. '
        'If the heading consists of a step label and a separate subtitle line (separated by \\n), '
        'join them with " - " (e.g., "Discussion - Can I share it?").\n'
        f"Filename: {json.dumps(filename, ensure_ascii=False)}\n"
        f"Slide text: {json.dumps(slide_text, ensure_ascii=False)}"
    )
    try:
        response = call_llm_api(prompt, config)
        data = json.loads(response)
    except ValueError as error:
        print(f"⚠️ Skipping '{filename}': invalid inference response ({error}).", file=sys.stderr)
        return None

    unit = data.get("unit") if isinstance(data, dict) else None
    title = data.get("title") if isinstance(data, dict) else None
    if not isinstance(unit, str) or not re.fullmatch(r"\d+(?:\.\d+)*", unit):
        print(f"⚠️ Skipping '{filename}': inferred unit is missing or invalid.", file=sys.stderr)
        return None
    if isinstance(title, str):
        title = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", title)
        title = " ".join(title.split())
    if not isinstance(title, str) or not title:
        print(f"⚠️ Skipping '{filename}': inferred title is missing or invalid.", file=sys.stderr)
        return None
    print(f"ℹ️ Inferred for '{filename}': unit {unit}, title {title}", file=sys.stderr)
    return unit, title


def extract_pptx_data(mode, dry_run, config, selected_file=None, prune_images=False, no_prompt=False,
                      context=None, refine=False):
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

    resolved_files = []
    folders = {}
    for pptx_path in pptx_files:
        check_interrupted()
        filename = os.path.basename(pptx_path)
        match = filename_pattern.match(filename)
        if match:
            unit_str, title_str = match.group("unit", "title")
        elif mode == "api" and not dry_run:
            inferred = infer_unit_and_title(pptx_path, config)
            if inferred is None:
                continue
            unit_str, title_str = inferred
        else:
            print(f"⚠️ Skipping '{filename}': filename does not match 'Unit - Title.pptx'; inference requires --api without --dry-run.", file=sys.stderr)
            continue
        unit_folder = unit_str.replace(".", "-")
        resolved_files.append((pptx_path, unit_str, title_str, unit_folder))
        folders.setdefault(unit_folder, []).append(filename)

    for folder, filenames in folders.items():
        if len(filenames) > 1:
            print(f"⚠️ Conflicting unit folder '{folder}'; skipping files: {', '.join(filenames)}", file=sys.stderr)

    if refine and not resolved_files:
        return 1

    arasaac_found = False
    checkpoints = []
    for pptx_path, unit_str, title_str, unit_folder in resolved_files:
        check_interrupted()
        if len(folders[unit_folder]) > 1:
            continue
        filename = os.path.basename(pptx_path)
        
        print(f"\n{'='*60}", file=sys.stderr)
        print(f"🚀 Processing: Unit {unit_str} - {title_str}", file=sys.stderr)
        print(f"{'='*60}", file=sys.stderr)
        
        draft_path = Path(CONTENT_DIR) / f"{unit_folder}.mdoc"
        draft = None
        if refine:
            if not draft_path.is_file():
                raise ValueError(f"--refine needs an existing Markdoc file: {draft_path}")
            draft = read_draft(draft_path)

        # Local temp directory for images before post-processing
        output_img_dir = os.path.join(LOCAL_IMG_DIR, unit_folder)
        if not dry_run:
            os.makedirs(output_img_dir, exist_ok=True)
            checkpoint_path = Path(output_img_dir) / ".pptx-conversion-checkpoint.json"
            fingerprint = checkpoint_fingerprint(
                pptx_path, unit_str, title_str, mode, config, prune_images, no_prompt,
                context, draft,
            )
            checkpoint = load_checkpoint(checkpoint_path, fingerprint)
            checkpoints.append(checkpoint_path)
        extracted_images = set()
        
        spatial_data_output = []
        slide_elements = []
        corner_hash_slides = {}

        try:
            prs = Presentation(pptx_path)
            slide_width = prs.slide_width
            slide_height = prs.slide_height

            if not dry_run and len(checkpoint["slides"]) > len(prs.slides):
                raise ValueError(f"Invalid checkpoint {checkpoint_path}: too many slides.")
            if not dry_run and checkpoint.get("result") is not None and len(checkpoint["slides"]) != len(prs.slides):
                raise ValueError(f"Invalid checkpoint {checkpoint_path}: incomplete slide progress.")
            for i, slide in enumerate(prs.slides):
                check_interrupted()
                if not dry_run and i < len(checkpoint["slides"]):
                    saved_slide = checkpoint["slides"][i]
                    elements = decode_slide(saved_slide, checkpoint_path)
                    for el in elements:
                        if (el["type"] == "Image" and el["right_x"] >= 0.72
                                and el["top_y"] <= 0.18 and el["width"] <= 0.25
                                and el["height"] <= 0.25):
                            corner_hash_slides.setdefault(el["hash"], set()).add(i)
                    slide_elements.append((i, saved_slide["skip"], elements))
                    continue
                # Determine logo filter threshold based on slide index
                logo_threshold = LOGO_Y_THRESHOLD_TITLE if i == 0 else LOGO_Y_THRESHOLD_CONTENT
                
                # --- 1. PRE-SCAN: Check for skip keywords ---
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

                    # Three or more digits, then a separator and a label; spaces are required around dashes.
                    if not skip_slide and descr_lines and re.match(
                        r"\d{3,}(?:\s*[/\\:|]\s*|\s+[-–—]\s+)[^\W\d_]", descr_lines[0].strip()
                    ):
                        shown_descr = descr if len(descr) <= 100 else f"{descr[:100]}..."
                        print(
                            f"⚠️ Slide {i+1}, shape {shape.name!r}: possible malformed ARASAAC ID in alt text "
                            f"{shown_descr!r}. Put only the numeric ID on line 1.",
                            file=sys.stderr,
                        )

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
                                    if not blips:
                                        raise ValueError("missing image data")
                                    rId = blips[0].get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed')
                                    if not rId:
                                        raise ValueError("missing embedded image relationship")
                                    # Extract raw physical file via SlidePart relationships
                                    rel = shape.part.rels[rId]
                                    image_part = rel.target_part
                                    blob = image_part.blob

                                    # Attempt to extract actual extension from content type
                                    c_type = getattr(image_part, "content_type", "")
                                    ext = c_type.split('/')[-1] if '/' in c_type else "png"
                                except Exception as e:
                                    raise RuntimeError(f"Could not extract physical image from {name}: {e}") from e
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
                if not dry_run:
                    checkpoint["slides"].append(encode_slide(i, skip_slide, elements))
                    save_checkpoint(checkpoint_path, checkpoint)

            repeated_corner_hashes = {
                image_hash for image_hash, slides in corner_hash_slides.items() if len(slides) >= 2
            }
            for i, skip_slide, elements in slide_elements:
                check_interrupted()
                if skip_slide:
                    continue
                elements = [
                    el for el in elements
                    if el["type"] != "Image"
                    or (not el["filtered_corner"] and el["hash"] not in repeated_corner_hashes)
                ]
                for el in elements:
                    if el["type"] == "Image" and not dry_run:
                        result = checkpoint.get("result")
                        if result is None or "completed" not in result:
                            atomic_write(os.path.join(output_img_dir, el["name"]), el["blob"])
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
            raise RuntimeError(f"Error processing {filename}: {e}") from e
            
        # --- GENERATE PROMPT (stdout) ---
        schema_content, schema_found = get_llms_schema_context(
            allow_fallback=(mode == "manual" or dry_run)
        )
        check_interrupted()

        # Optional sections; the prompt is unchanged when neither option is used.
        extra_sections = ""
        if refine:
            draft_frontmatter, draft_body = split_frontmatter(draft)
            draft_body = draft_body.replace("\r\n", "\n").strip()
            extra_sections += f"""Refinement Task:
An existing draft of this unit is provided below. Revise it instead of converting from scratch:
* Keep sections that are already correct exactly as they are, including their structure, tags and image paths.
* Change only what the manual guidance requests, or what conflicts with the schema or the slide data.
* The slide data in <input> remains the authoritative source for wording and follows the rules above.
* Return the complete revised document without frontmatter; never abbreviate or omit unchanged sections.

<existing_mdoc>
{draft_body}
</existing_mdoc>

"""
        if context:
            extra_sections += f"""Manual Guidance:
The author supplied the domain guidance below. It takes precedence over your own interpretation of the slide layout and choice of components. Markdoc syntax still follows the schema.

<extra_context>
{context}
</extra_context>

"""

        prompt_text = f"""System Role:
You are an expert content architect. Convert a spatial coordinate map extracted from PowerPoint slides into a structured Markdoc (.mdoc) file for an e-training platform.

Authoritative Markdoc Schema:
The fetched llms.txt content below defines valid tags, attributes, defaults, and examples. Follow it for all Markdoc syntax.

<schema>
{schema_content}
</schema>

Spatial Mapping Rules:
You will receive raw data representing elements on slides. Each element has an [X, Y] coordinate representing its geometric center (0.0 to 1.0). 
* X=0.0 is the far left, X=1.0 is the far right. 
* Y=0.0 is the top, Y=1.0 is the bottom.

You must apply these PPTX-specific extraction and layout rules:

1. Attribute Quote Safety: If a slide title or any attribute value contains a double quote (`"`), escape each inner quote as `\\\"` and keep the opening and closing attribute quotes unescaped.
2. Slide Order and Title Deduplication: Preserve slide order. Use the text element nearest the top as the slide title when appropriate, and do not repeat a title in the slide body once it has been used as a title.
3. Column Layouts: When an illustration lies on one side (X <= 0.35 or X >= 0.65) alongside body text on the opposite side, preserve left-to-right visual order. Use element bounds and slide context, not only center points, to identify side-by-side content; a text block can extend lower and have a larger center Y than its illustration.
4. Paragraph Splitting: Keep body text and a neighboring side illustration together even if their center Y values differ. If multiple images are stacked vertically on one side and a single multi-paragraph text block is on the other, split the text at paragraph boundaries and pair paragraphs with corresponding images by vertical position.
5. Verbatim Easy Read Text: Never rewrite, paraphrase, summarize, add, or omit source words, except for quiz option prefixes and supportive feedback in Rule 8, and splitting multi-blank sentences into separate prompt and input pairs with adapted punctuation in Rule 9. Separate standalone sentences, paragraphs, and lead-ins with a blank line. Join mid-sentence line wraps into one continuous sentence with a single space. Keep bullet lists grouped together, with blank lines before and after each list.
6. Rich Text Preservation: Preserve Markdown bold (`**text**`) and bullets (`- text`) from the extracted text.
7. Images and Pictograms: Preserve regular image filenames and supplied `descr` text as alt text; when absent, leave alt text empty. Never invent, guess, or infer image alt text from slide text or context. Keep image and ARASAAC pictogram placement consistent with their spatial coordinates. Use the fetched schema for Markdoc syntax and attributes.
8. Quiz Slide Merging: Recognize evaluation sequences (`Question N` or `True or False N` followed by `Answer N`) and sequential multiple-choice game or reflection slides (`Title 1/N` through `Title N/N`). Combine each sequence as one logical quiz, correlating its questions, options, answers, and feedback across slides. Use the fetched schema for the output structure.
9. Written Answers and Reflection: Detect underscore blanks and drawn lines or boxes intended for learner responses. Use slide text, coordinates, and dimensions to distinguish answer areas from illustrations and decoration; a "Possible answer box" hint only indicates overlap with underscore text and is not proof. Preserve genuine illustrations and do not create response inputs on slides that do not ask learners to write. Use the fetched schema for the output structure.

{extra_sections}Input Data:
Process the following slides and generate the clean Markdoc code. Do not include explanations, just output the .mdoc code.

<input>
{chr(10).join(spatial_data_output)}
</input>
"""

        print("\n" + "="*60, file=sys.stderr)
        print("✅ Parsing complete! Generated prompt for LLM.", file=sys.stderr)
        needs_manual_input = dry_run or (mode == "manual" and checkpoint.get("result") is None)
        if needs_manual_input:
            print("Copy the text below (stdout) and paste it into your LLM.", file=sys.stderr)
        if schema_found:
            print("The schema was successfully retrieved from " + LLMS_SCHEMA_URL, file=sys.stderr)
        else:
            print("⚠️ The schema could not be retrieved; You need to manually paste it into the prompt BEFORE submitting it to the LLM.", file=sys.stderr)
        print("="*60 + "\n", file=sys.stderr)
        
        if needs_manual_input:
            print(prompt_text)
            sys.stdout.flush()

        if dry_run:
            if (Path(CONTENT_DIR) / f"{unit_folder}.mdoc").is_file():
                arasaac_found |= clean_unused_images(unit_folder, dry_run=True)
            else:
                print(f"No existing Markdoc for unit {unit_folder}; skipping image cleanup check.", file=sys.stderr)
            continue

        prompt_hash = hashlib.sha256(prompt_text.encode("utf-8")).hexdigest()
        result = checkpoint.get("result")
        if result is not None and result["prompt_hash"] != prompt_hash:
            raise ValueError(f"Prompt or schema changed since checkpoint {checkpoint_path}; remove it to restart.")
        if result is not None and "completed" in result:
            arasaac_found |= validate_completed(result["completed"], unit_folder, extracted_images, checkpoint_path)
            print(f"✔️ Already completed: {filename}", file=sys.stderr)
            continue
        if result is not None:
            llm_output = result["response"]
            print(f"Resuming saved LLM response for {filename}.", file=sys.stderr)
        elif mode == "api":
            llm_output = call_llm_api(prompt_text, config)
        else:
            # --- WAIT FOR USER INPUT ---
            print("\n" + "="*60, file=sys.stderr)
            print("📥 Paste the LLM's Markdoc response here.", file=sys.stderr)
            print("Press Enter, then either Ctrl+D (Linux/macOS) or Ctrl+Z then Enter again (Windows) when finished.", file=sys.stderr)
            print("="*60, file=sys.stderr)

            # Read input, remove leftover Windows EOF characters (Ctrl+Z), and strip whitespace
            llm_output = read_interruptibly(sys.stdin.read).replace('\x1a', '').strip()
        
        if not llm_output or not llm_output.strip():
            raise ValueError(f"No Markdoc output provided for {filename}.")
        if result is None:
            checkpoint["result"] = {"prompt_hash": prompt_hash, "response": llm_output}
            save_checkpoint(checkpoint_path, checkpoint)
        check_interrupted()
        if refine:
            try:
                unchanged = read_draft(draft_path) == draft
            except FileNotFoundError:
                unchanged = False
            if not unchanged:
                raise ValueError(
                    f"{draft_path} changed during refinement and was not overwritten; "
                    f"remove {checkpoint_path} to restart."
                )
            
        print("\n🔄 Starting post-processing...", file=sys.stderr)
        has_arasaac = postprocess_and_save(
            llm_output, unit_str, title_str, unit_folder, output_img_dir,
            extracted_images, prune_images, no_prompt,
            frontmatter=draft_frontmatter if refine else None,
            newline=newline_style(draft) if refine else None,
        )
        arasaac_found |= has_arasaac
        checkpoint["result"]["completed"] = completed_output(unit_folder, extracted_images, has_arasaac)
        save_checkpoint(checkpoint_path, checkpoint)

    check_interrupted()
    for checkpoint_path in checkpoints:
        check_interrupted()
        checkpoint_path.unlink(missing_ok=True)
    check_interrupted()
    if arasaac_found:
        remind_arasaac()
    return 0

def main():
    with interrupt_handlers():
        return run_main()


def run_main():
    try:
        parser = build_parser()
        cli_args = parser.parse_args()
        repairing = cli_args.replace_arasaac is not None or cli_args.replace_arasaac_file is not None
        if (cli_args.context is not None or cli_args.refine) and (repairing or cli_args.clean_images_only):
            parser.error("--context and --refine cannot be used with --clean-images-only or ARASAAC replacement.")
        if cli_args.refine and not cli_args.file:
            parser.error("--refine requires -f/--file with the source .pptx.")
        if repairing:
            if cli_args.api or cli_args.manual or cli_args.clean_images_only:
                parser.error("ARASAAC replacement cannot be used with --api, --manual or --clean-images-only.")
            if (cli_args.file is None) == (cli_args.unit is None):
                parser.error("ARASAAC replacement requires exactly one of -f/--file or --unit.")
            if cli_args.unit is not None and not re.fullmatch(r"\d+(?:[.-]\d+)*", cli_args.unit):
                parser.error("--unit must be a unit number, e.g. 8.2 or 8-2.")
            return repair_arasaac(cli_args)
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
            parser.error("--unit is only used with --clean-images-only or ARASAAC replacement.")
        context = load_context(cli_args.context)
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
            context=context,
            refine=cli_args.refine,
        )
    except KeyboardInterrupt:
        print("\n⚠️ Extraction cancelled by user.", file=sys.stderr)
        exit_code = 128 + (_stop_signal or signal.SIGINT)
    except (ValueError, OSError, APIError, RuntimeError) as error:
        print(f"❌ {error}", file=sys.stderr)
        exit_code = 1
    return exit_code


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\n⚠️ Extraction cancelled by user.", file=sys.stderr)
        sys.exit(130)