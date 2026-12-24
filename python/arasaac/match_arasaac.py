"""Match local images against the ARASAAC index and write a JSON review report.

The index is opened read-only. No image or .mdoc file is modified or deleted.
"""

import argparse
import contextlib
import json
import re
import sqlite3
import sys
from collections import Counter
from dataclasses import asdict, dataclass
from pathlib import Path

from PIL import Image

from arasaac import db
from arasaac.fingerprint import fingerprint, thumb_mae

REPO_DIR = db.PYTHON_DIR.parent
EXTRACTED_DIR = db.PYTHON_DIR / "input" / "extracted_images"
ASSETS_DIR = REPO_DIR / "packages" / "admin" / "src" / "assets" / "images" / "courses"
IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tif", ".tiff"}
STATUSES = ("exact", "confident", "ambiguous", "no_match")
LICENSE_NOTICE = (
    "ARASAAC pictograms: author Sergio Palao, origin ARASAAC (https://arasaac.org), "
    f"owner Government of Aragon, {db.LICENSE}; non-commercial use only."
)


@dataclass(frozen=True)
class Thresholds:
    candidate_hamming: int = 10
    confident_hamming: int = 6
    confident_mae: float = 6.0
    no_match_mae: float = 20.0
    min_margin: float = 4.0


@dataclass(frozen=True)
class Entry:
    id: int
    sha256: str
    dhash_int: int
    thumb: bytes
    has_skin: bool
    has_hair: bool
    schematic: bool


def load_entries(connection):
    rows = connection.execute(
        "SELECT id, sha256, dhash, thumb, has_skin, has_hair, schematic FROM pictograms ORDER BY id"
    )
    return [
        Entry(pictogram_id, sha256, int(dhash, 16), thumb, *map(bool, flags))
        for pictogram_id, sha256, dhash, thumb, *flags in rows
    ]


def match(query, entries, thresholds):
    """Return (status, ranked [(mae, hamming, Entry)], margin to the second-best candidate)."""
    exact_ids = {entry.id for entry in entries if entry.sha256 == query.sha256}
    if query.blank and not exact_ids:
        return "no_match", [], None

    scored = []
    query_dhash = int(query.dhash, 16)
    for entry in entries:
        distance = (query_dhash ^ entry.dhash_int).bit_count()
        if entry.id in exact_ids or distance <= thresholds.candidate_hamming:
            scored.append((thumb_mae(query.thumb, entry.thumb), distance, entry))
    scored.sort(key=lambda item: (item[2].id not in exact_ids, item[0], item[1], item[2].id))
    if not scored:
        return "no_match", [], None

    best_mae, best_distance, _ = scored[0]
    margin = scored[1][0] - best_mae if len(scored) > 1 else None
    if exact_ids:
        status = "exact" if len(exact_ids) == 1 else "ambiguous"
    elif best_mae > thresholds.no_match_mae:
        status = "no_match"
    elif (best_distance <= thresholds.confident_hamming and best_mae <= thresholds.confident_mae
          and (margin is None or margin >= thresholds.min_margin)):
        status = "confident"
    else:
        status = "ambiguous"
    return status, scored, margin


def keywords_for(connection, pictogram_id):
    keywords = {}
    for locale, keyword, plural, kind, position, meaning in connection.execute(
        "SELECT locale, keyword, plural, type, position, meaning FROM pictogram_keywords "
        "WHERE pictogram_id = ? ORDER BY locale, position",
        (pictogram_id,),
    ):
        keywords.setdefault(locale, []).append(
            {"keyword": keyword, "plural": plural, "type": kind, "position": position, "meaning": meaning}
        )
    return keywords


def default_alt(keywords):
    return next((item["keyword"] for item in keywords.get("en", []) if item["position"] == 0), None)


def display_path(path):
    return (path.relative_to(REPO_DIR) if path.is_relative_to(REPO_DIR) else path).as_posix()


def build_signals(status, thresholds, *, exact_match_count, blank, hamming, thumb_mae, margin,
                  has_skin, has_hair):
    """Summarize every check behind a status; None means the check did not apply."""
    def check(value, passes):
        return None if value is None else passes(value)

    return {
        "sha256_match": exact_match_count > 0,
        "exact_match_count": exact_match_count,
        "blank": blank,
        "hamming_pass": check(hamming, lambda value: value <= thresholds.candidate_hamming),
        "confident_hamming_pass": check(hamming, lambda value: value <= thresholds.confident_hamming),
        "mae_pass": check(thumb_mae, lambda value: value <= thresholds.no_match_mae),
        "confident_mae_pass": check(thumb_mae, lambda value: value <= thresholds.confident_mae),
        "margin_pass": check(margin, lambda value: value >= thresholds.min_margin),
        "variant_warning": status != "no_match" and bool(has_skin or has_hair),
    }


def format_compared(value, threshold):
    """Format a value compared to a threshold, without rounding it onto the limit."""
    if round(value, 3) != threshold or value == threshold:
        return f"{value:.3f}"
    text = f"{value:.6f}".rstrip("0").rstrip(".")
    return repr(value) if float(text) == threshold else text


def explain(result, signals, thresholds, *, raw_mae=None, raw_margin=None):
    """Explain in plain English why a result got its status.

    `raw_mae` and `raw_margin` are the unrounded values; without them the rounded ones in `result` are used.
    """
    status, distance, mae, margin = (result.get(key) for key in ("status", "hamming", "thumb_mae", "margin"))
    mae = mae if raw_mae is None else raw_mae
    margin = margin if raw_margin is None else raw_margin
    count = signals["exact_match_count"]
    if status == "exact":
        text = f"Exact: the file has the same SHA-256 as exactly one indexed pictogram (ID {result.get('id')})."
    elif count > 1:
        text = (f"Ambiguous: {count} pictogram IDs share the exact same SHA-256 as this file, "
                "so its bytes cannot pick one.")
    elif status == "no_match" and signals["blank"]:
        text = "No match: the input image is blank (no visible content on a white background)."
    elif status == "no_match" and distance is None:
        text = ("No match: no indexed pictogram is within candidate_hamming "
                f"(dHash distance <= {thresholds.candidate_hamming}/64).")
    elif status == "no_match":
        text = (f"No match: rejected because the best candidate has thumb_mae "
                f"{format_compared(mae, thresholds.no_match_mae)} > no_match_mae {thresholds.no_match_mae}.")
    elif status == "confident":
        runner_up = ("there is no other candidate" if margin is None
                     else f"margin {format_compared(margin, thresholds.min_margin)} >= "
                          f"{thresholds.min_margin} over the runner-up")
        text = (f"Confident: visual match with Hamming {distance}/64 <= {thresholds.confident_hamming}, "
                f"thumb_mae {format_compared(mae, thresholds.confident_mae)} <= {thresholds.confident_mae} "
                f"and {runner_up}.")
    else:
        reasons = []
        if signals["confident_hamming_pass"] is False:
            reasons.append(f"Hamming {distance}/64 > confident_hamming {thresholds.confident_hamming}")
        if signals["confident_mae_pass"] is False:
            reasons.append(f"thumb_mae {format_compared(mae, thresholds.confident_mae)} > "
                           f"confident_mae {thresholds.confident_mae}")
        if signals["margin_pass"] is False:
            reasons.append(f"margin {format_compared(margin, thresholds.min_margin)} < "
                           f"min_margin {thresholds.min_margin}, so the runner-up is too close")
        text = f"Ambiguous: {'; '.join(reasons) or 'the best candidate is not conclusive'}."
    if status != "no_match" and not result.get("alt"):
        text += " The best candidate has no English alt, so a reviewer must provide one."
    if signals["variant_warning"]:
        text += " Check the skin/hair color variants: matching is grayscale."
    return text


def describe(connection, path, status, scored, margin, *, query, thresholds):
    result = {
        "image": display_path(path), "status": status, "id": None, "alt": None, "keywords": {},
        "hamming": None, "thumb_mae": None, "margin": None if margin is None else round(margin, 3),
        "has_skin": None, "has_hair": None, "schematic": None, "candidates": [],
    }
    top_keywords = None
    for rank, (mae, distance, entry) in enumerate(scored[:5]):
        keywords = keywords_for(connection, entry.id)
        if rank == 0:
            top_keywords = keywords
        result["candidates"].append({
            "id": str(entry.id), "alt": default_alt(keywords),
            "hamming": distance, "thumb_mae": round(mae, 3),
        })
    if scored:
        mae, distance, entry = scored[0]
        result.update(hamming=distance, thumb_mae=round(mae, 3))
        if status != "no_match":
            result.update(
                id=str(entry.id), alt=default_alt(top_keywords), keywords=top_keywords,
                has_skin=entry.has_skin, has_hair=entry.has_hair, schematic=entry.schematic,
            )
    best_mae, best_distance = scored[0][:2] if scored else (None, None)
    signals = build_signals(
        status, thresholds,
        # Every exact ID is always ranked, even beyond the five reported candidates.
        exact_match_count=sum(entry.sha256 == query.sha256 for _, _, entry in scored),
        blank=query.blank, hamming=best_distance, thumb_mae=best_mae, margin=margin,
        has_skin=result["has_skin"], has_hair=result["has_hair"],
    )
    explanation = explain(result, signals, thresholds, raw_mae=best_mae, raw_margin=margin)
    result.update(signals=signals, explanation=explanation)
    return result


def collect_images(paths, unit=None):
    """Expand files, directories and a course unit into a sorted list of unique image paths."""
    targets = [db.resolve_path(value) for value in paths]
    for target in targets:
        if not target.exists():
            raise ValueError(f"Path not found: {target}")
    if unit:
        folder = unit.replace(".", "-")
        unit_dirs = [root / folder for root in (EXTRACTED_DIR, ASSETS_DIR) if (root / folder).is_dir()]
        if not unit_dirs:
            raise ValueError(f"No extracted or course images found for unit {unit}.")
        targets += unit_dirs

    images = set()
    for target in targets:
        if target.is_dir():
            images.update(
                path.resolve() for path in target.rglob("*")
                if path.is_file() and path.suffix.lower() in IMAGE_SUFFIXES
            )
        else:
            images.add(target.resolve())
    return sorted(images)


def mapping_key(path):
    """Key relative to a courses image root, as understood by --replace-arasaac-file."""
    for root in (EXTRACTED_DIR, ASSETS_DIR):
        if path.is_relative_to(root):
            return path.relative_to(root).as_posix()
    return None


def build_mapping(matches):
    """Build {image: {id, alt}} from [(path, result)], keeping only unambiguous matches."""
    names = Counter(path.name for path, _ in matches if mapping_key(path) is None)
    grouped = {}
    for path, result in matches:
        key = mapping_key(path) or (path.name if names[path.name] == 1 else path.as_posix())
        value = None
        if result["status"] in ("exact", "confident") and result["alt"]:
            value = (result["id"], result["alt"])
        grouped.setdefault(key, set()).add(value)

    mapping = {}
    for key, values in sorted(grouped.items()):
        if len(values) == 1 and None not in values:
            pictogram_id, alt = next(iter(values))
            mapping[key] = {"id": pictogram_id, "alt": alt}
        elif len(values) > 1:
            print(f"Omitting {key} from the mapping: its copies matched differently.", file=sys.stderr)
    return mapping


def build_report(connection, images, thresholds):
    entries = load_entries(connection)
    if not entries:
        raise ValueError("The index contains no pictograms. Run `npm run arasaac:index` first.")
    catalog = connection.execute("SELECT count(DISTINCT id) FROM catalog").fetchone()[0]
    # IDs cached as missing (HTTP 404) cannot be indexed, so they do not make the index partial.
    unindexed = connection.execute(
        "SELECT count(DISTINCT id) FROM catalog WHERE id NOT IN (SELECT id FROM pictograms) "
        "AND id NOT IN (SELECT id FROM missing_pictograms)"
    ).fetchone()[0]
    if unindexed:
        print(
            f"Warning: partial index ({len(entries)}/{catalog} pictograms); "
            "look-alikes may be missing, so review every match.",
            file=sys.stderr,
        )

    matches, errors = [], []
    for path in images:
        try:
            query = fingerprint(path.read_bytes())
        except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as error:
            errors.append({"image": display_path(path), "error": str(error)})
            continue
        matched = match(query, entries, thresholds)
        matches.append((path, describe(connection, path, *matched, query=query, thresholds=thresholds)))

    counts = Counter(result["status"] for _, result in matches)
    report = {
        "license": LICENSE_NOTICE,
        "index": {"pictograms": len(entries), "catalog": catalog},
        "thresholds": asdict(thresholds),
        "summary": {status: counts[status] for status in STATUSES} | {"errors": len(errors)},
        "results": [result for _, result in matches],
        "errors": errors,
    }
    return report, matches


def parse_args(argv):
    defaults = Thresholds()
    parser = argparse.ArgumentParser(prog="arasaac:match", description=__doc__.splitlines()[0])
    parser.add_argument("paths", nargs="*", help="Image files or directories.")
    parser.add_argument("--unit", help="Course unit (e.g. 8.2): its extracted and course images.")
    parser.add_argument("--db", default=str(db.DEFAULT_DB), help="SQLite index path.")
    parser.add_argument("--output", metavar="JSON", help="Report file (default: standard output).")
    parser.add_argument(
        "--mapping-output", metavar="JSON",
        help="Also write exact/confident matches in the --replace-arasaac-file format.",
    )
    for name, value in asdict(defaults).items():
        parser.add_argument(f"--{name.replace('_', '-')}", type=type(value), default=value,
                            help=f"Default: {value}.")
    args = parser.parse_args(argv)

    if not args.paths and not args.unit:
        parser.error("Provide at least one image or directory, or --unit.")
    if args.unit and not re.fullmatch(r"\d+(?:[.-]\d+)*", args.unit):
        parser.error("--unit must be a unit number, e.g. 8.2 or 8-2.")
    args.thresholds = Thresholds(**{name: getattr(args, name) for name in asdict(defaults)})
    limits = args.thresholds
    if not 0 <= limits.confident_hamming <= limits.candidate_hamming <= 64:
        parser.error("Require 0 <= --confident-hamming <= --candidate-hamming <= 64.")
    if not 0 <= limits.confident_mae <= limits.no_match_mae <= 255:
        parser.error("Require 0 <= --confident-mae <= --no-match-mae <= 255.")
    if not limits.min_margin >= 0:
        parser.error("--min-margin must be 0 or greater.")
    outputs = [value for value in (args.output, args.mapping_output) if value]
    # A .json suffix guarantees that no .mdoc or image file can be overwritten.
    if any(Path(value).suffix.lower() != ".json" for value in outputs):
        parser.error("--output and --mapping-output must be .json files.")
    if len(outputs) != len({db.resolve_path(value) for value in outputs}):
        parser.error("--output and --mapping-output must be different files.")
    return args


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main(argv=None):
    args = parse_args(argv)
    try:
        images = collect_images(args.paths, args.unit)
        if not images:
            raise ValueError("No images found.")
        with contextlib.closing(db.open_read_only(db.resolve_path(args.db))) as connection:
            report, matches = build_report(connection, images, args.thresholds)
        if args.output:
            write_json(db.resolve_path(args.output), report)
        else:
            print(json.dumps(report, ensure_ascii=False, indent=2))
        if args.mapping_output:
            mapping = build_mapping(matches)
            write_json(db.resolve_path(args.mapping_output), mapping)
            print(f"Wrote {len(mapping)} mapping(s); review them before any repair.", file=sys.stderr)
            if not mapping:
                print(
                    "Note: the mapping is empty and --replace-arasaac-file will reject it "
                    "(`No ARASAAC mappings were provided.`).",
                    file=sys.stderr,
                )
    except (OSError, ValueError, sqlite3.Error) as error:
        print(f"Matching failed: {error}", file=sys.stderr)
        return 1

    print(", ".join(f"{name}: {count}" for name, count in report["summary"].items()), file=sys.stderr)
    return 1 if report["errors"] else 0


if __name__ == "__main__":
    sys.exit(main())
