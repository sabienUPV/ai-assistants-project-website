"""Check local images 1-to-1 against their expected ARASAAC IDs, without a full index.

References come from the local index (opened read-only) or from a single CDN request per ID.
Images are processed in memory; the index is never created or modified.
"""

import argparse
import contextlib
import re
import sqlite3
import sys
import threading
from collections import Counter
from dataclasses import asdict, dataclass
from http.client import HTTPException
from pathlib import Path

from PIL import Image

from arasaac import db
from arasaac.fingerprint import fingerprint, hamming, thumb_mae
from arasaac.index_arasaac import IMAGE_URL, USER_AGENT, Client, Interrupted, stop_on_signals
from arasaac.match_arasaac import (
    IMAGE_SUFFIXES,
    LICENSE_NOTICE,
    Thresholds,
    default_alt,
    display_path,
    keywords_for,
    write_json,
)

VERDICTS = ("exact", "confident", "ambiguous", "no_match")
THRESHOLD_NAMES = ("candidate_hamming", "confident_hamming", "confident_mae", "no_match_mae")
COLLISION_NOTE = (
    "1-to-1 check: min_margin and collisions with other pictograms are NOT checked, "
    "so another pictogram may match equally well or better."
)
# Failures that only affect one image. Database errors are fatal and deliberately not listed.
IMAGE_ERRORS = (OSError, HTTPException, ValueError, SyntaxError, OverflowError, Image.DecompressionBombError)


@dataclass(frozen=True)
class Reference:
    source: str  # "db" or "cdn"
    sha256: str
    dhash: str
    thumb: bytes
    url: str | None = None
    blank: bool | None = None  # Not stored in the index, so unknown for "db" references.
    alt: str | None = None
    last_updated: str | None = None
    has_skin: bool | None = None
    has_hair: bool | None = None
    schematic: bool | None = None


class References:
    """Resolve each expected ID once per run: local index first, then the static CDN."""

    def __init__(self, connection, client, offline):
        self.connection = connection  # None with --fetch or when there is no index file.
        self.client = client
        self.offline = offline
        self._cache = {}

    def get(self, pictogram_id):
        """Return the Reference for an ID; failures are cached and raised as ValueError."""
        if pictogram_id not in self._cache:
            try:
                self._cache[pictogram_id] = self._lookup(pictogram_id)
            except IMAGE_ERRORS as error:
                self._cache[pictogram_id] = f"Reference for ID {pictogram_id} unavailable: {error}"
        reference = self._cache[pictogram_id]
        if isinstance(reference, str):
            raise ValueError(reference)
        return reference

    def _lookup(self, pictogram_id):
        if self.connection is not None:
            row = self.connection.execute(
                "SELECT last_updated, sha256, dhash, thumb, has_skin, has_hair, schematic "
                "FROM pictograms WHERE id = ?",
                (pictogram_id,),
            ).fetchone()
            if row:
                last_updated, sha256, dhash, thumb, has_skin, has_hair, schematic = row
                return Reference(
                    "db", sha256, dhash, thumb,
                    alt=default_alt(keywords_for(self.connection, pictogram_id)),
                    last_updated=last_updated, has_skin=bool(has_skin), has_hair=bool(has_hair),
                    schematic=bool(schematic),
                )
            missing = self.connection.execute(
                "SELECT last_updated, checked_at FROM missing_pictograms WHERE id = ?", (pictogram_id,)
            ).fetchone()
            if missing:
                raise ValueError(
                    f"cached as HTTP 404 in the index (last_updated {missing[0]}, checked {missing[1]}); "
                    "use --fetch to re-check the live CDN."
                )
        if self.offline:
            raise ValueError("not in the local index and --offline forbids fetching it.")

        url = IMAGE_URL.format(id=pictogram_id)
        _, _, body = self.client.get(url, {"User-Agent": USER_AGENT})
        if not body:
            raise ValueError("empty image response")
        result = fingerprint(body)
        return Reference("cdn", result.sha256, result.dhash, result.thumb, url=url, blank=result.blank)


def expected_id(path, explicit):
    """Return the explicit ID, or the leading digits of the file name."""
    if explicit is not None:
        return explicit
    found = re.match(r"^(\d+)(?:$|[^0-9])", path.stem)
    if not found:
        raise ValueError("Cannot infer the ARASAAC ID from the file name; check this file alone with --id.")
    return int(found.group(1))


def evaluate(local, reference, thresholds):
    """Compare two fingerprints signal by signal and derive the verdict."""
    sha_match = local.sha256 == reference.sha256
    distance = hamming(local.dhash, reference.dhash)
    mae = thumb_mae(local.thumb, reference.thumb)
    if sha_match:
        verdict = "exact"
    elif local.blank or distance > thresholds.candidate_hamming or mae > thresholds.no_match_mae:
        verdict = "no_match"
    elif distance <= thresholds.confident_hamming and mae <= thresholds.confident_mae:
        verdict = "confident"
    else:
        verdict = "ambiguous"
    return {
        "verdict": verdict,
        "blank": {"local": local.blank, "reference": reference.blank},
        "sha256": {"match": sha_match, "local": local.sha256, "reference": reference.sha256},
        "hamming": {
            "distance": distance,
            "candidate_pass": distance <= thresholds.candidate_hamming,
            "confident_pass": distance <= thresholds.confident_hamming,
        },
        "thumb_mae": {
            "value": round(mae, 3),
            "confident_pass": mae <= thresholds.confident_mae,
            "no_match_pass": mae <= thresholds.no_match_mae,
        },
    }


def check_image(path, pictogram_id, references, thresholds):
    # Read the local file first so an unreadable image never costs a request.
    local = fingerprint(path.read_bytes())
    reference = references.get(pictogram_id)
    return {
        "image": display_path(path), "expected_id": str(pictogram_id),
        "source": reference.source, "url": reference.url, "alt": reference.alt,
        "last_updated": reference.last_updated, "has_skin": reference.has_skin,
        "has_hair": reference.has_hair, "schematic": reference.schematic,
        **evaluate(local, reference, thresholds),
    }


def _flag(value):
    return "n/a" if value is None else "yes" if value else "no"


def _passed(value):
    return "PASS" if value else "FAIL"


def format_result(result, thresholds):
    if result["source"] == "cdn":
        source = f"cdn ({result['url']})"
    else:
        source = (
            f"db (alt: {result['alt'] or 'n/a'}, last_updated: {result['last_updated']}, "
            f"has_skin: {_flag(result['has_skin'])}, has_hair: {_flag(result['has_hair'])}, "
            f"schematic: {_flag(result['schematic'])})"
        )
    sha, distance, mae = result["sha256"], result["hamming"], result["thumb_mae"]
    return "\n".join((
        result["image"],
        f"  Expected ID: {result['expected_id']}",
        f"  Source:      {source}",
        f"  Blank:       local: {_flag(result['blank']['local'])}, ref: {_flag(result['blank']['reference'])}",
        f"  SHA-256:     {_passed(sha['match'])} (local {sha['local'][:12]}, ref {sha['reference'][:12]})",
        f"  dHash:       Hamming {distance['distance']}/64; "
        f"candidate (<= {thresholds.candidate_hamming}) {_passed(distance['candidate_pass'])}, "
        f"confident (<= {thresholds.confident_hamming}) {_passed(distance['confident_pass'])}",
        f"  Thumb MAE:   {mae['value']:.2f}/255; "
        f"confident (<= {thresholds.confident_mae}) {_passed(mae['confident_pass'])}, "
        f"no_match (<= {thresholds.no_match_mae}) {_passed(mae['no_match_pass'])}",
        f"  Verdict:     {result['verdict']}",
    ))


def collect_paths(values):
    """Expand files and directories into a sorted list of unique image paths."""
    images = set()
    for target in (db.resolve_path(value) for value in values):
        if target.is_dir():
            images.update(
                path.resolve() for path in target.rglob("*")
                if path.is_file() and path.suffix.lower() in IMAGE_SUFFIXES
            )
        elif target.exists():
            images.add(target)
        else:
            raise ValueError(f"Path not found: {target}")
    if not images:
        raise ValueError("No images found.")
    return sorted(images)


def parse_args(argv):
    defaults = Thresholds()
    parser = argparse.ArgumentParser(prog="arasaac:check", description=__doc__.splitlines()[0])
    parser.add_argument("paths", nargs="+", help="Image files or directories.")
    parser.add_argument("--id", type=int, help="Expected ARASAAC ID (single file only).")
    parser.add_argument("--db", default=str(db.DEFAULT_DB), help="SQLite index path (read-only).")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--fetch", action="store_true", help="Skip the index and fetch every reference.")
    source.add_argument("--offline", action="store_true", help="Never contact the CDN.")
    parser.add_argument("--delay", type=float, default=0.1, help="Minimum seconds between request starts.")
    parser.add_argument("--output", metavar="JSON", help="Also write the results to a JSON file.")
    for name in THRESHOLD_NAMES:
        value = getattr(defaults, name)
        parser.add_argument(f"--{name.replace('_', '-')}", type=type(value), default=value,
                            help=f"Default: {value}.")
    args = parser.parse_args(argv)

    if args.id is not None:
        if args.id < 0:
            parser.error("--id must be 0 or greater.")
        if len(args.paths) != 1 or db.resolve_path(args.paths[0]).is_dir():
            parser.error("--id requires exactly one image file.")
    if not 0 <= args.delay <= 60:
        parser.error("--delay must be between 0 and 60 seconds.")
    args.thresholds = Thresholds(**{name: getattr(args, name) for name in THRESHOLD_NAMES})
    limits = args.thresholds
    if not 0 <= limits.confident_hamming <= limits.candidate_hamming <= 64:
        parser.error("Require 0 <= --confident-hamming <= --candidate-hamming <= 64.")
    if not 0 <= limits.confident_mae <= limits.no_match_mae <= 255:
        parser.error("Require 0 <= --confident-mae <= --no-match-mae <= 255.")
    if args.output:
        # A .json suffix guarantees that no .mdoc or image file can be overwritten.
        if Path(args.output).suffix.lower() != ".json":
            parser.error("--output must be a .json file.")
        if db.resolve_path(args.output) == db.resolve_path(args.db):
            parser.error("--output must not be the index file.")
    return args


def main(argv=None):
    args = parse_args(argv)
    stop = threading.Event()
    results, errors = [], []
    try:
        images = collect_paths(args.paths)
        db_path = db.resolve_path(args.db)
        index = (
            contextlib.closing(db.open_read_only(db_path))
            if not args.fetch and db_path.is_file()
            else contextlib.nullcontext()
        )
        with stop_on_signals(stop) as received, index as connection:
            references = References(connection, Client(args.delay, stop), args.offline)
            print(f"Note: {COLLISION_NOTE}\n")
            try:
                for path in images:
                    if stop.is_set():
                        raise Interrupted()
                    pictogram_id = None
                    try:
                        pictogram_id = expected_id(path, args.id)
                        result = check_image(path, pictogram_id, references, args.thresholds)
                    except IMAGE_ERRORS as error:
                        expected = None if pictogram_id is None else str(pictogram_id)
                        errors.append({"image": display_path(path), "expected_id": expected, "error": str(error)})
                        print(f"{display_path(path)}\n  Error:       {error}\n", flush=True)
                        continue
                    results.append(result)
                    print(f"{format_result(result, args.thresholds)}\n", flush=True)
            except Interrupted:
                pass

        counts = Counter(result["verdict"] for result in results)
        summary = {verdict: counts[verdict] for verdict in VERDICTS} | {"errors": len(errors)}
        if args.output and not received:
            thresholds = asdict(args.thresholds)
            write_json(db.resolve_path(args.output), {
                "license": LICENSE_NOTICE,
                "thresholds": {name: thresholds[name] for name in THRESHOLD_NAMES},
                "note": COLLISION_NOTE,
                "summary": summary,
                "results": results,
                "errors": errors,
            })
    except (OSError, ValueError, sqlite3.Error) as error:
        print(f"Check failed: {error}", file=sys.stderr)
        return 1

    print(", ".join(f"{name}: {count}" for name, count in summary.items()), file=sys.stderr)
    if received:
        print("Interrupted; the check is incomplete and no JSON report was written.", file=sys.stderr)
        return 128 + received[0]
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
