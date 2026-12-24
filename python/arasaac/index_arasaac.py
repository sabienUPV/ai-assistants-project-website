"""Build and incrementally update the local ARASAAC fingerprint index.

Pictogram images are processed in memory only and are never written to disk.
"""

import argparse
import contextlib
import json
import re
import signal
import sqlite3
import sys
import threading
import time
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import datetime, timezone
from http.client import HTTPException
from itertools import islice
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from arasaac import db
from arasaac.fingerprint import fingerprint

API_URL = "https://api.arasaac.org/api/pictograms/all/{lang}"
IMAGE_URL = "https://static.arasaac.org/pictograms/{id}/{id}_300.png"
USER_AGENT = "AI-ASSISTANTS-ArasaacIndexer/1.0 (non-commercial educational use; +https://ai4pid.eu)"
# Project locales; keep in sync with packages/core/src/languages.ts (checked by the tests).
DEFAULT_LANGS = ("de", "en", "es", "fr", "hr", "it", "pt")
RETRY_DELAYS = (1, 2, 4, 8, 16)
MAX_RETRY_AFTER = 300
REQUEST_TIMEOUT = 60
MAX_CONCURRENCY = 8
MAX_CONSECUTIVE_FAILURES = 20


class Interrupted(Exception):
    pass


class Client:
    """Rate-limited HTTP GET with retries, shared by all worker threads."""

    def __init__(self, delay, stop):
        self.delay = delay
        self.stop = stop
        self._lock = threading.Lock()
        self._next_start = 0.0

    def _pause(self, seconds):
        if self.stop.wait(max(seconds, 0)):
            raise Interrupted()

    def _throttle(self):
        with self._lock:
            now = time.monotonic()
            start = max(now, self._next_start)
            self._next_start = start + self.delay
        self._pause(start - now)

    def get(self, url, headers=None):
        """Return (status, headers, body); the body is None for 304 Not Modified."""
        request = Request(url, headers={"User-Agent": USER_AGENT, **(headers or {})})
        for attempt in range(len(RETRY_DELAYS) + 1):
            self._throttle()
            try:
                with urlopen(request, timeout=REQUEST_TIMEOUT) as response:
                    if response.status == 304:
                        return 304, response.headers, None
                    return response.status, response.headers, response.read()
            except HTTPError as error:
                if error.code == 304:
                    return 304, error.headers, None
                if not (error.code == 429 or 500 <= error.code < 600) or attempt == len(RETRY_DELAYS):
                    raise
                retry_after = (error.headers or {}).get("Retry-After", "")
                delay = RETRY_DELAYS[attempt]
                if retry_after.isdigit():
                    delay = max(delay, min(int(retry_after), MAX_RETRY_AFTER))
                reason = error
            except (URLError, HTTPException, TimeoutError, ConnectionError) as error:
                if attempt == len(RETRY_DELAYS):
                    raise
                delay, reason = RETRY_DELAYS[attempt], error
            print(f"Request failed for {url} ({reason}); retrying in {delay}s.", file=sys.stderr)
            self._pause(delay)


def _text(value):
    return value.strip() or None if isinstance(value, str) else None


def parse_catalog(body, locale):
    """Convert an API response into (catalog rows, keyword rows)."""
    data = json.loads(body)
    if not isinstance(data, list) or not data:
        raise ValueError(f"Unexpected or empty catalog for {locale!r}.")
    catalog, keywords, seen = [], [], set()
    for item in data:
        if not isinstance(item, dict) or type(item.get("_id")) is not int or item["_id"] < 0:
            raise ValueError(f"Invalid pictogram entry in the {locale!r} catalog.")
        pictogram_id = item["_id"]
        if pictogram_id in seen:
            continue
        seen.add(pictogram_id)
        catalog.append((
            locale, pictogram_id, str(item.get("lastUpdated") or ""),
            int(bool(item.get("skin"))), int(bool(item.get("hair"))), int(bool(item.get("schematic"))),
        ))
        position = 0
        for entry in item.get("keywords") or []:
            keyword = _text(entry.get("keyword")) if isinstance(entry, dict) else None
            if not keyword:
                continue
            kind = entry.get("type")
            keywords.append((
                pictogram_id, locale, keyword, _text(entry.get("plural")),
                kind if type(kind) is int else None, position, _text(entry.get("meaning")),
            ))
            position += 1
    return catalog, keywords


def update_catalog(connection, client, locale, force):
    url = API_URL.format(lang=locale)
    row = connection.execute(
        "SELECT etag, last_modified, schema_version FROM meta WHERE locale = ?", (locale,)
    ).fetchone()
    headers = {}
    if row and not force and row[2] == db.SCHEMA_VERSION:
        if row[0]:
            headers["If-None-Match"] = row[0]
        if row[1]:
            headers["If-Modified-Since"] = row[1]

    status, response_headers, body = client.get(url, headers)
    fetched_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
    if status == 304:
        if not headers:
            raise ValueError(f"Unexpected 304 for an unconditional request: {url}")
        with connection:
            connection.execute("UPDATE meta SET fetched_at = ? WHERE locale = ?", (fetched_at, locale))
        print(f"[{locale}] Catalog not modified.", file=sys.stderr)
        return

    catalog, keywords = parse_catalog(body, locale)
    with connection:
        connection.execute("DELETE FROM catalog WHERE locale = ?", (locale,))
        connection.execute("DELETE FROM pictogram_keywords WHERE locale = ?", (locale,))
        connection.executemany("INSERT INTO catalog VALUES (?, ?, ?, ?, ?, ?)", catalog)
        connection.executemany("INSERT INTO pictogram_keywords VALUES (?, ?, ?, ?, ?, ?, ?)", keywords)
        connection.execute(
            "INSERT OR REPLACE INTO meta VALUES (?, ?, ?, ?, ?, ?, ?)",
            (locale, response_headers.get("ETag"), response_headers.get("Last-Modified"),
             fetched_at, url, db.LICENSE, db.SCHEMA_VERSION),
        )
    print(f"[{locale}] Catalog updated: {len(catalog)} pictograms.", file=sys.stderr)


def synchronize_pictograms(connection):
    """Drop pictograms removed from every catalog and refresh their flags."""
    with connection:
        connection.execute("DELETE FROM pictograms WHERE id NOT IN (SELECT id FROM catalog)")
        connection.execute("DELETE FROM missing_pictograms WHERE id NOT IN (SELECT id FROM catalog)")
        connection.execute("""
            UPDATE pictograms SET (has_skin, has_hair, schematic) = (
                SELECT max(has_skin), max(has_hair), max(schematic)
                FROM catalog WHERE catalog.id = pictograms.id
            )
        """)


def pending_pictograms(connection, langs, force):
    placeholders = ",".join("?" * len(langs))
    query = f"""
        SELECT c.id, max(c.last_updated), max(c.has_skin), max(c.has_hair), max(c.schematic),
               p.last_updated, m.last_updated
        FROM catalog c
        LEFT JOIN pictograms p ON p.id = c.id
        LEFT JOIN missing_pictograms m ON m.id = c.id
        WHERE c.id IN (SELECT id FROM catalog WHERE locale IN ({placeholders}))
        GROUP BY c.id ORDER BY c.id
    """
    # Column 1 is the current lastUpdated; 5 and 6 are the indexed and missing (404) ones.
    return [row[:5] for row in connection.execute(query, langs) if force or row[1] not in row[5:]]


def fetch_fingerprint(client, pictogram_id):
    _, _, body = client.get(IMAGE_URL.format(id=pictogram_id))
    if not body:
        raise ValueError("empty image response")
    return fingerprint(body)


def format_duration(seconds):
    """Format a duration as `34s`, `12m 34s` or `1h 02m`."""
    minutes, seconds = divmod(round(seconds), 60)
    hours, minutes = divmod(minutes, 60)
    if hours:
        return f"{hours}h {minutes:02d}m"
    return f"{minutes}m {seconds:02d}s" if minutes else f"{seconds}s"


def index_images(connection, client, pending, concurrency, batch_size):
    """Fingerprint pending pictograms; only this (main) thread writes to the database."""
    queue = iter(pending)
    indexed = missing = failed = consecutive = uncommitted = 0
    started = time.monotonic()

    def record_write():
        nonlocal uncommitted
        uncommitted += 1
        if uncommitted < batch_size:
            return
        connection.commit()
        uncommitted = 0
        processed = indexed + missing + failed
        rate = processed / max(time.monotonic() - started, 1e-6)
        print(
            f"Indexed {indexed}/{len(pending)} (missing {missing}, failed {failed}); "
            f"{rate:.1f} img/s, ETA {format_duration((len(pending) - processed) / rate)}",
            file=sys.stderr,
        )

    with ThreadPoolExecutor(max_workers=concurrency) as executor:
        running = {}
        try:
            while True:
                if not client.stop.is_set():
                    for row in islice(queue, concurrency - len(running)):
                        running[executor.submit(fetch_fingerprint, client, row[0])] = row
                if not running:
                    break
                done, _ = wait(running, timeout=0.2, return_when=FIRST_COMPLETED)
                for future in done:
                    pictogram_id, last_updated, has_skin, has_hair, schematic = running.pop(future)
                    try:
                        result = future.result()
                    except Interrupted:
                        continue
                    except Exception as error:  # One bad pictogram must not abort the whole run.
                        print(f"Skipping pictogram {pictogram_id}: {error}", file=sys.stderr)
                        if isinstance(error, HTTPError) and error.code == 404:
                            missing += 1
                            connection.execute(
                                "INSERT OR REPLACE INTO missing_pictograms VALUES (?, ?, ?)",
                                (pictogram_id, last_updated,
                                 datetime.now(timezone.utc).isoformat(timespec="seconds")),
                            )
                            record_write()
                        else:
                            failed += 1
                            consecutive += 1
                        if consecutive >= MAX_CONSECUTIVE_FAILURES and not client.stop.is_set():
                            print("Too many consecutive failures; stopping.", file=sys.stderr)
                            client.stop.set()
                        continue
                    consecutive = 0
                    connection.execute(
                        "INSERT OR REPLACE INTO pictograms VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                        (pictogram_id, last_updated, result.sha256, result.dhash, result.thumb,
                         has_skin, has_hair, schematic),
                    )
                    connection.execute("DELETE FROM missing_pictograms WHERE id = ?", (pictogram_id,))
                    indexed += 1
                    record_write()
        finally:
            connection.commit()
            if running:
                client.stop.set()
    return indexed, missing, failed


@contextlib.contextmanager
def stop_on_signals(stop):
    """Request a clean stop on SIGINT/SIGTERM. Repeated signals are harmless."""
    received = []

    def handle(signum, _frame):
        received.append(signum)
        stop.set()

    previous = {}
    if threading.current_thread() is threading.main_thread():
        for signum in (signal.SIGINT, signal.SIGTERM):
            previous[signum] = signal.signal(signum, handle)
    try:
        yield received
    finally:
        for signum, handler in previous.items():
            signal.signal(signum, handler)


def parse_args(argv):
    parser = argparse.ArgumentParser(
        prog="arasaac:index",
        description="Index ARASAAC pictograms (non-commercial use, CC BY-NC-SA).",
    )
    parser.add_argument("--db", default=str(db.DEFAULT_DB), help="SQLite index path.")
    parser.add_argument("--langs", default=",".join(DEFAULT_LANGS), help="Comma-separated locale codes.")
    parser.add_argument("--limit", type=int, help="Download at most N pending images (smoke tests).")
    parser.add_argument("--force", action="store_true", help="Re-fetch catalogs and images.")
    parser.add_argument("--concurrency", type=int, default=4, help=f"Parallel downloads (1-{MAX_CONCURRENCY}).")
    parser.add_argument("--delay", type=float, default=0.1, help="Minimum seconds between request starts.")
    parser.add_argument("--batch-size", type=int, default=100, help="Images per database commit.")
    args = parser.parse_args(argv)

    args.langs = list(dict.fromkeys(lang.strip().lower() for lang in args.langs.split(",") if lang.strip()))
    if not args.langs or not all(re.fullmatch(r"[a-z]{2,3}", lang) for lang in args.langs):
        parser.error("--langs must be a comma-separated list of locale codes, e.g. en,es.")
    if args.limit is not None and args.limit < 0:
        parser.error("--limit must be 0 or greater.")
    if not 1 <= args.concurrency <= MAX_CONCURRENCY:
        parser.error(f"--concurrency must be between 1 and {MAX_CONCURRENCY}.")
    if not 0 <= args.delay <= 60:
        parser.error("--delay must be between 0 and 60 seconds.")
    if args.batch_size < 1:
        parser.error("--batch-size must be at least 1.")
    return args


def main(argv=None):
    args = parse_args(argv)
    path = db.resolve_path(args.db)
    stop = threading.Event()
    client = Client(args.delay, stop)
    indexed = missing = failed = 0
    try:
        with stop_on_signals(stop) as received, contextlib.closing(db.open_for_indexing(path)) as connection:
            try:
                for locale in args.langs:
                    if stop.is_set():
                        raise Interrupted()
                    update_catalog(connection, client, locale, args.force)
                synchronize_pictograms(connection)
                pending = pending_pictograms(connection, args.langs, args.force)
                selected = pending if args.limit is None else pending[:args.limit]
                print(f"{len(pending)} image(s) pending; fetching {len(selected)}.", file=sys.stderr)
                indexed, missing, failed = index_images(
                    connection, client, selected, args.concurrency, args.batch_size
                )
            except Interrupted:
                pass
            total = connection.execute("SELECT count(*) FROM pictograms").fetchone()[0]
    except (OSError, HTTPException, ValueError, sqlite3.Error) as error:
        print(f"Indexing failed: {error}", file=sys.stderr)
        return 1

    print(
        f"Indexed {indexed}, missing {missing}, failed {failed}; {total} pictograms in {path}. "
        f"Pictograms are licensed {db.LICENSE} (non-commercial).",
        file=sys.stderr,
    )
    if received:
        print("Interrupted; progress was saved. Run the same command to resume.", file=sys.stderr)
        return 128 + received[0]
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
