"""SQLite schema and path helpers shared by the indexer and the matcher."""

import os
import sqlite3
from pathlib import Path

SCHEMA_VERSION = 2
LICENSE = "CC BY-NC-SA"
PYTHON_DIR = Path(__file__).resolve().parent.parent
DEFAULT_DB = PYTHON_DIR / ".cache" / "arasaac-index.sqlite"

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (
    locale TEXT PRIMARY KEY,
    etag TEXT,
    last_modified TEXT,
    fetched_at TEXT NOT NULL,
    source_url TEXT NOT NULL,
    license TEXT NOT NULL,
    schema_version INTEGER NOT NULL
);
-- Every pictogram listed by the metadata API, so interrupted runs can resume after a 304.
CREATE TABLE IF NOT EXISTS catalog (
    locale TEXT NOT NULL,
    id INTEGER NOT NULL,
    last_updated TEXT NOT NULL,
    has_skin INTEGER NOT NULL,
    has_hair INTEGER NOT NULL,
    schematic INTEGER NOT NULL,
    PRIMARY KEY (locale, id)
);
CREATE INDEX IF NOT EXISTS catalog_id ON catalog (id);
-- Only pictograms whose image has been fingerprinted.
CREATE TABLE IF NOT EXISTS pictograms (
    id INTEGER PRIMARY KEY,
    last_updated TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    dhash TEXT NOT NULL,
    thumb BLOB NOT NULL,
    has_skin INTEGER NOT NULL,
    has_hair INTEGER NOT NULL,
    schematic INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pictograms_sha256 ON pictograms (sha256);
-- Pictograms whose image returned HTTP 404, retried only when lastUpdated changes.
CREATE TABLE IF NOT EXISTS missing_pictograms (
    id INTEGER PRIMARY KEY,
    last_updated TEXT NOT NULL,
    checked_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pictogram_keywords (
    pictogram_id INTEGER NOT NULL,
    locale TEXT NOT NULL,
    keyword TEXT NOT NULL,
    plural TEXT,
    type INTEGER,
    position INTEGER NOT NULL,
    meaning TEXT,
    PRIMARY KEY (pictogram_id, locale, position)
);
CREATE INDEX IF NOT EXISTS pictogram_keywords_locale ON pictogram_keywords (locale);
"""


def resolve_path(value):
    """Resolve a user path against the directory where npm was invoked."""
    path = Path(value).expanduser()
    if not path.is_absolute():
        path = Path(os.environ.get("INIT_CWD") or os.getcwd()) / path
    return path.resolve()


def _check_version(connection, path):
    version = connection.execute("PRAGMA user_version").fetchone()[0]
    if version != SCHEMA_VERSION:
        connection.close()
        raise ValueError(
            f"Unsupported index schema version {version} in {path} (expected {SCHEMA_VERSION}); "
            "delete the file and index again."
        )


def open_for_indexing(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path)
    if connection.execute("SELECT count(*) FROM sqlite_master").fetchone()[0] == 0:
        connection.executescript(SCHEMA)
        connection.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
        connection.commit()
    _check_version(connection, path)
    return connection


def open_read_only(path):
    if not path.is_file():
        raise ValueError(f"Index not found: {path}. Run `npm run arasaac:index` first.")
    connection = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)
    _check_version(connection, path)
    return connection
