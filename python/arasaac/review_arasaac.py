"""Review an arasaac:match report in a local web UI and export approved replacements.

The server only listens on 127.0.0.1. The index is opened read-only and no .mdoc or image is modified.
"""

import argparse
import contextlib
import hashlib
import json
import os
import re
import secrets
import sqlite3
import sys
import tempfile
import threading
from collections import Counter
from dataclasses import asdict
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from PIL import Image

from arasaac import db, match_arasaac
from arasaac.fingerprint import fingerprint, hamming, thumb_mae
from arasaac.index_arasaac import IMAGE_URL, stop_on_signals

UI_PATH = Path(__file__).with_name("review_ui.html")
TOKEN_PLACEHOLDER = "__REVIEW_TOKEN__"
# web:sync-arasaac writes a flat directory of `<id>.png` files here.
DEFAULT_LOCAL_DIR = match_arasaac.REPO_DIR / "packages" / "web" / "public" / "arasaac"
DEFAULT_PORT = 8765
MAX_BODY = 64 * 1024
DECISION_STATUSES = ("approved", "rejected", "pending")
ID_PATTERN = re.compile(r"[0-9]{1,12}")
CONTENT_TYPES = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
    ".webp": "image/webp", ".bmp": "image/bmp", ".tif": "image/tiff", ".tiff": "image/tiff",
}
IMAGE_ERRORS = (OSError, ValueError, SyntaxError, Image.DecompressionBombError)


def content_security_policy(offline):
    """Return the page's CSP; offline sessions may only load images from this server."""
    image_sources = "'self'" if offline else "'self' https://static.arasaac.org"
    return (
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; "
        f"img-src {image_sources}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    )


class RequestError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def write_json_atomic(path, data):
    """Replace a JSON file in one step so that an interrupted write never corrupts it."""
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            json.dump(data, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
        os.chmod(temporary, 0o644)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def resolve_report_image(value):
    """Resolve an `image` path written by display_path(): repo-relative or absolute."""
    if not isinstance(value, str) or not value or "\0" in value:
        raise ValueError(f"Invalid image path in the report: {value!r}")
    path = Path(value)
    relative = not path.is_absolute()
    path = (match_arasaac.REPO_DIR / path if relative else path).resolve()
    if relative and not path.is_relative_to(match_arasaac.REPO_DIR):
        raise ValueError(f"Relative image path leaves the repository: {value!r}")
    if path.suffix.lower() not in CONTENT_TYPES:
        raise ValueError(f"Not a supported image path in the report: {value!r}")
    return path


def load_report(path):
    report = json.loads(path.read_text(encoding="utf-8-sig"))
    results = report.get("results") if isinstance(report, dict) else None
    if not isinstance(results, list) or not all(
        isinstance(item, dict) and item.get("status") in match_arasaac.STATUSES
        and isinstance(item.get("candidates"), list) for item in results
    ):
        raise ValueError(f"{path} is not an arasaac:match report.")
    return report


def load_decisions(path):
    if not path.exists():
        return {}
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    decisions = data.get("decisions") if isinstance(data, dict) else None
    if not isinstance(decisions, dict) or not all(
        isinstance(item, dict) and item.get("status") in DECISION_STATUSES for item in decisions.values()
    ):
        # Refuse to start instead of overwriting a file that is not ours.
        raise ValueError(f"{path} is not a review decisions file.")
    return decisions


class ReviewApp:
    """Review logic, independent of HTTP. Requests refer to report images only by index."""

    def __init__(self, report_path, db_path, decisions_path, mapping_path, local_dir, offline=False):
        self.offline = bool(offline)
        self.report = load_report(report_path)
        self.db_path = db_path
        self.decisions_path = decisions_path
        self.mapping_path = mapping_path
        self.local_dir = local_dir.resolve()
        self.results = self.report["results"]
        self.paths = [resolve_report_image(item.get("image")) for item in self.results]
        limits = self.report.get("thresholds") or {}
        defaults = asdict(match_arasaac.Thresholds())
        self.thresholds = match_arasaac.Thresholds(
            **{name: limits.get(name, value) for name, value in defaults.items()}
        )
        self.decisions = load_decisions(decisions_path)
        self.lock = threading.RLock()
        self._fingerprints = {}
        with self._connect():
            pass  # Fail at startup on a missing or unsupported index.

    def _connect(self):
        return contextlib.closing(db.open_read_only(self.db_path))

    def input_path(self, index):
        if not 0 <= index < len(self.paths):
            raise RequestError(404, "Unknown image index.")
        path = self.paths[index]
        # A path that now resolves elsewhere was replaced by a symlink after startup.
        if path.resolve() != path or not path.is_file():
            raise RequestError(404, "Input image not found.")
        return path

    def local_file(self, pictogram_id):
        """Return the synced `<id>.png` of web:sync-arasaac, or None."""
        path = (self.local_dir / f"{int(pictogram_id)}.png").resolve()
        return path if path.parent == self.local_dir and path.is_file() else None

    def input_sha256(self, index):
        try:
            return hashlib.sha256(self.input_path(index).read_bytes()).hexdigest()
        except (OSError, RequestError):
            return None

    def input_fingerprint(self, index):
        path = self.input_path(index)
        try:
            data = path.read_bytes()
            key = hashlib.sha256(data).hexdigest()
            if key not in self._fingerprints:
                self._fingerprints[key] = fingerprint(data)
        except IMAGE_ERRORS as error:
            raise RequestError(422, f"Cannot read the input image: {error}") from error
        return self._fingerprints[key]

    def _explanation(self, index):
        """Use the report's explanation, or rebuild it for reports generated before it existed."""
        result = self.results[index]
        if "signals" in result and "explanation" in result:
            return result["signals"], result["explanation"]
        try:
            query = self.input_fingerprint(index)
        except RequestError:
            return None, "No explanation: the input image can no longer be read."
        with self._connect() as connection:
            count = connection.execute(
                "SELECT count(*) FROM pictograms WHERE sha256 = ?", (query.sha256,)
            ).fetchone()[0]
        signals = match_arasaac.build_signals(
            result["status"], self.thresholds, exact_match_count=count, blank=query.blank,
            **{key: result.get(key) for key in ("hamming", "thumb_mae", "margin", "has_skin", "has_hair")},
        )
        return signals, match_arasaac.explain(result, signals, self.thresholds)

    def _decision(self, index):
        decision = self.decisions.get(self.results[index]["image"])
        if decision is None:
            return None
        return decision | {"stale": decision.get("input_sha256") != self.input_sha256(index)}

    def state(self):
        with self.lock:
            items = []
            for index, result in enumerate(self.results):
                signals, explanation = self._explanation(index)
                ids = [str(item.get("id")) for item in result["candidates"]]
                items.append(result | {
                    "index": index, "signals": signals, "explanation": explanation,
                    "decision": self._decision(index),
                    "local_arasaac": {
                        value: self.local_file(value) is not None for value in ids if ID_PATTERN.fullmatch(value)
                    },
                })
            return {
                "license": self.report.get("license") or match_arasaac.LICENSE_NOTICE,
                "index": self.report.get("index"),
                "summary": self.report.get("summary"),
                "thresholds": asdict(self.thresholds),
                "items": items,
                "decisions_path": str(self.decisions_path),
                "mapping_path": str(self.mapping_path),
                "exportable": len(self.plan_export()[0]),
                "offline": self.offline,
            }

    def _candidate(self, pictogram_id):
        """Read one indexed pictogram, or None when the ID is not in the index."""
        with self._connect() as connection:
            row = connection.execute(
                "SELECT sha256, dhash, thumb, has_skin, has_hair, schematic, last_updated "
                "FROM pictograms WHERE id = ?",
                (pictogram_id,),
            ).fetchone()
            if row is None:
                return None
            keywords = match_arasaac.keywords_for(connection, pictogram_id)
        sha256, dhash, thumb, has_skin, has_hair, schematic, last_updated = row
        return {
            "sha256": sha256, "dhash": dhash, "thumb": thumb, "alt": match_arasaac.default_alt(keywords),
            "keywords": keywords, "has_skin": bool(has_skin), "has_hair": bool(has_hair),
            "schematic": bool(schematic), "last_updated": last_updated,
        }

    @staticmethod
    def _metrics(local, candidate):
        return {
            "sha256_match": local.sha256 == candidate["sha256"],
            "hamming": hamming(local.dhash, candidate["dhash"]),
            "thumb_mae": round(thumb_mae(local.thumb, candidate["thumb"]), 3),
        }

    def compare(self, index, pictogram_id):
        local = self.input_fingerprint(index)
        candidate = self._candidate(pictogram_id)
        comparison = None
        details = dict.fromkeys((
            "alt", "keywords", "last_updated", "has_skin", "has_hair", "schematic",
            "sha256", "dhash", "thumb_pixels",
        ))
        if candidate:
            difference = int(local.dhash, 16) ^ int(candidate["dhash"], 16)
            # fingerprint.dhash_hex() shifts left, so bit 63 is row 0, column 0 (row-major order).
            comparison = self._metrics(local, candidate) | {
                "dhash_diff_bits": [bool(difference >> (63 - bit) & 1) for bit in range(64)],
            }
            details = {key: value for key, value in candidate.items() if key != "thumb"}
            details["thumb_pixels"] = list(candidate["thumb"])
        return {
            "local": {
                "sha256": local.sha256, "dhash": local.dhash, "blank": local.blank,
                "thumb_pixels": list(local.thumb),
            },
            "candidate": details | {
                "id": str(pictogram_id),
                "exists_in_db": candidate is not None,
                "local_arasaac_url": (
                    f"/api/arasaac-local/{pictogram_id}" if self.local_file(pictogram_id) else None
                ),
                "cdn_url": None if self.offline else IMAGE_URL.format(id=pictogram_id),
            },
            "comparison": comparison,
        }

    def save_decision(self, payload):
        index, status, selected_id = (payload.get(key) for key in ("index", "status", "selected_id"))
        alt, note = payload.get("alt", ""), payload.get("note", "")
        if type(index) is not int or not 0 <= index < len(self.results):
            raise RequestError(400, "Unknown image index.")
        if status not in DECISION_STATUSES:
            raise RequestError(400, f"status must be one of: {', '.join(DECISION_STATUSES)}.")
        if selected_id is not None and not (isinstance(selected_id, str) and ID_PATTERN.fullmatch(selected_id)):
            raise RequestError(400, "selected_id must be a numeric string or null.")
        if not isinstance(alt, str) or not isinstance(note, str):
            raise RequestError(400, "alt and note must be strings.")
        candidate = None if selected_id is None else self._candidate(int(selected_id))
        if status == "approved" and candidate is None:
            raise RequestError(400, "Approving requires a selected_id that exists in the index.")

        metrics = None
        if candidate:
            with contextlib.suppress(RequestError):
                metrics = self._metrics(self.input_fingerprint(index), candidate)
        if status == "approved" and metrics is None:
            raise RequestError(400, "Cannot approve: the input image cannot be read.")
        result = self.results[index]
        with self.lock:
            decision = {
                "status": status,
                "selected_id": selected_id,
                "alt": " ".join(alt.split()),
                "note": note.strip(),
                "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "input_sha256": self.input_sha256(index),
                # Snapshots for future threshold calibration.
                "selected_metrics": metrics,
                "matcher": {
                    key: result.get(key) for key in ("status", "id", "hamming", "thumb_mae", "margin")
                } | {"thresholds": asdict(self.thresholds)},
            }
            decisions = self.decisions | {result["image"]: decision}
            write_json_atomic(self.decisions_path, {"decisions": decisions})
            self.decisions = decisions
            return {"decision": self._decision(index), "exportable": len(self.plan_export()[0])}

    def plan_export(self):
        """Return (mapping, warnings) using the key rules of match_arasaac.build_mapping()."""
        names = Counter(path.name for path in self.paths if match_arasaac.mapping_key(path) is None)
        grouped = {}
        for index, path in enumerate(self.paths):
            key = match_arasaac.mapping_key(path) or (path.name if names[path.name] == 1 else path.as_posix())
            grouped.setdefault(key, []).append(index)

        mapping, warnings = {}, []
        for key, indices in sorted(grouped.items()):
            values, approved_hashes, others, rejected = set(), set(), [], False
            for index in indices:
                decision = self._decision(index)
                status = decision["status"] if decision else "pending"
                if status == "approved":
                    selected_id, alt = str(decision.get("selected_id")), decision.get("alt")
                    if decision["stale"]:
                        warnings.append(f"{key}: the input image changed after approval; review it again.")
                    elif ID_PATTERN.fullmatch(selected_id) and isinstance(alt, str) and alt.strip():
                        values.add((selected_id, " ".join(alt.split())))
                        approved_hashes.add(decision["input_sha256"])
                        continue
                    else:
                        warnings.append(f"{key}: approved without a valid ID and alt text.")
                rejected = rejected or status == "rejected"
                others.append(index)
            if not values:
                continue
            if len(values) > 1:
                warnings.append(f"Omitted {key}: its copies were approved differently.")
            elif rejected:
                warnings.append(f"Omitted {key}: another copy of this image was rejected.")
            elif any(self.input_sha256(index) not in approved_hashes for index in others):
                warnings.append(f"Omitted {key}: an unapproved copy has different content; approve it too.")
            else:
                pictogram_id, alt = next(iter(values))
                mapping[key] = {"id": pictogram_id, "alt": alt}
        return mapping, warnings

    def export_mapping(self):
        with self.lock:
            mapping, warnings = self.plan_export()
            write_json_atomic(self.mapping_path, mapping)
        note = None
        if not mapping:
            note = "The mapping is empty ({}) and --replace-arasaac-file will reject it."
        return {"count": len(mapping), "path": str(self.mapping_path), "warnings": warnings, "note": note}


class ReviewHandler(BaseHTTPRequestHandler):
    timeout = 30  # Drop stalled connections.

    def log_message(self, format, *args):
        pass

    def _send(self, status, body=b"", content_type=None):
        self.send_response(status)
        entity = (("Content-Type", content_type), ("Content-Length", str(len(body)))) if content_type else ()
        for name, value in (
            *entity,
            ("Cache-Control", "no-store"), ("X-Content-Type-Options", "nosniff"),
            ("Referrer-Policy", "no-referrer"),
            ("Content-Security-Policy", content_security_policy(self.server.app.offline)),
        ):
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def _send_json(self, data, status=200):
        self._send(status, json.dumps(data, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def _allowed_hosts(self):
        port = self.server.server_address[1]
        return {f"127.0.0.1:{port}", f"localhost:{port}"}

    def _handle(self, route):
        try:
            # Rejecting other Host names stops DNS rebinding from reading the token.
            if self.headers.get("Host") not in self._allowed_hosts():
                raise RequestError(403, "Unexpected Host header.")
            route(urlsplit(self.path).path)
        except RequestError as error:
            self._send_json({"error": str(error)}, error.status)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except (OSError, ValueError, sqlite3.Error) as error:
            print(f"Request failed: {error}", file=sys.stderr)
            self._send_json({"error": str(error)}, 500)

    def do_GET(self):
        self._handle(self._get)

    def do_POST(self):
        self._handle(self._post)

    def _get(self, path):
        app = self.server.app
        if path == "/":
            html = UI_PATH.read_text(encoding="utf-8").replace(TOKEN_PLACEHOLDER, self.server.token)
            self._send(200, html.encode(), "text/html; charset=utf-8")
        elif path == "/favicon.ico":
            self._send(204)  # No icon; answering avoids a 404 in the browser console.
        elif path == "/api/state":
            self._send_json(app.state())
        elif found := re.fullmatch(r"/api/input-image/([0-9]{1,9})", path):
            image = app.input_path(int(found[1]))
            self._send(200, image.read_bytes(), CONTENT_TYPES[image.suffix.lower()])
        elif found := re.fullmatch(r"/api/compare/([0-9]{1,9})/([0-9]{1,12})", path):
            self._send_json(app.compare(int(found[1]), int(found[2])))
        elif found := re.fullmatch(r"/api/arasaac-local/([0-9]{1,12})", path):
            image = app.local_file(found[1])
            if image is None:
                raise RequestError(404, "No synced pictogram for this ID.")
            self._send(200, image.read_bytes(), "image/png")
        else:
            raise RequestError(404, "Not found.")

    def _post(self, path):
        length = self.headers.get("Content-Length", "0")
        if not re.fullmatch(r"[0-9]{1,9}", length) or int(length) > MAX_BODY:
            raise RequestError(413, "Invalid or too large request body.")
        body = self.rfile.read(int(length))

        origin = self.headers.get("Origin")
        same_origin = (
            (origin is None or origin in {f"http://{host}" for host in self._allowed_hosts()})
            and self.headers.get("Sec-Fetch-Site") in (None, "same-origin", "none")
        )
        token = self.headers.get("X-Review-Token", "")
        if not same_origin or not secrets.compare_digest(token.encode(), self.server.token.encode()):
            raise RequestError(403, "Missing or invalid review token, or cross-origin request.")

        if path == "/api/decision":
            try:
                payload = json.loads(body)
            except ValueError as error:
                raise RequestError(400, "The body must be JSON.") from error
            if not isinstance(payload, dict):
                raise RequestError(400, "The body must be a JSON object.")
            self._send_json(self.server.app.save_decision(payload))
        elif path == "/api/export-mapping":
            self._send_json(self.server.app.export_mapping())
        else:
            raise RequestError(404, "Not found.")


def create_server(app, port):
    server = ThreadingHTTPServer(("127.0.0.1", port), ReviewHandler)
    server.app = app
    server.token = secrets.token_urlsafe(32)
    return server


def parse_args(argv):
    parser = argparse.ArgumentParser(prog="arasaac:review", description=__doc__.splitlines()[0])
    parser.add_argument("--report", required=True, metavar="JSON", help="Report written by arasaac:match.")
    parser.add_argument("--db", default=str(db.DEFAULT_DB), help="SQLite index path (read-only).")
    parser.add_argument("--decisions", metavar="JSON", help="Default: <report>-decisions.json.")
    parser.add_argument("--mapping-output", metavar="JSON", help="Default: <report>-reviewed-mapping.json.")
    parser.add_argument("--local-arasaac-dir", metavar="PATH", help="Default: packages/web/public/arasaac.")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"Default: {DEFAULT_PORT}; 0 picks one.")
    parser.add_argument("--offline", action="store_true", help="Disable ARASAAC CDN previews for this session.")
    args = parser.parse_args(argv)

    if not 0 <= args.port <= 65535:
        parser.error("--port must be between 0 and 65535.")
    args.report = db.resolve_path(args.report)
    args.db = db.resolve_path(args.db)
    for name, suffix in (("decisions", "decisions"), ("mapping_output", "reviewed-mapping")):
        value = getattr(args, name)
        default = args.report.with_name(f"{args.report.stem}-{suffix}.json")
        setattr(args, name, db.resolve_path(value or default))
    args.local_arasaac_dir = (
        db.resolve_path(args.local_arasaac_dir) if args.local_arasaac_dir else DEFAULT_LOCAL_DIR
    )
    files = (args.report, args.decisions, args.mapping_output)
    if any(path.suffix.lower() != ".json" for path in files):
        parser.error("--report, --decisions and --mapping-output must be .json files.")
    if len({*files, args.db}) != 4:
        parser.error("--report, --decisions, --mapping-output and --db must be different files.")
    return args


def main(argv=None):
    args = parse_args(argv)
    try:
        app = ReviewApp(
            args.report, args.db, args.decisions, args.mapping_output, args.local_arasaac_dir,
            offline=args.offline,
        )
        server = create_server(app, args.port)
    except (OSError, ValueError, TypeError, sqlite3.Error) as error:
        print(f"Review failed: {error}", file=sys.stderr)
        return 1

    stop = threading.Event()
    with server, stop_on_signals(stop):
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        print(f"Reviewing {len(app.results)} image(s) at http://127.0.0.1:{server.server_address[1]}/")
        print(f"Decisions: {app.decisions_path}\nPress Ctrl+C to stop.", flush=True)
        while not stop.wait(0.5):
            pass
        server.shutdown()
        thread.join()
        with app.lock:  # Let an in-progress save finish.
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
