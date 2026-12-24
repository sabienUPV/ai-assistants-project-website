"""Launch arasaac:review on a tiny synthetic demo, generated fully offline.

The catalog and images are drawn with Pillow and served from memory: no HTTP request is made.
"""

import argparse
import io
import json
import shlex
import subprocess
import sys
from unittest import mock

from PIL import Image, ImageDraw

from arasaac import db, index_arasaac, match_arasaac, review_arasaac

DEFAULT_DIR = db.PYTHON_DIR / ".cache" / "review-demo"
MARKER = ".arasaac-demo"
LANGS = ("en", "es")
# Far above real ARASAAC IDs, so a CDN preview can never show an unrelated real pictogram.
SKIN_ID, SYNCED_ID, TWIN_ID, OTHER_TWIN_ID, SIMILAR_ID, OTHER_SIMILAR_ID = range(900000001, 900000007)
# ID -> (shape, keyword per locale in LANGS order)
PICTOGRAMS = {
    SKIN_ID: ("circle", "demo circle", "círculo de prueba"),
    SYNCED_ID: ("triangle", "demo triangle", "triángulo de prueba"),
    TWIN_ID: ("bars", "demo bars", "barras de prueba"),
    OTHER_TWIN_ID: ("bars", "demo stripes", "rayas de prueba"),
    SIMILAR_ID: ("corner", "demo corner", "esquina de prueba"),
    OTHER_SIMILAR_ID: ("dotted-corner", "demo dotted corner", "esquina con punto de prueba"),
}
IMAGE_NAMES = (
    "ambiguous-dup.png", "ambiguous-visual.png", "blank.png", "confident.png", "exact-skin.png",
    "no-match.png",
)


def draw_png(shape, size=300):
    """Return the PNG bytes of a black shape on a transparent canvas ("blank" is plain white)."""
    image = Image.new("RGBA", (300, 300), "white" if shape == "blank" else (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    black = (0, 0, 0, 255)
    if shape == "circle":
        draw.ellipse((40, 40, 260, 260), outline=black, width=24)
    elif shape == "triangle":
        draw.polygon(((150, 30), (270, 270), (30, 270)), fill=black)
    elif shape == "bars":
        for left in (30, 130, 230):
            draw.rectangle((left, 30, left + 40, 270), fill=black)
    elif shape in ("corner", "dotted-corner"):
        draw.rectangle((30, 30, 270, 90), fill=black)
        draw.rectangle((30, 30, 90, 270), fill=black)
        if shape == "dotted-corner":
            # Small enough to keep the margin between both corners below min_margin.
            draw.ellipse((175, 175, 205, 205), fill=black)
    elif shape == "steps":
        for step in range(5):
            draw.rectangle((30 + step * 48, 222 - step * 48, 78 + step * 48, 270), fill=black)
    buffer = io.BytesIO()
    image.resize((size, size), Image.Resampling.LANCZOS).save(buffer, "PNG")
    return buffer.getvalue()


class _Response(io.BytesIO):
    status = 200
    headers = {}


def _fake_urlopen(images):
    """Return an in-memory replacement for urlopen that serves the synthetic catalog and images."""
    responses = {index_arasaac.IMAGE_URL.format(id=key): data for key, data in images.items()}
    for position, locale in enumerate(LANGS):
        responses[index_arasaac.API_URL.format(lang=locale)] = json.dumps([
            {
                "_id": pictogram_id, "lastUpdated": "2024-01-01", "skin": pictogram_id == SKIN_ID,
                "hair": False, "schematic": False,
                "keywords": [{"keyword": keywords[position], "type": 2}],
            }
            for pictogram_id, (_, *keywords) in PICTOGRAMS.items()
        ]).encode()

    def urlopen(request, timeout):
        return _Response(responses[request.full_url])

    return urlopen


def demo_paths(directory):
    return directory / "index.sqlite", directory / "report.json", directory / "synced"


def review_outputs(directory):
    return directory / "report-decisions.json", directory / "report-reviewed-mapping.json"


def owned_files(directory):
    """Every file the demo may create, overwrite or remove."""
    db_path, report, synced = demo_paths(directory)
    return [
        db_path, db_path.with_name(f"{db_path.name}-wal"), db_path.with_name(f"{db_path.name}-shm"),
        report, *review_outputs(directory),
        *(directory / "images" / name for name in IMAGE_NAMES),
        synced / f"{SYNCED_ID}.png",
    ]


def generate(directory, *, reset):
    """Write the synthetic index, images, synced preview and report. Return an exit code."""
    db_path, report, synced = demo_paths(directory)
    directory.mkdir(parents=True, exist_ok=True)
    # Claim the directory first, so that an interrupted generation can simply be run again.
    (directory / MARKER).write_text("Synthetic data owned by arasaac:review:demo.\n", encoding="utf-8")
    keep = () if reset else review_outputs(directory)
    for path in owned_files(directory):
        if path not in keep:
            path.unlink(missing_ok=True)

    images = {pictogram_id: draw_png(shape) for pictogram_id, (shape, *_) in PICTOGRAMS.items()}
    queries = {
        "exact-skin.png": images[SKIN_ID],
        "confident.png": draw_png("triangle", size=170),
        "ambiguous-dup.png": images[TWIN_ID],
        "ambiguous-visual.png": draw_png("corner", size=240),
        "no-match.png": draw_png("steps"),
        "blank.png": draw_png("blank"),
    }
    for folder, files in (
        (directory / "images", queries), (synced, {f"{SYNCED_ID}.png": images[SYNCED_ID]}),
    ):
        folder.mkdir(exist_ok=True)
        for name, data in files.items():
            (folder / name).write_bytes(data)

    with mock.patch.object(index_arasaac, "urlopen", _fake_urlopen(images)):
        code = index_arasaac.main(["--db", str(db_path), "--langs", ",".join(LANGS), "--delay", "0"])
    if code:
        return code
    return match_arasaac.main([str(directory / "images"), "--db", str(db_path), "--output", str(report)])


def _command_line(command):
    """Quote a command for the user's shell."""
    return subprocess.list2cmdline(command) if sys.platform == "win32" else shlex.join(command)


def parse_args(argv):
    parser = argparse.ArgumentParser(prog="arasaac:review:demo", description=__doc__.splitlines()[0])
    parser.add_argument(
        "--dir", default=str(DEFAULT_DIR), metavar="PATH", help="Default: python/.cache/review-demo.",
    )
    parser.add_argument(
        "--port", type=int, default=review_arasaac.DEFAULT_PORT,
        help=f"Default: {review_arasaac.DEFAULT_PORT}; 0 picks one.",
    )
    parser.add_argument(
        "--reset", action="store_true", help="Regenerate the demo and discard its decisions and mapping.",
    )
    parser.add_argument("--no-serve", action="store_true", help="Prepare the demo without starting the server.")
    args = parser.parse_args(argv)
    if not 0 <= args.port <= 65535:
        parser.error("--port must be between 0 and 65535.")
    return args


def main(argv=None):
    args = parse_args(argv)
    try:
        directory = db.resolve_path(args.dir)
        db_path, report, synced = demo_paths(directory)
        marked = (directory / MARKER).is_file()
        if not marked:
            # Without the marker these files are someone else's, with or without --reset.
            foreign = next((p for p in owned_files(directory) if p.exists() or p.is_symlink()), None)
            if foreign:
                print(
                    f"Demo failed: {foreign} exists but {directory} has no {MARKER} marker, "
                    "so nothing was changed. Choose another --dir.",
                    file=sys.stderr,
                )
                return 1
        if args.reset or not (marked and db_path.is_file() and report.is_file()):
            code = generate(directory, reset=args.reset)
            if code:
                print("Demo failed: the synthetic data could not be generated.", file=sys.stderr)
                return code
    except (OSError, ValueError) as error:
        print(f"Demo failed: {error}", file=sys.stderr)
        return 1

    review_argv = [
        "--report", str(report), "--db", str(db_path), "--local-arasaac-dir", str(synced),
        "--port", str(args.port), "--offline",
    ]
    if args.no_serve:
        print(
            f"Demo directory: {directory}\nIndex: {db_path}\nReport: {report}\n"
            f"Images: {directory / 'images'}\nSynced previews: {synced}\n"
            f"Open it later with:\n  {_command_line(['npm', 'run', 'arasaac:review', '--', *review_argv])}"
        )
        return 0

    reset = ["npm", "run", "arasaac:review:demo", "--", "--reset"]
    if directory != DEFAULT_DIR.resolve():
        reset += ["--dir", str(directory)]
    print(
        f"ARASAAC review demo: the data in {directory} is synthetic, not real ARASAAC pictograms.\n"
        "The demo runs in offline mode and makes no external requests.\n"
        f"Reset it with `{_command_line(reset)}`; stop the server with Ctrl+C.",
        flush=True,
    )
    return review_arasaac.main(review_argv)


if __name__ == "__main__":
    sys.exit(main())
